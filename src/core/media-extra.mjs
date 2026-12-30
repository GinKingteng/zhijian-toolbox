// 指间轻转 · 图片/文件增强工具核心（I03–I08、I11、I12、F01）
//
// 统一约定（与 image-tools.mjs / files.mjs 一致）：
//   - 导出函数签名均为 async (files, opts) => { ok: true, items, warnings?, output? }
//   - files: 输入文件路径数组；opts.outDir 必填（batchRenameFiles 的 dryRun / inPlace 例外）
//   - 单项失败记入 items[].ok=false（带 code / error），全部失败时抛 UserError
//   - 不覆盖原文件：输出路径若与输入或已有输出冲突，用 uniquePath 的 -2 / -3 后缀
//   - opts.onProgress({ current, total, file, stage })，stage 形如 'image-resize'
//   - 所有面向用户的报错文案为中文，错误码通过 UserError(code, message) 携带
//
// 使用：sharp 负责解码/编码/几何变换，@napi-rs/canvas 负责中文文字渲染与矩形遮罩。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { UserError, errorCodeOf } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, isImage, naturalCompare, safeName, uniqueDir, uniquePath,
} from './files.mjs';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const IMAGE_FORMATS = ['jpeg', 'png', 'webp'];
const FORMAT_EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif' };
const MAX_DIMENSION = 30000;
const MAX_MULTI_STEP = 8;
const MAX_GIF_FRAMES = 300;
const MAX_SHAPES = 200;
const MAX_STITCH_PIXELS = 200_000_000;

/** 宽容的布尔解析：undefined/null/'' 取默认值，'true'/'1'/'yes'/'on' 为真，'false'/'0'/'no'/'off' 为假。 */
function toBool(value, def = false) {
  if (value === undefined || value === null || value === '') return def;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return Boolean(value);
}

/** 取数字：空串/null/undefined → undefined；无法解析返回 NaN（交给调用方报错）。 */
function numOf(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const s = String(value).trim();
  if (!s) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function normFormatName(v) {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'jpg' ? 'jpeg' : s;
}

/** 解析输出格式：空 → def；'keep' 仅当 allowKeep；否则必须在 allowed 列表内。 */
function parseFormat(value, { def = 'keep', allowKeep = true, allowed = IMAGE_FORMATS, label = '输出格式' } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') return def;
  const f = normFormatName(value);
  if (f === 'keep' && allowKeep) return 'keep';
  if (allowed.includes(f)) return f;
  const choices = [...(allowKeep ? ['keep'] : []), ...allowed].map((x) => (x === 'jpeg' ? 'jpeg' : x));
  throw new UserError('INVALID_FORMAT', `不支持的${label}：${value}（可选：${choices.join(' / ')}）`);
}

/** 解析像素尺寸：必须是 1–30000 的有限数（四舍五入到整数）。 */
function parseDimension(value, label) {
  const n = numOf(value);
  if (n === undefined) return undefined;
  if (!Number.isFinite(n) || n < 1) throw new UserError('INVALID_SIZE', `${label}必须是大于 0 的像素数`);
  const r = Math.round(n);
  if (r < 1) throw new UserError('INVALID_SIZE', `${label}必须是大于 0 的像素数`);
  if (r > MAX_DIMENSION) throw new UserError('INVALID_SIZE', `${label}不能超过 ${MAX_DIMENSION} 像素`);
  return r;
}

function parseQuality(value, def = 90) {
  const n = numOf(value);
  if (n === undefined) return def;
  if (!Number.isFinite(n) || n < 1 || n > 100) throw new UserError('INVALID_QUALITY', '画质必须在 1 到 100 之间');
  return Math.round(n);
}

function parseOpacity(value, def = 1) {
  const n = numOf(value);
  if (n === undefined) return def;
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new UserError('INVALID_OPACITY', '不透明度必须在 0 到 1 之间');
  return n;
}

function parseIntOpt(value, def, label) {
  const n = numOf(value);
  if (n === undefined) return def;
  if (!Number.isFinite(n) || !Number.isInteger(n)) throw new UserError('INVALID_NUMBER', `${label}必须是整数`);
  return n;
}

/**
 * 长度写法：像素数（数字或 '120'/'120px'）或百分比字符串（'10%'）。
 * 返回 { px } 或 { percent }；空值返回 undefined；语法错误抛 UserError(code)。
 */
function parseLengthSpec(value, label, code = 'INVALID_CROP') {
  if (value === undefined || value === null || String(value).trim() === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new UserError(code, `${label}不是有效数字`);
    return { px: value };
  }
  const s = String(value).trim();
  const m = /^(-?\d+(?:\.\d+)?)\s*(%|px)?$/i.exec(s);
  if (!m) throw new UserError(code, `${label}格式不对：${value}（请填像素数或如 10%）`);
  const n = Number(m[1]);
  if (!Number.isFinite(n)) throw new UserError(code, `${label}不是有效数字`);
  if (m[2] === '%') return { percent: n };
  return { px: n };
}

function resolveLengthValue(spec, total) {
  if (!spec) return 0;
  const v = spec.percent !== undefined ? (total * spec.percent) / 100 : spec.px;
  return Math.round(v);
}

/** 输出目录校验：必填，创建失败转成中文 UserError。返回 trim 后的目录。 */
function requireOutDir(opts) {
  const dir = typeof opts.outDir === 'string' ? opts.outDir.trim() : '';
  if (!dir) throw new UserError('OUT_DIR_REQUIRED', '请先选择输出目录');
  try {
    ensureDir(dir);
  } catch (err) {
    throw new UserError('OUT_DIR_ERROR', `无法创建输出目录：${dir}（${err.code || err.message}）`);
  }
  return dir;
}

/**
 * 生成不会覆盖输入文件、也不与本次已分配输出重名的路径。
 * 先用 files.mjs 的 uniquePath（磁盘上已存在则追加 -2/-3…），再避开 blocked（输入文件）与已分配集合。
 */
function availablePath(dir, base, ext, blocked = new Set()) {
  let candidate = uniquePath(dir, base, ext);
  if (!blocked.has(path.resolve(candidate))) return candidate;
  const cleanBase = safeName(base, 'output');
  const cleanExt = ext.startsWith('.') ? ext : '.' + ext;
  let i = 2;
  do {
    candidate = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的输出文件名');
  } while (fs.existsSync(candidate) || blocked.has(path.resolve(candidate)));
  return candidate;
}

function makeProgress(onProgress) {
  if (typeof onProgress !== 'function') return () => {};
  return (current, total, file, stage) => {
    try {
      onProgress({ current, total, file, stage });
    } catch {
      // 进度回调的异常不应影响主流程
    }
  };
}

/**
 * 逐文件执行，统一捕获单项错误。
 * handler(input) 返回要并入 item 的字段（可含 output / width 等）。
 * 全部失败时抛第一项的 UserError；部分失败时在 warnings 里给出提示。
 */
async function runFiles(files, opts, stage, errPrefix, handler) {
  const blocked = new Set(files.map((f) => path.resolve(f)));
  const report = makeProgress(opts.onProgress);
  const items = [];
  const warnings = [];
  let firstError = null;
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    report(i + 1, files.length, input, stage);
    try {
      const extra = await handler(input, { blocked, index: i });
      items.push({ input, ok: true, ...extra });
    } catch (err) {
      const code = errorCodeOf(err, 'UNKNOWN');
      const message = (err && err.message) || String(err);
      items.push({ input, ok: false, code, error: message });
      if (!firstError) firstError = err instanceof UserError ? err : new UserError(code, message);
    }
  }
  const failed = items.filter((it) => !it.ok);
  if (failed.length === files.length) throw firstError;
  if (failed.length > 0) warnings.push(`已跳过 ${failed.length} 个失败项：${failed.map((f) => `${path.basename(f.input)}（${f.error}）`).join('；')}`);
  const result = { ok: true, items, failed: failed.length };
  if (warnings.length) result.warnings = warnings;
  return result;
}

// ---------------------------------------------------------------------------
// 图片元数据、朝向与编码
// ---------------------------------------------------------------------------

function orientedSize(meta, { frame = false } = {}) {
  const pages = Number(meta.pages) || 1;
  let h = Number(meta.height) || 0;
  // 仅 animated:true 读取时 meta.height 才是全部帧的总高；此时用 pageHeight 取单帧高。
  // 非 animated 读取时 height 已是单帧高，不能再除。
  if (frame && pages > 1) {
    const ph = Number(meta.pageHeight) || 0;
    if (ph > 0) h = ph;
  }
  const orientation = Number(meta.orientation) || 1;
  const swapped = orientation >= 5 && orientation <= 8;
  return { width: swapped ? h : meta.width, height: swapped ? meta.width : h };
}

/** 输出格式：显式 format 优先；keep 时 jpeg/png/webp 原样，其余带 alpha 用 png，否则 jpeg。 */
function effectiveFormat(meta, format) {
  if (format && format !== 'keep') return format;
  if (IMAGE_FORMATS.includes(meta.format)) return meta.format;
  return meta.hasAlpha ? 'png' : 'jpeg';
}

/** 按目标格式编码。无 alpha 的图输出 jpeg 时 flatten 到白底，避免透明区域变黑。 */
function encodeWith(pipeline, format, quality = 90) {
  if (format === 'jpeg') return pipeline.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
  if (format === 'webp') return pipeline.webp({ quality, effort: 4 });
  return pipeline.png({ compressionLevel: 9 });
}

// ---------------------------------------------------------------------------
// 颜色与字体（canvas）
// ---------------------------------------------------------------------------

let colorCtx = null;

function normalizeColor(value, fallback) {
  const c = value === undefined || value === null || String(value).trim() === '' ? fallback : String(value).trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c)) return c;
  if (c.length > 64) throw new UserError('INVALID_COLOR', `颜色格式不对：${String(c).slice(0, 24)}…`);
  if (!colorCtx) colorCtx = createCanvas(1, 1).getContext('2d');
  // 连续用两个哨兵色试探：合法颜色会把 fillStyle 归一化成同一个值，非法颜色则保持哨兵不变。
  colorCtx.fillStyle = '#123457';
  colorCtx.fillStyle = c;
  const a = colorCtx.fillStyle.toLowerCase();
  colorCtx.fillStyle = '#654321';
  colorCtx.fillStyle = c;
  const b = colorCtx.fillStyle.toLowerCase();
  if (a === '#123457' && b === '#654321') throw new UserError('INVALID_COLOR', `颜色格式不对：${c}`);
  return c;
}

// 常见中文字体（按平台），系统已安装的直接用，无需注册文件。
const PREFERRED_CJK_FONTS = [
  'PingFang SC', 'Hiragino Sans GB', 'Heiti SC', 'Heiti TC', 'STHeiti', 'Songti SC', 'STSong',
  'Microsoft YaHei', 'SimHei', 'DengXian', 'SimSun',
  'Noto Sans CJK SC', 'Noto Sans SC', 'Noto Serif CJK SC', 'Source Han Sans SC', 'Source Han Sans CN',
  'WenQuanYi Micro Hei', 'WenQuanYi Zen Hei', 'Droid Sans Fallback', 'Arial Unicode MS',
];
const FONT_FILES = {
  darwin: [
    '/System/Library/Fonts/PingFang.ttc',
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    '/System/Library/Fonts/STHeiti Light.ttc',
    '/System/Library/Fonts/Supplemental/Songti.ttc',
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
    '/Library/Fonts/Arial Unicode.ttf',
  ],
  win32: [
    'C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/msyhbd.ttc', 'C:/Windows/Fonts/simhei.ttf',
    'C:/Windows/Fonts/simsun.ttc', 'C:/Windows/Fonts/Deng.ttf', 'C:/Windows/Fonts/simkai.ttf',
  ],
  linux: [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
    '/usr/share/fonts/wenquanyi/wqy-microhei/wqy-microhei.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    '/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf',
  ],
};

let fontCache = null;

/** 返回渲染用字体栈：优先系统里真实存在的中文字体，其次尝试注册已知字体文件。 */
function fontStack() {
  if (fontCache) return fontCache;
  const found = [];
  let allFamilies = [];
  try {
    allFamilies = GlobalFonts.families.map((f) => f.family);
  } catch {
    allFamilies = [];
  }
  const available = new Set(allFamilies);
  for (const family of PREFERRED_CJK_FONTS) {
    if (available.has(family)) found.push(family);
  }
  let cjk = found.length > 0;
  if (!cjk) {
    const files = FONT_FILES[process.platform] || FONT_FILES.linux;
    for (const file of files) {
      try {
        if (!fs.existsSync(file)) continue;
        if (GlobalFonts.registerFromPath(file, 'Zhijian CJK')) {
          found.push('Zhijian CJK');
          cjk = true;
          break;
        }
      } catch {
        // 单个字体注册失败就换下一个候选
      }
    }
  }
  const css = found.length > 0
    ? `${found.map((f) => `"${f}"`).join(', ')}, sans-serif`
    : 'sans-serif';
  fontCache = { cjk, css };
  return fontCache;
}

