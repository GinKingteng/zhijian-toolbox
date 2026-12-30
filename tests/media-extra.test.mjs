// media-extra 核心测试：I03–I08、I11、I12、F01
// 运行：/tmp/nodeshim/node --test tests/media-extra.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import * as M from '../src/core/media-extra.mjs';

// ---------------------------------------------------------------------------
// 临时目录与测试素材（全部在 os.tmpdir() 内，测试结束清理）
// ---------------------------------------------------------------------------
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-media-extra-'));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(SRC, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const P = (name) => path.join(SRC, name);
const O = (name) => path.join(OUT, name);

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

/** 手工构造一个 2 帧动画 GIF（解码用 clear code，不依赖外部样本）。 */
function buildAnimatedGif(w, h, frames, delayCs = 10) {
  const u16 = (n) => [n & 0xff, (n >> 8) & 0xff];
  const parts = [];
  parts.push(Buffer.from('GIF89a', 'latin1'));
  parts.push(Buffer.from([...u16(w), ...u16(h), 0xF1, 0x00, 0x00]));
  parts.push(Buffer.from([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]));
  parts.push(Buffer.from([0x21, 0xFF, 0x0B]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00]));
  for (const pixels of frames) {
    parts.push(Buffer.from([0x21, 0xF9, 0x04, 0x00, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00]));
    parts.push(Buffer.from([0x2C, ...u16(0), ...u16(0), ...u16(w), ...u16(h), 0x00]));
    const codes = [];
    for (const p of pixels) {
      codes.push(4, p);
    }
    codes.push(5);
    let bitbuf = 0;
    let bitcnt = 0;
    const bytes = [];
    for (const c of codes) {
      bitbuf |= c << bitcnt;
      bitcnt += 3;
      while (bitcnt >= 8) {
        bytes.push(bitbuf & 0xff);
        bitbuf >>= 8;
        bitcnt -= 8;
      }
    }
    if (bitcnt > 0) bytes.push(bitbuf & 0xff);
    parts.push(Buffer.from([2]));
    for (let i = 0; i < bytes.length; i += 255) {
      const chunk = bytes.slice(i, i + 255);
      parts.push(Buffer.from([chunk.length]), Buffer.from(chunk));
    }
    parts.push(Buffer.from([0x00]));
  }
  parts.push(Buffer.from([0x3B]));
  return Buffer.concat(parts);
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

async function rawPixels(input) {
  return sharp(input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}
function px(raw, x, y) {
  const i = (y * raw.info.width + x) * raw.info.channels;
  return [raw.data[i], raw.data[i + 1], raw.data[i + 2], raw.data[i + 3]];
}

// ---------------------------------------------------------------------------
// 生成素材
// ---------------------------------------------------------------------------
await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 220, g: 40, b: 40 } } }).png().toFile(P('photo.png'));
await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 40, g: 120, b: 220 } } }).jpeg({ quality: 95 }).toFile(P('photo.jpg'));
await sharp({ create: { width: 120, height: 80, channels: 3, background: { r: 40, g: 180, b: 90 } } }).webp({ quality: 85 }).toFile(P('photo.webp'));
{
  // 4x2：左红右蓝，用于断言翻转像素
  const buf = Buffer.alloc(4 * 2 * 4);
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const i = (y * 4 + x) * 4;
      const left = x < 2;
      buf[i] = left ? 255 : 0;
      buf[i + 1] = 0;
      buf[i + 2] = left ? 0 : 255;
      buf[i + 3] = 255;
    }
  }
  await sharp(buf, { raw: { width: 4, height: 2, channels: 4 } }).png().toFile(P('lr.png'));
}
await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } }).png().toFile(P('logo.png'));
await sharp({ create: { width: 64, height: 48, channels: 3, background: { r: 10, g: 200, b: 200 } } })
  .withExif({ IFD0: { Make: 'ZhijianCam', Model: 'ZJ-100', DateTime: '2024:05:06 07:08:09' } })
  .jpeg().toFile(P('exif.jpg'));
await sharp({ create: { width: 400, height: 300, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 50 } } })
  .jpeg({ quality: 92 }).toFile(P('noise.jpg'));
await sharp({ create: { width: 200, height: 100, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toFile(P('s1.png'));
await sharp({ create: { width: 160, height: 80, channels: 3, background: { r: 0, g: 255, b: 0 } } }).png().toFile(P('s2.png'));
await sharp({ create: { width: 120, height: 120, channels: 3, background: { r: 0, g: 0, b: 255 } } }).png().toFile(P('s3.png'));
fs.writeFileSync(P('anim.gif'), buildAnimatedGif(8, 8, [new Array(64).fill(1), new Array(64).fill(3)], 10));
fs.writeFileSync(P('broken.png'), '这不是图片文件');

// ---------------------------------------------------------------------------
// I03 resizeImages
// ---------------------------------------------------------------------------
test('resizeImages：按宽适应、不放大、百分比、拉伸、铺满与格式转换', async () => {
  const dir = O('resize');
  const r = await M.resizeImages([P('photo.png'), P('photo.jpg')], { outDir: dir, width: 100 });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2);
  for (const it of r.items) {
    assert.equal(it.ok, true);
    assert.equal(it.width, 100);
    assert.equal(it.height, 50);
    assert.notEqual(path.resolve(it.output), path.resolve(it.input));
    assert.ok(fs.existsSync(it.output));
  }
  assert.equal((await sharp(r.items[0].output).metadata()).format, 'png');
  assert.equal((await sharp(r.items[1].output).metadata()).format, 'jpeg');

  // 不放大：目标宽 400 > 原宽 200，结果保持 200x100
  const noEnlarge = await M.resizeImages([P('photo.png')], { outDir: dir, width: 400 });
  assert.equal(noEnlarge.items[0].width, 200);
  assert.equal(noEnlarge.items[0].height, 100);
  const en = await M.resizeImages([P('photo.png')], { outDir: dir, width: 400, allowEnlarge: true });
  assert.equal(en.items[0].width, 400);
  assert.equal(en.items[0].height, 200);

  // 百分比
  const pct = await M.resizeImages([P('photo.png')], { outDir: dir, mode: 'percent', percent: 50 });
  assert.equal(pct.items[0].width, 100);
  assert.equal(pct.items[0].height, 50);
  // 拉伸
  const st = await M.resizeImages([P('photo.png')], { outDir: dir, mode: 'stretch', width: 50, height: 80, allowEnlarge: true });
  assert.equal(st.items[0].width, 50);
  assert.equal(st.items[0].height, 80);
  // 铺满裁剪（cover）
  const fl = await M.resizeImages([P('photo.png')], { outDir: dir, mode: 'fill', width: 60, height: 60, allowEnlarge: true });
  assert.equal(fl.items[0].width, 60);
  assert.equal(fl.items[0].height, 60);
  // 转 webp
  const wb = await M.resizeImages([P('photo.jpg')], { outDir: dir, width: 80, format: 'webp', quality: 70 });
  assert.equal(wb.items[0].format, 'webp');
  assert.ok(wb.items[0].output.endsWith('.webp'));
  assert.equal((await sharp(wb.items[0].output).metadata()).format, 'webp');
  // 输出不覆盖：同名再跑一次得到 -2 后缀
  const again = await M.resizeImages([P('photo.png')], { outDir: dir, width: 100 });
  assert.notEqual(again.items[0].output, r.items[0].output);
  assert.match(path.basename(again.items[0].output), /^photo-\d+\.png$/);
  assert.ok(fs.existsSync(r.items[0].output));
});

test('resizeImages：参数校验与错误分支', async () => {
  const dir = O('resize-err');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir }), 'INVALID_SIZE');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, width: 0 }), 'INVALID_SIZE');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, width: -10 }), 'INVALID_SIZE');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, width: 100, mode: 'weird' }), 'INVALID_MODE');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, width: 100, format: 'bmp' }), 'INVALID_FORMAT');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, width: 100, quality: 0 }), 'INVALID_QUALITY');
  await rejectsCode(M.resizeImages([P('photo.png')], { width: 100 }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.resizeImages([P('nope.png')], { outDir: dir, width: 100 }), 'FILE_NOT_FOUND');
  await rejectsCode(M.resizeImages([], { outDir: dir, width: 100 }), 'NO_FILES');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, mode: 'percent', percent: 150 }), 'INVALID_SIZE');
  await rejectsCode(M.resizeImages([P('photo.png')], { outDir: dir, mode: 'fill', width: 60 }), 'INVALID_SIZE');
  // 逐项失败：好文件成功、坏文件记 ok:false 并带 warning
  const mixed = await M.resizeImages([P('photo.png'), P('broken.png')], { outDir: O('resize-mixed'), width: 50 });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.items[0].ok, true);
  assert.equal(mixed.items[1].ok, false);
  assert.equal(mixed.items[1].code, 'IMAGE_CORRUPT');
  assert.ok(typeof mixed.items[1].error === 'string' && mixed.items[1].error.length > 0);
  assert.ok(Array.isArray(mixed.warnings) && mixed.warnings.length === 1);
  // 全部失败抛出 UserError
  await rejectsCode(M.resizeImages([P('broken.png')], { outDir: dir, width: 50 }), 'IMAGE_CORRUPT');
});

