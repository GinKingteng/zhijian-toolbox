// 指间轻转 · S4 PDF 增强测试
// 覆盖：压缩增强（目标/保留文字层/栅格化/无需压缩）、修复逐页可读、加密 PDF 密码全链、
// 合并书签、按书签拆分、图片转 PDF 每页多张+页码、可视化整理 plan、缩略图 dataUrl。
// 运行：node --test tests/feature-pdf-enhance.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { makeEncryptedPdf } from './helpers.mjs';
import { mergePdfs, splitPdf, pdfToImages, compressPdf } from '../src/core/pdf-tools.mjs';
import { imagesToPdf } from '../src/core/image-tools.mjs';
import {
  probePdfPages, repairPdfEnhanced, applyPdfPlan, renderPdfThumbs, writeOutlinesCompat,
} from '../src/core/pdf-enhance.mjs';

const require = createRequire(import.meta.url);
// 与 pdf-tools 内部一致：压缩的 lossless 重写和“已足够小”判定要用同一个 pdf-lib build。
const { PDFDocument: CantoDocument, StandardFonts: CantoFonts } = require('@cantoo/pdf-lib');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-pdf-enhance-'));
test.after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true });
});

let seq = 0;
async function outDir(name) {
  seq += 1;
  const d = path.join(TMP, `${String(seq).padStart(2, '0')}-${name}`);
  await fsp.mkdir(d, { recursive: true });
  return d;
}

/* ------------------------------ 构造素材 ------------------------------ */

let noiseCache = null;
function bigNoiseJpeg() {
  if (noiseCache) return noiseCache;
  const w = 1400;
  const h = 1000;
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  let seed = 12345;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    img.data[i] = seed & 255;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    img.data[i + 1] = (seed >> 8) & 255;
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    img.data[i + 2] = (seed >> 16) & 255;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  noiseCache = canvas.toBuffer('image/jpeg', 100);
  return noiseCache;
}

async function makeTextPdf(file, texts) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const t of texts) {
    const p = doc.addPage([300, 200]);
    p.drawText(t, { x: 20, y: 150, size: 14, font });
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

/** 含一张大噪声 JPEG（约 1.9MB）+ 文字层的 PDF（useObjectStreams:false，有压缩空间）。 */
async function makeBigImageTextPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([700, 500]);
  const emb = await doc.embedJpg(bigNoiseJpeg());
  page.drawImage(emb, { x: 0, y: 0, width: 700, height: 500 });
  page.drawText('Keep this text layer', { x: 30, y: 460, size: 18, font });
  await fsp.writeFile(file, await doc.save({ useObjectStreams: false }));
  return file;
}

/** 用 @cantoo/pdf-lib 以对象流保存的极小 PDF：再压缩不会更小（用于验证 skipped）。 */
async function makeTinyNoGainPdf(file) {
  const doc = await CantoDocument.create();
  const font = await doc.embedFont(CantoFonts.Helvetica);
  const page = doc.addPage([300, 200]);
  page.drawText('tiny', { x: 20, y: 150, size: 12, font });
  await fsp.writeFile(file, await doc.save({ useObjectStreams: true }));
  return file;
}

async function makeGalleryImages(dir, count) {
  await fsp.mkdir(dir, { recursive: true });
  const colors = ['#e63946', '#457b9d', '#2a9d8f', '#e9c46a', '#f4a261', '#6d597a', '#b56576', '#355070', '#52b788'];
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const canvas = createCanvas(320, 240);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = colors[i % colors.length];
    ctx.fillRect(0, 0, 320, 240);
    const file = path.join(dir, `img-${String(i + 1).padStart(2, '0')}.png`);
    await fsp.writeFile(file, canvas.toBuffer('image/png'));
    files.push(file);
  }
  return files;
}