/** 逐字符折行（中英文都适用；maxWidth<=0 表示不折行，仅按 \n 分段）。 */
function wrapLines(ctx, text, maxWidth) {
  const paragraphs = String(text).split(/\r?\n/);
  if (!maxWidth || maxWidth <= 0) return paragraphs;
  const lines = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    let line = '';
    for (const ch of para) {
      const test = line + ch;
      if (line && ctx.measureText(test).width > maxWidth) {
        lines.push(line);
        line = ch;
      } else {
        line = test;
      }
    }
    lines.push(line);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// 改尺寸（I03）
// ---------------------------------------------------------------------------

function normalizeResizeSpec(raw, { defMode = 'fit', allowPercentAuto = false } = {}) {
  let mode = raw.mode === undefined || raw.mode === null || String(raw.mode).trim() === ''
    ? defMode
    : String(raw.mode).trim().toLowerCase();
  const percentVal = numOf(raw.percent);
  if (allowPercentAuto && mode === defMode && percentVal !== undefined && numOf(raw.width) === undefined && numOf(raw.height) === undefined) {
    mode = 'percent';
  }
  if (!['fit', 'fill', 'stretch', 'percent'].includes(mode)) {
    throw new UserError('INVALID_MODE', `不支持的改尺寸方式：${raw.mode}（可选：fit 适应 / fill 铺满裁剪 / stretch 拉伸 / percent 按百分比）`);
  }
  const allowEnlarge = toBool(raw.allowEnlarge);
  const width = parseDimension(raw.width, '宽度');
  const height = parseDimension(raw.height, '高度');
  let percent;
  if (mode === 'percent') {
    if (percentVal === undefined || !Number.isFinite(percentVal) || percentVal <= 0 || percentVal > 1000) {
      throw new UserError('INVALID_SIZE', '缩放百分比必须在 0 到 1000 之间');
    }
    if (percentVal > 100 && !allowEnlarge) {
      throw new UserError('INVALID_SIZE', '当前未允许放大，缩放百分比不能超过 100%');
    }
    percent = percentVal;
  } else {
    if (width === undefined && height === undefined) throw new UserError('INVALID_SIZE', '请至少填写宽度或高度');
    if ((mode === 'fill' || mode === 'stretch') && (width === undefined || height === undefined)) {
      throw new UserError('INVALID_SIZE', mode === 'fill' ? '铺满裁剪（fill）需要同时填写宽度和高度' : '拉伸（stretch）需要同时填写宽度和高度');
    }
  }
  return { mode, width, height, percent, allowEnlarge };
}

/** 把尺寸策略应用到 sharp 管线上。dims 是管线当前图片（已按 EXIF 摆正）的宽高。 */
function applyResize(pipeline, spec, dims) {
  const { mode, width, height, percent, allowEnlarge } = spec;
  if (mode === 'percent') {
    const w = Math.max(1, Math.round((dims.width * percent) / 100));
    const h = Math.max(1, Math.round((dims.height * percent) / 100));
    return pipeline.resize({ width: w, height: h, fit: 'fill' });
  }
  if (mode === 'fit') {
    return pipeline.resize({ width, height, fit: 'inside', withoutEnlargement: !allowEnlarge });
  }
  if (mode === 'stretch') {
    // 不允许放大时，宽高各自钳制到原尺寸，目标尺寸的部分方向仍会拉伸
    const w = allowEnlarge ? width : Math.min(width, dims.width);
    const h = allowEnlarge ? height : Math.min(height, dims.height);
    return pipeline.resize({ width: w, height: h, fit: 'fill' });
  }
  // fill：cover 裁剪到目标宽高比，输出恰好是 width×height。
  if (allowEnlarge) {
    return pipeline.resize({ width, height, fit: 'cover', position: 'centre' });
  }
  // 不允许放大：不放大像素，只在原图上居中裁出一块目标比例的矩形
  const ar = width / height;
  let w;
  let h;
  if (dims.width / dims.height > ar) {
    h = dims.height;
    w = Math.max(1, Math.round(dims.height * ar));
  } else {
    w = dims.width;
    h = Math.max(1, Math.round(dims.width / ar));
  }
  if (w >= dims.width && h >= dims.height) return pipeline;
  const left = Math.max(0, Math.round((dims.width - w) / 2));
  const top = Math.max(0, Math.round((dims.height - h) / 2));
  return pipeline.extract({ left, top, width: w, height: h });
}

export async function resizeImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const spec = normalizeResizeSpec(opts, { defMode: 'fit' });
  const format = parseFormat(opts.format, { def: 'keep' });
  const quality = parseQuality(opts.quality);
  return runFiles(files, opts, 'image-resize', '改尺寸失败', async (input, { blocked }) => {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const dims = orientedSize(meta);
    const fmt = effectiveFormat(meta, format);
    let pipeline = sharp(input, { failOn: 'none' }).rotate();
    pipeline = applyResize(pipeline, spec, dims);
    pipeline = encodeWith(pipeline, fmt, quality);
    const out = availablePath(outDir, baseOf(input), FORMAT_EXT[fmt], blocked);
    blocked.add(path.resolve(out));
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    await fsp.writeFile(out, data);
    return {
      output: out, format: fmt, width: info.width, height: info.height,
      originalWidth: dims.width, originalHeight: dims.height, outputBytes: data.length,
    };
  });
}

// ---------------------------------------------------------------------------
// 裁剪与旋转（I04）
// ---------------------------------------------------------------------------

function parseCropSpecs(source) {
  const out = {};
  for (const key of ['left', 'top', 'right', 'bottom']) {
    const label = { left: '左边距', top: '上边距', right: '右边距', bottom: '下边距' }[key];
    const spec = parseLengthSpec(source[key], label, 'INVALID_CROP');
    if (!spec) {
      out[key] = null;
      continue;
    }
    if (spec.percent !== undefined) {
      if (!(spec.percent >= 0 && spec.percent <= 100)) throw new UserError('INVALID_CROP', `${label}必须在 0% 到 100% 之间`);
    } else if (!(spec.px >= 0)) {
      throw new UserError('INVALID_CROP', '裁剪边距不能为负数');
    }
    out[key] = spec;
  }
  return out;
}

/**
 * 把边距（像素或百分比）换算成 sharp extract 的矩形。
 * 语义：left/top/right/bottom 是“从该边裁掉的边距”；全部为 0 时返回 null（不裁剪）。
 */
function cropRectFor(specs, width, height) {
  const left = resolveLengthValue(specs.left, width);
  const right = resolveLengthValue(specs.right, width);
  const top = resolveLengthValue(specs.top, height);
  const bottom = resolveLengthValue(specs.bottom, height);
  if (!left && !right && !top && !bottom) return null;
  const cw = width - left - right;
  const ch = height - top - bottom;
  if (cw <= 0 || ch <= 0) throw new UserError('INVALID_CROP', '裁剪范围超出图片尺寸，裁剪后没有剩余画面');
  if (cw < 16 || ch < 16) throw new UserError('CROP_TOO_SMALL', `裁剪范围太小（${cw}×${ch} 像素），至少保留 16×16 像素`);
  return { left, top, width: cw, height: ch };
}

function parseRotation(value, label = '旋转角度', { required = false, def = 0 } = {}) {
  const n = numOf(value);
  if (n === undefined) {
    if (required) throw new UserError('INVALID_ROTATE', `${label}不能为空`);
    return def;
  }
  if (!Number.isFinite(n) || Math.abs(n % 90) > 1e-9) {
    throw new UserError('INVALID_ROTATE', `${label}只支持 0 / 90 / 180 / 270 度`);
  }
  return ((Math.round(n) % 360) + 360) % 360;
}

export async function cropRotateImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const format = parseFormat(opts.format, { def: 'keep' });
  const quality = parseQuality(opts.quality);
  const rotate = parseRotation(opts.rotate);
  const flipH = toBool(opts.flipH);
  const flipV = toBool(opts.flipV);
  const cropSpecs = parseCropSpecs(opts);
  return runFiles(files, opts, 'image-crop-rotate', '裁剪旋转失败', async (input, { blocked }) => {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const dims = orientedSize(meta);
    const fmt = effectiveFormat(meta, format);
    const rect = cropRectFor(cropSpecs, dims.width, dims.height);
    // 1) 自动按 EXIF 摆正，再在摆正后的坐标系里裁剪
    let stage = sharp(input, { failOn: 'none' }).rotate();
    if (rect) stage = stage.extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    // 2) 旋转；若同时有翻转，sharp 的管线会先翻转再旋转，这里分段处理保证“先旋转、后翻转”
    let pipeline;
    if (rotate && (flipH || flipV)) {
      const rotated = await stage.rotate(rotate).png().toBuffer();
      pipeline = sharp(rotated);
    } else {
      pipeline = stage;
      if (rotate) pipeline = pipeline.rotate(rotate);
    }
    if (flipH) pipeline = pipeline.flop();
    if (flipV) pipeline = pipeline.flip();
    pipeline = encodeWith(pipeline, fmt, quality);
    const out = availablePath(outDir, baseOf(input), FORMAT_EXT[fmt], blocked);
    blocked.add(path.resolve(out));
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    await fsp.writeFile(out, data);
    return {
      output: out, format: fmt, width: info.width, height: info.height,
      originalWidth: dims.width, originalHeight: dims.height, outputBytes: data.length,
      rotate, flipH, flipV, cropped: rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null,
    };
  });
}

// ---------------------------------------------------------------------------
// 水印（I05）
// ---------------------------------------------------------------------------

const WATERMARK_POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center'];

function normalizeWatermarkOpts(source) {
  const text = source.text === undefined || source.text === null ? '' : String(source.text);
  const imagePath = source.imagePath === undefined || source.imagePath === null || String(source.imagePath).trim() === ''
    ? ''
    : String(source.imagePath).trim();
  if (!text.trim() && !imagePath) throw new UserError('MISSING_WATERMARK', '请填写水印文字或选择水印图片');
  const posRaw = source.position === undefined || source.position === null || String(source.position).trim() === ''
    ? 'bottom-right'
    : String(source.position).trim().toLowerCase();
  if (!WATERMARK_POSITIONS.includes(posRaw)) {
    throw new UserError('INVALID_POSITION', `不支持的水印位置：${source.position}（可选：top-left / top-right / bottom-left / bottom-right / center）`);
  }
  const opacity = parseOpacity(source.opacity, 0.5);
  let fontSize = null;
  if (source.fontSize !== undefined && source.fontSize !== null && String(source.fontSize).trim() !== '') {
    const n = numOf(source.fontSize);
    if (!Number.isFinite(n) || n < 6 || n > 5000) throw new UserError('INVALID_FONT_SIZE', '水印字号必须在 6 到 5000 之间');
    fontSize = Math.round(n);
  }
  // 水印边距占短边百分比（默认 3）与图片水印宽度占短边百分比（默认 20）
  let marginPct = 3;
  if (source.marginPct !== undefined && source.marginPct !== null && String(source.marginPct).trim() !== '') {
    const n = numOf(source.marginPct);
    if (!Number.isFinite(n) || n < 0 || n > 30) {
      throw new UserError('INVALID_OPTION', '水印边距百分比必须在 0 到 30 之间');
    }
    marginPct = n;
  }
  let imageWidthPct = 20;
  if (source.imageWidthPct !== undefined && source.imageWidthPct !== null && String(source.imageWidthPct).trim() !== '') {
    const n = numOf(source.imageWidthPct);
    if (!Number.isFinite(n) || n < 5 || n > 100) {
      throw new UserError('INVALID_OPTION', '图片水印宽度百分比必须在 5 到 100 之间');
    }
    imageWidthPct = n;
  }
  const color = text.trim() ? normalizeColor(source.color, '#ffffff') : '#ffffff';
  return { text, imagePath, position: posRaw, opacity, fontSize, color, marginPct, imageWidthPct };
}

