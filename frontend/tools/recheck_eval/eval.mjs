/**
 * 复检（AI 裁决 AI）一致性评测脚本 —— 方案 §6 / M2
 *
 * 用途：对基准批次（检测缺陷 dump + 人工复核 verdict + 源码快照）重跑 recheckService
 * 的真实单元构建与裁决解析逻辑，把 AI verdict 与人工 verdict 对齐，产出一致率矩阵：
 *   - 核心指标：误报检出率（人工 false_positive 中 AI 也判 false_positive 的比例）
 *   - 护栏指标：确认保留率（人工 confirmed 中 AI 判 confirmed/partial 的比例，目标 ≥90%）
 *
 * 用法（在 frontend/ 目录下执行，需 node ≥18）：
 *   node tools/recheck_eval/eval.mjs --dry-run                 # 只验证数据管道（不调 AI）
 *   node tools/recheck_eval/eval.mjs --ai http://192.168.6.101:11434/v1 --model gemma4-31b
 *   node tools/recheck_eval/eval.mjs --ai <base> --model <m> --apikey <k> --batch fts_2026-10-28_workbuddy-null --limit 5
 *
 * 依赖：无第三方依赖（复检服务通过源码剥离加载；CSV 手工解析）。
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_ROOT = path.resolve(__dirname, '..', '..');
const RECHECK_SERVICE = path.join(FRONTEND_ROOT, 'src', 'utils', 'AutoDetectionEngine', 'services', 'recheckService.js');
const REVIEW_PROMPT_ZH = path.join(FRONTEND_ROOT, 'src', 'utils', 'AutoDetectionEngine', 'prompts', 'cpp_review_prompt.md');

// ---------------------------------------------------------------------------
// CLI 参数
// ---------------------------------------------------------------------------
function parseArgs() {
  const args = { base: 'F:/gitee/result_check', out: path.join(__dirname, 'recheck_eval_out'), batches: [], limit: 0, dryRun: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--base') args.base = argv[++i];
    else if (a === '--ai') args.aiBase = argv[++i];
    else if (a === '--model') args.model = argv[++i];
    else if (a === '--apikey') args.apikey = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--limit') args.limit = parseInt(argv[++i], 10) || 0;
    else if (a === '--batch') args.batches.push(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('See README.md in this directory.');
      process.exit(0);
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// 加载 recheckService 真实实现（剥离浏览器 import + 注入 Node 桩）
// 与生产代码同一份源文本，保证评测即生产行为。
// ---------------------------------------------------------------------------
async function loadRecheckService() {
  const NL = String.fromCharCode(10);
  const stubs = [
    "const getFileContent = async () => null;",
    "const getCodeReviewAIService = () => null;",
    "const withLineNumbers = (raw, startLine = 1) => String(raw ?? '').split(NL).map((l, i) => 'L' + (startLine + i) + ': ' + l).join(NL);",
    "const extractHeaderSkeleton = () => '';",
    "const detectUserLanguage = () => 'zh';",
    "const serverLog = null;",
    "const NL = String.fromCharCode(10);",
  ].join(NL);

  let src = readFileSync(RECHECK_SERVICE, 'utf-8');
  src = src
    .split(NL)
    .filter((l) => !l.startsWith('import '))
    .join(NL)
    .replace(/^export default .*$/gm, '')
    .replace(/^export (async )?(const |function |let |class )/gm, '$1$2');

  const tmp = path.join(__dirname, '_recheck_service_body.mjs');
  writeFileSync(tmp, stubs + NL + src + NL + 'export const __api = { getRecheckPrompt, buildRecheckUnits, buildUnitPrompt, parseVerdicts, parseDefectLine };' + NL, 'utf-8');
  const { __api } = await import('./_recheck_service_body.mjs');
  return __api;
}

// ---------------------------------------------------------------------------
// 数据加载与归一化
// ---------------------------------------------------------------------------

/** 归一化两种 dump 字段风格（小写引擎契约 / PascalCase）为引擎契约 */
function normalizeDumpDefect(d) {
  return {
    no: d.no ?? d.No,
    category: d.category ?? d.Category ?? 'CLASS',
    file: String(d.file ?? d.File ?? '').replace(/\\/g, '/').replace(/^\.\//, ''),
    function: d.function ?? d['Function/Symbol'] ?? d.functionSymbol ?? '',
    snippet: d.snippet ?? d.Snippet ?? '',
    lines: String(d.lines ?? d.Lines ?? ''),
    risk: d.risk ?? d.Risk ?? '',
    howToTrigger: d.howToTrigger ?? d.HowToTrigger ?? '',
    suggestedFix: d.suggestedFix ?? d.SuggestedFix ?? '',
    confidence: d.confidence ?? d.Confidence ?? '',
    riskLevel: d.riskLevel ?? d.RiskLevel ?? '',
    // gemma4 专有
    _level: d.Level ?? d.level ?? '',
    _module: d.Module ?? d.module ?? d._src ?? '',
  };
}

/** CSV 解析（处理引号内逗号/换行） */
function parseCSV(text) {
  const rows = [];
  let row = [], cell = '', inQ = false;
  const s = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; }
        else inQ = false;
      } else cell += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r') { /* skip */ }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** CSV 复核结论 → verdict 枚举 */
