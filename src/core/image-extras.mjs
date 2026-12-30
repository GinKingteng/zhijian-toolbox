// 指间轻转 · 图片与 Office 小项（M4.2–M4.5）
// - F06 qrCode：二维码生成（qrcode-generator）/ 识别（jsqr），两库按需动态加载。
// - I14 makeIcoImages：零依赖手写 ICO 容器（ICONDIR + ICONDIRENTRY + PNG 内嵌，Vista+）。
// - I15 applyImageEffects：sharp + SVG 遮罩实现圆角 / 阴影 / 边框 / 格式转换。
// - O08 officeToImages：officeToPdf → 临时目录 → pdfToImages → <原名>-pN.<ext>。
// - O09 officeToTexts：docx 直接解析 word/document.xml；其余经 LibreOffice→PDF→文字层。
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import JSZip from 'jszip';
import { UserError, errorCodeOf } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, extOf, isImage, safeName, uniquePath,
} from './files.mjs';
import { OFFICE_EXTS, officeToPdf } from './office-extra.mjs';
import { pdfToImages } from './pdf-tools.mjs';
import { extractPdfText } from './pdf-extra.mjs';

const OFFICE_EXT_SET = new Set(OFFICE_EXTS);
const IMAGE_INPUT_MESSAGE = '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF / SVG）';
const OFFICE_INPUT_MESSAGE = '只能处理 Word / Excel / PowerPoint 文件（docx / doc / xlsx / xls / pptx / ppt）';

// ---------------------------------------------------------------------------
// 公共小工具
// ---------------------------------------------------------------------------

function assertNotCancelled(opts) {
  if ((opts.signal && opts.signal.aborted) || (typeof opts.isCancelled === 'function' && opts.isCancelled())) {
    throw new UserError('CANCELLED', '已取消');
  }
}

function toBool(value, def = false) {
  if (value === undefined || value === null) return def;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return def;
}

function roundNum(value, def, { min, max, name, integer = true }) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new UserError('INVALID_OPTION', `${name}必须是数字`);
  const v = integer ? Math.round(n) : n;
  if (v < min || v > max) throw new UserError('INVALID_OPTION', `${name}超出范围（${min}–${max}）`);
  return v;
}

