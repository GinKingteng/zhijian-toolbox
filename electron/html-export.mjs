// 指间轻转 · 「编辑网页」后端能力（表格读取、导出、网址打开、模板、zip/目录加载）。
// 纯逻辑集中在 @file，便于 Node 单测；依赖 Electron 的部分（BrowserWindow）由 main.mjs 注入。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { UserError } from '../src/core/errors.mjs';
import { baseOf, extOf, safeName } from '../src/core/files.mjs';
import {
  MAX_HTML_BYTES, MAX_HTML_SAVE_BYTES, isHtmlFile, decodeHtmlBuffer, encodeHtml, injectBase, detectScriptHeavy,
} from '../src/core/html-tools.mjs';

export const TABLE_MAX_ROWS = 2000;
export const EXPORT_FORMATS = ['folder', 'zip', 'pdf', 'png', 'html'];
export const TEMPLATE_NAMES = ['blank', 'onepage', 'event', 'resume', 'portfolio'];
export const MAX_URL_LENGTH = 2048;
export const MAX_FETCH_BYTES = 20 * 1024 * 1024;
export const MAX_UNZIP_BYTES = 200 * 1024 * 1024;
export const MAX_UNZIP_ENTRIES = 20000;
export const EXPORT_DIR_NAME = '指间轻转输出';
export const PNG_MAX_HEIGHT = 30000;
export const PDF_PAGE_SIZES = ['A4', 'A3', 'Letter'];
export const EXPORT_FORMAT_EXT = { folder: '', zip: '.zip', pdf: '.pdf', png: '.png', html: '.html' };

/** PDF 纸张：只接受 A4/A3/Letter（大小写不敏感），其余一律回退 A4。 */
export function normalizePdfPageSize(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (s === 'a3') return 'A3';
  if (s === 'letter') return 'Letter';
  return 'A4';
}

// 延迟加载两个较重的依赖，避免拖慢应用启动 / 简单单测。
async function loadExcelJS() {
  const mod = await import('exceljs');
  const ExcelJS = (mod && mod.default) || mod;
  if (!ExcelJS || !ExcelJS.Workbook) throw new Error('exceljs unavailable');
  return ExcelJS;
}
async function loadJSZip() {
  const mod = await import('jszip');
  return (mod && mod.default) || mod;
}

// ───────────────────────────── 表格读取 ─────────────────────────────

/** 简单 CSV 解析（RFC 4180 风格）：支持 UTF-8 BOM、引号字段、"" 转义、引号内逗号与换行、CRLF/LF/CR。 */
export function parseCsv(text) {
  let s = String(text ?? '');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;
  const n = s.length;
  while (i < n) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"' && field === '' && !fieldStarted) {
      inQuotes = true; fieldStarted = true; i += 1; continue;
    }
    if (ch === ',') {
      row.push(field); field = ''; fieldStarted = false; i += 1; continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && s[i + 1] === '\n') i += 1;
      i += 1;
      row.push(field); field = ''; fieldStarted = false;
      rows.push(row); row = [];
      continue;
    }
    field += ch; fieldStarted = true; i += 1;
  }
  if (field !== '' || row.length > 0 || fieldStarted) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function isBlankRow(cells) {
  return !cells.some((c) => String(c ?? '').trim() !== '');
}

/** 读取 .csv / .xlsx，返回 { rows(上限 2000 行), sheetName, totalRows(真实非空行数) }。 */
export async function readTable(inputPath) {
  const file = typeof inputPath === 'string' ? inputPath.trim() : '';
  if (!file) throw new UserError('NO_FILES', '请先选择表格文件');
  let st;
  try { st = await fsp.stat(file); } catch { throw new UserError('NO_FILES', '找不到这个表格文件，请重新选择'); }
  if (!st.isFile()) throw new UserError('BAD_TABLE', '这个文件不是表格，请选择 .xlsx 或 .csv 文件');
  const ext = extOf(file);
  if (ext !== '.xlsx' && ext !== '.csv') {
    throw new UserError('BAD_TABLE', '只支持读取 .xlsx 和 .csv 表格');
  }
  if (st.size === 0) throw new UserError('BAD_TABLE', '这个表格是空的，读不出内容');

  if (ext === '.csv') {
    let text = '';
    try { text = new TextDecoder('utf-8').decode(await fsp.readFile(file)); } catch {
      throw new UserError('BAD_TABLE', '这个表格读不出来，请确认文件没有损坏');
    }
    let all;
    try { all = parseCsv(text); } catch {
      throw new UserError('BAD_TABLE', '这个表格读不出来，请确认文件没有损坏');
    }
    const nonEmpty = all.filter((r) => !isBlankRow(r));
    if (!nonEmpty.length) throw new UserError('BAD_TABLE', '这个表格是空的，读不出内容');
    return {
      rows: nonEmpty.slice(0, TABLE_MAX_ROWS).map((r) => r.map((c) => String(c ?? ''))),
      sheetName: safeName(baseOf(file), 'CSV'),
      totalRows: nonEmpty.length,
    };
  }

  // xlsx
  try {
    const ExcelJS = await loadExcelJS();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const sheet = wb.worksheets.find((ws) => ws && ws.state !== 'hidden') || wb.worksheets[0];
    if (!sheet) throw new Error('no worksheet');
    const colCount = Math.max(1, Math.min(Number(sheet.columnCount) || 1, 500));
    const rowCount = Math.max(0, Number(sheet.rowCount) || 0);
    const rows = [];
    let totalRows = 0;
    for (let r = 1; r <= rowCount; r += 1) {
      const row = sheet.getRow(r);
      const cells = [];
      for (let c = 1; c <= colCount; c += 1) {
        let text = '';
        try {
          const cell = row.getCell(c);
          const t = cell.text;
          if (typeof t === 'string') text = t;
          else if (t !== null && t !== undefined) text = String(t);
          else if (cell.value !== null && cell.value !== undefined && typeof cell.value !== 'object') text = String(cell.value);
        } catch { text = ''; }
        cells.push(text);
      }
      if (isBlankRow(cells)) continue;
      totalRows += 1;
      if (rows.length < TABLE_MAX_ROWS) rows.push(cells);
    }
    return { rows, sheetName: String(sheet.name || 'Sheet1'), totalRows };
  } catch {
    throw new UserError('BAD_TABLE', '这个表格读不出来，请确认文件没有损坏');
  }
}

// ───────────────────────────── 导出路径 ─────────────────────────────

/** 默认导出路径：源文件同目录下「指间轻转输出」/ 原名-已修改 + 后缀；无源目录用 documents；重名递增「 (1)」。 */
export function defaultExportPath({ format, sourcePath, suggestedName, documentsDir, exists = fs.existsSync } = {}) {
  if (!EXPORT_FORMATS.includes(format)) throw new UserError('BAD_FORMAT', '不支持的导出格式');
  const src = typeof sourcePath === 'string' ? sourcePath.trim() : '';
  const srcDir = src && path.isAbsolute(src) ? path.dirname(src) : '';
  const outRoot = srcDir
    ? path.resolve(srcDir, EXPORT_DIR_NAME)
    : path.resolve(documentsDir || os.homedir(), EXPORT_DIR_NAME);
  const srcBase = src ? safeName(baseOf(src) || '网页', '网页') : '网页';
  let base = `${srcBase || '网页'}-已修改`;
  const sug = typeof suggestedName === 'string' ? suggestedName.trim() : '';
  if (sug) {
    let clean = path.basename(sug.replace(/\\/g, '/'));
    clean = clean.replace(/\.(zip|pdf|png|html?)$/i, '');
    clean = safeName(clean, '');
    if (clean) {
      const noSeq = clean.replace(/ \(\d+\)$/, '');
      base = /-已修改$/.test(noSeq) ? noSeq : `${noSeq}-已修改`;
    }
  }
  const ext = EXPORT_FORMAT_EXT[format];
  let candidate = path.join(outRoot, base + ext);
  let i = 1;
  while (exists(candidate)) {
    candidate = path.join(outRoot, `${base} (${i})${ext}`);
    i += 1;
  }
  return candidate;
}

/** 给用户手输的名字补上对应后缀（folder 不补）。 */
export function ensureExportExtension(file, format) {
  const ext = EXPORT_FORMAT_EXT[format] || '';
  if (!ext) return file;
  const cur = path.extname(file).toLowerCase();
  const ok = format === 'html' ? (cur === '.html' || cur === '.htm') : cur === ext;
  return ok ? file : `${file}${ext}`;
}

