// 指间轻转 · 我的预设（userData/presets.json）。
// 一条预设：{ id, name, tool, options, createdAt }；密码类选项永不写入。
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

export function createPresets(dataDir) {
  const file = path.join(dataDir, 'presets.json');
  fs.mkdirSync(dataDir, { recursive: true });
  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.presets) ? j.presets : []);
      return list.filter((p) => p && typeof p === 'object' && typeof p.id === 'string').map((p) => ({
        id: p.id,
        name: typeof p.name === 'string' ? p.name : '',
        tool: typeof p.tool === 'string' ? p.tool : '',
        options: cleanOptions(p.options),
        createdAt: Number.isFinite(p.createdAt) ? p.createdAt : 0,
      }));
    } catch {
      return [];
    }
  }
  function save(presets) {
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
