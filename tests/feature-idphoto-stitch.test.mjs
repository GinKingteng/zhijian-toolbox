// 1.2.0 新工具/增强测试：I13 证件照排版（image-idphoto）与 I07 拼接图片（image-stitch 网格/九宫格/WebP）
// 运行：/Applications/裁页入画.app/Contents/Resources/bin/node --test tests/feature-idphoto-stitch.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import sharp from 'sharp';
import { makeIdPhotos, ID_PHOTO_SPECS, ID_PHOTO_PAPERS, PAPER_DPI, PAPER_MARGIN_MM, PAPER_GAP_MM } from '../src/core/photo-id.mjs';
import { stitchImages } from '../src/core/media-extra.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-feature-idphoto-stitch-'));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(SRC, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const P = (name) => path.join(SRC, name);
const O = (name) => path.join(OUT, name);
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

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
/** JPEG 有损编码后的颜色近似断言（容差 tol）。 */
function near(actual, want, msg = '', tol = 12) {
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(actual[i] - want[i]) <= tol, `${msg}：${actual.slice(0, 3)} 应接近 ${want}`);
  }
}
function solid(w, h, r, g, b) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r, g, b } } }).png();
}

// 夹具：400×200 宽图（左半红、右半蓝）+ 各种尺寸的纯色图
{
  const W = 400;
  const H = 200;
  const buf = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 3;
      const left = x < W / 2;
      buf[i] = left ? 255 : 0;
      buf[i + 1] = 0;
      buf[i + 2] = left ? 0 : 255;
    }
  }
  await sharp(buf, { raw: { width: W, height: H, channels: 3 } }).png().toFile(P('wide.png'));
}
await solid(40, 20, 255, 0, 0).toFile(P('st-a.png')); // 红
await solid(30, 60, 0, 255, 0).toFile(P('st-b.png')); // 绿
await solid(20, 20, 0, 0, 255).toFile(P('st-c.png')); // 蓝
await solid(50, 30, 255, 255, 0).toFile(P('st-d.png')); // 黄
for (let i = 1; i <= 9; i += 1) await solid(20, 20, 30 * i, 60, 200).toFile(P(`n${i}.png`));

// ===========================================================================
// I13 image-idphoto
// ===========================================================================
test('image-idphoto：一寸 300DPI 居中裁剪（cover）→ 295×413 JPEG，DPI 元数据 300，原图未改', async () => {
  const src = P('wide.png');
  const before = fs.readFileSync(src);
  const out = O('id-cover');
  const r = await makeIdPhotos([src], { outDir: out, spec: '1inch', dpi: 300, fit: 'cover', layout: 'single' });
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(path.basename(it.output), 'wide-证件照.jpg');
  assert.equal(it.width, 295);
  assert.equal(it.height, 413);
  assert.equal(it.dpi, 300);
  assert.equal(it.format, 'jpeg');
  assert.equal(it.layout, undefined);
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.width, 295);
  assert.equal(meta.height, 413);
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.density, 300, 'JPEG 元数据 DPI 应为 300');
  // cover 取中间：400×200 → 按高放大的中间裁切，左右两半颜色都在
  const raw = await rawPixels(it.output);
  const left = px(raw, 5, 200);
  const right = px(raw, 290, 200);
  near(left, [255, 0, 0], '左侧应为红色');
  near(right, [0, 0, 255], '右侧应为蓝色（居中裁剪填满）');
  // 原图未被修改
  assert.ok(before.equals(fs.readFileSync(src)));
});