/** 含树形书签的 PDF：第一章（含子书签）、第二章、附录。 */
async function makeBookmarkedPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  ['P1 Preface', 'P2 ChapterOne-A', 'P3 ChapterOne-B', 'P4 Appendix'].forEach((t) => {
    const page = doc.addPage([300, 200]);
    page.drawText(t, { x: 20, y: 150, size: 14, font });
  });
  await writeOutlinesCompat(doc, [
    { title: '前言', page: 1, level: 1 },
    { title: '第一章', page: 2, level: 1 },
    { title: '第一小节', page: 2, level: 2 },
    { title: '附录', page: 4, level: 1 },
  ]);
  await fsp.writeFile(file, await doc.save());
  return file;
}

/* ------------------------------ 读取工具 ------------------------------ */

async function pdfText(file, pageNo) {
  const bytes = await fsp.readFile(file);
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), verbosity: 0, useWorkerFetch: false,
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
  });
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(pageNo);
    const tc = await page.getTextContent();
    return (tc.items || []).map((it) => (typeof it.str === 'string' ? it.str : '')).join('');
  } finally {
    await task.destroy();
  }
}

async function pdfTexts(file) {
  const bytes = await fsp.readFile(file);
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), verbosity: 0, useWorkerFetch: false,
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
  });
  const pdf = await task.promise;
  try {
    const out = [];
    for (let pn = 1; pn <= pdf.numPages; pn += 1) {
      const page = await pdf.getPage(pn);
      const tc = await page.getTextContent();
      out.push((tc.items || []).map((it) => (typeof it.str === 'string' ? it.str : '')).join(''));
    }
    return out;
  } finally {
    await task.destroy();
  }
}

/** 读回 pdfjs getOutline 的顶层条目：{title, page}[]。 */
async function outlineTop(file) {
  const bytes = await fsp.readFile(file);
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), verbosity: 0, useWorkerFetch: false,
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
  });
  const pdf = await task.promise;
  try {
    const outline = (await pdf.getOutline()) || [];
    const out = [];
    for (const it of outline) {
      let page = 0;
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (Array.isArray(dest) && dest.length) {
          page = typeof dest[0] === 'number' ? dest[0] + 1 : (await pdf.getPageIndex(dest[0])) + 1;
        }
      } catch { page = 0; }
      out.push({ title: it.title, page });
    }
    return out;
  } finally {
    await task.destroy();
  }
}

/* ================================================================== */
/* 1. 压缩增强                                                         */
/* ================================================================== */

test('压缩增强：目标可达时 reached=true 且不超过目标，目标优先于 preset，文字层保留', async () => {
  const big = await makeBigImageTextPdf(path.join(TMP, 'big-compress.pdf'));
  const origSize = (await fsp.stat(big)).size;
  const targetKb = Math.ceil(origSize / 1024 * 0.25);
  const d = await outDir('compress-reach');
  // 同时给高 preset：仍应以 targetSize 为准（目标优先）
  const r = await compressPdf(big, { outDir: d, preset: 'strong', dpi: 400, quality: 100, targetSize: targetKb });
  assert.equal(r.ok, true);
  assert.equal(r.reached, true);
  assert.equal(r.targetBytes, targetKb * 1024);
  assert.ok(r.size <= targetKb * 1024, `size=${r.size} 应不超过目标 ${targetKb * 1024}`);
  assert.equal(r.newBytes, r.size);
  assert.equal(r.originalBytes, origSize);
  assert.ok(r.savedBytes > 0);
  assert.equal(r.searchable, true, '保留文字层的结果应可搜索');
  assert.equal(r.keepTextLayer, true);
  assert.equal(r.methodDetail, 'image-recompress');
  assert.ok(r.output && await fsp.stat(r.output).then((s) => s.size === r.size));
  assert.ok((await pdfText(r.output, 1)).includes('Keep this text layer'), '文字层必须仍可提取（未栅格化）');
  const doc = await PDFDocument.load(await fsp.readFile(r.output));
  assert.equal(doc.getPageCount(), 1);
});

