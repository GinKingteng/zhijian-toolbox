import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { UserError } from './errors.mjs';

// 图片输入白名单：与 sharp 当前构建的解码能力一致（BMP 无解码器、HEIC 无 HEVC 解码，均不收录）。
// main 的 picker 也从这里派生，三处（本文件 / main / 目录 kind）保持同一集合。
export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.tif', '.tiff', '.avif', '.svg']);
export const PDF_EXT = '.pdf';

export function extOf(file) {
  return path.extname(String(file || '')).toLowerCase();
}

export function baseOf(file) {
  return path.basename(String(file || ''), path.extname(String(file || '')));
}

export function isImage(file) {
  return IMAGE_EXTS.has(extOf(file));
}

export function isPdf(file) {
  return extOf(file) === PDF_EXT;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// 单个文件名主体保留的最大 UTF-8 字节数（含扩展名，不含外部另加的 -2 序号）。
// APFS/ext4 限制 255 字节，Windows 限制 255 个 UTF-16 单元且整条路径 260 字符，
// 150 字节给扩展名（最长保留 16 字节）与 uniquePath 的 -2/-3/-1000 序号留出余量，
// 避免中文/emoji 长文件名在 writeFile 时才失败。
const MAX_NAME_BYTES = 150;
// 超过这个字节数的“扩展名”不单独保留，避免把超长尾串当作扩展名而把主体截没。
const MAX_KEEP_EXT_BYTES = 16;
// Windows 保留设备名：CON/PRN/AUX/NUL/COM1-9/LPT1-9，大小写不敏感；
// 带扩展名（CON.txt、NUL.tar.gz）或设备名后跟空格/点（"CON .txt"）同样被 Windows 拒绝。
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:[ .].*)?$/i;

function truncateBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out.replace(/[. ]+$/g, '');
}

/** 超长时截断主体、保留末尾扩展名（如 .pdf / .gz），不切在多字节字符中间。 */
function truncatePreservingExt(text) {
  if (Buffer.byteLength(text, 'utf8') <= MAX_NAME_BYTES) return text;
  let stem = text;
  let ext = '';
  const dot = text.lastIndexOf('.');
  if (dot > 0) {
    const tail = text.slice(dot);
    const tailBytes = Buffer.byteLength(tail, 'utf8');
    // 开头的点不算；点后（扩展名主体）不能含空格或点（"a.tar.gz" 只保留最后的 ".gz"）
    if (tailBytes > 1 && tailBytes <= MAX_KEEP_EXT_BYTES && !/[ .]/.test(tail.slice(1))) {
      stem = text.slice(0, dot);
      ext = tail;
    }
  }
  const budget = MAX_NAME_BYTES - Buffer.byteLength(ext, 'utf8');
  const cut = truncateBytes(stem, budget).trim().replace(/[. ]+$/g, '');
  return (cut || 'file') + ext;
}

export function safeName(name, fallback = 'file') {
  let cleaned = String(name || '')
    // Windows 非法字符 + 控制字符（C0、DEL、C1；\t 等也在这里清成安全字符）
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  cleaned = truncatePreservingExt(cleaned).trim().replace(/[. ]+$/g, '');
  if (!cleaned) return fallback;
  // Windows 保留设备名（CON、NUL、COM1…，带扩展名或 "CON .txt" 变体也算）无法作为文件名创建。
  if (WINDOWS_RESERVED.test(cleaned)) {
    // 加前缀后按同一字节上限再截断（主体变短，扩展名仍保留）。
    cleaned = truncatePreservingExt('_' + cleaned);
  }
  return cleaned;
}

export function uniquePath(dir, base, ext) {
  const cleanBase = safeName(base, 'output');
  const cleanExt = ext.startsWith('.') ? ext : '.' + ext;
  let candidate = path.join(dir, cleanBase + cleanExt);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
    i += 1;
  }
  return candidate;
}

export function uniqueDir(dir, base) {
  const cleanBase = safeName(base, 'output');
  let candidate = path.join(dir, cleanBase);
  let i = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${cleanBase}-${i}`);
    i += 1;
  }
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}

export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

export async function statSize(file) {
  const st = await fsp.stat(file);
  return st.size;
}

export async function assertFile(file) {
  let st;
  try {
    st = await fsp.stat(file);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new UserError('FILE_NOT_FOUND', `找不到文件：${file}`);
    if (code === 'EACCES' || code === 'EPERM') throw new UserError('FILE_ACCESS', `没有权限读取：${path.basename(file)}（${code}）`);
    if (code === 'ENAMETOOLONG') throw new UserError('FILE_ACCESS', `文件路径过长，无法访问：${path.basename(file)}`);
    throw new UserError('FILE_ACCESS', `无法访问文件：${path.basename(file)}（${code || (err && err.message) || '未知错误'}）`);
  }
  if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${file}`);
  return st;
}

export async function assertFiles(files, predicate, message) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  for (const f of files) {
    await assertFile(f);
    if (predicate && !predicate(f)) throw new UserError('UNSUPPORTED_FILE', message || `不支持的文件：${path.basename(f)}`);
  }
}

/** 解析页码范围，如 "1-3, 5, 8-10"；返回按顺序的范围数组（1 基）。 */
export function parseRanges(spec, totalPages) {
  if (!Number.isInteger(totalPages) || totalPages < 1) {
    throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
  }
  const text = String(spec || '').trim();
  if (!text) return [[1, totalPages]];
  const parts = text.split(/[,，;；\s]+/).filter(Boolean);
  const ranges = [];
  for (const part of parts) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new UserError('INVALID_RANGE', `页码范围格式不对：${part}`);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > totalPages) {
      throw new UserError('INVALID_RANGE', `页码范围超出文档页数（共 ${totalPages} 页）：${part}`);
    }
    ranges.push([a, b]);
  }
  return ranges;
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

export function formatPct(before, after) {
  if (!before || !after) return '';
  const d = Math.round((1 - after / before) * 100);
  if (d > 0) return `-${d}%`;
  if (d < 0) return `+${Math.abs(d)}%`;
  return '0%';
}
