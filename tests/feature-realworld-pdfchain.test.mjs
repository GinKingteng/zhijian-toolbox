// 指间轻转 · 第二轮优化 G3：PDF 工作流链路（真实场景验收）
// 覆盖：
//   1) mergePdfs keepSourceBookmarks（默认保留源书签，作为文件书签的子书签；标题去 -searchable/-ocr 后缀）
//   2) splitPdf 每个分片保留页范围内的原书签（重映射页码/层级；命名不变）
//   3) applyPdfPlan 输出保留源书签（源页→输出页映射、删页丢弃；多源顶层=源文件名）
//   4) compressPdf 保留文字层时重编码 FlateDecode 8-bit DeviceRGB/DeviceGray（无 SMask/Mask/Indexed）为 JPEG
//   5) pdf-inspect 图像型空白页（只有图片但渲染近白 → 空白页），有内容图片页不误判
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test tests/feature-realworld-pdfchain.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { mergePdfs, splitPdf, compressPdf } from '../src/core/pdf-tools.mjs';
import { applyPdfPlan, writeOutlinesCompat } from '../src/core/pdf-enhance.mjs';
import { readPdfOutline } from '../src/core/pdf-bookmarks.mjs';
import { inspectPdf } from '../src/core/pdf-inspect.mjs';

const require = createRequire(import.meta.url);
const pdfLib = require('@cantoo/pdf-lib');
const { PDFDocument, StandardFonts, PDFName, PDFRawStream, decodePDFRawStream } = pdfLib;

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-realworld-pdfchain-'));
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

/** 生成一个多页文字 PDF（可选大纲）。entries: [{title,page,level}] */
async function makePdf(file, texts, entries) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const t of texts) {
    const p = doc.addPage([300, 200]);
    p.drawText(t, { x: 20, y: 150, size: 14, font });
  }
  if (entries && entries.length) await writeOutlinesCompat(doc, entries);
  await fsp.writeFile(file, await doc.save());
  return file;
}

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
  const doc = await PDFDocument.load(await fsp.readFile(file));
  const out = [];
  for (let i = 1; i <= doc.getPageCount(); i += 1) out.push(await pdfText(file, i));
  return out;
}

/** 噪声画布（RGB 三通道，alpha 全 255） */
function noisyCanvas(w, h, seed0 = 12345) {
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  let seed = seed0;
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
  return canvas;
}

/** 取文档里的所有 Image XObject：{ref, dict, filter, cs, bpc, width, height, smask, hasAlphaMask, contentsLength} */
function imageObjects(doc) {
  const list = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const dict = obj.dict;
    const st = dict.get(PDFName.of('Subtype'));
    const stv = st && typeof st.decodeText === 'function' ? st.decodeText() : String(st);
    if (stv !== 'Image') continue;
    const num = (key) => {
      const v = dict.get(PDFName.of(key));
      if (!v) return NaN;
      return typeof v.asNumber === 'function' ? v.asNumber() : Number(v);
    };
    const filterVal = dict.get(PDFName.of('Filter'));
    const csVal = dict.get(PDFName.of('ColorSpace'));
    list.push({
      ref,
      refKey: String(ref),
      dict,
      filter: String(filterVal ?? ''),
      cs: String(csVal ?? ''),
      bpc: num('BitsPerComponent'),
      width: num('Width'),
      height: num('Height'),
      smaskRef: dict.get(PDFName.of('SMask')) || null,
      maskRef: dict.get(PDFName.of('Mask')) || null,
      hasDecodeParms: Boolean(dict.get(PDFName.of('DecodeParms'))),
      contentsLength: obj.contents.length,
    });
  }
  return list;
}

/** 用一串 RGB PNG 造一个 1 页 PDF（含文字层） */
async function makeImagePdf(file, pngBuffs, text) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  let y = 350;
  for (const png of pngBuffs) {
    const emb = await doc.embedPng(png);
    page.drawImage(emb, { x: 10, y, width: 200, height: 150 });
    y -= 170;
  }
  if (text) page.drawText(text, { x: 10, y: 10, size: 16, font });
  await fsp.writeFile(file, await doc.save({ useObjectStreams: false }));
  return file;
}

/** 保存 → 重载后拿到的图像对象（embedPng 的对象在保存前不可枚举） */
async function reloadImagePdf(pdfBytes) {
  return PDFDocument.load(pdfBytes);
}

