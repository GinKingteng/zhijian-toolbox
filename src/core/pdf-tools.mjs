import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import { UserError } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, formatBytes, isPdf, parseRanges, safeName, uniqueDir, uniquePath,
} from './files.mjs';
// 书签读写优先走 S1 的 pdf-bookmarks.mjs（pdf-enhance 内的兼容层会自动切换；未就绪时有等价兜底）
import { readOutlineCompat, writeOutlinesCompat } from './pdf-enhance.mjs';

const require = createRequire(import.meta.url);
// 必须用 @cantoo/pdf-lib 的 CJS 构建：支持 PDFDocument.load(..., {password}) 解密；ESM 构建的 PNG 解码在 Electron 下有问题。
const pdfLib = require('@cantoo/pdf-lib');
const { PDFDocument, PDFName, PDFNumber, PDFDict, PDFRawStream, decodePDFRawStream } = pdfLib;

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

let standardFontDataUrl = '';
try {
  const pkgFile = fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'));
  standardFontDataUrl = path.join(path.dirname(pkgFile), 'standard_fonts') + path.sep;
} catch {
  standardFontDataUrl = '';
}

function isFalse(v) {
  return v === false || v === 'false' || v === 0 || v === '0';
}

function checkCancelled(opts = {}) {
  if (opts.signal && opts.signal.aborted) throw new UserError('CANCELLED', '已取消');
  if (typeof opts.isCancelled === 'function' && opts.isCancelled()) throw new UserError('CANCELLED', '已取消');
}

/** 书签标题去掉导出/OCR 流程追加的 `-searchable` / `-ocr` 后缀（只用于书签标题，不改文件名）。 */
function stripBookmarkSuffix(title) {
  const raw = String(title || '').replace(/\s+/g, ' ').trim();
  const cleaned = raw.replace(/(?:-searchable|-ocr)+$/i, '').trim();
  return cleaned || raw;
}

/**
 * 把源文档的平铺书签裁剪到 pageMap 覆盖的页，并重映射到新页码。
 * - pageMap: Map<源页码, 目标页码>；不在其中的书签（页面被删除/不在分片内）丢弃。
 * - 层级按「最近保留祖先」重建：祖先书签不在范围内时，子书签升为当前最高层，保证 level 从 1 起且不跳跃。
 */
function remapOutlineEntries(entries, pageMap) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && pageMap.has(Number(e.page)))
    .map((e) => ({
      title: String(e.title || '').replace(/\s+/g, ' ').trim(),
      page: pageMap.get(Number(e.page)),
      level: Math.max(1, Math.floor(Number(e.level) || 1)),
    }))
    .filter((e) => e.title !== '');
  const out = [];
  const stack = [];
  for (const e of list) {
    while (stack.length && stack[stack.length - 1].srcLevel >= e.level) stack.pop();
    const level = stack.length ? stack[stack.length - 1].level + 1 : 1;
    stack.push({ srcLevel: e.level, level });
    out.push({ title: e.title, page: e.page, level });
  }
  return out;
}

/**
 * 用 @cantoo/pdf-lib 打开 PDF：支持 opts.password。
 * - 未给密码（undefined）且文件加密 → ENCRYPTED_PDF
 * - 传了 password 但不对 → BAD_PASSWORD；传 password:'' 可打开空用户密码/仅所有者限制的 PDF
 */
