// 指间轻转 · S6 图片与 Office 小项（M4.2–M4.5）：二维码、ICO、圆角/阴影/边框、Office→图片、Office→文本
// 全部产物写在 os.tmpdir 临时目录，测试结束清理；不依赖任何外部样本。
// 二维码两库（qrcode-generator / jsqr）若尚未安装：QR 用例 skip，其余四组照常执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import JSZip from 'jszip';
import { PDFDocument, rgb } from 'pdf-lib';
import { UserError } from '../src/core/errors.mjs';
import { detectLibreOffice } from '../src/core/office-extra.mjs';
import {
  qrCode, makeIcoImages, applyImageEffects, officeToImages, officeToTexts,
} from '../src/core/image-extras.mjs';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let qrLibs = null;
try {
  const qmod = await import('qrcode-generator');
  const jmod = await import('jsqr');
  qrLibs = { jsQR: jmod.default || jmod };
} catch { qrLibs = null; }
const QR_SKIP = qrLibs ? undefined : '缺少二维码依赖 qrcode-generator / jsqr（等待 lead 安装）';

async function makeTmpDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
  return dir;
}

async function makeSolidPng(file, w, h, { alpha = 1, color = { r: 200, g: 40, b: 40 } } = {}) {
  await sharp({ create: { width: w, height: h, channels: 4, background: { ...color, alpha } } }).png().toFile(file);
  return file;
}

async function makeNoisePng(file, w, h) {
  // 非纯色、无二维码的图（渐变），用于「无码图」断言。
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h * 3; i += 1) buf[i] = (i * 7 + (i >> 3)) & 0x7f;
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
  return file;
}

async function rawRgba(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, info };
}

function pixelAt(raw, x, y) {
  const o = (y * raw.info.width + x) * 4;
  return { r: raw.data[o], g: raw.data[o + 1], b: raw.data[o + 2], a: raw.data[o + 3] };
}

// ---------------------------------------------------------------------------
// 二维码（F06）
// ---------------------------------------------------------------------------

test('qrCode generate：PNG 白底黑块、尺寸正确、jsQR 解回原文（含中文）', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-');
  const outDir = path.join(dir, 'out');
  const text = 'https://example.com/zhijian?x=1';
  const r = await qrCode([], { outDir, action: 'generate', text, size: 256, level: 'M' });
  assert.equal(r.ok, true);
  assert.ok(r.output && fs.existsSync(r.output), '应生成输出文件');
  assert.ok(path.basename(r.output).startsWith('qrcode') && r.output.endsWith('.png'));
  const buf = await fsp.readFile(r.output);
  assert.ok(buf.subarray(0, 8).equals(PNG_SIG), '应为 PNG');
  const meta = await sharp(r.output).metadata();
  assert.equal(meta.width, 256);
  assert.equal(meta.height, 256);
  assert.equal(meta.format, 'png');

  const { data, info } = await rawRgba(r.output);
  const decoded = qrLibs.jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height);
  assert.ok(decoded && decoded.data === text, `jsQR 应解回原文，实际：${decoded && decoded.data}`);

  // 白底：四角/quiet zone 为白色不透明；黑块：图中存在纯黑像素。
  const corner = pixelAt({ data, info }, 2, 2);
  assert.equal(corner.a, 255);
  assert.ok(corner.r > 240 && corner.g > 240 && corner.b > 240, 'quiet zone 应为白底');
  let black = 0;
  let white = 0;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0) black += 1;
    else if (data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255) white += 1;
  }
  assert.ok(black > 0 && white > 0, '应为黑白两色');

  // 中文 / emoji 往返。
  const zhOut = path.join(dir, 'zh');
  const zhText = '指间轻转 · 二维码测试 123';
  const rz = await qrCode(null, { outDir: zhOut, text: zhText, size: 320, level: 'H' });
  const zraw = await rawRgba(rz.output);
  const zdecoded = qrLibs.jsQR(new Uint8ClampedArray(zraw.data.buffer, zraw.data.byteOffset, zraw.data.byteLength), zraw.info.width, zraw.info.height);
  assert.ok(zdecoded && zdecoded.data === zhText, '中文内容应往返一致');
  assert.equal(rz.level, 'H');
});