/** 把水印放在底图上的左上角坐标（保证完整落在图内）。 */
function placeOverlay(position, baseW, baseH, ovW, ovH, marginPct = 3) {
  const shortSide = Math.min(baseW, baseH);
  // 默认 3% 沿用旧算法（含 6px 最小边距，保证默认输出与旧版一致）；自定义值按短边百分比精确计算（0 即贴边）。
  const margin = marginPct === 3
    ? Math.max(6, Math.round(shortSide * 0.03))
    : Math.max(0, Math.round(shortSide * (marginPct / 100)));
  let left;
  let top;
  if (position === 'top-left') {
    left = margin;
    top = margin;
  } else if (position === 'top-right') {
    left = baseW - ovW - margin;
    top = margin;
  } else if (position === 'bottom-left') {
    left = margin;
    top = baseH - ovH - margin;
  } else if (position === 'bottom-right') {
    left = baseW - ovW - margin;
    top = baseH - ovH - margin;
  } else {
    left = (baseW - ovW) / 2;
    top = (baseH - ovH) / 2;
  }
  left = Math.max(0, Math.min(Math.max(0, baseW - ovW), Math.round(left)));
  top = Math.max(0, Math.min(Math.max(0, baseH - ovH), Math.round(top)));
  return { left, top };
}

/** 用 canvas 把文字渲染成透明底 PNG（不透明字形，整体透明度交给 sharp 的 composite）。 */
function renderTextOverlay(text, { fontSize, color, opacity }) {
  const stack = fontStack();
  const font = `600 ${fontSize}px ${stack.css}`;
  const probe = createCanvas(1, 1).getContext('2d');
  probe.font = font;
  const lines = String(text).split(/\r?\n/);
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
  const lineHeight = Math.ceil(fontSize * 1.3);
  const widths = lines.map((l) => Math.ceil(probe.measureText(l).width));
  const textW = Math.max(1, ...widths);
  const pad = Math.max(4, Math.ceil(fontSize * 0.12));
  const w = textW + pad * 2;
  const h = lines.length * lineHeight + pad * 2;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.font = font;
  ctx.fillStyle = color;
  // 文字水印的不透明度（opacity 0–1）此前只存进返回对象、从未真正应用到画布，导致数值无效。
  const alpha = Number(opacity);
  ctx.globalAlpha = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 1;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  lines.forEach((line, idx) => {
    ctx.fillText(line, pad, pad + idx * lineHeight + lineHeight / 2);
  });
  return { buffer: canvas.toBuffer('image/png'), width: w, height: h, opacity };
}

/** 水印比底图还大时等比缩小到放得下。 */
async function fitOverlay(overlay, maxW, maxH) {
  if (overlay.width <= maxW && overlay.height <= maxH) return overlay;
  const scale = Math.min(maxW / overlay.width, maxH / overlay.height);
  const tw = Math.max(1, Math.floor(overlay.width * scale));
  const th = Math.max(1, Math.floor(overlay.height * scale));
  const { data, info } = await sharp(overlay.buffer).resize({ width: tw, height: th, fit: 'fill' })
    .png().toBuffer({ resolveWithObject: true });
  return { ...overlay, buffer: data, width: info.width, height: info.height };
}

/**
 * 图片水印：缩放到占短边 imageWidthPct%（默认 20%，按旧版以底图宽度计算），透明度作用到 alpha 通道。
 * shortSideWidth=true 时即使值为 20 也严格按短边百分比计算（多步处理的 imagewatermark 步骤用）。
 * 返回 PNG overlay 与位置。
 */
async function renderImageOverlay(imagePath, wmMeta, opacity, position, dims, marginPct = 3, imageWidthPct = 20, { shortSideWidth = false } = {}) {
  const baseW = dims.width;
  const baseH = dims.height;
  const shortSide = Math.min(baseW, baseH);
  const aspect = (Number(wmMeta.width) || 1) / (Number(wmMeta.height) || 1);
  // 默认 20% 沿用旧版按底图宽度计算，保证默认输出与旧版一致；自定义值按短边百分比计算。
  let targetW = (!shortSideWidth && imageWidthPct === 20)
    ? Math.max(1, Math.round(baseW * 0.2))
    : Math.max(1, Math.round(shortSide * (imageWidthPct / 100)));
  let targetH = Math.max(1, Math.round(targetW / aspect));
  if (targetH > baseH) {
    targetH = baseH;
    targetW = Math.max(1, Math.round(targetH * aspect));
  }
  if (targetW > baseW) {
    targetW = baseW;
    targetH = Math.max(1, Math.min(baseH, Math.round(targetW / aspect)));
  }
  const { data, info } = await sharp(imagePath, { failOn: 'none' })
    .rotate()
    .resize({ width: targetW, height: targetH, fit: 'inside', withoutEnlargement: false })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = Buffer.from(data);
  if (info.channels === 4) {
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = Math.round(pixels[i] * opacity);
  }
  const buffer = await sharp(pixels, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .png().toBuffer();
  const { left, top } = placeOverlay(position, baseW, baseH, info.width, info.height, marginPct);
  return { buffer, width: info.width, height: info.height, left, top };
}

/** 组装水印 overlay（图片优先；否则渲染文字）。 */
async function buildWatermarkOverlay(wm, dims, wmImageMeta) {
  if (wm.imagePath && wmImageMeta) {
    return renderImageOverlay(wm.imagePath, wmImageMeta, wm.opacity, wm.position, dims, wm.marginPct, wm.imageWidthPct);
  }
  const fontSize = wm.fontSize || Math.max(12, Math.round(Math.min(dims.width, dims.height) * 0.05));
  const raw = renderTextOverlay(wm.text, { fontSize, color: wm.color, opacity: wm.opacity });
  const sized = await fitOverlay(raw, dims.width, dims.height);
  const { left, top } = placeOverlay(wm.position, dims.width, dims.height, sized.width, sized.height, wm.marginPct);
  return { buffer: sized.buffer, left, top, width: sized.width, height: sized.height };
}

async function loadWatermarkImageMeta(imagePath) {
  let meta = null;
  try {
    meta = await sharp(imagePath, { failOn: 'none' }).metadata();
  } catch {
    meta = null;
  }
  if (!meta || !meta.width || !meta.height) {
    throw new UserError('WATERMARK_IMAGE_MISSING', `水印图片读不到或已损坏：${imagePath}`);
  }
  return meta;
}

/**
 * 带透明度的 overlay 作为 composite 输入。overlay 是 straight alpha 的 PNG（alpha 已乘不透明度、
 * RGB 仍是原色），所以不能传 premultiplied:true——那会把 RGB 当作已预乘，导致图片水印的不透明度
 * 对颜色完全不生效（实测 red 255 alpha 204 被合成为 255）。用默认的 straight alpha 合成。
 */
function compositeLayer(overlay) {
  return { input: overlay.buffer, left: overlay.left, top: overlay.top, blend: 'over' };
}

export async function watermarkImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const format = parseFormat(opts.format, { def: 'keep' });
  const quality = parseQuality(opts.quality);
  const wm = normalizeWatermarkOpts(opts);
  let wmMeta = null;
  if (wm.imagePath) wmMeta = await loadWatermarkImageMeta(wm.imagePath);
  const result = await runFiles(files, opts, 'image-watermark', '加水印失败', async (input, { blocked }) => {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const dims = orientedSize(meta);
    const fmt = effectiveFormat(meta, format);
    const overlay = await buildWatermarkOverlay(wm, dims, wmMeta);
    // sharp 的 composite 发生在几何变换之后；先把带 EXIF 朝向的图摆正成中间图，保证坐标与摆正后的尺寸一致
    let baseInput = input;
    if ((Number(meta.orientation) || 1) !== 1) {
      baseInput = await sharp(input, { failOn: 'none' }).rotate().png().toBuffer();
    }
    let pipeline = sharp(baseInput, { failOn: 'none' }).composite([compositeLayer(overlay)]);
    pipeline = encodeWith(pipeline, fmt, quality);
    const out = availablePath(outDir, baseOf(input), FORMAT_EXT[fmt], blocked);
    blocked.add(path.resolve(out));
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    await fsp.writeFile(out, data);
    return {
      output: out, format: fmt, width: info.width, height: info.height,
      originalWidth: dims.width, originalHeight: dims.height, outputBytes: data.length,
      watermark: wm.imagePath ? 'image' : 'text', position: wm.position,
      overlay: { left: overlay.left, top: overlay.top, width: overlay.width, height: overlay.height },
    };
  });
  if (!wm.imagePath && !fontStack().cjk) {
    result.warnings = [...(result.warnings || []), '未找到可用的中文字体，水印文字可能显示为方框或空白'];
  }
  return result;
}

// ---------------------------------------------------------------------------
// 标注打码（I06）
// ---------------------------------------------------------------------------

function parseShapes(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) throw new UserError('INVALID_SHAPE', '请至少添加一个标注');
    return lines.map((line, i) => {
      const parts = line.split(/[,，]/).map((s) => s.trim());
      const type = (parts[0] || '').toLowerCase();
      // 字符串简写里 0~1 的小数视为比例（0.1 → 10%）；整数与带 % 的写法保持原义
      const frac = (s) => {
        if (s === undefined || s === '') return s;
        if (/^\d*\.\d+$/.test(s)) {
          const n = Number(s);
          if (Number.isFinite(n) && n >= 0 && n <= 1) return `${Number((n * 100).toFixed(4))}%`;
        }
        return s;
      };
      if (type === 'rect') {
        if (parts.length < 6) throw new UserError('INVALID_SHAPE', `第 ${i + 1} 行矩形格式应为 rect,x,y,w,h,color,opacity`);
        return {
          type: 'rect', x: frac(parts[1]), y: frac(parts[2]), w: frac(parts[3]), h: frac(parts[4]),
          color: parts[5], opacity: parts[6] === undefined || parts[6] === '' ? 1 : parts[6],
        };
      }
      if (type === 'text') {
        if (parts.length < 5) throw new UserError('INVALID_SHAPE', `第 ${i + 1} 行文字格式应为 text,x,y,text,color,fontSize,opacity`);
        const shape = { type: 'text', x: frac(parts[1]), y: frac(parts[2]), text: parts[3], color: parts[4] };
        if (parts[5] !== undefined && parts[5] !== '') shape.fontSize = parts[5];
        if (parts[6] !== undefined && parts[6] !== '') shape.opacity = parts[6];
        return shape;
      }
      throw new UserError('INVALID_SHAPE', `第 ${i + 1} 行标注类型不支持：${parts[0]}`);
    });
  }
  if (raw && typeof raw === 'object') return [raw];
  throw new UserError('INVALID_SHAPE', '请至少添加一个标注');
}

function normalizeShapes(raw) {
  const list = parseShapes(raw);
  if (list.length === 0) throw new UserError('INVALID_SHAPE', '请至少添加一个标注');
  if (list.length > MAX_SHAPES) throw new UserError('INVALID_SHAPE', `标注数量过多（最多 ${MAX_SHAPES} 个）`);
  return list.map((item, i) => {
    const n = i + 1;
    if (!item || typeof item !== 'object') throw new UserError('INVALID_SHAPE', `第 ${n} 个标注格式不对`);
    const type = String(item.type || '').trim().toLowerCase();
    const len = (key, { required = true, positive = false } = {}) => {
      const spec = parseLengthSpec(item[key], `第 ${n} 个标注的 ${key}`, 'INVALID_SHAPE');
      if (!spec) {
        if (required) throw new UserError('INVALID_SHAPE', `第 ${n} 个标注缺少 ${key}`);
        return undefined;
      }
      if (spec.percent !== undefined) {
        if (spec.percent < 0 || (positive && spec.percent === 0)) throw new UserError('INVALID_SHAPE', `第 ${n} 个标注的 ${key} 超出范围`);
      } else if (spec.px < 0 || (positive && spec.px === 0)) {
        throw new UserError('INVALID_SHAPE', `第 ${n} 个标注的 ${key} 超出范围`);
      }
      return spec;
    };
    const opacity = parseOpacity(item.opacity, 1);
    if (type === 'rect') {
      return {
        type, x: len('x'), y: len('y'),
        w: len('w', { positive: true }), h: len('h', { positive: true }),
        color: normalizeColor(item.color, '#000000'), opacity,
      };
    }
    if (type === 'text') {
      const text = item.text === undefined || item.text === null ? '' : String(item.text);
      if (!text.trim()) throw new UserError('INVALID_SHAPE', `第 ${n} 个文字标注需要填写文字`);
      let fontSize;
      if (item.fontSize !== undefined && item.fontSize !== null && String(item.fontSize).trim() !== '') {
        const f = numOf(item.fontSize);
        if (!Number.isFinite(f) || f < 6 || f > 5000) throw new UserError('INVALID_FONT_SIZE', '标注字号必须在 6 到 5000 之间');
        fontSize = Math.round(f);
      }
      return {
        type, x: len('x'), y: len('y'),
        w: len('w', { required: false, positive: true }), h: len('h', { required: false, positive: true }),
        text, fontSize, color: normalizeColor(item.color, '#ffffff'), opacity,
      };
    }
    throw new UserError('INVALID_SHAPE', `不支持的标注类型：${item.type}（可选：rect / text）`);
  });
}

