// 指间轻转 · 全局输出命名模板与批量重命名撤销（S7）。
// 命名模板只产出改名计划（不落盘）；撤销记录只写 <userDataDir>/rename-undo.json，且只记录原地重命名。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { UserError, errorCodeOf } from './errors.mjs';
import { safeName } from './files.mjs';

const ALLOWED_VARS = new Set(['name', 'ext', 'date', 'index', 'tool']);
const UNDO_FILE = 'rename-undo.json';
export const RENAME_UNDO_MAX = 20;

function validateTemplate(template) {
  const re = /\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(template))) {
    if (!ALLOWED_VARS.has(m[1])) {
      throw new UserError('INVALID_TEMPLATE', `命名模板里有不支持的占位符：{${m[1]}}（可用：{name} {ext} {date} {index} {tool}）`);
    }
  }
  // 去掉合法占位符后仍残留花括号 → 未闭合/嵌套/多余括号
  if (/[{}]/.test(template.replace(/\{[^{}]*\}/g, ''))) {
    throw new UserError('INVALID_TEMPLATE', '命名模板里的花括号没有闭合或格式不对');
  }
}

function compactFromDate(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
}

function formatDateCompact(value) {
  if (value === undefined || value === null || value === '') return compactFromDate(new Date());
  if (typeof value === 'string') {
    const s = value.trim();
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s)
      || /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T\s])/.exec(s);
    if (m) return `${m[1]}${String(m[2]).padStart(2, '0')}${String(m[3]).padStart(2, '0')}`;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? compactFromDate(new Date()) : compactFromDate(d);
  }
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? compactFromDate(new Date()) : compactFromDate(d);
}

function normalizeStart(start) {
  const n = typeof start === 'number' ? start : Number(start);
  return Number.isInteger(n) && Math.abs(n) <= 1e9 ? n : 1;
}

/**
 * 只计算输出命名模板计划，不读写文件。
 * 变量：{name}=原名去掉最后一层扩展名，{ext}=扩展名（不含点），{date}=YYYYMMDD，
 * {index}=从 opts.start（默认 1）起按 outputs 顺序递增，{tool}=toolId。
 * 渲染结果自动补 `.ext`；若模板已以 `.ext` 结尾则不重复追加。
 * 返回 [{from,to}]；空模板视为关闭，返回 []。
 */
export function applyOutputNameTemplate(outputs, template, opts = {}) {
  if (template === undefined || template === null) return [];
  if (typeof template !== 'string') throw new UserError('INVALID_TEMPLATE', '命名模板必须是文本');
  if (template.trim() === '') return [];
  validateTemplate(template);

  const list = Array.isArray(outputs) ? outputs : [];
  const options = opts && typeof opts === 'object' ? opts : {};
  const tool = options.toolId === undefined || options.toolId === null ? '' : String(options.toolId);
  const date = formatDateCompact(options.date);
  let index = normalizeStart(options.start);
  const plan = [];

  for (const from of list) {
    if (typeof from !== 'string' || !from.trim()) continue;
    const extWithDot = path.extname(from);
    const ext = extWithDot.replace(/^\./, '');
    const base = path.basename(from, extWithDot);
    const rendered = template.replace(/\{([^{}]*)\}/g, (all, key) => {
      if (key === 'name') return base;
      if (key === 'ext') return ext;
      if (key === 'date') return date;
      if (key === 'index') return String(index);
      if (key === 'tool') return tool;
      return all;
    });
    // 模板已以 .ext 结尾（如 {name}.{ext}）则去掉这段，下面统一追加原扩展名，避免重复
    let stem = rendered;
    if (ext) {
      const suffix = `.${ext}`;
      if (stem.toLowerCase().endsWith(suffix.toLowerCase())) stem = stem.slice(0, stem.length - suffix.length);
    }
    // 清洗文件名主体（分隔符不能带出输出目录），空主体回退到原基名
    const cleanBase = safeName(stem, base || 'output');
    const to = path.join(path.dirname(from), cleanBase + extWithDot);
    plan.push({ from, to });
    index += 1;
  }
  return plan;
}

/** 为冲突目标找 -2、-3…… 的唯一名字（避开磁盘上已有文件与本轮已占用目标）。 */
function uniqueTarget(target, used) {
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  let i = 2;
  for (;;) {
    const candidate = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(candidate) && !used.has(path.resolve(candidate))) return candidate;
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的文件名');
  }
}

/**
 * 按命名模板逐文件同目录改名（不跨目录、不覆盖）。
 * 目标已存在或已被本轮占用 → 自动加 -2/-3 后缀；名称未变 → 跳过。
 * 单文件失败保留原名并报告，不抛整体错误；全部条目都失败才抛。
 * 返回 {items:[{from,to,ok,...}], renamed, failed, skipped}。
 */
export async function renameOutputs(outputs, template, opts = {}) {
  const plan = applyOutputNameTemplate(outputs, template, opts);
  const used = new Set();
  const items = [];
  let renamed = 0;
  let failed = 0;
  let skipped = 0;

  for (const { from, to } of plan) {
    if (path.resolve(to) === path.resolve(from)) {
      skipped += 1;
      items.push({ from, to, ok: true, skipped: true, reason: '名称未变' });
      continue;
    }
    let target = to;
    try {
      if (!fs.existsSync(from)) throw new UserError('FILE_NOT_FOUND', `找不到文件：${from}`);
      if (fs.existsSync(target) || used.has(path.resolve(target))) target = uniqueTarget(target, used);
      await fsp.rename(from, target);
      used.add(path.resolve(target));
      renamed += 1;
      items.push({ from, to: target, ok: true });
    } catch (err) {
      failed += 1;
      const code = err instanceof UserError ? err.code : errorCodeOf(err, 'RENAME_FAILED');
      items.push({ from, to: target, ok: false, code, error: (err && err.message) || String(err) });
    }
  }

  if (items.length > 0 && failed === items.length) {
    const first = items[0];
    throw new UserError(first.code || 'RENAME_FAILED', first.error || '重命名失败');
  }
  return { items, renamed, failed, skipped };
}