test('image-idphoto：规格换算（大一寸/二寸/小二寸/自定义像素）与 DPI 校验', async () => {
  const src = P('wide.png');
  const out = O('id-specs');
  const cases = [
    { spec: 'big1inch', dpi: 300, w: 390, h: 567 },
    { spec: '2inch', dpi: 300, w: 413, h: 579 },
    { spec: 'small2inch', dpi: 300, w: 413, h: 531 },
    { spec: '1inch', dpi: 600, w: 591, h: 827 },
    { spec: 'custom', custom: '600x800', dpi: 300, w: 600, h: 800 },
    { spec: 'custom', custom: '300 × 420', dpi: 150, w: 300, h: 420 },
  ];
  assert.deepEqual(Object.keys(ID_PHOTO_SPECS), ['1inch', 'big1inch', '2inch', 'small2inch']);
  for (const c of cases) {
    const r = await makeIdPhotos([src], { outDir: out, spec: c.spec, dpi: c.dpi, custom: c.custom, fit: 'contain', pad: 'white' });
    const it = r.items[0];
    assert.equal(it.width, c.w, `${c.spec}@${c.dpi} 宽`);
    assert.equal(it.height, c.h, `${c.spec}@${c.dpi} 高`);
    const meta = await sharp(it.output).metadata();
    assert.equal(meta.width, c.w);
    assert.equal(meta.height, c.h);
    assert.equal(meta.density, c.dpi);
  }
  // 非法规格 / DPI / 自定义
  await rejectsCode(makeIdPhotos([src], { outDir: out, spec: 'passport' }), 'INVALID_SPEC');
  await rejectsCode(makeIdPhotos([src], { outDir: out, dpi: 100 }), 'INVALID_DPI');
  await rejectsCode(makeIdPhotos([src], { outDir: out, dpi: 900 }), 'INVALID_DPI');
  await rejectsCode(makeIdPhotos([src], { outDir: out, spec: 'custom', custom: 'abc' }), 'INVALID_CUSTOM_SIZE');
  await rejectsCode(makeIdPhotos([src], { outDir: out, fit: 'stretch' }), 'INVALID_FIT');
  await rejectsCode(makeIdPhotos([src], { outDir: out, pad: 'black' }), 'INVALID_PAD');
  await rejectsCode(makeIdPhotos([src], { outDir: out, layout: 'a4' }), 'INVALID_LAYOUT');
  await rejectsCode(makeIdPhotos([], { outDir: out }), 'NO_FILES');
});

test('image-idphoto：contain 留白（white → JPEG 四角白；transparent → PNG 透明角）', async () => {
  const src = P('wide.png');
  const out = O('id-contain');
  // 白底留白：宽图 400×200 → 放进 295×413 时上下留白
  const r = await makeIdPhotos([src], { outDir: out, spec: '1inch', fit: 'contain', pad: 'white' });
  const it = r.items[0];
  assert.equal(it.format, 'jpeg');
  assert.ok(it.output.endsWith('.jpg'));
  const raw = await rawPixels(it.output);
  near(px(raw, 5, 5), [255, 255, 255], '左上角应为白色留白');
  near(px(raw, 5, 407), [255, 255, 255], '左下角应为白色留白');
  near(px(raw, 5, 206), [255, 0, 0], '中间行左侧应是原图红色');
  near(px(raw, 290, 206), [0, 0, 255], '中间行右侧应是原图蓝色');
  // 透明留白：只支持 PNG → 输出 .png，四角 alpha 0
  const r2 = await makeIdPhotos([src], { outDir: out, spec: '1inch', fit: 'contain', pad: 'transparent' });
  const it2 = r2.items[0];
  assert.equal(it2.format, 'png');
  assert.ok(it2.output.endsWith('.png'));
  const meta2 = await sharp(it2.output).metadata();
  assert.equal(meta2.format, 'png');
  assert.equal(meta2.width, 295);
  assert.equal(meta2.height, 413);
  const raw2 = await rawPixels(it2.output);
  assert.equal(px(raw2, 5, 5)[3], 0, '透明留白的角应为 alpha 0');
  assert.equal(px(raw2, 5, 407)[3], 0);
  assert.equal(px(raw2, 5, 206)[3], 255, '照片内容区域应为不透明');
  // cover 时 pad 不生效（仍输出 JPEG）
  const r3 = await makeIdPhotos([src], { outDir: out, spec: '1inch', fit: 'cover', pad: 'transparent' });
  assert.equal(r3.items[0].format, 'jpeg');
});

