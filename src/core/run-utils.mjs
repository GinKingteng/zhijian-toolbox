// 指间轻转 · run 通道的纯函数工具：选项归一、结果归一、历史记录构造（便于 Node 下单元测试）。
import path from 'node:path';
import { TOOL_MAP, defaultOptions } from './tool-catalog.mjs';
import { baseOf } from './files.mjs';
import { UserError } from './errors.mjs';
import { stripSensitive } from './privacy.mjs';

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 布尔归一：接受 true/false、'true'/'false'、1/0、'1'/'0'、'yes'/'no'、'on'/'off'。 */
export function coerceBool(v, def = false) {
  if (typeof v === 'boolean') return v;
  if (v === 1 || v === 0) return v === 1;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(s)) return true;
    if (['false', '0', 'no', 'off'].includes(s)) return false;
  }
  return def;
}

function coerceNumber(v, def, min, max) {
  let n;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && v.trim() !== '') n = Number(v.trim());
  else n = NaN;
  if (!Number.isFinite(n)) n = def;
  if (typeof min === 'number') n = Math.max(min, n);
  if (typeof max === 'number') n = Math.min(max, n);
  return n;
}

/**
 * 按目录定义把渲染层传来的 options 归一：数字字符串→数字（夹到 min/max）、开关→布尔、
 * 缺省补目录默认值；目录外的字段（targetBytes/outDir/conflictPolicy 等）原样透传。
 */
export function normalizeOptions(toolId, rawOptions) {
  const tool = TOOL_MAP[toolId];
  if (!tool) throw new UserError('BAD_TOOL', '未知的工具');
  const raw = rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions) ? rawOptions : {};
  const out = { ...defaultOptions(tool) };
  for (const o of tool.options || []) {
    if (!Object.prototype.hasOwnProperty.call(raw, o.key)) continue;
    const v = raw[o.key];
    if (o.type === 'number') out[o.key] = coerceNumber(v, o.default, o.min, o.max);
    else if (o.type === 'switch') out[o.key] = coerceBool(v, o.default);
    else if (v === null || v === undefined) out[o.key] = o.default;
    else out[o.key] = v;
  }
  for (const k of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (Object.prototype.hasOwnProperty.call(out, k)) continue;
    out[k] = raw[k];
  }
  return out;
}

/**
 * 把任意有 output/outputs/items/files/images 结构的结果归一为
 * {outputs, failed, notes, warnings, skipped, summary}。
 * - outputs 只收真实成功产物：items/files/images 里 ok:false 的项即使带 output（如失败目标）也不收；
 *   ok 缺省视为成功（兼容旧项，ok !== false 即收）。
 * - failed 只统计 ok:false 且 skipped !== true 的项：{ ok:false, skipped:true } 是「跳过」（如证件照内容去重），
 *   不算失败；显式 failed/failedCount 计数仍取较大值。
 * - warnings 只保留 r.warnings 的原始条目（字符串/对象，过滤 null 与空字符串）；
 *   notes 仍是 warnings + notes 的合并（原有语义，向后兼容）。
 * - summary = {total, succeeded, failed, skipped, warnings} 供界面统一展示：
 *   1) 优先取 items/files/images 中「第一个非空数组」，只统计这一个数组（不把同一批结果在多个字段重复计）：
 *      skipped:true 计跳过；否则 ok:false 计失败；其余（含 ok 缺省、字符串项）计成功，total = 数组长度。
 *   2) 没有可用数组时回退：failed 用上面归一后的 failed（含显式计数），skipped 取 r.skipped（数字或数组长度），
 *      total 取 r.total / r.count（非负有限数）与 failed+skipped 的较大值；两者都没有时
 *      total = outputs.length + failed + skipped。succeeded = total - failed - skipped（≥0），
 *      保证 total = succeeded + failed + skipped。total 是「处理项数」，不是产物文件数（一个输入产多个文件时按处理项记）。
 * - skipped 是 summary.skipped 的顶层等价字段（新增），方便只读顶层计数的调用方。
 */