test('qrCode generate：text 为空 → NO_TEXT；size/level 越界 → INVALID_OPTION；重复生成不覆盖', async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-bad-');
  const outDir = path.join(dir, 'out');
  await assert.rejects(() => qrCode([], { outDir, text: '   ' }), (e) => e instanceof UserError && e.code === 'NO_TEXT');
  await assert.rejects(() => qrCode([], { outDir }), (e) => e instanceof UserError && e.code === 'NO_TEXT');
  await assert.rejects(() => qrCode([], { outDir, text: 'x', size: 32 }), (e) => e instanceof UserError && e.code === 'INVALID_OPTION');
  await assert.rejects(() => qrCode([], { outDir, text: 'x', size: 4096 }), (e) => e instanceof UserError && e.code === 'INVALID_OPTION');
  await assert.rejects(() => qrCode([], { outDir, text: 'x', level: 'X' }), (e) => e instanceof UserError && e.code === 'INVALID_OPTION');
  await assert.rejects(() => qrCode([], { outDir, text: 'x', action: 'unknown' }), (e) => e instanceof UserError && e.code === 'INVALID_OPTION');
  if (QR_SKIP) return;
  const a = await qrCode([], { outDir, text: 'first' });
  const b = await qrCode([], { outDir, text: 'second' });
  assert.notEqual(a.output, b.output, '同名输出应加序号');
  assert.equal(path.basename(b.output), 'qrcode-2.png');
});

test('qrCode decode：生成图可解出原文并写出 <name>-qr.txt；无码图 → QR_NOT_FOUND', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-decode-');
  const genDir = path.join(dir, 'gen');
  const text = 'decode-target 二维码 42';
  const g = await qrCode([], { outDir: genDir, text, size: 300 });
  const outDir = path.join(dir, 'out');
  const r = await qrCode([g.output], { outDir, action: 'decode' });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[0].text, text);
  assert.ok(r.items[0].output.endsWith('-qr.txt'));
  assert.equal(await fsp.readFile(r.items[0].output, 'utf8'), text);
  assert.ok(Array.isArray(r.notes) && r.notes.length > 0, '应带 notes 说明限制');

  const blank = await makeNoisePng(path.join(dir, 'no-qr.png'), 200, 200);
  await assert.rejects(
    () => qrCode([blank], { outDir: path.join(dir, 'out2'), action: 'decode' }),
    (e) => e instanceof UserError && e.code === 'QR_NOT_FOUND',
  );
  // 多文件：一张有码、一张无码 → 成功项保留，失败项 ok:false。
  const mixed = await qrCode([blank, g.output], { outDir: path.join(dir, 'out3'), action: 'decode' });
  assert.equal(mixed.items.filter((x) => x.ok).length, 1);
  assert.equal(mixed.items.filter((x) => !x.ok).length, 1);
  assert.equal(mixed.items.find((x) => !x.ok).code, 'QR_NOT_FOUND');
  assert.equal(mixed.failed, 1);
});

// ---------------------------------------------------------------------------
// ICO（I14）
// ---------------------------------------------------------------------------

function parseIco(buf) {
  const reserved = buf.readUInt16LE(0);
  const type = buf.readUInt16LE(2);
  const count = buf.readUInt16LE(4);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const o = 6 + i * 16;
    entries.push({
      width: buf.readUInt8(o),
      height: buf.readUInt8(o + 1),
      colorCount: buf.readUInt8(o + 2),
      reserved: buf.readUInt8(o + 3),
      planes: buf.readUInt16LE(o + 4),
      bitCount: buf.readUInt16LE(o + 6),
      bytesInRes: buf.readUInt32LE(o + 8),
      imageOffset: buf.readUInt32LE(o + 12),
    });
  }
  return { reserved, type, count, entries };
}

