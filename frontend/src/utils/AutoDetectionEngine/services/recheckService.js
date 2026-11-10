/**
 * Recheck Service — 检测完成后的自动复检（"AI 裁决 AI"）
 *
 * 设计要点（doc/代码检测结果复核方案.md）：
 * - 复检输入 = 初检缺陷 + 函数级聚焦上下文（函数全文 + 配对头文件骨架），不重跑检测；
 * - 与初检共用同一 DualModeAIAdapter 单例与超时体系（10min 空闲看门狗在 adapter 内，此处 45min 总量兜底）；
 * - 严格串行（batchSize=1）：oMLX 1PP 单并发，并发会复刻超时雪崩事故；
 * - 窗口预算硬约束：review prompt ≤5000 字符，单元 user ≤34K 字符（≈8.5K token，16K 窗口的 ~53%+system），
 *   超预算降级链：砍头骨架 → 缩小函数片段 → 截断缺陷描述，永不触发 ollama truncating input；
 * - 失败显式化：单元失败记录进 report.failures 后继续下一单元，整轮异常由调用方 try/catch 降级为"无 recheck 字段"；
 * - 不修改 defects 原始字段，只附加 defect.recheck（RecheckVerdict）。
 */

import { getFileContent } from './fileMonitorService.js';
import { getCodeReviewAIService, withLineNumbers } from './codeDetectionService.js';
import { extractHeaderSkeleton } from '../context/headerSkeletonExtractor.js';
import { detectUserLanguage } from '../utils/languageDetector.js';
import { serverLog } from './serverLogService.js';

// ===== 常量（窗口预算总账，见方案 §3.9）=====
const REVIEW_PROMPT_MAX_CHARS = 5000;   // system：复检提示词硬上限
const FUNCTION_MAX_CHARS = 20000;       // 函数全文 ≈5K token（代码 ~4 chars/token）
const SKELETON_MAX_CHARS = 6000;        // 头骨架 ≈1.5K token
const DEFECT_SNIPPET_MAX_CHARS = 400;   // 单条缺陷 snippet 截断
const USER_TOTAL_MAX_CHARS = 34000;     // user 合计 ≈8.5K token（不含 system）
const USER_HARD_MAX_CHARS = 40000;      // 最终安全阀（再超则截断函数文本）
const MAX_DEFECTS_PER_UNIT = 6;         // 单元缺陷数上限（防裁决项过多输出截断）
const MAX_FUNCTION_LINES = 600;         // 超过则切 ±100 行片段
const FILE_LEVEL_WINDOW = 40;           // 文件级单元：缺陷行 ±40 行
const CHAT_TIMEOUT = 2700000;           // 45min 总量兜底（与初检/大文件链路对齐）

const VALID_VERDICTS = new Set([
  'confirmed',
  'partial',
  'false_positive',
  'insufficient_evidence',
]);

// ===== 模块级状态 =====
let logging = serverLog || null; // 默认复用 serverLogService 单例（与 orchestrator 同源），initialize 可覆盖
let promptCache = {}; // lang -> prompt text

/**
 * 初始化（与其它 service 同构；adapter 优先复用 codeDetectionService 已注入的单例）
 * @param {Object} [aiService] - AI 服务实例（DualModeAIAdapter 包装）
 * @param {Object} [logService] - 日志服务
 */
export function initialize(aiService, logService) {
  if (logService) logging = logService;
  // aiService 仅作兜底；getCodeReviewAIService() 保证与初检同一 adapter 单例
  moduleAdapter = aiService || null;
}

let moduleAdapter = null;

function getAdapter() {
  const svc = moduleAdapter || getCodeReviewAIService();
  return svc?.adapter || null;
}

function resolveModelName() {
  const svc = moduleAdapter || getCodeReviewAIService();
  return (
    svc?.modelInfo?.model ||
    svc?.model ||
    svc?.getModel?.() ||
    'direct-ai'
  );
}

// ---------------------------------------------------------------------------
// Prompt 加载（复用 /api/prompts 链路，失败回退内置精简版）
// ---------------------------------------------------------------------------

/**
 * 内置兜底复检提示词（服务端 /api/prompts 不可达时使用；精简版，与 cpp_review_prompt.md 立场一致）
 */