/** 把标注画到与底图同尺寸的透明 PNG 上（矩形遮挡 + 文字）。 */
function renderShapesOverlay(shapes, dims) {
  const W = dims.width;
  const H = dims.height;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  const stack = fontStack();
  shapes.forEach((shape, idx) => {
    if (shape.type === 'rect') {
      const x = resolveLengthValue(shape.x, W);
      const y = resolveLengthValue(shape.y, H);
      const w = resolveLengthValue(shape.w, W);
      const h = resolveLengthValue(shape.h, H);
      if (!(w > 0) || !(h > 0)) throw new UserError('INVALID_SHAPE', `第 ${idx + 1} 个标注（矩形）宽高必须大于 0`);
      const x0 = Math.max(0, x);
      const y0 = Math.max(0, y);
      const x1 = Math.min(W, x + w);
      const y1 = Math.min(H, y + h);
      if (x0 >= W || y0 >= H || x1 <= 0 || y1 <= 0 || x1 <= x0 || y1 <= y0) {
        throw new UserError('INVALID_SHAPE', `第 ${idx + 1} 个标注（矩形）完全超出图片范围`);
      }
      ctx.save();
      ctx.globalAlpha = shape.opacity;
      ctx.fillStyle = shape.color;
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.restore();
      return;
    }
    const fontSize = shape.fontSize || Math.max(14, Math.round(Math.min(W, H) * 0.04));
    const x = resolveLengthValue(shape.x, W);
    const y = resolveLengthValue(shape.y, H);
    const maxW = shape.w !== undefined ? resolveLengthValue(shape.w, W) : 0;
    ctx.save();
    ctx.globalAlpha = shape.opacity;
    ctx.fillStyle = shape.color;
    ctx.font = `600 ${fontSize}px ${stack.css}`;
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    const lines = wrapLines(ctx, shape.text, maxW);
    const lineHeight = Math.round(fontSize * 1.25);
    lines.forEach((line, i) => ctx.fillText(line, x, y + i * lineHeight));
    ctx.restore();
  });
  return canvas.toBuffer('image/png');
}

export async function annotateImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const format = parseFormat(opts.format, { def: 'keep' });
  const quality = parseQuality(opts.quality);
  const shapes = normalizeShapes(opts.shapes);
  return runFiles(files, opts, 'image-annotate', '标注失败', async (input, { blocked }) => {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const dims = orientedSize(meta);
    const fmt = effectiveFormat(meta, format);
    const overlay = renderShapesOverlay(shapes, dims);
    let baseInput = input;
    if ((Number(meta.orientation) || 1) !== 1) {
      baseInput = await sharp(input, { failOn: 'none' }).rotate().png().toBuffer();
    }
    let pipeline = sharp(baseInput, { failOn: 'none' }).composite([{ input: overlay, left: 0, top: 0 }]);
    pipeline = encodeWith(pipeline, fmt, quality);
    const out = availablePath(outDir, baseOf(input), FORMAT_EXT[fmt], blocked);
    blocked.add(path.resolve(out));
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    await fsp.writeFile(out, data);
    return {
      output: out, format: fmt, width: info.width, height: info.height,
      originalWidth: dims.width, originalHeight: dims.height, outputBytes: data.length, shapes: shapes.length,
    };
  });
}

// ---------------------------------------------------------------------------
// 拼接长图（I07）
// ---------------------------------------------------------------------------

