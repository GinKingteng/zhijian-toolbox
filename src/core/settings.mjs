// 指间轻转 · 设置（config.json）读写。从 electron/main.mjs 抽出，便于在 Node 下直接测试。
// v2：lang / theme / outputDir / usageConsent / onboarded。
// 匿名统计默认开启（usageConsent:'granted'）；旧版 usage:true / usageConsent:'unknown' 迁移为 'granted'，
// 旧版 usage:false / 用户手动关闭（'declined'）保持关闭；旧数据不删除，只在下一次保存时覆盖 config.json。
// 容错：config.json 损坏（存在但解析失败）时，先把坏文件原子重命名为 <file>.corrupt-<timestamp>
// 作为备份再按默认设置加载；若备份失败，saveSettingsTo 抛 FILE_ACCESS 拒绝覆盖。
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
  const { state, json } = inspectJsonFile(path.join(dataDir, 'config.json'));
  // 不存在/读不了/损坏（已备份或备份失败待写入时拒绝覆盖）→ 回落默认
  if (state !== 'ok') return { ...DEFAULT_SETTINGS };
  const raw = json;
  // v3：旧版默认 lang='system' 迁移为中文；v3 之后用户显式选择“跟随系统”仍保留。
  if (raw && raw.lang === 'system' && !(Number(raw.version) >= 3)) raw.lang = 'zh-CN';
  return normalizeSettings(raw);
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
  // 写入前检测：坏文件仍在（备份失败/未 load 过）→ 先备份；备份不了就拒绝覆盖
  const { state, error } = inspectJsonFile(file);
  if (state === 'unreadable' || state === 'corrupt') {
    throw new UserError('FILE_ACCESS', `config.json 内容已损坏且无法备份（${(error && error.code) || 'ERROR'}），已拒绝覆盖以免设置丢失`);
  }
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify({ version: 3, ...next }, null, 2), 'utf8');
  fs.renameSync(tmp, file);
  return next;
}

/** 统计是否应当启用：默认开启，用户主动关闭（declined）或环境/开发态锁定时不启用。 */
export function usageAllowed(settings, locked = false) {
  return !locked && !!settings && settings.usageConsent === 'granted';
}
