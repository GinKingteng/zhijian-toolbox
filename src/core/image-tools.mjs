import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { UserError, errorCodeOf, toUserError } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, isImage, safeName, uniquePath,
} from './files.mjs';
import { embedUnicodeFont, formatPageLabel, needsUnicodeFont } from './pdf-extra.mjs';

const FORMAT_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', avif: 'avif', tiff: 'tif', gif: 'gif' };
const CONVERT_FORMATS = ['jpeg', 'png', 'webp', 'avif', 'tiff', 'gif'];
const COMPRESS_FORMATS = ['keep', 'jpeg', 'png', 'webp'];
const SUPPORTED_INPUTS = '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF / SVG）';

// 平台规格预设：先按 cover 裁剪到固定规格，再强制 JPEG 走目标大小 / 画质逻辑。
// 平台规格下不缩小尺寸（规格是硬要求），只通过降低画质达成目标；达不到时仍输出最小可达并在 summary 说明。
const PLATFORM_SPECS = {
  taobao: { width: 1200, height: 1200, label: '淘宝主图 1200×1200' },
  xiaohongshu: { width: 1080, height: 1440, label: '小红书 1080×1440' },
};

// 画质模式档位：映射到各编码器的质量参数（PNG 为无损，不做调色板量化）。
const QUALITY_PRESETS = {
  small: { quality: 55, effort: 5, pngEffort: 7 },
  balanced: { quality: 78, effort: 4, pngEffort: 7 },
  clear: { quality: 88, effort: 5, pngEffort: 9 },
  max: { quality: 100, effort: 6, pngEffort: 10 },
};

/** 读取布尔选项（接受 boolean 与 'true'/'false'/'1'/'0'/'yes'/'no'/'on'/'off'）；缺省取 def。 */
function optionBool(value, def) {
  if (value === undefined || value === null || value === '') return def;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return def;
}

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

function renderImage(input, { width, height, format, quality, preset = null, keepMetadata = false, pngPalette = false }) {
  let p = sharp(input, { failOn: 'none' }).rotate();
  if (width && height) {
    // 平台规格：按 cover 裁剪到固定宽高（居中），不保持原比例留白
    p = p.resize({ width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)), fit: 'cover', position: 'centre' });
  } else if (width) {
    p = p.resize({ width: Math.max(1, Math.round(width)), withoutEnlargement: true });
  }
  const effort = (preset && preset.effort) || 4;
  if (format === 'jpeg') {
    p = p.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
  } else if (format === 'webp') {
    p = p.webp({ quality, effort });
  } else if (format === 'avif') {
    p = p.avif({ quality, effort: Math.min(9, Math.max(0, effort)) });
  } else if (format === 'tiff') {
    // 有损压缩只支持 3 通道，先铺白底去掉透明通道。
    p = p.flatten({ background: '#ffffff' }).tiff({ quality, compression: 'jpeg' });
  } else if (format === 'gif') {
    // 单帧 GIF（目录选项文案已说明）。
    p = p.gif({ effort: Math.min(10, Math.max(1, effort)) });
  } else if (format === 'png') {
    if (pngPalette) {
      p = p.png({ compressionLevel: 9, palette: true, quality, effort: 7 });
    } else {
      const pngEffort = (preset && preset.pngEffort) || 7;
      p = p.png({ compressionLevel: 9, palette: false, effort: Math.min(10, Math.max(1, pngEffort)) });
    }
  } else {
    throw new UserError('INVALID_FORMAT', `不支持的输出格式：${format}`);
  }
  if (keepMetadata) p = p.withMetadata();
  return p.toBuffer();
}

function assertNotCancelled(opts) {
  if ((opts.signal && opts.signal.aborted) || (typeof opts.isCancelled === 'function' && opts.isCancelled())) {
    throw new UserError('CANCELLED', '已取消');
  }
}