export async function stitchImages(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  await assertFiles(files, isImage, '拼接只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  if (files.length < 2) throw new UserError('NEED_MORE_FILES', '拼接图片至少需要 2 张图片');
  const outDir = requireOutDir(opts);
  // 拼接方式：auto（自动长图，原逻辑）/ grid（网格）/ nine（九宫格，固定 3×3）
  const mode = opts.mode === undefined || opts.mode === null || String(opts.mode).trim() === ''
    ? 'auto'
    : String(opts.mode).trim().toLowerCase();
  if (mode !== 'auto' && mode !== 'grid' && mode !== 'nine') {
    throw new UserError('INVALID_MODE', `拼接方式只支持 auto（自动长图）/ grid（网格）/ nine（九宫格）：${opts.mode}`);
  }
  const direction = opts.direction === undefined || opts.direction === null || String(opts.direction).trim() === ''
    ? 'horizontal'
    : String(opts.direction).trim().toLowerCase();
  if (mode === 'auto' && direction !== 'horizontal' && direction !== 'vertical') {
    throw new UserError('INVALID_DIRECTION', `拼接方向只支持 horizontal（横向）或 vertical（纵向）：${opts.direction}`);
  }
  let gap = 0;
  const gapNum = numOf(opts.gap);
  if (gapNum !== undefined) {
    if (!Number.isFinite(gapNum) || gapNum < 0) throw new UserError('INVALID_GAP', '间距必须是不小于 0 的像素数');
    if (gapNum > 5000) throw new UserError('INVALID_GAP', '间距不能超过 5000 像素');
    gap = Math.round(gapNum);
  }
  const background = normalizeColor(opts.background, '#ffffff');
  // grid/nine 的底色（bg）；未提供时沿用 background
  const gridBg = normalizeColor(opts.bg, background);
  // 输出格式支持 PNG / JPEG / WebP（修复此前选 WebP 报 INVALID_FORMAT 的问题）
  const format = parseFormat(opts.format, { def: 'png', allowKeep: false, allowed: ['png', 'jpeg', 'webp'], label: '拼接输出格式' });
  const quality = parseQuality(opts.quality, 92);
  const baseName = safeName(
    typeof opts.filename === 'string' ? opts.filename.trim().replace(/\.(png|jpe?g|webp)$/i, '') : '',
    '拼接图',
  );
  // 网格参数：cols 1–12（默认 3）；rows 0=按图片数自动，nine 固定 3×3
  let cols = 3;
  let rows = 0;
  if (mode !== 'auto') {
    if (mode === 'nine') {
      cols = 3;
      rows = 3;
    } else {
      const cNum = numOf(opts.cols);
      if (cNum !== undefined) {
        if (!Number.isFinite(cNum) || !Number.isInteger(cNum) || cNum < 1 || cNum > 12) {
          throw new UserError('INVALID_COLS', '网格列数必须是 1 到 12 的整数');
        }
        cols = cNum;
      }
      const rNum = numOf(opts.rows);
      if (rNum !== undefined) {
        if (!Number.isFinite(rNum) || !Number.isInteger(rNum) || rNum < 0 || rNum > 100) {
          throw new UserError('INVALID_ROWS', '网格行数必须是 0（自动）到 100 的整数');
        }
        rows = rNum;
      }
    }
  }
  const report = makeProgress(opts.onProgress);
  const items = [];
  const warnings = [];
  for (let i = 0; i < files.length; i += 1) {
    const input = files[i];
    report(i + 1, files.length, input, 'image-stitch');
    try {
      const meta = await sharp(input, { failOn: 'none' }).metadata();
      if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
      const dims = orientedSize(meta, { frame: true });
      // 统一先按 EXIF 摆正、取首帧（动图按首帧参与拼接），转成 PNG 中间缓冲
      const { data, info } = await sharp(input, { failOn: 'none', page: 0 }).rotate().png()
        .toBuffer({ resolveWithObject: true });
      items.push({ input, ok: true, width: info.width, height: info.height, _png: data });
    } catch (err) {
      items.push({ input, ok: false, code: errorCodeOf(err, 'UNKNOWN'), error: (err && err.message) || String(err) });
    }
  }
  const valid = items.filter((it) => it.ok);
  const failed = items.filter((it) => !it.ok);
  if (valid.length === 0) {
    const first = failed[0] || {};
    throw new UserError(first.code || 'NO_FILES', first.error || '没有可拼接的图片');
  }
  if (valid.length < 2) {
    throw new UserError('NEED_MORE_FILES', `可用的图片不足 2 张，无法拼接（${failed.map((f) => `${path.basename(f.input)}：${f.error}`).join('；')}）`);
  }
  if (failed.length > 0) warnings.push(`已跳过 ${failed.length} 张无法读取的图片：${failed.map((f) => path.basename(f.input)).join('、')}`);

  const maxW = Math.max(...valid.map((it) => it.width));
  const maxH = Math.max(...valid.map((it) => it.height));
  const layers = [];
  let canvasW;
  let canvasH;
  let grid = null;
  if (mode === 'auto') {
    let cursor = 0;
    if (direction === 'horizontal') {
      // 横向：统一按最大高度对齐，不足的按比例放大（或缩小）到同高，居中横向排列
      canvasH = maxH;
      for (const it of valid) {
        let { width: w, height: h, _png: png } = it;
        if (h !== maxH) {
          const resized = await sharp(png).resize({ height: maxH }).png().toBuffer({ resolveWithObject: true });
          png = resized.data;
          w = resized.info.width;
          h = resized.info.height;
        }
        layers.push({ input: png, left: cursor, top: 0 });
        cursor += w + gap;
      }
      canvasW = cursor - gap;
    } else {
      // 纵向：统一按最大宽度对齐，不足的按比例放大（或缩小）到同宽，居中纵向排列
      canvasW = maxW;
      for (const it of valid) {
        let { width: w, height: h, _png: png } = it;
        if (w !== maxW) {
          const resized = await sharp(png).resize({ width: maxW }).png().toBuffer({ resolveWithObject: true });
          png = resized.data;
          w = resized.info.width;
          h = resized.info.height;
        }
        layers.push({ input: png, left: 0, top: cursor });
        cursor += h + gap;
      }
      canvasH = cursor - gap;
    }
  } else {
    // 网格：每格统一为全部图片的最大宽 × 最大高；每张图等比缩放居中（contain）、不足填底色；空格子保留底色。
    const cellW = maxW;
    const cellH = maxH;
    if (rows === 0) rows = Math.ceil(valid.length / cols);
    if (cols * rows < valid.length) {
      throw new UserError('INVALID_ROWS', `按 ${cols} 列 × ${rows} 行放不下 ${valid.length} 张图片：请增大行数/列数，或把行数设为 0（自动）`);
    }
    canvasW = cols * cellW + (cols - 1) * gap;
    canvasH = rows * cellH + (rows - 1) * gap;
    for (let i = 0; i < valid.length; i += 1) {
      const it = valid[i];
      const r = Math.floor(i / cols);
      const c = i % cols;
      const cell = await sharp(it._png)
        .resize(cellW, cellH, { fit: 'contain', position: 'centre', background: gridBg })
        .flatten({ background: gridBg })
        .png()
        .toBuffer();
      layers.push({ input: cell, left: c * (cellW + gap), top: r * (cellH + gap) });
    }
    grid = { cols, rows, cellW, cellH };
  }
  if (canvasW > MAX_DIMENSION || canvasH > MAX_DIMENSION) {
    throw new UserError('TOO_LARGE', `拼接后的图片尺寸 ${canvasW}×${canvasH} 超过单边 ${MAX_DIMENSION} 像素上限，请减少图片数量${mode === 'auto' ? '或改用其他方式' : '、减小列数/行数或格子尺寸'}`);
  }
  if (canvasW * canvasH > MAX_STITCH_PIXELS) {
    throw new UserError('TOO_LARGE', `拼接后的图片共 ${canvasW}×${canvasH} 像素，超过 ${MAX_STITCH_PIXELS} 像素上限，请减少图片数量${mode === 'auto' ? '' : '或减小列数/行数'}`);
  }
  let pipeline = sharp({
    create: { width: canvasW, height: canvasH, channels: 3, background: mode === 'auto' ? background : gridBg },
  }).composite(layers);
  if (format === 'jpeg') pipeline = pipeline.jpeg({ quality, mozjpeg: true });
  else if (format === 'webp') pipeline = pipeline.webp({ quality, effort: 4 });
  else pipeline = pipeline.png({ compressionLevel: 9 });
  const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
  const out = availablePath(outDir, baseName, '.' + FORMAT_EXT[format], new Set(files.map((f) => path.resolve(f))));
  await fsp.writeFile(out, data);
  const publicItems = items.map(({ _png, ...rest }) => rest);
  const result = {
    ok: true, items: publicItems, failed: failed.length, output: out, format,
    width: info.width, height: info.height, outputBytes: data.length,
    mode, gap, count: valid.length,
  };
  if (mode === 'auto') {
    result.direction = direction;
  } else {
    result.cols = grid.cols;
    result.rows = grid.rows;
    result.cellWidth = grid.cellW;
    result.cellHeight = grid.cellH;
  }
  if (warnings.length) result.warnings = warnings;
  return result;
}

// ---------------------------------------------------------------------------
// 动图处理（I08）
// ---------------------------------------------------------------------------

function encodeGifLike(pipeline, fmt, quality, meta) {
  const pages = Math.max(1, Number(meta.pages) || 1);
  if (fmt === 'gif' || fmt === 'webp') {
    const opts = fmt === 'gif' ? { effort: 7 } : { quality, effort: 4 };
    if (pages > 1) {
      opts.loop = Number.isFinite(meta.loop) ? meta.loop : 0;
      if (Array.isArray(meta.delay) && meta.delay.length === pages) opts.delay = meta.delay;
    }
    return fmt === 'gif' ? pipeline.gif(opts) : pipeline.webp(opts);
  }
  return encodeWith(pipeline, fmt, quality);
}

async function describeAnimated(buf) {
  const meta = await sharp(buf, { animated: true, failOn: 'none' }).metadata();
  const pages = Math.max(1, Number(meta.pages) || 1);
  const delays = Array.isArray(meta.delay) ? meta.delay : [];
  const frameHeight = pages > 1 ? (Number(meta.pageHeight) || Math.round(meta.height / pages)) : meta.height;
  return {
    width: meta.width, height: frameHeight, pages, format: meta.format,
    durationMs: delays.reduce((a, b) => a + (Number(b) || 0), 0),
    loop: Number.isFinite(meta.loop) ? meta.loop : 0,
  };
}

export async function processGifs(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const mode = opts.mode === undefined || opts.mode === null || String(opts.mode).trim() === ''
    ? 'resize'
    : String(opts.mode).trim().toLowerCase();
  if (!['resize', 'convert', 'extract', 'bbox'].includes(mode)) {
    throw new UserError('INVALID_MODE', `不支持的动图处理方式：${opts.mode}（可选：resize 改尺寸 / convert 转换 / extract 逐帧导出 / bbox 首帧与信息）`);
  }
  let resizeSpec = null;
  let convertFmt = 'webp';
  let quality = 85;
  if (mode === 'resize') {
    // opts.mode 已被动图处理模式占用；尺寸策略用 opts.resizeMode（fit / fill / stretch / percent，默认 fit）
    const sizeMode = opts.resizeMode === undefined || opts.resizeMode === null || String(opts.resizeMode).trim() === ''
      ? 'fit'
      : opts.resizeMode;
    resizeSpec = normalizeResizeSpec({ ...opts, mode: sizeMode }, { defMode: 'fit' });
  } else if (mode === 'convert') {
    convertFmt = parseFormat(opts.format, { def: 'webp', allowKeep: false, allowed: ['gif', 'webp'], label: '动图输出格式' });
    quality = parseQuality(opts.quality, 85);
  }
  return runFiles(files, opts, `gif-${mode}`, '动图处理失败', async (input, { blocked }) => {
    const meta = await sharp(input, { animated: true, failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const pages = Math.max(1, Number(meta.pages) || 1);
    const delays = Array.isArray(meta.delay) ? meta.delay : [];
    const durationMs = delays.reduce((a, b) => a + (Number(b) || 0), 0);
    const loop = Number.isFinite(meta.loop) ? meta.loop : 0;
    const frameDims = orientedSize(meta, { frame: true });
    const inputBytes = (await fsp.stat(input)).size;
    const isAnimated = pages > 1;

    if (mode === 'bbox') {
      const out = availablePath(outDir, `${baseOf(input)}-首帧`, '.png', blocked);
      blocked.add(path.resolve(out));
      await sharp(input, { failOn: 'none', page: 0 }).rotate().png().toFile(out);
      return {
        output: out, firstFrame: out, format: 'png',
        width: frameDims.width, height: frameDims.height, frames: pages,
        durationMs, loop, delays, sourceFormat: meta.format, animated: isAnimated, outputBytes: (await fsp.stat(out)).size,
      };
    }

    if (mode === 'extract') {
      if (pages > MAX_GIF_FRAMES) {
        throw new UserError('TOO_MANY_FRAMES', `动图共 ${pages} 帧，超过 ${MAX_GIF_FRAMES} 帧上限，请先压缩帧数`);
      }
      const dir = uniqueDir(outDir, `${baseOf(input)}-帧`);
      const frameFiles = [];
      try {
        for (let p = 0; p < pages; p += 1) {
          const file = path.join(dir, `frame-${String(p + 1).padStart(3, '0')}.png`);
          await sharp(input, { failOn: 'none', page: p }).rotate().png().toFile(file);
          frameFiles.push(file);
        }
      } catch (err) {
        // 导出中途失败：清理已写出的半成品帧目录，避免留下不完整结果
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
      return {
        output: dir, dir, files: frameFiles, format: 'png', frames: pages,
        width: frameDims.width, height: frameDims.height, durationMs, loop, delays,
        sourceFormat: meta.format, animated: isAnimated,
      };
    }

    if (mode === 'resize') {
      let fmt;
      if (opts.format === undefined || opts.format === null || String(opts.format).trim() === '' || String(opts.format).trim().toLowerCase() === 'keep') {
        // 默认沿用输入格式：GIF 保持 GIF（动图），其余走 effectiveFormat
        fmt = meta.format === 'gif' ? 'gif' : effectiveFormat(meta, 'keep');
      } else {
        fmt = parseFormat(opts.format, { def: 'keep', allowed: ['gif', 'webp', 'jpeg', 'png'], label: '动图输出格式' });
      }
      const animatedOut = fmt === 'gif' || fmt === 'webp';
      const animMeta = { pages, delay: delays, loop, format: meta.format };
      let pipeline = sharp(input, animatedOut ? { animated: true, failOn: 'none' } : { failOn: 'none', page: 0 }).rotate();
      pipeline = applyResize(pipeline, resizeSpec, frameDims);
      if (animatedOut) pipeline = encodeGifLike(pipeline, fmt, quality, animMeta);
      else pipeline = encodeWith(pipeline, fmt, quality);
      const out = availablePath(outDir, baseOf(input), FORMAT_EXT[fmt], blocked);
      blocked.add(path.resolve(out));
      const data = await pipeline.toBuffer();
      await fsp.writeFile(out, data);
      const outInfo = await describeAnimated(data);
      return {
        output: out, format: fmt, width: outInfo.width, height: outInfo.height, frames: outInfo.pages,
        durationMs: outInfo.durationMs, loop: outInfo.loop, sourceFormat: meta.format,
        originalFrames: pages, animated: outInfo.pages > 1, originalBytes: inputBytes, outputBytes: data.length,
      };
    }

    // mode === 'convert'
    const fmt = convertFmt;
    const animMeta = { pages, delay: delays, loop, format: meta.format };
    let pipeline = sharp(input, { animated: true, failOn: 'none' }).rotate();
    pipeline = encodeGifLike(pipeline, fmt, quality, animMeta);
    const out = availablePath(outDir, baseOf(input), FORMAT_EXT[fmt], blocked);
    blocked.add(path.resolve(out));
    const data = await pipeline.toBuffer();
    await fsp.writeFile(out, data);
    const outInfo = await describeAnimated(data);
    return {
      output: out, format: fmt, width: outInfo.width, height: outInfo.height, frames: outInfo.pages,
      durationMs: outInfo.durationMs, loop: outInfo.loop, sourceFormat: meta.format,
      originalFrames: pages, animated: outInfo.pages > 1, originalBytes: inputBytes, outputBytes: data.length,
    };
  });
}

// ---------------------------------------------------------------------------
// 照片信息（I11）—— 内置一个最小 EXIF/TIFF 读取器，不依赖额外 npm 包
// ---------------------------------------------------------------------------

const EXIF_TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

const EMPTY_EXIF = { make: null, model: null, dateTime: null, dateTimeOriginal: null, software: null, gps: null };

/**
 * 最小 TIFF/EXIF 读取器：只取展示需要的字段（厂商、机型、日期、GPS）。
 * 支持 'Exif\0\0' 前缀（JPEG APP1 / WebP EXIF 块常见）或裸 TIFF 头；大小端均可。
 */
function parseExifBuffer(exifBuf) {
  let start = 0;
  if (exifBuf.length >= 6 && exifBuf.toString('latin1', 0, 6) === 'Exif\0\0') start = 6;
  if (start + 8 > exifBuf.length) return null;
  const tiff = exifBuf.subarray(start);
  const order = tiff.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') return null;
  const le = order === 'II';
  const u16 = (o) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const i32 = (o) => (le ? tiff.readInt32LE(o) : tiff.readInt32BE(o));
  if (u16(2) !== 0x2a) return null;

  const readIfd = (offset) => {
    const map = new Map();
    if (!Number.isFinite(offset) || offset <= 0 || offset + 2 > tiff.length) return map;
    const count = u16(offset);
    const limit = Math.min(count, 512);
    for (let i = 0; i < limit; i += 1) {
      const p = offset + 2 + i * 12;
      if (p + 12 > tiff.length) break;
      const tag = u16(p);
      const type = u16(p + 2);
      const cnt = u32(p + 4);
      const unit = EXIF_TYPE_SIZE[type];
      if (!unit) continue;
      const total = cnt * unit;
      if (total > tiff.length) continue;
      const at = total <= 4 ? p + 8 : u32(p + 8);
      if (at < 0 || at + total > tiff.length) continue;
      map.set(tag, { type, count: cnt, at, unit });
    }
    return map;
  };
  const ascii = (entry) => {
    if (!entry) return '';
    const raw = tiff.subarray(entry.at, entry.at + Math.min(entry.count, 1024));
    return raw.toString('utf8').replace(/\0+$/g, '').trim();
  };
  const rat = (entry) => {
    if (!entry) return [];
    const out = [];
    const n = Math.min(entry.count, 32);
    for (let i = 0; i < n; i += 1) {
      const p = entry.at + i * 8;
      if (p + 8 > tiff.length) break;
      const num = le ? tiff.readUInt32LE(p) : tiff.readUInt32BE(p);
      const den = le ? tiff.readUInt32LE(p + 4) : tiff.readUInt32BE(p + 4);
      out.push(den === 0 ? 0 : num / den);
    }
    return out;
  };
  const scalar = (entry) => {
    if (!entry) return 0;
    if (entry.type === 3) return u16(entry.at);
    if (entry.type === 4) return u32(entry.at);
    if (entry.type === 9) return i32(entry.at);
    if (entry.type === 1 || entry.type === 7) return tiff[entry.at];
    return 0;
  };
  const normDate = (v) => {
    const m = /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(v || '');
    return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : (v || null);
  };

  const ifd0 = readIfd(u32(4));
  let exifIfd = new Map();
  try {
    if (ifd0.has(0x8769)) exifIfd = readIfd(scalar(ifd0.get(0x8769)));
  } catch {
    exifIfd = new Map();
  }
  let gpsIfd = new Map();
  try {
    if (ifd0.has(0x8825)) gpsIfd = readIfd(scalar(ifd0.get(0x8825)));
  } catch {
    gpsIfd = new Map();
  }

  const make = ascii(ifd0.get(0x010f)) || null;
  const model = ascii(ifd0.get(0x0110)) || null;
  const dateTime = normDate(ascii(ifd0.get(0x0132)));
  const dateTimeOriginal = normDate(ascii(exifIfd.get(0x9003)));
  const software = ascii(ifd0.get(0x0131)) || null;

  let gps = null;
  const latRef = ascii(gpsIfd.get(0x0001)).toUpperCase();
  const lat = rat(gpsIfd.get(0x0002));
  const lonRef = ascii(gpsIfd.get(0x0003)).toUpperCase();
  const lon = rat(gpsIfd.get(0x0004));
  if (lat.length >= 3 && lon.length >= 3) {
    let latitude = lat[0] + lat[1] / 60 + lat[2] / 3600;
    let longitude = lon[0] + lon[1] / 60 + lon[2] / 3600;
    if (latRef.startsWith('S')) latitude = -latitude;
    if (lonRef.startsWith('W')) longitude = -longitude;
    gps = { latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)), altitude: null };
    const alt = rat(gpsIfd.get(0x0006));
    if (alt.length >= 1) {
      const altRef = gpsIfd.has(0x0005) ? scalar(gpsIfd.get(0x0005)) : 0;
      gps.altitude = Number(((altRef === 1 ? -1 : 1) * alt[0]).toFixed(2));
    }
  }

  if (!make && !model && !dateTime && !dateTimeOriginal && !software && !gps) return null;
  return { make, model, dateTime, dateTimeOriginal, software, gps };
}

function readExifSummary(exifBuf) {
  if (!exifBuf || !Buffer.isBuffer(exifBuf) || exifBuf.length < 8) return { ...EMPTY_EXIF };
  try {
    return parseExifBuffer(exifBuf) || { ...EMPTY_EXIF };
  } catch {
    return { ...EMPTY_EXIF };
  }
}

/** 只保留可安全序列化的标量/一维数组字段（去掉 icc/iptc/exif 等大 Buffer）。 */
function summableMetadata(meta) {
  const out = {};
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) out[key] = value;
    else if (Array.isArray(value) && value.every((x) => typeof x === 'number' || typeof x === 'string')) out[key] = value;
  }
  return out;
}