// ---------------------------------------------------------------------------
// I04 cropRotateImages
// ---------------------------------------------------------------------------
test('cropRotateImages：裁剪（像素/百分比）、旋转、翻转与格式', async () => {
  const dir = O('crop');
  // 像素裁剪：200x100 去掉四周后 160x80
  const crop = await M.cropRotateImages([P('photo.png')], { outDir: dir, left: 10, top: 5, right: 30, bottom: 15 });
  assert.equal(crop.items[0].ok, true);
  assert.equal(crop.items[0].width, 160);
  assert.equal(crop.items[0].height, 80);
  assert.equal(crop.items[0].cropped.left, 10);
  assert.equal(crop.items[0].cropped.width, 160);
  assert.equal((await sharp(crop.items[0].output).metadata()).width, 160);
  // 百分比裁剪
  const pct = await M.cropRotateImages([P('photo.png')], { outDir: dir, left: '10%', top: '10%', right: '10%', bottom: '10%' });
  assert.equal(pct.items[0].width, 160);
  assert.equal(pct.items[0].height, 80);
  // 旋转 90：200x100 → 100x200
  const rot = await M.cropRotateImages([P('photo.png')], { outDir: dir, rotate: 90 });
  assert.equal(rot.items[0].width, 100);
  assert.equal(rot.items[0].height, 200);
  assert.equal(rot.items[0].rotate, 90);
  // 翻转像素：lr.png 左红右蓝，flipH 后左上角变蓝
  const flipH = await M.cropRotateImages([P('lr.png')], { outDir: dir, flipH: true });
  assert.equal(flipH.items[0].width, 4);
  assert.equal(flipH.items[0].height, 2);
  let raw = await rawPixels(flipH.items[0].output);
  let first = px(raw, 0, 0);
  assert.deepEqual(first.slice(0, 3), [0, 0, 255], 'flipH 后左侧应为蓝色');
  // flipV：再对上下不对称的图翻转验证高度不变且内容翻转（用 raw 构造上红下绿的 2x2）
  const tb = Buffer.alloc(2 * 2 * 4);
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < 2; x += 1) {
      const i = (y * 2 + x) * 4;
      tb[i] = y === 0 ? 255 : 0;
      tb[i + 1] = y === 0 ? 0 : 255;
      tb[i + 3] = 255;
    }
  }
  await sharp(tb, { raw: { width: 2, height: 2, channels: 4 } }).png().toFile(P('tb.png'));
  const flipV = await M.cropRotateImages([P('tb.png')], { outDir: dir, flipV: true });
  raw = await rawPixels(flipV.items[0].output);
  assert.deepEqual(px(raw, 0, 0).slice(0, 3), [0, 255, 0], 'flipV 后上方应为绿色');
  // 旋转 + 翻转同时：先旋转后翻转
  const both = await M.cropRotateImages([P('lr.png')], { outDir: dir, rotate: 90, flipH: true });
  assert.equal(both.items[0].width, 2);
  assert.equal(both.items[0].height, 4);
  // 转 jpeg 并指定质量
  const jpg = await M.cropRotateImages([P('photo.png')], { outDir: dir, rotate: 180, format: 'jpeg', quality: 80 });
  assert.equal(jpg.items[0].format, 'jpeg');
  assert.ok(jpg.items[0].output.endsWith('.jpg'));
});

test('cropRotateImages：参数校验与错误分支', async () => {
  const dir = O('crop-err');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { outDir: dir, rotate: 45 }), 'INVALID_ROTATE');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { outDir: dir, rotate: 'abc' }), 'INVALID_ROTATE');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { outDir: dir, left: 'abc' }), 'INVALID_CROP');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { outDir: dir, left: -10 }), 'INVALID_CROP');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { outDir: dir, left: 100, right: 100 }), 'INVALID_CROP');
  await rejectsCode(M.cropRotateImages([P('lr.png')], { outDir: dir, left: 1 }), 'CROP_TOO_SMALL');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { outDir: dir, format: 'tiff' }), 'INVALID_FORMAT');
  await rejectsCode(M.cropRotateImages([P('photo.png')], { rotate: 90 }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.cropRotateImages([P('nope.jpg')], { outDir: dir, rotate: 90 }), 'FILE_NOT_FOUND');
});

