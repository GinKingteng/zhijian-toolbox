// 纸间 · 7 个工具的正常/边界/错误路径回归测试
// 运行：node --test tests/qa-tools.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  compressImages, convertImages, imagesToPdf,
} from '../src/core/image-tools.mjs';
import {
  mergePdfs, splitPdf, pdfToImages, compressPdf,
} from '../src/core/pdf-tools.mjs';
import { makeZeroPagePdf, makeEncryptedPdf } from './helpers.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-qa-tools-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
function freshDir(name = 'case') {
  seq += 1;
  const d = path.join(tmpRoot, `${String(seq).padStart(2, '0')}-${name}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** 确定性伪随机噪声图（LCG），体积足够大、可重复。 */
function noiseBuffer(w, h) {
  const buf = Buffer.alloc(w * h * 3);
  let x = 123456789;
  for (let i = 0; i < buf.length; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    buf[i] = (x >> 16) & 0xff;
  }
  return buf;
}
async function makeNoiseJpeg(file, w = 480, h = 360) {
  await sharp(noiseBuffer(w, h), { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 92 }).toFile(file);
  return file;
}
async function makeNoisePng(file, w = 512, h = 512) {
  await sharp(noiseBuffer(w, h), { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
  return file;
}
async function makeAlphaPng(file, w = 80, h = 60) {
  const buf = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    buf[i * 4] = 200; buf[i * 4 + 1] = 40; buf[i * 4 + 2] = 40; buf[i * 4 + 3] = i % 2 ? 128 : 255;
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toFile(file);
  return file;
}
async function makePdf(file, pages, { width = 300, height = 400, label = 'Page' } = {}) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i += 1) {
    const p = pdf.addPage([width, height]);
    p.drawText(`${label} ${i + 1}`, { x: 24, y: height - 48, size: 18, font });
  }
  await fsp.writeFile(file, await pdf.save());
  return file;
}
async function pageSizes(file) {
  const doc = await PDFDocument.load(await fsp.readFile(file));
  return doc.getPages().map((p) => { const s = p.getSize(); return [Math.round(s.width), Math.round(s.height)]; });
}
const corruptImage = (file, name = 'broken.jpg') => { const f = path.join(file, name); fs.writeFileSync(f, 'this is not an image'); return f; };
const corruptPdf = (file, name = 'broken.pdf') => { const f = path.join(file, name); fs.writeFileSync(f, '%PDF-1.4\nthis is broken'); return f; };
const emptyFile = (file, name) => { const f = path.join(file, name); fs.writeFileSync(f, ''); return f; };

// ───────────────────────── 1. 图片压缩到指定大小 ─────────────────────────
test('图片压缩：目标大小非法值直接拒绝', async () => {
  const d = freshDir('compress-invalid');
  const img = await makeNoiseJpeg(path.join(d, 'photo.jpg'));
  for (const bad of [0, -1, -1000, NaN, undefined, null, 'abc']) {
    await assert.rejects(compressImages([img], { targetBytes: bad, outDir: d }), (e) => e.code === 'INVALID_TARGET', `target=${bad}`);
  }
  // 合法极小值 1 字节属于"不可达"，而不是参数错误
  await assert.rejects(compressImages([img], { targetBytes: 1, outDir: freshDir('t1') }), (e) => ['TARGET_TOO_SMALL', 'TARGET_TOO_SMALL_NO_RESIZE'].includes(e.code));
  // 不支持的扩展名
  const txt = path.join(d, 'note.txt'); fs.writeFileSync(txt, 'x');
  await assert.rejects(compressImages([txt], { targetBytes: 50000, outDir: d }), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(compressImages([], { targetBytes: 50000, outDir: d }), (e) => e.code === 'NO_FILES');
});

test('图片压缩：可达目标、保留原图、重名不覆盖', async () => {
  const root = freshDir('compress ok 中文');
  const srcDir = path.join(root, '素材 照片');
  fs.mkdirSync(srcDir);
  const img = await makeNoiseJpeg(path.join(srcDir, '旅行 照片.jpg'), 640, 480);
  const originalHash = fs.readFileSync(img);
  const out = path.join(root, '输出 目录');
  fs.mkdirSync(out);
  // 预先放一个同名输出，验证覆盖保护
  fs.writeFileSync(path.join(out, '旅行 照片.jpg'), 'keep-me');
  const targetBytes = 60 * 1024;
  const r = await compressImages([img], { targetBytes, outDir: out, allowResize: true });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  const item = r.items[0];
  assert.equal(item.ok, true);
  assert.ok(item.newBytes <= targetBytes, `新大小 ${item.newBytes} 应 ≤ ${targetBytes}`);
  assert.equal(path.basename(item.output), '旅行 照片-2.jpg');
  assert.ok(fs.existsSync(item.output));
  assert.equal(fs.readFileSync(path.join(out, '旅行 照片.jpg'), 'utf8'), 'keep-me', '已存在的同名文件不能被覆盖');
  assert.deepEqual(fs.readFileSync(img), originalHash, '原图不能被修改');
  assert.ok(fs.statSync(item.output).size <= targetBytes);
});

test('图片压缩：目标已满足且格式不变时直接复制，不重编码', async () => {
  const d = freshDir('compress-kept');
  const src = await makeAlphaPng(path.join(d, 'tiny.png'));
  const out = path.join(d, 'out');
  fs.mkdirSync(out);
  const r = await compressImages([src], { targetBytes: 10 * 1024 * 1024, outDir: out });
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.note, 'kept');
  assert.equal(it.quality, null);
  assert.deepEqual(fs.readFileSync(it.output), fs.readFileSync(src));
  // 指定输出格式时不走直接复制
  const r2 = await compressImages([src], { targetBytes: 10 * 1024 * 1024, outDir: freshDir('kept2'), outFormat: 'webp' });
  assert.equal(r2.items[0].ok, true);
  assert.notEqual(r2.items[0].note, 'kept');
  assert.equal(path.extname(r2.items[0].output), '.webp');
});

test('图片压缩：目标大小不可达时给出 TARGET_TOO_SMALL（不产出坏文件）', async () => {
  const d = freshDir('unreachable');
  const noisy = await makeNoisePng(path.join(d, 'noise.png'), 512, 512);
  const out = path.join(d, 'out');
  fs.mkdirSync(out);
  await assert.rejects(compressImages([noisy], { targetBytes: 1024, outDir: out }), (e) => e.code === 'TARGET_TOO_SMALL');
  assert.deepEqual(fs.readdirSync(out), [], '失败时不应留下半成品文件');
  await assert.rejects(compressImages([noisy], { targetBytes: 1024, outDir: out, allowResize: false }), (e) => e.code === 'TARGET_TOO_SMALL_NO_RESIZE');
  assert.deepEqual(fs.readdirSync(out), []);
  // 关闭自动缩放但目标原本就可达 → 正常成功（只降画质）
  const ok = await compressImages([noisy], { targetBytes: 200 * 1024, outDir: out, allowResize: false, outFormat: 'jpeg' });
  assert.equal(ok.items[0].ok, true);
  assert.ok(ok.items[0].newBytes <= 200 * 1024);
});

test('图片压缩：损坏/空/伪造图片归类为 IMAGE_CORRUPT，好文件+坏文件混合继续处理', async () => {
  const d = freshDir('compress-bad');
  const good = await makeNoiseJpeg(path.join(d, 'good.JPG'), 320, 240); // 大写扩展名
  const bad = corruptImage(d);
  const out = path.join(d, 'out');
  fs.mkdirSync(out);
  const r = await compressImages([good, bad], { targetBytes: 50 * 1024, outDir: out });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 1);
  const [okItem, badItem] = r.items;
  assert.equal(okItem.ok, true);
  assert.equal(badItem.ok, false);
  assert.equal(badItem.code, 'IMAGE_CORRUPT');
  assert.ok(fs.existsSync(okItem.output));
  assert.equal(fs.readdirSync(out).length, 1);
  // 只有坏文件 → 抛错并带明确 code
  await assert.rejects(compressImages([bad], { targetBytes: 50 * 1024, outDir: freshDir('badonly') }), (e) => e.code === 'IMAGE_CORRUPT');
  await assert.rejects(compressImages([emptyFile(d, 'empty.jpg')], { targetBytes: 50 * 1024, outDir: freshDir('emptyonly') }), (e) => e.code === 'IMAGE_CORRUPT');
  await assert.rejects(compressImages([corruptImage(d, 'fake.png')], { targetBytes: 50 * 1024, outDir: freshDir('fakeonly') }), (e) => e.code === 'IMAGE_CORRUPT');
});

// ───────────────────────── 2. 图片格式转换 ─────────────────────────
test('图片格式转换：jpeg/png/webp、透明底变白、质量极端值', async () => {
  const d = freshDir('convert');
  const alpha = await makeAlphaPng(path.join(d, '透明 图.png'));
  const jpg = await makeNoiseJpeg(path.join(d, 'photo.jpeg'), 320, 240);
  const out = path.join(d, 'out');
  fs.mkdirSync(out);

  const toJpeg = await convertImages([alpha], { format: 'jpeg', quality: 90, outDir: out });
  const it = toJpeg.items[0];
  assert.equal(it.ok, true);
  assert.equal(path.extname(it.output), '.jpg');
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.hasAlpha, false, 'JPEG 输出不应带透明通道');

  const toPng = await convertImages([jpg], { format: 'png', outDir: out });
  assert.equal(path.extname(toPng.items[0].output), '.png');
  assert.equal((await sharp(toPng.items[0].output).metadata()).format, 'png');

  const toWebp = await convertImages([jpg], { format: 'webp', outDir: out });
  assert.equal(path.extname(toWebp.items[0].output), '.webp');
  assert.equal((await sharp(toWebp.items[0].output).metadata()).format, 'webp');

  // 同名同格式冲突：第二次转换到 png 得到 -2 后缀，不覆盖
  const firstPng = fs.readFileSync(toPng.items[0].output);
  const again = await convertImages([jpg], { format: 'png', outDir: out });
  assert.equal(path.basename(again.items[0].output), 'photo-2.png');
  assert.deepEqual(fs.readFileSync(toPng.items[0].output), firstPng);

  // 质量极端值：1 与 100 都应成功且体积明显不同；quality=0/-5 回落/夹紧到 1；999 夹紧到 100
  const q1dir = path.join(d, 'q1'); fs.mkdirSync(q1dir);
  const q100dir = path.join(d, 'q100'); fs.mkdirSync(q100dir);
  const q1 = await convertImages([jpg], { format: 'jpeg', quality: 1, outDir: q1dir });
  const q100 = await convertImages([jpg], { format: 'jpeg', quality: 100, outDir: q100dir });
  assert.equal(q1.items[0].quality, 1);
  assert.equal(q100.items[0].quality, 100);
  assert.ok(q100.items[0].newBytes > q1.items[0].newBytes, '质量 100 应比质量 1 体积大');
  const q999 = await convertImages([jpg], { format: 'jpeg', quality: 999, outDir: freshDir('q999') });
  assert.equal(q999.items[0].quality, 100);
  const qneg = await convertImages([jpg], { format: 'jpeg', quality: -5, outDir: freshDir('qneg') });
  assert.equal(qneg.items[0].quality, 1);
  const qzero = await convertImages([jpg], { format: 'jpeg', quality: 0, outDir: freshDir('qzero') });
  assert.equal(qzero.items[0].quality, 90); // 0 被视为未填写 → 默认 90
  // 不认识的格式回落 jpeg
  const fallback = await convertImages([jpg], { format: 'bmp', outDir: freshDir('fmt-bmp') });
  assert.equal(path.extname(fallback.items[0].output), '.jpg');
  // PNG 不应用质量参数
  const pngQ = await convertImages([jpg], { format: 'png', quality: 5, outDir: freshDir('pngq') });
  assert.equal(pngQ.items[0].quality, null);
});

test('图片转换：不支持格式/损坏文件/空文件', async () => {
  const d = freshDir('convert-bad');
  const jpg = await makeNoiseJpeg(path.join(d, 'a.jpg'), 160, 120);
  const bad = corruptImage(d);
  const txt = path.join(d, 'a.txt'); fs.writeFileSync(txt, 'x');
  await assert.rejects(convertImages([txt], { format: 'png', outDir: d }), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(convertImages([], { format: 'png', outDir: d }), (e) => e.code === 'NO_FILES');
  const mixed = await convertImages([jpg, bad], { format: 'png', outDir: freshDir('mixed') });
  assert.equal(mixed.failed, 1);
  assert.equal(mixed.items[1].code, 'IMAGE_CORRUPT');
  await assert.rejects(convertImages([bad], { format: 'png', outDir: freshDir('only-bad') }), (e) => e.code === 'IMAGE_CORRUPT');
  await assert.rejects(convertImages([emptyFile(d, 'empty.png')], { format: 'png', outDir: freshDir('only-empty') }), (e) => e.code === 'IMAGE_CORRUPT');
});

// ───────────────────────── 3. 图片转 PDF ─────────────────────────
test('图片转 PDF：页数、页面尺寸、A4、边距夹紧、文件名清洗与重名', async () => {
  const d = freshDir('img2pdf');
  const a = await makeAlphaPng(path.join(d, '第一页.png'), 400, 300);
  const b = await makeNoiseJpeg(path.join(d, '第二页 照片.jpg'), 300, 500);
  const out = path.join(d, 'out');
  fs.mkdirSync(out);

  const auto = await imagesToPdf([a, b], { outDir: out, filename: '合集:2026/春', marginMm: 0 });
  assert.equal(auto.ok, true);
  assert.equal(auto.pageCount, 2);
  assert.equal(path.basename(auto.output), '合集_2026_春.pdf');
  const sizes = await pageSizes(auto.output);
  // auto：像素按 96dpi 转 pt：400x300 → 300x225；300x500 → 225x375
  assert.deepEqual(sizes, [[300, 225], [225, 375]]);

  const a4 = await imagesToPdf([a, b], { outDir: out, pageSize: 'a4', orientation: 'portrait', marginMm: 20, filename: 'A4 合集' });
  const s4 = await pageSizes(a4.output);
  assert.deepEqual(s4, [[595, 842], [595, 842]]);
  const a4land = await imagesToPdf([a, b], { outDir: out, pageSize: 'a4', orientation: 'landscape', filename: 'A4 横版' });
  assert.deepEqual(await pageSizes(a4land.output), [[842, 595], [842, 595]]);
  // 边距极端值夹紧到 [0, 80]：999 → 80mm，负数 → 0
  const bigMargin = await imagesToPdf([a], { outDir: out, marginMm: 999, filename: '边距' });
  const smallMargin = await imagesToPdf([a], { outDir: out, marginMm: -50, filename: '无边距' });
  const bigSize = (await pageSizes(bigMargin.output))[0];
  assert.ok(Math.abs(bigSize[0] - (300 + 2 * 80 * 72 / 25.4)) < 1, `999mm 应被夹紧到 80mm，实际宽 ${bigSize[0]}`);
  assert.deepEqual((await pageSizes(smallMargin.output))[0], [300, 225]);

  // 保留名与超长文件名
  const con = await imagesToPdf([a], { outDir: freshDir('con'), filename: 'CON' });
  assert.equal(path.basename(con.output), '_CON.pdf');
  const longName = await imagesToPdf([a], { outDir: freshDir('long'), filename: '很长的名字'.repeat(30) });
  assert.ok(Buffer.byteLength(path.basename(longName.output), 'utf8') <= 154, '主文件名 ≤150 字节 + .pdf');
  assert.ok(longName.output.endsWith('.pdf'));

  // 同名冲突 → -2，不覆盖
  const first = fs.readFileSync(auto.output);
  const second = await imagesToPdf([b], { outDir: out, filename: '合集:2026/春' });
  assert.equal(path.basename(second.output), '合集_2026_春-2.pdf');
  assert.deepEqual(fs.readFileSync(auto.output), first);
  // 默认文件名
  const dflt = await imagesToPdf([a], { outDir: freshDir('default-name') });
  assert.equal(path.basename(dflt.output), '图片合集.pdf');
});

test('图片转 PDF：损坏/空图片、空列表、非图片', async () => {
  const d = freshDir('img2pdf-bad');
  const good = await makeAlphaPng(path.join(d, 'ok.png'));
  const bad = corruptImage(d);
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  await assert.rejects(imagesToPdf([good, bad], { outDir: out }), (e) => e.code === 'IMAGE_CORRUPT');
  await assert.rejects(imagesToPdf([emptyFile(d, 'empty.png')], { outDir: out }), (e) => e.code === 'IMAGE_CORRUPT');
  const pdf = path.join(d, 'x.pdf'); fs.writeFileSync(pdf, makeZeroPagePdf());
  await assert.rejects(imagesToPdf([pdf], { outDir: out }), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(imagesToPdf([], { outDir: out }), (e) => e.code === 'NO_FILES');
  assert.deepEqual(fs.readdirSync(out), [], '失败的图片转 PDF 不应留下半成品');
});

// ───────────────────────── 4. PDF 合并 ─────────────────────────
test('PDF 合并：页数、顺序、中文文件名、重名、默认名', async () => {
  const d = freshDir('merge');
  const p1 = await makePdf(path.join(d, '甲 文档.pdf'), 3, { width: 300, height: 400, label: 'A' });
  const p2 = await makePdf(path.join(d, '乙.pdf'), 2, { width: 500, height: 600, label: 'B' });
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  const r = await mergePdfs([p1, p2], { outDir: out, filename: '合并:结果' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 5);
  assert.equal(path.basename(r.output), '合并_结果.pdf');
  assert.deepEqual(await pageSizes(r.output), [[300, 400], [300, 400], [300, 400], [500, 600], [500, 600]]);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items.map((x) => x.pages), [3, 2]);

  const r2 = await mergePdfs([p2, p1], { outDir: out, filename: '合并:结果' });
  assert.equal(path.basename(r2.output), '合并_结果-2.pdf');
  assert.deepEqual(await pageSizes(r2.output), [[500, 600], [500, 600], [300, 400], [300, 400], [300, 400]]);

  const dflt = await mergePdfs([p1, p2], { outDir: freshDir('merge-dflt') });
  assert.equal(path.basename(dflt.output), '合并文档.pdf');
  // 同一文件合并两次也允许（页数翻倍）
  const dup = await mergePdfs([p1, p1], { outDir: freshDir('merge-dup') });
  assert.equal(dup.pageCount, 6);
});

test('PDF 合并：数量不足、扩展名不对、损坏、空文件、加密、零页', async () => {
  const d = freshDir('merge-bad');
  const p1 = await makePdf(path.join(d, 'a.pdf'), 2);
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  await assert.rejects(mergePdfs([p1], { outDir: out }), (e) => e.code === 'NO_FILES');
  await assert.rejects(mergePdfs([], { outDir: out }), (e) => e.code === 'NO_FILES');
  const img = path.join(d, 'x.png'); await makeAlphaPng(img);
  await assert.rejects(mergePdfs([p1, img], { outDir: out }), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(mergePdfs([p1, corruptPdf(d)], { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  await assert.rejects(mergePdfs([p1, emptyFile(d, 'empty.pdf')], { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  const enc = path.join(d, 'enc.pdf'); fs.writeFileSync(enc, makeEncryptedPdf({ pages: 2 }));
  await assert.rejects(mergePdfs([p1, enc], { outDir: out }), (e) => e.code === 'ENCRYPTED_PDF');
  const zero = path.join(d, 'zero.pdf'); fs.writeFileSync(zero, makeZeroPagePdf());
  await assert.rejects(mergePdfs([p1, zero], { outDir: out }), (e) => e.code === 'PDF_EMPTY');
  assert.deepEqual(fs.readdirSync(out), []);
});

// ───────────────────────── 5. PDF 拆分 ─────────────────────────
test('PDF 拆分：逐页、每 N 页、页码范围、重叠去重与边界夹紧', async () => {
  const d = freshDir('split');
  const src = await makePdf(path.join(d, '报告 2026.pdf'), 5);
  const run = async (name, opts) => {
    const out = path.join(d, name); fs.mkdirSync(out, { recursive: true });
    return splitPdf(src, { ...opts, outDir: out });
  };
  // each
  let r = await run('each', { mode: 'each' });
  assert.equal(r.pageCount, 5);
  assert.deepEqual(r.files.map((f) => path.basename(f.output)), ['报告 2026-p1.pdf', '报告 2026-p2.pdf', '报告 2026-p3.pdf', '报告 2026-p4.pdf', '报告 2026-p5.pdf']);
  for (const f of r.files) { assert.equal(f.pages, 1); assert.equal((await pageSizes(f.output)).length, 1); }
  // every 2 → 1-2, 3-4, 5
  r = await run('every2', { mode: 'every', every: 2 });
  assert.deepEqual(r.files.map((f) => [path.basename(f.output), f.pages]), [['报告 2026-p1-2.pdf', 2], ['报告 2026-p3-4.pdf', 2], ['报告 2026-p5.pdf', 1]]);
  assert.equal((await pageSizes(r.files[0].output)).length, 2);
  // every 99 → 全部归为一组
  const all99 = await run('every-99', { mode: 'every', every: 99 });
  assert.equal(all99.files.length, 1);
  assert.equal(all99.files[0].pages, 5);
  // every 0 / 负数 / 非数字 → 夹紧到至少 1（等同于逐页）
  for (const every of [0, -3, 'abc', undefined]) {
    const rr = await run(`every-${String(every)}`, { mode: 'every', every });
    assert.equal(rr.files.length, 5, `every=${every}`);
    assert.ok(rr.files.every((f) => f.pages === 1));
  }
  // ranges：合并书写与单页混合
  r = await run('ranges', { mode: 'ranges', ranges: '1-2, 4, 5-5' });
  assert.deepEqual(r.files.map((f) => [path.basename(f.output), f.from, f.to, f.pages]), [
    ['报告 2026-p1-2.pdf', 1, 2, 2], ['报告 2026-p4.pdf', 4, 4, 1], ['报告 2026-p5.pdf', 5, 5, 1],
  ]);
  // ranges 为空 → 整本一份
  r = await run('ranges-empty', { mode: 'ranges', ranges: '   ' });
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].pages, 5);
  // 重叠范围各自成文件（内容允许重叠）
  r = await run('ranges-overlap', { mode: 'ranges', ranges: '1-2,2-3' });
  assert.equal(r.files.length, 2);
  assert.deepEqual(r.files.map((f) => f.pages), [2, 2]);
  // 重名保护：同目录再次拆分 → -2
  const outEach = path.join(d, 'each');
  const again = await splitPdf(src, { mode: 'each', outDir: outEach });
  assert.equal(path.basename(again.files[0].output), '报告 2026-p1-2.pdf');
  // 未知 mode 回落 each
  r = await run('unknown-mode', { mode: 'weird' });
  assert.equal(r.files.length, 5);
});

test('PDF 拆分：非法页码范围、扩展名、损坏、空文件、加密、零页', async () => {
  const d = freshDir('split-bad');
  const src = await makePdf(path.join(d, 'a.pdf'), 3);
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  for (const bad of ['0', '4', '2-1', '1-4', 'x', '1 - 2']) {
    await assert.rejects(splitPdf(src, { mode: 'ranges', ranges: bad, outDir: out }), (e) => e.code === 'INVALID_RANGE', `ranges=${bad}`);
  }
  assert.deepEqual(fs.readdirSync(out), []);
  await assert.rejects(splitPdf(path.join(d, 'missing.pdf'), { outDir: out }), (e) => e.code === 'FILE_NOT_FOUND');
  const txt = path.join(d, 'a.pdf.txt'); fs.writeFileSync(txt, 'x');
  await assert.rejects(splitPdf(txt, { outDir: out }), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(splitPdf(corruptPdf(d), { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  await assert.rejects(splitPdf(emptyFile(d, 'empty.pdf'), { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  const enc = path.join(d, 'enc.pdf'); fs.writeFileSync(enc, makeEncryptedPdf({ pages: 2 }));
  await assert.rejects(splitPdf(enc, { outDir: out }), (e) => e.code === 'ENCRYPTED_PDF');
  const zero = path.join(d, 'zero.pdf'); fs.writeFileSync(zero, makeZeroPagePdf());
  await assert.rejects(splitPdf(zero, { outDir: out }), (e) => e.code === 'PDF_EMPTY');
  assert.deepEqual(fs.readdirSync(out), []);
});

// ───────────────────────── 6. PDF 转图片 ─────────────────────────
test('PDF 转图片：全部/范围/重叠范围去重、格式、DPI 夹紧、输出目录重名', async () => {
  const d = freshDir('pdftoimg');
  const src = await makePdf(path.join(d, '手册 2026.pdf'), 4, { width: 300, height: 400, label: 'P' });
  const out = path.join(d, 'out'); fs.mkdirSync(out);

  const all = await pdfToImages(src, { outDir: out, dpi: 72, format: 'jpeg' });
  assert.equal(all.ok, true);
  assert.equal(all.pageCount, 4);
  assert.equal(all.images.length, 4);
  assert.equal(path.basename(all.folder), '手册 2026-images');
  assert.deepEqual(all.images.map((x) => path.basename(x.output)), ['page-001.jpg', 'page-002.jpg', 'page-003.jpg', 'page-004.jpg']);
  assert.equal(all.dpi, 72);
  // 72dpi 下 300x400pt → 300x400px（允许 ±1 舍入）
  const m0 = await sharp(all.images[0].output).metadata();
  assert.ok(Math.abs(m0.width - 300) <= 1 && Math.abs(m0.height - 400) <= 1, `实际 ${m0.width}x${m0.height}`);
  for (const img of all.images) assert.ok(fs.statSync(img.output).size > 0);

  // 再次转换同目录 → -images-2
  const second = await pdfToImages(src, { outDir: out, dpi: 72, format: 'png', ranges: '1' });
  assert.equal(path.basename(second.folder), '手册 2026-images-2');
  assert.equal(path.extname(second.images[0].output), '.png');
  assert.equal((await sharp(second.images[0].output).metadata()).format, 'png');

  // 重叠范围只输出一次：1-2,2-3 → 页 1,2,3
  const overlap = await pdfToImages(src, { outDir: freshDir('overlap'), dpi: 72, format: 'jpeg', ranges: '1-2, 2-3' });
  assert.deepEqual(overlap.images.map((x) => x.page), [1, 2, 3]);
  assert.equal(new Set(overlap.images.map((x) => x.output)).size, 3);
  assert.equal(overlap.images.length, 3);

  // DPI 极端值夹紧：1 → 72；9999 → 400；非数字 → 默认 150
  assert.equal((await pdfToImages(src, { outDir: freshDir('dpi1'), dpi: 1, ranges: '1' })).dpi, 72);
  assert.equal((await pdfToImages(src, { outDir: freshDir('dpiBig'), dpi: 9999, ranges: '1' })).dpi, 400);
  assert.equal((await pdfToImages(src, { outDir: freshDir('dpiDef'), dpi: 'abc', ranges: '1' })).dpi, 150);
  // 质量极端值：1 → 40；999 → 100，都能正常出图
  // 用随机噪声图做整页的 PDF，保证质量差异在体积上可见
  const noisySrc = await makeImageHeavyPdf(path.join(d, '噪声 页.pdf'), 1);
  const qLow = await pdfToImages(noisySrc, { outDir: freshDir('qlow'), dpi: 72, ranges: '1', quality: 1 });
  const qHigh = await pdfToImages(noisySrc, { outDir: freshDir('qhigh'), dpi: 72, ranges: '1', quality: 999 });
  assert.equal(qLow.ok, true);
  assert.equal(qHigh.ok, true);
  assert.ok(qLow.images[0].size < qHigh.images[0].size, `低质量 ${qLow.images[0].size} 应比高质量 ${qHigh.images[0].size} 小`);
  // 不认识的格式回落 jpeg
  const bmp = await pdfToImages(src, { outDir: freshDir('fmt'), dpi: 72, ranges: '1', format: 'bmp' });
  assert.equal(path.extname(bmp.images[0].output), '.jpg');
});

test('PDF 转图片：非法范围、扩展名、损坏、空文件、加密、零页', async () => {
  const d = freshDir('pdftoimg-bad');
  const src = await makePdf(path.join(d, 'a.pdf'), 2);
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  for (const bad of ['0', '3', '2-1', 'x']) {
    await assert.rejects(pdfToImages(src, { outDir: out, ranges: bad }), (e) => e.code === 'INVALID_RANGE', `ranges=${bad}`);
  }
  await assert.rejects(pdfToImages(corruptPdf(d), { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  await assert.rejects(pdfToImages(emptyFile(d, 'empty.pdf'), { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  const enc = path.join(d, 'enc.pdf'); fs.writeFileSync(enc, makeEncryptedPdf({ pages: 2 }));
  await assert.rejects(pdfToImages(enc, { outDir: out, ranges: '1' }), (e) => e.code === 'ENCRYPTED_PDF');
  const zero = path.join(d, 'zero.pdf'); fs.writeFileSync(zero, makeZeroPagePdf());
  await assert.rejects(pdfToImages(zero, { outDir: out }), (e) => e.code === 'PDF_EMPTY');
  const img = path.join(d, 'a.png'); await makeAlphaPng(img);
  await assert.rejects(pdfToImages(img, { outDir: out }), (e) => e.code === 'UNSUPPORTED_FILE');
  // 失败的转换不应留下空的输出子目录
  assert.deepEqual(fs.readdirSync(out), []);
});

// ───────────────────────── 7. 压缩 PDF ─────────────────────────
async function makeImageHeavyPdf(file, pages = 2) {
  // 用随机噪声 JPEG 做整页图，确保 PDF 体积大且栅格化/重排有压缩空间
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    const jpeg = await sharp(noiseBuffer(800, 600), { raw: { width: 800, height: 600, channels: 3 } })
      .jpeg({ quality: 98 }).toBuffer();
    const img = await pdf.embedJpg(jpeg);
    const page = pdf.addPage([595, 842]);
    page.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  }
  await fsp.writeFile(file, await pdf.save({ useObjectStreams: false }));
  return file;
}

test('PDF 压缩：四种预设、不增大原文件、输出有效 PDF、重名保护、中文文件名', async () => {
  const d = freshDir('compress-pdf');
  const heavy = await makeImageHeavyPdf(path.join(d, '扫描 合同.pdf'), 2);
  const original = fs.readFileSync(heavy);
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  for (const preset of ['light', 'balanced', 'small', 'strong']) {
    const r = await compressPdf(heavy, { outDir: out, preset });
    assert.equal(r.ok, true);
    assert.equal(r.preset, preset);
    assert.ok(['raster', 'lossless', 'original'].includes(r.method));
    assert.ok(['lossless', 'raster'].includes(r.method), `图片型 PDF 应该能真正变小（${preset} 用了 ${r.method}）`);
    assert.ok(r.newBytes <= r.originalBytes, '压缩结果绝不能比原文件大');
    assert.equal(r.savedBytes, r.originalBytes - r.newBytes);
    assert.equal(path.basename(r.output).startsWith('扫描 合同'), true);
    assert.ok(fs.existsSync(r.output));
    const doc = await PDFDocument.load(fs.readFileSync(r.output));
    assert.equal(doc.getPageCount(), 2);
    assert.equal(r.pageCount, 2);
  }
  // 4 次输出分别带 -2/-3/-4 后缀，不互相覆盖
  const names = fs.readdirSync(out).sort();
  assert.deepEqual(names, ['扫描 合同-compressed-2.pdf', '扫描 合同-compressed-3.pdf', '扫描 合同-compressed-4.pdf', '扫描 合同-compressed.pdf']);
  assert.deepEqual(fs.readFileSync(heavy), original, '原文件不能被修改');
  // 未知预设回落 balanced；DPI/质量极端值不报错
  const unknown = await compressPdf(heavy, { outDir: freshDir('preset'), preset: 'nope' });
  assert.equal(unknown.preset, 'balanced');
  const extreme = await compressPdf(heavy, { outDir: freshDir('extreme'), preset: 'strong', dpi: 99999, quality: 9999 });
  assert.equal(extreme.dpi, 400);
  assert.equal(extreme.quality, 100);
  const extremeLow = await compressPdf(heavy, { outDir: freshDir('extreme-low'), preset: 'light', dpi: 1, quality: 1 });
  assert.equal(extremeLow.dpi, 72);
  assert.equal(extremeLow.quality, 30);
  // 纯文字 PDF 不会失败；若无法变小则保留原样（method=original，newBytes==originalBytes）
  const textPdf = await makePdf(path.join(d, 'text.pdf'), 3);
  const txt = await compressPdf(textPdf, { outDir: freshDir('text'), preset: 'balanced' });
  assert.equal(txt.ok, true);
  assert.ok(txt.newBytes <= txt.originalBytes);
  if (txt.method === 'original') assert.equal(txt.newBytes, txt.originalBytes);
});

test('PDF 压缩：损坏、空文件、加密、零页、扩展名', async () => {
  const d = freshDir('compress-pdf-bad');
  const out = path.join(d, 'out'); fs.mkdirSync(out);
  await assert.rejects(compressPdf(corruptPdf(d), { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  await assert.rejects(compressPdf(emptyFile(d, 'empty.pdf'), { outDir: out }), (e) => e.code === 'PDF_CORRUPT');
  const enc = path.join(d, 'enc.pdf'); fs.writeFileSync(enc, makeEncryptedPdf({ pages: 2 }));
  await assert.rejects(compressPdf(enc, { outDir: out }), (e) => e.code === 'ENCRYPTED_PDF');
  const zero = path.join(d, 'zero.pdf'); fs.writeFileSync(zero, makeZeroPagePdf());
  await assert.rejects(compressPdf(zero, { outDir: out }), (e) => e.code === 'PDF_EMPTY');
  const img = path.join(d, 'a.png'); await makeAlphaPng(img);
  await assert.rejects(compressPdf(img, { outDir: out }), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(compressPdf(path.join(d, 'nope.pdf'), { outDir: out }), (e) => e.code === 'FILE_NOT_FOUND');
  assert.deepEqual(fs.readdirSync(out), []);
});