export async function readImageInfo(files, opts = {}) {
  await assertFiles(files, isImage, '只支持常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const strip = toBool(opts.stripMetadata);
  const quality = parseQuality(opts.quality, 90);
  return runFiles(files, opts, 'image-info', '读取图片信息失败', async (input, { blocked }) => {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const dims = orientedSize(meta, { frame: true });
    const inputBytes = (await fsp.stat(input)).size;
    const pages = Math.max(1, Number(meta.pages) || 1);
    const delays = Array.isArray(meta.delay) ? meta.delay : [];
    const item = {
      width: dims.width, height: dims.height, rawWidth: meta.width, rawHeight: meta.height,
      format: meta.format, space: meta.space || meta.colourspace || null,
      channels: meta.channels ?? null, hasAlpha: !!meta.hasAlpha, depth: meta.depth || null,
      density: meta.density ?? null, orientation: Number(meta.orientation) || 1,
      pages, animated: pages > 1,
      durationMs: delays.reduce((a, b) => a + (Number(b) || 0), 0),
      inputBytes, size: inputBytes,
      exif: readExifSummary(meta.exif),
      metadata: summableMetadata(meta),
    };
    if (strip) {
      const fmt = effectiveFormat(meta, 'keep');
      // sharp 默认不携带元数据，重新编码即可丢弃 EXIF/ICC 等元数据
      let pipeline = sharp(input, { failOn: 'none', page: 0 }).rotate();
      pipeline = encodeWith(pipeline, fmt, quality);
      const out = availablePath(outDir, `${baseOf(input)}-去信息`, FORMAT_EXT[fmt], blocked);
      blocked.add(path.resolve(out));
      const data = await pipeline.toBuffer();
      await fsp.writeFile(out, data);
      item.output = out;
      item.outputBytes = data.length;
      item.stripped = true;
    }
    return item;
  });
}

// ---------------------------------------------------------------------------
// 多步处理（I12）
// ---------------------------------------------------------------------------

const STEP_LABELS = {
  resize: '改尺寸', crop: '裁剪', rotate: '旋转', flipH: '水平翻转', flipV: '垂直翻转',
  watermark: '加水印', imagewatermark: '图片水印', rounded: '圆角', compress: '压缩', convert: '转格式',
  stripMeta: '去信息', annotate: '标注',
};

/** 校验 rounded 步骤的半径：非负整数像素（0–30000），非法参数一律 INVALID_STEPS。 */
function normalizeRoundedStep(raw, n) {
  const rv = raw.radius;
  if (rv === undefined || rv === null || String(rv).trim() === '') {
    throw new UserError('INVALID_STEPS', `第 ${n} 步「圆角」缺少半径（格式：rounded,半径px）`);
  }
  const s = String(rv).trim();
  if (!/^\d+$/.test(s)) {
    throw new UserError('INVALID_STEPS', `第 ${n} 步「圆角」半径必须是非负整数像素：${rv}（格式：rounded,半径px）`);
  }
  const radius = Number(s);
  if (!Number.isFinite(radius) || radius < 0 || radius > MAX_DIMENSION) {
    throw new UserError('INVALID_STEPS', `第 ${n} 步「圆角」半径必须在 0 到 ${MAX_DIMENSION} 像素之间：${rv}`);
  }
  return { op: 'rounded', radius };
}

/**
 * 校验 imagewatermark 步骤：{ imagePath, position?, opacity?, imageWidthPct? }。
 * 位置默认 bottom-right、不透明度默认 0.5、宽度默认 20（短边百分比）；非法参数一律 INVALID_STEPS。
 */
function normalizeImageWatermarkStep(raw, n) {
  const imagePath = raw.imagePath === undefined || raw.imagePath === null ? '' : String(raw.imagePath).trim();
  if (!imagePath) {
    throw new UserError('INVALID_STEPS', `第 ${n} 步「图片水印」缺少图片路径（格式：imagewatermark,图片路径,位置,不透明度,宽度%）`);
  }
  const posRaw = raw.position === undefined || raw.position === null || String(raw.position).trim() === ''
    ? 'bottom-right'
    : String(raw.position).trim().toLowerCase();
  if (!WATERMARK_POSITIONS.includes(posRaw)) {
    throw new UserError('INVALID_STEPS', `第 ${n} 步「图片水印」位置无效：${raw.position}（可选：top-left / top-right / bottom-left / bottom-right / center）`);
  }
  let opacity = 0.5;
  if (raw.opacity !== undefined && raw.opacity !== null && String(raw.opacity).trim() !== '') {
    const o = numOf(raw.opacity);
    if (!Number.isFinite(o) || o < 0 || o > 1) {
      throw new UserError('INVALID_STEPS', `第 ${n} 步「图片水印」不透明度必须在 0 到 1 之间：${raw.opacity}`);
    }
    opacity = o;
  }
  let imageWidthPct = 20;
  if (raw.imageWidthPct !== undefined && raw.imageWidthPct !== null && String(raw.imageWidthPct).trim() !== '') {
    const p = numOf(raw.imageWidthPct);
    if (!Number.isFinite(p) || p <= 0 || p > 100) {
      throw new UserError('INVALID_STEPS', `第 ${n} 步「图片水印」宽度百分比必须大于 0 且不超过 100：${raw.imageWidthPct}`);
    }
    imageWidthPct = p;
  }
  return { op: 'imagewatermark', imagePath, position: posRaw, opacity, imageWidthPct };
}

/** catalog 文本 → 步骤对象数组。每行一条，逗号分隔；无法识别的行直接报错。 */
function parseStepsText(raw) {
  const lines = String(raw).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) throw new UserError('INVALID_STEPS', '请至少添加一个处理步骤');
  return lines.map((line, i) => {
    const parts = line.split(/[,，]/).map((s) => s.trim());
    const op = (parts[0] || '').toLowerCase();
    const a = parts.slice(1);
    const n = i + 1;
    const isSize = (s) => /^\d+(?:\.\d+)?%?$/.test(s || '');
    switch (op) {
      case 'resize': {
        const step = { op: 'resize' };
        let k = 0;
        const nextSize = () => {
          while (k < a.length && a[k] === '') k += 1;
          if (k >= a.length || !isSize(a[k])) return undefined;
          return a[k++];
        };
        const first = nextSize();
        if (first !== undefined && first.endsWith('%')) {
          step.percent = first.slice(0, -1);
          step.mode = 'percent';
        } else {
          if (first !== undefined) step.width = first;
          const second = nextSize();
          if (second !== undefined) step.height = second;
        }
        while (k < a.length) {
          const token = a[k++];
          if (!token) continue;
          if (['fit', 'fill', 'stretch', 'percent'].includes(token.toLowerCase())) step.mode = token.toLowerCase();
          else if (token === 'allowEnlarge' || token === 'true') step.allowEnlarge = true;
          else if (token === 'false' || token === 'noEnlarge') step.allowEnlarge = false;
          else throw new UserError('INVALID_STEPS', `第 ${n} 步「改尺寸」参数无效：${token}（格式：resize,宽度[,高度][,模式]）`);
        }
        if (step.percent !== undefined) step.mode = 'percent';
        if (step.mode === 'percent' && step.mode !== undefined && step.percent === undefined) {
          // 允许 resize,800,600,percent：用宽高计算百分比没有意义，交给校验报错
        }
        return step;
      }
      case 'convert': {
        if (!a[0]) throw new UserError('INVALID_STEPS', `第 ${n} 步「转格式」缺少格式（格式：convert,webp,80）`);
        const step = { op: 'convert', format: a[0] };
        if (a[1] !== undefined && a[1] !== '') step.quality = a[1];
        return step;
      }
      case 'rotate':
        return { op: 'rotate', deg: a[0] };
      case 'crop': {
        const step = { op: 'crop' };
        ['left', 'top', 'right', 'bottom'].forEach((key, idx) => {
          if (a[idx] !== undefined && a[idx] !== '') step[key] = a[idx];
        });
        return step;
      }
      case 'watermark': {
        if (!a[0]) throw new UserError('INVALID_STEPS', `第 ${n} 步「加水印」缺少文字（格式：watermark,文本,位置,不透明度,字号,颜色）`);
        const step = { op: 'watermark', text: a[0] };
        if (a[1]) step.position = a[1];
        if (a[2] !== undefined && a[2] !== '') step.opacity = a[2];
        if (a[3] !== undefined && a[3] !== '') step.fontSize = a[3];
        if (a[4] !== undefined && a[4] !== '') step.color = a[4];
        return step;
      }
      case 'rounded': {
        if (parts.length !== 2 || !a[0]) {
          throw new UserError('INVALID_STEPS', `第 ${n} 步「圆角」参数个数不对（格式：rounded,半径px）`);
        }
        return normalizeRoundedStep({ radius: a[0] }, n);
      }
      case 'imagewatermark': {
        if (a.length > 4) {
          throw new UserError('INVALID_STEPS', `第 ${n} 步「图片水印」参数过多（格式：imagewatermark,图片路径,位置,不透明度,宽度%）`);
        }
        if (!a[0]) {
          throw new UserError('INVALID_STEPS', `第 ${n} 步「图片水印」缺少图片路径（格式：imagewatermark,图片路径,位置,不透明度,宽度%）`);
        }
        return normalizeImageWatermarkStep({
          imagePath: a[0],
          position: a[1] === undefined || a[1] === '' ? undefined : a[1],
          opacity: a[2] === undefined || a[2] === '' ? undefined : a[2],
          imageWidthPct: a[3] === undefined || a[3] === '' ? undefined : a[3],
        }, n);
      }
      case 'compress': {
        const step = { op: 'compress' };
        if (a[0]) {
          const m = /^(\d+(?:\.\d+)?)\s*(kb|mb|b)?$/i.exec(a[0]);
          if (!m) throw new UserError('INVALID_STEPS', `第 ${n} 步「压缩」目标大小格式不对：${a[0]}（如 300KB 或 307200）`);
          const unit = (m[2] || 'b').toLowerCase();
          const mult = unit === 'mb' ? 1048576 : unit === 'kb' ? 1024 : 1;
          step.targetBytes = Math.round(Number(m[1]) * mult);
        }
        if (a[1] !== undefined && a[1] !== '') step.quality = a[1];
        return step;
      }
      case 'stripmeta':
        return { op: 'stripMeta' };
      case 'fliph':
        return { op: 'flipH' };
      case 'flipv':
        return { op: 'flipV' };
      default:
        throw new UserError('UNKNOWN_STEP', `第 ${n} 步不支持的处理操作：${parts[0]}（支持：resize / crop / rotate / flipH / flipV / watermark / imagewatermark / rounded / compress / convert / stripMeta）`);
    }
  });
}

