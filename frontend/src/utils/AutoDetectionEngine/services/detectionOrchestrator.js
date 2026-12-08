/**
 * @fileoverview Detection Orchestrator Service
 * Coordinates all services for the main detection workflow
 */

import { scanDirectoryByGroups, filterFiles } from './fileMonitorService.js';
import { createBatchProcessor } from './batchProcessingService.js';
import { detectDefectsInFile, deduplicateDefects } from './codeDetectionService.js';
import { resumeDetectionService } from './resumeDetectionService.js';
import SessionStorage, { SessionStatus } from '../storage/sessionStorage.js';
import { resourceMonitorService } from './resourceMonitorService.js';
import tokenStatisticsService from './tokenStatisticsService.js';
import zipPackageService from './zipPackageService.js';
import outputWriterService from './outputWriterService.js';
import reportGenerationService from './reportGenerationService.js';
import recheckService from './recheckService.js';
import { serverLog } from './serverLogService.js';
import resumeStore from '../storage/resumeStore.js';

/**
 * @typedef {Object} DetectionSession
 * @property {string} id - Session ID
 * @property {string} status - Session status (running, paused, completed, failed)
 * @property {Object} progress - Progress information
 * @property {number} progress.totalFiles - Total files to process
 * @property {number} progress.processedFiles - Files processed
 * @property {string} progress.currentFile - Current file being processed
 * @property {number} progress.percentage - Progress percentage
 * @property {number} startTime - Start timestamp
 * @property {number} [endTime] - End timestamp
 * @property {Object} config - Configuration snapshot
 * @property {string} [error] - Error message if failed
 */

/**
 * Detection Orchestrator Implementation
 */
class DetectionOrchestratorImpl {
  constructor() {
    this.currentSession = null;
    this.batchProcessor = null;
    this.progressCallbacks = [];
    this.statusCallbacks = [];
    this.recheckAbortController = null; // 复检阶段的取消控制器（与检测同信号取消）
    this._isCancelled = false;  // 使用私有变量
    this._resume = null; // 断点续检检查点状态（会话进行中有效：{ sessionId, fileUnits, chunkUnitsByPath, skipPaths }）
    
    // 🔍 调试：使用 getter/setter 监控 isCancelled 的变化
    Object.defineProperty(this, 'isCancelled', {
      get: () => {
        return this._isCancelled;
      },
      set: (value) => {
        if (this._isCancelled !== value) {
          console.log('🚨🚨🚨 isCancelled 标志变化:', this._isCancelled, '→', value);
          console.log('变化时间:', new Date().toISOString());
          console.trace('变化调用栈:');
        }
        this._isCancelled = value;
      }
    });
  }