/* ================================================================== */
/* 1. mergePdfs keepSourceBookmarks                                     */
/* ================================================================== */

test('mergePdfs：keepSourceBookmarks 默认 true —— 源书签作为子书签挂在文件书签下，标题去掉 -searchable/-ocr 后缀', async () => {
  const d = await outDir('merge-keep');
  const a = await makePdf(
    path.join(TMP, 'book-a-searchable.pdf'),
    ['A1', 'A2', 'A3'],
    [
      { title: '前言', page: 1, level: 1 },
      { title: '第一章', page: 2, level: 1 },
      { title: '第一小节', page: 2, level: 2 },
      { title: '附录', page: 3, level: 1 },
    ],
  );
  const b = await makePdf(
    path.join(TMP, 'book-b-ocr.pdf'),
    ['B1', 'B2'],
    [
      { title: 'B章', page: 1, level: 1 },
      { title: 'B节', page: 2, level: 2 },
    ],
  );

  const r = await mergePdfs([a, b], { outDir: d, filename: 'merged-keep' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 5);
  assert.equal(r.addBookmarks, true);
  assert.equal(r.keepSourceBookmarks, true, '返回字段应报告 keepSourceBookmarks 默认 true');
  assert.equal(r.bookmarks, 8, '文件书签 2 条 + 源书签 6 条');
  const outline = await readPdfOutline(r.output);
  assert.deepEqual(outline, [
    { title: 'book-a', page: 1, level: 1 },
    { title: '前言', page: 1, level: 2 },
    { title: '第一章', page: 2, level: 2 },
    { title: '第一小节', page: 2, level: 3 },
    { title: '附录', page: 3, level: 2 },
    { title: 'book-b', page: 4, level: 1 },
    { title: 'B章', page: 4, level: 2 },
    { title: 'B节', page: 5, level: 3 },
  ]);
  // 书签标题去后缀，但 items 的顺序/页数/文本不受影响
  assert.equal(r.items[0].bookmarkTitle, 'book-a');
  assert.equal(r.items[1].bookmarkTitle, 'book-b');
  assert.deepEqual((await pdfTexts(r.output)).map((t) => t.trim()), ['A1', 'A2', 'A3', 'B1', 'B2']);

  // keepSourceBookmarks=false：只留每源一条顶层书签（旧行为）
  const r2 = await mergePdfs([a, b], { outDir: d, filename: 'merged-no-source', keepSourceBookmarks: false });
  assert.equal(r2.keepSourceBookmarks, false);
  assert.equal(r2.bookmarks, 2);
  assert.deepEqual(await readPdfOutline(r2.output), [
    { title: 'book-a', page: 1, level: 1 },
    { title: 'book-b', page: 4, level: 1 },
  ]);

  // addBookmarks=false：不加文件名级书签，但 keepSourceBookmarks 默认 true → 仍保留源书签（顶层、页码偏移）
  const r3 = await mergePdfs([a, b], { outDir: d, filename: 'merged-nobm', addBookmarks: false });
  assert.equal(r3.addBookmarks, false);
  assert.equal(r3.bookmarks, 6, '6 条源书签');
  const o3 = await readPdfOutline(r3.output);
  assert.equal(o3.some((e) => e.title === 'book-a' || e.title === 'book-b'), false, '不加文件名级书签');
  assert.deepEqual(o3, [
    { title: '前言', page: 1, level: 1 },
    { title: '第一章', page: 2, level: 1 },
    { title: '第一小节', page: 2, level: 2 },
    { title: '附录', page: 3, level: 1 },
    { title: 'B章', page: 4, level: 1 },
    { title: 'B节', page: 5, level: 2 },
  ]);
  // 两个开关都关 → 无书签
  const r3none = await mergePdfs([a, b], { outDir: d, filename: 'merged-nobm-nosource', addBookmarks: false, keepSourceBookmarks: false });
  assert.equal(r3none.bookmarks, 0);
  assert.deepEqual(await readPdfOutline(r3none.output), []);
});

test('mergePdfs：无书签源不影响（仍每源一条顶级书签）；混入有书签源时只追加它的源书签', async () => {
  const d = await outDir('merge-mixed');
  const a = await makePdf(path.join(TMP, 'plain-a.pdf'), ['A1', 'A2']);
  const b = await makePdf(
    path.join(TMP, 'rich-b.pdf'),
    ['B1', 'B2'],
    [{ title: 'Rich1', page: 1, level: 1 }, { title: 'Rich2', page: 2, level: 1 }],
  );
  const r = await mergePdfs([a, b], { outDir: d, filename: 'merged-mixed' });
  assert.equal(r.pageCount, 4);
  assert.equal(r.bookmarks, 4);
  assert.deepEqual(await readPdfOutline(r.output), [
    { title: 'plain-a', page: 1, level: 1 },
    { title: 'rich-b', page: 3, level: 1 },
    { title: 'Rich1', page: 3, level: 2 },
    { title: 'Rich2', page: 4, level: 2 },
  ]);
});

/* ================================================================== */
/* 2. splitPdf 保留分片内的书签                                         */
/* ================================================================== */

test('splitPdf：each/every/ranges 分片保留页范围内的原书签并重映射页码与层级；无书签源不变', async () => {
  const src = await makePdf(
    path.join(TMP, 'split-src.pdf'),
    ['S1', 'S2', 'S3', 'S4'],
    [
      { title: '第一章', page: 1, level: 1 },
      { title: '第一节', page: 2, level: 2 },
      { title: '第二章', page: 3, level: 1 },
      { title: '附录', page: 4, level: 1 },
    ],
  );
  const d = await outDir('split-each');

  // each：每页一份；分片内只保留该页书签，失去父书签的子书签升为顶级
  const each = await splitPdf(src, { outDir: d, mode: 'each' });
  assert.equal(each.files.length, 4);
  assert.deepEqual(await readPdfOutline(each.files[0].output), [{ title: '第一章', page: 1, level: 1 }]);
  assert.deepEqual(await readPdfOutline(each.files[1].output), [{ title: '第一节', page: 1, level: 1 }]);
  assert.deepEqual(await readPdfOutline(each.files[2].output), [{ title: '第二章', page: 1, level: 1 }]);
  assert.deepEqual(await readPdfOutline(each.files[3].output), [{ title: '附录', page: 1, level: 1 }]);
  // 命名不变：<base>-pN
  assert.equal(path.basename(each.files[0].output), 'split-src-p1.pdf');
  assert.equal(path.basename(each.files[3].output), 'split-src-p4.pdf');

  // ranges 1-2：两份；第一份保留 第一章(p1,l1) + 第一节(p2→2,l2)
  const ranges = await splitPdf(src, { outDir: d, mode: 'ranges', ranges: '1-2,3-4' });
  assert.equal(ranges.files.length, 2);
  assert.deepEqual(await readPdfOutline(ranges.files[0].output), [
    { title: '第一章', page: 1, level: 1 },
    { title: '第一节', page: 2, level: 2 },
  ]);
  assert.deepEqual(await readPdfOutline(ranges.files[1].output), [
    { title: '第二章', page: 1, level: 1 },
    { title: '附录', page: 2, level: 1 },
  ]);
  assert.equal(path.basename(ranges.files[0].output), 'split-src-p1-2.pdf');
  assert.equal(path.basename(ranges.files[1].output), 'split-src-p3-4.pdf');

  // every 2：按页分段，书签随页范围走
  const every = await splitPdf(src, { outDir: d, mode: 'every', every: 2 });
  assert.equal(every.files.length, 2);
  assert.deepEqual(await readPdfOutline(every.files[0].output), [
    { title: '第一章', page: 1, level: 1 },
    { title: '第一节', page: 2, level: 2 },
  ]);

  // 无书签源：输出无书签、行为与旧版一致（不报错）
  const plain = await makePdf(path.join(TMP, 'split-plain.pdf'), ['P1', 'P2']);
  const plainSplit = await splitPdf(plain, { outDir: d, mode: 'each' });
  assert.equal(plainSplit.files.length, 2);
  assert.deepEqual(await readPdfOutline(plainSplit.files[0].output), []);
  assert.deepEqual(await readPdfOutline(plainSplit.files[1].output), []);
});

test('splitPdf mode=bookmarks：按书签模式命名不变，分片内保留各自的书签（含子书签）', async () => {
  const src = await makePdf(
    path.join(TMP, 'split-bm-src.pdf'),
    ['S1', 'S2', 'S3', 'S4'],
    [
      { title: '第一章', page: 1, level: 1 },
      { title: '第一节', page: 2, level: 2 },
      { title: '第二章', page: 3, level: 1 },
      { title: '附录', page: 4, level: 1 },
    ],
  );
  const d = await outDir('split-bm');
  const r = await splitPdf(src, { outDir: d, mode: 'bookmarks' });
  assert.equal(r.files.length, 3);
  assert.deepEqual(r.files.map((f) => f.title), ['第一章', '第二章', '附录']);
  assert.deepEqual(r.files.map((f) => [f.from, f.to]), [[1, 2], [3, 3], [4, 4]]);
  assert.ok(path.basename(r.files[0].output).includes('第一章'));
  assert.ok(path.basename(r.files[1].output).includes('第二章'));
  assert.ok(path.basename(r.files[2].output).includes('附录'));
  // 分片 1 的两页：第一章(l1,p1) + 第一节(l2,p2)
  assert.deepEqual(await readPdfOutline(r.files[0].output), [
    { title: '第一章', page: 1, level: 1 },
    { title: '第一节', page: 2, level: 2 },
  ]);
  assert.deepEqual(await readPdfOutline(r.files[1].output), [{ title: '第二章', page: 1, level: 1 }]);
  assert.deepEqual(await readPdfOutline(r.files[2].output), [{ title: '附录', page: 1, level: 1 }]);
});

/* ================================================================== */
/* 3. applyPdfPlan 保留源书签                                           */
/* ================================================================== */

test('applyPdfPlan：多源顶层=源文件名（去后缀）、子书签=源书签；源页→输出页用首次出现，删页丢弃', async () => {
  const a = await makePdf(
    path.join(TMP, 'plan-a-searchable.pdf'),
    ['A1', 'A2', 'A3'],
    [
      { title: 'A1', page: 1, level: 1 },
      { title: 'A1.1', page: 2, level: 2 },
      { title: 'A2', page: 3, level: 1 },
    ],
  );
  const b = await makePdf(
    path.join(TMP, 'plan-b-ocr.pdf'),
    ['B1', 'B2'],
    [
      { title: 'B1', page: 1, level: 1 },
      { title: 'B2', page: 2, level: 1 },
    ],
  );
  const d = await outDir('plan-multi');
  const plan = {
    pages: [
      { source: 0, page: 2, rotate: 0 }, // 输出第 1 页：A 的第 2 页（首次出现）
      { source: 0, page: 2, rotate: 0 }, // 输出第 2 页：同页重复 → 书签仍映射到第 1 页
      { source: 1, page: 1, rotate: 0 }, // 输出第 3 页
      { source: 0, page: 1, rotate: 0 }, // 输出第 4 页
    ],
  };
  const r = await applyPdfPlan([a, b], { outDir: d, plan });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 4);
  assert.deepEqual((await pdfTexts(r.output)).map((t) => t.trim()), ['A2', 'A2', 'B1', 'A1']);
  assert.equal(r.files[0].bookmarks, 5, '多源顶层 2 条 + 保留子书签 3 条（A2 删除页丢弃、B2 未保留丢弃）');
  const outline = await readPdfOutline(r.output);
  assert.deepEqual(outline, [
    { title: 'plan-a', page: 1, level: 1 }, // 源文件名去 -searchable；指向该源在输出中首次出现页
    { title: 'A1', page: 4, level: 2 }, // A 源页 1 → 输出第 4 页
    { title: 'A1.1', page: 1, level: 3 }, // A 源页 2 → 输出第 1 页（首次出现）
    { title: 'plan-b', page: 3, level: 1 }, // 源文件名去 -ocr
    { title: 'B1', page: 3, level: 2 }, // B 源页 1 → 输出第 3 页
  ]);
});