function normalizeSteps(rawSteps) {
  let list;
  if (typeof rawSteps === 'string') list = parseStepsText(rawSteps);
  else if (Array.isArray(rawSteps)) list = rawSteps;
  else throw new UserError('INVALID_STEPS', '请至少添加一个处理步骤');
  if (list.length === 0) throw new UserError('INVALID_STEPS', '请至少添加一个处理步骤');
  if (list.length > MAX_MULTI_STEP) throw new UserError('TOO_MANY_STEPS', `多步处理最多 ${MAX_MULTI_STEP} 步，当前 ${list.length} 步`);
  return list.map((raw, i) => {
    const n = i + 1;
    if (!raw || typeof raw !== 'object') throw new UserError('INVALID_STEPS', `第 ${n} 步格式不对`);
    const op = String(raw.op || raw.type || '').trim();
    switch (op) {
      case 'resize':
        return { op, ...normalizeResizeSpec(raw, { allowPercentAuto: true }) };
      case 'crop': {
        const source = raw.crop && typeof raw.crop === 'object' ? raw.crop : raw;
        const crop = parseCropSpecs(source);
        if (!crop.left && !crop.top && !crop.right && !crop.bottom) {
          throw new UserError('INVALID_CROP', `第 ${n} 步「裁剪」请填写 left / top / right / bottom 至少一项`);
        }
        return { op, crop };
      }
      case 'rotate': {
        const deg = parseRotation(raw.deg ?? raw.angle ?? raw.rotate ?? raw.value, `第 ${n} 步旋转角度`, { required: true });
        return { op, deg };
      }
      case 'flipH':
      case 'flipV':
        return { op };
      case 'watermark': {
        const source = raw.watermark && typeof raw.watermark === 'object' ? raw.watermark : raw;
        return { op, wm: normalizeWatermarkOpts(source) };
      }
      case 'rounded':
        return normalizeRoundedStep(raw, n);
      case 'imagewatermark': {
        const source = raw.imagewatermark && typeof raw.imagewatermark === 'object' ? raw.imagewatermark : raw;
        return normalizeImageWatermarkStep(source, n);
      }
      case 'compress': {
        const hasTarget = raw.targetBytes !== undefined && raw.targetBytes !== null && raw.targetBytes !== '';
        let targetBytes = null;
        if (hasTarget) {
          const t = numOf(raw.targetBytes);
          if (!Number.isFinite(t) || t < 1) throw new UserError('INVALID_TARGET', `第 ${n} 步「压缩」的目标大小必须大于 0`);
          targetBytes = Math.round(t);
        }
        let quality;
        if (raw.quality !== undefined && raw.quality !== null && raw.quality !== '') quality = parseQuality(raw.quality);
        if (quality === undefined && !hasTarget) quality = 80;
        let format = null;
        if (raw.format !== undefined && raw.format !== null && raw.format !== '') {
          format = normFormatName(raw.format);
          if (!IMAGE_FORMATS.includes(format)) throw new UserError('INVALID_FORMAT', `第 ${n} 步「压缩」的输出格式无效：${raw.format}`);
        }
        return { op, targetBytes, quality, allowResize: raw.allowResize === undefined ? true : toBool(raw.allowResize), format };
      }
      case 'convert': {
        const format = normFormatName(raw.format);
        if (!IMAGE_FORMATS.includes(format)) {
          throw new UserError('INVALID_FORMAT', `第 ${n} 步「转格式」的输出格式无效：${raw.format}（可选：jpeg / png / webp）`);
        }
        const quality = raw.quality === undefined || raw.quality === null || raw.quality === '' ? undefined : parseQuality(raw.quality);
        return { op, format, quality };
      }
      case 'stripMeta':
        return { op };
      case 'annotate': {
        const shapes = normalizeShapes(raw.shapes);
        return { op, shapes };
      }
      default:
        throw new UserError('UNKNOWN_STEP', `第 ${n} 步不支持的处理操作：${raw.op}（支持：${Object.keys(STEP_LABELS).join(' / ')}）`);
    }
  });
}

/**
 * 压缩到目标体积：先在当前尺寸下二分质量；仍达不到就按 0.85 逐级缩小尺寸再试。
 * protectReadability（默认 true）时短边不得低于 min(480, 当前图短边)，到达下限仍未达标则
 * 返回 { buffer, quality, scale, unreachable:true, minBytes, message }；关闭时沿用 24px 下限，
 * 达不到目标抛 UserError('TARGET_TOO_SMALL')。
 */
async function encodeToTarget(pngBuf, dims, format, targetBytes, { quality, allowResize, protectReadability = true }) {
  let scale = 1;
  const baseQuality = quality || 90;
  const shortSide = Math.min(dims.width, dims.height);
  const minShortSide = protectReadability ? Math.min(480, shortSide) : 24;
  let smallest = null;
  let stoppedByReadability = false;
  const recordSmallest = (buffer, q, sc) => {
    if (!smallest || buffer.length < smallest.buffer.length) smallest = { buffer, quality: q, scale: sc };
  };
  for (let round = 0; round < 64; round += 1) {
    const w = Math.max(1, Math.round(dims.width * scale));
    const h = Math.max(1, Math.round(dims.height * scale));
    const tryEncode = (q) => {
      let p = sharp(pngBuf, { failOn: 'none' });
      if (scale < 1) p = p.resize({ width: w, height: h, fit: 'fill' });
      return encodeWith(p, format, q).toBuffer();
    };
    if (format === 'png') {
      const buf = await tryEncode(100);
      recordSmallest(buf, null, scale);
      if (buf.length <= targetBytes) return { buffer: buf, quality: null, scale };
    } else {
      const lowBuf = await tryEncode(20);
      recordSmallest(lowBuf, 20, scale);
      if (lowBuf.length <= targetBytes) {
        let lo = 21;
        let hi = 100;
        let best = { buffer: lowBuf, quality: 20 };
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const buf = await tryEncode(mid);
          if (buf.length <= targetBytes) {
            best = { buffer: buf, quality: mid };
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        return { ...best, scale };
      }
    }
    if (!allowResize) break;
    const nextScale = scale * 0.85;
    if (shortSide * nextScale < minShortSide) {
      if (protectReadability) stoppedByReadability = true;
      break;
    }
    scale = nextScale;
  }
  if (protectReadability && allowResize && smallest && stoppedByReadability) {
    const minBytes = smallest.buffer.length;
    return {
      ...smallest,
      unreachable: true,
      minBytes,
      message: `无法压到目标；最小约 ${(minBytes / 1024).toFixed(1)} KB；为避免看不清已停止缩小（短边不低于 ${minShortSide}px）`,
    };
  }
  throw new UserError('TARGET_TOO_SMALL', `无法压缩到目标大小（${Math.round(targetBytes / 1024)} KB）以内，请放宽目标或允许缩小尺寸`);
}

/** 圆角透明遮罩（SVG 矩形 rx/ry），配合 dest-in 只保留圆角内像素；半径超过尺寸时自动收敛为半宽/半高。 */
async function renderRoundedMask(w, h, radius) {
  const rx = Math.max(0, Math.min(radius, Math.floor(w / 2), Math.floor(h / 2)));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect x="0" y="0" width="${w}" height="${h}" rx="${rx}" ry="${rx}" fill="#ffffff"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** 多步处理用图片水印：宽度严格按底图短边百分比（缺省 20%），位置/不透明度同 imagewatermark 步骤。 */
async function buildImageWatermarkStepOverlay(step, dims, wmMeta) {
  return renderImageOverlay(step.imagePath, wmMeta, step.opacity, step.position, dims, 3, step.imageWidthPct, { shortSideWidth: true });
}

export async function multiStepImages(files, opts = {}) {
  await assertFiles(files, isImage, '只能处理常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');
  const outDir = requireOutDir(opts);
  const steps = normalizeSteps(opts.steps);
  const protectReadability = toBool(opts.protectReadability, true);
  // 顶层 format/quality 是可选的最终输出覆盖；默认沿用最后一步 convert / compress 的结果
  const finalFormatOpt = parseFormat(opts.format, { def: 'keep' });
  const finalQualityOpt = opts.quality === undefined || opts.quality === null || opts.quality === '' ? null : parseQuality(opts.quality);
  // 预校验水印图片，避免处理到一半才发现素材缺失
  const wmImageMeta = new Map();
  for (const step of steps) {
    if (step.op === 'watermark' && step.wm.imagePath && !wmImageMeta.has(step.wm.imagePath)) {
      wmImageMeta.set(step.wm.imagePath, await loadWatermarkImageMeta(step.wm.imagePath));
    }
    if (step.op === 'imagewatermark' && !wmImageMeta.has(step.imagePath)) {
      wmImageMeta.set(step.imagePath, await loadWatermarkImageMeta(step.imagePath));
    }
  }
  const result = await runFiles(files, opts, 'image-multistep', '多步处理失败', async (input, { blocked }) => {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    if (!meta.width || !meta.height) throw new UserError('UNSUPPORTED_FILE', `无法读取图片：${path.basename(input)}`);
    const dims0 = orientedSize(meta);
    const inputBytes = (await fsp.stat(input)).size;
    const state = {
      width: dims0.width, height: dims0.height,
      format: effectiveFormat(meta, finalFormatOpt),
      quality: finalQualityOpt ?? 90,
      targetBytes: null, allowResize: true, targetStep: null,
    };
    // 统一先摆正并转成 PNG 中间态（保留 alpha 与全部像素）；无几何变换的 stripMeta 也能丢弃元数据
    let cur = await sharp(input, { failOn: 'none', page: 0 }).rotate().png().toBuffer();
    let stepNo = 0;
    let stepLabel = '';
    for (let s = 0; s < steps.length; s += 1) {
      const step = steps[s];
      stepNo = s + 1;
      stepLabel = STEP_LABELS[step.op] || step.op;
      try {
        if (step.op === 'stripMeta') continue;
        if (step.op === 'convert') {
          state.format = step.format;
          if (step.quality !== undefined) state.quality = step.quality;
          continue;
        }
        if (step.op === 'compress') {
          if (step.targetBytes) {
            state.targetBytes = step.targetBytes;
            state.allowResize = step.allowResize;
            state.targetStep = { no: stepNo, label: stepLabel };
          }
          if (step.quality !== undefined) state.quality = step.quality;
          if (step.format) state.format = step.format;
          continue;
        }
        let pipeline = sharp(cur, { failOn: 'none' });
        if (step.op === 'resize') {
          pipeline = applyResize(pipeline, step, state);
        } else if (step.op === 'crop') {
          const rect = cropRectFor(step.crop, state.width, state.height);
          if (rect) pipeline = pipeline.extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
        } else if (step.op === 'rotate') {
          if (step.deg) pipeline = pipeline.rotate(step.deg);
        } else if (step.op === 'flipH') {
          pipeline = pipeline.flop();
        } else if (step.op === 'flipV') {
          pipeline = pipeline.flip();
        } else if (step.op === 'watermark') {
          const overlay = await buildWatermarkOverlay(step.wm, state, wmImageMeta.get(step.wm.imagePath));
          pipeline = pipeline.composite([compositeLayer(overlay)]);
        } else if (step.op === 'imagewatermark') {
          const overlay = await buildImageWatermarkStepOverlay(step, state, wmImageMeta.get(step.imagePath));
          pipeline = pipeline.composite([compositeLayer(overlay)]);
        } else if (step.op === 'rounded') {
          const mask = await renderRoundedMask(state.width, state.height, step.radius);
          pipeline = pipeline.composite([{ input: mask, blend: 'dest-in' }]);
        } else if (step.op === 'annotate') {
          const overlay = renderShapesOverlay(step.shapes, state);
          pipeline = pipeline.composite([{ input: overlay, left: 0, top: 0 }]);
        } else {
          throw new UserError('UNKNOWN_STEP', `不支持的处理操作：${step.op}`);
        }
        const { data, info } = await pipeline.png().toBuffer({ resolveWithObject: true });
        cur = data;
        state.width = info.width;
        state.height = info.height;
      } catch (err) {
        if (err instanceof UserError && err.code === 'UNKNOWN_STEP') throw err;
        const code = errorCodeOf(err, 'UNKNOWN');
        throw new UserError(code, `第 ${stepNo} 步「${stepLabel}」失败：${(err && err.message) || String(err)}`);
      }
    }
    // 顶层 format / quality 作为最终输出覆盖（可选）；否则沿用最后一步 convert / compress 的结果
    if (finalFormatOpt !== 'keep') state.format = finalFormatOpt;
    let finalQuality = finalQualityOpt ?? state.quality;
    let finalBuf;
    let unreachableInfo = {};
    try {
      if (state.targetBytes) {
        const enc = await encodeToTarget(cur, { width: state.width, height: state.height }, state.format, state.targetBytes, {
          quality: finalQuality, allowResize: state.allowResize, protectReadability,
        });
        finalBuf = enc.buffer;
        if (enc.quality !== null) finalQuality = enc.quality;
        if (enc.unreachable) {
          unreachableInfo = {
            unreachable: true, minBytes: enc.minBytes, message: enc.message,
          };
        }
      } else {
        finalBuf = await encodeWith(sharp(cur, { failOn: 'none' }), state.format, finalQuality).toBuffer();
      }
    } catch (err) {
      const target = state.targetStep || { no: stepNo, label: stepLabel };
      throw new UserError(errorCodeOf(err, 'UNKNOWN'), `第 ${target.no} 步「${target.label}」失败：${(err && err.message) || String(err)}`);
    }
    const outMeta = await sharp(finalBuf, { failOn: 'none' }).metadata();
    const out = availablePath(outDir, baseOf(input), FORMAT_EXT[state.format], blocked);
    blocked.add(path.resolve(out));
    await fsp.writeFile(out, finalBuf);
    return {
      output: out, format: state.format, width: outMeta.width, height: outMeta.height,
      originalWidth: dims0.width, originalHeight: dims0.height,
      originalBytes: inputBytes, outputBytes: finalBuf.length,
      quality: finalQuality, steps: steps.map((x) => STEP_LABELS[x.op] || x.op),
      ...unreachableInfo,
    };
  });
  const unreachable = result.items.filter((it) => it.ok && it.minBytes !== undefined);
  if (unreachable.length) {
    result.summary = unreachable.map((it) => `${path.basename(it.input)}：${it.message}`).join('；');
    result.warnings = [
      ...(result.warnings || []),
      ...unreachable.map((it) => `${path.basename(it.input)}：${it.message}`),
    ];
  }
  return result;
}

// ---------------------------------------------------------------------------
// 批量重命名 / 复制改名（F01）
// ---------------------------------------------------------------------------

function formatDateCompact(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
}

/** 为 suffix 策略找不冲突的名字（同时避开已有文件、输入文件和本次已分配目标）。 */
function uniqueRenameTarget(dir, base, ext, blocked, planned) {
  const cleanBase = safeName(base, 'output');
  const cleanExt = ext && ext.startsWith('.') ? ext : (ext ? '.' + ext : '');
  let i = 2;
  for (;;) {
    const candidate = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
    const resolved = path.resolve(candidate);
    if (!fs.existsSync(candidate) && !planned.has(resolved) && !blocked.has(resolved)) return candidate;
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的文件名');
  }
}

export async function batchRenameFiles(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  await assertFiles(files, null);
  const dryRun = toBool(opts.dryRun);
  const inPlace = opts.inPlace === true;
  const cleanSpaces = toBool(opts.cleanSpaces);
  const conflictPolicy = opts.conflictPolicy === undefined || opts.conflictPolicy === null || String(opts.conflictPolicy).trim() === ''
    ? 'suffix' // 与目录/main 的默认一致：重名自动加序号，不覆盖（复核 R5B-02）
    : String(opts.conflictPolicy).trim().toLowerCase();
  if (conflictPolicy !== 'skip' && conflictPolicy !== 'suffix') {
    throw new UserError('INVALID_CONFLICT_POLICY', `冲突处理方式只支持 skip（跳过）或 suffix（追加序号）：${opts.conflictPolicy}`);
  }
  const outDirRaw = typeof opts.outDir === 'string' ? opts.outDir.trim() : '';
  let mode;
  // 原地重命名优先：只要明确 inPlace===true，无论是否传了 outDir 都按原地（与 main 的 rename-preview 完全一致）。
  // outDir 只对非 inPlace 生效；否则“勾了原地、又带着上次的输出目录”会让预览显示原地、实跑却变成复制。
  if (inPlace) mode = 'in-place';
  else if (outDirRaw) mode = 'copy';
  else if (dryRun) mode = 'preview';
  else throw new UserError('OUT_DIR_REQUIRED', '请先选择输出目录；只有明确开启原地重命名（inPlace）时才允许不选输出目录');
  if (!dryRun && mode === 'copy') requireOutDir(opts);

  // 命名规则：pattern 优先；否则 prefix/suffix/useIndex 自动合成；再否则 find/replace 字面量替换
  let pattern = opts.pattern === undefined || opts.pattern === null ? '' : String(opts.pattern).trim();
  const find = opts.find === undefined || opts.find === null ? '' : String(opts.find);
  const replace = opts.replace === undefined || opts.replace === null ? '' : String(opts.replace);
  const prefix = opts.prefix === undefined || opts.prefix === null ? '' : String(opts.prefix);
  const suffix = opts.suffix === undefined || opts.suffix === null ? '' : String(opts.suffix);
  const useIndex = toBool(opts.useIndex);
  if (!pattern && (prefix !== '' || suffix !== '' || useIndex)) {
    pattern = `${prefix}{name}${useIndex ? '_{index}' : ''}${suffix}`;
  }
  const usePattern = pattern !== '';
  if (!usePattern && find === '') throw new UserError('INVALID_PATTERN', '请填写命名规则（如 {name}_{index}、前缀/后缀）或要查找的文字');
  if (usePattern) {
    const allowed = new Set(['name', 'index', 'ext', 'parent', 'date']);
    const re = /\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(pattern))) {
      const inner = m[1];
      const [rawKey, padRaw] = inner.split(':');
      const key = (rawKey || '').trim().toLowerCase();
      if (!allowed.has(key)) {
        throw new UserError('INVALID_PATTERN', `命名规则里有不认识的占位符：{${inner}}（可用：{name} {index} {ext} {parent} {date}）`);
      }
      if (key === 'index' && padRaw !== undefined && !/^\d{1,2}$/.test(padRaw.trim())) {
        throw new UserError('INVALID_PATTERN', `编号位数格式不对：{${inner}}（如 {index:3}）`);
      }
    }
    if (/\{[^}]*$/.test(pattern)) throw new UserError('INVALID_PATTERN', '命名规则里的花括号没有闭合');
  }
  const start = parseIntOpt(opts.start, 1, '起始编号');
  const step = parseIntOpt(opts.step, 1, '编号步长');
  if (step === 0) throw new UserError('INVALID_NUMBER', '编号步长不能为 0');
  if (Math.abs(start) > 1e9 || Math.abs(step) > 1e6) throw new UserError('INVALID_NUMBER', '起始编号或步长超出合理范围');

  // 自然序：photo2 排在 photo10 前面
  const sorted = [...files].sort((a, b) => {
    const c = naturalCompare(path.basename(a), path.basename(b));
    return c !== 0 ? c : naturalCompare(a, b);
  });
  const blocked = new Set(sorted.map((f) => path.resolve(f)));
  const planned = new Set();
  const dateStr = formatDateCompact(new Date());
  const preview = [];
  const plan = [];

  sorted.forEach((input, i) => {
    const ext = path.extname(input);
    const base = path.basename(input, ext);
    const index = start + i * step;
    let newBase;
    if (usePattern) {
      newBase = pattern.replace(/\{([^{}]*)\}/g, (all, inner) => {
        const [rawKey, padRaw] = inner.split(':');
        const key = (rawKey || '').trim().toLowerCase();
        if (key === 'name') return base;
        if (key === 'index') {
          const pad = padRaw !== undefined ? Number(padRaw.trim()) : 0;
          return pad > 0 ? String(index).padStart(pad, '0') : String(index);
        }
        if (key === 'ext') return ext.replace(/^\./, '');
        if (key === 'parent') return path.basename(path.dirname(input));
        if (key === 'date') return dateStr;
        return all;
      });
    } else {
      newBase = base.split(find).join(replace);
    }
    // 规则里已经显式带了与源文件相同的扩展名时不重复追加
    if (ext && newBase.toLowerCase().endsWith(ext.toLowerCase())) newBase = newBase.slice(0, newBase.length - ext.length);
    // cleanSpaces：最终 base 去掉所有空白字符（空格/全角空格/制表符等）后再 safeName
    if (cleanSpaces) newBase = newBase.replace(/\s+/g, '');
    const fallbackBase = cleanSpaces ? (String(base).replace(/\s+/g, '') || 'file') : (base || 'file');
    newBase = safeName(newBase, fallbackBase);
    const name = newBase + ext;
    const targetDir = mode === 'in-place' ? path.dirname(input) : (outDirRaw || path.dirname(input));
    let target = path.join(targetDir, name);
    const resolvedTarget = path.resolve(target);
    const samePath = resolvedTarget === path.resolve(input);

    // 冲突判定：目标已存在、与输入文件同名、或已被本轮另一个文件预定
    let exists = fs.existsSync(target) || planned.has(resolvedTarget) || (blocked.has(resolvedTarget) && !samePath);
    if (samePath) {
      // 名称没变（含 outDir 与源目录相同的情况）：不复制、不改名
      plan.push({ input, target: input, skipped: true, reason: '名称未变', unchanged: true });
      preview.push({ from: input, to: input, exists: true, skipped: true, reason: '名称未变', unchanged: true });
      return;
    }
    if (exists) {
      if (conflictPolicy === 'skip') {
        plan.push({ input, target, skipped: true, reason: '目标已存在' });
        preview.push({ from: input, to: target, exists: true, skipped: true, reason: '目标已存在' });
        return;
      }
      target = uniqueRenameTarget(targetDir, newBase, ext, blocked, planned);
      exists = false;
    }
    planned.add(path.resolve(target));
    plan.push({ input, target, skipped: false });
    preview.push({ from: input, to: target, exists: false });
  });

  if (dryRun) {
    return {
      ok: true, dryRun: true, mode, preview,
      items: preview.map((p) => ({
        input: p.from, output: p.to, ok: true, skipped: !!p.skipped,
        ...(p.skipped ? { reason: p.reason } : {}),
      })),
    };
  }

  const report = makeProgress(opts.onProgress);
  const items = [];
  let renamed = 0;
  let copied = 0;
  let skipped = 0;
  let failed = 0;
  for (let i = 0; i < plan.length; i += 1) {
    const p = plan[i];
    report(i + 1, plan.length, p.input, 'batch-rename');
    if (p.skipped) {
      skipped += 1;
      items.push({ input: p.input, output: p.target, ok: true, skipped: true, reason: p.reason, unchanged: !!p.unchanged });
      continue;
    }
    try {
      if (mode === 'copy') {
        // 计划阶段只做过 existsSync 检查；计划与执行之间目标仍可能被抢占（另一实例/同步盘/用户手动创建）。
        // COPYFILE_EXCL 让“复制改名永不覆盖”成为原子保证，命中 EEXIST 时按 NAME_CONFLICT 记失败项。
        await fsp.copyFile(p.input, p.target, fs.constants.COPYFILE_EXCL);
        copied += 1;
      } else {
        await fsp.rename(p.input, p.target);
        renamed += 1;
      }
      items.push({ input: p.input, output: p.target, ok: true, name: path.basename(p.target) });
    } catch (err) {
      failed += 1;
      const nameConflict = mode === 'copy' && err && err.code === 'EEXIST';
      items.push({
        input: p.input,
        output: p.target,
        ok: false,
        code: nameConflict ? 'NAME_CONFLICT' : errorCodeOf(err, 'UNKNOWN'),
        error: nameConflict ? `目标文件在复制前已出现，未覆盖：${path.basename(p.target)}` : ((err && err.message) || String(err)),
      });
    }
  }
  const hardFailed = items.filter((it) => !it.ok);
  if (hardFailed.length === items.length && items.length > 0) {
    throw new UserError(hardFailed[0].code || 'UNKNOWN', hardFailed[0].error || '批量重命名失败');
  }
  return {
    ok: true, dryRun: false, mode, preview, items,
    copied, renamed, skipped, failed,
  };
}