test('makeIcoImages：ICO 容器结构、每项 PNG 签名、sharp 可读、尺寸数=选项数', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ico-');
  const img = await makeSolidPng(path.join(dir, 'logo.png'), 120, 80, { color: { r: 210, g: 30, b: 30 } });
  const outDir = path.join(dir, 'out');
  const r = await makeIcoImages([img], { outDir, sizes: '16,32,48,64,128,256' });
  assert.equal(r.ok, true);
  const item = r.items[0];
  assert.equal(item.ok, true);
  assert.ok(item.output.endsWith('.ico'));
  const buf = await fsp.readFile(item.output);
  // 头：00 00 01 00 + count
  assert.ok(buf.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00])), 'ICONDIR reserved/type');
  const ico = parseIco(buf);
  assert.equal(ico.type, 1);
  assert.equal(ico.count, 6);
  assert.equal(ico.entries.length, 6);
  let expectOffset = 6 + 16 * 6;
  for (const e of ico.entries) {
    assert.equal(e.planes, 1);
    assert.equal(e.bitCount, 32);
    assert.equal(e.imageOffset, expectOffset, 'offset 应连续');
    assert.ok(buf.subarray(e.imageOffset, e.imageOffset + 8).equals(PNG_SIG), '每项数据应为 PNG');
    const pngBuf = buf.subarray(e.imageOffset, e.imageOffset + e.bytesInRes);
    const meta = await sharp(pngBuf).metadata();
    assert.equal(meta.format, 'png');
    expectOffset += e.bytesInRes;
    assert.ok(buf.length >= expectOffset);
  }
  // 尺寸：width/height 字节，256 记 0
  assert.deepEqual(ico.entries.map((e) => (e.width === 0 ? 256 : e.width)), [16, 32, 48, 64, 128, 256]);
  assert.equal(ico.entries[5].width, 0);
  assert.equal(ico.entries[5].height, 0);
  // 用 sharp 读内嵌 PNG：尺寸正确
  for (const [i, size] of [16, 32, 48, 64, 128, 256].entries()) {
    const e = ico.entries[i];
    const meta = await sharp(buf.subarray(e.imageOffset, e.imageOffset + e.bytesInRes)).metadata();
    assert.equal(meta.width, size);
    assert.equal(meta.height, size);
  }
  assert.equal(item.sizes.length, 6);
  assert.ok(Array.isArray(r.outputs) && r.outputs.length === 1);
});

test('makeIcoImages：sizes 过滤非法与重复、空/全非法 → INVALID_SIZES；pad 透明补边、stretch 直接拉伸', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ico2-');
  // 非方形图 120×80，纯红
  const img = await makeSolidPng(path.join(dir, 'wide.png'), 120, 80, { color: { r: 210, g: 30, b: 30 } });
  const outDir = path.join(dir, 'out');
  const r = await makeIcoImages([img], { outDir, sizes: '16, abc, 0, 300, 32, 32, -8, 1.5, 64' });
  const ico = parseIco(await fsp.readFile(r.items[0].output));
  assert.deepEqual(ico.entries.map((e) => (e.width === 0 ? 256 : e.width)), [16, 32, 64]);
  assert.equal(r.items[0].sizes.length, 3);

  await assert.rejects(
    () => makeIcoImages([img], { outDir, sizes: 'abc,0,999,-1' }),
    (e) => e instanceof UserError && e.code === 'INVALID_SIZES',
  );
  await assert.rejects(
    () => makeIcoImages([img], { outDir, sizes: '' }),
    (e) => e instanceof UserError && e.code === 'INVALID_SIZES',
  );

  // pad：输出 64×64，上下为透明补边，中心不透明。
  const padOut = await makeIcoImages([img], { outDir: path.join(dir, 'pad'), sizes: '64', square: 'pad' });
  const padBuf = await fsp.readFile(padOut.items[0].output);
  const padIco = parseIco(padBuf);
  const padPng = padBuf.subarray(padIco.entries[0].imageOffset, padIco.entries[0].imageOffset + padIco.entries[0].bytesInRes);
  const padRaw = await rawRgba(padPng);
  assert.equal(padRaw.info.width, 64);
  assert.equal(padRaw.info.height, 64);
  assert.equal(pixelAt(padRaw, 32, 1).a, 0, 'pad 顶部补边应透明');
  assert.equal(pixelAt(padRaw, 32, 62).a, 0, 'pad 底部补边应透明');
  assert.equal(pixelAt(padRaw, 32, 32).a, 255, '中心不透明');

  // stretch：直接缩放到 64×64，不透明像素铺满。
  const stretchOut = await makeIcoImages([img], { outDir: path.join(dir, 'stretch'), sizes: '64', square: 'stretch' });
  const stBuf = await fsp.readFile(stretchOut.items[0].output);
  const stIco = parseIco(stBuf);
  const stPng = stBuf.subarray(stIco.entries[0].imageOffset, stIco.entries[0].imageOffset + stIco.entries[0].bytesInRes);
  const stRaw = await rawRgba(stPng);
  assert.equal(stRaw.info.width, 64);
  assert.equal(stRaw.info.height, 64);
  assert.equal(pixelAt(stRaw, 1, 1).a, 255, 'stretch 角落应不透明');
  assert.equal(pixelAt(stRaw, 32, 32).a, 255);

  // 不支持的 square 取值 → INVALID_OPTION
  await assert.rejects(
    () => makeIcoImages([img], { outDir: path.join(dir, 'bad'), sizes: '32', square: 'circle' }),
    (e) => e instanceof UserError && e.code === 'INVALID_OPTION',
  );
});

