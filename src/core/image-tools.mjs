import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { UserError, errorCodeOf, toUserError } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, isImage, safeName, uniquePath,
} from './files.mjs';

const FORMAT_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp' };

function effectiveFormat(meta, keep) {
  if (keep === 'jpeg' || keep === 'png' || keep === 'webp') return keep;
  if (meta.format === 'jpeg' || meta.format === 'png' || meta.format === 'webp') return meta.format;
  return 'jpeg';
}

function orientedSize(meta) {
  const orientation = Number(meta.orientation) || 1;
  const swapped = orientation >= 5 && orientation <= 8;
  return {
    width: swapped ? meta.height : meta.width,
    height: swapped ? meta.width : meta.height,
  };
}

function renderImage(input, { width, format, quality }) {
  let p = sharp(input, { failOn: 'none' }).rotate();
  if (width) p = p.resize({ width: Math.max(1, Math.round(width)), withoutEnlargement: true });
  if (format === 'jpeg') {
    p = p.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
  } else if (format === 'webp') {
    p = p.webp({ quality, effort: 4 });
  } else {
    p = p.png({ compressionLevel: 9, palette: true, quality, effort: 7 });
  }
  return p.toBuffer();
}

/**
 * 压缩图片到指定字节目标。
 * 优先保持原始尺寸，使用最高画质满足目标；被迫缩小时逐步缩小尺寸，不改原文件。
 */
export async function compressImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP 等）');
  const outDir = ensureDir(String(opts.outDir || ''));
  const rawTarget = Number(opts.targetBytes);
  if (!Number.isFinite(rawTarget) || rawTarget < 1) throw new UserError('INVALID_TARGET', '请输入有效的目标大小');
  const targetBytes = Math.floor(rawTarget);
  const outFormat = ['keep', 'jpeg', 'png', 'webp'].includes(opts.outFormat) ? opts.outFormat : 'keep';
  const allowResize = opts.allowResize !== false;
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'image-compress' });
    try {
      const meta = await sharp(input, { failOn: 'none' }).metadata();
      if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
      const dims = orientedSize(meta);
      const format = effectiveFormat(meta, outFormat);
      const ext = FORMAT_EXT[format];
      const originalBytes = (await fsp.stat(input)).size;
      const out = uniquePath(outDir, baseOf(input), '.' + ext);

      // 目标已满足且格式不变：直接复制，不做无意义重编码
      const sameFormat = format === meta.format || (format === 'jpeg' && meta.format === 'jpg');
      if (outFormat === 'keep' && sameFormat && originalBytes <= targetBytes && ['.jpg', '.jpeg', '.png', '.webp'].includes(path.extname(input).toLowerCase())) {
        await fsp.copyFile(input, out);
        items.push({
          input, output: out, ok: true, note: 'kept', width: dims.width, height: dims.height,
          originalBytes, newBytes: originalBytes, quality: null, scale: 1,
        });
        continue;
      }

      // 找满足目标的最大质量；不够小就按比例缩小尺寸
      let scale = 1;
      let best = null;
      for (let step = 0; step < 14; step += 1) {
        const width = Math.max(1, Math.round(dims.width * scale));
        const minBuf = await renderImage(input, { width, format, quality: 25 });
        if (minBuf.length <= targetBytes) {
          let lo = 26;
          let hi = 100;
          let bestBuf = minBuf;
          let bestQ = 25;
          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2);
            const buf = await renderImage(input, { width, format, quality: mid });
            if (buf.length <= targetBytes) {
              bestBuf = buf;
              bestQ = mid;
              lo = mid + 1;
            } else {
              hi = mid - 1;
            }
          }
          const info = await sharp(bestBuf).metadata();
          best = { buf: bestBuf, quality: bestQ, scale, width: info.width || width, height: info.height || dims.height };
          break;
        }
        if (!allowResize) break;
        if (Math.min(dims.width, dims.height) * scale * 0.85 < 24) break;
        scale *= 0.85;
      }
      if (!best) {
        items.push({
          input, ok: false, code: allowResize ? 'TARGET_TOO_SMALL' : 'TARGET_TOO_SMALL_NO_RESIZE',
          error: '无法压缩到目标大小', originalBytes, width: dims.width, height: dims.height,
        });
        continue;
      }
      await fsp.writeFile(out, best.buf);
      items.push({
        input, output: out, ok: true, width: best.width, height: best.height,
        originalBytes, newBytes: best.buf.length, quality: best.quality, scale: Number(best.scale.toFixed(3)),
        note: best.scale < 1 ? 'resized' : 'compressed',
      });
    } catch (err) {
      items.push({ input, ok: false, code: errorCodeOf(err, 'UNKNOWN'), error: err.message || String(err) });
    }
  }
  const okItems = items.filter((x) => x.ok);
  if (okItems.length === 0) {
    const first = items[0] || {};
    throw new UserError(first.code || 'TARGET_TOO_SMALL', first.error || '没有处理成功的文件');
  }
  return { ok: true, items, failed: items.length - okItems.length };
}