  /**
   * Start a new detection session
   * @param {Object} options - Detection options
   * @param {FileSystemDirectoryHandle} options.directoryHandle - Directory to scan
   * @param {Object} options.config - Detection configuration
   * @param {Function} [options.onProgress] - Progress callback
   * @param {Function} [options.onStatusChange] - Status change callback
   * @param {Function} [options.onReportGenerated] - Report generated callback
   * @param {boolean} [options.resumeFromLast] - Resume from last incomplete session
   * @returns {Promise<DetectionSession>} - Created session
   */
  async startDetection(options) {
    console.log('🔥 NEW CODE LOADED - startDetection called with force cleanup');
    const { directoryHandle, config, onProgress, onStatusChange, onReportGenerated, onUnitReportGenerated, resumeFromLast = false, _resumeContext = null } = options;

    // Force cleanup any existing session state
    console.log('🧹 强制清理会话状态');
    console.trace('调用栈:');
    console.log('清理前 isCancelled:', this.isCancelled);
    
    this.currentSession = null;
    this.progressCallbacks = [];
    this.statusCallbacks = [];
    this.reportCallbacks = [];
    this.isCancelled = false;  // 重置取消标志
    
    console.log('✅ Session state forcefully cleared');
    console.log('清理后 isCancelled:', this.isCancelled);

    // Check if we should resume from last session
    if (resumeFromLast) {
      const incompleteSessions = SessionStorage.getIncompleteSessions();
      if (incompleteSessions.length > 0) {
        const lastSession = incompleteSessions[0];
        console.log(`恢复会话: ${lastSession.id}`);
        return await this.resumeFromSession(lastSession.id, options);
      }
    }

    // Check system resources before starting
    console.log('检查系统资源...');
    const resourceCheck = resourceMonitorService.checkResourceConstraints({
      batchSize: config.batchSize,
      avgFileSize: config.avgFileSize || 50
    });

    if (!resourceCheck.canStartDetection) {
      const error = `资源不足，无法开始检测:\n${resourceCheck.warnings.join('\n')}`;
      console.error(error);
      
      if (resourceCheck.recommendations.batchSize) {
        console.log(`建议: ${resourceCheck.recommendations.message}`);
        // Auto-adjust batch size
        config.batchSize = resourceCheck.recommendations.batchSize;
        console.log(`已自动调整批处理大小为: ${config.batchSize}`);
      } else {
        throw new Error(error);
      }
    }

    // Start resource monitoring
    resourceMonitorService.startMonitoring((warning) => {
      console.warn(`资源警告 [${warning.level}]: ${warning.message}`);
      
      if (warning.level === 'critical' && this.batchProcessor) {
        // Dynamically reduce batch size
        const newBatchSize = this.batchProcessor.adjustBatchSizeDynamic({
          availableMemory: warning.resourceInfo.availableMemory,
          avgFileSize: config.avgFileSize || 50
        });
        console.log(`由于资源限制，批处理大小已调整为: ${newBatchSize}`);
      }
    });

    // 断点续检：内部恢复模式（由 resumeFromSession 构造，接管既有会话与过滤后的工作集）
    const resumeCtx = _resumeContext;

    // Create new session using SessionStorage
    this.currentSession = resumeCtx ? resumeCtx.session : SessionStorage.createSession(config);

    // Start token statistics session
    tokenStatisticsService.startSession(this.currentSession.id);
    console.log('📊 Token statistics session started for:', this.currentSession.id);

    // 断点续检：初始化检查点状态（始终开启——页面刷新/关闭中断后可从断点恢复）
    this._resume = resumeCtx ? resumeCtx.resumeState : {
      sessionId: this.currentSession.id,
      fileUnits: new Map(),
      chunkUnitsByPath: new Map(),
      skipPaths: new Set(),
    };
    if (!resumeCtx) {
      // 全新会话：清理已被 localStorage 侧淘汰的孤儿检查点（防止 IndexedDB 无限增长）
      try {
        await resumeStore.pruneOrphanSessions(SessionStorage.list().map(s => s.id));
      } catch (_e) { /* 检查点清理失败不影响检测 */ }
    }
    console.log(`🧷 断点续检检查点已启用 (session=${this.currentSession.id}${resumeCtx ? ', 恢复模式' : ''})`);

    // Register callbacks
    if (onProgress) {
      this.progressCallbacks.push(onProgress);
    }
    if (onStatusChange) {
      this.statusCallbacks.push(onStatusChange);
    }

    // Notify status change
    this.notifyStatusChange(SessionStatus.RUNNING);

    try {
      // Step 1: Scan directory with filters
      console.log('步骤 1: 扫描目录...');
      const scanConfig = {
        fileTypes: config.fileTypes || ['.h', '.cpp', '.hpp', '.cc', '.cxx'],
        excludePatterns: config.excludePatterns || []
      };
      
      const { groups, rootFiles } = resumeCtx
        ? { groups: resumeCtx.groups, rootFiles: resumeCtx.rootFiles }
        : await scanDirectoryByGroups(directoryHandle, scanConfig);
      
      // Calculate total files
      const totalFiles = groups.reduce((sum, g) => sum + g.files.length, 0) + rootFiles.length;
      
      // Update session progress（恢复模式：总数 = 已跳过 + 待处理）
      SessionStorage.updateProgress(this.currentSession.id, {
        totalFiles: resumeCtx ? (resumeCtx.skipCount + totalFiles) : totalFiles,
        processedFiles: resumeCtx ? resumeCtx.skipCount : 0
      });
      
      this.currentSession = SessionStorage.load(this.currentSession.id);
      
      console.log(`扫描完成: ${groups.length} 个分组, ${totalFiles} 个文件`);
      
      // Estimate detection time
      const timeEstimate = resourceMonitorService.estimateDetectionTime({
        totalFiles,
        batchSize: config.batchSize,
        avgTimePerFile: 5000
      });
      console.log(`预计检测时间: ${timeEstimate.estimatedTimeFormatted}`);
      if (timeEstimate.note) {
        console.warn(timeEstimate.note);
      }
      
      this.notifyProgress();

      // ★ 流式产出：解析输出根 + 创建本运行专属文件夹（仅当 streamPerUnit）
      const streamPerUnit = config.streamPerUnit !== false; // 默认 true
      const projectType = config.projectType || 'detection';
      const { detectUserLanguage: _detectUserLanguage } = await import('../utils/languageDetector.js');
      const locale = (_detectUserLanguage() === 'zh') ? 'zh' : 'en';
      const runDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      let runFolder = null;
      let runFolderName = '';
      if (streamPerUnit) {
        try {
          const outputRoot = await outputWriterService.resolveOutputRoot(config, directoryHandle);
          const runSeq = await outputWriterService.nextRunSeq(outputRoot, projectType, runDate);
          runFolderName = `${projectType}_${runDate}_${String(runSeq).padStart(2, '0')}`;
          runFolder = outputRoot ? await outputRoot.getDirectoryHandle(runFolderName, { create: true }) : null;
          console.log(`📁 运行文件夹已创建: ${runFolderName} (输出根模式: ${config.outputDirMode || 'input'})`);
        } catch (e) {
          console.error('❌ 创建运行文件夹失败，回退为 saveAs 下载模式:', e);
          runFolder = null;
        }
        this._runFolderName = runFolderName;
      }

      // Step 2: Process each group
      console.log('步骤 2: 开始批处理检测...');
      const allResults = [];
      
      // Initialize batch processor with resource-aware configuration
      this.batchProcessor = createBatchProcessor({
        batchSize: config.batchSize || 20,
        maxConcurrency: config.maxConcurrency || 1
      });

      // Calculate total groups (including root if it has files)
      const totalGroups = groups.length + (rootFiles.length > 0 ? 1 : 0);

      // Process groups
      for (let i = 0; i < groups.length; i++) {
        // 检查是否已取消
        console.log(`🔍 检查取消标志 (分组 ${i + 1}/${groups.length}): isCancelled = ${this.isCancelled}`);
        if (this.isCancelled) {
          console.log('❌ 检测已被取消，停止处理');
          console.log('取消时间:', new Date().toISOString());
          console.log('当前分组:', groups[i].name);
          console.trace('取消检测点的调用栈:');
          throw new Error('检测已被用户取消');
        }
        
        const group = groups[i];
        console.log(`处理分组 ${i + 1}/${groups.length}: ${group.name}`);
        
        // Update progress with current group info
        SessionStorage.updateProgress(this.currentSession.id, {
          currentGroup: i + 1,
          totalGroups: totalGroups,
          currentGroupName: group.name
        });
        this.currentSession = SessionStorage.load(this.currentSession.id);
        this.notifyProgress();
        
        const groupResult = await this.processGroup(
          group,
          directoryHandle,
          null,  // 不传递 onReportGenerated，避免在分组完成时生成报告
          this.currentSession.id  // 传递 sessionId
        );

        // 断点续检：该分组有还原结果时并入本次结果（保证流式单组报告/统计完整）
        if (resumeCtx) {
          const rb = resumeCtx.restoredBatches.find(b => b.groupName === group.name);
          if (rb && rb.results.length > 0) {
            groupResult.batches.push({ id: `restored_${group.name}`, results: rb.results, status: 'completed' });
            rb._merged = true;
            console.log(`🧷 [断点续检] 分组 ${group.name} 已并入 ${rb.results.length} 个还原文件结果`);
          }
        }

        allResults.push(groupResult);

        if (streamPerUnit) {
          await this.emitUnitReport(group, groupResult, runFolder, runFolderName, locale, onUnitReportGenerated);
        }

        console.log(`✅ 分组 ${group.name} 检测完成`);
        // 注意：报告生成已延迟到最后统一处理，避免重复生成
      }

      // Process root files if any
      if (rootFiles.length > 0) {
        console.log(`处理根目录文件: ${rootFiles.length} 个`);
        
        // Update progress with root group info
        SessionStorage.updateProgress(this.currentSession.id, {
          currentGroup: totalGroups,
          totalGroups: totalGroups,
          currentGroupName: 'root'
        });
        this.currentSession = SessionStorage.load(this.currentSession.id);
        this.notifyProgress();
        
        const rootResult = await this.processGroup(
          { name: 'root', path: '.', files: rootFiles },
          directoryHandle,
          null,  // 不传递 onReportGenerated，避免在根目录文件完成时生成报告
          this.currentSession.id  // 传递 sessionId
        );

        // 断点续检：根目录还原结果并入
        if (resumeCtx) {
          const rb = resumeCtx.restoredBatches.find(b => b.groupName === 'root');
          if (rb && rb.results.length > 0) {
            rootResult.batches.push({ id: 'restored_root', results: rb.results, status: 'completed' });
            rb._merged = true;
          }
        }

        allResults.push(rootResult);

        if (streamPerUnit) {
          await this.emitUnitReport({ name: 'root', path: '.', files: rootFiles }, rootResult, runFolder, runFolderName, locale, onUnitReportGenerated);
        }

        console.log(`✅ 根目录文件检测完成`);
        // 注意：报告生成已延迟到最后统一处理，避免重复生成
      }

      // ===== 断点续检：并入未在本轮处理的纯还原分组（整组都已完成的分组不会进入上面的循环）=====
      if (resumeCtx) {
        let restoredFileCount = 0;
        for (const rb of resumeCtx.restoredBatches) {
          if (rb._merged || !rb.results || rb.results.length === 0) continue;
          allResults.push({
            groupName: rb.groupName,
            groupPath: rb.groupPath,
            batches: [{ id: `restored_${rb.groupName}`, results: rb.results, status: 'completed' }],
            aggregated: null,
          });
          restoredFileCount += rb.results.length;
        }
        if (restoredFileCount > 0) {
          console.log(`🧷 [断点续检] 已并入 ${restoredFileCount} 个纯还原分组文件的结果`);
        }
      }

      // Step 3: Complete session
      SessionStorage.updateStatus(this.currentSession.id, SessionStatus.COMPLETED);
      SessionStorage.updateProgress(this.currentSession.id, { percentage: 100 });
      
      // End token statistics session and get statistics
      const tokenStats = tokenStatisticsService.endSession();
      let tokenStatisticsXLSX = null;

      // 诊断日志：无论是否有数据都打印 tokenStats 状态，便于定位"token_statistics.xlsx 没产出"
      console.log('📊 [tokenStats] endSession 返回:', tokenStats ? {
        sessionId: tokenStats.sessionId,
        filesProcessed: tokenStats.filesProcessed,
        fileRecordsLen: tokenStats.fileRecords ? tokenStats.fileRecords.length : 'no-fileRecords',
        totalPromptTokens: tokenStats.totalPromptTokens,
        totalCompletionTokens: tokenStats.totalCompletionTokens,
        totalTokens: tokenStats.totalTokens
      } : 'NULL(无活跃 session)');

      if (tokenStats) {
        // 始终生成 token_statistics.xlsx（即便 0 文件也输出仅汇总页），避免文件整包丢失
        // locale 已在上方运行文件夹准备阶段计算（streamPerUnit 分支），此处直接复用

        tokenStatisticsXLSX = await tokenStatisticsService.generateXLSXBuffer(tokenStats, locale);
        console.log('📊 [tokenStats] generateXLSXBuffer 结果:', tokenStatisticsXLSX ? `OK(${tokenStatisticsXLSX.byteLength}B)` : 'NULL');
        if (!tokenStatisticsXLSX) {
          console.warn('⚠️ generateXLSXBuffer 返回 null，token_statistics.xlsx 将缺失');
        }
      } else {
        console.warn('⚠️ No active token statistics session (endSession 返回 null) —— token_statistics.xlsx 将缺失');
      }

      // ★ 流式模式：将全局 token 统计写入运行文件夹（不再整包 ZIP）
      if (streamPerUnit && tokenStatisticsXLSX) {
        try {
          if (runFolder) {
            await outputWriterService.writeBlobToDir(runFolder, 'token_statistics.xlsx', tokenStatisticsXLSX);
          } else {
            await outputWriterService.writeBlobToDir(null, `${runFolderName || 'detection'}_token_statistics.xlsx`, tokenStatisticsXLSX);
          }
          console.log('📊 全局 token_statistics.xlsx 已写入运行文件夹');
        } catch (e) {
          console.error('❌ 写入全局 token_statistics.xlsx 失败:', e);
        }
      }

      // 统一报告时间戳（localStorage 与 ZIP 文件名共用）
      const now = new Date();
      const timestamp = now.toISOString()
        .replace(/[:.]/g, '-')
        .replace('T', '_')
        .substring(0, 19);

      // 🔁 构建统一报告（提前到 ZIP 打包之前：复检裁决回填其中后，
      // ZIP 内 xlsx 与报告区 localStorage 拿到的都是带 verdict 的版本）
      const allDefectsUnified = [];
      const allFileResults = [];
      let totalFilesScanned = 0;
      for (const result of allResults) {
        const batchResults = (result.batches || []).flatMap(batch => batch.results || []);
        totalFilesScanned += batchResults.length;
        batchResults.forEach(r => {
          if (r.defects && r.defects.length > 0) {
            // 🔧 B: 统一报告聚合并兜底去重，根除跨分组/根目录重复
            allDefectsUnified.push(...deduplicateDefects(r.defects));
          }
          allFileResults.push({
            file: r.filePath || r.file?.path,
            filePath: r.filePath || r.file?.path,
            defects: r.defects || []
          });
        });
      }
      const unifiedReport = {
        groupName: 'all',  // 使用 'all' 表示这是所有分组的统一报告
        groupPath: '.',
        filesScanned: totalFilesScanned,
        defectsFound: allDefectsUnified.length,
        batches: allResults.flatMap(r => r.batches || []),
        groups: allResults,  // 保留按分组的原始结构，供报告区下载复用（与自动下载路径一致）
        sessionId: this.currentSession.id,
        timestamp: now.getTime(),
        createdAt: now.toISOString(),
        status: 'completed',
        defects: allDefectsUnified,
        results: allFileResults,
        tokenStats: tokenStats
      };

      // ===== 自动复检（AI 裁决 AI）：检测完成后对初检缺陷逐条裁决 =====
      // 增强层：任何失败都不阻断检测结果产出，异常降级为"报告无 recheck 字段"；
      // 0 缺陷空报告跳过（无需裁决）；用户取消（isCancelled）跳过。
      const enableAutoRecheck = config.enableAutoRecheck !== false; // 默认开启
      if (enableAutoRecheck && unifiedReport.defects.length > 0 && !this.isCancelled) {
        try {
          SessionStorage.updateStatus(this.currentSession.id, SessionStatus.RECHECKING);
          this.currentSession = SessionStorage.load(this.currentSession.id);
          this.notifyStatusChange(SessionStatus.RECHECKING);
          console.log(`🔁 开始自动复检：${unifiedReport.defects.length} 条缺陷`);

          this.recheckAbortController = new AbortController();
          const recheckSummary = await recheckService.runAutoRecheck(unifiedReport, {
            directoryHandle,
            signal: this.recheckAbortController.signal,
            onProgress: (done, total, unitId) => {
              // 复检进度挂到会话内存对象上（不落 SessionStorage，避免高频写盘）
              this.currentSession.recheckProgress = { done, total, unitId };
              this.notifyProgress();
            },
          });
          unifiedReport.recheckSummary = recheckSummary;
          this.currentSession.recheckProgress = null;
          console.log(`🔁 复检结束：${recheckSummary.cancelled ? '已取消，' : ''}裁决 ${recheckSummary.checked}/${recheckSummary.total}，失败单元 ${recheckSummary.failedUnits}`);
        } catch (recheckError) {
          // 复检整体失败：显式记录进报告 failures，不阻断后续 ZIP/报告产出
          console.error('❌ 自动复检失败（检测报告不受影响，仅无 recheck 结论）:', recheckError);
          if (!unifiedReport.failures) unifiedReport.failures = [];
          unifiedReport.failures.push({
            scope: 'recheck',
            message: `复检整体失败: ${recheckError?.message || recheckError}`,
            at: new Date().toISOString(),
          });
          this.currentSession.recheckProgress = null;
        } finally {
          this.recheckAbortController = null;
          // 恢复完成态（用户在复检期间取消则保持 CANCELLED，由 cancelDetection 已写入）
          if (!this.isCancelled) {
            SessionStorage.updateStatus(this.currentSession.id, SessionStatus.COMPLETED);
            this.currentSession = SessionStorage.load(this.currentSession.id);
          }
        }
      }

      // 收集各分组报告并整包 ZIP 自动下载（不再仅限 streamPerUnit=false）。
      // 流式模式下同样在检测完成时自动下载整包 ZIP；运行文件夹的逐组文件照常写入，
      // 报告区（localStorage）照常保存，用户仍可随时去报告区手动下载。
      console.log('📦 Collecting all reports for ZIP packaging...');
      const defectReports = [];
      
      for (const result of allResults) {
        const groupName = result.groupName;
        const batchResults = (result.batches || []).flatMap(batch => batch.results || []);
        
        // Generate CSV content for this group
        const groupReport = {
          groupName: groupName,
          groupPath: result.groupPath || '.',
          filesScanned: batchResults.length,
          defectsFound: batchResults.reduce((sum, r) => sum + (r.defects?.length || 0), 0),
          defects: batchResults.flatMap(r => r.defects || []),
          fileResults: batchResults.map(r => ({
            file: { path: r.filePath || r.file?.path },
            filePath: r.filePath || r.file?.path,
            defects: r.defects || [],
            hasDefects: (r.defects?.length || 0) > 0
          })),
          totalFiles: batchResults.length,
          totalDefects: batchResults.reduce((sum, r) => sum + (r.defects?.length || 0), 0),
          summary: { bySeverity: {}, byType: {} }
        };
        
        // Convert to DetectionReport format and export as xlsx
        const detectionReport = reportGenerationService.convertCodeDetectionReport(groupReport);
        const { blob: xlsxBlob } = reportGenerationService.generateXLSXReport(detectionReport, groupName);
        const xlsxBuffer = await xlsxBlob.arrayBuffer();

        // Collect flat defects for HTML statistics
        const allDefects = [];
        for (const fr of (detectionReport.fileResults || [])) {
          if (fr.hasDefects && fr.defects?.length) {
            for (const d of fr.defects) {
              if (!reportGenerationService.isPlaceholderDefectInMarkdown(d)) {
                allDefects.push({ ...d, _filePath: fr.file?.path || '' });
              }
            }
          }
        }
        
        defectReports.push({
          groupName: groupName,
          xlsxBuffer: xlsxBuffer,   // xlsx binary for ZIP
          defects: allDefects,       // flat list for statistics
          filesScanned: groupReport.filesScanned,
          defectsFound: groupReport.defectsFound
        });
        
        console.log(`  ✓ Collected report for: ${groupName}`);
      }
      
      // HTML 报告已移除：报告统一以 xlsx 交付（缺陷明细 xlsx + token_statistics.xlsx）

      // Package everything into ZIP and download
      console.log('📦 Packaging all reports into ZIP...');

      await zipPackageService.packageAndDownload({
        defectReports: defectReports,
        tokenStatistics: tokenStatisticsXLSX,
        fileName: `report_${timestamp}`
      });
      
      console.log('✅ ZIP package generated and downloaded successfully');

      // 🔁 独立复检报告（仅收录 confirmed + partial 的净化版，方案 §3.8.1）
      // 写入 run 文件夹；收录数 > 0 时触发浏览器自动下载（复检报告是本轮最终交付物）
      if (unifiedReport.summary?.recheck && typeof reportGenerationService.generateRecheckReport === 'function') {
        try {
          const recheckReport = reportGenerationService.generateRecheckReport(unifiedReport);
          if (recheckReport && recheckReport.blob) {
            if (runFolder) {
              await outputWriterService.writeBlobToDir(runFolder, recheckReport.fileName, recheckReport.blob);
              if (recheckReport.includedCount > 0) {
                // 已写盘的前提下再触发一次浏览器下载（writeBlobToDir(null, ...) 即 saveAs 下载）
                await outputWriterService.writeBlobToDir(null, recheckReport.fileName, recheckReport.blob);
              }
            } else if (recheckReport.includedCount > 0) {
              await outputWriterService.writeBlobToDir(null, recheckReport.fileName, recheckReport.blob);
            }
            console.log(`🔁 独立复检报告已${runFolder ? '写入运行文件夹' : '下载'}：${recheckReport.fileName}（收录 ${recheckReport.includedCount} 条）`);
          }
        } catch (recheckReportError) {
          console.error('❌ 独立复检报告生成/写盘失败（主报告不受影响）:', recheckReportError);
        }
      }
      
      // 🔧 调用 onReportGenerated 回调，保存报告到 localStorage（报告区）
      if (onReportGenerated) {
        console.log('📝 Saving unified report to localStorage...');
        // 调用回调保存到 localStorage（unifiedReport 已在 ZIP 打包前构建并完成复检回填）
        onReportGenerated(unifiedReport);
        console.log('✅ Unified report saved to localStorage');
      }
      
      // Transform allResults to groups format for report generation
      const groupResults = allResults.map(result => {
        const batchResults = (result.batches || []).flatMap(batch => {
          // batch.results should now contain file results with defects
          if (!batch.results || batch.results.length === 0) {
            console.warn(`批次 ${batch.id} 没有结果数据`);
            return [];
          }
          
          return batch.results.map(fileResult => ({
            file: fileResult.filePath || fileResult.file?.path,
            filePath: fileResult.filePath || fileResult.file?.path,
            defects: fileResult.defects || []
          }));
        });
        
        console.log(`分组 ${result.groupName}: ${batchResults.length} 个文件结果`);
        
        return {
          name: result.groupName,
          path: result.groupPath,
          results: batchResults
        };
      });
      
      // Save group results to session
      this.currentSession.groups = groupResults;
      SessionStorage.save(this.currentSession);
      
      this.currentSession = SessionStorage.load(this.currentSession.id);
      this.notifyStatusChange(SessionStatus.COMPLETED);
      
      // Stop resource monitoring
      resourceMonitorService.stopMonitoring();
      
      // Log resource statistics
      const memoryStats = resourceMonitorService.getMemoryStats();
      console.log('资源使用统计:', memoryStats);
      
      console.log('检测完成，分组数:', groupResults.length);
      
      // 断点续检：会话已完成，清理本会话的检查点数据（失败/取消路径保留，供下次恢复）
      if (this._resume?.sessionId) {
        try {
          await resumeStore.deleteSessionUnits(this._resume.sessionId);
          console.log(`🧷 断点续检检查点已清理 (session=${this._resume.sessionId})`);
        } catch (_e) { /* 清理失败不影响结果 */ }
        this._resume = null;
      }

      return this.currentSession;

    } catch (error) {
      console.error('检测过程中发生错误:', error);
      
      // Stop resource monitoring
      resourceMonitorService.stopMonitoring();
      
      // End token statistics session (even on error)
      const tokenStats = tokenStatisticsService.endSession();
      let tokenStatisticsXLSX = null;

      console.log('📊 [tokenStats-partial] endSession 返回:', tokenStats ? {
        filesProcessed: tokenStats.filesProcessed,
        fileRecordsLen: tokenStats.fileRecords ? tokenStats.fileRecords.length : 'no-fileRecords'
      } : 'NULL');

      if (tokenStats) {
        const { detectUserLanguage } = await import('../utils/languageDetector.js');
        const userLang = detectUserLanguage();
        const locale = userLang === 'zh' ? 'zh' : 'en';
        
        // Generate token statistics xlsx with user's language
        tokenStatisticsXLSX = await tokenStatisticsService.generateXLSXBuffer(tokenStats, locale);
        console.log('📊 [tokenStats-partial] generateXLSXBuffer:', tokenStatisticsXLSX ? `OK(${tokenStatisticsXLSX.byteLength}B)` : 'NULL');
        
        // Try to package partial results into ZIP
        try {
          console.log('📦 Packaging partial results into ZIP...');
          const defectReports = [];
          
          // Collect whatever reports we have
          for (const result of allResults || []) {
            const groupName = result.groupName;
            const batchResults = (result.batches || []).flatMap(batch => batch.results || []);
            
            if (batchResults.length > 0) {
              const { default: reportGenerationService } = await import('./reportGenerationService.js');
              
              const groupReport = {
                groupName: groupName,
                groupPath: result.groupPath || '.',
                filesScanned: batchResults.length,
                defectsFound: batchResults.reduce((sum, r) => sum + (r.defects?.length || 0), 0),
                defects: batchResults.flatMap(r => r.defects || []),
                fileResults: batchResults.map(r => ({
                  file: { path: r.filePath || r.file?.path },
                  filePath: r.filePath || r.file?.path,
                  defects: r.defects || [],
                  hasDefects: (r.defects?.length || 0) > 0
                })),
                totalFiles: batchResults.length,
                totalDefects: batchResults.reduce((sum, r) => sum + (r.defects?.length || 0), 0),
                summary: { bySeverity: {}, byType: {} }
              };
              
              const detectionReport = reportGenerationService.convertCodeDetectionReport(groupReport);
              const { blob: xlsxBlob2 } = reportGenerationService.generateXLSXReport(detectionReport, groupName);
              const xlsxBuffer2 = await xlsxBlob2.arrayBuffer();

              const allDefects2 = [];
              for (const fr of (detectionReport.fileResults || [])) {
                if (fr.hasDefects && fr.defects?.length) {
                  for (const d of fr.defects) {
                    if (!reportGenerationService.isPlaceholderDefectInMarkdown(d)) {
                      allDefects2.push({ ...d, _filePath: fr.file?.path || '' });
                    }
                  }
                }
              }

              defectReports.push({
                groupName: groupName,
                xlsxBuffer: xlsxBuffer2,
                defects: allDefects2,
                filesScanned: groupReport.filesScanned,
                defectsFound: groupReport.defectsFound
              });
            }
          }
          
          if (defectReports.length > 0 || tokenStatisticsXLSX) {
            // HTML 报告已移除：报告统一以 xlsx 交付（缺陷明细 xlsx + token_statistics.xlsx）
            
            // Generate timestamp for partial report filename
            const now = new Date();
            const timestamp = now.toISOString()
              .replace(/[:.]/g, '-')
              .replace('T', '_')
              .substring(0, 19);
            
            await zipPackageService.packageAndDownload({
              defectReports: defectReports,
              tokenStatistics: tokenStatisticsXLSX,
              fileName: `report_${timestamp}_partial`
            });
            
            console.log('✅ Partial ZIP package generated');
          }
        } catch (zipError) {
          console.error('❌ Failed to generate partial ZIP:', zipError);
        }
      }
      
      // 检查是否是用户取消
      if (this.isCancelled || error.message.includes('取消')) {
        console.log('检测被用户取消');
        SessionStorage.updateStatus(this.currentSession.id, SessionStatus.CANCELLED, '用户取消了检测');
        this.currentSession = SessionStorage.load(this.currentSession.id);
        this.notifyStatusChange(SessionStatus.CANCELLED);
        
        // 不抛出错误，正常返回
        return this.currentSession;
      }
      
      SessionStorage.updateStatus(this.currentSession.id, SessionStatus.FAILED, error.message);
      this.currentSession = SessionStorage.load(this.currentSession.id);
      this.notifyStatusChange(SessionStatus.FAILED);
      
      throw error;
    }
  }

