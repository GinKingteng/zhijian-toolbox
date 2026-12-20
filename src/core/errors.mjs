// 纸间 · 面向用户的错误类型。渲染层按 code 本地化，message 仅作兜底。
export class UserError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = 'UserError';
    this.code = code || 'UNKNOWN';
    if (detail !== undefined) this.detail = detail;
  }
}

export function toUserError(err) {
  if (err instanceof UserError) return err;
  const msg = String((err && err.message) || err || '');
  if (/encrypted|password/i.test(msg)) return new UserError('ENCRYPTED_PDF', msg);
  if (/pdf/i.test(msg) && /(parse|format|invalid|structure|corrupt)/i.test(msg)) {
    return new UserError('PDF_CORRUPT', msg);
  }
  if (err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'EPERM')) {
    return new UserError('FILE_ACCESS', msg, err.code);
  }
  return new UserError('UNKNOWN', msg);
}