test('压缩增强：目标不可达返回 reached=false、minBytes>target，keepTextLayer 下文字仍可提取', async () => {
  const big = await makeBigImageTextPdf(path.join(TMP, 'big-unreachable.pdf'));
  const d = await outDir('compress-unreachable');
  const r = await compressPdf(big, { outDir: d, targetSize: 1, keepTextLayer: true });
  assert.equal(r.ok, true);
  assert.equal(r.reached, false);
  assert.equal(r.targetBytes, 1024);
  assert.ok(r.minBytes > 1024, `最小可达 ${r.minBytes} 应大于目标 1024`);
  assert.equal(r.size, r.minBytes);
  assert.equal(r.method, 'image-recompress');
  assert.equal(r.searchable, true);
  assert.ok(r.output);
  assert.ok((await pdfText(r.output, 1)).includes('Keep this text layer'));

  // 纯文本 PDF：无图片可重编码，也不栅格化
  const tiny = await makeTextPdf(path.join(TMP, 'text-unreachable.pdf'), ['Alpha', 'Beta']);
  const r2 = await compressPdf(tiny, { outDir: d, targetSize: 1 });
  assert.equal(r2.ok, true);
  assert.equal(r2.reached, false);
  assert.ok(r2.minBytes > 1024);
  assert.equal(r2.searchable, true);
  const t = await pdfTexts(r2.output);
  assert.ok(t[0].includes('Alpha') && t[1].includes('Beta'), '纯文本 PDF 输出应仍可提取文字');
});

test('压缩增强：keepTextLayer=false + 极低目标 → 整页栅格化 searchable=false 且 note 含“不可搜索”', async () => {
  const big = await makeBigImageTextPdf(path.join(TMP, 'big-raster.pdf'));
  const d = await outDir('compress-raster');
  const r = await compressPdf(big, { outDir: d, keepTextLayer: false, targetSize: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.keepTextLayer, false);
  assert.equal(r.reached, false);
  assert.equal(r.searchable, false);
  assert.equal(r.method, 'raster');
  assert.match(r.note, /不可搜索/);
  assert.ok(r.output);
  assert.ok((await pdfText(r.output, 1)).trim() === '', '栅格化结果不应能提取到文字');
});

test('压缩增强：无收益时不写副本，skipped:true 且 note 含“无需压缩”', async () => {
  const tiny = await makeTinyNoGainPdf(path.join(TMP, 'tiny-nogain.pdf'));
  const origSize = (await fsp.stat(tiny)).size;
  const d = await outDir('compress-skip');
  const r = await compressPdf(tiny, { outDir: d });
  assert.equal(r.ok, true);
  assert.equal(r.skipped, true);
  assert.match(r.note, /无需压缩/);
  assert.equal(r.output, null);
  assert.deepEqual(r.outputs, []);
  assert.equal(r.newBytes, origSize);
  assert.equal(r.size, origSize);
  assert.deepEqual(await fsp.readdir(d), []);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].skipped, true);
});

test('压缩增强：preset 旧行为不退化（大图 PDF 变小、method 在旧集合、文字可提取）', async () => {
  const big = await makeBigImageTextPdf(path.join(TMP, 'big-preset.pdf'));
  const origSize = (await fsp.stat(big)).size;
  const d = await outDir('compress-preset');
  const r = await compressPdf(big, { outDir: d, preset: 'strong', password: '' });
  assert.equal(r.ok, true);
  assert.ok(!(r.warnings || []).some((w) => w.code === 'DECRYPTED_OUTPUT'), '未加密文件传空 password 不应报解密告警');
  assert.ok(r.output && await fsp.stat(r.output));
  assert.ok(r.newBytes <= origSize, '压缩结果不应比原文件大');
  assert.ok(['raster', 'lossless', 'original'].includes(r.method), `旧测试要求 method 在旧集合：${r.method}`);
  assert.equal(r.searchable, true);
  assert.ok((await pdfText(r.output, 1)).includes('Keep this text layer'));
});

/* ================================================================== */
/* 2. 修复增强                                                         */
/* ================================================================== */

