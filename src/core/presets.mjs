// 指间轻转 · 我的预设（userData/presets.json）。
// 一条预设：{ id, name, tool, options, createdAt }；密码类选项永不写入。
// 容错：读到损坏的 JSON（文件存在但解析失败）时，先把坏文件原子重命名为 <file>.corrupt-<timestamp>
// 作为备份，再按空列表加载——下一次写入不会覆盖旧预设（可从备份找回）；
// 若备份失败（权限等），写入时抛 FILE_ACCESS 拒绝覆盖，坏文件原样保留。
//
// 预设导出 / 导入（1.2.2）：
//   serializePresets(list, { exportedAt }?) → 导出文件文本（信封 { app:'zhijian', kind:'presets', version:1, exportedAt, presets }）
//   parsePresetsImport(text, existing = [], opts = {}) → 校验 + 合并结果（纯函数，不写盘）
//   createPresets(dir).exportJson(opts) / .importJson(text, opts) → 读写 userData/presets.json 的封装
// 导出文件只含预设的五个字段 id/name/tool/options/createdAt，不含任何路径/历史/设置；
// 选项中的密码类键（与 privacy.mjs 同一判定）在导出与导入两侧都剔除。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UserError } from './errors.mjs';
import { stripSensitive } from './privacy.mjs';
import { TOOL_MAP } from './tool-catalog.mjs';

export const PRESET_MAX = 200;
/** 导入文本上限（UTF-8 字节），超过直接拒绝，避免读入超大 JSON 占用内存。 */
export const PRESET_IMPORT_MAX_BYTES = 4 * 1024 * 1024;
/** 导出上限与导入上限一致，保证导出的文件一定能被自己导入（复核 R5P-07）。 */
export const PRESET_EXPORT_MAX_BYTES = PRESET_IMPORT_MAX_BYTES;
/** 单次导入文件里的条目数硬上限，超过直接拒绝；PRESET_MAX 以内的溢出改为截断并 warning。 */
export const PRESET_IMPORT_HARD_MAX = 500;
/** 导出信封的固定标识。 */
export const PRESET_EXPORT_FORMAT = Object.freeze({ app: 'zhijian', kind: 'presets', version: 1 });

// 与 privacy.stripSensitive 的递归上限保持一致：depth 0..6 会被剥离，更深的分支下面整体丢弃。
const MAX_OPTIONS_DEPTH = 6;
const IMPORT_HINT = '请选择由「指间轻转」导出的预设文件后再试。';

function cleanName(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 80);
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cleanId(raw) {
  return typeof raw === 'string' ? raw.trim() : '';
}

/** 生成一个不在 used 里的 id（与 savePreset 同样式：16 位十六进制）。 */
function freshId(used) {
  let id = randomBytes(8).toString('hex');
  while (used.has(id)) id = randomBytes(8).toString('hex');
  return id;
}

