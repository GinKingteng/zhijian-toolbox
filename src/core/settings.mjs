// 指间轻转 · 设置（config.json）读写。从 electron/main.mjs 抽出，便于在 Node 下直接测试。
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

export const DEFAULT_SETTINGS = Object.freeze({ lang: 'system', theme: 'system', outputDir: '', usage: true });
export const LANGS = ['system', 'zh-CN', 'en-US'];
export const THEMES = ['system', 'light', 'dark'];

/** 只接受白名单内的字段与取值；未知字段丢弃。 */
export function normalizeSettings(j) {
  const next = { ...DEFAULT_SETTINGS };
  if (j && LANGS.includes(j.lang)) next.lang = j.lang;
  if (j && THEMES.includes(j.theme)) next.theme = j.theme;
  if (j && typeof j.outputDir === 'string') next.outputDir = j.outputDir;
  if (j && typeof j.usage === 'boolean') next.usage = j.usage;
  return next;
}

export function loadSettingsFrom(dataDir) {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/** 合并补丁并校验输出目录；不落盘（纯函数式，非法补丁抛 UserError）。 */
export function applySettingsPatch(current, patch) {
  const next = normalizeSettings(current);
  if (patch && LANGS.includes(patch.lang)) next.lang = patch.lang;
  if (patch && THEMES.includes(patch.theme)) next.theme = patch.theme;
  if (patch && typeof patch.outputDir === 'string') {
    const d = patch.outputDir.trim();
    if (d) {
      let isDir = false;
      try { isDir = fs.statSync(d).isDirectory(); } catch { isDir = false; }
      if (!isDir) throw new UserError('BAD_OUTPUT_DIR', '输出目录不存在或不可用，请重新选择');
    }
    next.outputDir = d;
  }
  if (patch && typeof patch.usage === 'boolean') next.usage = patch.usage;
  return next;
}

/** 原子写入 config.json（先写临时文件再 rename），返回保存后的设置。 */
export function saveSettingsTo(dataDir, current, patch) {
  const next = applySettingsPatch(current, patch);
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'config.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}