  /**
   * Process a single group
   * @param {Object} group - File group
   * @param {FileSystemDirectoryHandle} directoryHandle - Directory handle
   * @param {Function} [onReportGenerated] - Report callback
   * @returns {Promise<Object>} - Group result
   */
  async processGroup(group, directoryHandle, onReportGenerated) {
    const { name, path, files } = group;
    
    // 🔧 C: 配对源头去重——.h 会合并其同名 .cpp 一起检测，故从独立检测清单移除该 .cpp
    const detectionFiles = this._filterPairedImplementationFiles(files);
    if (detectionFiles.length !== files.length) {
      serverLog?.info(`配对源头去重：从独立检测清单移除 ${files.length - detectionFiles.length} 个被 .h 配对的实现文件`);
    }

    // Create batches with pairing logic
    const batches = this.batchProcessor.createBatches(detectionFiles);
    console.log(`创建了 ${batches.length} 个批次`);

    // Update session with batch info
    SessionStorage.updateProgress(this.currentSession.id, {
      totalBatches: batches.length,
      currentBatch: 0
    });

    // Process batches
    const processedBatches = await this.batchProcessor.processAllBatches(
      batches,
      async (file) => {
        // 检查是否已取消
        if (this.isCancelled) {
          console.log('❌ 文件处理时检测到取消标志');
          console.log('文件:', file.path);
          console.log('取消时间:', new Date().toISOString());
          throw new Error('检测已被用户取消');
        }
        
        // Update progress
        SessionStorage.updateProgress(this.currentSession.id, {
          currentFile: file.name
        });
        this.currentSession = SessionStorage.load(this.currentSession.id);
        this.notifyProgress();

        // ===== 断点续检：文件级跳过（已有完整检查点结果的文件不重复检测）=====
        const resumeState = this._resume;
        if (resumeState && resumeState.skipPaths && resumeState.skipPaths.has(file.path)) {
          const saved = resumeState.fileUnits.get(file.path);
          const savedDefects = (saved && Array.isArray(saved.defects)) ? saved.defects : [];
          serverLog?.info(`[断点续检] 跳过已完成文件: ${file.path}（复用 ${savedDefects.length} 条缺陷）`);
          return savedDefects;
        }

        // Detect defects in file
        let defects = [];
        try {
          // Get projectType from config
          const projectType = this.currentSession.config.projectType;
          if (!projectType) {
            throw new Error('Project type is required for detection');
          }

          // ===== 断点续检：块级恢复上下文（部分完成的分块文件从断点继续）=====
          let resumeOpts = null;
          if (resumeState && resumeState.sessionId) {
            const savedChunks = resumeState.chunkUnitsByPath.get(file.path) || [];
            resumeOpts = {
              savedChunks,
              onChunkDone: async (info) => {
                try {
                  await resumeStore.saveUnit({
                    sessionId: resumeState.sessionId,
                    kind: 'chunk',
                    path: file.path,
                    scope: info?.scope || 'plain',
                    chunkId: info?.chunkId,
                    fingerprint: info?.fingerprint || null,
                    defects: info?.defects || [],
                    savedAt: Date.now(),
                  });
                } catch (e) {
                  console.warn('[断点续检] 保存块检查点失败（不影响检测）:', e);
                }
              },
            };
          }

          defects = await detectDefectsInFile(file, directoryHandle, projectType, undefined, resumeOpts);

          // ===== 断点续检：文件完成 → 保存文件级检查点并清理该文件的块级检查点 =====
          if (resumeState && resumeState.sessionId) {
            try {
              await resumeStore.saveUnit({
                sessionId: resumeState.sessionId,
                kind: 'file',
                path: file.path,
                defects,
                savedAt: Date.now(),
              });
              await resumeStore.deletePathUnits(resumeState.sessionId, file.path);
            } catch (e) {
              console.warn('[断点续检] 保存文件检查点失败（不影响检测）:', e);
            }
          }
          
          // Track processed file
          SessionStorage.addProcessedFile(this.currentSession.id, {
            path: file.path,
            name: file.name,
            defectsFound: defects.length
          });
        } catch (error) {
          console.error(`处理文件 ${file.name} 失败:`, error);
          
          // Track failed file
          SessionStorage.addFailedFile(this.currentSession.id, {
            path: file.path,
            name: file.name,
            error: error.message
          });
        }
        
        // Update progress
        this.currentSession = SessionStorage.load(this.currentSession.id);
        this.notifyProgress();
        
        return defects;
      },
      (batchIndex, totalBatches) => {
        console.log(`批次进度: ${batchIndex}/${totalBatches}`);
        SessionStorage.updateProgress(this.currentSession.id, {
          currentBatch: batchIndex
        });
      }
    );

    // Aggregate results
    const aggregated = this.batchProcessor.aggregateResults(processedBatches);
    
    // 注意：报告生成已移至 startDetection 中，在 processGroup 完成后统一处理
    // 这样可以确保每个分组只生成一次报告

    return {
      groupName: name,
      groupPath: path,
      batches: processedBatches,
      aggregated
    };
  }

