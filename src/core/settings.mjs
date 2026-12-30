// 指间轻转 · 设置（config.json）读写。从 electron/main.mjs 抽出，便于在 Node 下直接测试。
// v2：lang / theme / outputDir / usageConsent / onboarded。
// 匿名统计默认开启（usageConsent:'granted'）；旧版 usage:true / usageConsent:'unknown' 迁移为 'granted'，
// 旧版 usage:false / 用户手动关闭（'declined'）保持关闭；旧数据不删除，只在下一次保存时覆盖 config.json。
import fs from 'node:fs';
import path from 'node:path';
import { UserError } from './errors.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  lang: 'zh-CN',
  theme: 'system',
  outputDir: '',
  usageConsent: 'granted',
  onboarded: false,
  outputNameTemplate: '',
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
  if (j && typeof j.outputNameTemplate === 'string') next.outputNameTemplate = j.outputNameTemplate.slice(0, 200);
  if (j && j.usageConsent === 'declined') {
    next.usageConsent = 'declined';
  } else if (j && (j.usageConsent === 'granted' || j.usageConsent === 'unknown')) {
    // 新的默认是开启；旧版遗留的 unknown 是“未作选择”的旧默认值，按默认开启迁移。
    next.usageConsent = 'granted';
  } else if (j && typeof j.usage === 'boolean') {
    next.usageConsent = j.usage ? 'granted' : 'declined';
  }
  if (j && typeof j.onboarded === 'boolean') next.onboarded = j.onboarded;
  return next;
}

export function loadSettingsFrom(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    // v3：旧版默认 lang='system' 迁移为中文；v3 之后用户显式选择“跟随系统”仍保留。
    if (raw && raw.lang === 'system' && !(Number(raw.version) >= 3)) raw.lang = 'zh-CN';
    return normalizeSettings(raw);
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
  if (patch && typeof patch.outputNameTemplate === 'string') next.outputNameTemplate = patch.outputNameTemplate.trim().slice(0, 200);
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
  fs.writeFileSync(tmp, JSON.stringify({ version: 3, ...next }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

/** 统计是否应当启用：默认开启，用户主动关闭（declined）或环境/开发态锁定时不启用。 */
export function usageAllowed(settings, locked = false) {
  return !locked && !!settings && settings.usageConsent === 'granted';
}