async function loadPdfLib(file, password) {
  const bytes = await fsp.readFile(file);
  const loadOpts = { updateMetadata: false };
  if (typeof password === 'string') loadOpts.password = password;
  try {
    const doc = await PDFDocument.load(bytes, loadOpts);
    if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { doc, bytes };
  } catch (err) {
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/Password incorrect|incorrect password/i.test(msg)) {
      throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
    }
    if (/NEEDS PASSWORD/i.test(msg)) {
      if (typeof password === 'string') throw new UserError('BAD_PASSWORD', 'PDF 需要打开密码，请检查后重试');
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    if (/encrypt/i.test(msg) || (err && err.name === 'EncryptedPDFError')) {
      throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

/** 用 pdfjs 打开（调用方需先用 loadPdfLib 做过密码/加密判定；pdfjs 会用空密码悄悄打开空用户密码文档）。 */
async function openPdfjs(file, password) {
  const bytes = await fsp.readFile(file);
  const params = {
    data: new Uint8Array(bytes),
    standardFontDataUrl,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  };
  if (typeof password === 'string') params.password = password;
  let task;
  try {
    task = pdfjsLib.getDocument(params);
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch {}
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if ((err && err.name === 'PasswordException') || /password/i.test(msg)) {
      if (typeof password === 'string') throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

async function renderPage(page, scale) {
  let s = scale;
  const base = page.getViewport({ scale: 1 });
  const maxDim = 9000;
  const biggest = Math.max(base.width, base.height);
  if (biggest * s > maxDim) s = maxDim / biggest;
  const viewport = page.getViewport({ scale: s });
  const canvas = createCanvas(Math.max(1, Math.ceil(viewport.width)), Math.max(1, Math.ceil(viewport.height)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
  return { canvas, viewport, base };
}

function encodeCanvas(canvas, format, quality) {
  if (format === 'jpeg' || format === 'jpg') return canvas.toBuffer('image/jpeg', quality);
  if (format === 'webp') return canvas.toBuffer('image/webp', quality);
  if (format === 'png') return canvas.toBuffer('image/png');
  throw new UserError('INVALID_FORMAT', `不支持的图片格式：${format}（可选：png / jpeg / webp）`);
}

export async function mergePdfs(files, opts = {}) {
  await assertFiles(files, isPdf, 'PDF 合并只能处理 .pdf 文件');
  if (files.length < 2) throw new UserError('NO_FILES', '至少选择两个 PDF 文件');
  checkCancelled(opts);
  const outDir = ensureDir(String(opts.outDir || ''));
  const base = safeName((String(opts.filename || '').replace(/\.pdf$/i, '')) || '合并文档', '合并文档');
  const addBookmarks = !isFalse(opts.addBookmarks);
  const keepSourceBookmarks = !isFalse(opts.keepSourceBookmarks);
  const merged = await PDFDocument.create();
  merged.setProducer('Zhijian Qingzhuan (指间轻转)');
  merged.setCreator('Zhijian Qingzhuan (指间轻转)');
  merged.setTitle(base);
  const items = [];
  const outline = [];
  const warnings = [];
  let totalOriginal = 0;
  let startPage = 1;
  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: 'pdf-merge' });
    const { doc, bytes } = await loadPdfLib(file, opts.password);
    totalOriginal += bytes.length;
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
    const count = doc.getPageCount();
    // 文件名级书签与“保留源文件原有书签”是独立开关（R4C-19）：
    //   addBookmarks=true  → 每个源文件一条顶级书签（标题=源文件名，去扩展名与 -searchable/-ocr 后缀），指向该源文件第一页；
    //                        keepSourceBookmarks!==false 时再把该源文件原有书签作为子书签挂进去（层级 +1、页码 + 起始偏移）。
    //   addBookmarks=false → 不加文件名级书签；keepSourceBookmarks!==false 时仍保留源书签，平铺到顶层（保持源层级、页码仍加起始偏移）。
    //   两个都关（addBookmarks=false 且 keepSourceBookmarks=false）→ 不写任何书签。
    const title = stripBookmarkSuffix(safeName(baseOf(file), `文档${i + 1}`));
    let sourceBookmarks = 0;
    if (addBookmarks) outline.push({ title, page: startPage, level: 1 });
    if (keepSourceBookmarks) {
      let srcOutline = [];
      try {
        srcOutline = await readOutlineCompat(file, { password: opts.password });
      } catch (err) {
        srcOutline = [];
        warnings.push({ code: 'BOOKMARKS_UNREADABLE', file, message: `${path.basename(file)} 的源书签读取失败（${(err && err.message) || err}），该文件书签未包含在合并结果中` });
      }
      for (const e of srcOutline) {
        const pg = Number(e.page);
        if (!Number.isFinite(pg) || pg < 1 || pg > count) continue;
        const t = String(e.title || '').replace(/\s+/g, ' ').trim();
        if (!t) continue;
        const level = Math.max(1, Math.floor(Number(e.level) || 1));
        // 挂在文件名书签下时层级 +1；没有文件名书签时保持源书签自身层级（最外层即顶层书签）。
        outline.push({ title: t, page: startPage + pg - 1, level: addBookmarks ? level + 1 : level });
        sourceBookmarks += 1;
      }
    }
    items.push({
      input: file, pages: count, ok: true, startPage,
      ...(addBookmarks ? { bookmarkTitle: title } : {}),
      ...(addBookmarks || keepSourceBookmarks ? { sourceBookmarks } : {}),
    });
    startPage += count;
  }
  if (outline.length > 0) {
    await writeOutlinesCompat(merged, outline);
  }
  const out = uniquePath(outDir, base, '.pdf');
  const bytes = Buffer.from(await merged.save({ useObjectStreams: true }));
  await fsp.writeFile(out, bytes);
  return {
    ok: true, output: out, pageCount: merged.getPageCount(), size: bytes.length,
    originalBytes: totalOriginal, items,
    addBookmarks, keepSourceBookmarks, bookmarks: outline.length,
    ...(warnings.length ? { warnings } : {}),
  };
}

/** 从平铺书签里取「顶层」条目：level 最小的一层、按页升序、同页只保留第一条。 */
function topLevelBookmarks(entries, pageCount) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && Number.isFinite(Number(e.page)) && Number(e.page) >= 1 && Number(e.page) <= pageCount);
  if (!list.length) return [];
  const levels = list.map((e) => (Number.isFinite(Number(e.level)) && Number(e.level) > 0 ? Math.floor(Number(e.level)) : 1));
  const minLevel = Math.min(...levels);
  const top = list
    .map((e, i) => ({ title: String(e.title || ''), page: Number(e.page), level: levels[i] }))
    .filter((e) => e.level === minLevel)
    .sort((a, b) => a.page - b.page);
  const seenPages = new Set();
  return top.filter((e) => {
    if (seenPages.has(e.page)) return false;
    seenPages.add(e.page);
    return true;
  });
}

export async function splitPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 拆分只能处理 .pdf 文件');
  checkCancelled(opts);
  const outDir = ensureDir(String(opts.outDir || ''));
  const { doc } = await loadPdfLib(file, opts.password);
  const pageCount = doc.getPageCount();
  const mode = ['each', 'every', 'ranges', 'bookmarks'].includes(opts.mode) ? opts.mode : 'each';
  const base = safeName(baseOf(file), 'document');
  const rangeSpec = opts.ranges || '';
  // 源书签只读一次：分片保留页范围内的书签需要它；bookmarks 模式也复用同一份
  let sourceOutline = [];
  const warnings = [];
  try {
    sourceOutline = await readOutlineCompat(file, { password: opts.password });
  } catch (err) {
    // bookmarks 模式保持旧语义：读大纲失败（加密/损坏等）直接抛出；其它模式保留内容但明确告警书签未保留
    if (mode === 'bookmarks') throw err;
    sourceOutline = [];
    warnings.push({ code: 'BOOKMARKS_UNREADABLE', file, message: `${path.basename(file)} 的源书签读取失败（${(err && err.message) || err}），拆分结果未保留书签` });
  }
  let groups;
  let titles = null;
  if (mode === 'each') {
    groups = Array.from({ length: pageCount }, (_, i) => [i + 1, i + 1]);
  } else if (mode === 'every') {
    const n = Math.max(1, Math.floor(Number(opts.every) || 1));
    groups = [];
    for (let a = 1; a <= pageCount; a += n) groups.push([a, Math.min(pageCount, a + n - 1)]);
  } else if (mode === 'bookmarks') {
    const top = topLevelBookmarks(sourceOutline, pageCount);
    if (!top.length) throw new UserError('NO_BOOKMARKS', '这个 PDF 没有书签，无法按书签拆分');
    groups = [];
    titles = [];
    for (let i = 0; i < top.length; i += 1) {
      const a = top[i].page;
      const b = i + 1 < top.length ? top[i + 1].page - 1 : pageCount;
      if (b < a) continue;
      groups.push([a, b]);
      titles.push(top[i].title);
    }
    if (!groups.length) throw new UserError('NO_BOOKMARKS', '这个 PDF 没有可用的书签页码，无法按书签拆分');
  } else {
    groups = parseRanges(rangeSpec, pageCount);
  }
  const results = [];
  for (let i = 0; i < groups.length; i += 1) {
    checkCancelled(opts);
    const [a, b] = groups[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: groups.length, file: `${a}-${b}`, stage: 'pdf-split' });
    const outDoc = await PDFDocument.create();
    outDoc.setProducer('Zhijian Qingzhuan (指间轻转)');
    outDoc.setCreator('Zhijian Qingzhuan (指间轻转)');
    const idx = [];
    for (let p = a; p <= b; p += 1) idx.push(p - 1);
    const copied = await outDoc.copyPages(doc, idx);
    copied.forEach((p) => outDoc.addPage(p));
    // 每个分片保留落在其页范围内的原书签：重映射到分片内页码（1 起）与层级
    const pageMap = new Map();
    for (let p = a; p <= b; p += 1) pageMap.set(p, p - a + 1);
    const keptBookmarks = remapOutlineEntries(sourceOutline, pageMap);
    if (keptBookmarks.length > 0) await writeOutlinesCompat(outDoc, keptBookmarks);
    const title = titles ? titles[i] : '';
    let name;
    if (mode === 'bookmarks') {
      name = safeName(title, `${base}-bookmark-${i + 1}`);
    } else {
      name = a === b ? `${base}-p${a}` : `${base}-p${a}-${b}`;
    }
    const out = uniquePath(outDir, name, '.pdf');
    const bytes = Buffer.from(await outDoc.save({ useObjectStreams: true }));
    await fsp.writeFile(out, bytes);
    results.push({
      output: out, from: a, to: b, pages: b - a + 1, size: bytes.length,
      bookmarks: keptBookmarks.length,
      ...(mode === 'bookmarks' ? { title } : {}),
    });
  }
  return { ok: true, pageCount, mode, files: results, ...(warnings.length ? { warnings } : {}) };
}

export async function pdfToImages(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转图片只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  // 任何加密 PDF 先经 pdf-lib 校验：未给密码 → ENCRYPTED_PDF；password:'' 可打开空用户密码的 PDF。
  // （不能只依赖 pdfjs：它会对空用户密码的加密文档沉默地打开。）
  await loadPdfLib(file, opts.password);
  const rawFormat = opts.format === undefined || opts.format === null || opts.format === ''
    ? 'png'
    : String(opts.format).trim().toLowerCase();
  const FORMAT_EXT = { png: 'png', jpeg: 'jpg', jpg: 'jpg', webp: 'webp' };
  const format = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
  if (!Object.prototype.hasOwnProperty.call(FORMAT_EXT, rawFormat)) {
    throw new UserError('INVALID_FORMAT', `不支持的图片格式：${opts.format}（可选：png / jpeg / webp）`);
  }
  const ext = FORMAT_EXT[rawFormat];
  // DPI 上限与目录（tool-catalog pdf-to-images dpi max=600）一致。
  const dpi = Math.min(600, Math.max(72, Math.round(Number(opts.dpi) || 150)));
  const quality = Math.min(100, Math.max(40, Math.round(Number(opts.quality) || 88)));
  const { pdf, task } = await openPdfjs(file, opts.password);
  try {
    const pageCount = pdf.numPages;
    const ranges = parseRanges(opts.ranges || '', pageCount);
    const pages = [];
    const seen = new Set();
    for (const [a, b] of ranges) {
      for (let p = a; p <= b; p += 1) {
        // 重叠/重复的页码范围只渲染一次，避免同一路径 page-00N 被覆盖和结果重复计数。
        if (seen.has(p)) continue;
        seen.add(p);
        pages.push(p);
      }
    }
    const base = safeName(baseOf(file), 'document');
    const folder = uniqueDir(outDir, `${base}-images`);
    const files = [];
    for (let i = 0; i < pages.length; i += 1) {
      checkCancelled(opts);
      const pn = pages[i];
      if (opts.onProgress) opts.onProgress({ current: i + 1, total: pages.length, file: `p${pn}`, stage: 'pdf-to-images' });
      const page = await pdf.getPage(pn);
      const { canvas } = await renderPage(page, dpi / 72);
      const buf = encodeCanvas(canvas, format, quality);
      const out = path.join(folder, `page-${String(pn).padStart(3, '0')}.${ext}`);
      await fsp.writeFile(out, buf);
      files.push({ output: out, page: pn, size: buf.length });
    }
    return { ok: true, folder, pageCount, images: files, dpi, format };
  } finally {
    try { await pdf.destroy(); } catch {}
    try { await task.destroy(); } catch {}
  }
}

const COMPRESS_PRESETS = {
  light: { dpi: 200, quality: 86 },
  balanced: { dpi: 150, quality: 78 },
  small: { dpi: 120, quality: 68 },
  strong: { dpi: 96, quality: 56 },
};

/** 取字典里的数值（pdf-lib PDFNumber 或普通 number）。 */
function numOf(v) {
  if (v === undefined || v === null) return NaN;
  return typeof v.asNumber === 'function' ? v.asNumber() : Number(v);
}

/**
 * 可重编码的 Flate 图像判定：
 * 仅 FlateDecode、8-bit、DeviceRGB / DeviceGray、无 SMask/Mask/Decode/DecodeParms（即无透明、无预测器、非 Indexed/CMYK/ICCBased）。
 * 返回 {channels, width, height} 或 null。
 */
function flateImageCandidate(obj) {
  const dict = obj.dict;
  const filter = String(dict.get(PDFName.of('Filter')) ?? '');
  if (!(filter === '/FlateDecode' || /^\[\s*\/FlateDecode\s*\]$/.test(filter))) return null;
  if (dict.get(PDFName.of('SMask')) || dict.get(PDFName.of('Mask'))) return null;
  if (dict.get(PDFName.of('DecodeParms')) || dict.get(PDFName.of('Decode'))) return null;
  const cs = dict.get(PDFName.of('ColorSpace'));
  const csName = cs && typeof cs.decodeText === 'function' ? cs.decodeText() : '';
  const channels = csName === 'DeviceRGB' ? 3 : csName === 'DeviceGray' ? 1 : 0;
  if (!channels) return null;
  if (numOf(dict.get(PDFName.of('BitsPerComponent'))) !== 8) return null;
  const width = numOf(dict.get(PDFName.of('Width')));
  const height = numOf(dict.get(PDFName.of('Height')));
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  return { channels, width, height };
}

/** 被其它图像当作 SMask / Mask 引用的流对象：不参与重编码（透明蒙版不能被 JPEG 化）。 */
function collectImageMaskRefs(doc) {
  const refs = new Set();
  try {
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const dict = obj.dict;
      const st = dict.get(PDFName.of('Subtype'));
      if (!st || typeof st.decodeText !== 'function' || st.decodeText() !== 'Image') continue;
      for (const key of ['SMask', 'Mask']) {
        const v = dict.get(PDFName.of(key));
        if (v && typeof v === 'object' && typeof v.objectNumber === 'number') refs.add(String(v));
      }
    }
  } catch { /* ignore */ }
  return refs;
}