test('image-idphoto：相纸排版（6 寸 1200×1800 / 5 寸 1050×1500，3×3=9 张；600DPI → 1×2=2 张）', async () => {
  const src = P('wide.png');
  const out = O('id-layout');
  const r = await makeIdPhotos([src], { outDir: out, spec: '1inch', dpi: 300, fit: 'cover', layout: 'photo6' });
  const it = r.items[0];
  assert.deepEqual({ width: ID_PHOTO_PAPERS.photo6.width, height: ID_PHOTO_PAPERS.photo6.height }, { width: 1200, height: 1800 });
  assert.equal(PAPER_DPI, 300);
  assert.equal(it.layout.paper, 'photo6');
  assert.equal(it.layout.width, 1200);
  assert.equal(it.layout.height, 1800);
  assert.equal(it.layout.cols, 3);
  assert.equal(it.layout.rows, 3);
  assert.equal(it.layout.count, 9);
  assert.equal(it.layout.photos, 9);
  assert.equal(it.layout.dpi, 300);
  assert.equal(PAPER_MARGIN_MM, 3);
  assert.equal(PAPER_GAP_MM, 3);
  assert.equal(it.layout.gap, Math.round((PAPER_GAP_MM * PAPER_DPI) / 25.4));
  assert.equal(path.basename(it.layout.output), 'wide-排版.jpg');
  const m = await sharp(it.layout.output).metadata();
  assert.equal(m.width, 1200);
  assert.equal(m.height, 1800);
  assert.equal(m.format, 'jpeg');
  assert.equal(m.density, 300);
  assert.equal(fs.existsSync(it.output), true, '单张与排版图都要输出');
  assert.deepEqual(r.outputs.map((p) => path.basename(p)), ['wide-证件照.jpg', 'wide-排版.jpg']);
  assert.ok(r.notes.some((n) => n.includes('9 张')));
  // 排版图：整体居中，留边为白；第一张照片左上区域为红色
  const raw = await rawPixels(it.layout.output);
  near(px(raw, 5, 5), [255, 255, 255], '相纸留边应为白底', 4);
  const totalW = 3 * 295 + 2 * it.layout.gap;
  const totalH = 3 * 413 + 2 * it.layout.gap;
  const startX = Math.round((1200 - totalW) / 2);
  const startY = Math.round((1800 - totalH) / 2);
  near(px(raw, startX + 10, startY + 10), [255, 0, 0], '第一张照片左上应为原图红色');
  // 第二张照片（同行第二列）左上角也是红色（同一张图重复铺满）
  near(px(raw, startX + 295 + it.layout.gap + 10, startY + 10), [255, 0, 0], '第二张照片左上应为原图红色');
  // 5 寸相纸
  const r5 = await makeIdPhotos([src], { outDir: out, spec: '1inch', dpi: 300, layout: 'photo5' });
  assert.equal(r5.items[0].layout.width, 1050);
  assert.equal(r5.items[0].layout.height, 1500);
  assert.equal(r5.items[0].layout.count, 9);
  const m5 = await sharp(r5.items[0].layout.output).metadata();
  assert.equal(m5.width, 1050);
  assert.equal(m5.height, 1500);
  // 600DPI：一寸 591×827 → 6 寸纸 1 列 × 2 行
  const r600 = await makeIdPhotos([src], { outDir: out, spec: '1inch', dpi: 600, layout: 'photo6' });
  assert.equal(r600.items[0].width, 591);
  assert.equal(r600.items[0].height, 827);
  assert.equal(r600.items[0].layout.cols, 1);
  assert.equal(r600.items[0].layout.rows, 2);
  assert.equal(r600.items[0].layout.count, 2);
  assert.ok(r600.notes.some((n) => n.includes('2 张')));
});

test('image-idphoto：照片放不下相纸 → PHOTO_TOO_LARGE；批量单项失败记录', async () => {
  const src = P('wide.png');
  const out = O('id-too-large');
  await rejectsCode(makeIdPhotos([src], { outDir: out, spec: 'custom', custom: '1500x2000', layout: 'photo6' }), 'PHOTO_TOO_LARGE');
  // 坏文件与好文件混合：好文件成功，坏文件记入 items
  const bad = P('bad.png');
  fs.writeFileSync(bad, 'not an image');
  const r = await makeIdPhotos([src, bad], { outDir: out, spec: '1inch' });
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[1].ok, false);
  assert.equal(r.failed, 1);
  assert.ok(r.warnings.some((w) => w.includes('bad.png')));
});