function getFallbackRecheckPrompt(lang) {
  if (lang === 'zh') {
    return `你是C++/UE代码检测复核专家。下面给你初检缺陷列表和所在函数源码，逐条裁决是否真实成立。
立场：默认怀疑，举证责任在初检结论——必须用本函数内可见代码证据证实，证不实即否决。
误报清单（命中即倾向 false_positive，除非有反证）：1.IsEmpty()==false 即蕴含内容可用；2.构造期 CreateDefaultSubobject/SetDefaultSubobjectClass 组件引擎保证存在，逐处判空是噪音，BeginPlay 赋值后解引用即安全；3.UHT 生成代码合法（Super typedef、TWeakObjectPtr::operator->、Execute_ 静态函数经实例调用不解引用）；4.UObject 成员清零，未初始化 UPROPERTY 指针是 nullptr 不是垃圾值；5.snippet 可能截断在清理代码前，必须在函数全文确认清理缺失才可 confirm；6.#if 0/无条件 return 后的死代码不可达；7.StaticEnum 恒非空、UPROPERTY 强引用、SetTimer 弱引用自清、SpawnActor null Class 返回 nullptr 非崩溃；8.浮点除零得 NaN 非"崩溃"、return void 表达式合法；9.无行号/模板句 suggestedFix/Risk 错位的占位条目直接 false_positive；10.P0 需必现崩溃级证据，理论可能应降 P2/P3。
verdict 口径：confirmed=真实且描述等级基本准确；partial=问题存在但夸大有偏，需修正；false_positive=不构成缺陷；insufficient_evidence=上下文不足以判断。
要求：reason 必须引用具体行号/代码；仅 confirmed/partial 给 correctedRiskLevel(P0-P3/Info)，仅 partial 给 correctedDescription。
只输出一个 JSON 对象：{"verdicts":[{"no":1,"verdict":"confirmed","reason":"...","correctedRiskLevel":"P2","correctedDescription":"..."}]}，每条缺陷都必须有对应条目。`;
  }
  return `You are a C++/UE code detection review expert. Given initial-detection defects and the containing function source, adjudicate each one.
Stance: default skepticism; the burden of proof lies with the initial detection — confirm only with visible code evidence in this function.
False-positive checklist (a hit favors false_positive unless countered): 1. IsEmpty()==false implies usable content; 2. constructor-created components (CreateDefaultSubobject/SetDefaultSubobjectClass) are engine-guaranteed, per-site null checks are noise, pointers assigned in BeginPlay are safe after assignment; 3. UHT-generated code is legal (Super typedef, TWeakObjectPtr::operator->, Execute_ statics called via instance never dereference); 4. UObject members are zeroed — uninitialized UPROPERTY pointers are nullptr, not garbage; 5. snippets may be truncated before cleanup — confirm only if cleanup is truly missing in the full function; 6. dead code after #if 0 / unconditional return is unreachable; 7. StaticEnum never null, UPROPERTY strong refs, SetTimer weak refs self-clear, SpawnActor with null Class returns nullptr; 8. float /0 yields NaN not a "crash", return void-expression is legal; 9. entries without line numbers / template suggestedFix / mismatched Risk are false_positive; 10. P0 requires guaranteed-crash evidence, theoretical possibility is P2/P3.
Verdicts: confirmed (real, description accurate); partial (real but exaggerated — provide corrections); false_positive; insufficient_evidence.
reason must cite concrete lines/code; correctedRiskLevel (P0-P3/Info) only for confirmed/partial; correctedDescription only for partial.
Output exactly one JSON object: {"verdicts":[{"no":1,"verdict":"confirmed","reason":"...","correctedRiskLevel":"P2","correctedDescription":"..."}]} — one entry per defect, no omissions.`;
}

/**
 * 获取复检 system prompt（走服务端 /api/prompts，按语言选择 type；失败回退内置版）
 * @param {string} [lang] - 'zh' | 'en'，缺省自动探测
 * @returns {Promise<string>}
 */
export async function getRecheckPrompt(lang) {
  const resolved = lang || (detectUserLanguage() === 'zh' ? 'zh' : 'en');
  if (promptCache[resolved]) return promptCache[resolved];

  const type = resolved === 'zh' ? 'cpp_review' : 'cpp_review_en';
  try {
    const response = await fetch(`/api/prompts/ue-static-defect?type=${type}&lang=${resolved}`);
    if (response.ok) {
      const prompt = await response.text();
      if (prompt && prompt.length > 200) {
        // 体积护栏：服务端文件若膨胀超过预算，截断并告警（防 16K 窗口事故重演）
        if (prompt.length > REVIEW_PROMPT_MAX_CHARS) {
          logging?.warn?.(`⚠ 复检 prompt 体积 ${prompt.length} 超预算 ${REVIEW_PROMPT_MAX_CHARS}，已截断`);
          promptCache[resolved] = prompt.slice(0, REVIEW_PROMPT_MAX_CHARS);
        } else {
          promptCache[resolved] = prompt;
        }
        return promptCache[resolved];
      }
    }
    throw new Error(`prompt fetch failed: ${response.status}`);
  } catch (err) {
    logging?.warn?.('复检 prompt 从 API 加载失败，使用内置兜底版:', err?.message || err);
    promptCache[resolved] = getFallbackRecheckPrompt(resolved);
    return promptCache[resolved];
  }
}