export function normalizeResult(result) {
  const r = result && typeof result === 'object' ? result : {};
  const outputs = [];
  const seen = new Set();
  const add = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const key = path.resolve(p);
    if (seen.has(key)) return;
    seen.add(key);
    outputs.push(p);
  };
  add(r.output);
  if (Array.isArray(r.outputs)) for (const p of r.outputs) add(p);
  for (const key of ['items', 'files', 'images']) {
    if (!Array.isArray(r[key])) continue;
    for (const it of r[key]) {
      if (it && typeof it === 'object' && it.ok !== false && it.skipped !== true) add(it.output);
    }
  }
  let itemFailures = 0;
  for (const key of ['items', 'files', 'images']) {
    if (!Array.isArray(r[key])) continue;
    for (const it of r[key]) {
      if (it && typeof it === 'object' && it.ok === false && it.skipped !== true) itemFailures += 1;
    }
  }
  const numeric = [r.failed, r.failedCount, r.failed_count]
    .filter((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0);
  const failed = Math.max(itemFailures, ...numeric);
  const warnings = [];
  if (Array.isArray(r.warnings)) {
    for (const w of r.warnings) {
      if (w === null || w === undefined) continue;
      if (typeof w === 'string') { if (w.trim()) warnings.push(w); }
      else if (typeof w === 'object') warnings.push(w);
    }
  }
  const notes = [];
  for (const key of ['warnings', 'notes']) {
    if (!Array.isArray(r[key])) continue;
    for (const n of r[key]) {
      if (n === null || n === undefined) continue;
      if (typeof n === 'string') { if (n.trim()) notes.push(n); }
      else if (typeof n === 'object') notes.push(n);
    }
  }
  // summary：优先第一个非空数组；没有可用数组时用 total/count/outputs.length/failed 一致回退。
  const nonNegInt = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
  let summary;
  let arrayKey = '';
  for (const key of ['items', 'files', 'images']) {
    if (Array.isArray(r[key]) && r[key].length > 0) { arrayKey = key; break; }
  }
  if (arrayKey) {
    const arr = r[arrayKey];
    let arrSucceeded = 0; let arrFailed = 0; let arrSkipped = 0;
    for (const it of arr) {
      const obj = it && typeof it === 'object';
      if (obj && it.skipped === true) arrSkipped += 1;
      else if (obj && it.ok === false) arrFailed += 1;
      else arrSucceeded += 1;
    }
    // 有些工具（如二维码批量）顶层还有 total/skipped：items 只列成功项、跳过项不列在 items 里。
    // 必须尊重顶层计数，否则界面会把「3 条中跳过 1 条」显示成「2 条全部成功」（复核 R5P-03）。
    let topSkipped = 0;
    if (typeof r.skipped === 'number' && Number.isFinite(r.skipped) && r.skipped >= 0) topSkipped = Math.floor(r.skipped);
    else if (Array.isArray(r.skipped)) topSkipped = r.skipped.length;
    const explicitTotal = [r.total, r.count].map(nonNegInt).find((n) => n !== null);
    const extraBeyondArray = explicitTotal !== undefined ? Math.max(0, explicitTotal - arr.length) : 0;
    const skipped = Math.max(arrSkipped, topSkipped, extraBeyondArray);
    // summary 的失败数只按第一个数组（与成功/跳过同口径）；顶层 failed 仍保留为跨数组汇总计数。
    const total = Math.max(arr.length, explicitTotal !== undefined ? explicitTotal : 0, arrSucceeded + arrFailed + skipped);
    const succeeded = Math.max(0, total - arrFailed - skipped);
    summary = { total, succeeded, failed: arrFailed, skipped, warnings: warnings.length };
  } else {
    let skipped = 0;
    if (typeof r.skipped === 'number' && Number.isFinite(r.skipped) && r.skipped >= 0) skipped = Math.floor(r.skipped);
    else if (Array.isArray(r.skipped)) skipped = r.skipped.length;
    const explicitTotal = [r.total, r.count].map(nonNegInt).find((n) => n !== null);
    const minTotal = failed + skipped;
    const total = explicitTotal !== undefined ? Math.max(explicitTotal, minTotal) : outputs.length + minTotal;
    const succeeded = Math.max(0, total - failed - skipped);
    summary = { total, succeeded, failed, skipped, warnings: warnings.length };
  }
  return { outputs, failed, notes, warnings, skipped: summary.skipped, summary };
}

/** 失败/部分失败原因（不进历史 options，只留文案）。 */
export function statusOf({ failed, outputs }) {
  if (failed > 0) return outputs.length > 0 ? 'partial' : 'failed';
  return 'success';
}