// ---------------------------------------------------------------------------
// I05 watermarkImages
// ---------------------------------------------------------------------------
test('watermarkImages：文字（含中文）与图片水印', async () => {
  const dir = O('watermark');
  // 中文文字水印 → PNG（位置和尺寸不变，中心区域像素发生变化）
  const text = await M.watermarkImages([P('photo.png')], {
    outDir: dir, text: '指间轻转 水印', position: 'center', opacity: 0.9, fontSize: 24, color: '#ffffff', format: 'png',
  });
  assert.equal(text.ok, true);
  assert.equal(text.items[0].ok, true);
  assert.equal(text.items[0].width, 200);
  assert.equal(text.items[0].height, 100);
  assert.equal(text.items[0].format, 'png');
  assert.ok(text.items[0].output.endsWith('.png'));
  const before = await rawPixels(P('photo.png'));
  const after = await rawPixels(text.items[0].output);
  let diff = 0;
  for (let i = 0; i < before.data.length; i += before.info.channels) {
    if (before.data[i] !== after.data[i] || before.data[i + 1] !== after.data[i + 1] || before.data[i + 2] !== after.data[i + 2]) diff += 1;
  }
  assert.ok(diff > 100, `文字水印应改变像素，实际变化像素 ${diff}`);
  // 水印在中心：中心点应明显变亮
  const center = px(after, 100, 50);
  assert.ok(center[0] > 100 && center[1] > 100 && center[2] > 100, `中心应为白色水印像素，实际 ${center}`);

  // 四角位置都可运行
  for (const position of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
    const r = await M.watermarkImages([P('photo.png')], { outDir: dir, text: '标注', position, opacity: 0.5, fontSize: 14, format: 'png' });
    assert.equal(r.items[0].ok, true, `${position} 应成功`);
    assert.equal(r.items[0].width, 200);
  }

  // 默认格式沿用输入：jpeg → jpeg
  const jpg = await M.watermarkImages([P('photo.jpg')], { outDir: dir, text: '© 指间', position: 'bottom-right', fontSize: 18 });
  assert.equal(jpg.items[0].ok, true);
  assert.equal(jpg.items[0].format, 'jpeg');
  assert.ok(jpg.items[0].output.endsWith('.jpg'));
  assert.equal((await sharp(jpg.items[0].output).metadata()).format, 'jpeg');
  // webp → webp
  const webp = await M.watermarkImages([P('photo.webp')], { outDir: dir, text: '水印' });
  assert.equal(webp.items[0].format, 'webp');

  // 图片水印：16x16 绿色 logo，放到 bottom-right
  const img = await M.watermarkImages([P('photo.png')], {
    outDir: dir, imagePath: P('logo.png'), position: 'bottom-right', opacity: 1, format: 'png',
  });
  assert.equal(img.items[0].ok, true);
  assert.equal(img.items[0].width, 200);
  assert.equal(img.items[0].height, 100);
  const outRaw = await rawPixels(img.items[0].output);
  // 图片水印放在 bottom-right：取 logo 中心点的像素应为纯绿（缩放后位置由模块计算，扫描右下角 40% 区域找绿色）
  let green = 0;
  for (let y = 60; y < 100; y += 1) {
    for (let x = 160; x < 200; x += 1) {
      const p = px(outRaw, x, y);
      if (p[1] > 200 && p[0] < 60 && p[2] < 60) green += 1;
    }
  }
  assert.ok(green > 20, `右下角应出现绿色图片水印，实际绿色像素 ${green}`);
});

test('watermarkImages：参数校验与错误分支', async () => {
  const dir = O('watermark-err');
  await rejectsCode(M.watermarkImages([P('photo.png')], { outDir: dir }), 'MISSING_WATERMARK');
  await rejectsCode(M.watermarkImages([P('photo.png')], { outDir: dir, text: 'x', opacity: 2 }), 'INVALID_OPACITY');
  await rejectsCode(M.watermarkImages([P('photo.png')], { outDir: dir, text: 'x', position: 'middle' }), 'INVALID_POSITION');
  await rejectsCode(M.watermarkImages([P('photo.png')], { outDir: dir, text: 'x', color: 'not-a-color' }), 'INVALID_COLOR');
  await rejectsCode(M.watermarkImages([P('photo.png')], { outDir: dir, text: 'x', fontSize: 2 }), 'INVALID_FONT_SIZE');
  await rejectsCode(M.watermarkImages([P('photo.png')], { outDir: dir, imagePath: P('missing-logo.png') }), 'WATERMARK_IMAGE_MISSING');
  await rejectsCode(M.watermarkImages([P('photo.png')], { text: 'x' }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.watermarkImages([P('nope.png')], { outDir: dir, text: 'x' }), 'FILE_NOT_FOUND');
  const mixed = await M.watermarkImages([P('photo.png'), P('broken.png')], { outDir: dir, text: '水印', opacity: 0.5, format: 'png' });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.items[0].ok, true);
  assert.equal(mixed.items[1].ok, false);
  assert.ok(mixed.warnings && mixed.warnings.length === 1);
});

// ---------------------------------------------------------------------------
// I06 annotateImages
// ---------------------------------------------------------------------------
test('annotateImages：矩形遮挡与文字标注（数组与字符串两种写法）', async () => {
  const dir = O('annotate');
  // 数组写法：实心黑色矩形 + 白色文字
  const arr = await M.annotateImages([P('photo.png')], {
    outDir: dir,
    shapes: [
      { type: 'rect', x: 10, y: 10, w: 80, h: 40, color: '#000000', opacity: 1 },
      { type: 'text', x: 12, y: 60, text: '标注文字', color: '#ffffff', fontSize: 18, opacity: 0.9 },
    ],
    format: 'png',
  });
  assert.equal(arr.ok, true);
  assert.equal(arr.items[0].ok, true);
  assert.equal(arr.items[0].width, 200);
  assert.equal(arr.items[0].height, 100);
  let raw = await rawPixels(arr.items[0].output);
  const blocked = px(raw, 50, 30);
  assert.deepEqual(blocked.slice(0, 3), [0, 0, 0], '遮挡区域应为纯黑');
  // 遮挡区域之外的右下角保持原红色
  assert.deepEqual(px(raw, 190, 90).slice(0, 3), [220, 40, 40], '未标注区域应保持原色');
  // 文字区域出现了明显亮色像素
  let white = 0;
  for (let y = 55; y < 95; y += 1) {
    for (let x = 0; x < 120; x += 1) {
      const p = px(raw, x, y);
      if (p[0] > 200 && p[1] > 200 && p[2] > 200) white += 1;
    }
  }
  assert.ok(white > 20, `文字标注应出现白色像素，实际 ${white}`);

  // 百分比矩形（红色半透明）
  const pct = await M.annotateImages([P('photo.png')], {
    outDir: dir,
    shapes: [{ type: 'rect', x: '50%', y: '50%', w: '50%', h: '50%', color: '#0000ff', opacity: 1 }],
    format: 'png',
  });
  raw = await rawPixels(pct.items[0].output);
  assert.deepEqual(px(raw, 150, 75).slice(0, 3), [0, 0, 255], '百分比矩形右下区域应为蓝色');
  assert.deepEqual(px(raw, 50, 25).slice(0, 3), [220, 40, 40], '左上区域应保持原色');

  // 字符串写法：rect,0.1,0.1,0.4,0.2,#000000,1 / text,0.1,0.5,汉字,#ffffff
  const str = await M.annotateImages([P('photo.png')], {
    outDir: dir,
    shapes: 'rect,0.1,0.1,0.4,0.2,#000000,1\ntext,0.1,0.5,汉字标注,#ffffff,18,0.9',
    format: 'png',
  });
  assert.equal(str.items[0].ok, true);
  raw = await rawPixels(str.items[0].output);
  assert.deepEqual(px(raw, 50, 25).slice(0, 3), [0, 0, 0], '0.1~0.4 比例矩形覆盖区域应为黑色');
  assert.deepEqual(px(raw, 190, 90).slice(0, 3), [220, 40, 40], '未覆盖区域应保持原色');

  // jpeg 输出
  const jpg = await M.annotateImages([P('photo.jpg')], { outDir: dir, shapes: [{ type: 'rect', x: 0, y: 0, w: 40, h: 20, color: '#000000' }] });
  assert.equal(jpg.items[0].format, 'jpeg');
  assert.ok(jpg.items[0].output.endsWith('.jpg'));
});