/** 先写同目录临时文件再 rename，避免取消/中断时留下半截成品；失败时清掉临时文件。 */
async function writeOutput(out, buf, opts) {
  const tmp = `${out}.part-${process.pid}`;
  try {
    await fsp.writeFile(tmp, buf);
    assertNotCancelled(opts);
    await fsp.rename(tmp, out);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * 压缩图片到指定字节目标。
 * 优先保持原始尺寸，使用最高画质满足目标；被迫缩小时逐步缩小尺寸，不改原文件。
 * qualityMode=true 时按 preset 画质档编码，不设目标、不缩尺寸。
 * 目标不可达时仍输出最小可达结果，并在 item.minBytes / summary 里说明。
 */
export async function compressImages(files, opts = {}) {
  await assertFiles(files, isImage, SUPPORTED_INPUTS);
  const outDir = ensureDir(String(opts.outDir || ''));
  const qualityMode = opts.qualityMode === true;
  const presetName = Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, opts.preset) ? opts.preset : 'balanced';
  const preset = QUALITY_PRESETS[presetName];
  const rawPlatform = opts.platform === undefined || opts.platform === null || String(opts.platform).trim() === ''
    ? 'none'
    : String(opts.platform).trim().toLowerCase();
  if (rawPlatform !== 'none' && !Object.prototype.hasOwnProperty.call(PLATFORM_SPECS, rawPlatform)) {
    throw new UserError('INVALID_PLATFORM', `不支持的平台预设：${opts.platform}（可选：none / taobao / xiaohongshu）`);
  }
  const platform = rawPlatform === 'none' ? null : { name: rawPlatform, ...PLATFORM_SPECS[rawPlatform] };
  let rawFormat;
  if (platform) {
    // 平台预设强制 JPEG（忽略 outFormat，也不校验它：该选项在平台模式下不生效）
    rawFormat = 'jpeg';
  } else {
    rawFormat = opts.outFormat === undefined || opts.outFormat === null || opts.outFormat === ''
      ? 'keep'
      : String(opts.outFormat).trim().toLowerCase().replace(/^jpg$/, 'jpeg');
    if (!COMPRESS_FORMATS.includes(rawFormat)) {
      throw new UserError('INVALID_FORMAT', `不支持的输出格式：${opts.outFormat}（可选：keep / jpeg / png / webp）`);
    }
  }
  const outFormat = rawFormat;
  let targetBytes = 0;
  if (!qualityMode) {
    const rawTarget = Number(opts.targetBytes);
    if (!Number.isFinite(rawTarget) || rawTarget < 1) throw new UserError('INVALID_TARGET', '请输入有效的目标大小');
    targetBytes = Math.floor(rawTarget);
  }
  // 平台规格是硬要求：不缩小尺寸（即使 allowResize=true 也只降画质；达不到目标时输出最小可达并提示）
  const allowResize = platform ? false : opts.allowResize !== false;
  // 可读性保护（默认开启）：缩图时短边不得低于 min(480, 原图短边)。
  // 关闭时沿用旧行为，允许缩到 24px 下限。
  const protectReadability = optionBool(opts.protectReadability, true);
  const items = [];
  const warnings = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    assertNotCancelled(opts);
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'image-compress' });
    try {
      const meta = await sharp(input, { failOn: 'none' }).metadata();
      if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
      const dims = platform ? { width: platform.width, height: platform.height } : orientedSize(meta);
      const format = platform ? 'jpeg' : effectiveFormat(meta, outFormat);
      const ext = FORMAT_EXT[format];
      const originalBytes = (await fsp.stat(input)).size;
      const out = uniquePath(outDir, baseOf(input), '.' + ext);
      const baseItem = { input, output: out, ok: true, originalBytes, width: dims.width, height: dims.height };
      if (platform) baseItem.platform = platform.name;

      // ── 画质模式：按 preset 编码，不设目标、不缩尺寸 ──
      if (qualityMode) {
        assertNotCancelled(opts);
        const quality = format === 'png' ? null : preset.quality;
        const buf = await renderImage(input, {
          width: platform ? platform.width : undefined, height: platform ? platform.height : undefined,
          format, quality: quality == null ? undefined : quality, preset, pngPalette: false,
        });
        assertNotCancelled(opts);
        await writeOutput(out, buf, opts);
        items.push({
          ...baseItem, newBytes: buf.length, quality, mode: 'quality', preset: presetName, scale: 1, note: 'quality',
        });
        continue;
      }

      // ── 目标模式：目标已满足且格式不变，直接复制，不做无意义重编码 ──
      const sameFormat = format === meta.format || (format === 'jpeg' && meta.format === 'jpg');
      if (!platform && outFormat === 'keep' && sameFormat && originalBytes <= targetBytes && ['.jpg', '.jpeg', '.png', '.webp'].includes(path.extname(input).toLowerCase())) {
        await fsp.copyFile(input, out);
        items.push({
          ...baseItem, note: 'kept', newBytes: originalBytes, quality: null, mode: 'target', targetBytes, scale: 1,
        });
        continue;
      }

      // 找满足目标的最大质量；不够小就按比例缩小尺寸
      let scale = 1;
      let best = null;
      let smallest = null;
      const sourceShort = Math.min(dims.width, dims.height);
      const minShortSide = protectReadability ? Math.min(480, sourceShort) : 24;
      let stoppedByReadability = false;
      const recordSmallest = (buf, quality, sc, w, h) => {
        if (!smallest || buf.length < smallest.buf.length) smallest = { buf, quality, scale: sc, width: w, height: h };
      };
      for (let step = 0; step < 64; step += 1) {
        assertNotCancelled(opts);
        const width = Math.max(1, Math.round(dims.width * scale));
        // 平台规格始终输出固定宽高（scale 恒为 1；cover 在 renderImage 内完成）
        const renderW = platform ? platform.width : width;
        const renderH = platform ? platform.height : undefined;
        if (format === 'png') {
          // PNG 默认不量化（palette=false），只按尺寸缩小来达成目标。
          const buf = await renderImage(input, { width: renderW, height: renderH, format, quality: undefined, preset, pngPalette: false });
          const info = await sharp(buf, { failOn: 'none' }).metadata();
          const cand = { buf, quality: null, scale, width: info.width || width, height: info.height || dims.height };
          recordSmallest(cand.buf, cand.quality, cand.scale, cand.width, cand.height);
          if (buf.length <= targetBytes) { best = cand; break; }
        } else {
          const minBuf = await renderImage(input, { width: renderW, height: renderH, format, quality: 25, preset });
          const minInfo = await sharp(minBuf, { failOn: 'none' }).metadata();
          recordSmallest(minBuf, 25, scale, minInfo.width || width, minInfo.height || dims.height);
          if (minBuf.length <= targetBytes) {
            let lo = 26;
            let hi = 100;
            let bestBuf = minBuf;
            let bestQ = 25;
            while (lo <= hi) {
              assertNotCancelled(opts);
              const mid = Math.floor((lo + hi) / 2);
              const buf = await renderImage(input, { width: renderW, height: renderH, format, quality: mid, preset });
              if (buf.length <= targetBytes) {
                bestBuf = buf;
                bestQ = mid;
                lo = mid + 1;
              } else {
                hi = mid - 1;
              }
            }
            const info = await sharp(bestBuf, { failOn: 'none' }).metadata();
            best = { buf: bestBuf, quality: bestQ, scale, width: info.width || width, height: info.height || dims.height };
            break;
          }
        }
        if (!allowResize) break;
        const nextScale = scale * 0.85;
        if (sourceShort * nextScale < minShortSide) {
          if (protectReadability) stoppedByReadability = true;
          break;
        }
        scale = nextScale;
      }
      assertNotCancelled(opts);
      if (best) {
        await writeOutput(out, best.buf, opts);
        items.push({
          ...baseItem, newBytes: best.buf.length, quality: best.quality, mode: 'target', targetBytes,
          width: best.width, height: best.height, scale: Number(best.scale.toFixed(3)),
          note: best.scale < 1 ? 'resized' : 'compressed',
        });
      } else if (smallest) {
        // 目标不可达：仍写出最小可达结果，minBytes / summary 明确告知用户。
        await writeOutput(out, smallest.buf, opts);
        const minBytes = smallest.buf.length;
        const guardNote = stoppedByReadability
          ? `；为避免看不清已停止缩小（短边不低于 ${minShortSide}px）`
          : '';
        const message = `无法压到目标；最小约 ${(minBytes / 1024).toFixed(1)} KB${guardNote}`;
        warnings.push(`${path.basename(input)}：${message}`);
        items.push({
          ...baseItem, newBytes: minBytes, quality: smallest.quality, mode: 'target', targetBytes,
          width: smallest.width, height: smallest.height, scale: Number(smallest.scale.toFixed(3)),
          minBytes, unreachable: true, note: 'min-reachable', message,
        });
      } else {
        items.push({
          input, ok: false, code: allowResize ? 'TARGET_TOO_SMALL' : 'TARGET_TOO_SMALL_NO_RESIZE',
          error: '无法压缩到目标大小', originalBytes, width: dims.width, height: dims.height,
        });
      }
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      items.push({ input, ok: false, code: errorCodeOf(err, 'UNKNOWN'), error: err.message || String(err) });
    }
  }
  const okItems = items.filter((x) => x.ok);
  if (okItems.length === 0) {
    const first = items[0] || {};
    throw new UserError(first.code || 'TARGET_TOO_SMALL', first.error || '没有处理成功的文件');
  }
  const unreachable = items.filter((x) => x.minBytes !== undefined);
  const result = { ok: true, items, failed: items.length - okItems.length };
  if (unreachable.length) {
    result.summary = unreachable.map((x) => `${path.basename(x.input)}：${x.message}`).join('；');
    result.warnings = warnings;
  }
  return result;
}