test('applyPdfPlan：单源不额外加文件名顶层（保持原层级）；无书签源不影响；splits 每份各自映射', async () => {
  const a = await makePdf(
    path.join(TMP, 'plan-single.pdf'),
    ['A1', 'A2', 'A3'],
    [
      { title: 'A1', page: 1, level: 1 },
      { title: 'A1.1', page: 2, level: 2 },
      { title: 'A2', page: 3, level: 1 },
    ],
  );
  const plain = await makePdf(path.join(TMP, 'plan-plain.pdf'), ['P1', 'P2']);
  const b = await makePdf(
    path.join(TMP, 'plan-split-b.pdf'),
    ['B1'],
    [{ title: 'B1', page: 1, level: 1 }],
  );
  const d = await outDir('plan-single');

  // 单源：删除 A 第 2 页 → 其书签 A1.1 丢弃；A1/A2 保留，直接为顶层（不加文件名书签）
  const r1 = await applyPdfPlan([a], {
    outDir: d,
    plan: { pages: [{ source: 0, page: 1 }, { source: 0, page: 3 }] },
  });
  assert.deepEqual(await readPdfOutline(r1.output), [
    { title: 'A1', page: 1, level: 1 },
    { title: 'A2', page: 2, level: 1 },
  ]);

  // 无书签源：输出无书签（不报错、不新增）
  const r2 = await applyPdfPlan([plain], {
    outDir: d,
    plan: { pages: [{ source: 0, page: 2 }, { source: 0, page: 1 }] },
  });
  assert.deepEqual(await readPdfOutline(r2.output), []);

  // splits：输出 1 = A1；输出 2 = A2（源0 p2）+ B1（源1 p1），两份各自映射自己的书签
  const r3 = await applyPdfPlan([a, b], {
    outDir: d,
    plan: {
      pages: [
        { source: 0, page: 1, rotate: 0 },
        { source: 0, page: 2, rotate: 0 },
        { source: 1, page: 1, rotate: 0 },
      ],
      splits: [1],
    },
  });
  assert.equal(r3.outputs.length, 2);
  assert.deepEqual(await readPdfOutline(r3.files[0].output), [
    { title: 'A1', page: 1, level: 1 },
  ]);
  assert.deepEqual(await readPdfOutline(r3.files[1].output), [
    { title: 'plan-single', page: 1, level: 1 }, // 多源 → 顶层源文件名
    { title: 'A1.1', page: 1, level: 2 }, // A 源页 2 → 输出第 1 页
    { title: 'plan-split-b', page: 2, level: 1 },
    { title: 'B1', page: 2, level: 2 },
  ]);
});

