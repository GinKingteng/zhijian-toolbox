// 指间轻转 · 面向用户的错误类型。渲染层按 code 本地化，message 仅作兜底。
export class UserError extends Error {
  constructor(code, message, detail) {
    super(message || code);
    this.name = 'UserError';
    this.code = code || 'UNKNOWN';
    if (detail !== undefined) this.detail = detail;
  }
}

// 注意不要加 \b 词边界：sharp/libvips 的报错是 pngload / jpegload / webpload 这类连写。
const FILE_ACCESS_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EMFILE', 'ENFILE', 'EBUSY', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG', 'EIO', 'EXDEV', 'ENOTEMPTY', 'EEXIST']);
const IMAGE_ERROR_RE = /(vips|jpe?g|png|webp|gif|tiff?|avif|heif|svg|image)/i;

/** 给原始异常归类为面向用户的 code；UserError 原样保留。 */
export function errorCodeOf(err, fallback = 'UNKNOWN') {
  if (err instanceof UserError) return err.code || fallback;
  const msg = String((err && err.message) || err || '');
  if (/encrypted|password/i.test(msg)) return 'ENCRYPTED_PDF';
  if (/pdf/i.test(msg) && /(parse|format|invalid|structure|corrupt|syntax)/i.test(msg)) return 'PDF_CORRUPT';
  const code = err && err.code;
  if (FILE_ACCESS_CODES.has(code)) return 'FILE_ACCESS';
  if (IMAGE_ERROR_RE.test(msg)) return 'IMAGE_CORRUPT';
  return fallback;
}

export function toUserError(err) {
  if (err instanceof UserError) return err;
  const msg = String((err && err.message) || err || '');
  const code = errorCodeOf(err);
  if (code === 'FILE_ACCESS') return new UserError('FILE_ACCESS', msg, err && err.code ? err.code : undefined);
  return new UserError(code, msg);
}