/** 深层兜底：stripSensitive 只剥到 depth 6，更深的分支整体丢弃，避免深层密码键原样漏出。 */
function pruneOptionsDepth(value, depth) {
  if (depth > MAX_OPTIONS_DEPTH) return undefined;
  if (Array.isArray(value)) return value.map((v) => pruneOptionsDepth(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) {
      const v = pruneOptionsDepth(value[k], depth + 1);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return value;
}

function cleanOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return {};
  const stripped = stripSensitive(options);
  // 只保留可 JSON 化的值，避免 undefined/function 进入文件。
  try { return JSON.parse(JSON.stringify(stripped)); } catch { return {}; }
}

/** 导出/导入共用的选项清洗：复用 cleanOptions（stripSensitive + JSON 化）后截掉过深分支。 */
function sanitizeOptions(options) {
  return pruneOptionsDepth(cleanOptions(options), 0) || {};
}

function exportedAtOf(opts) {
  const v = opts && typeof opts === 'object' ? opts.exportedAt : undefined;
  if (typeof v === 'string' && v.trim()) return v;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
  return new Date().toISOString();
}

/**
 * 把预设列表序列化为导出文件文本（pretty JSON）。
 * 信封：{ app:'zhijian', kind:'presets', version:1, exportedAt, presets:[{ id, name, tool, options, createdAt }] }。
 * - 只输出五字段白名单；条目上的路径/历史/设置等其它字段一律不导出。
 * - options 过滤密码类键（privacy.isSensitiveKey 同一判定）、只留可 JSON 化的值，超过 6 层的分支丢弃。
 * - name 为空、tool 不在当前目录、非对象的条目跳过（导出文件应能原样导入）；id 缺失/重复时换成新的唯一 id。
 * - 不修改入参。
 */
export function serializePresets(list, opts = {}) {
  const source = Array.isArray(list) ? list : [];
  const used = new Set();
  const presets = [];
  for (const p of source) {
    if (!isPlainObject(p)) continue;
    const name = typeof p.name === 'string' ? cleanName(p.name) : '';
    const tool = typeof p.tool === 'string' ? p.tool.trim() : '';
    if (!name || !tool || !Object.prototype.hasOwnProperty.call(TOOL_MAP, tool)) continue;
    let id = cleanId(p.id);
    if (!id || used.has(id)) id = freshId(used);
    used.add(id);
    presets.push({
      id,
      name,
      tool,
      options: sanitizeOptions(p.options),
      createdAt: Number.isFinite(p.createdAt) ? p.createdAt : 0,
    });
  }
  const text = JSON.stringify({
    app: PRESET_EXPORT_FORMAT.app,
    kind: PRESET_EXPORT_FORMAT.kind,
    version: PRESET_EXPORT_FORMAT.version,
    exportedAt: exportedAtOf(opts),
    presets,
  }, null, 2);
  if (Buffer.byteLength(text, 'utf8') > PRESET_EXPORT_MAX_BYTES) {
    throw new UserError('PRESET_EXPORT_TOO_LARGE', `预设内容过大（超过 ${Math.round(PRESET_EXPORT_MAX_BYTES / 1048576)} MB），无法导出；请减少预设数量或选项内容后再试`);
  }
  return text;
}

function invalidImport(message) {
  return new UserError('PRESET_IMPORT_INVALID', message);
}

/**
 * 解析并校验导入文本，与已有预设合并（纯函数：不写盘、不修改入参）。
 *
 * 文件层（整体失败，抛 UserError('PRESET_IMPORT_INVALID')）：
 *   - text 不是非空字符串；UTF-8 超过 opts.maxBytes（默认 PRESET_IMPORT_MAX_BYTES=1MB）；
 *   - 不是合法 JSON；顶层既不是数组也不是对象；
 *   - 顶层对象不是严格信封（app==='zhijian'、kind==='presets'、version===1、presets 为数组）；
 *   - 条目数超过 opts.hardMaxEntries（默认 PRESET_IMPORT_HARD_MAX=500）。
 * 条目层（逐条跳过并 warning，不整体失败）：
 *   - 非 plain object；name 非空字符串；tool 在 TOOL_MAP 中；options 为 plain object；
 *   - 合并后总数超过 PRESET_MAX（已有预设优先占位，导入条目按文件顺序占剩余名额）。
 * 合并规则：
 *   - existing 原样浅拷贝保留在前（已有超过 PRESET_MAX 的异常数据只保留前 PRESET_MAX 条）；
 *   - 导入条目的 id 合法且不冲突则保留，缺失/非法/与 existing 或前面导入条目冲突时生成新的唯一 id，不覆盖已有预设；
 *   - options 剔除敏感键（含嵌套；深层分支截断）；createdAt 非有限数字记 0；只保留五字段。
 *
 * 返回：
 *   {
 *     presets,   // 合并后全量列表（existing 在前 + 成功导入的条目），长度不超过 PRESET_MAX
 *     imported,  // 成功导入的条目数组（清洗后的五字段）
 *     skipped,   // 被跳过条目数（=== rejected.length === warnings.length）
 *     warnings,  // 给人看的中文提示字符串数组（与 rejected 一一对应）
 *     rejected,  // [{ index, reason, message }]，index 为原文件 presets 数组下标（0 基）
 *                // reason: 'not-object' | 'missing-name' | 'unknown-tool' | 'bad-options' | 'limit'
 *   }
 */
export function parsePresetsImport(text, existing = [], opts = {}) {
  if (typeof text !== 'string' || !text.trim()) {
    throw invalidImport(`预设文件没有内容或不是文本，无法导入。${IMPORT_HINT}`);
  }
  const opt = opts && typeof opts === 'object' ? opts : {};
  const maxBytes = Number.isFinite(opt.maxBytes) && opt.maxBytes > 0 ? opt.maxBytes : PRESET_IMPORT_MAX_BYTES;
  const hardMax = Number.isFinite(opt.hardMaxEntries) && opt.hardMaxEntries > 0 ? opt.hardMaxEntries : PRESET_IMPORT_HARD_MAX;
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw invalidImport(`预设文件太大（超过 ${Math.round(maxBytes / 1024)} KB），无法导入。${IMPORT_HINT}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw invalidImport(`预设文件不是有效的 JSON，无法导入。${IMPORT_HINT}`);
  }
  let list;
  if (Array.isArray(json)) {
    list = json;
  } else if (isPlainObject(json)) {
    const wellFormed = json.app === PRESET_EXPORT_FORMAT.app
      && json.kind === PRESET_EXPORT_FORMAT.kind
      && json.version === PRESET_EXPORT_FORMAT.version
      && Array.isArray(json.presets);
    if (!wellFormed) {
      throw invalidImport(`预设文件格式不正确（不是「指间轻转」支持的预设导出文件）。${IMPORT_HINT}`);
    }
    list = json.presets;
  } else {
    throw invalidImport(`预设文件格式不正确（应为预设导出文件或预设列表）。${IMPORT_HINT}`);
  }
  if (list.length > hardMax) {
    throw invalidImport(`预设文件包含 ${list.length} 条预设，超过单次导入上限（${hardMax} 条），无法导入，请拆分后再分批导入。`);
  }

  // 已有预设原样保留（浅拷贝，不改入参）；异常超限时只保留前 PRESET_MAX 条。
  const base = [];
  const usedIds = new Set();
  if (Array.isArray(existing)) {
    for (const p of existing) {
      if (base.length >= PRESET_MAX) break;
      if (!isPlainObject(p)) continue;
      base.push({ ...p });
      if (typeof p.id === 'string') usedIds.add(p.id);
    }
  }
  const capacity = PRESET_MAX - base.length;
  const imported = [];
  const rejected = [];
  const warnings = [];
  const reject = (index, reason, message) => {
    rejected.push({ index, reason, message });
    warnings.push(message);
  };

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const no = i + 1;
    if (!isPlainObject(item)) {
      reject(i, 'not-object', `第 ${no} 条不是预设对象，已跳过`);
      continue;
    }
    const name = typeof item.name === 'string' ? cleanName(item.name) : '';
    if (!name) {
      reject(i, 'missing-name', `第 ${no} 条缺少有效的预设名称，已跳过`);
      continue;
    }
    const tool = typeof item.tool === 'string' ? item.tool.trim() : '';
    if (!tool || !Object.prototype.hasOwnProperty.call(TOOL_MAP, tool)) {
      reject(i, 'unknown-tool', `第 ${no} 条「${name}」使用了本版本不支持的工具，已跳过`);
      continue;
    }
    if (!isPlainObject(item.options)) {
      reject(i, 'bad-options', `第 ${no} 条「${name}」的选项格式无效，已跳过`);
      continue;
    }
    if (imported.length >= capacity) {
      reject(i, 'limit', `第 ${no} 条「${name}」超出预设数量上限（最多 ${PRESET_MAX} 条），已跳过`);
      continue;
    }
    let id = cleanId(item.id);
    if (!id || usedIds.has(id)) id = freshId(usedIds);
    usedIds.add(id);
    imported.push({
      id,
      name,
      tool,
      options: sanitizeOptions(item.options),
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
    });
  }

  return {
    presets: base.concat(imported),
    imported,
    skipped: rejected.length,
    warnings,
    rejected,
  };
}

/** 备份文件名：<file>.corrupt-<timestamp>（同目录；毫秒内重名时追加 -2/-3）。 */
function corruptBackupPath(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${file}.corrupt-${stamp}`;
  for (let i = 2; fs.existsSync(candidate); i += 1) candidate = `${file}.corrupt-${stamp}-${i}`;
  return candidate;
}

/**
 * 检查 JSON 存储文件并处理损坏：
 *   missing=不存在；ok=合法 JSON（json 为解析结果）；unreadable=读不了（权限等）；
 *   quarantined=JSON 损坏，已原子重命名为 .corrupt-* 备份（原文件已移走，不再重复备份）；
 *   corrupt=JSON 损坏且无法备份（原文件保留原样，调用方写入前必须拒绝覆盖）。
 */
function inspectJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { state: err && err.code === 'ENOENT' ? 'missing' : 'unreadable', error: err };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    try {
      fs.renameSync(file, corruptBackupPath(file));
      return { state: 'quarantined' };
    } catch (err) {
      // rename 报 ENOENT 且原文件已不在 = 已被其它实例备份，按已隔离处理
      if (err && err.code === 'ENOENT' && !fs.existsSync(file)) return { state: 'quarantined' };
      return { state: 'corrupt', error: err };
    }
  }
  return { state: 'ok', json };
}

