// 指间轻转 · 设置（config.json）读写。从 electron/main.mjs 抽出，便于在 Node 下直接测试。
// v2：lang / theme / outputDir / usageConsent / onboarded。
// 旧版 config.json 的 usage:true 迁移为 usageConsent:'unknown'（不视为已同意），usage:false 迁移为 'declined'；
// 旧数据不删除，只在下一次保存时用新结构覆盖 config.json。
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  lang: 'system',
  theme: 'system',
  outputDir: '',
  usageConsent: 'unknown',
  onboarded: false,
});
export const LANGS = ['system', 'zh-CN', 'en-US'];
export const THEMES = ['system', 'light', 'dark'];
export const USAGE_CONSENTS = ['unknown', 'granted', 'declined'];

/** 只接受白名单内的字段与取值；未知字段丢弃。旧 usage 布尔值按 v2 语义迁移。 */
export function normalizeSettings(j) {
  const next = { ...DEFAULT_SETTINGS };
  if (j && LANGS.includes(j.lang)) next.lang = j.lang;
  if (j && THEMES.includes(j.theme)) next.theme = j.theme;
  if (j && typeof j.outputDir === 'string') next.outputDir = j.outputDir;
  if (j && USAGE_CONSENTS.includes(j.usageConsent)) {
    next.usageConsent = j.usageConsent;
  } else if (j && typeof j.usage === 'boolean') {
    // 旧版：usage:true 仅表示“旧版默认开启”，迁移为未授权；usage:false 迁移为已拒绝。
    next.usageConsent = j.usage ? 'unknown' : 'declined';
  }
  if (j && typeof j.onboarded === 'boolean') next.onboarded = j.onboarded;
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
  if (patch && USAGE_CONSENTS.includes(patch.usageConsent)) next.usageConsent = patch.usageConsent;
  if (patch && typeof patch.onboarded === 'boolean') next.onboarded = patch.onboarded;
  return next;
}

/** 原子写入 config.json（先写临时文件再 rename），返回保存后的设置。 */
export function saveSettingsTo(dataDir, current, patch) {
  const next = applySettingsPatch(current, patch);
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'config.json');
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ version: 2, ...next }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

/** 统计是否应当启用：仅当用户明确同意且未被环境/开发态锁定。 */
export function usageAllowed(settings, locked = false) {
  return !locked && !!settings && settings.usageConsent === 'granted';
}