// ---------------------------------------------------------------------------
// 函数边界提取（轻量扫描器；类/命名空间骨架工具不提供函数区间，此处自建）
// ---------------------------------------------------------------------------

/**
 * 提取文件中所有函数体的行区间（1-based，含签名行到闭括号行）。
 * 轻量启发式：注释/字符串感知的花括号配对 + 函数签名模式识别。
 * 识别失败（找不到包含缺陷行的函数）由调用方降级为文件级单元。
 * @param {string} fileContent
 * @returns {Array<{name: string, startLine: number, endLine: number}>}
 */
export function extractFunctionRanges(fileContent) {
  const lines = String(fileContent ?? '').split('\n');
  const total = lines.length;
  const ranges = [];

  let inBlockComment = false;
  let inString = false;
  // 函数栈：{ name, startLine, openDepth }
  const fnStack = [];
  // 待匹配的签名缓冲（跨多行签名）
  let sigBuffer = [];
  let sigStartLine = 0;
  let depth = 0;

  const CONTROL_KEYWORDS = /^(if|for|while|switch|catch|do|else|return|namespace|class|struct|enum|union|using|template|typedef|static_assert|decltype|operator new|operator delete)\b/;
  const SIG_HAS_PAREN = /\(/;
  const SIG_HAS_CLOSE = /\)/;

  const signatureName = (buf) => {
    const joined = buf.join(' ').trim();
    // 取 "(" 之前的头段，匹配最后一个标识符（A::B::Tick → Tick；operator() → operator；~Ctor）
    const parenIdx = joined.indexOf('(');
    if (parenIdx <= 0) return null;
    const head = joined.slice(0, parenIdx).trim();
    // 不含 ':' 于续字符：跳过命名空间/类限定符，锚定最末标识符
    const m = head.match(/([A-Za-z_~][\w]*)\s*$/);
    return m ? m[1] : null;
  };

  const isFunctionSignature = (buf) => {
    const joined = buf.join(' ').trim();
    if (!joined || !SIG_HAS_PAREN.test(joined) || !SIG_HAS_CLOSE.test(joined)) return false;
    if (CONTROL_KEYWORDS.test(joined)) return false;
    if (/^[[]/.test(joined)) return false; // lambda 字面量起始
    if (/\]\s*\(/.test(joined)) return false; // lambda 参数列表 [](int a)
    if (/\)\s*\(/.test(joined)) return false; // 函数调用/宏调用链 f(x)(y)
    if (/^\}/.test(joined)) return false;
    return true;
  };

  for (let i = 0; i < total; i++) {
    const raw = lines[i];
    const lineNo = i + 1;

    // 剥离注释与字符串（状态跨行）
    let processed = '';
    let j = 0;
    const n = raw.length;
    while (j < n) {
      const c = raw[j];
      const c2 = j + 1 < n ? raw[j + 1] : '';
      if (inBlockComment) {
        if (c === '*' && c2 === '/') { inBlockComment = false; j += 2; continue; }
        j += 1; continue;
      }
      if (inString) {
        if (c === '\\') { j += 2; continue; }
        if (c === '"') inString = false;
        j += 1; continue;
      }
      if (c === '/' && c2 === '/') break;
      if (c === '/' && c2 === '*') { inBlockComment = true; j += 2; continue; }
      if (c === '"') { inString = true; j += 1; continue; }
      processed += c;
      j += 1;
    }

    const trimmed = processed.trim();

    // 语句终结：签名缓冲作废
    if (trimmed.endsWith(';')) {
      sigBuffer = [];
      continue;
    }

    // 累积候选签名行（包含 "(" 或正在累积中且尚未遇到 "{"）
    if (SIG_HAS_PAREN.test(trimmed) || (sigBuffer.length > 0 && !trimmed.startsWith('{'))) {
      if (sigBuffer.length === 0) sigStartLine = lineNo;
      sigBuffer.push(trimmed);
    }

    let opens = 0;
    let closes = 0;
    for (const ch of processed) {
      if (ch === '{') opens += 1;
      else if (ch === '}') closes += 1;
    }

    // 遇到 "{"：若签名缓冲是函数签名 → 记录函数区间并入栈
    if (opens > 0 && sigBuffer.length > 0 && isFunctionSignature(sigBuffer)) {
      const name = signatureName(sigBuffer) || '(anonymous)';
      fnStack.push({ name, startLine: sigStartLine, openDepth: depth });
      ranges.push({ name, startLine: sigStartLine, endLine: 0 });
      sigBuffer = [];
    } else if (opens > 0) {
      // 非函数开括号（类体/控制流/初始化列表等）：签名缓冲作废
      if (sigBuffer.length > 0 && !SIG_HAS_CLOSE.test(sigBuffer.join(' '))) {
        // 签名跨行尚未闭合括号，保留缓冲等下一行
      } else {
        sigBuffer = [];
      }
    }

    depth += opens - closes;

    // 闭括号：弹出深度回落的函数
    while (closes > 0 && fnStack.length > 0 && depth <= fnStack[fnStack.length - 1].openDepth) {
      const fn = fnStack.pop();
      const rec = ranges.find((r) => r.name === fn.name && r.startLine === fn.startLine && r.endLine === 0);
      if (rec) rec.endLine = lineNo;
      closes -= 1;
    }
  }

  // 未闭合的（文件截断等）标记 endLine 为文件末行
  for (const r of ranges) {
    if (!r.endLine) r.endLine = total;
  }
  return ranges.filter((r) => r.endLine >= r.startLine);
}