async function writeFileAtomic(out, buf) {
  const tmp = `${out}.part-${process.pid}`;
  try {
    await fsp.writeFile(tmp, buf);
    await fsp.rename(tmp, out);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function wrapError(err, fallbackCode, fallbackMessage) {
  if (err instanceof UserError) return err;
  return new UserError(errorCodeOf(err, fallbackCode), String((err && err.message) || err || fallbackMessage));
}

// ---------------------------------------------------------------------------
// F06 二维码
// ---------------------------------------------------------------------------

let qrLibsPromise = null;

async function loadQrLibs() {
  if (!qrLibsPromise) {
    qrLibsPromise = Promise.all([import('qrcode-generator'), import('jsqr')])
      .then(([q, j]) => ({ qrcode: q.default || q.qrcode, jsQR: j.default || j }))
      .catch(() => {
        qrLibsPromise = null;
        throw new UserError('QR_DEPENDENCY_MISSING', '缺少二维码依赖（qrcode-generator / jsqr），请先安装后再使用二维码工具');
      });
  }
  return qrLibsPromise;
}

const QR_SIZES = { min: 64, max: 2048 };
const QR_LEVELS = ['L', 'M', 'Q', 'H'];
const QR_DECODE_NOTE = '仅支持二维码（QR）识别：不支持一维条码（条形码）、单张图片中的多个二维码，以及清晰度过低或过小的图片。';

function parseQrSize(raw) {
  if (raw === undefined || raw === null || raw === '') return 256;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new UserError('INVALID_OPTION', `二维码尺寸必须是数字（${QR_SIZES.min}–${QR_SIZES.max}）`);
  const v = Math.round(n);
  if (v < QR_SIZES.min || v > QR_SIZES.max) {
    throw new UserError('INVALID_OPTION', `二维码尺寸超出范围（${QR_SIZES.min}–${QR_SIZES.max} 像素）`);
  }
  return v;
}

function parseQrLevel(raw) {
  if (raw === undefined || raw === null || raw === '') return 'M';
  const v = String(raw).trim().toUpperCase();
  if (!QR_LEVELS.includes(v)) throw new UserError('INVALID_OPTION', `二维码纠错等级不支持：${raw}（可选 L / M / Q / H）`);
  return v;
}

/** 把 qrcode-generator 的模块矩阵按 size×size 渲染成白底黑块 RGBA（内含 4 模块 quiet zone）。 */
function renderQrMatrix(qr, size) {
  const n = qr.getModuleCount();
  const total = n + 8; // 四周各 4 模块 quiet zone
  const buf = Buffer.alloc(size * size * 4, 0xff); // 白色不透明底
  const dark = Array.from({ length: n }, (_, r) => {
    const row = new Uint8Array(n);
    for (let c = 0; c < n; c += 1) row[c] = qr.isDark(r, c) ? 1 : 0;
    return row;
  });
  const coordMap = new Int16Array(size);
  for (let i = 0; i < size; i += 1) coordMap[i] = Math.floor(((i + 0.5) * total) / size) - 4;
  for (let y = 0; y < size; y += 1) {
    const mr = coordMap[y];
    if (mr < 0 || mr >= n) continue;
    const row = dark[mr];
    const rowOff = y * size * 4;
    for (let x = 0; x < size; x += 1) {
      const mc = coordMap[x];
      if (mc < 0 || mc >= n || !row[mc]) continue;
      const o = rowOff + x * 4;
      buf[o] = 0;
      buf[o + 1] = 0;
      buf[o + 2] = 0;
    }
  }
  return buf;
}

async function generateQr(text, size, level, outDir) {
  const { qrcode } = await loadQrLibs();
  // 默认 stringToBytes 是单字节截断，中文/emoji 会损坏；覆盖为 UTF-8 字节编码。
  qrcode.stringToBytes = (s) => Array.from(Buffer.from(String(s), 'utf8'));
  let qr;
  try {
    qr = qrcode(0, level);
    qr.addData(text, 'Byte');
    qr.make();
  } catch (err) {
    throw new UserError('QR_TOO_LONG', `内容过长，无法生成二维码：请缩短内容或降低纠错等级（${(err && err.message) || err}）`);
  }
  const raw = renderQrMatrix(qr, size);
  const png = await sharp(raw, { raw: { width: size, height: size, channels: 4 } }).png({ compressionLevel: 9 }).toBuffer();
  const out = uniquePath(outDir, 'qrcode', '.png');
  await writeFileAtomic(out, png);
  return {
    ok: true,
    action: 'generate',
    output: out,
    outputs: [out],
    size,
    width: size,
    height: size,
    level,
    text,
    items: [{ input: null, output: out, ok: true, width: size, height: size, size, level, bytes: png.length }],
    failed: 0,
  };
}

async function decodeQrFiles(files, opts, outDir) {
  await assertFiles(files, isImage, '二维码识别只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const { jsQR } = await loadQrLibs();
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    assertNotCancelled(opts);
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'qr-decode' });
    try {
      const { data, info } = await sharp(input, { failOn: 'none' })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
      const found = jsQR(pixels, info.width, info.height);
      if (!found || typeof found.data !== 'string' || found.data === '') {
        throw new UserError('QR_NOT_FOUND', `未在图片中识别到二维码：${path.basename(input)}`);
      }
      const out = uniquePath(outDir, `${baseOf(input)}-qr`, '.txt');
      await fsp.writeFile(out, found.data, 'utf8');
      items.push({ input, output: out, ok: true, text: found.data, bytes: Buffer.byteLength(found.data, 'utf8') });
    } catch (err) {
      const u = wrapError(err, 'QR_NOT_FOUND', '二维码识别失败');
      items.push({ input, ok: false, code: u.code || 'QR_NOT_FOUND', error: u.message || String(err) });
    }
  }
  const okItems = items.filter((x) => x.ok);
  if (!okItems.length) {
    const first = items[0] || {};
    throw new UserError(first.code || 'QR_NOT_FOUND', first.error || '未识别到二维码');
  }
  return {
    ok: true,
    action: 'decode',
    items,
    outputs: okItems.map((x) => x.output),
    failed: items.length - okItems.length,
    notes: [QR_DECODE_NOTE],
  };
}