  /**
   * 立即把一个子模块的检测结果写入运行文件夹（流式产出核心）。
   * 生成「缺陷明细 + Token 统计-汇总 + Token 统计-逐文件」三 sheet xlsx，
   * 并按 streamPerUnit 模式通过 writeBlobToDir 落盘（不支持 File System Access API 时回退 saveAs）。
   */
  async emitUnitReport(group, groupResult, runFolder, runFolderName, locale, onUnitReportGenerated) {
    const groupName = group.name;
    const batchResults = (groupResult.batches || []).flatMap(b => b.results || []);
    const groupReport = {
      groupName,
      groupPath: groupResult.groupPath || '.',
      filesScanned: batchResults.length,
      defectsFound: batchResults.reduce((sum, r) => sum + (r.defects?.length || 0), 0),
      defects: batchResults.flatMap(r => r.defects || []),
      fileResults: batchResults.map(r => ({
        file: { path: r.filePath || r.file?.path },
        filePath: r.filePath || r.file?.path,
        defects: r.defects || [],
        hasDefects: (r.defects?.length || 0) > 0
      })),
      totalFiles: batchResults.length,
      totalDefects: batchResults.reduce((sum, r) => sum + (r.defects?.length || 0), 0),
      summary: { bySeverity: {}, byType: {} }
    };

    const detectionReport = reportGenerationService.convertCodeDetectionReport(groupReport);
    const blob = await reportGenerationService.generateUnitXLSX(detectionReport, groupName, locale);

    const fileName = `${groupName}.xlsx`;
    try {
      if (runFolder) {
        await outputWriterService.writeBlobToDir(runFolder, fileName, blob);
      } else {
        // 无 File System Access API：回退 saveAs，加运行文件夹前缀区分
        await outputWriterService.writeBlobToDir(null, `${runFolderName || 'detection'}_${fileName}`, blob);
      }
      console.log(`📁 子模块报告已写入: ${fileName}`);
    } catch (e) {
      console.error(`❌ 写入子模块报告失败: ${fileName}`, e);
    }

    if (onUnitReportGenerated) {
      onUnitReportGenerated({ ...groupReport, sessionId: this.currentSession?.id, timestamp: Date.now(), createdAt: new Date().toISOString() });
    }
  }