test('makeIcoImages：256 尺寸字节 0；多文件同名输出不覆盖', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ico3-');
  const a = await makeSolidPng(path.join(dir, 'logo.png'), 40, 40);
  const sub = path.join(dir, 'sub');
  await fsp.mkdir(sub, { recursive: true });
  const b = await makeSolidPng(path.join(sub, 'logo.png'), 50, 50, { color: { r: 20, g: 200, b: 200 } });
  const outDir = path.join(dir, 'out');
  const r = await makeIcoImages([a, b], { outDir, sizes: '256' });
  assert.equal(r.items.length, 2);
  assert.notEqual(r.items[0].output, r.items[1].output);
  assert.equal(path.basename(r.items[1].output), 'logo-2.ico');
  const ico = parseIco(await fsp.readFile(r.items[0].output));
  assert.equal(ico.count, 1);
  assert.equal(ico.entries[0].width, 0);
  assert.equal(ico.entries[0].height, 0);
  // 原图不变
  assert.equal((await sharp(a).metadata()).width, 40);
});

// ---------------------------------------------------------------------------
// 圆角 / 阴影 / 边框（I15）
// ---------------------------------------------------------------------------

test('applyImageEffects：圆角顶点透明、中心不透明，原文件不变', async (t) => {
  const dir = await makeTmpDir(t, 'zj-fx-');
  const img = await makeSolidPng(path.join(dir, 'card.png'), 200, 100, { color: { r: 200, g: 40, b: 40 } });
  const before = await fsp.readFile(img);
  const outDir = path.join(dir, 'out');
  const r = await applyImageEffects([img], { outDir, radius: 24 });
  assert.equal(r.ok, true);
  const item = r.items[0];
  assert.equal(item.ok, true);
  assert.equal(item.format, 'png');
  assert.ok(item.output.endsWith('.png'));
  const meta = await sharp(item.output).metadata();
  assert.equal(meta.width, 200);
  assert.equal(meta.height, 100);
  assert.equal(meta.hasAlpha, true);
  const raw = await rawRgba(item.output);
  assert.equal(pixelAt(raw, 0, 0).a, 0, '左上顶点透明');
  assert.equal(pixelAt(raw, 199, 0).a, 0, '右上顶点透明');
  assert.equal(pixelAt(raw, 0, 99).a, 0, '左下顶点透明');
  assert.equal(pixelAt(raw, 199, 99).a, 0, '右下顶点透明');
  assert.equal(pixelAt(raw, 100, 50).a, 255, '中心不透明');
  assert.ok(raw.data[((50 * 200 + 100) * 4)] > 150, '中心应保留原色');
  // 原文件字节不变
  assert.ok(before.equals(await fsp.readFile(img)));

  // radius=0：不圆角（顶点不透明）
  const r0 = await applyImageEffects([img], { outDir: path.join(dir, 'r0'), radius: 0 });
  const raw0 = await rawRgba(r0.items[0].output);
  assert.equal(pixelAt(raw0, 0, 0).a, 255);
});