/**
 * 校验导出目标：文件格式不得写到源文件直接所在目录（同目录）；folder 不得就是源目录；
 * 覆盖源文件仅 html 格式且 confirmOverwrite===true 才允许。返回解析后的绝对路径。
 */
export function assertExportTarget({ format, sourcePath, outputPath, confirmOverwrite = false } = {}) {
  if (!EXPORT_FORMATS.includes(format)) throw new UserError('BAD_FORMAT', '不支持的导出格式');
  const rawOut = typeof outputPath === 'string' ? outputPath.trim() : '';
  if (!rawOut) throw new UserError('BAD_PATH', '缺少导出位置');
  const out = path.resolve(rawOut);
  const srcRaw = typeof sourcePath === 'string' ? sourcePath.trim() : '';
  if (!srcRaw) return out;
  const src = path.resolve(srcRaw);
  const srcDir = path.dirname(src);
  if (out === src) {
    if (format === 'html' && confirmOverwrite === true) return out;
    throw new UserError('OVERWRITE_SOURCE', '不能覆盖原文件，请另存一份或二次确认');
  }
  if (format === 'folder') {
    if (out === srcDir) {
      throw new UserError('BAD_PATH', '不能把导出文件夹直接设为源文件所在目录，请选择单独的“指间轻转输出”文件夹');
    }
    return out;
  }
  if (path.dirname(out) === srcDir) {
    throw new UserError('BAD_PATH', '请不要导出到源文件所在目录，请选择“指间轻转输出”等单独的位置');
  }
  return out;
}

function sourceDirFor(sourcePath, documentsDir) {
  const s = typeof sourcePath === 'string' ? sourcePath.trim() : '';
  if (!s) return '';
  if (path.isAbsolute(s)) return path.dirname(s);
  return documentsDir || '';
}

function entryNameFor(sourcePath) {
  const s = typeof sourcePath === 'string' ? sourcePath.trim() : '';
  const base = s ? path.basename(s) : '';
  if (base && /\.html?$/i.test(base)) return base;
  return 'index.html';
}

// ───────────────────────────── 本地资源解析 / 复制 ─────────────────────────────

const EXTERNAL_REF_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/|#|\/|\?)/;
const SRC_ATTRS = new Set(['src', 'href', 'poster', 'data', 'background']);

function* attrPairs(attrText) {
  const re = /([-:@a-zA-Z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(String(attrText || '')))) {
    yield [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? ''];
  }
}

function srcsetUrls(value) {
  const out = [];
  for (const part of String(value ?? '').split(',')) {
    const t = part.trim();
    if (!t || /^data:/i.test(t)) continue;
    const url = t.split(/\s+/)[0];
    if (url) out.push(url);
  }
  return out;
}

/** 从 CSS 文本提取 url(...) 与 @import "..." 引用（原样返回，不解析）。 */
export function extractCssReferences(css) {
  const s = String(css ?? '');
  const refs = [];
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi;
  let m;
  while ((m = urlRe.exec(s))) refs.push((m[1] ?? m[2] ?? m[3] ?? '').trim());
  const importRe = /@import\s+(?:"([^"]*)"|'([^']*)')/gi;
  while ((m = importRe.exec(s))) refs.push((m[1] ?? m[2] ?? '').trim());
  return refs.filter(Boolean);
}

/** 从 HTML 提取静态本地资源引用（src/href/poster/data/background/srcset/style url()/<style> 内 url()）。 */
export function extractHtmlReferences(html) {
  const refs = [];
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  // <script src="...">：只取开标签属性，正文不当作标签
  s = s.replace(/<script\b([^>]*)>[\s\S]*?<\/script\s*>/gi, (_m, attrs) => {
    for (const [name, val] of attrPairs(attrs)) if (name === 'src') refs.push(val.trim());
    return '';
  });
  // <style> 内容
  s = s.replace(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi, (_m, css) => {
    refs.push(...extractCssReferences(css));
    return '';
  });
  const tagRe = /<([a-zA-Z][a-zA-Z0-9:-]*)\b([^>]*)>/g;
  let tm;
  while ((tm = tagRe.exec(s))) {
    const tagName = tm[1].toLowerCase();
    if (tagName === 'base') continue;
    for (const [name, val] of attrPairs(tm[2])) {
      if (SRC_ATTRS.has(name)) { const v = val.trim(); if (v) refs.push(v); }
      else if (name === 'srcset') { for (const u of srcsetUrls(val)) refs.push(u); }
      else if (name === 'style') refs.push(...extractCssReferences(val));
    }
  }
  return [...new Set(refs.filter(Boolean))];
}

function isExternalRef(ref) {
  const t = String(ref ?? '').trim();
  return !t || EXTERNAL_REF_RE.test(t);
}

async function resolveOneRef(ref, baseDir, baseReal) {
  const raw = String(ref ?? '').trim();
  if (isExternalRef(raw)) return null;
  let pathPart = raw.split('#')[0].split('?')[0];
  if (!pathPart) return null;
  let decoded = pathPart;
  try { decoded = decodeURIComponent(pathPart); } catch {}
  decoded = decoded.replace(/\\/g, '/').replace(/^\.\//, '');
  if (/^[a-zA-Z]:/.test(decoded)) return null;
  const abs = path.resolve(baseDir, decoded);
  try {
    const real = await fsp.realpath(abs);
    const prefix = baseReal.endsWith(path.sep) ? baseReal : baseReal + path.sep;
    if (real !== baseReal && !real.startsWith(prefix)) return null;
    const rel = path.relative(baseReal, real);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const st = await fsp.stat(real);
    if (!st.isFile()) return null;
    return { rel: rel.split(path.sep).join('/'), abs: real };
  } catch { return null; }
}

/** 解析 HTML 直接引用到的、存在于 sourceDir（含子目录）内的本地文件；不递归 CSS。 */
export async function resolveLocalAssets(html, sourceDir) {
  const dir = typeof sourceDir === 'string' ? sourceDir.trim() : '';
  if (!dir) return [];
  let baseReal;
  try { baseReal = await fsp.realpath(dir); } catch { return []; }
  const out = [];
  const seen = new Set();
  for (const ref of extractHtmlReferences(html)) {
    const item = await resolveOneRef(ref, baseReal, baseReal);
    if (!item || seen.has(item.rel)) continue;
    seen.add(item.rel);
    out.push(item);
  }
  return out;
}

/** 递归收集：HTML 直接资源 + 被引用本地 CSS 里的 url()/@import 资源（防环、防目录逃逸）。 */
async function collectAssets(html, sourceDir) {
  const dir = typeof sourceDir === 'string' ? sourceDir.trim() : '';
  if (!dir) return { assets: [], baseReal: '' };
  let baseReal;
  try { baseReal = await fsp.realpath(dir); } catch { return { assets: [], baseReal: '' }; }
  const queue = extractHtmlReferences(html).map((ref) => ({ ref, baseDir: baseReal }));
  const assets = [];
  const seen = new Set();
  while (queue.length) {
    const { ref, baseDir } = queue.shift();
    const item = await resolveOneRef(ref, baseDir, baseReal);
    if (!item || seen.has(item.rel)) continue;
    seen.add(item.rel);
    assets.push(item);
    if (/\.css$/i.test(item.rel)) {
      let css = '';
      try { css = await fsp.readFile(item.abs, 'utf8'); } catch { continue; }
      for (const r of extractCssReferences(css)) queue.push({ ref: r, baseDir: path.dirname(item.abs) });
    }
  }
  return { assets, baseReal };
}

async function copyAssetList(assets, outRoot, skipRel) {
  const copied = [];
  const root = path.resolve(outRoot);
  for (const a of assets) {
    if (skipRel && a.rel === skipRel) continue;
    const dest = path.join(root, ...a.rel.split('/'));
    const relCheck = path.relative(root, dest);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
    let data;
    try { data = await fsp.readFile(a.abs); } catch { continue; }
    try {
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, data);
    } catch { throw new UserError('EXPORT_FAILED', '导出失败：无法写入输出文件，请检查磁盘空间或写入权限'); }
    copied.push({ rel: a.rel, dest, size: data.length });
  }
  return copied;
}

/**
 * 复制网页引用的本地资源到 outDir（保持相对路径；递归 CSS 资源）。
 * 返回 { files, copied:[{rel,dest,size}] }；files 不含入口 html。
 */