test('修复增强：probe 逐页可读；repair 保留全部页和文字；keepReadable 输出页数=可读数', async () => {
  const src = await makeTextPdf(path.join(TMP, 'repair-good.pdf'), ['Repair Alpha', 'Repair Beta']);
  const probe = await probePdfPages(src);
  assert.equal(probe.ok, true);
  assert.equal(probe.total, 2);
  assert.equal(probe.pages.length, 2);
  for (const [i, p] of probe.pages.entries()) {
    assert.equal(p.page, i + 1);
    assert.equal(p.readable, true);
    assert.equal(typeof p.reason, 'string');
  }

  const d = await outDir('repair');
  const r = await repairPdfEnhanced(src, { outDir: d });
  assert.equal(r.ok, true);
  assert.equal(r.total, 2);
  assert.equal(r.kept, 2);
  assert.equal(r.pageCount, 2);
  assert.deepEqual(r.skippedPages, []);
  assert.equal(r.pages.length, 2);
  assert.ok(r.output && await fsp.stat(r.output));
  assert.ok(path.basename(r.output).includes('修复'));
  const texts = await pdfTexts(r.output);
  assert.ok(texts[0].includes('Repair Alpha') && texts[1].includes('Repair Beta'));

  const r2 = await repairPdfEnhanced(src, { outDir: d, mode: 'keepReadable' });
  assert.equal(r2.ok, true);
  assert.equal(r2.kept, r2.pages.filter((p) => p.readable).length);
  assert.equal(r2.pageCount, r2.kept);
  assert.equal(r2.kept, 2);
  assert.ok(path.basename(r2.output).includes('可读页'));
  const doc2 = await PDFDocument.load(await fsp.readFile(r2.output));
  assert.equal(doc2.getPageCount(), r2.kept);

  // 完全不可修复 → PDF_CORRUPT
  const junk = path.join(TMP, 'repair-junk.pdf');
  await fsp.writeFile(junk, 'this is not a pdf at all');
  await assert.rejects(() => repairPdfEnhanced(junk, { outDir: d }), (e) => e.code === 'PDF_CORRUPT');
});

/* ================================================================== */
/* 3. 书签：合并 / 按书签拆分                                          */
/* ================================================================== */

test('mergePdfs：addBookmarks 默认 true，顶层条目=文件数，标题=文件名，指向各源文件第一页', async () => {
  const a = await makeTextPdf(path.join(TMP, 'merge-a.pdf'), ['A1', 'A2']);
  const b = await makeTextPdf(path.join(TMP, 'merge-b.pdf'), ['B1']);
  const c = await makeTextPdf(path.join(TMP, 'merge-c.pdf'), ['C1']);
  const d = await outDir('merge-bookmarks');

  const r = await mergePdfs([a, b, c], { outDir: d, filename: 'merged' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 4);
  assert.equal(r.bookmarks, 3);
  assert.equal(r.addBookmarks, true);
  const top = await outlineTop(r.output);
  assert.equal(top.length, 3, '顶层书签数应等于源文件数');
  assert.deepEqual(top.map((x) => x.title), ['merge-a', 'merge-b', 'merge-c']);
  assert.deepEqual(top.map((x) => x.page), [1, 3, 4], '书签应指向每个源文件第一页');
  // 追加的书签也能被 pdfjs 逐节点读回
  const withBookmark = await mergePdfs([a, b], { outDir: d, filename: 'merged-default' });
  assert.equal((await outlineTop(withBookmark.output)).length, 2);

  // addBookmarks:false → 不生成大纲
  const r2 = await mergePdfs([a, b], { outDir: d, filename: 'no-bookmarks', addBookmarks: false });
  assert.equal(r2.ok, true);
  assert.equal(r2.bookmarks, 0);
  assert.deepEqual(await outlineTop(r2.output), []);

  // 旧行为（不关心书签）仍保留页数/顺序
  assert.equal(r2.pageCount, 3);
});

test('splitPdf mode=bookmarks：按顶层书签标题命名，页码区间正确；无书签抛 NO_BOOKMARKS', async () => {
  const src = await makeBookmarkedPdf(path.join(TMP, 'split-bookmarks.pdf'));
  const d = await outDir('split-bookmarks');
  const r = await splitPdf(src, { outDir: d, mode: 'bookmarks' });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'bookmarks');
  assert.equal(r.files.length, 3, '三个顶层书签 → 三份文件');
  assert.deepEqual(r.files.map((f) => [f.from, f.to]), [[1, 1], [2, 3], [4, 4]]);
  assert.deepEqual(r.files.map((f) => f.pages), [1, 2, 1]);
  assert.deepEqual(r.files.map((f) => f.title), ['前言', '第一章', '附录']);
  const names = r.files.map((f) => path.basename(f.output));
  assert.ok(names[0].includes('前言'), `第一份文件名应含书签标题：${names[0]}`);
  assert.ok(names[1].includes('第一章'), `第二份文件名应含书签标题：${names[1]}`);
  assert.ok(names[2].includes('附录'), `第三份文件名应含书签标题：${names[2]}`);
  assert.equal(await pdfText(r.files[0].output, 1).then((t) => t.includes('P1 Preface')), true);
  const mid = await pdfTexts(r.files[1].output);
  assert.ok(mid.length === 2 && mid[0].includes('P2 ChapterOne-A') && mid[1].includes('P3 ChapterOne-B'));

  // 无书签 → NO_BOOKMARKS
  const plain = await makeTextPdf(path.join(TMP, 'split-no-bookmarks.pdf'), ['No outline']);
  await assert.rejects(() => splitPdf(plain, { outDir: d, mode: 'bookmarks' }), (e) => e.code === 'NO_BOOKMARKS');
});