/** 图片批量格式转换（JPEG / PNG / WebP）。 */
export async function convertImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP 等）');
  const outDir = ensureDir(String(opts.outDir || ''));
  const format = ['jpeg', 'png', 'webp'].includes(opts.format) ? opts.format : 'jpeg';
  const quality = Math.min(100, Math.max(1, Math.round(Number(opts.quality) || 90)));
  const ext = FORMAT_EXT[format];
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'image-convert' });
    try {
      const originalBytes = (await fsp.stat(input)).size;
      const meta = await sharp(input, { failOn: 'none' }).metadata();
      if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
      const dims = orientedSize(meta);
      const out = uniquePath(outDir, baseOf(input), '.' + ext);
      await renderImage(input, { width: undefined, format, quality }).then((buf) => fsp.writeFile(out, buf));
      const newBytes = (await fsp.stat(out)).size;
      items.push({
        input, output: out, ok: true, originalBytes, newBytes, width: dims.width, height: dims.height,
        format, quality: format === 'png' ? null : quality,
      });
    } catch (err) {
      items.push({ input, ok: false, code: errorCodeOf(err, 'UNKNOWN'), error: err.message || String(err) });
    }
  }
  if (!items.some((x) => x.ok)) {
    const first = items[0] || {};
    throw new UserError(first.code || 'UNKNOWN', first.error || '转换失败');
  }
  return { ok: true, items, failed: items.filter((x) => !x.ok).length };
}

function mmToPt(mm) {
  return (Number(mm) || 0) * 72 / 25.4;
}

/** 多张图片合成一个 PDF。所有图片先按 EXIF 旋转、转 JPEG，再嵌入，避免方向问题。 */
export async function imagesToPdf(files, opts = {}) {
  await assertFiles(files, isImage, '图片转 PDF 只支持常见图片格式');
  const outDir = ensureDir(String(opts.outDir || ''));
  const pageSize = opts.pageSize === 'a4' ? 'a4' : 'auto';
  const orientation = ['auto', 'portrait', 'landscape'].includes(opts.orientation) ? opts.orientation : 'auto';
  const margin = Math.max(0, Math.min(80, Number(opts.marginMm) || 0));
  const marginPt = mmToPt(margin);
  const quality = Math.min(100, Math.max(40, Math.round(Number(opts.quality) || 85)));
  const base = safeName((String(opts.filename || '').replace(/\.pdf$/i, '')) || '图片合集', '图片合集');
  const out = uniquePath(outDir, base, '.pdf');
  const pdf = await PDFDocument.create();
  pdf.setTitle(base);
  pdf.setProducer('Zhijian Qingzhuan (指间轻转)');
  pdf.setCreator('Zhijian Qingzhuan (指间轻转)');
  let totalInput = 0;
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'images-to-pdf' });
    totalInput += (await fsp.stat(input)).size;
    let data;
    let info;
    try {
      ({ data, info } = await sharp(input, { failOn: 'none' })
        .rotate()
        .flatten({ background: '#ffffff' })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true }));
    } catch (err) {
      // 损坏/空/伪造图片统一归类为 IMAGE_CORRUPT，与压缩、转换工具一致。
      throw toUserError(err);
    }
    const img = await pdf.embedJpg(data);
    const iw = info.width;
    const ih = info.height;
    if (pageSize === 'auto') {
      const pw = iw * 72 / 96;
      const ph = ih * 72 / 96;
      const page = pdf.addPage([pw + marginPt * 2, ph + marginPt * 2]);
      page.drawImage(img, { x: marginPt, y: marginPt, width: pw, height: ph });
    } else {
      let pw = 595.28;
      let ph = 841.89;
      let orient = orientation;
      if (orient === 'auto') orient = iw > ih ? 'landscape' : 'portrait';
      if (orient === 'landscape') [pw, ph] = [ph, pw];
      const page = pdf.addPage([pw, ph]);
      const boxW = Math.max(1, pw - marginPt * 2);
      const boxH = Math.max(1, ph - marginPt * 2);
      const s = Math.min(boxW / iw, boxH / ih);
      const w = iw * s;
      const h = ih * s;
      page.drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    }
  }
  const bytes = await pdf.save({ useObjectStreams: true });
  await fsp.writeFile(out, bytes);
  return {
    ok: true, output: out, pageCount: files.length, size: bytes.length, originalBytes: totalInput,
    items: files.map((input, i) => ({ input, page: i + 1, ok: true })),
  };
}

export const IMAGE_FORMAT_EXT = FORMAT_EXT;