  /**
   * 🔧 配对源头去重 C：从待检测文件列表移除"已被同名 .h 配对的 .cpp"，
   * 避免 .h 合并 .cpp 检测后 .cpp 又被单独检测一次造成的"双边重复"。
   * @param {Array} files - 文件列表（含 name/path 字段）
   * @returns {Array} 过滤后的文件列表
   */
  _filterPairedImplementationFiles(files) {
    if (!Array.isArray(files) || files.length === 0) return files;
    const headerBases = new Set();
    for (const f of files) {
      if (f && f.name && f.name.toLowerCase().endsWith('.h')) {
        headerBases.add(f.name.substring(0, f.name.lastIndexOf('.')).toLowerCase());
      }
    }
    if (headerBases.size === 0) return files;
    const implExts = ['.cpp', '.cc', '.cxx'];
    return files.filter((f) => {
      if (!f || !f.name) return true;
      const lower = f.name.toLowerCase();
      const dot = lower.lastIndexOf('.');
      if (dot <= 0) return true;
      const ext = lower.substring(dot);
      if (implExts.includes(ext)) {
        const base = lower.substring(0, dot);
        if (headerBases.has(base)) return false; // 已被同名 .h 配对，剔除独立检测
      }
      return true;
    });
  }

  /**
   * Pause current detection session
   * @returns {Promise<void>}
   */
  async pauseDetection() {
    if (!this.currentSession || this.currentSession.status !== SessionStatus.RUNNING) {
      throw new Error('没有正在运行的检测会话');
    }

    SessionStorage.updateStatus(this.currentSession.id, SessionStatus.PAUSED);
    this.currentSession = SessionStorage.load(this.currentSession.id);
    this.notifyStatusChange(SessionStatus.PAUSED);
    
    console.log('检测已暂停');
  }