/* ================================================================== */
/* 4. 加密 PDF：password 全链                                          */
/* ================================================================== */

test('加密 PDF：merge/split/pdfToImages/compress/probe/repair/applyPdfPlan/renderPdfThumbs 统一密码行为', async () => {
  const encA = path.join(TMP, 'enc-a.pdf');
  const encB = path.join(TMP, 'enc-b.pdf');
  await fsp.writeFile(encA, makeEncryptedPdf({ pages: 2 }));
  await fsp.writeFile(encB, makeEncryptedPdf({ pages: 2 }));

  const cases = [
    ['mergePdfs', (o) => mergePdfs([encA, encB], { ...o, outDir: path.join(TMP, 'enc-out-merge') })],
    ['splitPdf', (o) => splitPdf(encA, { ...o, outDir: path.join(TMP, 'enc-out-split'), mode: 'each' })],
    ['pdfToImages', (o) => pdfToImages(encA, { ...o, outDir: path.join(TMP, 'enc-out-images'), dpi: 72 })],
    ['compressPdf', (o) => compressPdf(encA, { ...o, outDir: path.join(TMP, 'enc-out-compress') })],
    ['probePdfPages', (o) => probePdfPages(encA, o)],
    ['repairPdfEnhanced', (o) => repairPdfEnhanced(encA, { ...o, outDir: path.join(TMP, 'enc-out-repair') })],
    ['applyPdfPlan', (o) => applyPdfPlan([encA], { ...o, outDir: path.join(TMP, 'enc-out-plan') })],
    ['renderPdfThumbs', (o) => renderPdfThumbs(encA, o)],
  ];
  for (const name of ['merge', 'split', 'images', 'compress', 'plan', 'repair']) {
    await fsp.mkdir(path.join(TMP, `enc-out-${name}`), { recursive: true });
  }

  for (const [name, run] of cases) {
    await assert.rejects(() => run({}), (e) => e && e.code === 'ENCRYPTED_PDF', `${name} 未给密码应抛 ENCRYPTED_PDF`);
    await assert.rejects(() => run({ password: 'wrong-password' }), (e) => e && e.code === 'BAD_PASSWORD', `${name} 错误密码应抛 BAD_PASSWORD`);
    const r = await run({ password: '' });
    assert.equal(r.ok, true, `${name} 空密码（空用户密码 PDF）应能处理`);
  }
});

/* ================================================================== */
/* 5. 图片转 PDF：perPage + pageNumbers                                */
/* ================================================================== */