/** 图片批量格式转换（JPEG / PNG / WebP / AVIF / TIFF / GIF 单帧）。 */
export async function convertImages(files, opts = {}) {
  await assertFiles(files, isImage, SUPPORTED_INPUTS);
  const outDir = ensureDir(String(opts.outDir || ''));
  const rawFormat = opts.format === undefined || opts.format === null || opts.format === ''
    ? 'jpeg'
    : String(opts.format).trim().toLowerCase();
  const format = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
  if (!CONVERT_FORMATS.includes(format)) {
    throw new UserError('INVALID_FORMAT', `不支持的目标格式：${opts.format}（可选：${CONVERT_FORMATS.join(' / ')}）`);
  }
  const quality = Math.min(100, Math.max(1, Math.round(Number(opts.quality) || 90)));
  const stripMeta = opts.stripMeta === true;
  const ext = FORMAT_EXT[format];
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    assertNotCancelled(opts);
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'image-convert' });
    try {
      const originalBytes = (await fsp.stat(input)).size;
      const meta = await sharp(input, { failOn: 'none' }).metadata();
      if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
      const dims = orientedSize(meta);
      const out = uniquePath(outDir, baseOf(input), '.' + ext);
      const buf = await renderImage(input, { width: undefined, format, quality, keepMetadata: !stripMeta });
      await writeOutput(out, buf, opts);
      const newBytes = buf.length;
      items.push({
        input, output: out, ok: true, originalBytes, newBytes, width: dims.width, height: dims.height,
        format, quality: format === 'png' || format === 'gif' ? null : quality, stripMeta,
      });
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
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

// 每页多张图的网格：perPage=2 上下铺满、4=2×2、6=2×3、9=3×3（cols × rows）。
const IMAGES_PER_PAGE_GRID = {
  1: { cols: 1, rows: 1 },
  2: { cols: 1, rows: 2 },
  4: { cols: 2, rows: 2 },
  6: { cols: 2, rows: 3 },
  9: { cols: 3, rows: 3 },
};

/**
 * 多张图片合成一个 PDF。所有图片先按 EXIF 旋转、转 JPEG，再嵌入，避免方向问题。
 * 新增：
 * - perPage ∈ {1,2,4,6,9}（默认 1，旧行为不变）：每页多张图，格内按比例缩放并居中；
 *   pageSize='auto' 时每页以本页最大图宽/高为统一格子基准（96dpi 换算为 pt）；pageSize='a4' 按纸张均分网格。
 * - pageNumbers（默认 false）：每页底部居中画页码（1 起，Helvetica）。
 * - pageNumberFormat（默认 'n'，仅 pageNumbers 为真时生效）：与 pdf-page-numbers 的 format 语义一致，
 *   n → 1、n/N → 1/2、zh → 第 1 页、zhN → 第 1 页 / 共 2 页、en → Page 1 of 2；
 *   含中文时嵌入覆盖全部文案的字体（找不到字体/缺字抛 FONT_MISSING / FONT_GLYPH_MISSING，不静默）。
 * 返回：{ ok, output, pageCount, pages, perPage, pageNumbers, pageNumberFormat, size, originalBytes, items:[{input,page,ok}] }。
 */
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
  const perPageRaw = Number(opts.perPage);
  const perPage = Object.prototype.hasOwnProperty.call(IMAGES_PER_PAGE_GRID, perPageRaw) ? perPageRaw : 1;
  const grid = IMAGES_PER_PAGE_GRID[perPage];
  const pageNumbers = opts.pageNumbers === true || opts.pageNumbers === 'true' || opts.pageNumbers === 1 || opts.pageNumbers === '1';
  const pageNumberFormatRaw = opts.pageNumberFormat === undefined || opts.pageNumberFormat === null ? '' : String(opts.pageNumberFormat).trim();
  const pageNumberFormat = ['n', 'n/N', 'zh', 'zhN', 'en'].includes(pageNumberFormatRaw) ? pageNumberFormatRaw : 'n';
  const pdf = await PDFDocument.create();
  pdf.setTitle(base);
  pdf.setProducer('Zhijian Qingzhuan (指间轻转)');
  pdf.setCreator('Zhijian Qingzhuan (指间轻转)');
  // 仅含 ASCII 的样式（n / n/N / en）沿用旧的 Helvetica 页码；含中文的样式等页数确定后再嵌入中文字体。
  const pageNeedsCjk = pageNumbers && needsUnicodeFont(formatPageLabel(pageNumberFormat, 1, 1));
  let pageFont = pageNumbers && !pageNeedsCjk ? await pdf.embedFont(StandardFonts.Helvetica) : null;

  // 先把所有图片统一转 JPEG 并嵌入（与旧版相同的编码参数），再按 perPage 分组成页
  const prepared = [];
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
    prepared.push({ input, iw: info.width, ih: info.height, img: await pdf.embedJpg(data) });
  }

  const pageCount = Math.ceil(prepared.length / perPage);
  if (pageNeedsCjk) {
    // 校验所有实际会出现的页码文案（页码 1..pageCount 与总页数），缺字/无字体时明确报错，绝不印成方框。
    const needText = Array.from({ length: pageCount }, (_, i) => formatPageLabel(pageNumberFormat, i + 1, pageCount)).join('');
    const r = await embedUnicodeFont(pdf, needText);
    if (!r) throw new UserError('FONT_MISSING', `未找到可显示中文的字体，无法按「${pageNumberFormat}」格式添加页码`);
    pageFont = r.font;
  }
  const items = [];
  for (let pageIdx = 0; pageIdx < pageCount; pageIdx += 1) {
    const chunk = prepared.slice(pageIdx * perPage, pageIdx * perPage + perPage);
    let pw;
    let ph;
    if (perPage === 1) {
      // 旧行为：一行一张图，页面尺寸与桌面/绘制与旧版完全一致
      const img = chunk[0];
      if (pageSize === 'auto') {
        pw = img.iw * 72 / 96 + marginPt * 2;
        ph = img.ih * 72 / 96 + marginPt * 2;
      } else {
        let w = 595.28;
        let h = 841.89;
        let orient = orientation;
        if (orient === 'auto') orient = img.iw > img.ih ? 'landscape' : 'portrait';
        if (orient === 'landscape') [w, h] = [h, w];
        pw = w;
        ph = h;
      }
    } else if (pageSize === 'auto') {
      // auto 多图：本页所有图片的最大宽/高作统一格子基准（96dpi → pt），图各自按比例缩入格子并居中
      const maxIw = Math.max(...chunk.map((x) => x.iw));
      const maxIh = Math.max(...chunk.map((x) => x.ih));
      pw = grid.cols * (maxIw * 72 / 96) + marginPt * 2;
      ph = grid.rows * (maxIh * 72 / 96) + marginPt * 2;
    } else {
      let w = 595.28;
      let h = 841.89;
      let orient = orientation;
      if (orient === 'auto') orient = chunk[0].iw > chunk[0].ih ? 'landscape' : 'portrait';
      if (orient === 'landscape') [w, h] = [h, w];
      pw = w;
      ph = h;
    }
    const page = pdf.addPage([pw, ph]);
    if (perPage === 1) {
      const img = chunk[0];
      if (pageSize === 'auto') {
        page.drawImage(img.img, { x: marginPt, y: marginPt, width: img.iw * 72 / 96, height: img.ih * 72 / 96 });
      } else {
        const boxW = Math.max(1, pw - marginPt * 2);
        const boxH = Math.max(1, ph - marginPt * 2);
        const s = Math.min(boxW / img.iw, boxH / img.ih);
        const w = img.iw * s;
        const h = img.ih * s;
        page.drawImage(img.img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
      }
    } else {
      const boxW = Math.max(1, pw - marginPt * 2);
      const boxH = Math.max(1, ph - marginPt * 2);
      const cellW = boxW / grid.cols;
      const cellH = boxH / grid.rows;
      chunk.forEach((img, k) => {
        const row = Math.floor(k / grid.cols); // 0 = 视觉最上排
        const col = k % grid.cols;
        const cellX = marginPt + col * cellW;
        const cellTop = ph - marginPt - row * cellH;
        const s = Math.min(cellW / img.iw, cellH / img.ih);
        const w = img.iw * s;
        const h = img.ih * s;
        const x = cellX + (cellW - w) / 2;
        const y = cellTop - cellH + (cellH - h) / 2;
        page.drawImage(img.img, { x, y, width: w, height: h });
      });
    }
    if (pageNumbers) {
      const label = formatPageLabel(pageNumberFormat, pageIdx + 1, pageCount);
      // 跟随图片（auto）时页大小可能很小（如 64px → 48pt 页宽）：按页宽/页高缩小字号，保证整条页码在页内（复核 R5B-01）。
      const pad = Math.max(4, marginPt);
      const availW = Math.max(1, pw - pad * 2);
      const w10 = pageFont.widthOfTextAtSize(label, 10);
      const fitW = w10 > 0 ? (10 * availW) / w10 : 10;
      const fitH = Math.max(2, ph * 0.4);
      const fontSize = Math.max(2, Math.min(10, fitW, fitH));
      const textWidth = pageFont.widthOfTextAtSize(label, fontSize);
      page.drawText(label, {
        x: Math.max(0, (pw - textWidth) / 2),
        y: Math.max(1, Math.min(Math.max(2, marginPt / 2), ph - fontSize - 1)),
        size: fontSize,
        font: pageFont,
      });
    }
    chunk.forEach((img) => items.push({ input: img.input, page: pageIdx + 1, ok: true }));
  }

  const bytes = await pdf.save({ useObjectStreams: true });
  await fsp.writeFile(out, bytes);
  return {
    ok: true, output: out, pageCount, pages: pageCount, perPage, pageNumbers,
    pageNumberFormat: pageNumbers ? pageNumberFormat : null,
    size: bytes.length, originalBytes: totalInput, items,
  };
}

export const IMAGE_FORMAT_EXT = FORMAT_EXT;