  /**
   * Resume paused detection session
   * @returns {Promise<void>}
   */
  async resumeDetection() {
    if (!this.currentSession || this.currentSession.status !== SessionStatus.PAUSED) {
      throw new Error('没有暂停的检测会话');
    }

    SessionStorage.updateStatus(this.currentSession.id, SessionStatus.RUNNING);
    this.currentSession = SessionStorage.load(this.currentSession.id);
    this.notifyStatusChange(SessionStatus.RUNNING);
    
    console.log('检测已恢复');
    
    // Continue from where it left off
    // This would require more complex state management
    // For now, just update status
  }

  /**
   * Cancel current detection session
   * @returns {Promise<void>}
   */
  async cancelDetection() {
    // 🔍 调试：记录调用栈
    console.log('🛑🛑🛑 detectionOrchestrator.cancelDetection() 被调用');
    console.trace('调用栈:');
    console.log('当前时间:', new Date().toISOString());
    console.log('当前会话:', this.currentSession?.id);
    console.log('isCancelled 当前值:', this.isCancelled);
    
    if (!this.currentSession) {
      throw new Error('没有活动的检测会话');
    }

    // 设置取消标志
    this.isCancelled = true;
    console.log('✅ 设置取消标志为 true，检测将在下一个检查点停止');

    // 复检与检测同信号取消：中止正在进行的复检单元（runAutoRecheck 检查 signal 后优雅退出）
    if (this.recheckAbortController) {
      try { this.recheckAbortController.abort(); } catch { /* already aborted */ }
    }

    SessionStorage.updateStatus(this.currentSession.id, SessionStatus.CANCELLED);
    this.currentSession = SessionStorage.load(this.currentSession.id);
    this.notifyStatusChange(SessionStatus.CANCELLED);
    
    // Stop resource monitoring
    resourceMonitorService.stopMonitoring();
    
    console.log('检测已取消');
  }

  /**
   * Get current session status
   * @returns {DetectionSession|null} - Current session or null
   */
  getCurrentSession() {
    return this.currentSession;
  }

  /**
   * Get session progress
   * @returns {Object|null} - Progress information or null
   */
  getProgress() {
    return this.currentSession ? this.currentSession.progress : null;
  }