test('imagesToPdf：9 张图 perPage=4 → 3 页；pageNumbers 每页底部居中页码；原图不变', async () => {
  const files = await makeGalleryImages(path.join(TMP, 'gallery'), 9);
  const before = await Promise.all(files.map((f) => fsp.readFile(f)));
  const d = await outDir('images-perpage');
  const r = await imagesToPdf(files, { outDir: d, perPage: 4, pageNumbers: true });
  assert.equal(r.ok, true);
  assert.equal(r.perPage, 4);
  assert.equal(r.pageCount, 3);
  assert.equal(r.pages, 3);
  assert.equal(r.pageNumbers, true);
  const doc = await PDFDocument.load(await fsp.readFile(r.output));
  assert.equal(doc.getPageCount(), 3);
  const texts = await pdfTexts(r.output);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(texts[i].trim().includes(String(i + 1)), `第 ${i + 1} 页应含页码 ${i + 1}，实际：${JSON.stringify(texts[i])}`);
  }
  const after = await Promise.all(files.map((f) => fsp.readFile(f)));
  for (let i = 0; i < files.length; i += 1) assert.ok(before[i].equals(after[i]), `原图 ${i + 1} 不应被修改`);
  // 4+4+1
  assert.equal(r.items.length, 9);
  assert.equal(r.items[8].page, 3);
});

test('imagesToPdf：perPage=1 旧行为不变（页数=图片数，auto 页面尺寸为 96dpi 换算）', async () => {
  const files = await makeGalleryImages(path.join(TMP, 'gallery-single'), 2);
  const d = await outDir('images-single');
  const r = await imagesToPdf(files, { outDir: d, perPage: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.equal(r.pages, 2);
  assert.equal(r.perPage, 1);
  assert.equal(r.pageNumbers, false);
  const doc = await PDFDocument.load(await fsp.readFile(r.output));
  assert.equal(doc.getPageCount(), 2);
  assert.ok(Math.abs(doc.getPage(0).getWidth() - 320 * 72 / 96) < 1, 'auto 页面宽度应为 320*72/96');
  assert.ok(Math.abs(doc.getPage(0).getHeight() - 240 * 72 / 96) < 1);
  const r2 = await imagesToPdf(files, { outDir: d, perPage: 1, pageNumbers: true });
  const texts = await pdfTexts(r2.output);
  assert.ok(texts[0].includes('1') && texts[1].includes('2'));
});

/* ================================================================== */
/* 6. 可视化整理 applyPdfPlan / 缩略图 renderPdfThumbs                 */
/* ================================================================== */

test('applyPdfPlan：多源页面顺序/旋转/删除/合并', async () => {
  const a = await makeTextPdf(path.join(TMP, 'plan-a.pdf'), ['A1', 'A2', 'A3']);
  const b = await makeTextPdf(path.join(TMP, 'plan-b.pdf'), ['B1', 'B2']);
  const d = await outDir('plan');
  const plan = {
    pages: [
      { source: 1, page: 2, rotate: 90 },
      { source: 0, page: 1, rotate: 0 },
      { source: 0, page: 3, rotate: 180 },
    ],
  };
  const r = await applyPdfPlan([a, b], { outDir: d, plan: JSON.stringify(plan) });
  assert.equal(r.ok, true);
  assert.equal(r.outputs.length, 1);
  assert.equal(r.output, r.outputs[0]);
  assert.equal(r.pageCount, 3);
  const texts = await pdfTexts(r.output);
  assert.deepEqual(texts.map((t) => t.trim()), ['B2', 'A1', 'A3'], '顺序应按 plan，未列入的页被删除');
  const doc = await PDFDocument.load(await fsp.readFile(r.output));
  assert.deepEqual(doc.getPages().map((p) => p.getRotation().angle), [90, 0, 180]);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].ok, true);
});