/**
 * F06 二维码。
 * opts: { action:'generate'|'decode'（默认 generate）, text, size（64–2048 默认 256）, level:'L'|'M'|'Q'|'H'（默认 M）,
 *         outDir, onProgress?, signal?, isCancelled? }
 * generate：不需要文件（files 可为空/省略）；输出 <outDir>/qrcode.png（白底黑块，留 4 模块 quiet zone）。
 * decode：files 为图片；输出 <name>-qr.txt（原文）；无码 → QR_NOT_FOUND；支持多文件（部分失败入 items）。
 * 返回：generate {ok, action, output, outputs, size, width, height, level, text, items, failed}
 *       decode   {ok, action, items, outputs, failed, notes}
 */
export async function qrCode(files, opts = {}) {
  const actionRaw = opts.action === undefined || opts.action === null || opts.action === '' ? 'generate' : String(opts.action).trim().toLowerCase();
  if (!['generate', 'decode'].includes(actionRaw)) {
    throw new UserError('INVALID_OPTION', `不支持的二维码操作：${opts.action}（可选 generate / decode）`);
  }
  const outDir = ensureDir(String(opts.outDir || ''));
  if (actionRaw === 'generate') {
    const text = opts.text === undefined || opts.text === null ? '' : String(opts.text);
    if (!text.trim()) throw new UserError('NO_TEXT', '请输入要生成二维码的内容');
    const size = parseQrSize(opts.size);
    const level = parseQrLevel(opts.level);
    assertNotCancelled(opts);
    if (opts.onProgress) opts.onProgress({ current: 1, total: 1, file: 'qrcode', stage: 'qr-generate' });
    return generateQr(text, size, level, outDir);
  }
  return decodeQrFiles(files, opts, outDir);
}

// ---------------------------------------------------------------------------
// I14 ICO（零依赖手写容器）
// ---------------------------------------------------------------------------

const DEFAULT_ICO_SIZES = '16,32,48,64,128,256';

function parseIcoSizes(raw) {
  const source = raw === undefined || raw === null ? DEFAULT_ICO_SIZES : raw;
  const parts = Array.isArray(source)
    ? source.map((x) => String(x))
    : String(source).split(/[,，;；\s]+/);
  const out = [];
  for (const part of parts) {
    const s = String(part).trim();
    if (!s || !/^\d+$/.test(s)) continue;
    const n = Number(s);
    if (!Number.isInteger(n) || n < 1 || n > 256) continue;
    if (!out.includes(n)) out.push(n);
  }
  if (!out.length) {
    throw new UserError('INVALID_SIZES', 'ICO 尺寸必须包含 1–256 之间的整数，如 16,32,48,64,128,256');
  }
  return out;
}

function parseIcoSquare(raw) {
  if (raw === undefined || raw === null || raw === '') return 'pad';
  const v = String(raw).trim().toLowerCase();
  if (!['pad', 'stretch'].includes(v)) {
    throw new UserError('INVALID_OPTION', `不支持的方形处理方式：${raw}（可选 pad 透明补边 / stretch 直接拉伸）`);
  }
  return v;
}

/** 拼 ICO：ICONDIR(6B) + ICONDIRENTRY(16B × N) + PNG 数据；width/height 字段 0 表示 256。 */
function buildIco(entries) {
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (icon)
  header.writeUInt16LE(count, 4);
  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, o); // width
    dir.writeUInt8(e.size >= 256 ? 0 : e.size, o + 1); // height
    dir.writeUInt8(0, o + 2); // colorCount
    dir.writeUInt8(0, o + 3); // reserved
    dir.writeUInt16LE(1, o + 4); // planes
    dir.writeUInt16LE(32, o + 6); // bitCount
    dir.writeUInt32LE(e.png.length, o + 8); // bytesInRes
    dir.writeUInt32LE(offset, o + 12); // imageOffset
    offset += e.png.length;
  });
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)]);
}

/**
 * I14 图片转 ICO。
 * opts: { sizes（默认 '16,32,48,64,128,256'，逗号/空格分隔，1–256 去重去非法，空→INVALID_SIZES）,
 *         square:'pad'|'stretch'（默认 pad）, outDir, onProgress?, signal?, isCancelled? }
 * 每个输入图输出 <name>.ico。返回 { ok, items:[{input, output, ok, sizes, count, bytes}], outputs, failed }。
 */