test('applyImageEffects：阴影画布变大、阴影像素黑色半透明；边框色采样', async (t) => {
  const dir = await makeTmpDir(t, 'zj-fx2-');
  const img = await makeSolidPng(path.join(dir, 'card.png'), 200, 100, { color: { r: 200, g: 40, b: 40 } });
  const outDir = path.join(dir, 'shadow');
  const blur = 12;
  const offsetY = 4;
  const r = await applyImageEffects([img], {
    outDir, radius: 24, shadow: true, shadowBlur: blur, shadowOpacity: 30, shadowOffsetY: offsetY, borderWidth: 0,
  });
  const item = r.items[0];
  const meta = await sharp(item.output).metadata();
  const p = blur * 2 + offsetY + 2; // 30
  assert.equal(meta.width, 200 + 2 * p);
  assert.equal(meta.height, 100 + 2 * p);
  assert.ok(meta.width > 200 && meta.height > 100, '阴影应扩展画布');
  const raw = await rawRgba(item.output);
  // 原图位于 (p, p)；其下方阴影带（y = p + 100 + 4 左右）应为黑色半透明。
  let shadowFound = 0;
  for (let y = p + 100; y < p + 100 + offsetY + blur && y < raw.info.height; y += 1) {
    for (let x = p + 40; x < p + 160; x += 1) {
      const px = pixelAt(raw, x, y);
      if (px.a > 0 && px.a < 255 && px.r < 10 && px.g < 10 && px.b < 10) shadowFound += 1;
    }
  }
  assert.ok(shadowFound > 50, `应存在黑色半透明阴影像素，实际 ${shadowFound}`);
  // 画布四角仍透明（未铺底色）
  assert.equal(pixelAt(raw, 0, 0).a, 0);
  // 原图本体中心仍不透明
  assert.equal(pixelAt(raw, p + 100, p + 50).a, 255);

  // 边框：绿色 8px，采样左边缘中部应接近纯绿。
  const outDir2 = path.join(dir, 'border');
  const rb = await applyImageEffects([img], { outDir: outDir2, radius: 24, borderWidth: 8, borderColor: '#00ff00' });
  const rawb = await rawRgba(rb.items[0].output);
  const edge = pixelAt(rawb, 3, 50);
  assert.ok(edge.a === 255 && edge.g > 200 && edge.r < 60 && edge.b < 60, `边框应为绿色，实际 ${JSON.stringify(edge)}`);
  const inner = pixelAt(rawb, 100, 50);
  assert.ok(inner.r > 150 && inner.g < 100, '内部应保留原图红色');
});

test('applyImageEffects：format png/jpeg/webp 输出正确；jpeg 透明区铺白', async (t) => {
  const dir = await makeTmpDir(t, 'zj-fx3-');
  const img = await makeSolidPng(path.join(dir, 'card.png'), 120, 80);
  const outDir = path.join(dir, 'out');
  const r = await applyImageEffects([img], { outDir, radius: 20, format: 'jpeg' });
  assert.ok(r.items[0].output.endsWith('.jpg'));
  const meta = await sharp(r.items[0].output).metadata();
  assert.equal(meta.format, 'jpeg');
  const raw = await rawRgba(r.items[0].output);
  const corner = pixelAt(raw, 1, 1);
  assert.ok(corner.r > 240 && corner.g > 240 && corner.b > 240, 'jpeg 透明区应铺白');

  const rw = await applyImageEffects([img], { outDir: path.join(dir, 'w'), radius: 20, format: 'webp' });
  assert.ok(rw.items[0].output.endsWith('.webp'));
  assert.equal((await sharp(rw.items[0].output).metadata()).format, 'webp');
  const rawW = await rawRgba(rw.items[0].output);
  assert.equal(pixelAt(rawW, 0, 0).a, 0, 'webp 应保留透明');
});

test('applyImageEffects：越界/非法参数 → INVALID_OPTION', async (t) => {
  const dir = await makeTmpDir(t, 'zj-fx4-');
  const img = await makeSolidPng(path.join(dir, 'card.png'), 120, 80);
  const outDir = path.join(dir, 'out');
  const bad = [
    { radius: -1 }, { radius: 501 }, { radius: 'abc' },
    { shadowOpacity: -1 }, { shadowOpacity: 101 },
    { shadowBlur: -1 }, { shadowBlur: 101 },
    { shadowOffsetY: -1 }, { shadowOffsetY: 201 },
    { borderWidth: -1 }, { borderWidth: 101 },
    { borderColor: 'red' }, { borderColor: '#12345' },
    { format: 'gif' },
  ];
  for (const opts of bad) {
    await assert.rejects(
      () => applyImageEffects([img], { outDir, ...opts }),
      (e) => e instanceof UserError && e.code === 'INVALID_OPTION',
      `参数 ${JSON.stringify(opts)} 应报 INVALID_OPTION`,
    );
  }
  // 与目录一致的边界值应被接受（shadowBlur 100 / borderWidth 100）。
  const okEdge = await applyImageEffects([img], { outDir, shadowBlur: 100, borderWidth: 100, shadow: true });
  assert.equal(okEdge.items[0].ok, true);
});