test('applyPdfPlan：splits 切分多份；无 plan 按原序合并；非法 plan 报 INVALID_PLAN', async () => {
  const a = await makeTextPdf(path.join(TMP, 'plan2-a.pdf'), ['A1', 'A2', 'A3']);
  const b = await makeTextPdf(path.join(TMP, 'plan2-b.pdf'), ['B1', 'B2']);
  const d = await outDir('plan-splits');

  // 原序 5 页，splits [2,4] → 2/2/1
  const r = await applyPdfPlan([a, b], { outDir: d, plan: { splits: [2, 4] } });
  assert.equal(r.ok, true);
  assert.equal(r.outputs.length, 3);
  assert.deepEqual(r.files.map((f) => [f.from, f.to, f.pages]), [[1, 2, 2], [3, 4, 2], [5, 5, 1]]);
  assert.equal(r.pageCount, 5);
  assert.deepEqual(r.splits, [2, 4]);
  const texts0 = await pdfTexts(r.files[0].output);
  assert.deepEqual(texts0.map((t) => t.trim()), ['A1', 'A2']);
  const texts2 = await pdfTexts(r.files[2].output);
  assert.deepEqual(texts2.map((t) => t.trim()), ['B2']);

  // 完全不传 plan：按输入顺序整本输出
  const r2 = await applyPdfPlan([a, b], { outDir: d });
  assert.equal(r2.ok, true);
  assert.equal(r2.outputs.length, 1);
  assert.equal(r2.pageCount, 5);
  assert.deepEqual((await pdfTexts(r2.output)).map((t) => t.trim()), ['A1', 'A2', 'A3', 'B1', 'B2']);

  // 非法
  const bads = [
    '{not-json',
    { pages: [{ source: 0, page: 99 }] },
    { pages: [{ source: 0, page: 1, rotate: 45 }] },
    { pages: [] },
    { pages: [{ source: 2, page: 1 }] },
    { splits: [5] },
  ];
  for (const bad of bads) {
    await assert.rejects(() => applyPdfPlan([a, b], { outDir: d, plan: bad }), (e) => e.code === 'INVALID_PLAN',
      `非法 plan 应抛 INVALID_PLAN：${JSON.stringify(bad)}`);
  }
});

test('renderPdfThumbs：每页 dataUrl（index 1 起，约 160px 宽），多页总数正确', async () => {
  const src = await makeTextPdf(path.join(TMP, 'thumbs.pdf'), ['T1', 'T2', 'T3']);
  const r = await renderPdfThumbs(src, {});
  assert.equal(r.ok, true);
  assert.equal(r.total, 3);
  assert.equal(r.pages.length, 3);
  for (let i = 0; i < 3; i += 1) {
    const p = r.pages[i];
    assert.equal(p.index, i + 1);
    assert.match(p.dataUrl, /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/, 'dataUrl 应为 JPEG base64');
    const buf = Buffer.from(p.dataUrl.split(',')[1], 'base64');
    assert.ok(buf.length > 100);
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);
    assert.equal(p.width, 160);
    assert.ok(p.height > 0);
  }
  // 数组形式单文件
  const r2 = await renderPdfThumbs([src], {});
  assert.equal(r2.ok, true);
  assert.equal(r2.total, 3);
  // 多文件：files[i] 各自带 total/pages，顶层 total 为页数合计
  const src2 = await makeTextPdf(path.join(TMP, 'thumbs2.pdf'), ['X1']);
  const r3 = await renderPdfThumbs([src, src2], {});
  assert.equal(r3.ok, true);
  assert.equal(r3.files.length, 2);
  assert.equal(r3.total, 4);
  assert.equal(r3.files[0].pages.length, 3);
  assert.equal(r3.files[1].pages.length, 1);

  // 页数上限 300
  const bigDoc = await PDFDocument.create();
  for (let i = 0; i < 301; i += 1) bigDoc.addPage([200, 200]);
  const big = path.join(TMP, 'thumbs-301.pdf');
  await fsp.writeFile(big, await bigDoc.save());
  await assert.rejects(() => renderPdfThumbs(big, {}), (e) => e.code === 'TOO_MANY_PAGES');
});