export function createPresets(dataDir) {
  const file = path.join(dataDir, 'presets.json');
  fs.mkdirSync(dataDir, { recursive: true });
  function load() {
    const { state, json } = inspectJsonFile(file);
    // 损坏：inspectJsonFile 已尝试备份并移走坏文件（失败时保留原样，写入会被拒）；本次按空加载
    if (state !== 'ok') return [];
    const list = Array.isArray(json) ? json : (json && Array.isArray(json.presets) ? json.presets : []);
    return list.filter((p) => p && typeof p === 'object' && typeof p.id === 'string').map((p) => ({
      id: p.id,
      name: typeof p.name === 'string' ? p.name : '',
      tool: typeof p.tool === 'string' ? p.tool : '',
      options: cleanOptions(p.options),
      createdAt: Number.isFinite(p.createdAt) ? p.createdAt : 0,
    }));
  }
  function save(presets) {
    // 写入前再检测：坏文件仍在（备份失败/未 load 过）→ 先备份；备份不了就拒绝覆盖
    const { state, error } = inspectJsonFile(file);
    if (state === 'unreadable' || state === 'corrupt') {
      throw new UserError('FILE_ACCESS', `presets.json 内容已损坏且无法备份（${(error && error.code) || 'ERROR'}），已拒绝覆盖以免原预设丢失`);
    }
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, presets }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }
  /**
   * 新增或更新：带 id 且存在 → 更新 name/tool/options，保留 createdAt；
   * 无 id 但同名同工具已存在 → 覆盖那条（不产生重复）；返回最新列表。
   */
  function savePreset(input = {}) {
    const name = cleanName(input.name);
    if (!name) throw new UserError('BAD_PRESET', '请填写预设名称');
    const tool = typeof input.tool === 'string' ? input.tool.trim() : '';
    if (!tool) throw new UserError('BAD_PRESET', '请选择工具');
    const options = cleanOptions(input.options);
    const list = load();
    const id = typeof input.id === 'string' && input.id ? input.id : '';
    const idx = id ? list.findIndex((p) => p.id === id) : -1;
    if (idx >= 0) {
      list[idx] = { ...list[idx], name, tool, options };
    } else {
      const same = list.findIndex((p) => p.tool === tool && p.name === name);
      if (same >= 0) {
        list[same] = { ...list[same], tool, options };
      } else {
        list.unshift({
          id: id || randomBytes(8).toString('hex'),
          name,
          tool,
          options,
          createdAt: Date.now(),
        });
      }
    }
    save(list.slice(0, PRESET_MAX));
    return load();
  }
  /** 删除；返回最新列表。 */
  function deletePreset(id) {
    const list = load().filter((p) => p.id !== String(id || ''));
    save(list);
    return list;
  }
  /** 导出当前全部预设为 JSON 文本（只含预设五字段；密码类选项剔除）；损坏文件沿用 load 的备份逻辑。 */
  function exportJson(opts = {}) {
    return serializePresets(load(), opts);
  }
  /**
   * 导入预设 JSON 文本：读当前列表 → 校验合并 → 原子写回 → 返回合并结果。
   * - 文件层无效：parsePresetsImport 抛 PRESET_IMPORT_INVALID，不写盘。
   * - 返回 { presets（写盘后重新读出的列表）, imported, skipped, warnings, rejected }。
   * - 现有 presets.json 损坏时沿用 load/save 的备份逻辑：可备份则备份后写入导入结果；备份失败则抛 FILE_ACCESS，坏文件原样保留。
   */
  function importJson(text, opts = {}) {
    const current = load();
    const result = parsePresetsImport(text, current, opts);
    save(result.presets);
    return { ...result, presets: load() };
  }
  return { load, save: savePreset, remove: deletePreset, delete: deletePreset, exportJson, importJson };
}