// ---------------------------------------------------------------------------
// 重命名撤销记录：<userDataDir>/rename-undo.json，保留最近 RENAME_UNDO_MAX 条
// ---------------------------------------------------------------------------

let undoQueue = Promise.resolve();
function enqueueUndo(task) {
  const run = undoQueue.then(task, task);
  undoQueue = run.then(() => {}, () => {});
  return run;
}

function undoFileOf(userDataDir) {
  return path.join(userDataDir, UNDO_FILE);
}

function readUndoList(userDataDir) {
  let raw;
  try {
    raw = fs.readFileSync(undoFileOf(userDataDir), 'utf8');
  } catch {
    return [];
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((r) => r && typeof r === 'object' && Array.isArray(r.items))
    .slice(-RENAME_UNDO_MAX);
}

function writeUndoList(userDataDir, list) {
  fs.mkdirSync(userDataDir, { recursive: true });
  const file = undoFileOf(userDataDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

function normalizeUndoItems(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.ok === false || it.skipped === true) continue;
    const from = typeof it.from === 'string' ? it.from : (typeof it.input === 'string' ? it.input : '');
    const to = typeof it.to === 'string' ? it.to : (typeof it.output === 'string' ? it.output : '');
    if (!from.trim() || !to.trim()) continue;
    if (path.resolve(from) === path.resolve(to)) continue;
    out.push({ from, to });
  }
  return out;
}

/**
 * 追加一条原地重命名撤销记录（只保留最近 20 条）。
 * 只持久化 {time, mode:'in-place', items:[{from,to}]}，不写密码/选项等任何其他字段；
 * 空 userDataDir、非 in-place 模式或本轮没有真实改名时安全返回且不写文件。
 */
export async function recordRenameUndo(record, opts = {}) {
  return enqueueUndo(async () => {
    const userDataDir = opts && typeof opts.userDataDir === 'string' ? opts.userDataDir.trim() : '';
    const base = { ok: true, recorded: false, count: 0 };
    if (!userDataDir) return { ...base, reason: '未提供 userDataDir，未写入撤销记录' };
    if (!record || typeof record !== 'object') return { ...base, reason: '撤销记录为空' };
    if (record.mode !== 'in-place') return { ...base, reason: '只有原地重命名需要撤销记录' };
    const items = normalizeUndoItems(record.items);
    if (items.length === 0) return { ...base, reason: '本轮没有发生真实改名' };
    const time = typeof record.time === 'number' && Number.isFinite(record.time) ? record.time : Date.now();
    const list = readUndoList(userDataDir);
    list.push({ time, mode: 'in-place', items });
    const trimmed = list.slice(-RENAME_UNDO_MAX);
    writeUndoList(userDataDir, trimmed);
    return { ok: true, recorded: true, count: trimmed.length };
  });
}

/**
 * 反向恢复最近一条重命名：逐条 to→from（逆序处理）。
 * 源文件不存在、目标已存在等 → 跳过并写 reason，不覆盖、不删除任何文件。
 * 最近一条处理完（含跳过项）后从记录中移除。
 * 返回 {ok, restored, skipped, items}。
 */
export async function undoLastRename(opts = {}) {
  return enqueueUndo(async () => {
    const userDataDir = opts && typeof opts.userDataDir === 'string' ? opts.userDataDir.trim() : '';
    if (!userDataDir) return { ok: true, restored: 0, skipped: 0, items: [] };
    const list = readUndoList(userDataDir);
    if (list.length === 0) return { ok: true, restored: 0, skipped: 0, items: [] };
    const record = list.pop();
    const rawItems = Array.isArray(record.items) ? record.items : [];
    const items = [];
    let restored = 0;
    let skipped = 0;

    for (let i = rawItems.length - 1; i >= 0; i -= 1) {
      const it = rawItems[i] || {};
      const currentPath = typeof it.to === 'string' ? it.to : '';
      const restorePath = typeof it.from === 'string' ? it.from : '';
      const item = { from: currentPath, to: restorePath, ok: true };
      const skip = (reason) => {
        skipped += 1;
        item.skipped = true;
        item.reason = reason;
        items.push(item);
      };
      if (!currentPath || !restorePath) { skip('记录不完整'); continue; }
      if (path.resolve(currentPath) === path.resolve(restorePath)) { skip('名称未变'); continue; }
      if (!fs.existsSync(currentPath)) { skip('源文件不存在'); continue; }
      if (fs.existsSync(restorePath)) { skip('目标已存在'); continue; }
      try {
        await fsp.rename(currentPath, restorePath);
        restored += 1;
        items.push(item);
      } catch (err) {
        skipped += 1;
        item.ok = false;
        item.skipped = true;
        item.code = err instanceof UserError ? err.code : errorCodeOf(err, 'RENAME_FAILED');
        item.reason = `重命名失败：${(err && err.message) || String(err)}`;
        item.error = (err && err.message) || String(err);
        items.push(item);
      }
    }

    writeUndoList(userDataDir, list);
    return { ok: true, restored, skipped, items };
  });
}
