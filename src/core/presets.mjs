// 指间轻转 · 我的预设（userData/presets.json）。
// 一条预设：{ id, name, tool, options, createdAt }；密码类选项永不写入。
// 容错：读到损坏的 JSON（文件存在但解析失败）时，先把坏文件原子重命名为 <file>.corrupt-<timestamp>
// 作为备份，再按空列表加载——下一次写入不会覆盖旧预设（可从备份找回）；
// 若备份失败（权限等），写入时抛 FILE_ACCESS 拒绝覆盖，坏文件原样保留。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UserError } from './errors.mjs';
import { stripSensitive } from './privacy.mjs';

export const PRESET_MAX = 200;

function cleanName(name) {
  return String(name == null ? '' : name).replace(/\s+/g, ' ').trim().slice(0, 80);
}

function cleanOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return {};
  const stripped = stripSensitive(options);
  // 只保留可 JSON 化的值，避免 undefined/function 进入文件。
  try { return JSON.parse(JSON.stringify(stripped)); } catch { return {}; }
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
  return { load, save: savePreset, remove: deletePreset, delete: deletePreset };
}