function csvVerdictToEnum(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.includes('证据不足') || s.includes('❓')) return 'insufficient_evidence';
  if (s.includes('误报') || s.includes('❌')) return 'false_positive';
  if (s.includes('部分')) return 'partial';
  if (s.includes('确认') || s.includes('✅')) return 'confirmed';
  return null;
}

const firstLineNum = (lines) => {
  const m = String(lines || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
};
const baseName = (f) => String(f || '').replace(/\\/g, '/').split('/').pop();

/** 批次定义 */
function getBatchDefs(base) {
  return {
    'fts_2026-10-16_workbuddy-null': {
      defectsFile: path.join(base, 'fts_2026-10-16_workbuddy-null', '_defects_dump.json'),
      human: { type: 'csv', file: path.join(base, 'fts_2026-10-16_workbuddy-null', '_review_result.csv') },
      codeDir: path.join(base, 'fts_2026-10-16_workbuddy-null', 'code'),
      desc: 'WorkBuddy 批次1（65 条，591 文件快照）',
    },
    'fts_2026-10-28_workbuddy-null': {
      defectsFile: path.join(base, 'fts_2026-10-28_workbuddy-null', '_defects_dump.json'),
      human: { type: 'csv', file: path.join(base, 'fts_2026-10-28_workbuddy-null', '_review_result.csv') },
      codeDir: path.join(base, 'fts_2026-10-28_workbuddy-null', 'code'),
      desc: 'WorkBuddy 批次2（48 条，591 文件快照）',
    },
    'fts_2026-10-22_gemma4': {
      defectsFile: path.join(base, '_p0p1_dump.json'),
      human: { type: 'module-json', dir: path.join(base, '_review_output') },
      codeDir: path.join(base, 'fts_2026-10-22_gemma4', 'code'),
      desc: 'gemma4 批次（P0/P1，86 文件快照）',
    },
  };
}

/** 加载人工 verdict，返回 Map<matchKey, verdict>（matchKey 见下） */
function loadHumanVerdicts(batch) {
  const map = new Map(); // key -> {verdict, reason}
  const put = (key, v) => {
    if (v.verdict) map.set(key, v);
  };

  if (batch.human.type === 'csv') {
    const rows = parseCSV(readFileSync(batch.human.file, 'utf-8'));
    const header = rows[0] || [];
    const iFile = header.indexOf('文件');
    const iLine = header.indexOf('行号');
    const iVerdict = header.indexOf('复核结论');
    const iReason = header.indexOf('复核理由');
    const iNo = header.indexOf('No');
    const iSrc = header.indexOf('来源文件'); // 1016 有，1028 无
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (!row || !row[iVerdict]) continue;
      const verdict = csvVerdictToEnum(row[iVerdict]);
      if (!verdict) continue;
      const rec = {
        verdict,
        reason: iReason >= 0 ? row[iReason] : '',
        no: iNo >= 0 ? parseInt(row[iNo], 10) : null,
        src: iSrc >= 0 ? row[iSrc] : '',
      };
      // 匹配键：basename(file) + 行号首值；No 记录用于冲突消歧
      put(`${baseName(row[iFile])}#${firstLineNum(row[iLine])}`, rec);
    }
    return map;
  }

  // module-json（gemma4）：_review_output/<module>[_pN_x].json，键 (basename(File), Level, No)
  // 注意：No 有两种形态——数字（mech.json）或字符串 "P0#1"（dpoint.json），此处统一解析
  const files = readdirSync(batch.human.dir).filter((f) => f.endsWith('.json'));
  for (const f of files) {
    const arr = JSON.parse(readFileSync(path.join(batch.human.dir, f), 'utf-8'));
    for (const h of arr || []) {
      if (!h.verdict) continue;
      let no = h.No, level = h.Level;
      // No 兼容三种形态：数字（mech）、"P0#1"（dpoint）、"P0-1"（gene/quest/survival）
      if (typeof no === 'string') {
        const m = no.match(/^([A-Za-z]\w*)[#\-](\d+)$/);
        if (m) { level = m[1]; no = parseInt(m[2], 10); }
        else no = parseInt(no, 10);
      } else {
        no = parseInt(no, 10);
      }
      // verdict 归一（人工数据存在 insufficient 简写）
      let verdict = String(h.verdict).trim();
      if (verdict === 'insufficient' || verdict === 'insufficient evidence') verdict = 'insufficient_evidence';
      put(`${baseName(h.File)}#${level}#${no}`, {
        verdict,
        reason: h.reason || '',
        no, level, file: h.File,
      });
    }
  }
  return map;
}

/** 为 dump 缺陷计算人工匹配键 */
function humanKeyFor(defect, batch) {
  if (batch.human.type === 'csv') {
    return `${baseName(defect.file)}#${firstLineNum(defect.lines)}`;
  }
  return `${baseName(defect.file)}#${defect._level}#${parseInt(defect.no, 10)}`;
}

// ---------------------------------------------------------------------------
// 源码 provider（code/ 快照；支持 basename 递归兜底——1028 批次 file 无目录前缀）
// ---------------------------------------------------------------------------
function makeFileProvider(codeDir) {
  const cache = new Map();
  const idx = (() => {
    const m = new Map(); // basename -> [relative paths]
    const walk = (dir, rel) => {
      for (const e of readdirSync(dir)) {
        const p = path.join(dir, e);
        const r = rel ? rel + '/' + e : e;
        if (statSync(p).isDirectory()) walk(p, r);
        else if (/\.(cpp|cc|cxx|h|hpp|hxx)$/i.test(e)) {
          if (!m.has(e)) m.set(e, []);
          m.get(e).push(r);
        }
      }
    };
    walk(codeDir, '');
    return m;
  })();

  return async (filePath, opts = {}) => {
    const key = String(filePath || '').replace(/\\/g, '/');
    const cacheKey = opts.header ? 'H:' + key : key;
    if (cache.has(cacheKey)) return cache.get(cacheKey);

    let content = null;
    const direct = path.join(codeDir, key);
    if (existsSync(direct) && statSync(direct).isFile()) {
      content = readFileSync(direct, 'utf-8');
    } else {
      // basename 兜底（唯一命中才用，避免歧义）
      const bn = baseName(key);
      const cands = idx.get(bn) || [];
      if (cands.length === 1) content = readFileSync(path.join(codeDir, cands[0]), 'utf-8');
      else if (cands.length > 1) {
        // 多候选：优先路径后缀匹配
        const suffix = key.split('/').slice(0, -1).join('/');
        const hit = suffix ? cands.find((c) => c.startsWith(suffix + '/') || c.includes(suffix)) : null;
        if (hit) content = readFileSync(path.join(codeDir, hit), 'utf-8');
      }
    }

    if (opts.header && content === null) {
      // 头文件由调用方按 .h/.hpp 探测
      const baseCpp = key.replace(/\.(cpp|cc|cxx)$/i, '');
      for (const ext of ['.h', '.hpp', '.hxx']) {
        const hp = path.join(codeDir, baseCpp + ext);
        if (existsSync(hp)) { content = readFileSync(hp, 'utf-8'); break; }
      }
    }

    cache.set(cacheKey, content);
    return content;
  };
}

// ---------------------------------------------------------------------------
// AI 调用（OpenAI 兼容 /v1/chat/completions；ollama 亦支持该端点）
// ---------------------------------------------------------------------------
async function chatCompletion(cfg, systemPrompt, userPrompt) {
  const url = cfg.aiBase.replace(/\/$/, '') + '/chat/completions';
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0,
    stream: false,
  };
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apikey) headers.Authorization = `Bearer ${cfg.apikey}`;

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45 * 60 * 1000),
  });
  if (!res.ok) throw new Error(`AI ${res.status}: ${String(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  const usage = data?.usage || null;
  return { content, usage };
}

// ---------------------------------------------------------------------------
// 指标计算
// ---------------------------------------------------------------------------
const VERDICTS = ['confirmed', 'partial', 'false_positive', 'insufficient_evidence'];

function computeMetrics(items) {
  // 混淆矩阵 human × ai
  const matrix = {};
  for (const h of VERDICTS) {
    matrix[h] = {};
    for (const a of VERDICTS) matrix[h][a] = 0;
    matrix[h].unjudged = 0;
  }

  let humanFP = 0, humanFP_hit = 0, humanFP_insuff = 0;
  let humanC = 0, humanC_kept = 0;
  let humanP = 0, humanP_kept = 0;
  let matched = 0;

  for (const it of items) {
    if (!it.humanVerdict || !it.aiVerdict) continue;
    matched++;
    matrix[it.humanVerdict][it.aiVerdict] += 1;

    if (it.humanVerdict === 'false_positive') {
      humanFP++;
      if (it.aiVerdict === 'false_positive') humanFP_hit++;
      if (it.aiVerdict === 'insufficient_evidence') humanFP_insuff++;
    } else if (it.humanVerdict === 'confirmed') {
      humanC++;
      if (it.aiVerdict === 'confirmed' || it.aiVerdict === 'partial') humanC_kept++;
    } else if (it.humanVerdict === 'partial') {
      humanP++;
      if (it.aiVerdict === 'confirmed' || it.aiVerdict === 'partial') humanP_kept++;
    }
  }

  const rate = (n, d) => (d > 0 ? (100 * n) / d : null);
  return {
    matched,
    matrix,
    fpDetectionRate: rate(humanFP_hit, humanFP),        // 核心：误报检出率
    fpConservativeRate: rate(humanFP_insuff, humanFP),  // 误报被保守回避为证据不足
    confirmedRetentionRate: rate(humanC_kept, humanC),  // 护栏：确认保留率（≥90%）
    partialAgreementRate: rate(humanP_kept, humanP),
    strictAgreementRate: (() => {
      let same = 0;
      for (const h of VERDICTS) same += matrix[h][h];
      return rate(same, matched);
    })(),
    humanFP, humanFP_hit, humanC, humanC_kept, humanP, humanP_kept,
  };
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const cfg = parseArgs();
  const api = await loadRecheckService();

  // 复检 system prompt：直接读生产 prompt 文件（与浏览器端 /api/prompts 同源）
  const systemPrompt = readFileSync(REVIEW_PROMPT_ZH, 'utf-8');

  const batchDefs = getBatchDefs(cfg.base);
  const batchNames = cfg.batches.length > 0 ? cfg.batches : Object.keys(batchDefs);

  if (!cfg.dryRun && (!cfg.aiBase || !cfg.model)) {
    console.error('❌ 实跑评测需要 --ai <baseUrl> 与 --model <name>（或使用 --dry-run）');
    process.exit(1);
  }

  mkdirSync(cfg.out, { recursive: true });
  const allItems = [];
  const batchStats = [];

  for (const bname of batchNames) {
    const b = batchDefs[bname];
    if (!b) { console.error(`未知批次: ${bname}`); continue; }

    console.log(`\n===== 批次 ${bname}（${b.desc}）=====`);

    // 1. 缺陷 dump
    const rawDefects = JSON.parse(readFileSync(b.defectsFile, 'utf-8'));
    const defects = (Array.isArray(rawDefects) ? rawDefects : []).map(normalizeDumpDefect);
    console.log(`缺陷 dump: ${defects.length} 条`);

    // 2. 人工 verdict 匹配
    const humanMap = loadHumanVerdicts(b);
    let humanMatched = 0;
    for (const d of defects) {
      const h = humanMap.get(humanKeyFor(d, b));
      if (h) { d._human = h; humanMatched++; }
    }
    console.log(`人工 verdict 匹配: ${humanMatched}/${defects.length}${humanMatched < defects.length ? `（未匹配 ${defects.length - humanMatched} 条不参与一致率统计）` : ''}`);

    // 3. 构建复检单元（真实 buildRecheckUnits）
    const provider = makeFileProvider(b.codeDir);
    const report = { defects };
    const units = await api.buildRecheckUnits(report, provider);
    console.log(`复检单元: ${units.length} 个（函数级 ${units.filter((u) => u.functionRange).length} / 文件级 ${units.filter((u) => !u.functionRange && !u.unreadable).length} / 不可读 ${units.filter((u) => u.unreadable).length}）`);

    // dry-run：统计 prompt 尺寸分布即止
    if (cfg.dryRun) {
      let total = 0, maxLen = 0, minLen = Infinity;
      for (const u of units) {
        const p = await api.buildUnitPrompt(u, 'zh');
        total += p.length;
        maxLen = Math.max(maxLen, p.length);
        minLen = Math.min(minLen, p.length);
      }
      const stat = {
        batch: bname, defects: defects.length, units: units.length,
        humanMatched,
        promptChars: { avg: Math.round(total / Math.max(1, units.length)), max: maxLen, min: minLen === Infinity ? 0 : minLen },
      };
      batchStats.push(stat);
      console.log(`prompt 尺寸: avg ${stat.promptChars.avg} / max ${maxLen} / min ${minLen === Infinity ? 0 : minLen} 字符`);
      continue;
    }

    // 4. 逐单元调 AI（串行，与生产一致）
    let unitIdx = 0;
    const limitUnits = cfg.limit > 0 ? cfg.limit : units.length;
    for (const u of units) {
      if (unitIdx >= limitUnits) break;
      unitIdx++;
      const userPrompt = await api.buildUnitPrompt(u, 'zh');
      const label = `${bname} [${unitIdx}/${Math.min(limitUnits, units.length)}] ${u.unitId}`;
      process.stdout.write(`▶ ${label} (${userPrompt.length} chars) ... `);
      try {
        const t0 = Date.now();
        const { content, usage } = await chatCompletion(cfg, systemPrompt, userPrompt);
        const { verdicts, parseError } = api.parseVerdicts(content, u);
        if (parseError) throw new Error(parseError);
        const byNo = new Map(u.entries.map(({ local, defect }) => [local.no, defect]));
        for (const v of verdicts) {
          const d = byNo.get(v.no);
          if (!d) continue;
          d._ai = { verdict: v.verdict, reason: v.reason, correctedRiskLevel: v.correctedRiskLevel, correctedDescription: v.correctedDescription };
        }
        console.log(`ok ${verdicts.length} 条 / ${((Date.now() - t0) / 1000).toFixed(1)}s${usage ? ` / ${(usage.total_tokens || 0)} tok` : ''}`);
      } catch (e) {
        console.log(`FAILED: ${e.message}`);
      }
    }

    // 5. 汇总逐条
    for (const d of defects) {
      allItems.push({
        batch: bname,
        file: d.file, function: d.function, lines: d.lines, riskLevel: d.riskLevel, category: d.category,
        humanVerdict: d._human?.verdict || null, humanReason: d._human?.reason || '',
        aiVerdict: d._ai?.verdict || null, aiReason: d._ai?.reason || '',
        aiCorrectedRiskLevel: d._ai?.correctedRiskLevel || null,
      });
    }
  }

  // 6. 输出
  if (cfg.dryRun) {
    const out = { mode: 'dry-run', base: cfg.base, batches: batchStats };
    writeFileSync(path.join(cfg.out, 'dry_run_result.json'), JSON.stringify(out, null, 2), 'utf-8');
    console.log(`\n✅ dry-run 完成，结果已写入 ${path.join(cfg.out, 'dry_run_result.json')}`);
    return;
  }

  const total = computeMetrics(allItems);
  const perBatch = {};
  for (const bname of new Set(allItems.map((i) => i.batch))) {
    perBatch[bname] = computeMetrics(allItems.filter((i) => i.batch === bname));
  }

  const fmt = (v) => (v == null ? '-' : v.toFixed(1) + '%');
  const lines = [];
  lines.push(`# 复检一致性评测报告`);
  lines.push('');
  lines.push(`- 生成时间: ${new Date().toISOString()}`);
  lines.push(`- AI: ${cfg.aiBase} / ${cfg.model}`);
  lines.push(`- 逐条样本: ${allItems.length}（其中人工匹配 ${allItems.filter((i) => i.humanVerdict).length}）`);
  lines.push('');
  lines.push(`## 总体指标`);
  lines.push('');
  lines.push(`| 指标 | 数值 | 说明 |`);
  lines.push(`|---|---|---|`);
  lines.push(`| **误报检出率（核心）** | ${fmt(total.fpDetectionRate)} | 人工误报中被 AI 判误报 (${total.humanFP_hit}/${total.humanFP}) |`);
  lines.push(`| 误报保守回避率 | ${fmt(total.fpConservativeRate)} | 人工误报被 AI 判"证据不足" |`);
  lines.push(`| **确认保留率（护栏 ≥90%）** | ${fmt(total.confirmedRetentionRate)} | 人工确认中被 AI 判确认/部分 (${total.humanC_kept}/${total.humanC}) |`);
  lines.push(`| partial 方向一致率 | ${fmt(total.partialAgreementRate)} | 人工部分成立中被 AI 判确认/部分 (${total.humanP_kept}/${total.humanP}) |`);
  lines.push(`| 严格一致率 | ${fmt(total.strictAgreementRate)} | 四类 verdict 完全一致 (${total.matched} 条匹配) |`);
  lines.push('');
  lines.push(`## 混淆矩阵（人工 → AI）`);
  lines.push('');
  lines.push(`| 人工 \\ AI | confirmed | partial | false_positive | insufficient_evidence | 未裁决 |`);
  lines.push(`|---|---|---|---|---|---|`);
  for (const h of VERDICTS) {
    const m = total.matrix[h];
    lines.push(`| ${h} | ${m.confirmed} | ${m.partial} | ${m.false_positive} | ${m.insufficient_evidence} | ${m.unjudged} |`);
  }
  lines.push('');
  lines.push(`## 分批次指标`);
  lines.push('');
  lines.push(`| 批次 | 匹配 | 误报检出率 | 确认保留率 | 严格一致率 |`);
  lines.push(`|---|---|---|---|---|`);
  for (const [bname, m] of Object.entries(perBatch)) {
    lines.push(`| ${bname} | ${m.matched} | ${fmt(m.fpDetectionRate)} | ${fmt(m.confirmedRetentionRate)} | ${fmt(m.strictAgreementRate)} |`);
  }
  lines.push('');

  writeFileSync(path.join(cfg.out, 'eval_result.json'), JSON.stringify({ total, perBatch, items: allItems }, null, 2), 'utf-8');
  writeFileSync(path.join(cfg.out, 'eval_report.md'), lines.join('\n'), 'utf-8');
  console.log('\n' + lines.join('\n'));
  console.log(`\n✅ 评测完成：${path.join(cfg.out, 'eval_report.md')} / eval_result.json`);
}

main().catch((e) => {
  console.error('评测失败:', e);
  process.exit(1);
});