/* ================================================================== */
/* 4. compressPdf Flate 图像重编码                                      */
/* ================================================================== */

test('compressPdf：keepTextLayer=true 时把 FlateDecode 8-bit DeviceRGB 图重编码为 JPEG，文字可提取、体积下降', async () => {
  const canvas = noisyCanvas(1000, 800);
  const rgbPng = await sharp(canvas.toBuffer('image/png')).removeAlpha().png().toBuffer();
  const src = await makeImagePdf(
    path.join(TMP, 'flate-src.pdf'),
    [rgbPng],
    'Keep this flate text layer',
  );
  const before = await fsp.stat(src);
  // 确认源：FlateDecode、DeviceRGB、8-bit、无 SMask
  const srcDoc = await PDFDocument.load(await fsp.readFile(src));
  const srcImgs = imageObjects(srcDoc);
  assert.equal(srcImgs.length, 1);
  assert.match(srcImgs[0].filter, /FlateDecode/);
  assert.equal(srcImgs[0].cs, '/DeviceRGB');
  assert.equal(srcImgs[0].bpc, 8);
  assert.equal(srcImgs[0].smaskRef, null);
  assert.equal(srcImgs[0].maskRef, null);

  const d = await outDir('flate-compress');
  const r = await compressPdf(src, {
    outDir: d,
    keepTextLayer: true,
    targetSize: Math.max(1, Math.ceil(before.size / 1024 * 0.7)),
  });
  assert.equal(r.ok, true);
  assert.equal(r.keepTextLayer, true);
  assert.equal(r.searchable, true);
  assert.equal(r.methodDetail, 'image-recompress');
  assert.ok(r.output, '应写出压缩结果');
  assert.ok(r.newBytes < before.size, `压缩后应更小：${r.newBytes} < ${before.size}`);
  assert.ok((await pdfText(r.output, 1)).includes('Keep this flate text layer'), '文字层必须仍可提取');
  // 输出图像已变 DCTDecode，宽高为有效数字
  const outDoc = await PDFDocument.load(await fsp.readFile(r.output));
  const outImgs = imageObjects(outDoc);
  assert.ok(outImgs.length >= 1);
  const converted = outImgs.filter((x) => /DCTDecode/.test(x.filter));
  assert.ok(converted.length >= 1, `Flate 图应被重编码成 DCTDecode：${JSON.stringify(outImgs.map((x) => x.filter))}`);
  for (const x of outImgs) {
    assert.ok(x.width > 0 && x.height > 0);
    assert.ok(x.bpc === 8);
  }
});