test('annotateImages：参数校验与错误分支', async () => {
  const dir = O('annotate-err');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [] }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [{ type: 'circle', x: 0, y: 0, w: 10, h: 10 }] }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [{ type: 'rect', x: 0, y: 0, w: 0, h: 10 }] }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [{ type: 'rect', x: 0, y: 0, w: 10 }] }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [{ type: 'rect', x: 0, y: 0, w: 10, h: 10, opacity: 1.5 }] }), 'INVALID_OPACITY');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [{ type: 'text', x: 0, y: 0, text: '   ' }] }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: [{ type: 'rect', x: 500, y: 500, w: 10, h: 10 }] }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: 'rect,0,0,10' }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { outDir: dir, shapes: 'blur,0,0,10,10' }), 'INVALID_SHAPE');
  await rejectsCode(M.annotateImages([P('photo.png')], { shapes: [{ type: 'rect', x: 0, y: 0, w: 10, h: 10 }] }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.annotateImages([P('nope.png')], { outDir: dir, shapes: [{ type: 'rect', x: 0, y: 0, w: 10, h: 10 }] }), 'FILE_NOT_FOUND');
  const mixed = await M.annotateImages([P('photo.png'), P('broken.png')], { outDir: dir, shapes: [{ type: 'rect', x: 0, y: 0, w: 10, h: 10 }], format: 'png' });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.items[1].ok, false);
});

// ---------------------------------------------------------------------------
// I07 stitchImages
// ---------------------------------------------------------------------------
test('stitchImages：横向/纵向拼接、间距背景、文件名与格式', async () => {
  const dir = O('stitch');
  // 横向：200x100 / 160x80 / 120x120；统一到最大高 120，等比缩放：
  // s1 120 高 → 240 宽；s2 120 高 → 240 宽；s3 120 宽；间距 10 → 240+240+120+20 = 620 宽，高 120
  const h = await M.stitchImages([P('s1.png'), P('s2.png'), P('s3.png')], {
    outDir: dir, direction: 'horizontal', gap: 10, background: '#ffffff', filename: '横拼',
  });
  assert.equal(h.ok, true);
  assert.equal(h.width, 620);
  assert.equal(h.height, 120);
  assert.equal(path.basename(h.output), '横拼.png');
  assert.ok(fs.existsSync(h.output));
  const hMeta = await sharp(h.output).metadata();
  assert.equal(hMeta.width, 620);
  assert.equal(hMeta.height, 120);
  assert.equal(hMeta.format, 'png');
  // 间距处是白色背景
  const rawH = await rawPixels(h.output);
  const gapPx = px(rawH, 243, 60);
  assert.deepEqual(gapPx.slice(0, 3), [255, 255, 255], '间距应为白色背景');
  // 第一张图已缩放到 240 宽、高 120，左上角是红色
  assert.deepEqual(px(rawH, 5, 5).slice(0, 3), [255, 0, 0]);

  // 纵向：统一到最大宽 200；s1 100 高；s2 宽 200 → 高 100；s3 宽 200 → 高 200；间距 5 → 100+100+200+10=410
  const v = await M.stitchImages([P('s1.png'), P('s2.png'), P('s3.png')], {
    outDir: dir, direction: 'vertical', gap: 5, background: '#000000',
  });
  assert.equal(v.width, 200);
  assert.equal(v.height, 410);
  assert.equal(path.basename(v.output), '拼接图.png');
  const rawV = await rawPixels(v.output);
  assert.deepEqual(px(rawV, 10, 102).slice(0, 3), [0, 0, 0], '纵向间距应为黑色背景');
  assert.deepEqual(px(rawV, 10, 10).slice(0, 3), [255, 0, 0]);
  assert.deepEqual(px(rawV, 10, 210).slice(0, 3), [0, 0, 255]);

  // jpeg 输出 + 自定义文件名后缀
  const jpg = await M.stitchImages([P('s1.png'), P('s2.png')], { outDir: dir, format: 'jpeg', quality: 85, filename: '合并结果.jpg' });
  assert.equal(jpg.format, 'jpeg');
  assert.equal(path.basename(jpg.output), '合并结果.jpg');
  assert.equal((await sharp(jpg.output).metadata()).format, 'jpeg');

  // 坏图跳过，剩余 ≥2 张仍可拼接
  const mixed = await M.stitchImages([P('s1.png'), P('broken.png'), P('s2.png')], { outDir: dir, gap: 0 });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.count, 2);
  assert.equal(mixed.items.length, 3);
  assert.equal(mixed.items[1].ok, false);
  assert.ok(mixed.warnings && mixed.warnings.length === 1);
  assert.equal(mixed.width, 400);
  assert.equal(mixed.height, 100);
});