/**
 * 找到包含指定行的最内层函数区间
 * @param {Array} ranges extractFunctionRanges 结果
 * @param {number} line
 */
export function findFunctionForLine(ranges, line) {
  let best = null;
  for (const r of ranges) {
    if (line >= r.startLine && line <= r.endLine) {
      if (!best || r.endLine - r.startLine < best.endLine - best.startLine) best = r;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// 复检单元构建
// ---------------------------------------------------------------------------

/**
 * 从缺陷的 lines 字段解析首个行号（"L120"、"L118-L125"、"120-125" 等）
 * @param {Object} defect
 * @returns {number|null}
 */
export function parseDefectLine(defect) {
  const raw = String(defect?.lines || '');
  const m = raw.match(/(\d+)/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * 单元内缺陷的本地编号分配（模型裁决输出的 no 与此对应）
 * @param {Object} defect 初检缺陷
 * @param {number} localNo 单元内本地编号（1 起）
 */
function toLocalDefect(defect, localNo) {
  const snippet = String(defect.snippet || '');
  return {
    no: localNo,
    category: defect.category || 'CLASS',
    function: defect.function || '',
    lines: defect.lines || '',
    riskLevel: defect.riskLevel || '',
    risk: String(defect.risk || '').slice(0, 600),
    howToTrigger: String(defect.howToTrigger || '').slice(0, 400),
    snippet: snippet.length > DEFECT_SNIPPET_MAX_CHARS
      ? snippet.slice(0, DEFECT_SNIPPET_MAX_CHARS) + '…'
      : snippet,
  };
}

/**
 * 构建复检单元：按 (file, function) 分组；定位失败降级文件级单元；>6 条拆分。
 *
 * @param {Object} report 初检报告（含 defects）
 * @param {Function} fileContentProvider - (filePath) => Promise<string>（浏览器/Node 各自适配）
 * @returns {Promise<Array<Object>>} RecheckUnit[]
 */
export async function buildRecheckUnits(report, fileContentProvider) {
  const defects = report?.defects || [];
  if (defects.length === 0) return [];

  // 按文件分组
  const byFile = new Map();
  for (const d of defects) {
    const file = String(d.file || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!file) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push(d);
  }

  const units = [];

  for (const [file, fileDefects] of byFile) {
    let content = null;
    try {
      content = await fileContentProvider(file);
    } catch {
      content = null;
    }

    // 文件不可读 → 文件级单元（无源码上下文，依赖缺陷自带 snippet）
    if (!content) {
      units.push({
        unitId: `${file}#unread`,
        file,
        functionRange: null,
        functionText: null,
        fileContent: null,
        headerSkeleton: '',
        isFragment: true,
        unreadable: true,
        defects: fileDefects,
      });
      continue;
    }

    const fnRanges = extractFunctionRanges(content);
    const lineCount = content.split('\n').length;

    // 头骨架（配对 .h/.hpp/.hxx，仅用于声明上下文；读不到由 provider 内部返回 null）
    let headerSkeleton = '';
    try {
      const headerContent = await fileContentProvider(file, { header: true });
      if (headerContent) {
        headerSkeleton = extractHeaderSkeleton(headerContent, { maxChars: SKELETON_MAX_CHARS });
      }
    } catch {
      headerSkeleton = '';
    }

    // 函数级分组
    const byFunction = new Map();
    const fileLevel = [];
    for (const d of fileDefects) {
      const line = parseDefectLine(d);
      const fn = line ? findFunctionForLine(fnRanges, line) : null;
      if (fn) {
        const key = `${fn.name}@${fn.startLine}`;
        if (!byFunction.has(key)) byFunction.set(key, { fn, defects: [] });
        byFunction.get(key).defects.push(d);
      } else {
        fileLevel.push(d);
      }
    }

    for (const [key, { fn, defects: fnDefects }] of byFunction) {
      // 函数文本（超 600 行 → 缺陷行 ±100 片段）
      let fnText = content
        .split('\n')
        .slice(fn.startLine - 1, fn.endLine)
        .join('\n');
      let isFragment = false;
      if (fn.endLine - fn.startLine + 1 > MAX_FUNCTION_LINES) {
        const firstLine = parseDefectLine(fnDefects[0]) || fn.startLine;
        const from = Math.max(fn.startLine, firstLine - 100);
        const to = Math.min(fn.endLine, firstLine + 100);
        fnText = content.split('\n').slice(from - 1, to).join('\n');
        isFragment = true;
      }

      pushUnits(units, {
        unitId: `${file}#${key}`,
        file,
        functionRange: fn,
        functionText: fnText,
        fileContent: null,
        headerSkeleton,
        isFragment,
        unreadable: false,
      }, fnDefects);
    }

    // 文件级单元：头骨架 + 每条缺陷 ±40 行窗口
    if (fileLevel.length > 0) {
      pushUnits(units, {
        unitId: `${file}#file`,
        file,
        functionRange: null,
        functionText: null,
        fileContent: content,
        headerSkeleton,
        isFragment: true,
        unreadable: false,
      }, fileLevel, lineCount);
    }
  }

  return units;
}

/**
 * 产出单元（含 >6 条拆分）并分配本地编号
 */
function pushUnits(units, unitTemplate, defects, fileLineCount) {
  for (let i = 0; i < defects.length; i += MAX_DEFECTS_PER_UNIT) {
    const chunk = defects.slice(i, i + MAX_DEFECTS_PER_UNIT);
    const localDefects = chunk.map((d, idx) => ({
      defect: d,
      local: toLocalDefect(d, idx + 1),
    }));
    const suffix = defects.length > MAX_DEFECTS_PER_UNIT ? `-${Math.floor(i / MAX_DEFECTS_PER_UNIT) + 1}` : '';
    units.push({
      ...unitTemplate,
      unitId: unitTemplate.unitId + suffix,
      fileLineCount: fileLineCount || null,
      entries: localDefects,
    });
  }
}

// ---------------------------------------------------------------------------
// Prompt 构建（预算降级链）
// ---------------------------------------------------------------------------

/**
 * 文件级单元：取某条缺陷 ±40 行窗口文本
 */
function fileLevelWindow(unit, line) {
  const lines = unit.fileContent.split('\n');
  const from = Math.max(1, line - FILE_LEVEL_WINDOW);
  const to = Math.min(lines.length, line + FILE_LEVEL_WINDOW);
  return { text: lines.slice(from - 1, to).join('\n'), from, to };
}

/**
 * 构建单元 user prompt（含预算校验与降级）
 * @param {Object} unit buildRecheckUnits 产物
 * @param {string} lang
 * @returns {Promise<string>}
 */
export async function buildUnitPrompt(unit, lang) {
  const zh = (lang || detectUserLanguage()) === 'zh';
  const parts = [];

  if (zh) {
    parts.push(`请复核以下初检缺陷。文件：${unit.file}${unit.functionRange ? `，函数：${unit.functionRange.name}（L${unit.functionRange.startLine}-L${unit.functionRange.endLine}）` : '（未能定位到函数，提供缺陷行附近片段）'}`);
  } else {
    parts.push(`Recheck the following initial-detection defects. File: ${unit.file}${unit.functionRange ? `, function: ${unit.functionRange.name} (L${unit.functionRange.startLine}-L${unit.functionRange.endLine})` : ' (function not located; per-defect window provided)'}`);
  }

  // ---- 代码上下文 ----
  if (unit.unreadable) {
    parts.push(zh
      ? '⚠ 源文件当前不可读（可能已移动/删除），只能依据缺陷自带 snippet 裁决；证据不足时用 insufficient_evidence。'
      : '⚠ Source file unreadable (moved/deleted?); adjudicate from the defect snippet only, use insufficient_evidence when evidence is insufficient.');
  } else if (unit.functionText != null) {
    if (unit.isFragment) {
      parts.push(zh ? '（以下为函数片段，非完整函数）' : ' (function fragment, not the full function)');
    }
    let code = withLineNumbers(unit.functionText, unit.functionRange ? unit.functionRange.startLine : 1);
    if (code.length > FUNCTION_MAX_CHARS) {
      // 二次降级：截断到预算（保留头部——签名与入口判空最常被引用）
      code = code.slice(0, FUNCTION_MAX_CHARS) + (zh ? '\n…（已达上下文预算上限，后续截断）' : '\n… (context budget reached, truncated)');
    }
    parts.push('```cpp\n' + code + '\n```');
  } else if (unit.fileContent) {
    // 文件级单元：每条缺陷一个 ±40 行窗口
    const windows = [];
    for (const { local } of unit.entries) {
      const line = parseDefectLine(local) || 1;
      const w = fileLevelWindow(unit, line);
      windows.push(zh
        ? `【缺陷 no.${local.no}（L${local.lines}）上下文 L${w.from}-L${w.to}】\n\`\`\`cpp\n${withLineNumbers(w.text, w.from)}\n\`\`\``
        : `[Defect no.${local.no} (L${local.lines}) context L${w.from}-L${w.to}]\n\`\`\`cpp\n${withLineNumbers(w.text, w.from)}\n\`\`\``);
    }
    parts.push(windows.join('\n\n'));
  }

  // ---- 头骨架（预算降级链第一刀：总量超限时砍掉）----
  let userLen = parts.join('\n\n').length;
  if (unit.headerSkeleton && userLen + unit.headerSkeleton.length <= USER_TOTAL_MAX_CHARS) {
    parts.push(zh ? `**配对头文件骨架**：\n\`\`\`cpp\n${unit.headerSkeleton}\n\`\`\`` : `**Paired header skeleton**:\n\`\`\`cpp\n${unit.headerSkeleton}\n\`\`\``);
    userLen = parts.join('\n\n').length;
  }

  // ---- 缺陷列表 ----
  const defectList = unit.entries.map(({ local }) => JSON.stringify(local)).join(',\n');
  parts.push((zh ? '**待裁决的初检缺陷列表**（no 为本地编号，裁决输出的 no 与之一一对应）：\n[' : '**Initial-detection defects to adjudicate** (no is the local id; verdict no must map one-to-one):\n[') + defectList + ']');

  // ---- 最终安全阀 ----
  let prompt = parts.join('\n\n');
  if (prompt.length > USER_HARD_MAX_CHARS) {
    prompt = prompt.slice(0, USER_HARD_MAX_CHARS) + (zh ? '\n…（已达硬预算上限）' : '\n… (hard budget reached)');
    logging?.warn?.(`⚠ 复检单元 ${unit.unitId} prompt 达硬预算上限，已截断`);
  }
  return prompt;
}

// ---------------------------------------------------------------------------
// 裁决解析（宽松回退，参照初检 parseDefectDetectionResults 经验）
// ---------------------------------------------------------------------------

/**
 * 解析模型裁决输出
 * @param {string} rawText 模型原始输出
 * @param {Object} unit 所属单元
 * @returns {{verdicts: Array, parseError: string|null}}
 */
export function parseVerdicts(rawText, unit) {
  const out = { verdicts: [], parseError: null };
  const text = String(rawText || '');
  if (!text.trim()) {
    out.parseError = 'empty response';
    return out;
  }

  // 剥 ``` 围栏
  const stripped = text.replace(/```[a-zA-Z]*\n?/g, '').trim();

  let data = null;
  // 1) 整体 JSON
  const firstBrace = stripped.indexOf('{');
  const lastBrace = stripped.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      data = JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
    } catch { data = null; }
  }
  // 2) 顶层数组
  if (!data) {
    const firstArr = stripped.indexOf('[');
    const lastArr = stripped.lastIndexOf(']');
    if (firstArr >= 0 && lastArr > firstArr) {
      try {
        data = JSON.parse(stripped.slice(firstArr, lastArr + 1));
      } catch { data = null; }
    }
  }
  // 3) 逐对象正则提取（宽松回退）
  let rawVerdicts = null;
  if (data) {
    rawVerdicts = Array.isArray(data) ? data : (Array.isArray(data.verdicts) ? data.verdicts : null);
  }
  if (!rawVerdicts) {
    rawVerdicts = [];
    const re = /\{\s*"no"\s*:\s*[^{}]*\}/g;
    for (const m of stripped.match(re) || []) {
      try { rawVerdicts.push(JSON.parse(m)); } catch { /* skip */ }
    }
    if (rawVerdicts.length === 0) {
      out.parseError = 'no parsable verdict object';
      return out;
    }
  }

  const validNos = new Set(unit.entries.map(({ local }) => local.no));
  for (const v of rawVerdicts) {
    if (!v || typeof v !== 'object') continue;
    let no = parseInt(v.no, 10);
    if (!Number.isFinite(no) || !validNos.has(no)) continue; // no 不在本单元 → 丢弃

    let verdict = String(v.verdict || '').trim().toLowerCase();
    // 常见同义词归一
    if (verdict === 'confirm' || verdict === 'true') verdict = 'confirmed';
    if (verdict === 'false-positive' || verdict === 'fp' || verdict === 'false positive') verdict = 'false_positive';
    if (verdict === 'insufficient' || verdict === 'insufficient evidence' || verdict === 'unknown') verdict = 'insufficient_evidence';
    if (!VALID_VERDICTS.has(verdict)) continue;

    const reason = String(v.reason || '').trim();
    // confirmed/partial 必须有引用代码的 reason，否则降级 insufficient_evidence
    let finalVerdict = verdict;
    let finalReason = reason;
    if ((verdict === 'confirmed' || verdict === 'partial') && !reason) {
      finalVerdict = 'insufficient_evidence';
      finalReason = '(模型未给出代码证据，按证据不足处理)';
    }

    out.verdicts.push({
      no,
      verdict: finalVerdict,
      reason: finalReason,
      correctedRiskLevel: verdict === 'false_positive' || verdict === 'insufficient_evidence'
        ? undefined
        : (String(v.correctedRiskLevel || '').trim() || undefined),
      correctedDescription: verdict === 'partial' ? (String(v.correctedDescription || '').trim() || undefined) : undefined,
    });
  }

  if (out.verdicts.length === 0) {
    out.parseError = 'no verdict matched unit defects';
  }
  return out;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 归一化 usage 字段（ollama prompt_eval_count/eval_count 与 OpenAI prompt_tokens/completion_tokens 两种形态）
 */
function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const p = usage.promptTokens ?? usage.prompt_tokens ?? usage.prompt_eval_count ?? 0;
  const c = usage.completionTokens ?? usage.completion_tokens ?? usage.eval_count ?? 0;
  if (!p && !c) return null;
  return { promptTokens: p, completionTokens: c, totalTokens: (p + c) };
}

/**
 * 运行自动复检（串行，batchSize=1）
 *
 * @param {Object} report 初检报告（defects 会被就地附加 recheck 字段；failures/summary.recheck 就地更新）
 * @param {Object} options
 * @param {Function} [options.fileContentProvider] - (filePath, {header}) => Promise<string|null>；缺省用 directoryHandle
 * @param {FileSystemDirectoryHandle} [options.directoryHandle] - 检测根目录句柄
 * @param {Function} [options.onProgress] - (done, total, unitId) 每单元完成回调
 * @param {Function} [options.onUnitVerdict] - (unitId, verdicts) 流式回填回调
 * @param {AbortSignal} [options.signal] - 取消信号（与初检同信号）
 * @param {string} [options.lang] - 'zh' | 'en'
 * @returns {Promise<Object>} RecheckSummary
 */
export async function runAutoRecheck(report, options = {}) {
  const {
    fileContentProvider,
    directoryHandle = null,
    onProgress = null,
    onUnitVerdict = null,
    signal = null,
    lang = null,
  } = options;

  const defects = report?.defects || [];
  const summary = {
    total: defects.length,
    checked: 0,
    failedUnits: 0,
    confirmed: 0,
    partial: 0,
    falsePositive: 0,
    insufficientEvidence: 0,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, calls: 0 },
    model: resolveModelName(),
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    cancelled: false,
  };

  if (defects.length === 0) return summary;

  if (!report.failures) report.failures = [];
  if (!report.summary) report.summary = {};

  const adapter = getAdapter();
  if (!adapter || typeof adapter.chat !== 'function') {
    report.failures.push({
      scope: 'recheck',
      message: '复检失败：AI adapter 未初始化',
      at: new Date().toISOString(),
    });
    logging?.error?.('❌ 复检失败：AI adapter 未初始化');
    summary.failedUnits = 1;
    report.summary.recheck = summary;
    return summary;
  }

  // 文件内容提供器：优先外部注入（评测脚本/Node），否则用 directoryHandle
  const provider = fileContentProvider || (async (filePath, opts = {}) => {
    if (!directoryHandle) return null;
    const path = String(filePath || '').replace(/\\/g, '/');
    const readAt = async (p) => {
      const parts = p.split('/').filter(Boolean);
      let handle = directoryHandle;
      for (let i = 0; i < parts.length - 1; i++) handle = await handle.getDirectoryHandle(parts[i]);
      const fh = await handle.getFileHandle(parts[parts.length - 1]);
      return await (await fh.getFile()).text();
    };
    if (opts.header) {
      const base = path.replace(/\.(cpp|cc|cxx)$/i, '');
      for (const ext of ['.h', '.hpp', '.hxx']) {
        try { return await readAt(base + ext); } catch { /* next */ }
      }
      return null;
    }
    return await readAt(path);
  });

  logging?.info?.(`🔁 开始自动复检：${defects.length} 条缺陷`);

  const units = await buildRecheckUnits(report, provider);
  const total = units.length;
  let done = 0;

  for (const unit of units) {
    if (signal?.aborted) {
      summary.cancelled = true;
      report.failures.push({
        scope: 'recheck',
        message: `复检被取消（已完成 ${done}/${total} 单元，剩余缺陷未裁决）`,
        at: new Date().toISOString(),
      });
      break;
    }

    try {
      const systemPrompt = await getRecheckPrompt(lang);
      const userPrompt = await buildUnitPrompt(unit, lang);
      const messageHistory = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ];

      // 45min 总量兜底（空闲看门狗在 adapter 内），与初检 runSingleSample 同构
      const result = await Promise.race([
        adapter.chat(messageHistory, { signal }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('AI复检超时')), CHAT_TIMEOUT)),
      ]);

      const rawText = result?.content || result?.fullText || '';
      const usage = normalizeUsage(result?.usage);
      if (usage) {
        summary.tokenUsage.promptTokens += usage.promptTokens;
        summary.tokenUsage.completionTokens += usage.completionTokens;
        summary.tokenUsage.totalTokens += usage.totalTokens;
        summary.tokenUsage.calls += 1;
      }

      const { verdicts, parseError } = parseVerdicts(rawText, unit);
      if (parseError) {
        throw new Error(`裁决解析失败: ${parseError}（响应 ${rawText.length} 字符）`);
      }

      // 回填 defect.recheck
      const byNo = new Map(unit.entries.map(({ local, defect }) => [local.no, defect]));
      for (const v of verdicts) {
        const defect = byNo.get(v.no);
        if (!defect) continue;
        defect.recheck = {
          verdict: v.verdict,
          reason: v.reason || '',
          correctedRiskLevel: v.correctedRiskLevel,
          correctedDescription: v.correctedDescription,
          checkedAt: new Date().toISOString(),
          model: summary.model,
        };
        summary.checked += 1;
        if (v.verdict === 'confirmed') summary.confirmed += 1;
        else if (v.verdict === 'partial') summary.partial += 1;
        else if (v.verdict === 'false_positive') summary.falsePositive += 1;
        else summary.insufficientEvidence += 1;
      }

      onUnitVerdict?.(unit.unitId, verdicts);
    } catch (err) {
      // 单元失败：显式记录后继续下一单元（不重试，防雪崩）
      const msg = err?.name === 'AbortError'
        ? '复检单元被取消'
        : `复检单元失败: ${err?.message || err}`;
      report.failures.push({
        scope: `recheck:${unit.unitId}`,
        message: msg,
        at: new Date().toISOString(),
      });
      summary.failedUnits += 1;
      logging?.error?.(`⚠ ${msg}`);
    } finally {
      done += 1;
      onProgress?.(done, total, unit.unitId);
    }
  }

  summary.finishedAt = new Date().toISOString();
  report.summary.recheck = summary;
  logging?.info?.(
    `🔁 复检完成：裁决 ${summary.checked}/${summary.total}（确认 ${summary.confirmed} / 部分 ${summary.partial} / 误报 ${summary.falsePositive} / 证据不足 ${summary.insufficientEvidence}，失败单元 ${summary.failedUnits}）`
  );
  return summary;
}

const recheckService = {
  initialize,
  getRecheckPrompt,
  extractFunctionRanges,
  findFunctionForLine,
  parseDefectLine,
  buildRecheckUnits,
  buildUnitPrompt,
  parseVerdicts,
  runAutoRecheck,
};

export default recheckService;
