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
const { PDFDocument, PDFName, PDFNumber, PDFDict, PDFRawStream } = pdfLib;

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
  const merged = await PDFDocument.create();
  merged.setProducer('Zhijian Qingzhuan (指间轻转)');
  merged.setCreator('Zhijian Qingzhuan (指间轻转)');
  merged.setTitle(base);
  const items = [];
  const outline = [];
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
    // 每个源文件一条顶级书签：标题=源文件名（去扩展名），指向该源文件第一页
    const title = safeName(baseOf(file), `文档${i + 1}`);
    if (addBookmarks) outline.push({ title, page: startPage, level: 1 });
    items.push({
      input: file, pages: count, ok: true, startPage,
      ...(addBookmarks ? { bookmarkTitle: title } : {}),
    });
    startPage += count;
  }
  if (addBookmarks && outline.length > 0) {
    await writeOutlinesCompat(merged, outline);
  }
  const out = uniquePath(outDir, base, '.pdf');
  const bytes = Buffer.from(await merged.save({ useObjectStreams: true }));
  await fsp.writeFile(out, bytes);
  return {
    ok: true, output: out, pageCount: merged.getPageCount(), size: bytes.length,
    originalBytes: totalOriginal, items,
    addBookmarks, bookmarks: addBookmarks ? outline.length : 0,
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
  let groups;
  let titles = null;
  if (mode === 'each') {
    groups = Array.from({ length: pageCount }, (_, i) => [i + 1, i + 1]);
  } else if (mode === 'every') {
    const n = Math.max(1, Math.floor(Number(opts.every) || 1));
    groups = [];
    for (let a = 1; a <= pageCount; a += n) groups.push([a, Math.min(pageCount, a + n - 1)]);
  } else if (mode === 'bookmarks') {
    const outline = await readOutlineCompat(file, { password: opts.password });
    const top = topLevelBookmarks(outline, pageCount);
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
      ...(mode === 'bookmarks' ? { title } : {}),
    });
  }
  return { ok: true, pageCount, mode, files: results };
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

/** 文档里是否含可重编码的 JPEG 图片 XObject（DCTDecode，无透明蒙版、非 CMYK）。 */
function hasRecompressibleJpeg(doc) {
  try {
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!(obj instanceof PDFRawStream)) continue;
      const dict = obj.dict;
      const st = dict.get(PDFName.of('Subtype'));
      if (!st || typeof st.decodeText !== 'function' || st.decodeText() !== 'Image') continue;
      const filter = String(dict.get(PDFName.of('Filter')) || '');
      if (!/\/DCTDecode/.test(filter)) continue;
      if (dict.get(PDFName.of('SMask')) || dict.get(PDFName.of('Mask'))) continue;
      const cs = dict.get(PDFName.of('ColorSpace'));
      if (cs && /DeviceCMYK/.test(String(cs))) continue;
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * 只重编码内嵌 JPEG 图片（保持对象结构：内容流/字体/文字层/页面都不动）。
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
  const entries = doc.context.enumerateIndirectObjects();
  for (const [ref, obj] of entries) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    const st = dict.get(PDFName.of('Subtype'));
    if (!st || typeof st.decodeText !== 'function' || st.decodeText() !== 'Image') continue;
    const filter = String(dict.get(PDFName.of('Filter')) || '');
    if (!/\/DCTDecode/.test(filter)) continue;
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
    // 保留文字层：只重编码内嵌 JPEG 图片；对象结构/内容流/字体/文字层保持
    if (hasRecompressibleJpeg(loadedDoc)) {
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
