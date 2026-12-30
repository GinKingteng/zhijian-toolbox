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
 * 把任意有 output/outputs/items/files/images 结构的结果归一为 {outputs, failed, notes}。
 * - outputs 只收真实成功产物：items/files/images 里 ok:false 的项即使带 output（如失败目标）也不收；
 *   ok 缺省视为成功（兼容旧项，ok !== false 即收）。
 * - failed 只统计 ok:false 且 skipped !== true 的项：{ ok:false, skipped:true } 是「跳过」（如证件照内容去重），
 *   不算失败；显式 failed/failedCount 计数仍取较大值。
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
      if (it && typeof it === 'object' && it.ok !== false) add(it.output);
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
  const notes = [];
  for (const key of ['warnings', 'notes']) {
    if (!Array.isArray(r[key])) continue;
    for (const n of r[key]) {
      if (n === null || n === undefined) continue;
      if (typeof n === 'string') { if (n.trim()) notes.push(n); }
      else if (typeof n === 'object') notes.push(n);
    }
  }
  return { outputs, failed, notes };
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
