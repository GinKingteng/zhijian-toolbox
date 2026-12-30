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

// 单个文件名（不含目录、不含后面追加的扩展名和 -2 后缀）保留的最大 UTF-8 字节数。
// APFS/ext4 限制 255 字节，Windows 限制 255 个 UTF-16 单元且整条路径 260 字符，
// 留出后缀与扩展名的空间，避免中文长文件名在 writeFile 时才失败。
const MAX_NAME_BYTES = 150;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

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

export function safeName(name, fallback = 'file') {
  let cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  cleaned = truncateBytes(cleaned, MAX_NAME_BYTES).trim().replace(/[. ]+$/g, '');
  if (!cleaned) return fallback;
  // Windows 保留设备名（CON、NUL、COM1…，带扩展名也算）无法作为文件名创建。
  if (WINDOWS_RESERVED.test(cleaned)) cleaned = '_' + cleaned;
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
  } catch {
    throw new UserError('FILE_NOT_FOUND', `找不到文件：${file}`);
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