export async function makeIcoImages(files, opts = {}) {
  await assertFiles(files, isImage, IMAGE_INPUT_MESSAGE);
  const outDir = ensureDir(String(opts.outDir || ''));
  const sizes = parseIcoSizes(opts.sizes);
  const square = parseIcoSquare(opts.square);
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    assertNotCancelled(opts);
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'image-ico' });
    try {
      const basePng = await sharp(input, { failOn: 'none' }).rotate().ensureAlpha().png().toBuffer();
      const baseMeta = await sharp(basePng).metadata();
      if (!baseMeta.width || !baseMeta.height) {
        throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
      }
      const entries = [];
      for (const size of sizes) {
        assertNotCancelled(opts);
        const png = await sharp(basePng)
          .resize({
            width: size,
            height: size,
            fit: square === 'pad' ? 'contain' : 'fill',
            background: { r: 0, g: 0, b: 0, alpha: 0 },
          })
          .png({ compressionLevel: 9 })
          .toBuffer();
        entries.push({ size, png });
      }
      const ico = buildIco(entries);
      const out = uniquePath(outDir, baseOf(input), '.ico');
      await writeFileAtomic(out, ico);
      items.push({ input, output: out, ok: true, sizes, count: entries.length, bytes: ico.length });
    } catch (err) {
      const u = wrapError(err, 'IMAGE_CORRUPT', `制作 ICO 失败：${path.basename(input)}`);
      items.push({ input, ok: false, code: u.code, error: u.message });
    }
  }
  const okItems = items.filter((x) => x.ok);
  if (!okItems.length) {
    const first = items[0] || {};
    throw new UserError(first.code || 'IMAGE_CORRUPT', first.error || '制作 ICO 失败');
  }
  return { ok: true, items, outputs: okItems.map((x) => x.output), failed: items.length - okItems.length };
}

// ---------------------------------------------------------------------------
// I15 圆角 / 阴影 / 边框
// ---------------------------------------------------------------------------

const EFFECT_FORMATS = { png: 'png', jpeg: 'jpg', jpg: 'jpg', webp: 'webp' };

function parseBorderColor(raw) {
  const v = raw === undefined || raw === null || raw === '' ? '#000000' : String(raw).trim();
  let hex = null;
  const m3 = /^#([0-9a-fA-F]{3})$/.exec(v);
  if (m3) hex = `#${m3[1].split('').map((c) => c + c).join('')}`.toLowerCase();
  const m6 = /^#([0-9a-fA-F]{6})$/.exec(v);
  if (m6) hex = v.toLowerCase();
  if (!hex) throw new UserError('INVALID_OPTION', `边框颜色格式不对：${v}（请用 #RRGGBB，如 #000000）`);
  return hex;
}

function parseEffectOptions(opts) {
  const radius = roundNum(opts.radius, 24, { min: 0, max: 500, name: '圆角半径' });
  const shadow = toBool(opts.shadow, false);
  const shadowBlur = roundNum(opts.shadowBlur, 12, { min: 0, max: 100, name: '阴影模糊' });
  const shadowOpacity = roundNum(opts.shadowOpacity, 30, { min: 0, max: 100, name: '阴影不透明度' });
  const shadowOffsetY = roundNum(opts.shadowOffsetY, 4, { min: 0, max: 200, name: '阴影偏移' });
  const borderWidth = roundNum(opts.borderWidth, 0, { min: 0, max: 100, name: '边框宽度' });
  const borderColor = parseBorderColor(opts.borderColor);
  const rawFormat = opts.format === undefined || opts.format === null || opts.format === '' ? 'png' : String(opts.format).trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(EFFECT_FORMATS, rawFormat)) {
    throw new UserError('INVALID_OPTION', `不支持的输出格式：${opts.format}（可选 png / jpeg / webp）`);
  }
  const format = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
  return {
    radius, shadow, shadowBlur, shadowOpacity, shadowOffsetY, borderWidth, borderColor, format,
  };
}

