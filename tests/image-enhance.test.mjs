// 1.2.0 图片核心增强：D5 格式转换 / D6 压缩画质模式与最小可达 / D7 PDF 转图片 / D10 裁剪单位 / P0-8 输入白名单 / D11 默认值。
// 全部产物写在 /tmp 下，测试结束清理；不依赖任何外部样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { PDFDocument, rgb } from 'pdf-lib';
import { compressImages, convertImages } from '../src/core/image-tools.mjs';
import { pdfToImages } from '../src/core/pdf-tools.mjs';
import { cropRotateImages, resizeImages, processGifs, watermarkImages, annotateImages } from '../src/core/media-extra.mjs';
import { IMAGE_EXTS, isImage, assertFiles } from '../src/core/files.mjs';
import { expandInputs } from '../src/core/inputs.mjs';
import { TOOL_MAP, TOOLS } from '../src/core/tool-catalog.mjs';
import { normalizeOptions } from '../src/core/run-utils.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_SRC = path.join(ROOT, 'electron', 'main.mjs');

let tmp;
let baseJpg;
let basePng;
let svgFile;
let bmpFile;
let heicFile;
let exifJpg;
let bigJpg;
let squarePdf;

function magicOf(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp'
    && ['avif', 'avis'].includes(buf.subarray(8, 12).toString('latin1'))) return 'avif';
  if (buf.length >= 4 && ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a && buf[3] === 0x00)
    || (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a))) return 'tiff';
  if (buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('latin1'))) return 'gif';
  return 'unknown';
}

function makeBmp24(w, h) {
  const row = Math.ceil((w * 3) / 4) * 4;
  const size = 54 + row * h;
  const b = Buffer.alloc(size);
  b.write('BM', 0);
  b.writeUInt32LE(size, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * h, 34);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = 54 + y * row + x * 3;
      b[o] = 255;
      b[o + 1] = 0;
      b[o + 2] = 0;
    }
  }
  return b;
}

async function makeNoise(file, w, h, format = 'jpeg') {
  // 逐像素噪声（确定性伪随机），难压缩，用于触发目标不可达与质量档差异。
  const buf = Buffer.alloc(w * h * 3);
  let s = 123456789;
  for (let i = 0; i < w * h * 3; i += 1) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = (s >>> 16) & 0xff;
  }
  let p = sharp(buf, { raw: { width: w, height: h, channels: 3 } });
  if (format === 'png') p = p.png();
  else if (format === 'webp') p = p.webp({ quality: 95 });
  else p = p.jpeg({ quality: 95, chromaSubsampling: '4:4:4' });
  await p.toFile(file);
}

test.before(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-image-enhance-'));
  baseJpg = path.join(tmp, 'base.jpg');
  basePng = path.join(tmp, 'base.png');
  svgFile = path.join(tmp, 'tiny.svg');
  bmpFile = path.join(tmp, 'tiny.bmp');
  heicFile = path.join(tmp, 'tiny.heic');
  exifJpg = path.join(tmp, 'exif.jpg');
  bigJpg = path.join(tmp, 'big.jpg');
  squarePdf = path.join(tmp, 'square.pdf');
  await makeNoise(baseJpg, 240, 160, 'jpeg');
  await makeNoise(basePng, 240, 160, 'png');
  await fsp.writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="12" viewBox="0 0 20 12"><rect width="20" height="12" fill="#c33"/></svg>');
  await fsp.writeFile(bmpFile, makeBmp24(2, 2));
  await fsp.writeFile(heicFile, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(64)]));
  await sharp({ create: { width: 48, height: 32, channels: 3, background: '#336699' } })
    .withMetadata({ exif: { IFD0: { Make: 'ZhijianTest', Model: 'ImageCore' } } })
    .jpeg()
    .toFile(exifJpg);
  await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#7a8b9c' } }).jpeg().toFile(bigJpg);
  const doc = await PDFDocument.create();
  const page = doc.addPage([72, 72]);
  page.drawRectangle({ x: 8, y: 8, width: 56, height: 56, color: rgb(0.2, 0.4, 0.8) });
  await fsp.writeFile(squarePdf, await doc.save());
});