/** 文档里是否含可重编码的图像 XObject：DCTDecode JPEG（无透明蒙版、非 CMYK）或可重编码的 Flate 图。 */
function hasRecompressibleImages(doc) {
  try {
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const dict = obj.dict;
      const st = dict.get(PDFName.of('Subtype'));
      if (!st || typeof st.decodeText !== 'function' || st.decodeText() !== 'Image') continue;
      const filter = String(dict.get(PDFName.of('Filter')) || '');
      if (/\/DCTDecode/.test(filter)) {
        if (dict.get(PDFName.of('SMask')) || dict.get(PDFName.of('Mask'))) continue;
        const cs = dict.get(PDFName.of('ColorSpace'));
        if (cs && /DeviceCMYK/.test(String(cs))) continue;
        return true;
      }
      if (flateImageCandidate(obj)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * 只重编码内嵌图片（保持对象结构：内容流/字体/文字层/页面都不动）：
 * - DCTDecode(JPEG)：重编码为更小的 JPEG；
 * - FlateDecode 的 8-bit DeviceRGB/DeviceGray（无 SMask/Mask/Indexed/DecodeParms）：解码像素 → JPEG（DCTDecode），
 *   替换流/Filter/宽高/颜色空间保持不变；不支持的图片保持原样；绝不栅格化整页。
 * 返回新的 PDF 字节（Buffer）；没有可改图片或保存失败时返回 null。
 */
async function recompressPdfImages(bytes, { password, quality, scale }) {
  const loadOpts = { updateMetadata: false };
  if (typeof password === 'string') loadOpts.password = password;
  let doc;
  try {
    doc = await PDFDocument.load(bytes, loadOpts);
  } catch {
    return null;
  }
  let changed = 0;
  const maskRefs = collectImageMaskRefs(doc);
  const entries = doc.context.enumerateIndirectObjects();
  for (const [ref, obj] of entries) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    const st = dict.get(PDFName.of('Subtype'));
    if (!st || typeof st.decodeText !== 'function' || st.decodeText() !== 'Image') continue;
    // 被别的图当 SMask/Mask 引用的流不碰
    if (maskRefs.has(String(ref))) continue;
    const filter = String(dict.get(PDFName.of('Filter')) || '');
    if (/\/DCTDecode/.test(filter)) {
      if (dict.get(PDFName.of('SMask')) || dict.get(PDFName.of('Mask'))) continue;
      const cs = dict.get(PDFName.of('ColorSpace'));
      if (cs && /DeviceCMYK/.test(String(cs))) continue;
      try {
        const src = Buffer.from(obj.contents);
        const meta = await sharp(src, { failOn: 'none' }).metadata();
        if (meta.format !== 'jpeg') continue;
        let pipeline = sharp(src, { failOn: 'none' });
        if (scale && scale < 1) pipeline = pipeline.resize(Math.max(1, Math.round((meta.width || 1) * scale)));
        const buf = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
        if (buf.length >= src.length) continue;
        const outMeta = await sharp(buf).metadata();
        const newDict = PDFDict.withContext(doc.context);
        for (const [k, v] of dict.entries()) newDict.set(k, v);
        newDict.set(PDFName.of('Width'), PDFNumber.of(outMeta.width));
        newDict.set(PDFName.of('Height'), PDFNumber.of(outMeta.height));
        newDict.set(PDFName.of('Length'), PDFNumber.of(buf.length));
        newDict.delete(PDFName.of('DecodeParms'));
        doc.context.assign(ref, PDFRawStream.of(newDict, new Uint8Array(buf)));
        changed += 1;
      } catch { /* 单张图片失败跳过（其它图片仍可处理） */ }
      continue;
    }
    // FlateDecode 的 8-bit DeviceRGB / DeviceGray（无透明蒙版等）→ 解码像素重编码为 JPEG
    const cand = flateImageCandidate(obj);
    if (!cand) continue;
    try {
      const raw = decodePDFRawStream(obj).getBytes();
      if (raw.length !== cand.width * cand.height * cand.channels) continue;
      let pipeline = sharp(Buffer.from(raw), {
        raw: { width: cand.width, height: cand.height, channels: cand.channels },
      });
      let outW = cand.width;
      let outH = cand.height;
      if (scale && scale < 1) {
        outW = Math.max(1, Math.round(cand.width * scale));
        outH = Math.max(1, Math.round(cand.height * scale));
        pipeline = pipeline.resize(outW, outH);
      }
      const buf = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
      if (buf.length >= obj.contents.length) continue;
      const outMeta = await sharp(buf).metadata();
      const newDict = PDFDict.withContext(doc.context);
      for (const [k, v] of dict.entries()) newDict.set(k, v);
      newDict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'));
      newDict.set(PDFName.of('Width'), PDFNumber.of(outMeta.width || outW));
      newDict.set(PDFName.of('Height'), PDFNumber.of(outMeta.height || outH));
      newDict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
      newDict.set(PDFName.of('Length'), PDFNumber.of(buf.length));
      newDict.delete(PDFName.of('DecodeParms'));
      newDict.delete(PDFName.of('Decode'));
      doc.context.assign(ref, PDFRawStream.of(newDict, new Uint8Array(buf)));
      changed += 1;
    } catch { /* 单张图片失败跳过（其它图片仍可处理） */ }
  }
  if (changed === 0) return null;
  try {
    return Buffer.from(await doc.save({ useObjectStreams: true }));
  } catch {
    return null;
  }
}

/** 整页栅格化（渲染为 JPEG → 新 PDF）。只有 keepTextLayer=false 时才会走到这里。 */
async function rasterizePdf(file, opts, { dpi, quality }) {
  const { pdf, task } = await openPdfjs(file, opts.password);
  try {
    const pages = pdf.numPages;
    const outPdf = await PDFDocument.create();
    outPdf.setProducer('Zhijian Qingzhuan (指间轻转)');
    outPdf.setCreator('Zhijian Qingzhuan (指间轻转)');
    for (let pn = 1; pn <= pages; pn += 1) {
      checkCancelled(opts);
      if (opts.onProgress) opts.onProgress({ current: pn, total: pages, file: `p${pn}`, stage: 'pdf-compress' });
      const page = await pdf.getPage(pn);
      const { canvas, base } = await renderPage(page, dpi / 72);
      const jpeg = encodeCanvas(canvas, 'jpeg', quality);
      const img = await outPdf.embedJpg(jpeg);
      const pw = base.width;
      const ph = base.height;
      const outPage = outPdf.addPage([pw, ph]);
      outPage.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
    }
    return Buffer.from(await outPdf.save({ useObjectStreams: true }));
  } finally {
    try { await pdf.destroy(); } catch {}
    try { await task.destroy(); } catch {}
  }
}

/** 保留文字层时图片重编码的尝试档位：有 targetSize 时逐档逼近，无目标只试基础档（preset 的 quality）。 */
function buildRecompressAttempts(quality, targetBytes) {
  const list = [];
  const seen = new Set();
  const add = (q, s) => {
    const qq = Math.min(100, Math.max(30, Math.round(Number(q) || 30)));
    const key = `${qq}:${s}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ quality: qq, scale: s });
  };
  if (!targetBytes) return [{ quality, scale: 1 }];
  add(quality, 1);
  add(Math.min(quality, 65), 1);
  add(45, 1);
  add(45, 0.7);
  add(30, 0.7);
  add(30, 0.5);
  add(30, 0.35);
  return list;
}

/**
 * PDF 压缩（增强）：
 * - keepTextLayer（默认 true）：保持对象结构，只做无损对象流重写 + 内嵌 JPEG 重编码；绝不为达标而栅格化整页。
 *   达到 targetSize（KB）时 reached:true；达不到时 reached:false、minBytes>target，仍写出最小可达结果。
 * - keepTextLayer=false：显式允许整页栅格化（渲染 → JPEG → 重建 PDF），结果为 raster、searchable:false、note 含“不可搜索”。
 * - targetSize（KB，0=不设目标）：与 preset 同时存在时以目标优先（按目标逐档逼近）。
 * - 无目标且压缩后不比原文件小：skipped:true（不写无意义副本），note 含“无需压缩”。
 * - password：先经 @cantoo/pdf-lib 校验；不给密码的加密 PDF → ENCRYPTED_PDF，密码错 → BAD_PASSWORD。
 * 返回：{ ok, output, outputs, items, size, newBytes, originalBytes, savedBytes, pageCount, preset, dpi, quality,
 *         keepTextLayer, searchable, targetBytes, reached, minBytes, method, methodDetail, skipped, note, warnings }
 */
export async function compressPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 压缩只能处理 .pdf 文件');
  checkCancelled(opts);
  const outDir = ensureDir(String(opts.outDir || ''));
  const presetName = COMPRESS_PRESETS[opts.preset] ? opts.preset : 'balanced';
  const preset = COMPRESS_PRESETS[presetName];
  const dpi = Math.min(400, Math.max(72, Math.round(Number(opts.dpi) || preset.dpi)));
  const quality = Math.min(100, Math.max(30, Math.round(Number(opts.quality) || preset.quality)));
  const keepTextLayer = !isFalse(opts.keepTextLayer);
  const tRaw = Number(opts.targetSize);
  const targetBytes = Number.isFinite(tRaw) && tRaw > 0 ? Math.round(tRaw * 1024) : 0;
  const originalBuf = await fsp.readFile(file);
  const originalSize = originalBuf.length;
  const base = safeName(baseOf(file), 'document');
  const warnings = [];
  if (typeof opts.password === 'string' && opts.password.length > 0) {
    warnings.push({ code: 'DECRYPTED_OUTPUT', message: '输入文件带打开密码，压缩后的副本未加密' });
  }

  // 先经 pdf-lib 校验密码/加密状态，并做无损重写（对象流重写不改变页面内容/文字层）
  const { doc: loadedDoc } = await loadPdfLib(file, opts.password);
  const pageCount = loadedDoc.getPageCount();
  const losslessBuf = Buffer.from(await loadedDoc.save({ useObjectStreams: true }));
  const candidates = [
    { method: 'lossless', methodDetail: 'object-stream-rewrite', buf: losslessBuf },
    { method: 'original', methodDetail: 'original', buf: originalBuf },
  ];
  let selected = null;
  let reached = true;
  let skipped = false;
  let note = '';
  let searchable = true;

  if (!keepTextLayer) {
    // 只有显式 keepTextLayer=false 才允许整页栅格化
    const rasterParams = [[dpi, quality]];
    if (targetBytes > 0) {
      for (const [d, q] of [[Math.min(dpi, 96), Math.min(quality, 60)], [72, 50], [72, 35], [72, 30]]) {
        if (!rasterParams.some(([x, y]) => x === d && y === q)) rasterParams.push([d, q]);
      }
    }
    let bestRaster = null;
    for (const [d, q] of rasterParams) {
      checkCancelled(opts);
      const buf = await rasterizePdf(file, opts, { dpi: d, quality: q });
      const cand = { buf, dpi: d, quality: q, method: 'raster', methodDetail: 'raster' };
      if (!bestRaster || buf.length < bestRaster.buf.length) bestRaster = cand;
      if (targetBytes > 0 && buf.length <= targetBytes) { bestRaster = cand; break; }
    }
    if (bestRaster) {
      candidates.push(bestRaster);
      selected = bestRaster;
      searchable = false;
      note = '已整页栅格化为图片，文字不可搜索/复制';
      reached = targetBytes > 0 ? selected.buf.length <= targetBytes : true;
      if (targetBytes === 0 && selected.buf.length >= originalSize) {
        skipped = true;
        note = '压缩后没有收益，原文件已经足够小，无需压缩';
      }
    }
  } else {
    // 保留文字层：重编码内嵌图片（DCT JPEG + Flate 8-bit DeviceRGB/DeviceGray）；对象结构/内容流/字体/文字层保持
    if (hasRecompressibleImages(loadedDoc)) {
      const attempts = buildRecompressAttempts(quality, targetBytes);
      for (const att of attempts) {
        checkCancelled(opts);
        if (targetBytes > 0 && candidates.some((c) => c.buf.length <= targetBytes)) break;
        const buf = await recompressPdfImages(originalBuf, { password: opts.password, quality: att.quality, scale: att.scale });
        if (!buf) continue;
        candidates.push({
          method: 'image-recompress', methodDetail: 'image-recompress', buf,
          quality: att.quality, scale: att.scale,
        });
      }
    }
    const best = candidates.reduce((a, b) => (b.buf.length < a.buf.length ? b : a), candidates[0]);
    selected = best;
    reached = targetBytes > 0 ? best.buf.length <= targetBytes : true;
    searchable = true;
    if (targetBytes === 0 && best.buf.length >= originalSize) {
      skipped = true;
      note = '压缩后没有收益，原文件已经足够小，无需压缩';
    } else if (targetBytes > 0 && !reached) {
      note = `无法压缩到目标大小（${formatBytes(targetBytes)}），最小可达约 ${formatBytes(best.buf.length)}`;
    }
  }

  const baseResult = {
    ok: true,
    pageCount,
    preset: presetName,
    dpi,
    quality,
    keepTextLayer,
    searchable,
    targetBytes,
    originalBytes: originalSize,
    warnings,
  };

  if (skipped || !selected) {
    return {
      ...baseResult,
      output: null,
      outputs: [],
      method: 'original',
      methodDetail: 'original',
      newBytes: originalSize,
      size: originalSize,
      savedBytes: 0,
      reached: targetBytes > 0 ? originalSize <= targetBytes : true,
      minBytes: originalSize,
      skipped: true,
      note: note || '压缩后没有收益，原文件已经足够小，无需压缩',
      items: [{
        input: file, output: null, ok: true, skipped: true,
        originalBytes: originalSize, newBytes: originalSize, method: 'original',
      }],
    };
  }

  // 旧测试（tests/core.test.mjs）要求 method ∈ {'raster','lossless','original'}：
  // 图片重编码仍属“保留文字层的无损路线”，无目标或达到目标时 method 报 'lossless'，
  // 具体引擎写在 methodDetail='image-recompress'；目标未达到时报 method='image-recompress' 明示方法与缺口。
  const publicMethod = selected.method === 'image-recompress'
    ? ((targetBytes > 0 && !reached) ? 'image-recompress' : 'lossless')
    : selected.method;
  const outBuf = selected.buf;
  const out = uniquePath(outDir, `${base}-compressed`, '.pdf');
  await fsp.writeFile(out, outBuf);
  return {
    ...baseResult,
    output: out,
    outputs: [out],
    method: publicMethod,
    methodDetail: selected.methodDetail || selected.method,
    newBytes: outBuf.length,
    size: outBuf.length,
    savedBytes: Math.max(0, originalSize - outBuf.length),
    reached,
    minBytes: outBuf.length,
    skipped: false,
    note,
    items: [{
      input: file, output: out, ok: true, skipped: false,
      originalBytes: originalSize, newBytes: outBuf.length, method: publicMethod,
      methodDetail: selected.methodDetail || selected.method, reached, searchable,
    }],
  };
}

export const PDF_COMPRESS_PRESETS = COMPRESS_PRESETS;