function roundedMaskSvg(w, h, radius) {
  const rx = Math.max(0, Math.min(radius, Math.floor(w / 2), Math.floor(h / 2)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect x="0" y="0" width="${w}" height="${h}" rx="${rx}" ry="${rx}" fill="#ffffff"/></svg>`;
}

function borderSvg(w, h, borderWidth, radius, color) {
  const bw = borderWidth;
  const innerW = w - bw;
  const innerH = h - bw;
  if (innerW <= 0 || innerH <= 0) return null;
  const outerRx = Math.max(0, Math.min(radius, Math.floor(w / 2), Math.floor(h / 2)));
  const rx = Math.max(0, outerRx - bw / 2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect x="${bw / 2}" y="${bw / 2}" width="${innerW}" height="${innerH}" rx="${rx}" ry="${rx}" fill="none" stroke="${color}" stroke-width="${bw}"/></svg>`;
}

async function applyEffectToImage(input, cfg, outDir) {
  const basePng0 = await sharp(input, { failOn: 'none' }).rotate().ensureAlpha().png().toBuffer();
  const meta0 = await sharp(basePng0).metadata();
  const w = meta0.width;
  const h = meta0.height;
  if (!w || !h) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
  let current = basePng0;

  // 1) 圆角遮罩（dest-in）
  if (cfg.radius > 0) {
    const mask = await sharp(Buffer.from(roundedMaskSvg(w, h, cfg.radius))).png().toBuffer();
    current = await sharp(current).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
  }

  // 2) 边框（SVG stroke 叠加）
  if (cfg.borderWidth > 0) {
    const svg = borderSvg(w, h, cfg.borderWidth, cfg.radius, cfg.borderColor);
    if (svg) {
      const borderPng = await sharp(Buffer.from(svg)).png().toBuffer();
      current = await sharp(current).composite([{ input: borderPng, left: 0, top: 0 }]).png().toBuffer();
    }
  }

  // 3) 阴影：黑色半透明阴影 = 圆角 alpha × opacity，高斯模糊后位移，画布四边扩展 padding。
  let outW = w;
  let outH = h;
  if (cfg.shadow) {
    const pad = cfg.shadowBlur * 2 + cfg.shadowOffsetY + 2;
    outW = w + 2 * pad;
    outH = h + 2 * pad;
    const { data, info } = await sharp(current).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const shadowData = Buffer.alloc(w * h * 4);
    const opacity = Math.max(0, Math.min(100, cfg.shadowOpacity)) / 100;
    for (let i = 0; i < w * h; i += 1) {
      const a = data[i * 4 + 3];
      const o = i * 4;
      shadowData[o] = 0;
      shadowData[o + 1] = 0;
      shadowData[o + 2] = 0;
      shadowData[o + 3] = Math.round(a * opacity);
    }
    let shadowLayer = sharp(shadowData, { raw: { width: info.width, height: info.height, channels: 4 } });
    if (cfg.shadowBlur > 0) shadowLayer = shadowLayer.blur(Math.max(0.3, cfg.shadowBlur / 2));
    const shadowPng = await shadowLayer.png().toBuffer();
    current = await sharp({
      create: { width: outW, height: outH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .composite([
        { input: shadowPng, left: pad, top: pad + cfg.shadowOffsetY },
        { input: current, left: pad, top: pad },
      ])
      .png()
      .toBuffer();
  }

  // 4) 编码输出
  let pipeline = sharp(current);
  if (cfg.format === 'jpeg') pipeline = pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: 90, mozjpeg: true });
  else if (cfg.format === 'webp') pipeline = pipeline.webp({ quality: 90, effort: 4 });
  else pipeline = pipeline.png({ compressionLevel: 9 });
  const buf = await pipeline.toBuffer();
  const out = uniquePath(outDir, baseOf(input), '.' + EFFECT_FORMATS[cfg.format]);
  await writeFileAtomic(out, buf);
  return {
    output: out,
    width: outW,
    height: outH,
    originalWidth: w,
    originalHeight: h,
    bytes: buf.length,
    format: cfg.format,
    options: {
      radius: cfg.radius, shadow: cfg.shadow, borderWidth: cfg.borderWidth, borderColor: cfg.borderColor,
    },
  };
}

/**
 * I15 图片圆角 / 阴影 / 边框 / 格式转换。
 * opts: { radius 24(0–500), shadow false, shadowBlur 12(0–200), shadowOpacity 30(0–100), shadowOffsetY 4(0–200),
 *         borderWidth 0(0–200), borderColor '#000000', format 'png'|'jpeg'|'webp', outDir, onProgress?, signal?, isCancelled? }
 * 返回 { ok, items:[{input, output, ok, width, height, originalWidth, originalHeight, bytes, format, options}], outputs, failed }。
 */
export async function applyImageEffects(files, opts = {}) {
  await assertFiles(files, isImage, IMAGE_INPUT_MESSAGE);
  const outDir = ensureDir(String(opts.outDir || ''));
  const cfg = parseEffectOptions(opts);
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    assertNotCancelled(opts);
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'image-effects' });
    try {
      const r = await applyEffectToImage(input, cfg, outDir);
      items.push({ input, ok: true, ...r });
    } catch (err) {
      const u = wrapError(err, 'IMAGE_CORRUPT', `图片处理失败：${path.basename(input)}`);
      items.push({ input, ok: false, code: u.code, error: u.message });
    }
  }
  const okItems = items.filter((x) => x.ok);
  if (!okItems.length) {
    const first = items[0] || {};
    throw new UserError(first.code || 'IMAGE_CORRUPT', first.error || '图片处理失败');
  }
  return { ok: true, items, outputs: okItems.map((x) => x.output), failed: items.length - okItems.length };
}