// ===========================================================================
// I07 image-stitch 网格 / 九宫格 / WebP
// ===========================================================================
test('stitchImages：grid cols=2 → 4 张图 2×2 网格，尺寸含 gap，居中留白填底色', async () => {
  const out = O('st-grid');
  const files = [P('st-a.png'), P('st-b.png'), P('st-c.png'), P('st-d.png')];
  const r = await stitchImages(files, { outDir: out, mode: 'grid', cols: 2, gap: 10, bg: '#ffffff' });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'grid');
  assert.equal(r.count, 4);
  assert.equal(r.cols, 2);
  assert.equal(r.rows, 2);
  assert.equal(r.cellWidth, 50);
  assert.equal(r.cellHeight, 60);
  // 画布 = 2*50 + 1*10 = 110；2*60 + 1*10 = 130
  assert.equal(r.width, 110);
  assert.equal(r.height, 130);
  assert.equal(path.basename(r.output), '拼接图.png');
  const meta = await sharp(r.output).metadata();
  assert.equal(meta.width, 110);
  assert.equal(meta.height, 130);
  const raw = await rawPixels(r.output);
  // 格子间的 gap 是底色
  assert.deepEqual(px(raw, 55, 5).slice(0, 3), [255, 255, 255], '列间距应为底色');
  assert.deepEqual(px(raw, 55, 125).slice(0, 3), [255, 255, 255], '行间距应为底色');
  // 第一格：红图 40×20 等比缩到 50×25，在 60 高的格子里垂直居中（上下留白）
  assert.deepEqual(px(raw, 5, 5).slice(0, 3), [255, 255, 255], '格内上方留白');
  assert.deepEqual(px(raw, 5, 30).slice(0, 3), [255, 0, 0], '第一格图像是红色');
  assert.deepEqual(px(raw, 5, 55).slice(0, 3), [255, 255, 255], '格内下方留白');
  // 第二格：绿图 30×60 → 在 50 宽格子里水平居中（左右留白，x=60..109 的格子，图占 70..99）
  assert.deepEqual(px(raw, 62, 30).slice(0, 3), [255, 255, 255], '第二格左侧留白');
  assert.deepEqual(px(raw, 80, 30).slice(0, 3), [0, 255, 0], '第二格图像是绿色');
  // 第三格（第二行第一列）：蓝图 20×20 → 50×60 居中
  assert.deepEqual(px(raw, 25, 90).slice(0, 3), [0, 0, 255], '第三格是蓝色');
  // 第四格：黄图 50×30 → 居中
  assert.deepEqual(px(raw, 85, 92).slice(0, 3), [255, 255, 0], '第四格是黄色');
});

test('stitchImages：grid 底色 bg 生效、列数默认 3 自动行数、空位保留底色', async () => {
  const out = O('st-grid-bg');
  const files = [P('st-a.png'), P('st-b.png'), P('st-c.png'), P('st-d.png')];
  const r = await stitchImages(files, { outDir: out, mode: 'grid', cols: 2, gap: 0, bg: '#000000' });
  assert.equal(r.width, 100);
  assert.equal(r.height, 120);
  let raw = await rawPixels(r.output);
  assert.deepEqual(px(raw, 5, 5).slice(0, 3), [0, 0, 0], '格内留白用 bg 黑色');
  assert.deepEqual(px(raw, 45, 5).slice(0, 3), [0, 0, 0]);
  // 不传 cols → 默认 3 列；4 张 → 自动 2 行
  const r2 = await stitchImages(files, { outDir: out, mode: 'grid' });
  assert.equal(r2.cols, 3);
  assert.equal(r2.rows, 2);
  assert.equal(r2.width, 150);
  assert.equal(r2.height, 120);
  // 显式行数 2 列 × 3 行（4 张 + 2 个空格），空格保留底色
  const r3 = await stitchImages(files, { outDir: out, mode: 'grid', cols: 2, rows: 3, gap: 0, bg: '#00ff00' });
  assert.equal(r3.cols, 2);
  assert.equal(r3.rows, 3);
  assert.equal(r3.width, 100);
  assert.equal(r3.height, 180);
  raw = await rawPixels(r3.output);
  assert.deepEqual(px(raw, 80, 150).slice(0, 3), [0, 255, 0], '空格子应为底色绿色');
  // 行数不够放 → INVALID_ROWS
  await rejectsCode(stitchImages(files, { outDir: out, mode: 'grid', cols: 2, rows: 1 }), 'INVALID_ROWS');
  // 非法参数
  await rejectsCode(stitchImages(files, { outDir: out, mode: 'mosaic' }), 'INVALID_MODE');
  await rejectsCode(stitchImages(files, { outDir: out, mode: 'grid', cols: 0 }), 'INVALID_COLS');
  await rejectsCode(stitchImages(files, { outDir: out, mode: 'grid', cols: 13 }), 'INVALID_COLS');
  await rejectsCode(stitchImages(files, { outDir: out, mode: 'grid', rows: -1 }), 'INVALID_ROWS');
  await rejectsCode(stitchImages(files, { outDir: out, mode: 'grid', cols: 2.5 }), 'INVALID_COLS');
});