test('compressPdf：FlateDecode 8-bit DeviceGray 图也重编码为 JPEG，文字层保留', async () => {
  // 先用 embedPng 造图，重载后把 RGB 像素改写成灰度 + DeviceGray 图像流
  const rgbCanvas = noisyCanvas(800, 600, 777);
  const rgbPng = await sharp(rgbCanvas.toBuffer('image/png')).removeAlpha().png().toBuffer();
  const tmp = await makeImagePdf(path.join(TMP, 'flate-gray-seed.pdf'), [rgbPng], 'Gray text layer');
  let doc = await PDFDocument.load(await fsp.readFile(tmp));
  const imgs = imageObjects(doc);
  assert.equal(imgs.length, 1);
  const img = imgs[0];
  const decoded = decodePDFRawStream(doc.context.lookup(img.ref)).getBytes();
  const w = Math.round(img.width);
  const h = Math.round(img.height);
  assert.equal(decoded.length, w * h * 3, '种子图应为 8-bit DeviceRGB');
  const gray = Buffer.alloc(w * h);
  for (let i = 0; i < w * h; i += 1) gray[i] = decoded[i * 3];
  const newDict = img.dict;
  newDict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'));
  newDict.set(PDFName.of('BitsPerComponent'), pdfLib.PDFNumber.of(8));
  newDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
  newDict.set(PDFName.of('Width'), pdfLib.PDFNumber.of(w));
  newDict.set(PDFName.of('Height'), pdfLib.PDFNumber.of(h));
  newDict.delete(PDFName.of('DecodeParms'));
  newDict.delete(PDFName.of('Decode'));
  const flate = zlib.deflateSync(gray);
  newDict.set(PDFName.of('Length'), pdfLib.PDFNumber.of(flate.length));
  doc.context.assign(img.ref, PDFRawStream.of(newDict, new Uint8Array(flate)));
  const src = path.join(TMP, 'flate-gray-src.pdf');
  await fsp.writeFile(src, await doc.save({ useObjectStreams: false }));

  const srcDoc = await PDFDocument.load(await fsp.readFile(src));
  const srcImgs = imageObjects(srcDoc);
  assert.equal(srcImgs.length, 1);
  assert.match(srcImgs[0].filter, /FlateDecode/);
  assert.equal(srcImgs[0].cs, '/DeviceGray');

  const before = await fsp.stat(src);
  const d = await outDir('flate-gray');
  const r = await compressPdf(src, { outDir: d, keepTextLayer: true, targetSize: Math.max(1, Math.ceil(before.size / 1024 * 0.7)) });
  assert.equal(r.ok, true);
  assert.equal(r.searchable, true);
  assert.ok(r.output);
  assert.ok(r.newBytes < before.size, `压缩后应更小：${r.newBytes} < ${before.size}`);
  assert.ok((await pdfText(r.output, 1)).includes('Gray text layer'));
  const outDoc = await PDFDocument.load(await fsp.readFile(r.output));
  const outImgs = imageObjects(outDoc);
  assert.ok(outImgs.some((x) => /DCTDecode/.test(x.filter)), `灰度 Flate 也应重编码为 JPEG：${JSON.stringify(outImgs.map((x) => x.filter))}`);
});