// ---------------------------------------------------------------------------
// O08 Office → 图片
// ---------------------------------------------------------------------------

async function officeToImagesImpl(files, opts, outDir) {
  const rawFormat = opts.format === undefined || opts.format === null || opts.format === '' ? 'png' : String(opts.format).trim().toLowerCase();
  if (!['png', 'jpeg', 'jpg'].includes(rawFormat)) {
    throw new UserError('INVALID_FORMAT', `不支持的图片格式：${opts.format}（可选 png / jpeg）`);
  }
  const format = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
  const ext = format === 'jpeg' ? 'jpg' : 'png';
  let dpi = 150;
  if (opts.dpi !== undefined && opts.dpi !== null && opts.dpi !== '') {
    const n = Number(opts.dpi);
    if (!Number.isFinite(n) || n <= 0) throw new UserError('INVALID_OPTION', 'dpi 必须是正数');
    dpi = n;
  }
  let work = null;
  try {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-office-img-'));
    const pdfDir = path.join(work, 'pdf');
    await fsp.mkdir(pdfDir, { recursive: true });
    // 无 LibreOffice 组件时 officeToPdf 直接抛 UserError('COMPONENT_MISSING')，原样透传。
    let pdfRes;
    try {
      pdfRes = await officeToPdf(files, {
        outDir: pdfDir,
        timeoutMs: opts.timeoutMs,
        password: opts.password,
        onProgress: opts.onProgress
          ? (p) => opts.onProgress({ ...p, stage: 'office-to-image' })
          : undefined,
      });
    } catch (err) {
      throw wrapError(err, 'CONVERT_FAILED', 'Office 转 PDF 失败');
    }
    const items = [];
    for (let i = 0; i < files.length; i += 1) {
      const input = files[i];
      assertNotCancelled(opts);
      const pdfItem = pdfRes.items[i];
      if (!pdfItem || !pdfItem.ok) {
        items.push({
          input,
          ok: false,
          code: (pdfItem && pdfItem.code) || 'CONVERT_FAILED',
          error: (pdfItem && pdfItem.error) || `Office 转 PDF 失败：${path.basename(input)}`,
        });
        continue;
      }
      try {
        const imgDir = await fsp.mkdtemp(path.join(work, 'img-'));
        const res = await pdfToImages(pdfItem.output, {
          outDir: imgDir,
          format,
          dpi,
          quality: opts.quality,
          password: opts.password,
          signal: opts.signal,
          isCancelled: opts.isCancelled,
          onProgress: opts.onProgress
            ? (p) => opts.onProgress({ ...p, stage: 'office-to-image' })
            : undefined,
        });
        const base = safeName(baseOf(input), 'file');
        const outputs = [];
        for (const img of res.images) {
          const out = uniquePath(outDir, `${base}-p${img.page}`, `.${ext}`);
          await fsp.copyFile(img.output, out);
          const size = (await fsp.stat(out)).size;
          outputs.push({ output: out, page: img.page, bytes: size });
        }
        items.push({
          input, ok: true, outputs, pages: outputs.length, format, dpi: res.dpi || dpi,
          paths: outputs.map((x) => x.output),
        });
      } catch (err) {
        const u = wrapError(err, 'CONVERT_FAILED', `Office 转图片失败：${path.basename(input)}`);
        items.push({ input, ok: false, code: u.code, error: u.message });
      }
    }
    const okItems = items.filter((x) => x.ok);
    if (!okItems.length) {
      const first = items[0] || {};
      throw new UserError(first.code || 'CONVERT_FAILED', first.error || 'Office 转图片失败');
    }
    return {
      ok: true,
      items,
      outputs: okItems.flatMap((x) => x.outputs.map((o) => o.output)),
      failed: items.length - okItems.length,
      format,
      dpi,
    };
  } finally {
    if (work) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * O08 Office 转图片（经 officeToPdf → pdfToImages）。
 * opts: { format:'png'|'jpeg'（默认 png）, dpi 150, outDir, timeoutMs?, quality?, password?,
 *         onProgress?, signal?, isCancelled? }
 * 输出 <outDir>/<原名>-pN.<ext>（N 为页码，1 起；多文件同名时 uniquePath 加序号）。
 * 返回 { ok, items:[{input, ok, outputs:[{output, page, bytes}], pages, format, dpi} | 失败项], outputs, failed, format, dpi }。
 * 无 LibreOffice 组件 → 透传 officeToPdf 的 UserError('COMPONENT_MISSING')。
 */
export async function officeToImages(files, opts = {}) {
  await assertFiles(
    files,
    (f) => OFFICE_EXT_SET.has(extOf(f)),
    `Office 转图片${OFFICE_INPUT_MESSAGE}`,
  );
  const outDir = ensureDir(String(opts.outDir || ''));
  return officeToImagesImpl(files, opts, outDir);
}

// ---------------------------------------------------------------------------
// O09 Office → 文本
// ---------------------------------------------------------------------------

function decodeXmlEntities(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e === 'amp') return '&';
    if (e === 'lt') return '<';
    if (e === 'gt') return '>';
    if (e === 'quot') return '"';
    if (e === 'apos') return "'";
    if (e[1] === 'x' || e[1] === 'X') {
      const code = parseInt(e.slice(2), 16);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    const code = parseInt(e.slice(1), 10);
    try { return String.fromCodePoint(code); } catch { return m; }
  });
}