test('stitchImages：参数校验、数量不足与超大尺寸', async () => {
  const dir = O('stitch-err');
  await rejectsCode(M.stitchImages([], { outDir: dir }), 'NO_FILES');
  await rejectsCode(M.stitchImages([P('s1.png')], { outDir: dir }), 'NEED_MORE_FILES');
  await rejectsCode(M.stitchImages([P('s1.png'), P('s2.png')], { outDir: dir, direction: 'diagonal' }), 'INVALID_DIRECTION');
  await rejectsCode(M.stitchImages([P('s1.png'), P('s2.png')], { outDir: dir, gap: -1 }), 'INVALID_GAP');
  // 1.2.0 起拼接支持 WebP 输出（此前选 WebP 会报 INVALID_FORMAT）
  const webp = await M.stitchImages([P('s1.png'), P('s2.png')], { outDir: dir, format: 'webp' });
  assert.equal(webp.format, 'webp');
  assert.equal((await sharp(webp.output).metadata()).format, 'webp');
  await rejectsCode(M.stitchImages([P('s1.png'), P('s2.png')], { outDir: dir, background: 'bogus-color' }), 'INVALID_COLOR');
  await rejectsCode(M.stitchImages([P('s1.png'), P('s2.png')], { direction: 'vertical' }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.stitchImages([P('s1.png'), P('nope.png')], { outDir: dir }), 'FILE_NOT_FOUND');
  // 只有 1 张可用（另一张损坏）→ NEED_MORE_FILES
  await rejectsCode(M.stitchImages([P('s1.png'), P('broken.png')], { outDir: dir }), 'NEED_MORE_FILES');
  // 超大长图：两张 20000x8 横向拼接 = 40000x8，单边超 30000 → TOO_LARGE
  await sharp({ create: { width: 20000, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toFile(P('wide-a.png'));
  await sharp({ create: { width: 20000, height: 8, channels: 3, background: { r: 4, g: 5, b: 6 } } }).png().toFile(P('wide-b.png'));
  await rejectsCode(M.stitchImages([P('wide-a.png'), P('wide-b.png')], { outDir: dir, direction: 'horizontal' }), 'TOO_LARGE');
});

// ---------------------------------------------------------------------------
// I08 processGifs
// ---------------------------------------------------------------------------
test('processGifs：resize / convert / extract / bbox', async () => {
  const dir = O('gif');
  // resize：保持动图（8x8 2 帧 100ms → 16x16 2 帧 200ms）
  const rs = await M.processGifs([P('anim.gif')], { outDir: dir, mode: 'resize', width: 16, allowEnlarge: true });
  assert.equal(rs.ok, true);
  assert.equal(rs.items[0].ok, true);
  assert.equal(rs.items[0].format, 'gif');
  assert.equal(rs.items[0].width, 16);
  assert.equal(rs.items[0].height, 16);
  assert.equal(rs.items[0].frames, 2);
  assert.equal(rs.items[0].durationMs, 200);
  assert.equal(rs.items[0].animated, true);
  assert.equal(rs.items[0].output, path.join(dir, 'anim.gif'));
  const rsMeta = await sharp(rs.items[0].output, { animated: true }).metadata();
  assert.equal(rsMeta.pages, 2);
  assert.equal(rsMeta.width, 16);
  assert.equal(rsMeta.pageHeight, 16);
  assert.deepEqual(rsMeta.delay, [100, 100]);

  // convert：gif → 动画 webp
  const wb = await M.processGifs([P('anim.gif')], { outDir: dir, mode: 'convert', format: 'webp', quality: 80 });
  assert.equal(wb.items[0].ok, true);
  assert.equal(wb.items[0].format, 'webp');
  assert.equal(wb.items[0].frames, 2);
  assert.equal(wb.items[0].durationMs, 200);
  assert.ok(wb.items[0].output.endsWith('.webp'));
  const wbMeta = await sharp(wb.items[0].output, { animated: true }).metadata();
  assert.equal(wbMeta.format, 'webp');
  assert.equal(wbMeta.pages, 2);
  // webp → gif 回切
  const back = await M.processGifs([wb.items[0].output], { outDir: dir, mode: 'convert', format: 'gif' });
  assert.equal(back.items[0].ok, true);
  assert.equal(back.items[0].format, 'gif');
  assert.equal(back.items[0].frames, 2);

  // extract：逐帧导出 PNG 到子目录
  const ex = await M.processGifs([P('anim.gif')], { outDir: dir, mode: 'extract' });
  assert.equal(ex.items[0].ok, true);
  assert.equal(ex.items[0].frames, 2);
  assert.equal(ex.items[0].files.length, 2);
  assert.ok(fs.statSync(ex.items[0].dir).isDirectory());
  for (const f of ex.items[0].files) {
    assert.ok(fs.existsSync(f));
    const m = await sharp(f).metadata();
    assert.equal(m.format, 'png');
    assert.equal(m.width, 8);
    assert.equal(m.height, 8);
  }
  // 第二帧是蓝色（原图第 2 帧全是索引 3 = 蓝色）
  const f2 = await rawPixels(ex.items[0].files[1]);
  assert.deepEqual(px(f2, 0, 0).slice(0, 3), [0, 0, 255]);
  // 再抽一次得到新的 -2 子目录，不覆盖
  const ex2 = await M.processGifs([P('anim.gif')], { outDir: dir, mode: 'extract' });
  assert.notEqual(ex2.items[0].dir, ex.items[0].dir);
  assert.ok(fs.statSync(ex2.items[0].dir).isDirectory());

  // bbox：首帧 PNG + 帧数/时长/循环信息
  const bb = await M.processGifs([P('anim.gif')], { outDir: dir, mode: 'bbox' });
  assert.equal(bb.items[0].ok, true);
  assert.equal(bb.items[0].firstFrame, bb.items[0].output);
  assert.equal(bb.items[0].frames, 2);
  assert.equal(bb.items[0].durationMs, 200);
  assert.equal(bb.items[0].animated, true);
  assert.equal(bb.items[0].width, 8);
  assert.equal(bb.items[0].height, 8);
  assert.equal(bb.items[0].sourceFormat, 'gif');
  assert.equal((await sharp(bb.items[0].output).metadata()).format, 'png');

  // 静态图片也能走 bbox（frames=1）
  const st = await M.processGifs([P('photo.png')], { outDir: dir, mode: 'bbox' });
  assert.equal(st.items[0].ok, true);
  assert.equal(st.items[0].frames, 1);
  assert.equal(st.items[0].animated, false);
});

test('processGifs：参数校验与错误分支', async () => {
  const dir = O('gif-err');
  await rejectsCode(M.processGifs([P('anim.gif')], { outDir: dir, mode: 'blur' }), 'INVALID_MODE');
  await rejectsCode(M.processGifs([P('anim.gif')], { outDir: dir, mode: 'resize' }), 'INVALID_SIZE');
  await rejectsCode(M.processGifs([P('anim.gif')], { outDir: dir, mode: 'convert', format: 'png' }), 'INVALID_FORMAT');
  await rejectsCode(M.processGifs([P('anim.gif')], { mode: 'bbox' }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.processGifs([P('missing.gif')], { outDir: dir, mode: 'bbox' }), 'FILE_NOT_FOUND');
  const mixed = await M.processGifs([P('anim.gif'), P('broken.png')], { outDir: dir, mode: 'bbox' });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.items[0].ok, true);
  assert.equal(mixed.items[1].ok, false);
  assert.ok(mixed.warnings && mixed.warnings.length === 1);
});

// ---------------------------------------------------------------------------
// I11 readImageInfo
// ---------------------------------------------------------------------------
test('readImageInfo：读取元数据、EXIF 摘要与去元数据输出', async () => {
  const dir = O('info');
  // 带 EXIF 的 JPEG（不剥离 → 不产生输出文件）
  const info = await M.readImageInfo([P('exif.jpg')], { outDir: dir });
  assert.equal(info.ok, true);
  const it = info.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.width, 64);
  assert.equal(it.height, 48);
  assert.equal(it.format, 'jpeg');
  assert.ok(it.space);
  assert.equal(it.exif.make, 'ZhijianCam');
  assert.equal(it.exif.model, 'ZJ-100');
  assert.equal(it.exif.dateTime, '2024-05-06 07:08:09');
  assert.equal(it.output, undefined);
  assert.ok(it.metadata && it.metadata.format === 'jpeg');

  // 剥离元数据 → 输出新文件，原文件不动
  const originalBytes = fs.statSync(P('exif.jpg')).size;
  const stripped = await M.readImageInfo([P('exif.jpg')], { outDir: dir, stripMetadata: true });
  assert.equal(stripped.items[0].ok, true);
  assert.equal(stripped.items[0].stripped, true);
  const outFile = stripped.items[0].output;
  assert.ok(outFile && fs.existsSync(outFile));
  assert.ok(path.basename(outFile).includes('去信息'));
  assert.notEqual(path.resolve(outFile), path.resolve(P('exif.jpg')));
  assert.equal(fs.statSync(P('exif.jpg')).size, originalBytes, '原文件不应被改动');
  const outMeta = await sharp(outFile).metadata();
  assert.equal(outMeta.exif, undefined, '输出文件不应再带 EXIF');
  assert.equal(outMeta.format, 'jpeg');
  assert.equal(outMeta.width, 64);
  const strippedInfo = await M.readImageInfo([outFile], { outDir: dir });
  assert.equal(strippedInfo.items[0].exif.make, null);

  // 动图信息：帧数、总时长
  const gif = await M.readImageInfo([P('anim.gif')], { outDir: dir });
  assert.equal(gif.items[0].pages, 2);
  assert.equal(gif.items[0].animated, true);
  assert.equal(gif.items[0].durationMs, 200);
  assert.equal(gif.items[0].width, 8);
  assert.equal(gif.items[0].height, 8);

  // PNG / WebP 也能读数
  const png = await M.readImageInfo([P('photo.png'), P('photo.webp')], { outDir: dir });
  assert.equal(png.items.length, 2);
  assert.equal(png.items[0].width, 200);
  assert.equal(png.items[0].format, 'png');
  assert.equal(png.items[1].format, 'webp');
  assert.equal(png.items[1].width, 120);
  // 非图片扩展名 → 不支持
  await rejectsCode(M.readImageInfo([path.join(SRC, 'notes.txt')], { outDir: dir }), 'FILE_NOT_FOUND');
  fs.writeFileSync(P('notes.txt'), 'hello');
  await rejectsCode(M.readImageInfo([P('notes.txt')], { outDir: dir }), 'UNSUPPORTED_FILE');
  await rejectsCode(M.readImageInfo([], { outDir: dir }), 'NO_FILES');
  await rejectsCode(M.readImageInfo([P('missing.png')], { outDir: dir }), 'FILE_NOT_FOUND');
  await rejectsCode(M.readImageInfo([P('photo.png')]), 'OUT_DIR_REQUIRED');
  const mixed = await M.readImageInfo([P('photo.png'), P('broken.png')], { outDir: dir });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.items[1].ok, false);
  assert.ok(mixed.warnings && mixed.warnings.length === 1);
});

// ---------------------------------------------------------------------------
// I12 multiStepImages
// ---------------------------------------------------------------------------
test('multiStepImages：resize → crop → rotate → watermark → convert → stripMeta', async () => {
  const dir = O('multi');
  const r = await M.multiStepImages([P('photo.jpg')], {
    outDir: dir,
    steps: [
      { op: 'resize', width: 100 },
      { op: 'crop', left: 10, top: 5, right: 10, bottom: 5 },
      { op: 'rotate', deg: 90 },
      { op: 'watermark', text: '指间', position: 'bottom-right', opacity: 0.6, fontSize: 16 },
      { op: 'convert', format: 'webp', quality: 80 },
      { op: 'stripMeta' },
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.items[0].ok, true);
  const it = r.items[0];
  assert.equal(it.format, 'webp');
  assert.equal(it.width, 40);
  assert.equal(it.height, 80);
  assert.equal(it.originalWidth, 200);
  assert.equal(it.originalHeight, 100);
  assert.ok(it.output.endsWith('.webp'));
  assert.equal(it.steps.length, 6);
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 40);
  assert.equal(meta.height, 80);
  assert.equal(meta.exif, undefined);

  // 再次运行不覆盖
  const r2 = await M.multiStepImages([P('photo.jpg')], { outDir: dir, steps: [{ op: 'resize', width: 50 }] });
  assert.equal(r2.items[0].ok, true);
  const r3 = await M.multiStepImages([P('photo.jpg')], { outDir: dir, steps: [{ op: 'resize', width: 50 }] });
  assert.notEqual(r2.items[0].output, r3.items[0].output);
  assert.ok(path.basename(r3.items[0].output).includes('-2'));

  // 顶层 format/quality 覆盖最终输出
  const ov = await M.multiStepImages([P('photo.png')], { outDir: dir, format: 'jpeg', quality: 70, steps: [{ op: 'resize', width: 80 }, { op: 'convert', format: 'webp' }] });
  assert.equal(ov.items[0].format, 'jpeg');
  assert.equal(ov.items[0].width, 80);
  assert.equal(ov.items[0].quality, 70);
  assert.equal((await sharp(ov.items[0].output).metadata()).format, 'jpeg');
});

test('multiStepImages：字符串 steps 写法（catalog textarea 格式）', async () => {
  const dir = O('multi-str');
  const r = await M.multiStepImages([P('photo.jpg')], {
    outDir: dir,
    steps: 'resize,100,fit\nconvert,png,90',
  });
  assert.equal(r.ok, true);
  assert.equal(r.items[0].format, 'png');
  assert.equal(r.items[0].width, 100);
  assert.equal(r.items[0].height, 50);
  assert.equal(r.items[0].quality, 90);

  // 百分比缩放 + 裁剪 + 旋转 + 水印 + 压缩（带单位）+ 去元数据
  const r2 = await M.multiStepImages([P('photo.png')], {
    outDir: dir,
    steps: 'resize,50%\ncrop,10,5,10,5\nrotate,180\nwatermark,水印,center,0.5,12,#ffffff\nstripMeta',
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.items[0].width, 80);
  assert.equal(r2.items[0].height, 40);
  assert.equal(r2.items[0].format, 'png');

  // 噪声大图压到 20KB 以内
  const before = fs.statSync(P('noise.jpg')).size;
  const c = await M.multiStepImages([P('noise.jpg')], {
    outDir: dir,
    steps: 'compress,20KB',
  });
  assert.equal(c.ok, true);
  assert.ok(before > 20000, `噪声原图应大于 20KB，实际 ${before}`);
  assert.equal(c.items[0].format, 'jpeg');
  assert.ok(c.items[0].outputBytes <= 20 * 1024, `压缩后应 ≤ 20KB，实际 ${c.items[0].outputBytes}`);
  assert.ok(fs.statSync(c.items[0].output).size <= 20 * 1024);

  // 目标压到不可能的小（40 字节）→ 单项失败，全部失败抛出 TARGET_TOO_SMALL
  await rejectsCode(M.multiStepImages([P('noise.jpg')], { outDir: dir, steps: [{ op: 'compress', targetBytes: 40, allowResize: false }] }), 'TARGET_TOO_SMALL');
});

test('multiStepImages：参数校验与错误分支', async () => {
  const dir = O('multi-err');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir }), 'INVALID_STEPS');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: [] }), 'INVALID_STEPS');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: [{ op: 'blur', radius: 3 }] }), 'UNKNOWN_STEP');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: 'sharpen,2' }), 'UNKNOWN_STEP');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: [{ op: 'resize', width: 'abc' }] }), 'INVALID_SIZE');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: [{ op: 'convert', format: 'bmp' }] }), 'INVALID_FORMAT');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: [{ op: 'rotate', deg: 33 }] }), 'INVALID_ROTATE');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: [{ op: 'resize', width: 10 }, { op: 'compress', targetBytes: -5 }] }), 'INVALID_TARGET');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: 'watermark' }), 'INVALID_STEPS');
  await rejectsCode(M.multiStepImages([P('photo.png')], { outDir: dir, steps: Array.from({ length: 9 }, () => ({ op: 'resize', width: 50 })) }), 'TOO_MANY_STEPS');
  await rejectsCode(M.multiStepImages([P('photo.png')], { steps: [{ op: 'resize', width: 50 }] }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.multiStepImages([P('nope.png')], { outDir: dir, steps: [{ op: 'resize', width: 50 }] }), 'FILE_NOT_FOUND');
  // 单张损坏：逐项失败
  const mixed = await M.multiStepImages([P('photo.png'), P('broken.png')], { outDir: dir, steps: [{ op: 'resize', width: 50 }] });
  assert.equal(mixed.ok, true);
  assert.equal(mixed.items[0].ok, true);
  assert.equal(mixed.items[1].ok, false);
  assert.ok(Array.isArray(mixed.warnings) && mixed.warnings.length === 1);
});