export async function copyAssets({ html, sourceDir, outDir, entryName, documentsDir } = {}) {
  const out = path.resolve(String(outDir || ''));
  const dir = sourceDir || documentsDir || '';
  const { assets } = await collectAssets(html, dir);
  const copied = await copyAssetList(assets, out, entryName || '');
  return { files: copied.length, copied, rels: copied.map((c) => c.rel) };
}

/** 写入入口 HTML + 所引用资源（folder 导出的核心）。返回 files 为写入的文件总数（含入口）。 */
export async function writeHtmlSite({ html, sourcePath, outDir, documentsDir } = {}) {
  const outRoot = path.resolve(String(outDir || ''));
  const entryName = entryNameFor(sourcePath);
  const bytes = encodeHtml(html ?? '');
  if (bytes.length > MAX_HTML_SAVE_BYTES) throw new UserError('TOO_LARGE', '编辑后的 HTML 超过 64 MB，无法保存');
  const sourceDir = sourceDirFor(sourcePath, documentsDir);
  const { assets } = sourceDir ? await collectAssets(html, sourceDir) : { assets: [] };
  const entryPath = path.join(outRoot, entryName);
  try {
    await fsp.mkdir(outRoot, { recursive: true });
    await fsp.writeFile(entryPath, bytes);
  } catch {
    throw new UserError('EXPORT_FAILED', '导出失败：无法写入输出文件，请检查磁盘空间或写入权限');
  }
  const copied = await copyAssetList(assets, outRoot, entryName);
  return {
    entryName, entryPath, outDir: outRoot,
    files: 1 + copied.length,
    size: bytes.length + copied.reduce((n, c) => n + c.size, 0),
    list: [entryName, ...copied.map((c) => c.rel)],
  };
}

/** 与 folder 相同内容，打包成 zip（内存）。返回 { buffer, files, entryName, size }（size 为写入内容原始字节和）。 */
export async function zipFolder({ html, sourcePath, documentsDir } = {}) {
  const entryName = entryNameFor(sourcePath);
  const bytes = encodeHtml(html ?? '');
  if (bytes.length > MAX_HTML_SAVE_BYTES) throw new UserError('TOO_LARGE', '编辑后的 HTML 超过 64 MB，无法保存');
  const sourceDir = sourceDirFor(sourcePath, documentsDir);
  const { assets } = sourceDir ? await collectAssets(html, sourceDir) : { assets: [] };
  const JSZip = await loadJSZip();
  const zip = new JSZip();
  zip.file(entryName, bytes);
  let files = 1;
  let size = bytes.length;
  const list = [entryName];
  for (const a of assets) {
    if (a.rel === entryName) continue;
    let data;
    try { data = await fsp.readFile(a.abs); } catch { continue; }
    zip.file(a.rel, data);
    files += 1;
    size += data.length;
    list.push(a.rel);
  }
  let buffer;
  try {
    buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  } catch {
    throw new UserError('EXPORT_FAILED', '导出失败：ZIP 压缩包生成失败');
  }
  return { buffer, files, entryName, size, list };
}

async function writeOutFile(file, data, message) {
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, data);
  } catch {
    throw new UserError('EXPORT_FAILED', message || '导出失败：无法写入输出文件，请检查磁盘空间或写入权限');
  }
}

const INLINE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.eot': 'application/vnd.ms-fontobject',
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
};

async function replaceAsync(str, re, fn) {
  const input = String(str ?? '');
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let out = '';
  let last = 0;
  let m;
  while ((m = g.exec(input))) {
    out += input.slice(last, m.index);
    out += await fn(...m);
    last = g.lastIndex;
    if (m[0] === '') g.lastIndex += 1;
  }
  return out + input.slice(last);
}

async function fileToDataUri(raw, baseDir, baseReal) {
  const ref = String(raw ?? '').trim();
  if (!ref || /^data:/i.test(ref)) return null;
  const item = await resolveOneRef(ref, baseDir, baseReal);
  if (!item) return null;
  let st;
  try { st = await fsp.stat(item.abs); } catch { return null; }
  if (!st.isFile() || st.size > 24 * 1024 * 1024) return null;
  let data;
  try { data = await fsp.readFile(item.abs); } catch { return null; }
  return `data:${INLINE_MIME[extOf(item.abs)] || 'application/octet-stream'};base64,${data.toString('base64')}`;
}