// ---------------------------------------------------------------------------
// Office → 文本（O09）：docx 直接解析 document.xml
// ---------------------------------------------------------------------------

async function makeDocx(file) {
  const zip = new JSZip();
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
<w:body>
<w:p><w:r><w:t>你好，指间轻转</w:t></w:r></w:p>
<w:p><w:r><w:t>A</w:t><w:tab/><w:t>B</w:t><w:br/><w:t>C &amp; D &lt;tag&gt;</w:t></w:r></w:p>
<w:tbl>
<w:tr><w:tc><w:p><w:r><w:t>名称</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数量</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>苹果</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>3</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:r><w:t>尾段</w:t></w:r><w:r><w:drawing><wp:inline/></w:drawing></w:r><w:r><w:instrText>PAGE</w:instrText></w:r></w:p>
<w:p></w:p>
</w:body></w:document>`;
  zip.file('word/document.xml', xml);
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  await fsp.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
  return file;
}

test('officeToTexts：docx 段落/w:tab/w:br/表格制表符/实体解码，忽略图片/公式/批注', async (t) => {
  const dir = await makeTmpDir(t, 'zj-o2t-');
  const docx = await makeDocx(path.join(dir, 'note.docx'));
  const before = await fsp.readFile(docx);
  const outDir = path.join(dir, 'out');
  const r = await officeToTexts([docx], { outDir });
  assert.equal(r.ok, true);
  const item = r.items[0];
  assert.equal(item.ok, true);
  assert.ok(item.output.endsWith('.txt'));
  assert.equal(path.basename(item.output), 'note.txt');
  const text = await fsp.readFile(item.output, 'utf8');
  const lines = text.split('\n');
  assert.ok(lines.includes('你好，指间轻转'));
  assert.ok(lines.includes('A\tB'), 'w:tab 应输出制表符');
  assert.ok(lines.includes('C & D <tag>'), 'w:br 应换行、实体应解码');
  assert.ok(lines.includes('名称\t数量'), '表格一行用制表符连接');
  assert.ok(lines.includes('苹果\t3'));
  assert.ok(lines.includes('尾段'));
  assert.ok(!text.includes('PAGE'), '域代码 instrText 不应写入');
  assert.ok(!text.includes('drawing'), '图片标记不应写入');
  assert.ok(Array.isArray(r.notes) && r.notes.some((n) => /图片|公式|批注/.test(n)), 'notes 应说明忽略图片/公式/批注');
  assert.ok(before.equals(await fsp.readFile(docx)), 'docx 原文件不变');
});

test('officeToTexts：tabular=false 时表格每格一行', async (t) => {
  const dir = await makeTmpDir(t, 'zj-o2t2-');
  const docx = await makeDocx(path.join(dir, 'note.docx'));
  const r = await officeToTexts([docx], { outDir: path.join(dir, 'out'), tabular: false });
  const text = await fsp.readFile(r.items[0].output, 'utf8');
  const lines = text.split('\n');
  assert.ok(lines.includes('名称') && lines.includes('数量'), '每格一行');
  assert.ok(lines.includes('苹果') && lines.includes('3'));
  const iName = lines.indexOf('名称');
  assert.equal(lines[iName + 1], '数量');
  assert.ok(!lines.includes('名称\t数量'));

  // 损坏 docx → ok:false（单个失败时抛首个错误 / items 里记录）
  const broken = path.join(dir, 'broken.docx');
  await fsp.writeFile(broken, 'not a zip');
  await assert.rejects(
    () => officeToTexts([broken], { outDir: path.join(dir, 'out2') }),
    (e) => e instanceof UserError && ['OFFICE_CORRUPT', 'CONVERT_FAILED'].includes(e.code),
  );
});

// ---------------------------------------------------------------------------
// Office → 图片 / 非 docx → 文本：LibreOffice 组件路径（mock 或实机）
// ---------------------------------------------------------------------------

async function makeOfficePdf(file) {
  const pdf = await PDFDocument.create();
  for (let p = 0; p < 2; p += 1) {
    const page = pdf.addPage([300, 200]);
    page.drawText(`OFFICE IMAGE TEST PAGE ${p + 1}`, { x: 30, y: 150, size: 16 });
    page.drawRectangle({ x: 30, y: 40, width: 80, height: 40, color: rgb(1, 0, 0) });
  }
  await fsp.writeFile(file, await pdf.save());
  return file;
}

/** 写一个假的 soffice：把预置 PDF 复制为 <outdir>/<输入基名>.pdf。 */
function writeMockSoffice(dir) {
  const script = path.join(dir, 'fake-soffice.sh');
  const lines = [
    '#!/bin/sh',
    'OUT=""',
    'INPUT=""',
    'while [ $# -gt 0 ]; do',
    '  case "$1" in',
    '    --outdir) OUT="$2"; shift 2 ;;',
    '    --convert-to) shift 2 ;;',
    '    -env:*) shift ;;',
    '    *) INPUT="$1"; shift ;;',
    '  esac',
    'done',
    'BASE=$(basename "$INPUT")',
    'BASE=${BASE%.*}',
    'cp "$ZJ_MOCK_SOFFICE_PDF" "$OUT/$BASE.pdf"',
    '',
  ];
  fs.writeFileSync(script, lines.join('\n'));
  fs.chmodSync(script, 0o755);
  return script;
}

test('officeToImages：mock LibreOffice 链路 → PDF→图片，名 <原名>-pN.png', async (t) => {
  if (process.platform === 'win32') { t.skip('mock soffice 是 POSIX shell 脚本；Windows runner 无 LibreOffice，Office 转换链路需真机验证'); return; }
  const dir = await makeTmpDir(t, 'zj-o2i-');
  const pdfSrc = await makeOfficePdf(path.join(dir, 'src.pdf'));
  const script = writeMockSoffice(dir);
  const prevBin = process.env.ZHIJIAN_LIBREOFFICE;
  const prevSrc = process.env.ZJ_MOCK_SOFFICE_PDF;
  process.env.ZHIJIAN_LIBREOFFICE = script;
  process.env.ZJ_MOCK_SOFFICE_PDF = pdfSrc;
  t.after(() => {
    if (prevBin === undefined) delete process.env.ZHIJIAN_LIBREOFFICE; else process.env.ZHIJIAN_LIBREOFFICE = prevBin;
    if (prevSrc === undefined) delete process.env.ZJ_MOCK_SOFFICE_PDF; else process.env.ZJ_MOCK_SOFFICE_PDF = prevSrc;
  });
  assert.ok(detectLibreOffice() === script, 'mock soffice 应被探测到');

  const office = path.join(dir, 'report.docx');
  await fsp.writeFile(office, 'mock office payload');
  const outDir = path.join(dir, 'out');
  const r = await officeToImages([office], { outDir, format: 'png', dpi: 150 });
  assert.equal(r.ok, true);
  const item = r.items[0];
  assert.equal(item.ok, true);
  assert.equal(item.outputs.length, 2, '两页 PDF 应产出两张图');
  assert.equal(path.basename(item.outputs[0].output), 'report-p1.png');
  assert.equal(path.basename(item.outputs[1].output), 'report-p2.png');
  for (const o of item.outputs) {
    assert.ok(fs.existsSync(o.output));
    const meta = await sharp(o.output).metadata();
    assert.equal(meta.format, 'png');
    assert.ok(meta.width > 100 && meta.height > 100, `按 150dpi 渲染应有一定像素尺寸，实际 ${meta.width}×${meta.height}`);
  }
  assert.equal(r.outputs.length, 2);
  // 不产生残留：outDir 里只有两张图片
  const names = (await fsp.readdir(outDir)).sort();
  assert.deepEqual(names, ['report-p1.png', 'report-p2.png']);

  // jpeg 格式 + 第二份同名文件 → 不覆盖
  const outDir2 = path.join(dir, 'out2');
  const r2 = await officeToImages([office, office], { outDir: outDir2, format: 'jpeg', dpi: 100 });
  assert.equal(r2.items.length, 2);
  assert.equal(r2.items.every((x) => x.ok), true);
  assert.equal((await sharp(r2.items[0].outputs[0].output).metadata()).format, 'jpeg');
  assert.notEqual(r2.items[0].outputs[0].output, r2.items[1].outputs[0].output, '同名输入不应互相覆盖');
  assert.equal(r2.outputs.length, 4);
});

test('officeToTexts：mock LibreOffice 链路，非 docx 经 PDF 提取文字', async (t) => {
  if (process.platform === 'win32') { t.skip('mock soffice 是 POSIX shell 脚本；Windows runner 无 LibreOffice，Office 转换链路需真机验证'); return; }
  const dir = await makeTmpDir(t, 'zj-o2t3-');
  const pdfSrc = await makeOfficePdf(path.join(dir, 'src.pdf'));
  const script = writeMockSoffice(dir);
  const prevBin = process.env.ZHIJIAN_LIBREOFFICE;
  const prevSrc = process.env.ZJ_MOCK_SOFFICE_PDF;
  process.env.ZHIJIAN_LIBREOFFICE = script;
  process.env.ZJ_MOCK_SOFFICE_PDF = pdfSrc;
  t.after(() => {
    if (prevBin === undefined) delete process.env.ZHIJIAN_LIBREOFFICE; else process.env.ZHIJIAN_LIBREOFFICE = prevBin;
    if (prevSrc === undefined) delete process.env.ZJ_MOCK_SOFFICE_PDF; else process.env.ZJ_MOCK_SOFFICE_PDF = prevSrc;
  });
  const sheet = path.join(dir, 'sheet.xlsx');
  await fsp.writeFile(sheet, 'mock xlsx payload');
  const outDir = path.join(dir, 'out');
  const r = await officeToTexts([sheet], { outDir });
  assert.equal(r.ok, true);
  const item = r.items[0];
  assert.equal(item.ok, true);
  assert.equal(path.basename(item.output), 'sheet.txt');
  const text = await fsp.readFile(item.output, 'utf8');
  assert.ok(text.includes('OFFICE IMAGE TEST PAGE 1'), '应提取第 1 页文字');
  assert.ok(text.includes('OFFICE IMAGE TEST PAGE 2'), '应提取第 2 页文字');
});

test('officeToImages / officeToTexts：无 LibreOffice 组件时明确报 COMPONENT_MISSING，不静默', async (t) => {
  const dir = await makeTmpDir(t, 'zj-o2-nolo-');
  const prevBin = process.env.ZHIJIAN_LIBREOFFICE;
  delete process.env.ZHIJIAN_LIBREOFFICE;
  t.after(() => {
    if (prevBin !== undefined) process.env.ZHIJIAN_LIBREOFFICE = prevBin;
  });
  const has = detectLibreOffice();
  const sheet = path.join(dir, 'sheet.xlsx');
  await fsp.writeFile(sheet, 'mock xlsx payload');

  if (!has) {
    await assert.rejects(
      () => officeToImages([sheet], { outDir: path.join(dir, 'out-img') }),
      (e) => e instanceof UserError && e.code === 'COMPONENT_MISSING' && /Office 转换组件/.test(e.message),
    );
    await assert.rejects(
      () => officeToTexts([sheet], { outDir: path.join(dir, 'out-txt') }),
      (e) => e instanceof UserError && e.code === 'COMPONENT_MISSING' && /Office 转换组件/.test(e.message),
    );
    // 混合输入：docx 仍可解析成功，xlsx 失败项带 COMPONENT_MISSING。
    const docx = await makeDocx(path.join(dir, 'note.docx'));
    const r = await officeToTexts([docx, sheet], { outDir: path.join(dir, 'out-mix') });
    assert.equal(r.ok, true);
    assert.equal(r.items.length, 2);
    assert.equal(r.items[0].ok, true);
    assert.equal(r.items[1].ok, false);
    assert.equal(r.items[1].code, 'COMPONENT_MISSING');
    assert.equal(r.failed, 1);
  } else {
    // 实机装有 LibreOffice：真实转换 xlsx 的失败/成功均应有明确结果码；不 silently 通过。
    const docx = await makeDocx(path.join(dir, 'note.docx'));
    const r = await officeToTexts([docx], { outDir: path.join(dir, 'out-real') });
    assert.equal(r.ok, true);
    assert.equal(r.items[0].ok, true);
  }
});