/**
 * 解析 word/document.xml → 纯文本。
 * 段落 w:p → 一行；w:t 文本；w:tab → \t；w:br/w:cr → 换行；
 * 表格 w:tbl → w:tr（一行）→ w:tc：tabular=true 用 \t 连接，false 每格一行。
 * 忽略图片（w:drawing/w:pict）、公式（m:oMath）、批注引用与域代码（w:instrText）。
 */
function parseDocxXmlToLines(xml, tabular) {
  const lines = [];
  let tableDepth = 0;
  let row = null;
  let cell = null;
  let para = '';
  let inText = false;
  const re = /<\/([A-Za-z0-9_:.-]+)\s*>|<([A-Za-z0-9_:.-]+)((?:"[^"]*"|'[^']*'|[^'">])*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    if (m[5] !== undefined) {
      if (inText) {
        const t = decodeXmlEntities(m[5]);
        if (cell !== null) cell += t; else para += t;
      }
      continue;
    }
    if (m[1] !== undefined) {
      const name = m[1];
      if (name === 'w:t') {
        inText = false;
      } else if (name === 'w:tc') {
        if (row !== null) row.push(cell === null ? '' : cell);
        cell = null;
      } else if (name === 'w:tr') {
        if (row !== null && tableDepth > 0) {
          lines.push(row.join(tabular ? '\t' : '\n'));
        }
        row = null;
      } else if (name === 'w:p') {
        if (cell === null && tableDepth === 0) {
          if (para !== '') lines.push(para);
          para = '';
        }
      } else if (name === 'w:tbl') {
        tableDepth = Math.max(0, tableDepth - 1);
      }
      continue;
    }
    const name = m[2];
    const selfClosing = m[4] === '/';
    if (name === 'w:t') {
      if (!selfClosing) inText = true;
    } else if (name === 'w:tab') {
      if (cell !== null) cell += '\t'; else para += '\t';
    } else if (name === 'w:br' || name === 'w:cr') {
      if (cell !== null) cell += '\n'; else para += '\n';
    } else if (name === 'w:p') {
      if (cell !== null) {
        if (cell !== '') cell += '\n';
      } else if (tableDepth === 0) {
        para = '';
      }
    } else if (name === 'w:tbl') {
      if (!selfClosing) tableDepth += 1;
    } else if (name === 'w:tr') {
      row = [];
    } else if (name === 'w:tc') {
      cell = '';
    }
  }
  return lines;
}