test('stitchImages：nine 九宫格固定 3×3（9 张与 4 张）；不足 2 张仍报 NEED_MORE_FILES', async () => {
  const out = O('st-nine');
  const nine = Array.from({ length: 9 }, (_, i) => P(`n${i + 1}.png`));
  const r = await stitchImages(nine, { outDir: out, mode: 'nine', cols: 2, rows: 5, gap: 0 });
  // nine 固定 3×3，忽略 cols/rows
  assert.equal(r.mode, 'nine');
  assert.equal(r.cols, 3);
  assert.equal(r.rows, 3);
  assert.equal(r.cellWidth, 20);
  assert.equal(r.cellHeight, 20);
  assert.equal(r.width, 60);
  assert.equal(r.height, 60);
  assert.equal(r.count, 9);
  const meta = await sharp(r.output).metadata();
  assert.equal(meta.width, 60);
  assert.equal(meta.height, 60);
  // 4 张 → 仍是 3×3，空位保留底色
  const r2 = await stitchImages(nine.slice(0, 4), { outDir: out, mode: 'nine', gap: 0, bg: '#00ff00' });
  assert.equal(r2.width, 60);
  assert.equal(r2.height, 60);
  assert.equal(r2.count, 4);
  const raw = await rawPixels(r2.output);
  assert.deepEqual(px(raw, 30, 30).slice(0, 3), [0, 255, 0], '第九格为空 → 底色');
  assert.deepEqual(px(raw, 10, 10).slice(0, 3), [30, 60, 200], '第一格为 n1 的颜色');
  await rejectsCode(stitchImages([P('st-a.png')], { outDir: out, mode: 'nine' }), 'NEED_MORE_FILES');
});

test('stitchImages：WebP 输出（grid 与 auto）魔数正确；auto 原逻辑保持不变', async () => {
  const out = O('st-webp');
  const files = [P('st-a.png'), P('st-b.png'), P('st-c.png'), P('st-d.png')];
  const r = await stitchImages(files, { outDir: out, mode: 'grid', cols: 2, gap: 5, format: 'webp', filename: 'g.webp' });
  assert.equal(r.format, 'webp');
  assert.equal(r.mode, 'grid');
  assert.equal(r.width, 105);
  assert.equal(r.height, 125);
  assert.equal(path.basename(r.output), 'g.webp', '文件名里的 .webp 后缀不应重复');
  const buf = fs.readFileSync(r.output);
  assert.equal(buf.subarray(0, 4).toString('latin1'), 'RIFF', 'WebP 魔数 RIFF');
  assert.equal(buf.subarray(8, 12).toString('latin1'), 'WEBP', 'WebP 魔数 WEBP');
  assert.equal((await sharp(r.output).metadata()).format, 'webp');
  // auto 模式：原逻辑（横向按最大高对齐 + gap），输出 WebP 不再报错
  const a = await stitchImages([P('st-a.png'), P('st-b.png')], { outDir: out, format: 'webp', direction: 'horizontal', gap: 10 });
  assert.equal(a.format, 'webp');
  assert.equal(a.mode, 'auto');
  assert.equal(a.direction, 'horizontal');
  // a 40×20 → 120×60；b 30×60；gap 10 → 160×60
  assert.equal(a.width, 160);
  assert.equal(a.height, 60);
  const abuf = fs.readFileSync(a.output);
  assert.equal(abuf.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(abuf.subarray(8, 12).toString('latin1'), 'WEBP');
  // auto 默认（不传 mode）保持 auto；默认 direction 仍是核心原来的 horizontal
  const a2 = await stitchImages([P('st-a.png'), P('st-b.png')], { outDir: out, direction: 'vertical' });
  assert.equal(a2.mode, 'auto');
  assert.equal(a2.direction, 'vertical');
  assert.equal(a2.width, 40);
  // 纵向按最大宽 40 对齐：a 40×20；b 30×60 → 等比放大到 40×80；总高 100
  assert.equal(a2.height, 20 + 80);
  // auto 模式继续校验 direction
  await rejectsCode(stitchImages([P('st-a.png'), P('st-b.png')], { outDir: out, direction: 'diagonal' }), 'INVALID_DIRECTION');
  await rejectsCode(stitchImages([P('st-a.png'), P('st-b.png')], { outDir: out, format: 'gif' }), 'INVALID_FORMAT');
});
