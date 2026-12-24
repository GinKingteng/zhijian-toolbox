// 指间轻转 · 隐私选项过滤。历史 / 预设 / 日志都不得保存密码类字段。
const SENSITIVE_KEY_RE = /(^|[_-])(pass(word)?|pwd|secret|token|credential|pin)($|[_-])|密码/i;
const SENSITIVE_TOKENS = new Set([
  'pass', 'passwd', 'password', 'passcode', 'passphrase', 'passkey', 'pwd', 'secret', 'secrets',
  'token', 'tokens', 'credential', 'credentials', 'pin',
]);

/** 键名是否属于密码/凭据类（userPassword、ownerPassword、password、pdfPassword、apiToken … 都命中）。 */
export function isSensitiveKey(key) {
  const s = String(key || '');
  if (!s) return false;
  if (/密码/.test(s)) return true;
  if (SENSITIVE_KEY_RE.test(s)) return true;
  // 驼峰/无分隔：userPassword → user + Password → password；apiToken → api + token。
  const tokens = s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((t) => t.toLowerCase());
  return tokens.some((t) => SENSITIVE_TOKENS.has(t) || t.endsWith('password') || t.endsWith('passwd') || t.endsWith('secret') || t.endsWith('token'));
}

/** 递归剔除对象/数组里的密码类键，返回新对象（不修改入参）。 */
export function stripSensitive(value, depth = 0) {
  if (depth > 6) return value;
  if (Array.isArray(value)) return value.map((v) => stripSensitive(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const k of Object.keys(value)) {
    if (isSensitiveKey(k)) continue;
    out[k] = stripSensitive(value[k], depth + 1);
  }
  return out;
}