async function docxToText(file, { tabular }) {
  let zip;
  try {
    zip = await JSZip.loadAsync(await fsp.readFile(file), { checkCRC32: true });
  } catch {
    throw new UserError('OFFICE_CORRUPT', `无法读取 .docx 文件（文件损坏、被加密或不是有效的 Word 文档）：${path.basename(file)}`);
  }
  const docPart = zip.file('word/document.xml');
  if (!docPart) throw new UserError('OFFICE_CORRUPT', `这不是有效的 .docx 文件：${path.basename(file)}`);
  const xml = await docPart.async('string');
  const lines = parseDocxXmlToLines(xml, tabular);
  const text = lines.join('\n');
  if (!text.trim()) throw new UserError('NO_TEXT', `这个 Word 文档没有可提取的文字：${path.basename(file)}`);
  return text.endsWith('\n') ? text : `${text}\n`;
}

/**
 * O09 Office 转文本。
 * opts: { tabular true（表格单元格用 \t 连接；false 每格一行）, outDir, timeoutMs?, password?,
 *         onProgress?, signal?, isCancelled? }
 * - .docx 直接解析 word/document.xml（忽略图片/公式/批注，notes 说明）；
 * - 其余经 LibreOffice→PDF→文字层（extractPdfText）；无组件 → COMPONENT_MISSING。
 * 输出 <outDir>/<原名>.txt（UTF-8）。返回 { ok, items:[{input, output, ok, chars, bytes} | 失败项], outputs, failed, notes }。
 * 全部失败时抛首个错误（保留其 code）。
 */
export async function officeToTexts(files, opts = {}) {
  await assertFiles(
    files,
    (f) => OFFICE_EXT_SET.has(extOf(f)),
    `Office 转文本${OFFICE_INPUT_MESSAGE}`,
  );
  const outDir = ensureDir(String(opts.outDir || ''));
  const tabular = toBool(opts.tabular, true);
  const items = [];
  let work = null;
  try {
    work = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-office-txt-'));
    for (let i = 0; i < files.length; i += 1) {
      const input = files[i];
      assertNotCancelled(opts);
      if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(input), stage: 'office-to-text' });
      try {
        let text;
        if (extOf(input) === '.docx') {
          text = await docxToText(input, { tabular });
        } else {
          const pdfDir = await fsp.mkdtemp(path.join(work, 'pdf-'));
          const pdfRes = await officeToPdf([input], {
            outDir: pdfDir,
            timeoutMs: opts.timeoutMs,
            password: opts.password,
          });
          const pdfItem = pdfRes.items[0];
          if (!pdfItem || !pdfItem.ok) {
            throw new UserError(
              (pdfItem && pdfItem.code) || 'CONVERT_FAILED',
              (pdfItem && pdfItem.error) || `Office 转 PDF 失败：${path.basename(input)}`,
            );
          }
          const txtDir = await fsp.mkdtemp(path.join(work, 'txt-'));
          let res;
          try {
            res = await extractPdfText(pdfItem.output, {
              outDir: txtDir,
              merge: true,
              password: opts.password,
              signal: opts.signal,
              isCancelled: opts.isCancelled,
            });
          } catch (err) {
            throw wrapError(err, 'CONVERT_FAILED', `提取文字失败：${path.basename(input)}`);
          }
          text = await fsp.readFile(res.output, 'utf8');
          if (!text.trim()) throw new UserError('NO_TEXT', `这个文件没有可提取的文字：${path.basename(input)}`);
        }
        const out = uniquePath(outDir, baseOf(input), '.txt');
        await writeFileAtomic(out, Buffer.from(text, 'utf8'));
        items.push({
          input, output: out, ok: true, chars: text.length, bytes: Buffer.byteLength(text, 'utf8'),
        });
      } catch (err) {
        const u = wrapError(err, 'CONVERT_FAILED', `Office 转文本失败：${path.basename(input)}`);
        items.push({ input, ok: false, code: u.code, error: u.message });
      }
    }
  } finally {
    if (work) await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
  }
  const okItems = items.filter((x) => x.ok);
  if (!okItems.length) {
    const first = items[0] || {};
    throw new UserError(first.code || 'CONVERT_FAILED', first.error || 'Office 转文本失败');
  }
  return {
    ok: true,
    items,
    outputs: okItems.map((x) => x.output),
    failed: items.length - okItems.length,
    notes: [
      'Word（.docx）直接解析正文：图片、公式与批注不会写入文本；表格在 tabular=true 时用制表符连接单元格，false 时每格一行。',
      '其余格式经 LibreOffice 转为 PDF 后提取文字层：排版与表格列顺序可能有偏差；扫描件无文字层时会报错。',
    ],
  };
}