// ---------------------------------------------------------------------------
// run 通道的两枚纯函数（由 electron/main.mjs 调用；放在本文件是为了不动 run-utils/naming 的归属）
// ---------------------------------------------------------------------------

/**
 * 把结果对象里所有指向旧输出路径的字符串值替换成新路径（R4C-11 全局输出命名模板的深度回填）。
 * - pathMap：Map<旧路径, 新路径> 或普通对象；键按 path.resolve 归一后比较。
 * - 递归遍历普通对象与数组；只有“字符串完整等于某个旧路径”才替换，不改写包含路径的整段文本。
 * - 只处理 result 对象本身：输入路径（input/files 里的源路径、template 等）不在 map 中，因此不会被误改。
 * - 纯函数：返回新对象，不原地修改入参；非普通对象（Buffer/Date/Map 等）与循环引用原样保留。
 */
export function remapOutputPaths(result, pathMap) {
  const entries = pathMap instanceof Map ? [...pathMap.entries()] : Object.entries(pathMap && typeof pathMap === 'object' ? pathMap : {});
  const map = new Map();
  for (const [from, to] of entries) {
    if (typeof from !== 'string' || !from.trim() || typeof to !== 'string' || !to.trim()) continue;
    map.set(path.resolve(from), to);
  }
  if (map.size === 0) return result;
  const seen = new WeakMap();
  const walk = (value) => {
    if (typeof value === 'string') {
      if (!value.trim()) return value;
      const hit = map.get(path.resolve(value));
      return hit === undefined ? value : hit;
    }
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
      const copy = new Array(value.length);
      seen.set(value, copy);
      for (let i = 0; i < value.length; i += 1) copy[i] = walk(value[i]);
      return copy;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const copy = {};
    seen.set(value, copy);
    for (const key of Object.keys(value)) copy[key] = walk(value[key]);
    return copy;
  };
  return walk(result);
}

/** 不应落盘到历史（history.options）的自由文本选项：按工具列出（R4C-15）。只作用于历史，不影响当次任务。 */
const HISTORY_OMIT_OPTIONS = new Map([
  // 二维码内容可能是 WiFi 密码、门禁码或带 token 的链接；生成/解码当时仍用原 options，只从历史里剔除。
  // text 是目录里的选项键；content 是旧版/审计脚本使用的同义键（normalizeOptions 会原样透传目录外字段），一并剔除。
  ['qr-code', ['text', 'content']],
]);

/**
 * 返回可写入历史的 options 副本（按工具剔除敏感自由文本；不修改入参对象）。
 * 其余脱敏（密码类键）与 2KB 截断仍由 run-utils 的 buildHistoryRecord/historyOptionsOf 负责。
 */
export function historyOptionsFor(toolId, options) {
  const src = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const omit = HISTORY_OMIT_OPTIONS.get(toolId);
  if (!omit || omit.length === 0) return src;
  const copy = { ...src };
  for (const key of omit) delete copy[key];
  return copy;
}