export const HISTORY_INPUT_FILES_MAX = 50;
export const HISTORY_OPTIONS_MAX_BYTES = 2048;

/** 历史 options：脱敏（密码类键一律去掉）并限制为 ≤2KB 的纯 JSON 对象。 */
export function historyOptionsOf(options) {
  const src = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  let out;
  try { out = JSON.parse(JSON.stringify(stripSensitive(src))); } catch { out = {}; }
  if (!out || typeof out !== 'object' || Array.isArray(out)) out = {};
  const size = () => Buffer.byteLength(JSON.stringify(out), 'utf8');
  const keys = Object.keys(out);
  // 先丢后面的键（选项顺序通常是目录顺序）；仍超限再把字符串值截短
  for (let i = keys.length - 1; i >= 0 && size() > HISTORY_OPTIONS_MAX_BYTES; i -= 1) delete out[keys[i]];
  for (const k of Object.keys(out)) {
    if (size() <= HISTORY_OPTIONS_MAX_BYTES) break;
    const v = out[k];
    if (typeof v === 'string' && v.length > 0) {
      let s = v;
      while (s.length > 0 && size() > HISTORY_OPTIONS_MAX_BYTES) s = s.slice(0, Math.max(0, Math.floor(s.length * 0.8) - 1));
      out[k] = s;
    } else {
      delete out[k];
    }
  }
  return size() <= HISTORY_OPTIONS_MAX_BYTES ? out : {};
}

/**
 * 历史记录：保存任务元信息、产物路径、输入文件绝对路径（≤50）与脱敏选项（≤2KB）。
 * 密码类键永不入历史；options 缺省时记为空对象。
 * 字段：id/createdAt 由 history.add 补充。
 */
export function buildHistoryRecord({ toolId, files, outputs, failed, outDir, durationMs, status, errorMessage, options }) {
  const tool = TOOL_MAP[toolId];
  const list = Array.isArray(files) ? files : [];
  const total = list.length;
  const firstBase = total ? baseOf(list[0]) : '';
  let title;
  if (toolId === 'pdf-merge') title = `${total} 个 PDF 合并`;
  else if (toolId === 'pdf-to-word') title = `${firstBase} 转 Word`;
  else if (toolId === 'image-to-pdf') title = `${total} 张图片转 PDF`;
  else if (toolId === 'docx-compress') title = `${total} 个 DOCX 无损压缩`;
  else if (toolId === 'pptx-compress') title = `${total} 个 PPTX 无损压缩`;
  else if (toolId === 'xlsx-compress') title = `${total} 个 XLSX 无损压缩`;
  else if (tool && tool.name && tool.name.zh) title = total > 1 ? `${tool.name.zh} · ${total} 个文件` : `${tool.name.zh} · ${firstBase}`;
  else title = firstBase || toolId || '任务';

  const outList = Array.isArray(outputs) ? outputs : [];
  let summary;
  let failedCount = Number.isFinite(failed) ? failed : 0;
  if (status === 'cancelled') {
    summary = `${total} 个文件 · 已取消`;
    failedCount = 0;
  } else if (status === 'failed') {
    summary = `${total} 个文件 · 失败`;
    if (!failedCount) failedCount = total || 1;
  } else {
    summary = `${total} 个文件 · 输出 ${outList.length} 个${failedCount ? ` · 失败 ${failedCount}` : ''}`;
  }
  const rec = {
    tool: toolId,
    title,
    base: firstBase,
    summary,
    outputs: outList,
    outDir: outDir || '',
    inputs: total,
    failed: failedCount,
    inputCount: total,
    outputCount: outList.length,
    durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    status,
    inputFiles: (() => {
      const paths = [];
      const seenPaths = new Set();
      for (const f of list) {
        if (typeof f !== 'string' || !f.trim()) continue;
        const abs = path.resolve(f);
        if (seenPaths.has(abs)) continue;
        seenPaths.add(abs);
        paths.push(abs);
        if (paths.length >= HISTORY_INPUT_FILES_MAX) break;
      }
      return paths;
    })(),
    options: historyOptionsOf(options),
  };
  if (errorMessage && (status === 'failed' || status === 'cancelled')) rec.error = String(errorMessage).slice(0, 300);
  return stripSensitive(rec);
}