test.after(async () => {
  for (let i = 0; i < 10; i += 1) {
    try { await fsp.rm(tmp, { recursive: true, force: true }); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
});

// ───────────────────────── D5 图片格式转换 ─────────────────────────
test('D5 目录选项与 sharp 能力一致：支持 jpeg/png/webp/avif/tiff/gif，BMP 已移除', () => {
  const choices = TOOL_MAP['image-convert'].options.find((o) => o.key === 'format').choices.map((c) => c.value);
  assert.deepEqual(choices, ['jpeg', 'png', 'webp', 'avif', 'tiff', 'gif']);
  assert.ok(!choices.includes('bmp'), 'BMP 输出 sharp 不支持，必须从目录移除');
});

test('D5 每个支持格式都有正确的扩展名与魔数', async () => {
  const outDir = path.join(tmp, 'out-convert');
  const cases = [
    ['jpeg', '.jpg', 'jpeg', 'jpeg'],
    ['png', '.png', 'png', 'png'],
    ['webp', '.webp', 'webp', 'webp'],
    ['avif', '.avif', 'avif', 'heif'],
    ['tiff', '.tif', 'tiff', 'tiff'],
    ['gif', '.gif', 'gif', 'gif'],
  ];
  for (const [format, ext, magic, metaFormat] of cases) {
    const res = await convertImages([baseJpg], { outDir, format, quality: 80 });
    const item = res.items[0];
    assert.equal(item.ok, true, `${format} 应转换成功：${item.error || ''}`);
    assert.equal(path.extname(item.output), ext, `${format} 扩展名`);
    const bytes = await fsp.readFile(item.output);
    assert.equal(magicOf(bytes), magic, `${format} 文件魔数`);
    assert.equal(magicOf(bytes) === 'unknown', false);
    const meta = await sharp(item.output).metadata();
    assert.equal(meta.format, metaFormat, `${format} sharp 识别的格式`);
    assert.equal(meta.width, 240);
    assert.equal(meta.height, 160);
  }
});

test('D5 不支持的目标格式明确报错，绝不静默回退；main 不再做三选一回退', async () => {
  const outDir = path.join(tmp, 'out-convert-bad');
  await assert.rejects(
    () => convertImages([baseJpg], { outDir, format: 'bmp' }),
    (e) => e.code === 'INVALID_FORMAT' && /不支持的目标格式：bmp/.test(e.message) && /avif/.test(e.message),
  );
  await assert.rejects(() => convertImages([baseJpg], { outDir, format: 'xyz' }), (e) => e.code === 'INVALID_FORMAT');
  assert.equal(fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0, false, '失败时不应留下输出文件');

  const mainSrc = await fsp.readFile(MAIN_SRC, 'utf8');
  assert.ok(!/\[['"]jpeg['"],\s*['"]png['"],\s*['"]webp['"]\]\.includes\(o\.format\)/.test(mainSrc), 'main 不应再把未知格式静默回退为 WebP');
  assert.ok(/case 'image-convert':[\s\S]*?convertImages\(files, \{/.test(mainSrc));
});

test('D5 stripMeta 开关生效：默认保留元数据，开启后剥离', async () => {
  const outDir = path.join(tmp, 'out-strip');
  const keep = await convertImages([exifJpg], { outDir, format: 'jpeg', stripMeta: false });
  const strip = await convertImages([exifJpg], { outDir, format: 'jpeg', stripMeta: true });
  assert.equal(keep.items[0].stripMeta, false);
  assert.equal(strip.items[0].stripMeta, true);
  const keepMeta = await sharp(keep.items[0].output).metadata();
  const stripMeta = await sharp(strip.items[0].output).metadata();
  assert.ok(keepMeta.exif && keepMeta.exif.length > 0, '未开启 stripMeta 时应保留 EXIF');
  assert.ok(!stripMeta.exif || stripMeta.exif.length === 0, '开启 stripMeta 后不应带 EXIF');
});

test('D5 压缩输出格式非法时明确报错', async () => {
  const outDir = path.join(tmp, 'out-compress-badfmt');
  await assert.rejects(
    () => compressImages([baseJpg], { outDir, targetBytes: 50 * 1024, outFormat: 'avif' }),
    (e) => e.code === 'INVALID_FORMAT' && /不支持的输出格式/.test(e.message),
  );
});

// ───────────────────────── D6 压缩画质模式 / 最小可达 / 取消 ─────────────────────────
test('D6 画质模式按 preset 编码（不缩尺寸），与目标模式结果不同', async () => {
  const outDir = path.join(tmp, 'out-quality');
  const metas = [
    ['small', 55], ['balanced', 78], ['clear', 88], ['max', 100],
  ];
  const results = {};
  for (const [preset, quality] of metas) {
    const res = await compressImages([baseJpg], { outDir, qualityMode: true, preset, outFormat: 'jpeg' });
    const item = res.items[0];
    assert.equal(item.ok, true);
    assert.equal(item.mode, 'quality');
    assert.equal(item.preset, preset);
    assert.equal(item.quality, quality, `${preset} 应映射到画质 ${quality}`);
    assert.equal(item.scale, 1, '画质模式不缩尺寸');
    assert.equal(item.width, 240);
    assert.equal(item.height, 160);
    assert.equal(magicOf(await fsp.readFile(item.output)), 'jpeg');
    results[preset] = item;
  }
  assert.ok(results.small.newBytes < results.balanced.newBytes);
  assert.ok(results.balanced.newBytes < results.clear.newBytes);
  assert.ok(results.clear.newBytes < results.max.newBytes);

  const target = Math.round((results.small.newBytes + results.max.newBytes) / 2);
  const tRes = await compressImages([baseJpg], { outDir, targetBytes: target, outFormat: 'jpeg', allowResize: true });
  const tItem = tRes.items[0];
  assert.equal(tItem.mode, 'target');
  assert.ok(tItem.newBytes <= target, `目标模式应 <= 目标，实际 ${tItem.newBytes}`);
  assert.ok(tItem.quality >= 25 && tItem.quality <= 100);
  assert.notEqual(tItem.mode, 'quality');
  assert.ok(tItem.newBytes < results.max.newBytes);
  assert.notDeepEqual(
    { mode: tItem.mode, bytes: tItem.newBytes, quality: tItem.quality },
    { mode: results.small.mode, bytes: results.small.newBytes, quality: results.small.quality },
  );
});

test('D6 画质模式 PNG 不量化：输出像素与原图一致', async () => {
  const outDir = path.join(tmp, 'out-quality-png');
  const res = await compressImages([basePng], { outDir, qualityMode: true, preset: 'small', outFormat: 'png' });
  const item = res.items[0];
  assert.equal(item.ok, true);
  assert.equal(item.mode, 'quality');
  assert.equal(item.preset, 'small');
  assert.equal(item.quality, null, 'PNG 无损，不体现有损 quality');
  assert.equal(item.scale, 1);
  const inRaw = await sharp(basePng).raw().toBuffer();
  const outRaw = await sharp(item.output).raw().toBuffer();
  assert.equal(inRaw.length, outRaw.length);
  assert.ok(inRaw.equals(outRaw), 'PNG 画质模式不应做调色板量化，像素应逐字节一致');
  assert.equal(magicOf(await fsp.readFile(item.output)), 'png');
});

test('D6 目标不可达：items[] 带 minBytes，summary 给出“无法压到目标；最小约 X KB”，仍写出最小可达文件', async () => {
  const outDir = path.join(tmp, 'out-min');
  const res = await compressImages([baseJpg], {
    outDir, targetBytes: 1024, outFormat: 'jpeg', allowResize: false,
  });
  const item = res.items[0];
  assert.equal(item.ok, true);
  assert.equal(item.unreachable, true);
  assert.equal(item.mode, 'target');
  assert.equal(item.targetBytes, 1024);
  assert.ok(Number.isFinite(item.minBytes) && item.minBytes > 1024, `minBytes 应大于不可达目标，实际 ${item.minBytes}`);
  assert.equal(item.newBytes, item.minBytes);
  assert.ok(fs.existsSync(item.output));
  assert.equal(fs.statSync(item.output).size, item.minBytes);
  assert.equal(magicOf(await fsp.readFile(item.output)), 'jpeg');
  assert.match(res.summary, /无法压到目标；最小约 \d+\.\d KB/);
  assert.ok(Array.isArray(res.warnings) && res.warnings.some((w) => /最小约/.test(w)));
  assert.match(item.message, /无法压到目标；最小约/);
  assert.equal(res.failed, 0);
});

test('D6 取消：signal 预中止与 isCancelled 中途取消都返回 CANCELLED，且不留临时/成品文件', async () => {
  const outDir = path.join(tmp, 'out-cancel');
  await fsp.mkdir(outDir, { recursive: true });
  await assert.rejects(
    () => compressImages([baseJpg], { outDir, qualityMode: true, preset: 'small', signal: AbortSignal.abort() }),
    (e) => e.code === 'CANCELLED',
  );
  let calls = 0;
  await assert.rejects(
    () => compressImages([baseJpg], {
      outDir, qualityMode: true, preset: 'small',
      isCancelled: () => { calls += 1; return calls > 2; },
    }),
    (e) => e.code === 'CANCELLED',
  );
  assert.ok(calls >= 3, '取消检查应在编码前后被调用');
  assert.deepEqual(fs.readdirSync(outDir), [], '取消后输出目录不应有半成品或 .part 残留');
});

// ───────────────────────── D7 PDF 转图片 ─────────────────────────
test('D7 PDF 转图片支持 png/jpeg/webp，DPI 600 输出尺寸 = pt/72*600', async () => {
  const outDir = path.join(tmp, 'out-pdfimg');
  const extOf = { png: '.png', jpeg: '.jpg', webp: '.webp' };
  const metaOf = { png: 'png', jpeg: 'jpeg', webp: 'webp' };
  for (const format of ['png', 'jpeg', 'webp']) {
    const res = await pdfToImages(squarePdf, { outDir, format, dpi: 600 });
    assert.equal(res.format, format);
    assert.equal(res.dpi, 600);
    const img = res.images[0];
    assert.equal(path.extname(img.output), extOf[format]);
    const bytes = await fsp.readFile(img.output);
    assert.equal(magicOf(bytes), format, `${format} 魔数`);
    const meta = await sharp(img.output).metadata();
    assert.equal(meta.format, metaOf[format]);
    assert.equal(meta.width, Math.round((72 / 72) * 600), `${format} dpi=600 宽`);
    assert.equal(meta.height, Math.round((72 / 72) * 600), `${format} dpi=600 高`);
  }
  const low = await pdfToImages(squarePdf, { outDir, format: 'webp', dpi: 72 });
  assert.equal(path.extname(low.images[0].output), '.webp');
  const lowMeta = await sharp(low.images[0].output).metadata();
  assert.equal(lowMeta.width, 72);
  assert.equal(lowMeta.height, 72);
});

test('D7 非法格式明确报错；目录与 main 的 DPI 上限同为 600', async () => {
  const outDir = path.join(tmp, 'out-pdfimg-bad');
  await assert.rejects(
    () => pdfToImages(squarePdf, { outDir, format: 'gif', dpi: 150 }),
    (e) => e.code === 'INVALID_FORMAT' && /不支持的图片格式/.test(e.message),
  );
  const dpiOpt = TOOL_MAP['pdf-to-images'].options.find((o) => o.key === 'dpi');
  assert.equal(dpiOpt.max, 600);
  assert.equal(dpiOpt.min, 72);
  const mainSrc = await fsp.readFile(MAIN_SRC, 'utf8');
  assert.ok(mainSrc.includes('numOr(o.dpi, 150, 72, 600)'), 'main 应把 dpi 夹到 600');
  assert.ok(!mainSrc.includes('numOr(o.dpi, 150, 72, 300)'));
  assert.ok(mainSrc.includes("o.format === undefined || o.format === null ? 'png'"), 'main 应把 png/jpeg/webp 原样交给核心');
});

// ───────────────────────── D10 裁剪单位 ─────────────────────────
test('D10 裁剪框为文本输入，支持 10% / 200px / 纯数字，并保持旧数字兼容', async () => {
  const cropOpts = TOOL_MAP['image-crop-rotate'].options.filter((o) => ['left', 'top', 'right', 'bottom'].includes(o.key));
  assert.equal(cropOpts.length, 4);
  for (const opt of cropOpts) {
    assert.equal(opt.type, 'text', `${opt.key} 应为文本输入`);
    assert.equal(opt.default, '0');
    assert.equal(opt.min, undefined);
    assert.equal(opt.max, undefined);
    assert.equal(opt.placeholder, undefined, '不设双语对象 placeholder，避免渲染层显示 [object Object]');
    assert.ok(opt.hint && opt.hint.zh.includes('%') && opt.hint.en.includes('px'));
  }
  const norm = normalizeOptions('image-crop-rotate', { left: '10%', top: '200px', right: '0', bottom: '0' });
  assert.equal(norm.left, '10%');
  assert.equal(norm.top, '200px');
  assert.equal(norm.right, '0');

  const srcPng = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#4488cc' } }).png().toBuffer();
  const src = path.join(tmp, 'crop-src.png');
  await fsp.writeFile(src, srcPng);
  const outDir = path.join(tmp, 'out-crop');
  const run = (opts) => cropRotateImages([src], { ...normalizeOptions('image-crop-rotate', {}), ...opts, outDir });

  const pct = await run({ left: '10%', top: '10%', right: '0', bottom: '0' });
  assert.equal(pct.items[0].ok, true);
  assert.equal(pct.items[0].width, 360, '10% of 400 宽 + 10% of 300 高');
  assert.equal(pct.items[0].height, 270);
  assert.deepEqual(pct.items[0].cropped, { left: 40, top: 30, width: 360, height: 270 });

  const px = await run({ left: '200px', top: '0', right: '0', bottom: '0' });
  assert.equal(px.items[0].width, 200);
  assert.equal(px.items[0].height, 300);
  assert.deepEqual(px.items[0].cropped, { left: 200, top: 0, width: 200, height: 300 });

  const plain = await run({ left: '10', top: '0', right: '0', bottom: '0' });
  assert.equal(plain.items[0].width, 390, '纯数字按像素');
  const legacy = await run({ left: 10, top: 0, right: 0, bottom: 0 });
  assert.equal(legacy.items[0].width, 390, '旧 number 输入仍按像素兼容');

  await assert.rejects(
    () => run({ left: 'abc', top: '0', right: '0', bottom: '0' }),
    (e) => e.code === 'INVALID_CROP' && /像素数或如 10%/.test(e.message),
  );
});

// ───────────────────────── P0-8 输入格式对齐 ─────────────────────────
test('P0-8 输入白名单：SVG 支持；BMP/HEIC 明确拒绝；目录 kind 与 main 选择器同源', async () => {
  for (const ext of ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.tif', '.tiff', '.avif', '.svg']) {
    assert.ok(IMAGE_EXTS.has(ext), `白名单应包含 ${ext}`);
    assert.equal(isImage(`sample${ext}`), true, `isImage 应接受 ${ext}`);
    assert.equal(isImage(`sample${ext.toUpperCase()}`), true, `扩展名大写也应接受 ${ext}`);
  }
  for (const ext of ['.bmp', '.heic', '.heif']) {
    assert.ok(!IMAGE_EXTS.has(ext), `白名单不应包含 ${ext}`);
    assert.equal(isImage(`sample${ext}`), false);
  }
  await assertFiles([svgFile], isImage, '不支持');
  await assert.rejects(() => assertFiles([bmpFile], isImage, '只能处理常见图片格式'), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(() => assertFiles([heicFile], isImage, '只能处理常见图片格式'), (e) => e.code === 'UNSUPPORTED_FILE');

  // 目录：所有图片文件类工具（除仅 PDF 输入的 pdf-to-images）kind 都是 images。
  for (const tool of TOOLS.filter((t) => t.cat === 'image' && t.id !== 'pdf-to-images')) {
    assert.equal(tool.kind, 'images', `${tool.id} 的 kind 应为 images`);
  }
  // main：picker 白名单从 IMAGE_EXTS 派生，不再另写一份。
  const mainSrc = await fsp.readFile(MAIN_SRC, 'utf8');
  assert.ok(mainSrc.includes('import { baseOf, extOf, IMAGE_EXTS } from'), 'main 应导入 IMAGE_EXTS');
  assert.ok(mainSrc.includes('const IMG = [...IMAGE_EXTS].map('), 'main filtersFor 应从 IMAGE_EXTS 派生');
  assert.ok(!/const IMG = \['jpg', 'jpeg'/.test(mainSrc), 'main 不应保留第二份硬编码 IMG 列表');

  // SVG 实际可转换输出
  const outDir = path.join(tmp, 'out-svg');
  const res = await convertImages([svgFile], { outDir, format: 'png' });
  const item = res.items[0];
  assert.equal(item.ok, true, `SVG 应可转换：${item.error || ''}`);
  assert.equal(path.extname(item.output), '.png');
  assert.equal(magicOf(await fsp.readFile(item.output)), 'png');
  const meta = await sharp(item.output).metadata();
  assert.equal(meta.width, 20);
  assert.equal(meta.height, 12);

  // BMP / HEIC 在输入展开阶段也明确报错（不是静默丢弃/回退）
  await assert.rejects(
    () => expandInputs([bmpFile], true, false),
    (e) => e.code === 'UNSUPPORTED_FILE' && /不支持的文件/.test(e.message) && /图片/.test(e.message),
  );
  await assert.rejects(
    () => expandInputs([heicFile], true, false),
    (e) => e.code === 'UNSUPPORTED_FILE' && /不支持的文件/.test(e.message),
  );
  await assert.rejects(
    () => convertImages([bmpFile], { outDir, format: 'png' }),
    (e) => e.code === 'UNSUPPORTED_FILE' && /只能处理常见图片格式/.test(e.message),
  );
});

// ───────────────────────── D11 默认值 ─────────────────────────
test('D11 图片默认参数：改尺寸与动图默认可直接运行；加水印/标注给出明确指引', async () => {
  // 改尺寸：默认 width=1024（原 0,0 直接运行报错）
  const resizeTool = TOOL_MAP['image-resize'];
  assert.equal(resizeTool.options.find((o) => o.key === 'width').default, 1024);
  const rOut = path.join(tmp, 'out-default-resize');
  const rOpts = normalizeOptions('image-resize', {});
  // main 会把 0 归一为 undefined（“不指定”），这里按 main 的同一规则调用核心。
  const pos = (v) => (Number(v) > 0 ? Number(v) : undefined);
  const rRes = await resizeImages([bigJpg], { ...rOpts, width: pos(rOpts.width), height: pos(rOpts.height), outDir: rOut });
  assert.equal(rRes.items[0].ok, true);
  assert.equal(rRes.items[0].width, 1024);
  assert.equal(rRes.items[0].height, 768);

  // 动图处理：默认 width=1024（原 0 直接运行报“宽度必须是大于 0 的像素数”）
  const gifTool = TOOL_MAP['image-gif'];
  const widthOpt = gifTool.options.find((o) => o.key === 'width');
  assert.equal(widthOpt.default, 1024);
  assert.equal(widthOpt.min, 1);
  assert.ok(!/0 保持|0 keeps/.test(`${widthOpt.label.zh} ${widthOpt.label.en}`), '文案不应再承诺 0 保持');
  const gOut = path.join(tmp, 'out-default-gif');
  const gRes = await processGifs([baseJpg], { ...normalizeOptions('image-gif', {}), outDir: gOut });
  assert.equal(gRes.items[0].ok, true, gRes.items[0].error || '');

  // 压缩默认（500 KB + 保持原格式）可直接运行
  const cOpts = normalizeOptions('image-compress', {});
  assert.equal(cOpts.qualityMode, false);
  assert.equal(cOpts.targetValue, 500);
  const cOut = path.join(tmp, 'out-default-compress');
  const cRes = await compressImages([baseJpg], {
    ...cOpts, outDir: cOut,
    targetBytes: cOpts.targetValue * (String(cOpts.targetUnit).toUpperCase() === 'MB' ? 1048576 : 1024),
  });
  assert.equal(cRes.items[0].ok, true);

  // 必须由用户填内容的水印/标注：默认参数给出清晰中文指引（非裸英文）
  const wOut = path.join(tmp, 'out-default-watermark');
  await assert.rejects(
    () => watermarkImages([baseJpg], { ...normalizeOptions('image-watermark', {}), outDir: wOut }),
    (e) => e.code === 'MISSING_WATERMARK' && /水印/.test(e.message),
  );
  const aOut = path.join(tmp, 'out-default-annotate');
  await assert.rejects(
    () => annotateImages([baseJpg], { ...normalizeOptions('image-annotate', {}), outDir: aOut }),
    (e) => e.code === 'INVALID_SHAPE' && /标注/.test(e.message),
  );
});