test('compressPdf：不支持的 Flate（带 SMask 的图）保持原样；DCT/无收益/栅格化旧路径不回归', async () => {
  // 构造：大噪声 RGB Flate 图（可压）+ 一张带 SMask 的 Flate 图（不可压，应保持原样）
  const bigPng = await sharp(noisyCanvas(1000, 800).toBuffer('image/png')).removeAlpha().png().toBuffer();
  const smallPng = await sharp(noisyCanvas(200, 150, 99).toBuffer('image/png')).removeAlpha().png().toBuffer();
  const source = await makeImagePdf(path.join(TMP, 'flate-mixed.pdf'), [bigPng, smallPng], 'Mixed flate text');
  let doc = await PDFDocument.load(await fsp.readFile(source));
  const imgs = imageObjects(doc);
  assert.equal(imgs.length, 2);
  // 给第二张图挂一个 1x1 灰度 Flate SMask 流
  const smaskDict = doc.context.obj({
    Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1,
    ColorSpace: 'DeviceGray', BitsPerComponent: 8, Filter: 'FlateDecode',
  });
  const smaskBytes = zlib.deflateSync(Buffer.from([255]));
  smaskDict.set(PDFName.of('Length'), pdfLib.PDFNumber.of(smaskBytes.length));
  const smaskRef = doc.context.nextRef();
  doc.context.assign(smaskRef, PDFRawStream.of(smaskDict, new Uint8Array(smaskBytes)));
  imgs[1].dict.set(PDFName.of('SMask'), smaskRef);
  const src = path.join(TMP, 'flate-mixed-src.pdf');
  await fsp.writeFile(src, await doc.save({ useObjectStreams: false }));
  const before = await fsp.stat(src);

  const d = await outDir('flate-mixed');
  const r = await compressPdf(src, { outDir: d, keepTextLayer: true, targetSize: Math.max(1, Math.ceil(before.size / 1024 * 0.7)) });
  assert.equal(r.ok, true);
  assert.equal(r.searchable, true);
  assert.ok(r.output && r.newBytes < before.size);
  assert.ok((await pdfText(r.output, 1)).includes('Mixed flate text'));
  const outDoc = await PDFDocument.load(await fsp.readFile(r.output));
  const outImgs = imageObjects(outDoc);
  const hasMask = outImgs.filter((x) => x.smaskRef);
  assert.equal(hasMask.length, 1, '带 SMask 的图应保持原样（仍有 SMask）');
  assert.match(hasMask[0].filter, /FlateDecode/, '带 SMask 的 Flate 图不应被重编码');
  assert.ok(outImgs.some((x) => /DCTDecode/.test(x.filter)), '另一张大图应被重编码为 JPEG');
  // SMask 子流本身也不应被重编码（被其它图引用）
  const smaskObj = outDoc.context.lookup(hasMask[0].smaskRef);
  assert.ok(smaskObj && smaskObj.dict);
  assert.match(String(smaskObj.dict.get(PDFName.of('Filter')) ?? ''), /FlateDecode/);

  // 旧路径 1：JPEG 图仍走 image-recompress，文字可提取
  const jpegBuf = noisyCanvas(900, 700, 4242).toBuffer('image/jpeg', 100);
  // 用 embedJpg 才能得到 DCTDecode 源
  const jpgDoc = await PDFDocument.create();
  const jFont = await jpgDoc.embedFont(StandardFonts.Helvetica);
  const jp = jpgDoc.addPage([500, 400]);
  const embJ = await jpgDoc.embedJpg(jpegBuf);
  jp.drawImage(embJ, { x: 10, y: 100, width: 300, height: 250 });
  jp.drawText('DCT text layer', { x: 10, y: 10, size: 16, font: jFont });
  const jpgSrc = path.join(TMP, 'dct-src.pdf');
  await fsp.writeFile(jpgSrc, await jpgDoc.save({ useObjectStreams: false }));
  const jpgBefore = await fsp.stat(jpgSrc);
  const rDct = await compressPdf(jpgSrc, { outDir: d, keepTextLayer: true, targetSize: Math.max(1, Math.ceil(jpgBefore.size / 1024 * 0.7)) });
  assert.equal(rDct.methodDetail, 'image-recompress');
  assert.equal(rDct.searchable, true);
  assert.ok(rDct.newBytes < jpgBefore.size);
  assert.ok((await pdfText(rDct.output, 1)).includes('DCT text layer'));
  const dctOut = await PDFDocument.load(await fsp.readFile(rDct.output));
  assert.ok(imageObjects(dctOut).some((x) => /DCTDecode/.test(x.filter)));

  // 旧路径 2：keepTextLayer=false → 整页栅格化、searchable:false
  const rRaster = await compressPdf(jpgSrc, { outDir: d, keepTextLayer: false, targetSize: 1 });
  assert.equal(rRaster.searchable, false);
  assert.equal(rRaster.method, 'raster');
  assert.match(rRaster.note, /不可搜索/);
  assert.equal((await pdfText(rRaster.output, 1)).trim(), '');

  // 旧路径 3：无收益（已足够小的对象流 PDF）→ skipped、不写副本
  const tinyDoc = await PDFDocument.create();
  const tFont = await tinyDoc.embedFont(StandardFonts.Helvetica);
  const tp = tinyDoc.addPage([300, 200]);
  tp.drawText('tiny', { x: 20, y: 150, size: 12, font: tFont });
  const tiny = path.join(TMP, 'tiny-nogain.pdf');
  await fsp.writeFile(tiny, await tinyDoc.save({ useObjectStreams: true }));
  const rSkip = await compressPdf(tiny, { outDir: await outDir('skip') });
  assert.equal(rSkip.skipped, true);
  assert.equal(rSkip.output, null);
  assert.match(rSkip.note, /无需压缩/);
});

