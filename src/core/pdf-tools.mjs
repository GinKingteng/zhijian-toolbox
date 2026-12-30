import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { UserError } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, isPdf, parseRanges, safeName, uniqueDir, uniquePath,
} from './files.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

let standardFontDataUrl = '';
try {
  const pkgFile = fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'));
  standardFontDataUrl = path.join(path.dirname(pkgFile), 'standard_fonts') + path.sep;
} catch {
  standardFontDataUrl = '';
}

async function loadPdfLib(file) {
  const bytes = await fsp.readFile(file);
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { doc, bytes };
  } catch (err) {
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/encrypt/i.test(msg) || (err && err.name === 'EncryptedPDFError')) {
      throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，暂不支持处理');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

async function openPdfjs(file) {
  const bytes = await fsp.readFile(file);
  let task;
  try {
    task = pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      standardFontDataUrl,
      useWorkerFetch: false,
      isEvalSupported: false,
      useSystemFonts: false, disableFontFace: true,
      verbosity: 0,
    });
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch {}
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/password|encrypt/i.test(msg)) throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，暂不支持处理');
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
  const outDir = ensureDir(String(opts.outDir || ''));
  const base = safeName((String(opts.filename || '').replace(/\.pdf$/i, '')) || '合并文档', '合并文档');
  const merged = await PDFDocument.create();
  merged.setProducer('Zhijian Qingzhuan (指间轻转)');
  merged.setCreator('Zhijian Qingzhuan (指间轻转)');
  merged.setTitle(base);
  const items = [];
  let totalOriginal = 0;
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: 'pdf-merge' });
    const { doc, bytes } = await loadPdfLib(file);
    totalOriginal += bytes.length;
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
    const count = doc.getPageCount();
    items.push({ input: file, pages: count, ok: true });
  }
  const out = uniquePath(outDir, base, '.pdf');
  const bytes = await merged.save({ useObjectStreams: true });
  await fsp.writeFile(out, bytes);
  return {
    ok: true, output: out, pageCount: merged.getPageCount(), size: bytes.length,
    originalBytes: totalOriginal, items,
  };
}

export async function splitPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 拆分只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const { doc } = await loadPdfLib(file);
  const pageCount = doc.getPageCount();
  const mode = ['each', 'every', 'ranges'].includes(opts.mode) ? opts.mode : 'each';
  const base = safeName(baseOf(file), 'document');
  const rangeSpec = opts.ranges || '';
  let groups;
  if (mode === 'each') {
    groups = Array.from({ length: pageCount }, (_, i) => [i + 1, i + 1]);
  } else if (mode === 'every') {
    const n = Math.max(1, Math.floor(Number(opts.every) || 1));
    groups = [];
    for (let a = 1; a <= pageCount; a += n) groups.push([a, Math.min(pageCount, a + n - 1)]);
  } else {
    groups = parseRanges(rangeSpec, pageCount);
  }
  const results = [];
  for (let i = 0; i < groups.length; i += 1) {
    const [a, b] = groups[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: groups.length, file: `${a}-${b}`, stage: 'pdf-split' });
    const outDoc = await PDFDocument.create();
    outDoc.setProducer('Zhijian Qingzhuan (指间轻转)');
    outDoc.setCreator('Zhijian Qingzhuan (指间轻转)');
    const idx = [];
    for (let p = a; p <= b; p += 1) idx.push(p - 1);
    const copied = await outDoc.copyPages(doc, idx);
    copied.forEach((p) => outDoc.addPage(p));
    const name = a === b ? `${base}-p${a}` : `${base}-p${a}-${b}`;
    const out = uniquePath(outDir, name, '.pdf');
    const bytes = await outDoc.save({ useObjectStreams: true });
    await fsp.writeFile(out, bytes);
    results.push({ output: out, from: a, to: b, pages: b - a + 1, size: bytes.length });
  }
  return { ok: true, pageCount, files: results };
}

export async function pdfToImages(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转图片只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  // 与合并/拆分/压缩保持一致：任何带加密标记的 PDF 都明确拒绝，
  // 而不是让 pdfjs 用空密码悄悄打开（否则同一份加密文件在不同工具里表现不一致）。
  await loadPdfLib(file);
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
  const { pdf, task } = await openPdfjs(file);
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

/**
 * PDF 压缩：
 * 1) 无损（仅对象流重写）2) 按页栅格化重排（图片/扫描件更有效）3) 原文件
 * 三者取最小，写明采用的方法；不会假装文字型 PDF 一定变小。
 */
export async function compressPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 压缩只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const presetName = COMPRESS_PRESETS[opts.preset] ? opts.preset : 'balanced';
  const preset = COMPRESS_PRESETS[presetName];
  const dpi = Math.min(400, Math.max(72, Math.round(Number(opts.dpi) || preset.dpi)));
  const quality = Math.min(100, Math.max(30, Math.round(Number(opts.quality) || preset.quality)));
  const originalBytes = await fsp.stat(file);
  const originalBuf = await fsp.readFile(file);
  const { doc: losslessDoc } = await loadPdfLib(file);
  const losslessBuf = await losslessDoc.save({ useObjectStreams: true });

  const { pdf, task } = await openPdfjs(file);
  let rasterBuf;
  let pages = 0;
  try {
    pages = pdf.numPages;
    const outPdf = await PDFDocument.create();
    outPdf.setProducer('Zhijian Qingzhuan (指间轻转)');
    outPdf.setCreator('Zhijian Qingzhuan (指间轻转)');
    for (let pn = 1; pn <= pages; pn += 1) {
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
    rasterBuf = await outPdf.save({ useObjectStreams: true });
  } finally {
    try { await pdf.destroy(); } catch {}
    try { await task.destroy(); } catch {}
  }

  const candidates = [
    { method: 'raster', buf: rasterBuf },
    { method: 'lossless', buf: losslessBuf },
    { method: 'original', buf: originalBuf },
  ];
  candidates.sort((a, b) => a.buf.length - b.buf.length);
  const best = candidates[0];
  const base = safeName(baseOf(file), 'document');
  const out = uniquePath(outDir, `${base}-compressed`, '.pdf');
  await fsp.writeFile(out, best.buf);
  return {
    ok: true, output: out, pageCount: pages, method: best.method, preset: presetName,
    dpi, quality, originalBytes: originalBytes.size, newBytes: best.buf.length,
    savedBytes: Math.max(0, originalBytes.size - best.buf.length),
  };
}

export const PDF_COMPRESS_PRESETS = COMPRESS_PRESETS;