async function inlineCssLocalAssets(css, baseDir, baseReal, depth = 0) {
  let out = String(css ?? '');
  if (depth < 3) {
    out = await replaceAsync(out, /@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?([^;]*);/gi, async (m, ref, tail) => {
      const item = await resolveOneRef(ref, baseDir, baseReal);
      if (!item || !/\.css$/i.test(item.rel)) return m;
      try {
        const inner = await inlineCssLocalAssets(await fsp.readFile(item.abs, 'utf8'), path.dirname(item.abs), baseReal, depth + 1);
        const media = String(tail || '').trim();
        return media ? `@media ${media} { ${inner} }` : inner;
      } catch { return m; }
    });
  }
  out = await replaceAsync(out, /url\(\s*([^)]*?)\s*\)/gi, async (m, inner) => {
    const raw = String(inner || '').trim().replace(/^["']|["']$/g, '');
    if (!raw || /^data:/i.test(raw) || /^#/.test(raw) || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) return m;
    const uri = await fileToDataUri(decodeHtmlEntities(raw), baseDir, baseReal);
    return uri ? `url("${uri}")` : m;
  });
  return out;
}

/**
 * 把单个 HTML 里的本地图片、样式、脚本等内联为 data URI / <style> / 内联脚本，
 * 让导出的单网页离开源目录（或 zip 解压临时目录）也能独立打开。
 */
export async function inlineHtmlLocalAssets(html, sourcePath, documentsDir = '') {
  const dir = sourceDirFor(sourcePath, documentsDir);
  if (!dir) return String(html ?? '');
  let baseReal;
  try { baseReal = await fsp.realpath(dir); } catch { return String(html ?? ''); }
  let s = String(html ?? '');
  // 样式表链接 -> 内联 <style>（资源 url() 一并转 data URI）
  s = await replaceAsync(s, /<link\b([^>]*)>/gi, async (m, attrs) => {
    const rel = (attrs.match(/\brel\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    const hrefM = attrs.match(/\bhref\s*=\s*["']([^"']*)["']/i);
    if (!hrefM) return m;
    if (/\bstylesheet\b/i.test(rel)) {
      const item = await resolveOneRef(decodeHtmlEntities(hrefM[1]), baseReal, baseReal);
      if (!item) return m;
      try {
        const css = await inlineCssLocalAssets(await fsp.readFile(item.abs, 'utf8'), path.dirname(item.abs), baseReal);
        const media = (attrs.match(/\bmedia\s*=\s*["']([^"']*)["']/i) || [])[1];
        return `<style${media ? ` media="${attrEscape(decodeHtmlEntities(media))}"` : ''}>${css.replace(/<\/style/gi, '<\\/style')}</style>`;
      } catch { return m; }
    }
    if (/\bicon\b/i.test(rel)) {
      const uri = await fileToDataUri(decodeHtmlEntities(hrefM[1]), baseReal, baseReal);
      return uri ? m.replace(hrefM[0], `href="${uri}"`) : m;
    }
    return m;
  });
  // 本地脚本 -> 内联脚本
  s = await replaceAsync(s, /<script\b([^>]*?)\bsrc\s*=\s*(["'])([^"']+)\2([^>]*)>([\s\S]*?)<\/script\s*>/gi, async (m, before, _q, src, after) => {
    const item = await resolveOneRef(decodeHtmlEntities(src), baseReal, baseReal);
    if (!item) return m;
    let code;
    try { code = await fsp.readFile(item.abs, 'utf8'); } catch { return m; }
    const attrs = `${before || ''}${after || ''}`.replace(/\s*\bsrc\s*=\s*(["'])[^"']*\1/i, '').trimEnd();
    return `<script${attrs ? ' ' + attrs.trim() : ''}>${code.replace(/<\/script/gi, '<\\/script')}</script>`;
  });
  // 内联 <style> 内的资源
  s = await replaceAsync(s, /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, async (m, attrs, css) => {
    return `<style${attrs || ''}>${await inlineCssLocalAssets(css, baseReal, baseReal)}</style>`;
  });
  // 保护不会动到的代码块，避免后续标签属性替换误伤
  const blocks = [];
  s = s.replace(/<(style|script|pre|textarea)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi, (m) => {
    const key = `\u0000ZJBLOCK${blocks.length}\u0000`;
    blocks.push(m);
    return key;
  });
  // 图片 / 媒体 / poster / style 属性
  s = await replaceAsync(s, /<[a-zA-Z][^<>]*>/g, async (tag) => {
    if (/^<a\b/i.test(tag)) return tag;
    let out = await replaceAsync(tag, /\b(src|poster|background|data)\s*=\s*(["'])(.*?)\2/gi, async (m, attr, q, val) => {
      const uri = await fileToDataUri(decodeHtmlEntities(val), baseReal, baseReal);
      return uri ? `${attr}=${q}${uri}${q}` : m;
    });
    out = await replaceAsync(out, /\bstyle\s*=\s*(["'])([\s\S]*?)\1/gi, async (m, q, css) => {
      return `style=${q}${await inlineCssLocalAssets(decodeHtmlEntities(css), baseReal, baseReal)}${q}`;
    });
    return out;
  });
  s = s.replace(/\u0000ZJBLOCK(\d+)\u0000/g, (m, i) => blocks[Number(i)] ?? m);
  return s;
}

/** html 格式：仅写单个 HTML 文件；若给了源路径，把本地资源内联进去，方便单独发给别人或挪位置。 */
export async function exportHtmlFile({ html, outputPath, sourcePath, documentsDir } = {}) {
  const out = path.resolve(String(outputPath || ''));
  if (!outputPath) throw new UserError('BAD_PATH', '缺少导出位置');
  let outHtml = String(html ?? '');
  if (sourcePath) {
    try { outHtml = await inlineHtmlLocalAssets(outHtml, sourcePath, documentsDir); } catch { /* 单个资源失败时保留原链接 */ }
  }
  const bytes = encodeHtml(outHtml);
  if (bytes.length > MAX_HTML_SAVE_BYTES) throw new UserError('TOO_LARGE', '导出的单网页超过 64 MB，请改用「整套网站（文件夹）」或压缩包导出');
  await writeOutFile(out, bytes);
  return { path: out, outDir: path.dirname(out), name: path.basename(out), size: bytes.length };
}

/** folder 格式：写入口 html + 所引用的本机相对资源到 outputPath 目录。 */
export async function exportFolder({ html, sourcePath, outputPath, documentsDir } = {}) {
  if (!outputPath) throw new UserError('BAD_PATH', '缺少导出位置');
  const out = path.resolve(String(outputPath));
  let st = null;
  try { st = await fsp.stat(out); } catch {}
  if (st && !st.isDirectory()) throw new UserError('BAD_PATH', '导出位置不是一个文件夹');
  if (!st) {
    try { await fsp.mkdir(out, { recursive: true }); } catch {
      throw new UserError('EXPORT_FAILED', '导出失败：无法创建输出文件夹，请检查写入权限');
    }
  }
  const r = await writeHtmlSite({ html, sourcePath, outDir: out, documentsDir });
  return { path: out, outDir: out, name: path.basename(out), size: r.size, files: r.files };
}

/** zip 格式：与 folder 相同内容打包成 zip 写 outputPath。 */
export async function exportZip({ html, sourcePath, outputPath, documentsDir } = {}) {
  if (!outputPath) throw new UserError('BAD_PATH', '缺少导出位置');
  const out = path.resolve(String(outputPath));
  const r = await zipFolder({ html, sourcePath, documentsDir });
  await writeOutFile(out, r.buffer, '导出失败：ZIP 压缩包写入失败，请检查磁盘空间或写入权限');
  return { path: out, outDir: path.dirname(out), name: path.basename(out), size: r.buffer.length, files: r.files };
}

// ───────────────────────────── 绝对化 URL（网址打开） ─────────────────────────────

function decodeHtmlEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, code) => {
    const c = String(code).toLowerCase();
    if (c === 'amp') return '&';
    if (c === 'lt') return '<';
    if (c === 'gt') return '>';
    if (c === 'quot') return '"';
    if (c === 'apos') return "'";
    if (c === 'nbsp') return '\u00a0';
    try {
      if (c.startsWith('#x')) return String.fromCodePoint(parseInt(c.slice(2), 16));
      if (c.startsWith('#')) return String.fromCodePoint(parseInt(c.slice(1), 10));
    } catch {}
    return m;
  });
}

function attrEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function resolveAbsoluteUrl(raw, base) {
  const t = String(raw ?? '').trim();
  if (!t) return t;
  if (t.startsWith('#')) return t;
  if (/^(?:data|blob|javascript|mailto|tel|sms|about|file|ftp):/i.test(t)) return t;
  try { return new URL(t, base).href; } catch { return t; }
}

function absolutizeSrcset(raw, base) {
  return String(raw ?? '').split(',').map((part) => {
    const t = part.trim();
    if (!t) return '';
    if (/^data:/i.test(t)) return t;
    const m = /^(\S+)(\s+.*)?$/.exec(t);
    if (!m) return t;
    const abs = resolveAbsoluteUrl(decodeHtmlEntities(m[1]), base);
    return attrEscape(abs) + (m[2] || '');
  }).filter(Boolean).join(', ');
}

function absolutizeCss(css, base, forHtmlAttr) {
  const esc = forHtmlAttr ? attrEscape : (x) => String(x);
  return String(css ?? '').replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*?))\s*\)/gi, (m, a, b, c) => {
    const raw = (a ?? b ?? c ?? '').trim();
    if (!raw || raw.startsWith('#') || /^(?:data|blob|about):/i.test(raw)) return m;
    const abs = resolveAbsoluteUrl(decodeHtmlEntities(raw), base);
    return `url("${esc(abs)}")`;
  }).replace(/@import\s+(?:"([^"]*)"|'([^']*)')/gi, (m, a, b) => {
    const raw = (a ?? b ?? '').trim();
    if (!raw) return m;
    const abs = resolveAbsoluteUrl(decodeHtmlEntities(raw), base);
    return `@import "${esc(abs)}"`;
  });
}

function absolutizeTag(tag, base) {
  const nm = /^<([a-zA-Z][a-zA-Z0-9:-]*)\b/.exec(tag);
  if (!nm) return tag;
  const tagName = nm[1].toLowerCase();
  if (tagName === 'base') return tag;
  const attrRe = /(\s)([-:@a-zA-Z0-9_]+)(\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  return tag.replace(attrRe, (m, sp, name, eq, _quoted, dq, sq, bare) => {
    const raw = dq ?? sq ?? bare ?? '';
    const lname = String(name).toLowerCase();
    let next = null;
    if (lname === 'src' || lname === 'href' || lname === 'poster' || lname === 'data' || lname === 'background') {
      next = attrEscape(resolveAbsoluteUrl(decodeHtmlEntities(raw), base));
    } else if (lname === 'srcset') {
      next = absolutizeSrcset(raw, base);
    } else if (lname === 'style') {
      next = attrEscape(absolutizeCss(decodeHtmlEntities(raw), base, false));
    }
    if (next === null) return m;
    return `${sp}${name}${eq}"${next}"`;
  });
}

/**
 * 把 HTML 中的相对 URL（img/link/script/source/a 的 src/href、srcset、style url()、<style> url()）
 * 改写为绝对 URL，并注入（替换原有）<base href="最终地址">。脚本正文不改写。
 */
export function absolutizeHtml(html, baseUrl) {
  let s = String(html ?? '');
  const docUrl = String(baseUrl || '').trim();
  if (!docUrl) return s;
  let effective = docUrl;
  const baseTagMatch = /<base\b[^>]*>/i.exec(s);
  if (baseTagMatch) {
    const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(baseTagMatch[0]);
    if (hm) {
      const rawBase = decodeHtmlEntities(hm[1] ?? hm[2] ?? hm[3] ?? '');
      try { effective = new URL(rawBase, docUrl).href; } catch {}
    }
  }
  s = s.replace(/<base\b[^>]*>/gi, '');
  const tokenRe = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<\/?[a-zA-Z][^>]*>/gi;
  s = s.replace(tokenRe, (m) => {
    if (m.startsWith('<!--') || /^<script\b/i.test(m)) return m;
    if (/^<style\b/i.test(m)) {
      const openEnd = m.indexOf('>') + 1;
      const closeStart = m.lastIndexOf('</');
      return m.slice(0, openEnd) + absolutizeCss(m.slice(openEnd, closeStart), effective, false) + m.slice(closeStart);
    }
    if (/^<\//.test(m)) return m;
    return absolutizeTag(m, effective);
  });
  const baseTag = `<base href="${attrEscape(effective)}">`;
  if (/<head\b[^>]*>/i.test(s)) {
    s = s.replace(/<head\b[^>]*>/i, (m) => m + baseTag);
  } else if (/<html\b[^>]*>/i.test(s)) {
    s = s.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${baseTag}</head>`);
  } else {
    s = baseTag + s;
  }
  return s;
}

/** 从 HTML 标题和 URL 得出一个安全的“网页名”（用于编辑标签/默认文件名）。 */
export function nameFromHtml(html, url) {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(String(html ?? ''));
  let name = m ? decodeHtmlEntities(m[1]).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim() : '';
  if (!name) {
    try {
      const u = new URL(String(url || ''));
      const seg = decodeURIComponent((u.pathname.split('/').filter(Boolean).pop()) || '');
      name = seg.replace(/\.html?$/i, '') || u.hostname;
    } catch {}
  }
  return safeName(name || '网页', '网页') || '网页';
}

function decodeWebHtml(buf, contentType) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder('utf-8').decode(b.subarray(3));
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  const m = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(String(contentType || ''));
  if (m) {
    const label = String(m[1]).toLowerCase().replace(/^utf8$/, 'utf-8');
    try { return new TextDecoder(label).decode(b); } catch {}
  }
  return decodeHtmlBuffer(b);
}

function tooLargeFetchError(maxBytes) {
  const mb = Math.max(1, Math.round(maxBytes / 1048576));
  return new UserError('FETCH_FAILED', `这个网页太大了（超过 ${mb} MB），暂时打不开`);
}

async function readBodyLimited(res, maxBytes) {
  const hdr = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : NaN;
  if (Number.isFinite(hdr) && hdr > maxBytes) throw tooLargeFetchError(maxBytes);
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value instanceof Uint8Array ? value : (value || []));
        total += chunk.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw tooLargeFetchError(maxBytes);
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks);
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw tooLargeFetchError(maxBytes);
    return buf;
  }
  const text = typeof res.text === 'function' ? await res.text() : '';
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length > maxBytes) throw tooLargeFetchError(maxBytes);
  return buf;
}

const NON_WEB_CONTENT_RE = /^(?:image\/|audio\/|video\/|font\/|application\/(?:pdf|zip|octet-stream|x-zip-compressed|msword|vnd\.|x-msdownload))/i;

/**
 * 打开网址：只允许 http/https、≤2048 字符；30s 超时；响应体上限 20MB；跟随重定向；
 * 非 2xx/网络错误统一抛中文 FETCH_FAILED（不暴露原始英文异常）；按 charset 解码并把相对 URL 绝对化。
 * options.fetchImpl 供 main 注入 Electron net.fetch，也便于单测；timeoutMs/maxBytes 仅测试/内部使用。
 */
export async function openUrlHtml(inputUrl, options = {}) {
  const raw = typeof inputUrl === 'string' ? inputUrl.trim() : '';
  if (!raw) throw new UserError('BAD_URL', '请填写要打开的网址');
  if (raw.length > MAX_URL_LENGTH) throw new UserError('BAD_URL', '网址太长了，请换一个短一些的网址');
  let parsed;
  try { parsed = new URL(raw); } catch { throw new UserError('BAD_URL', '网址格式不对，请检查后重试'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UserError('BAD_URL', '只支持打开 http:// 或 https:// 开头的网址');
  }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new UserError('FETCH_FAILED', '这个网页打不开，请检查网址或网络后重试');
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 30000;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : MAX_FETCH_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { controller.abort(); } catch {} }, timeoutMs);
  const timeoutError = () => new UserError('FETCH_FAILED', '这个网页打开超时了，请检查网址或网络后重试');
  try {
    let res;
    try {
      res = await fetchImpl(parsed.href, {
        method: 'GET', redirect: 'follow', signal: controller.signal,
        headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
      });
    } catch {
      if (timedOut || controller.signal.aborted) throw timeoutError();
      throw new UserError('FETCH_FAILED', '这个网页打不开，请检查网址或网络后重试');
    }
    const status = Number(res && res.status) || 0;
    const ok = res && typeof res.ok === 'boolean' ? res.ok : (status >= 200 && status < 300);
    if (!ok) {
      throw new UserError('FETCH_FAILED', status ? `这个网页打不开（服务器返回 ${status}）` : '这个网页打不开，请检查网址后重试');
    }
    let finalUrl = res && typeof res.url === 'string' && res.url ? res.url : parsed.href;
    let fu;
    try { fu = new URL(finalUrl); } catch { fu = parsed; }
    if (fu.protocol !== 'http:' && fu.protocol !== 'https:') {
      throw new UserError('FETCH_FAILED', '这个网页打不开，请检查网址后重试');
    }
    const contentType = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
    const ctBase = contentType.split(';')[0].trim().toLowerCase();
    if (ctBase && NON_WEB_CONTENT_RE.test(ctBase)) {
      throw new UserError('FETCH_FAILED', '这个网址不是网页，请换一个网页地址');
    }
    let buf;
    try { buf = await readBodyLimited(res, maxBytes); } catch (err) {
      if (err instanceof UserError) throw err;
      if (timedOut || controller.signal.aborted) throw timeoutError();
      throw new UserError('FETCH_FAILED', '这个网页打不开，请检查网址或网络后重试');
    }
    const htmlText = decodeWebHtml(buf, contentType);
    const html = absolutizeHtml(htmlText, fu.href);
    return { html, baseUrl: fu.href, name: nameFromHtml(htmlText, fu.href) };
  } finally {
    clearTimeout(timer);
  }
}

// ───────────────────────────── 隐藏窗口导出 PNG / PDF ─────────────────────────────

function exportFailed(what) {
  const gap = /[A-Za-z]$/.test(what) ? ' ' : '';
  return new UserError('EXPORT_FAILED', `${what}${gap}失败，请稍后重试，或换一种导出方式`);
}

/**
 * Electron 内：隐藏窗口加载临时 HTML 副本（注入 base 指向源目录，不改输出 html），
 * finally 销毁窗口并清理临时目录。BrowserWindow 由 main 注入。
 */
async function withHiddenPage({ html, sourcePath, width, height, BrowserWindow }, run) {
  if (typeof BrowserWindow !== 'function') throw exportFailed('导出');
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-export-'));
  let win = null;
  try {
    let doc = String(html ?? '');
    const src = typeof sourcePath === 'string' ? sourcePath.trim() : '';
    if (src && path.isAbsolute(src)) {
      const dir = path.dirname(src);
      try {
        if (fs.statSync(dir).isDirectory()) doc = injectBase(doc, pathToFileURL(dir + path.sep).href);
      } catch {}
    }
    const tmpHtml = path.join(tmpDir, 'page.html');
    await fsp.writeFile(tmpHtml, encodeHtml(doc));
    win = new BrowserWindow({
      show: false,
      width,
      height,
      useContentSize: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: false,
        backgroundThrottling: false, spellcheck: false,
      },
    });
    const wc = win.webContents;
    const tmpUrl = pathToFileURL(tmpHtml).href;
    try { wc.setWindowOpenHandler(() => ({ action: 'deny' })); } catch {}
    const guard = (event, url) => {
      try {
        if (typeof url === 'string' && (url === tmpUrl || url.startsWith(tmpUrl + '#') || url.startsWith('#'))) return;
      } catch {}
      try { if (event && typeof event.preventDefault === 'function') event.preventDefault(); } catch {}
    };
    try { wc.on('will-navigate', guard); } catch {}
    try { wc.on('will-redirect', guard); } catch {}
    try { wc.on('will-attach-webview', (event) => { try { event.preventDefault(); } catch {} }); } catch {}
    try { if (typeof wc.setAudioMuted === 'function') wc.setAudioMuted(true); } catch {}
    await win.loadFile(tmpHtml);
    return await run({ win, wc, tmpHtml });
  } finally {
    try { if (win && typeof win.isDestroyed === 'function' && !win.isDestroyed()) win.destroy(); } catch {}
    try { await fsp.rm(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function waitForFrames(wc) {
  return wc.executeJavaScript('new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))); })', true).catch(() => true);
}

async function waitFontsReady(wc) {
  try {
    await wc.executeJavaScript(`(async () => {
      try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (e) {}
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))));
      return true;
    })()`, true);
  } catch {}
}

/**
 * png 格式：隐藏窗口截图整页（高度上限 PNG_MAX_HEIGHT=30000）。
 * 返回 { path, outDir, name, size, truncated, pageHeight, exportedHeight }：
 * 页面真实高度超过上限时 truncated=true，exportedHeight 为实际截取到的上限高度。
 * 缺 BrowserWindow 注入时报 EXPORT_FAILED。
 */
export async function exportPng({ html, sourcePath, outputPath, width, height, BrowserWindow } = {}) {
  if (!outputPath) throw new UserError('BAD_PATH', '缺少导出位置');
  const out = path.resolve(String(outputPath));
  const winWidth = Math.round(Math.min(Math.max(Number(width) || 1280, 320), 4000));
  const winHeight = Math.round(Math.min(Math.max(Number(height) || 900, 200), PNG_MAX_HEIGHT));
  try {
    return await withHiddenPage({ html, sourcePath, width: winWidth, height: winHeight, BrowserWindow }, async ({ win, wc }) => {
      await waitFontsReady(wc);
      let metrics = { sh: 0, iw: winWidth };
      try {
        metrics = await wc.executeJavaScript(`(() => {
          const de = document.documentElement; const body = document.body;
          return {
            sh: Math.max(de ? de.scrollHeight : 0, body ? body.scrollHeight : 0, window.innerHeight || 0),
            iw: window.innerWidth || ${winWidth},
          };
        })()`, true);
      } catch {}
      const contentWidth = winWidth;
      const pageHeight = Math.max(Math.round(Number(metrics && metrics.sh) || 0), winHeight);
      const fullHeight = Math.min(pageHeight, PNG_MAX_HEIGHT);
      const truncated = pageHeight > PNG_MAX_HEIGHT;
      // capturePage 只能截到窗口内区域：先把内容区高度拉到目标高度，再截整页。
      if (fullHeight > winHeight) {
        try { win.setContentSize(contentWidth, fullHeight); } catch {}
        await waitFontsReady(wc);
        await waitForFrames(wc);
      }
      let img;
      try {
        img = await wc.capturePage({ x: 0, y: 0, width: contentWidth, height: fullHeight });
      } catch {
        throw exportFailed('导出图片');
      }
      if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) throw exportFailed('导出图片');
      // 高分屏（devicePixelRatio=2 等）下 capturePage 返回的是物理像素图；按 CSS 像素目标宽度等比归一，
      // 让 PNG 的像素宽度/高度与页面 CSS 尺寸一致（导出参数里的 width/scrollHeight 即成品尺寸）。
      let shot = img;
      try {
        const px = img.getSize();
        if (px && px.width && px.width !== contentWidth) {
          shot = img.resize({ width: contentWidth, height: Math.max(1, Math.round((px.height * contentWidth) / px.width)) });
        }
      } catch {}
      const buf = shot.toPNG();
      if (!buf || !buf.length) throw exportFailed('导出图片');
      await writeOutFile(out, buf, '导出失败：无法写入 PNG 图片，请检查磁盘空间或写入权限');
      return { path: out, outDir: path.dirname(out), name: path.basename(out), size: buf.length, truncated, pageHeight, exportedHeight: fullHeight };
    });
  } catch (err) {
    if (err instanceof UserError && (err.code !== 'EXPORT_FAILED' || /^导出失败：/.test(err.message))) throw err;
    throw exportFailed('导出图片');
  }
}

/**
 * pdf 格式：隐藏窗口 printToPDF（默认 A4 纵向、打印背景、默认边距）写文件。
 * 支持 landscape（布尔，横向）与 pageSize（A4/A3/Letter，其余回退 A4）。
 * 返回 { path, outDir, name, size, pageSize, landscape }。
 */
export async function exportPdf({ html, sourcePath, outputPath, width, height, landscape = false, pageSize = 'A4', BrowserWindow } = {}) {
  if (!outputPath) throw new UserError('BAD_PATH', '缺少导出位置');
  const out = path.resolve(String(outputPath));
  const winWidth = Math.round(Math.min(Math.max(Number(width) || 1280, 320), 4000));
  const winHeight = Math.round(Math.min(Math.max(Number(height) || 900, 200), 20000));
  const paper = normalizePdfPageSize(pageSize);
  const isLandscape = landscape === true || landscape === 'true' || landscape === 1;
  try {
    return await withHiddenPage({ html, sourcePath, width: winWidth, height: winHeight, BrowserWindow }, async ({ wc }) => {
      await waitFontsReady(wc);
      await waitForFrames(wc);
      let buf;
      try {
        buf = await wc.printToPDF({
          printBackground: true, pageSize: paper, landscape: isLandscape,
          margins: { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
        });
      } catch {
        throw exportFailed('导出 PDF');
      }
      if (!buf || !buf.length) throw exportFailed('导出 PDF');
      await writeOutFile(out, buf, '导出失败：无法写入 PDF 文件，请检查磁盘空间或写入权限');
      return { path: out, outDir: path.dirname(out), name: path.basename(out), size: buf.length, pageSize: paper, landscape: isLandscape };
    });
  } catch (err) {
    if (err instanceof UserError && (err.code !== 'EXPORT_FAILED' || /^导出失败：/.test(err.message))) throw err;
    throw exportFailed('导出 PDF');
  }
}

// ───────────────────────────── 网址新建模板 ─────────────────────────────

/** 内置模板（blank/onepage/event/resume/portfolio）：纯 HTML + 内嵌样式，不含任何脚本。 */
export function createHtmlTemplate(template) {
  const key = typeof template === 'string' && TEMPLATE_NAMES.includes(template) ? template : '';
  if (!key) throw new UserError('BAD_TEMPLATE', '没有这个新建模板');
  const t = HTML_TEMPLATES[key];
  return { html: t.html, name: t.name };
}

// ───────────────────────────── zip / 目录加载（html-load 扩展） ─────────────────────────────

async function readDirSafe(dir) {
  try { return await fsp.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

/** 找一个目录里的入口 HTML：根目录 index.html（忽略大小写）优先；其次唯一的 index.html；再次唯一的 html；否则报错。 */
export async function findHtmlEntry(dir) {
  const root = await readDirSafe(dir);
  const rootFiles = root.filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name);
  for (const exact of ['index.html', 'index.htm']) {
    const hit = rootFiles.find((n) => n === exact);
    if (hit) return path.join(dir, hit);
  }
  const looseRoot = rootFiles.find((n) => /^index\.html?$/i.test(n));
  if (looseRoot) return path.join(dir, looseRoot);
  const all = [];
  async function walk(d, depth) {
    if (depth > 10) return;
    const list = await readDirSafe(d);
    for (const e of list) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__MACOSX') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if ((e.isFile() || e.isSymbolicLink()) && /\.html?$/i.test(e.name)) all.push(p);
    }
  }
  await walk(dir, 0);
  all.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b));
  const indexes = all.filter((p) => /^index\.html?$/i.test(path.basename(p)));
  if (indexes.length === 1) return indexes[0];
  if (all.length === 1) return all[0];
  if (!all.length) throw new UserError('BAD_HTML', '没有找到可以编辑的网页（.html / .htm）');
  throw new UserError('BAD_HTML', '里面有多个 HTML 文件，请直接选择要编辑的那一个');
}

async function extractZipHtml(zipPath, st, tempRoot) {
  const root = path.join(tempRoot || os.tmpdir(), 'zhijian-html-open');
  const hash = crypto.createHash('sha1')
    .update(`${path.resolve(zipPath)}|${st.size}|${st.mtimeMs}`)
    .digest('hex').slice(0, 16);
  const dir = path.join(root, hash);
  try { await fsp.rm(dir, { recursive: true, force: true }); } catch {}
  try { await fsp.mkdir(dir, { recursive: true }); } catch {
    throw new UserError('OPEN_FAILED', '临时目录创建失败，无法打开压缩包');
  }
  try {
    const JSZip = await loadJSZip();
    const buf = await fsp.readFile(zipPath);
    const zip = await new JSZip().loadAsync(buf);
    let total = 0;
    let count = 0;
    const dirReal = await fsp.realpath(dir);
    for (const [rawName, entry] of Object.entries(zip.files)) {
      if (!entry || entry.dir) continue;
      const name = String(rawName).replace(/\\/g, '/');
      if (name.startsWith('__MACOSX/') || /(^|\/)\.DS_Store$/.test(name)) continue;
      count += 1;
      if (count > MAX_UNZIP_ENTRIES) throw new UserError('TOO_LARGE', '这个网页压缩包里的文件太多，暂时无法打开');
      if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.split('/').includes('..')) {
        throw new UserError('BAD_HTML', '这个网页压缩包无法打开（包含不安全的路径）');
      }
      const dest = path.resolve(dirReal, name);
      if (!dest.startsWith(dirReal + path.sep)) {
        throw new UserError('BAD_HTML', '这个网页压缩包无法打开（包含不安全的路径）');
      }
      const declared = entry && entry._data ? Number(entry._data.uncompressedSize) : NaN;
      if (Number.isFinite(declared) && total + declared > MAX_UNZIP_BYTES) {
        throw new UserError('TOO_LARGE', '这个网页压缩包解压后太大了，暂时无法打开');
      }
      const data = await entry.async('nodebuffer');
      total += data.length;
      if (total > MAX_UNZIP_BYTES) throw new UserError('TOO_LARGE', '这个网页压缩包解压后太大了，暂时无法打开');
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, data);
    }
    return await findHtmlEntry(dirReal);
  } catch (err) {
    try { await fsp.rm(dir, { recursive: true, force: true }); } catch {}
    if (err instanceof UserError) throw err;
    throw new UserError('BAD_HTML', '这个网页压缩包打不开，请确认文件没有损坏');
  }
}

/**
 * html-load 的完整实现：支持 .html/.htm 文件、包含网页的目录、含网页的 .zip 包（解压到系统临时目录）。
 * 返回 { path, dir, name, html, size, scriptHeavy }（与原 html-load 一致）。
 */
export async function loadHtmlEntry(target, options = {}) {
  const p = typeof target === 'string' ? target.trim() : '';
  if (!p) throw new UserError('BAD_HTML', '请选择 .html 或 .htm 文件');
  if (extOf(p) === '.rp') {
    throw new UserError('BAD_HTML', '这是 Axure 工程文件（.rp），不能当作网页直接编辑。请先在 Axure 里「发布到本地」导出网页（.html 或文件夹），再用「编辑网页」打开。');
  }
  let st;
  try { st = await fsp.stat(p); } catch { throw new UserError('OPEN_FAILED', '文件不存在或已被移动'); }
  let entryPath = '';
  if (st.isDirectory()) {
    entryPath = await findHtmlEntry(p);
  } else if (st.isFile() && extOf(p) === '.zip') {
    entryPath = await extractZipHtml(p, st, options.tempRoot);
  } else if (st.isFile() && isHtmlFile(p)) {
    entryPath = p;
  } else {
    throw new UserError('BAD_HTML', '请选择 .html、.htm 或 .zip 网页文件，或包含网页的文件夹');
  }
  let est;
  try { est = await fsp.stat(entryPath); } catch { throw new UserError('OPEN_FAILED', '文件不存在或已被移动'); }
  if (!est.isFile()) throw new UserError('OPEN_FAILED', '文件不存在或已被移动');
  if (est.size > MAX_HTML_BYTES) throw new UserError('TOO_LARGE', 'HTML 文件超过 8 MB，暂时无法编辑');
  let buf;
  try { buf = await fsp.readFile(entryPath); } catch { throw new UserError('OPEN_FAILED', '文件读不出来，请确认文件没有损坏'); }
  const html = decodeHtmlBuffer(buf);
  return {
    path: entryPath, dir: path.dirname(entryPath), name: path.basename(entryPath),
    html, size: est.size, scriptHeavy: detectScriptHeavy(html),
    /** 用户最初选择的目标（网页文件 / 文件夹 / zip），用于默认导出位置和草稿标识；path 指向解压后的入口文件。 */
    sourcePath: p,
  };
}

// ───────────────────────────── 模板正文（无脚本） ─────────────────────────────

const BASE_STYLE = `
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Noto Sans SC", "Segoe UI", sans-serif; color: #1f2a2e; background: #f4f7f6; line-height: 1.7; -webkit-font-smoothing: antialiased; }
    .page { max-width: 880px; margin: 0 auto; padding: 48px 28px; }
    h1, h2, h3 { line-height: 1.3; margin: 0 0 12px; }
    p { margin: 0 0 12px; }
    a { color: #0f766e; }
    .muted { color: #5b6b70; }
    .card { background: #ffffff; border: 1px solid #e2eae8; border-radius: 14px; padding: 24px; margin-bottom: 20px; box-shadow: 0 6px 24px rgba(15, 60, 55, 0.05); }
    .btn { display: inline-block; padding: 10px 22px; border-radius: 999px; background: #0f766e; color: #ffffff; text-decoration: none; font-weight: 600; }
    .btn.ghost { background: transparent; color: #0f766e; border: 1px solid #0f766e; }
    .tag { display: inline-block; padding: 2px 10px; border-radius: 999px; background: #e6f4f1; color: #0f766e; font-size: 13px; margin: 0 6px 6px 0; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 16px; }
    footer { margin-top: 36px; padding-top: 16px; border-top: 1px solid #dde8e5; font-size: 13px; color: #7a8a8f; }
    @media print { body { background: #ffffff; } .card { box-shadow: none; } }
`;

const HTML_TEMPLATES = {
  blank: {
    name: '空白网页',
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>新网页</title>
  <style>${BASE_STYLE}
    .page { max-width: 760px; padding-top: 72px; }
    .placeholder { background: #ffffff; border: 1px dashed #b9d4ce; border-radius: 16px; padding: 56px 32px; text-align: center; }
    .placeholder h1 { font-size: 30px; }
  </style>
</head>
<body>
  <div class="page">
    <div class="placeholder">
      <h1>在这里开始编辑</h1>
      <p class="muted">选中文字直接修改，点击图片可以替换；右侧按钮可保存为 HTML、PDF、图片或压缩包。</p>
    </div>
  </div>
</body>
</html>
`,
  },
  onepage: {
    name: '单页官网',
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>青禾工作室 · 让好想法被看见</title>
  <style>${BASE_STYLE}
    .hero { background: linear-gradient(135deg, #0f766e 0%, #115e59 55%, #134e4a 100%); color: #ffffff; border-radius: 20px; padding: 56px 40px; margin-bottom: 28px; }
    .hero h1 { font-size: 40px; margin-bottom: 16px; }
    .hero p { color: #d6f0eb; font-size: 17px; max-width: 540px; }
    .hero .btn { background: #ffffff; color: #0f766e; margin-top: 12px; }
    .feature h3 { font-size: 18px; }
    .stats { display: flex; flex-wrap: wrap; gap: 32px; margin: 26px 0 6px; }
    .stats strong { display: block; font-size: 28px; color: #0f766e; }
  </style>
</head>
<body>
  <div class="page">
    <section class="hero">
      <div class="tag">青禾工作室</div>
      <h1>让好想法，被更多人看见</h1>
      <p>我们帮助小团队与独立创作者，把产品、服务与故事整理成清晰、可信、愿意被分享的页面。</p>
      <a class="btn" href="#contact">聊聊你的想法</a>
    </section>

    <section class="grid">
      <div class="card feature">
        <h3>品牌与定位</h3>
        <p class="muted">梳理你的优势与受众，用一句话讲清楚“为什么选择你”。</p>
      </div>
      <div class="card feature">
        <h3>页面与内容</h3>
        <p class="muted">从结构到文案，做出打开就明白、看完就能行动的介绍页。</p>
      </div>
      <div class="card feature">
        <h3>长期陪伴</h3>
        <p class="muted">按需迭代，不堆功能；每一次修改都围绕真实业务目标。</p>
      </div>
    </section>

    <div class="card">
      <h2>一些数字</h2>
      <div class="stats">
        <div><strong>3 年</strong><span class="muted">持续服务小团队</span></div>
        <div><strong>60+</strong><span class="muted">完成的页面与作品集</span></div>
        <div><strong>7 天</strong><span class="muted">从沟通到上线</span></div>
      </div>
    </div>

    <div class="card" id="contact">
      <h2>联系我们</h2>
      <p class="muted">邮箱：hello@example.com</p>
      <p class="muted">微信：qinghe-studio（示例信息，请替换为你的联系方式）</p>
      <a class="btn ghost" href="#">预约沟通</a>
    </div>

    <footer>© 2026 青禾工作室 · 本页为示例模板，可直接编辑替换文字与联系方式。</footer>
  </div>
</body>
</html>
`,
  },
  event: {
    name: '活动页面',
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>秋日分享会 · 活动邀请</title>
  <style>${BASE_STYLE}
    .cover { background: #1c3d3a; color: #ffffff; border-radius: 20px; padding: 52px 40px; margin-bottom: 24px; }
    .cover .tag { background: rgba(255, 255, 255, 0.16); color: #d9f2ec; }
    .cover h1 { font-size: 38px; margin: 10px 0 14px; }
    .cover p { color: #cfe6e1; }
    .meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 16px; margin-top: 26px; }
    .meta div { background: rgba(255, 255, 255, 0.08); border-radius: 12px; padding: 14px 16px; }
    .meta strong { display: block; font-size: 15px; letter-spacing: 0.04em; color: #a7dcd2; margin-bottom: 4px; }
    .agenda li { margin-bottom: 8px; }
  </style>
</head>
<body>
  <div class="page">
    <section class="cover">
      <div class="tag">活动邀请</div>
      <h1>秋日分享会：把想法变成作品</h1>
      <p>一个下午，三位分享者，聊聊独立创作、个人品牌与长期主义。欢迎带上你的问题来。</p>
      <div class="meta">
        <div><strong>时间</strong>2026 年 10 月 18 日 14:00–17:00</div>
        <div><strong>地点</strong>青禾共享空间 · 三楼</div>
        <div><strong>名额</strong>限 60 人，报满即止</div>
      </div>
    </section>

    <div class="card">
      <h2>活动流程</h2>
      <ul class="agenda">
        <li>14:00–14:30　签到与自由交流</li>
        <li>14:30–15:15　分享一：从兴趣到可持续的作品</li>
        <li>15:15–16:00　分享二：一个人的品牌表达</li>
        <li>16:00–16:20　茶歇</li>
        <li>16:20–17:00　圆桌对谈与现场提问</li>
      </ul>
    </div>

    <div class="card">
      <h2>报名方式</h2>
      <p class="muted">发送“姓名 + 人数”到邮箱 signup@example.com，或联系你的邀请人登记。（示例信息，请替换为真实方式）</p>
      <a class="btn" href="#">立即报名</a>
    </div>

    <footer>主办：青禾社区 · 本页为示例模板，可直接编辑替换时间、地点与报名方式。</footer>
  </div>
</body>
</html>
`,
  },
  resume: {
    name: '个人简历',
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>林知夏 · 个人简历</title>
  <style>${BASE_STYLE}
    .page { max-width: 820px; padding-top: 40px; }
    .head { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 12px; padding-bottom: 18px; border-bottom: 3px solid #0f766e; margin-bottom: 24px; }
    .head h1 { font-size: 34px; margin: 0; }
    .head .title { color: #0f766e; font-weight: 600; }
    .contact { font-size: 13px; color: #5b6b70; text-align: right; }
    .card h2 { font-size: 17px; color: #0f766e; border-left: 4px solid #0f766e; padding-left: 10px; margin-bottom: 14px; }
    .item { margin-bottom: 16px; }
    .item:last-child { margin-bottom: 0; }
    .item .row { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
    .item .row strong { font-size: 15px; }
    .item .row span { font-size: 13px; color: #7a8a8f; }
    .item ul { margin: 4px 0 0; padding-left: 20px; }
    .skill { display: flex; flex-wrap: wrap; gap: 6px; }
  </style>
</head>
<body>
  <div class="page">
    <div class="head">
      <div>
        <h1>林知夏</h1>
        <div class="title">产品设计师 / 用户研究</div>
      </div>
      <div class="contact">
        <div>邮箱：lin.zhixia@example.com</div>
        <div>电话：138-0000-0000 · 上海</div>
      </div>
    </div>

    <div class="card">
      <h2>个人简介</h2>
      <p class="muted">5 年产品与体验设计经验，擅长把模糊的需求梳理成清晰的流程与界面。习惯从用户真实场景出发，用可验证的小步迭代推进项目。</p>
    </div>

    <div class="card">
      <h2>工作经历</h2>
      <div class="item">
        <div class="row"><strong>青禾科技 · 高级产品设计师</strong><span>2023.06 – 至今</span></div>
        <ul>
          <li>负责协作工具的核心体验改版，主导工作流梳理与界面规范建设。</li>
          <li>与研发、运营共创，将新用户首次完成任务的步骤缩短约三分之一。</li>
        </ul>
      </div>
      <div class="item">
        <div class="row"><strong>知远设计工作室 · 产品设计师</strong><span>2020.07 – 2023.05</span></div>
        <ul>
          <li>为中小团队提供官网、后台与小程序设计，独立完成从调研到交付的全流程。</li>
          <li>建立组件库与交付规范，减少重复设计沟通。</li>
        </ul>
      </div>
    </div>

    <div class="card">
      <h2>教育背景</h2>
      <div class="item">
        <div class="row"><strong>华东理工大学 · 工业设计</strong><span>2016.09 – 2020.06</span></div>
        <p class="muted">本科 · 校级优秀毕业设计</p>
      </div>
    </div>

    <div class="card">
      <h2>技能</h2>
      <div class="skill">
        <span class="tag">用户研究</span>
        <span class="tag">信息架构</span>
        <span class="tag">界面设计</span>
        <span class="tag">原型制作</span>
        <span class="tag">设计系统</span>
      </div>
    </div>

    <footer>本页为示例模板，请替换为你自己的真实信息后再导出。</footer>
  </div>
</body>
</html>
`,
  },
  portfolio: {
    name: '作品集',
    html: `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>周予安 · 作品集</title>
  <style>${BASE_STYLE}
    .intro { padding: 18px 0 26px; margin-bottom: 26px; border-bottom: 1px solid #dde8e5; }
    .intro h1 { font-size: 36px; margin-bottom: 8px; }
    .intro p { max-width: 560px; color: #5b6b70; font-size: 17px; }
    .work .cover { height: 150px; border-radius: 10px; margin-bottom: 16px; display: flex; align-items: center; justify-content: center; color: rgba(255,255,255,0.85); font-size: 13px; letter-spacing: 0.12em; }
    .work:nth-child(1) .cover { background: linear-gradient(135deg, #0f766e, #5eead4); }
    .work:nth-child(2) .cover { background: linear-gradient(135deg, #1d4ed8, #93c5fd); }
    .work:nth-child(3) .cover { background: linear-gradient(135deg, #b45309, #fcd34d); }
    .work h3 { font-size: 18px; margin-bottom: 6px; }
    .work p { font-size: 14px; }
    .contact { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; }
  </style>
</head>
<body>
  <div class="page">
    <header class="intro">
      <div class="tag">作品集 · 2026</div>
      <h1>周予安 · 视觉与品牌设计</h1>
      <p>用简洁的图形、克制的色彩和耐看的排版，帮助品牌说清楚自己是谁。</p>
    </header>

    <div class="grid">
      <article class="card work">
        <div class="cover">PROJECT 01</div>
        <h3>青禾茶事 · 品牌视觉</h3>
        <p class="muted">为新式茶饮品牌搭建标志、色彩与包装系统，让产品在货架上更好辨认。</p>
        <div><span class="tag">品牌识别</span><span class="tag">包装</span></div>
      </article>
      <article class="card work">
        <div class="cover">PROJECT 02</div>
        <h3>山行民宿 · 官网与预订体验</h3>
        <p class="muted">把房源故事、周边路线与预订入口整合到一页里，减少用户的来回查找。</p>
        <div><span class="tag">网页设计</span><span class="tag">体验</span></div>
      </article>
      <article class="card work">
        <div class="cover">PROJECT 03</div>
        <h3>慢读 · 阅读活动视觉</h3>
        <p class="muted">以季节为主题的活动主视觉与系列物料，延展到海报、书签与社交媒体。</p>
        <div><span class="tag">活动视觉</span><span class="tag">插画</span></div>
      </article>
    </div>

    <div class="card contact">
      <div>
        <h2>一起做点有趣的事</h2>
        <p class="muted">合作邮箱：hello@example.com</p>
      </div>
      <a class="btn" href="mailto:hello@example.com">发邮件联系</a>
    </div>

    <footer>本页为示例模板，请替换为你的真实项目、图片与联系方式。</footer>
  </div>
</body>
</html>
`,
  },
};