  /**
   * Generate session ID
   * @returns {string} - Session ID
   */
  generateSessionId() {
    return `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  /**
   * Notify progress callbacks
   */
  notifyProgress() {
    if (this.currentSession) {
      for (const callback of this.progressCallbacks) {
        try {
          callback(this.currentSession.progress);
        } catch (error) {
          console.error('进度回调错误:', error);
        }
      }
    }
  }

  /**
   * Notify status change callbacks
   * @param {string} status - New status
   */
  notifyStatusChange(status) {
    for (const callback of this.statusCallbacks) {
      try {
        callback(status, this.currentSession);
      } catch (error) {
        console.error('状态变更回调错误:', error);
      }
    }
  }

  /**
   * Clear callbacks
   */
  clearCallbacks() {
    this.progressCallbacks = [];
    this.statusCallbacks = [];
  }

  /**
   * Load incomplete sessions
   * @returns {Promise<DetectionSession[]>} - Incomplete sessions
   */
  async loadIncompleteSessions() {
    return SessionStorage.getIncompleteSessions();
  }

  /**
   * 标记僵尸会话：页面刷新/关闭时，RUNNING/RECHECKING 会话在内存中的编排器已死，
   * localStorage 里仍停留在运行态。应用加载时调用本方法将其改为 INTERRUPTED，
   * 使其进入"未完成会话"列表并可通过断点续检恢复。
   * @returns {number} 标记数量
   */
  markInterruptedSessions() {
    try {
      const sessions = SessionStorage.list();
      const activeId = this.currentSession?.id || null;
      let marked = 0;
      for (const s of sessions) {
        if (!s || !s.id || s.id === activeId) continue;
        if (s.status === SessionStatus.RUNNING || s.status === SessionStatus.RECHECKING) {
          SessionStorage.updateStatus(s.id, SessionStatus.INTERRUPTED, '页面刷新或关闭导致检测中断');
          marked++;
        }
      }
      if (marked > 0) console.log(`🧷 [断点续检] 已标记 ${marked} 个中断会话`);
      return marked;
    } catch (e) {
      console.warn('[断点续检] 标记中断会话失败:', e);
      return 0;
    }
  }

  /**
   * Resume from incomplete session（断点续检入口）
   * - 有检查点（本功能上线后的会话）：走文件级+块级恢复，并复用 startDetection
   *   全流程（分组处理 → 统一报告 → 自动复检 → ZIP → 报告区）。
   * - 无检查点（旧版会话）：退化为旧版清单级跳过恢复（不还原结果、不产出报告）。
   * @param {string} sessionId - Session ID to resume
   * @param {Object} options - Resume options（与 startDetection 相同）
   * @returns {Promise<DetectionSession>} - Resumed session
   */
  async resumeFromSession(sessionId, options) {
    // 加载检查点（IndexedDB，失败静默返回 []）
    const units = await resumeStore.getSessionUnits(sessionId);
    const fileUnits = new Map();
    const chunkUnitsByPath = new Map();
    for (const u of units) {
      if (!u || !u.path) continue;
      if (u.kind === 'file') {
        fileUnits.set(u.path, u);
      } else if (u.chunkId) {
        if (!chunkUnitsByPath.has(u.path)) chunkUnitsByPath.set(u.path, []);
        chunkUnitsByPath.get(u.path).push({
          scope: u.scope || 'plain',
          chunkId: u.chunkId,
          defects: u.defects || [],
          fingerprint: u.fingerprint || null,
        });
      }
    }

    if (fileUnits.size === 0 && chunkUnitsByPath.size === 0) {
      console.warn(`🧷 [断点续检] 会话 ${sessionId} 无检查点数据（旧版会话或 IndexedDB 被清空），退化为清单级跳过恢复`);
      return await this._resumeFromSessionLegacy(sessionId, options);
    }

    return await this._resumeFromSessionWithCheckpoints(sessionId, options, { fileUnits, chunkUnitsByPath });
  }

  /**
   * 断点续检（检查点模式）：还原已完成文件的结果、从块级断点继续部分完成的文件，
   * 然后以内部恢复模式复用 startDetection 全流程，保证产出与全新检测一致的交付物
   * （统一报告 + 自动复检 + ZIP + 报告区）。
   */
  async _resumeFromSessionWithCheckpoints(sessionId, options, { fileUnits, chunkUnitsByPath }) {
    const session = SessionStorage.load(sessionId);

    if (!session) {
      throw new Error('会话不存在');
    }

    console.log(`🧷 [断点续检] 会话 ${sessionId} 检查点：文件级 ${fileUnits.size} 个，含块级断点的文件 ${chunkUnitsByPath.size} 个`);

    // 跳过集合 = 文件级检查点 ∪ 历史已处理清单（老会话无检查点的文件仅跳过、结果无法还原）
    const skipPaths = new Set(fileUnits.keys());
    const processedList = session.results?.processedFilesList || [];
    for (const f of processedList) {
      if (f?.path) skipPaths.add(f.path);
    }

    // 同步 processedFilesList（页面可能在"保存检查点之后、记录清单之前"中断）
    const listPaths = new Set(processedList.map(f => f?.path));
    let synced = 0;
    for (const [path, unit] of fileUnits) {
      if (!listPaths.has(path)) {
        SessionStorage.addProcessedFile(sessionId, {
          path,
          name: path.split('/').pop(),
          defectsFound: (unit.defects || []).length,
        });
        synced++;
      }
    }
    if (synced > 0) console.log(`🧷 [断点续检] 已补记 ${synced} 个已完成文件的清单`);

    // 还原结果按分组聚合（供统一报告/流式单组报告/复检/ZIP 使用）
    const restoredByGroup = new Map();
    const bucketOf = (filePath) => {
      const parts = String(filePath).split('/').filter(p => p && p !== '.');
      return parts.length <= 1 ? { name: 'root', path: '.' } : { name: parts[0], path: parts[0] };
    };
    for (const [path, unit] of fileUnits) {
      const b = bucketOf(path);
      if (!restoredByGroup.has(b.name)) restoredByGroup.set(b.name, { groupPath: b.path, results: [] });
      restoredByGroup.get(b.name).results.push({
        file: { path, name: path.split('/').pop() },
        filePath: path,
        defects: unit.defects || [],
      });
    }
    const restoredBatches = Array.from(restoredByGroup.entries()).map(([groupName, v]) => ({
      groupName,
      groupPath: v.groupPath,
      results: v.results,
    }));

    // 重扫目录并过滤剩余工作集
    if (!options.directoryHandle) {
      throw new Error('恢复检测需要提供目录句柄（directoryHandle）');
    }
    const scanConfig = {
      fileTypes: session.config.fileTypes || ['.h', '.cpp', '.hpp', '.cc', '.cxx'],
      excludePatterns: session.config.excludePatterns || []
    };
    const { groups, rootFiles } = await scanDirectoryByGroups(options.directoryHandle, scanConfig);
    const remainingGroups = groups
      .map(g => ({ ...g, files: g.files.filter(f => !skipPaths.has(f.path)) }))
      .filter(g => g.files.length > 0);
    const remainingRootFiles = rootFiles.filter(f => !skipPaths.has(f.path));
    const remainingTotal = remainingGroups.reduce((sum, g) => sum + g.files.length, 0) + remainingRootFiles.length;
    console.log(`🧷 [断点续检] 待检测 ${remainingTotal} 个文件（已跳过 ${skipPaths.size} 个）`);

    if (remainingTotal === 0) {
      // 所有文件均已有结果（如复检阶段被中断）→ 仍走完整收尾（含复检/报告/ZIP）
      console.log('🧷 [断点续检] 检测部分已全部完成，直接进入报告/复检收尾阶段');
    }

    const resumeState = { sessionId, fileUnits, chunkUnitsByPath, skipPaths };
    return await this.startDetection({
      ...options,
      config: session.config, // 沿用中断前的检测配置
      resumeFromLast: false,
      _resumeContext: {
        session,
        groups: remainingGroups,
        rootFiles: remainingRootFiles,
        restoredBatches,
        resumeState,
        skipCount: skipPaths.size,
      },
    });
  }

  /**
   * 旧版恢复路径（无检查点数据时的兜底）：文件清单级跳过，不还原已处理文件的结果，
   * 恢复完成后不产出统一报告（历史行为，仅为兼容本功能上线前创建的会话保留）。
   */
  async _resumeFromSessionLegacy(sessionId, options) {
    const session = SessionStorage.load(sessionId);

    if (!session) {
      throw new Error('会话不存在');
    }

    // 旧版路径无检查点：清空恢复状态，避免误用上次运行的跳过集合/块级上下文
    this._resume = null;

    // Set as current session
    this.currentSession = session;
    
    // Update status to running
    SessionStorage.updateStatus(sessionId, SessionStatus.RUNNING);
    this.currentSession = SessionStorage.load(sessionId);

    // Register callbacks
    if (options.onProgress) {
      this.progressCallbacks.push(options.onProgress);
    }
    if (options.onStatusChange) {
      this.statusCallbacks.push(options.onStatusChange);
    }

    this.notifyStatusChange(SessionStatus.RUNNING);

    // Start resource monitoring
    resourceMonitorService.startMonitoring((warning) => {
      console.warn(`资源警告 [${warning.level}]: ${warning.message}`);
      
      if (warning.level === 'critical' && this.batchProcessor) {
        const newBatchSize = this.batchProcessor.adjustBatchSizeDynamic({
          availableMemory: warning.resourceInfo.availableMemory,
          avgFileSize: session.config.avgFileSize || 50
        });
        console.log(`由于资源限制，批处理大小已调整为: ${newBatchSize}`);
      }
    });

    try {
      // Get processed files list
      const processedFiles = session.results?.processedFilesList || [];
      const processedPaths = new Set(processedFiles.map(f => f.path));

      console.log(`恢复会话 ${sessionId}，已处理 ${processedFiles.length} 个文件`);

      // Scan directory again
      const scanConfig = {
        fileTypes: session.config.fileTypes || ['.h', '.cpp', '.hpp', '.cc', '.cxx'],
        excludePatterns: session.config.excludePatterns || []
      };
      
      const { groups, rootFiles } = await scanDirectoryByGroups(options.directoryHandle, scanConfig);
      
      // Filter out already processed files
      const filterProcessedFiles = (files) => {
        return files.filter(f => !processedPaths.has(f.path));
      };

      const remainingGroups = groups.map(g => ({
        ...g,
        files: filterProcessedFiles(g.files)
      })).filter(g => g.files.length > 0);

      const remainingRootFiles = filterProcessedFiles(rootFiles);

      const remainingTotal = remainingGroups.reduce((sum, g) => sum + g.files.length, 0) + remainingRootFiles.length;

      console.log(`剩余 ${remainingTotal} 个文件待处理`);

      if (remainingTotal === 0) {
        console.log('所有文件已处理完成');
        SessionStorage.updateStatus(sessionId, SessionStatus.COMPLETED);
        SessionStorage.updateProgress(sessionId, { percentage: 100 });
        this.currentSession = SessionStorage.load(sessionId);
        this.notifyStatusChange(SessionStatus.COMPLETED);
        resourceMonitorService.stopMonitoring();
        return this.currentSession;
      }

      // Initialize batch processor with resource-aware configuration
      this.batchProcessor = createBatchProcessor({
        batchSize: session.config.batchSize || 20,
        maxConcurrency: session.config.maxConcurrency || 1
      });

      // Process remaining groups
      for (let i = 0; i < remainingGroups.length; i++) {
        const group = remainingGroups[i];
        console.log(`处理分组 ${i + 1}/${remainingGroups.length}: ${group.name}`);
        
        await this.processGroup(
          group,
          options.directoryHandle,
          null  // 不传递 onReportGenerated，避免重复生成
        );
      }

      // Process remaining root files
      if (remainingRootFiles.length > 0) {
        console.log(`处理根目录文件: ${remainingRootFiles.length} 个`);
        const rootResult = await this.processGroup(
          { name: 'root', path: '.', files: remainingRootFiles },
          options.directoryHandle,
          null  // 不传递 onReportGenerated，避免重复生成
        );
      }

      // Complete session
      // 注：恢复路径不产出统一报告（processGroup 未传 onReportGenerated，缺陷数据不聚合），
      // 因此自动复检不覆盖本路径——复检中断/恢复的后果仅是"报告无 recheck 字段"，
      // 等价于未复检，不丢检测结果（方案 §8-1 已决：复检中断不做会话恢复）。
      SessionStorage.updateStatus(sessionId, SessionStatus.COMPLETED);
      SessionStorage.updateProgress(sessionId, { percentage: 100 });
      this.currentSession = SessionStorage.load(sessionId);
      this.notifyStatusChange(SessionStatus.COMPLETED);

      // Stop resource monitoring
      resourceMonitorService.stopMonitoring();
      
      // Log resource statistics
      const memoryStats = resourceMonitorService.getMemoryStats();
      console.log('资源使用统计:', memoryStats);
      
      console.log('恢复的检测完成');
      
      return this.currentSession;

    } catch (error) {
      console.error('恢复检测过程中发生错误:', error);
      
      // Stop resource monitoring
      resourceMonitorService.stopMonitoring();
      
      SessionStorage.updateStatus(sessionId, SessionStatus.FAILED, error.message);
      this.currentSession = SessionStorage.load(sessionId);
      this.notifyStatusChange(SessionStatus.FAILED);
      
      throw error;
    }
  }

  /**
   * Get session by ID
   * @param {string} sessionId - Session ID
   * @returns {Object|null} - Session or null
   */
  getSession(sessionId) {
    return SessionStorage.load(sessionId);
  }

  /**
   * Delete session by ID
   * @param {string} sessionId - Session ID
   * @returns {boolean} - Success status
   */
  deleteSession(sessionId) {
    // 断点续检：同步清理 IndexedDB 检查点（避免孤儿数据）
    resumeStore.deleteSessionUnits(sessionId).catch(() => { /* 清理失败忽略 */ });
    return SessionStorage.delete(sessionId);
  }

  /**
   * Get session statistics
   * @returns {Object} - Session statistics
   */
  getSessionStats() {
    return SessionStorage.getStats();
  }

  /**
   * Cleanup old sessions
   * @returns {Object} - Cleanup results
   */
  cleanupOldSessions() {
    return SessionStorage.cleanupOldSessions();
  }
}

// Export singleton instance
export const detectionOrchestrator = new DetectionOrchestratorImpl();

// Export factory function
export const createDetectionOrchestrator = () => {
  return new DetectionOrchestratorImpl();
};