/* ================================================================== */
/* 5. pdf-inspect 图像型空白页                                          */
/* ================================================================== */

test('pdf-inspect：只有图片且渲染近白的页计入 blankPages；有色图片页/文字页/矢量页不误判', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  // 第 1 页：全白大图（图像型空白页）
  {
    const white = createCanvas(1200, 1600);
    const ctx = white.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1200, 1600);
    const img = await doc.embedPng(white.toBuffer('image/png'));
    const p = doc.addPage([300, 400]);
    p.drawImage(img, { x: 0, y: 0, width: 300, height: 400 });
  }
  // 第 2 页：有色图片（有内容，不能误判）
  {
    const colored = createCanvas(900, 1200);
    const ctx = colored.getContext('2d');
    ctx.fillStyle = '#1e88e5';
    ctx.fillRect(0, 0, 900, 1200);
    const img = await doc.embedPng(colored.toBuffer('image/png'));
    const p = doc.addPage([300, 400]);
    p.drawImage(img, { x: 0, y: 0, width: 300, height: 400 });
  }
  // 第 3 页：白色图片 + 文字（有文字，不算空白）
  {
    const white2 = createCanvas(900, 1200);
    const ctx = white2.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 900, 1200);
    const img = await doc.embedPng(white2.toBuffer('image/png'));
    const p = doc.addPage([300, 400]);
    p.drawImage(img, { x: 0, y: 0, width: 300, height: 400 });
    p.drawText('Not blank page', { x: 20, y: 30, size: 14, font });
  }
  // 第 4 页：普通空白页（旧判定仍然生效）
  doc.addPage([300, 400]);
  // 第 5 页：矢量矩形页（有内容，不算空白）
  {
    const p = doc.addPage([300, 400]);
    p.drawRectangle({ x: 20, y: 20, width: 80, height: 60, color: pdfLib.rgb(0.2, 0.3, 0.4) });
  }
  const file = path.join(TMP, 'inspect-image-blank.pdf');
  await fsp.writeFile(file, await doc.save());

  const d = await outDir('inspect');
  const r = await inspectPdf(file, { outDir: d, report: 'json' });
  assert.equal(r.ok, true);
  const s = r.summary;
  assert.equal(s.pages, 5);
  assert.deepEqual(s.blankPages, [1, 4], '第 1 页（全白图片）与第 4 页（普通空白）是空白页；有色图/文字图/矢量页不是');
  assert.equal(s.images >= 3, true, '图片计数不应被改动');
  assert.equal(r.report.pageDetails[0].blank, true, '第 1 页明细 blank=true');
  assert.equal(r.report.pageDetails[1].blank, false, '第 2 页有色图片 blank=false');
  assert.equal(r.report.pageDetails[2].blank, false, '第 3 页图片+文字 blank=false');
  assert.equal(r.report.pageDetails[3].blank, true);
  assert.equal(r.report.pageDetails[4].blank, false);
  // 保留原文件只读：大小一致、报告能写出
  assert.ok((await fsp.stat(file)).size > 0);
  const json = JSON.parse(await fsp.readFile(r.output, 'utf8'));
  assert.deepEqual(json.summary.blankPages, [1, 4]);
});

test('pdf-inspect：无图无字的普通空白页与有绘制页的旧判定不回归', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([300, 200]);
  p1.drawText('Hello', { x: 20, y: 150, size: 14, font });
  doc.addPage([300, 200]);
  const p3 = doc.addPage([300, 200]);
  p3.drawRectangle({ x: 10, y: 10, width: 40, height: 40 });
  const file = path.join(TMP, 'inspect-plain.pdf');
  await fsp.writeFile(file, await doc.save());
  const r = await inspectPdf(file, { outDir: await outDir('inspect-plain'), report: 'json' });
  assert.deepEqual(r.summary.blankPages, [2]);
  assert.equal(r.report.pageDetails[0].blank, false);
  assert.equal(r.report.pageDetails[1].blank, true);
  assert.equal(r.report.pageDetails[2].blank, false);
});