// ---------------------------------------------------------------------------
// F01 batchRenameFiles
// ---------------------------------------------------------------------------
test('batchRenameFiles：pattern 编号（自然序/起始值/步长）与 find/replace', async () => {
  const dir = O('rename');
  const d = path.join(SRC, 'ren');
  fs.mkdirSync(d, { recursive: true });
  for (const [name, body] of [['b10.txt', 'B10'], ['a.txt', 'A'], ['b2.txt', 'B2']]) fs.writeFileSync(path.join(d, name), body);
  const files = [path.join(d, 'b10.txt'), path.join(d, 'a.txt'), path.join(d, 'b2.txt')];

  // 自然序：a.txt(1) → b2.txt(3) → b10.txt(5)
  const r = await M.batchRenameFiles(files, { outDir: dir, pattern: '{name}_{index}', start: 1, step: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, false);
  assert.equal(r.copied, 3);
  assert.equal(r.renamed, 0);
  assert.equal(r.failed, 0);
  assert.equal(r.items.length, 3);
  const names = r.items.map((it) => path.basename(it.output)).sort();
  assert.deepEqual(names, ['a_1.txt', 'b10_5.txt', 'b2_3.txt']);
  // 内容是复制而不是移动；原文件还在
  for (const f of files) assert.ok(fs.existsSync(f), `原文件应保留：${f}`);
  assert.equal(fs.readFileSync(path.join(dir, 'a_1.txt'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(dir, 'b10_5.txt'), 'utf8'), 'B10');
  assert.equal(r.preview.length, 3);
  assert.equal(r.preview[0].exists, false);
  assert.equal(r.preview[0].from, path.join(d, 'a.txt'));

  // find/replace（字面量，全部匹配）
  const d2 = path.join(SRC, 'ren-find');
  fs.mkdirSync(d2, { recursive: true });
  for (const n of ['banana.txt', 'cat.txt']) fs.writeFileSync(path.join(d2, n), n);
  const r2 = await M.batchRenameFiles([path.join(d2, 'banana.txt'), path.join(d2, 'cat.txt')], { outDir: dir, find: 'a', replace: 'o' });
  assert.deepEqual(r2.items.map((it) => path.basename(it.output)).sort(), ['bonono.txt', 'cot.txt']);

  // prefix / suffix / useIndex 自动合成 pattern
  const r3 = await M.batchRenameFiles([path.join(d2, 'cat.txt')], { outDir: dir, prefix: 'p_', suffix: '_s', useIndex: true });
  assert.equal(path.basename(r3.items[0].output), 'p_cat_1_s.txt');

  // 扩展名占位符与编号补零；扩展名不重复追加
  const r4 = await M.batchRenameFiles([path.join(d2, 'cat.txt')], { outDir: dir, pattern: '{name}-{ext}-{index:3}', start: 7, step: 1 });
  assert.equal(path.basename(r4.items[0].output), 'cat-txt-007.txt');
  // pattern 已显式带扩展名时不再重复追加
  const r5 = await M.batchRenameFiles([path.join(d2, 'cat.txt')], { outDir: dir, pattern: 'renamed-{index}.txt' });
  assert.equal(path.basename(r5.items[0].output), 'renamed-1.txt');
});

test('batchRenameFiles：dryRun 预览、冲突策略、原地重命名', async () => {
  const d = path.join(SRC, 'ren2');
  fs.mkdirSync(d, { recursive: true });
  for (const n of ['p1.txt', 'p2.txt']) fs.writeFileSync(path.join(d, n), n);
  const files = [path.join(d, 'p1.txt'), path.join(d, 'p2.txt')];

  // dryRun：只返回预览，不创建目录、不写文件
  const dryDir = O('rename-dry-not-created');
  const dry = await M.batchRenameFiles(files, { outDir: dryDir, pattern: 'x_{index}', dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.preview.length, 2);
  assert.equal(fs.existsSync(dryDir), false, 'dryRun 不应创建输出目录');
  assert.deepEqual(dry.preview.map((p) => path.basename(p.to)), ['x_1.txt', 'x_2.txt']);
  assert.equal(dry.preview[0].exists, false);
  assert.equal(dry.preview[0].from, files[0]);
  // 没有 outDir 且 dryRun 时只预览原地改名
  const dry2 = await M.batchRenameFiles(files, { pattern: 'y_{index}', dryRun: true });
  assert.equal(dry2.dryRun, true);
  assert.deepEqual(dry2.preview.map((p) => path.basename(p.to)), ['y_1.txt', 'y_2.txt']);
  assert.equal(fs.readFileSync(files[0], 'utf8'), 'p1.txt', 'dryRun 不应改动文件');

  // conflictPolicy=skip：目标已存在则跳过并记录
  const conDir = O('rename-conflict');
  fs.mkdirSync(conDir, { recursive: true });
  fs.writeFileSync(path.join(conDir, 'p1_1.txt'), 'OLD');
  const skip = await M.batchRenameFiles(files, { outDir: conDir, pattern: '{name}_{index}', conflictPolicy: 'skip' });
  assert.equal(skip.ok, true);
  assert.equal(skip.skipped, 1);
  assert.equal(skip.copied, 1);
  const skipped = skip.items.find((it) => it.skipped);
  assert.ok(skipped && skipped.ok === true && skipped.reason);
  assert.equal(path.basename(skipped.output), 'p1_1.txt');
  assert.equal(fs.readFileSync(path.join(conDir, 'p1_1.txt'), 'utf8'), 'OLD', '已存在的目标不应被覆盖');
  // 预览里也标出了 exists
  const skipPreview = skip.preview.find((p) => p.exists);
  assert.ok(skipPreview && skipPreview.skipped === true);
  assert.ok(fs.existsSync(path.join(conDir, 'p2_2.txt')));

  // conflictPolicy=suffix：自动追加 -2
  const suf = await M.batchRenameFiles(files, { outDir: conDir, pattern: '{name}_{index}', conflictPolicy: 'suffix' });
  assert.equal(suf.ok, true);
  assert.equal(suf.copied, 2);
  assert.ok(fs.existsSync(path.join(conDir, 'p1_1-2.txt')), 'suffix 应生成 p1_1-2.txt');
  assert.equal(fs.readFileSync(path.join(conDir, 'p1_1.txt'), 'utf8'), 'OLD', '原目标不应被覆盖');

  // 非法 conflictPolicy
  await rejectsCode(M.batchRenameFiles(files, { outDir: conDir, pattern: 'z_{index}', conflictPolicy: 'overwrite' }), 'INVALID_CONFLICT_POLICY');

  // 没有 outDir 且没有明确 inPlace → 报错
  await rejectsCode(M.batchRenameFiles(files, { pattern: 'z_{index}' }), 'OUT_DIR_REQUIRED');
  await rejectsCode(M.batchRenameFiles(files, { pattern: 'z_{index}', inPlace: 'yes' }), 'OUT_DIR_REQUIRED');

  // 原地重命名：明确 inPlace===true
  const d3 = path.join(SRC, 'ren3');
  fs.mkdirSync(d3, { recursive: true });
  for (const n of ['q1.txt', 'q2.txt']) fs.writeFileSync(path.join(d3, n), n);
  const inPlace = await M.batchRenameFiles([path.join(d3, 'q1.txt'), path.join(d3, 'q2.txt')], { inPlace: true, pattern: 'r_{index}' });
  assert.equal(inPlace.ok, true);
  assert.equal(inPlace.renamed, 2);
  assert.equal(inPlace.copied, 0);
  assert.ok(fs.existsSync(path.join(d3, 'r_1.txt')));
  assert.ok(fs.existsSync(path.join(d3, 'r_2.txt')));
  assert.equal(fs.existsSync(path.join(d3, 'q1.txt')), false);

  // 原地重命名冲突：skip
  const d4 = path.join(SRC, 'ren4');
  fs.mkdirSync(d4, { recursive: true });
  fs.writeFileSync(path.join(d4, 'm1.txt'), 'NEW');
  fs.writeFileSync(path.join(d4, 'm_1.txt'), 'KEEP');
  const ipSkip = await M.batchRenameFiles([path.join(d4, 'm1.txt')], { inPlace: true, pattern: 'm_{index}', conflictPolicy: 'skip' });
  assert.equal(ipSkip.ok, true);
  assert.equal(ipSkip.skipped, 1);
  assert.equal(ipSkip.renamed, 0);
  assert.equal(fs.readFileSync(path.join(d4, 'm_1.txt'), 'utf8'), 'KEEP');
  assert.equal(fs.readFileSync(path.join(d4, 'm1.txt'), 'utf8'), 'NEW', '冲突时原文件应保持不动');
});

test('batchRenameFiles：参数校验与错误分支', async () => {
  const d = path.join(SRC, 'ren-err');
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, 'e1.txt');
  fs.writeFileSync(f, 'x');
  await rejectsCode(M.batchRenameFiles([], { outDir: O('ren-err'), pattern: '{name}' }), 'NO_FILES');
  await rejectsCode(M.batchRenameFiles([path.join(d, 'nope.txt')], { outDir: O('ren-err'), pattern: '{name}' }), 'FILE_NOT_FOUND');
  await rejectsCode(M.batchRenameFiles([f], { outDir: O('ren-err'), pattern: '{name}_{bogus}' }), 'INVALID_PATTERN');
  await rejectsCode(M.batchRenameFiles([f], { outDir: O('ren-err'), pattern: '{name' }), 'INVALID_PATTERN');
  await rejectsCode(M.batchRenameFiles([f], { outDir: O('ren-err') }), 'INVALID_PATTERN');
  await rejectsCode(M.batchRenameFiles([f], { outDir: O('ren-err'), pattern: '{name}_{index}', start: 'abc' }), 'INVALID_NUMBER');
  await rejectsCode(M.batchRenameFiles([f], { outDir: O('ren-err'), pattern: '{name}_{index}', step: 0 }), 'INVALID_NUMBER');
  await rejectsCode(M.batchRenameFiles([f], { outDir: O('ren-err'), pattern: '{index:abc}' }), 'INVALID_PATTERN');
  // 名称未变（outDir 指向同目录、pattern 生成同名）→ 跳过、不复制
  const same = await M.batchRenameFiles([f], { outDir: d, pattern: '{name}' });
  assert.equal(same.ok, true);
  assert.equal(same.skipped, 1);
  assert.equal(same.copied, 0);
  assert.equal(same.items[0].output, f);
});
