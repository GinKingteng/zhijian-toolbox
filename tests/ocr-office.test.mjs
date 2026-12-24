// 指间轻转 · OCR（R01–R03）与 Office 扩展（O04–O06 / 媒体压缩）测试
//
// 说明：
// - OCR 真实识别用系统自带的 "HELLO 123" PNG 走本机 Vision（macOS）；若本机没有可用组件则 t.skip。
// - txt / docx / 可搜索 PDF（含中文文字层）/ 扫描件工作流 / 表格识别用可执行的 mock OCR 助手
//   （通过 ZHIJIAN_OCR_BIN 注入）验证输出结构与文本层可提取性，不依赖 Vision 识别准确率。
// - 演示文稿测试用 JSZip 构造的最小 3 页 PPTX 验证幻灯片列表与整包保留（非 PowerPoint 实机打开验证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { Document, Packer, Paragraph } from 'docx';
import { PDFDocument } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { UserError } from '../src/core/errors.mjs';
import {
  ocrImageToResult, recognizeFiles, scanWorkflow, recognizeTable,
  listOcrLanguages, linesToTableRows,
} from '../src/core/ocr-tools.mjs';
import {
  detectLibreOffice, officeToPdf, legacyOfficeConvert, organizePresentation, compressOfficeMedia,
} from '../src/core/office-extra.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

async function makeTmpDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
  return dir;
}

function registerTestFont() {
  const candidates = [
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/System/Library/Fonts/Helvetica.ttc',
    'C:\\Windows\\Fonts\\arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      if (GlobalFonts.registerFromPath(p, 'ZJTestSans')) return;
    } catch { /* 尝试下一个字体 */ }
  }
}

function drawPngBuffer({ width = 1000, height = 320, lines = [] } = {}) {
  registerTestFont();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000000';
  for (const line of lines) {
    ctx.font = line.font || 'bold 96px ZJTestSans';
    ctx.fillText(line.text, line.x ?? 60, line.y ?? 150);
  }
  return canvas.toBuffer('image/png');
}

async function makeHelloPng(file) {
  await fsp.writeFile(file, drawPngBuffer({
    width: 1000, height: 320,
    lines: [{ text: 'HELLO 123', font: 'bold 96px ZJTestSans', x: 60, y: 170 }],
  }));
  return file;
}

/** 写一个忽略参数、固定输出 payload JSON 的 mock OCR 助手（POSIX shell）。 */
async function makeMockOcrBin(dir, payload) {
  const bin = path.join(dir, 'mock-ocr.sh');
  const script = ['#!/bin/sh', 'cat <<\'ZJ_MOCK_EOF\'', JSON.stringify(payload), 'ZJ_MOCK_EOF', ''].join('\n');
  await fsp.writeFile(bin, script, { mode: 0o755 });
  await fsp.chmod(bin, 0o755);
  return bin;
}

async function withOcrBin(bin, fn) {
  const prev = process.env.ZHIJIAN_OCR_BIN;
  process.env.ZHIJIAN_OCR_BIN = bin;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ZHIJIAN_OCR_BIN;
    else process.env.ZHIJIAN_OCR_BIN = prev;
  }
}

async function extractPdfText(pdfPath) {
  const bytes = await fsp.readFile(pdfPath);
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(bytes), useWorkerFetch: false, isEvalSupported: false, verbosity: 0,
  });
  const pdf = await task.promise;
  try {
    let out = '';
    for (let i = 1; i <= pdf.numPages; i += 1) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      out += (tc.items || []).map((it) => (typeof it.str === 'string' ? it.str : '')).join(' ') + '\n';
    }
    return out;
  } finally {
    try { await pdf.destroy(); } catch { /* ignore */ }
    try { await task.destroy(); } catch { /* ignore */ }
  }
}

/** 用 pdf-lib 造一页“扫描件”：整页是嵌入图片，没有文字层。 */
async function makeImageOnlyPdf(file, pngBuf) {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(pngBuf);
  const page = doc.addPage([400 * 0.75, 320 * 0.75]);
  page.drawImage(img, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  await fsp.writeFile(file, await doc.save());
}

/** 用 JSZip 造一个最小 3 页 PPTX（只含演示文稿整理需要的部件；用于结构测试）。 */
async function makeMinimalPptx(file, slideCount = 3) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Default Extension="png" ContentType="image/png"/>'
    + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>'
    + '</Relationships>');
  const sldIds = [];
  const rels = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'];
  for (let i = 1; i <= slideCount; i += 1) {
    sldIds.push(`<p:sldId id="${255 + i}" r:id="rId${i + 1}"/>`);
    rels.push(`<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i}.xml"/>`);
    zip.file(`ppt/slides/slide${i}.xml`, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
      + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
      + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
      + `<p:cSld name="Slide ${i}"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>`
      + '</p:sld>');
  }
  rels.push('</Relationships>');
  zip.file('ppt/presentation.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">'
    + `<p:sldIdLst>${sldIds.join('')}</p:sldIdLst>`
    + '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>');
  zip.file('ppt/_rels/presentation.xml.rels', rels.join(''));
  // 一个“媒体文件”用于验证整包复制后 ppt/media 仍然存在
  zip.file('ppt/media/image1.png', Buffer.from('ZJ-MEDIA-KEEP', 'utf8'));
  await fsp.writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
}

async function pptxSlideRIds(pptxPath) {
  const zip = await JSZip.loadAsync(await fsp.readFile(pptxPath), { checkCRC32: true });
  const xml = await zip.file('ppt/presentation.xml').async('string');
  const m = /<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst>/.exec(xml);
  assert.ok(m, 'output pptx should contain p:sldIdLst');
  const order = [...m[1].matchAll(/<p:sldId\b[^>]*r:id="([^"]+)"/g)].map((x) => x[1]);
  return { zip, order };
}

// ---------------------------------------------------------------------------
// 基础：语言列表 / LibreOffice 探测 / 缺少组件错误路径
// ---------------------------------------------------------------------------

test('listOcrLanguages 返回包含中英文的语言数组', () => {
  const langs = listOcrLanguages();
  assert.ok(Array.isArray(langs));
  assert.ok(langs.includes('zh-Hans'));
  assert.ok(langs.includes('en-US'));
  assert.ok(langs.length >= 2);
});

test('detectLibreOffice 返回可执行路径字符串或 null', () => {
  const p = detectLibreOffice();
  assert.ok(p === null || typeof p === 'string', `unexpected: ${JSON.stringify(p)}`);
  if (typeof p === 'string') assert.ok(fs.existsSync(p), 'detected LibreOffice path should exist');
});

test('officeToPdf / legacyOfficeConvert：缺少 LibreOffice 报 COMPONENT_MISSING（有则真实转换）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-office-');
  const docx = path.join(dir, 'sample.docx');
  const doc = new Document({ sections: [{ children: [new Paragraph('LibreOffice conversion test')] }] });
  await fsp.writeFile(docx, await Packer.toBuffer(doc));
  const outDir = path.join(dir, 'out');
  const installed = detectLibreOffice();

  if (!installed) {
    await assert.rejects(
      () => officeToPdf([docx], { outDir }),
      (err) => err instanceof UserError && err.code === 'COMPONENT_MISSING' && /Office 转换组件/.test(err.message),
    );
    await assert.rejects(
      () => legacyOfficeConvert([docx], { outDir, target: 'pdf' }),
      (err) => err instanceof UserError && err.code === 'COMPONENT_MISSING' && /Office 转换组件/.test(err.message),
    );
    return;
  }

  const res = await officeToPdf([docx], { outDir });
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].ok, true, JSON.stringify(res.items[0]));
  const head = await fsp.readFile(res.items[0].output);
  assert.equal(head.subarray(0, 5).toString('latin1'), '%PDF-');

  const legacy = await legacyOfficeConvert([docx], { outDir, target: 'docx' });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.items[0].ok, true, JSON.stringify(legacy.items[0]));
  assert.ok(fs.existsSync(legacy.items[0].output));
  // 不覆盖原文件
  assert.notEqual(res.items[0].output, docx);
});

// ---------------------------------------------------------------------------
// O06 演示文稿整理（JSZip 合成 PPTX）
// ---------------------------------------------------------------------------

test('organizePresentation：split / extract / reorder 只改幻灯片列表并保留整包', async (t) => {
  const dir = await makeTmpDir(t, 'zj-pptx-');
  const src = path.join(dir, 'deck.pptx');
  await makeMinimalPptx(src, 3);
  const original = await fsp.readFile(src);
  const outDir = path.join(dir, 'out');

  // split：1-2 | 3
  const split = await organizePresentation(src, { outDir, mode: 'split', ranges: '1-2,3' });
  assert.equal(split.ok, true);
  assert.equal(split.mode, 'split');
  assert.equal(split.slideCount, 3);
  assert.equal(split.items.length, 2);
  assert.ok(split.items.every((it) => it.ok), JSON.stringify(split.items));
  assert.equal(split.outputs.length, 2);
  const a = await pptxSlideRIds(split.items[0].output);
  assert.deepEqual(a.order, ['rId2', 'rId3']);
  assert.deepEqual(split.items[0].slides, [1, 2]);
  const b = await pptxSlideRIds(split.items[1].output);
  assert.deepEqual(b.order, ['rId4']);
  assert.deepEqual(split.items[1].slides, [3]);
  // 媒体文件与其他部件保留
  for (const z of [a.zip, b.zip]) {
    assert.ok(z.file('ppt/media/image1.png'), 'ppt/media should be preserved');
    assert.ok(z.file('ppt/slides/slide1.xml'));
    assert.ok(z.file('ppt/slides/slide3.xml'));
  }
  // 原文件不被修改
  assert.ok(original.equals(await fsp.readFile(src)), 'input pptx must not change');

  // extract：按 [3,1] 顺序提取
  const extract = await organizePresentation(src, { outDir, mode: 'extract', pages: [3, 1] });
  assert.equal(extract.items.length, 1);
  assert.equal(extract.items[0].ok, true, JSON.stringify(extract.items[0]));
  const c = await pptxSlideRIds(extract.items[0].output);
  assert.deepEqual(c.order, ['rId4', 'rId2']);
  assert.deepEqual(extract.items[0].slides, [3, 1]);
  assert.ok(c.zip.file('ppt/media/image1.png'));
  // 原 presentation.xml 关系仍在
  const rels = await c.zip.file('ppt/_rels/presentation.xml.rels').async('string');
  assert.match(rels, /slides\/slide2\.xml/);

  // reorder：[3,1,2]
  const reorder = await organizePresentation(src, { outDir, mode: 'reorder', order: [3, 1, 2] });
  assert.equal(reorder.items[0].ok, true, JSON.stringify(reorder.items[0]));
  const d = await pptxSlideRIds(reorder.items[0].output);
  assert.deepEqual(d.order, ['rId4', 'rId2', 'rId3']);
  assert.deepEqual(reorder.items[0].slides, [3, 1, 2]);
  assert.ok(d.zip.file('ppt/media/image1.png'));
});

test('organizePresentation：merge 明确 NOT_SUPPORTED，非法参数与不存在文件报错', async (t) => {
  const dir = await makeTmpDir(t, 'zj-pptx-err-');
  const src = path.join(dir, 'deck.pptx');
  await makeMinimalPptx(src, 3);

  await assert.rejects(
    () => organizePresentation(src, { outDir: path.join(dir, 'out'), mode: 'merge' }),
    (err) => err instanceof UserError && err.code === 'NOT_SUPPORTED',
  );
  await assert.rejects(
    () => organizePresentation(path.join(dir, 'missing.pptx'), { outDir: path.join(dir, 'out'), mode: 'split' }),
    (err) => err instanceof UserError && err.code === 'FILE_NOT_FOUND',
  );
  await assert.rejects(
    () => organizePresentation(src, { outDir: path.join(dir, 'out'), mode: 'reorder', order: [1, 1, 2] }),
    (err) => err instanceof UserError && err.code === 'INVALID_ORDER',
  );
  await assert.rejects(
    () => organizePresentation(src, { outDir: path.join(dir, 'out'), mode: 'split', ranges: '1-9' }),
    (err) => err instanceof UserError && err.code === 'INVALID_RANGE',
  );
});

// ---------------------------------------------------------------------------
// Office 内嵌媒体重压缩
// ---------------------------------------------------------------------------

test('compressOfficeMedia：重编码 docx 内嵌 JPEG，保留其余条目且 ZIP 可复验', async (t) => {
  const dir = await makeTmpDir(t, 'zj-media-');
  const src = path.join(dir, 'with-media.docx');
  const doc = new Document({ sections: [{ children: [new Paragraph('media compress test 123')] }] });
  const baseZip = await JSZip.loadAsync(await Packer.toBuffer(doc));
  const bigJpeg = await sharp({
    create: { width: 1200, height: 1200, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } },
  }).jpeg({ quality: 96 }).toBuffer();
  baseZip.file('word/media/image1.jpg', bigJpeg);
  const original = await baseZip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  await fsp.writeFile(src, original);
  const originalXml = await baseZip.file('word/document.xml').async('string');

  const res = await compressOfficeMedia([src], { outDir: path.join(dir, 'out'), kind: 'docx', preset: 'strong', quality: 55 });
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 1);
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.imagesTotal, 1);
  assert.equal(item.imagesReplaced, 1);
  assert.ok(item.savedBytes > 0, `expected savedBytes > 0, got ${JSON.stringify(item)}`);
  assert.ok(item.newBytes <= item.originalBytes);
  // 原文件未被覆盖
  assert.ok(original.equals(await fsp.readFile(src)));

  const outZip = await JSZip.loadAsync(await fsp.readFile(item.output), { checkCRC32: true });
  assert.equal(await outZip.file('word/document.xml').async('string'), originalXml);
  const newImg = await outZip.file('word/media/image1.jpg').async('nodebuffer');
  assert.ok(newImg.length < bigJpeg.length, 'media image should shrink');
  const meta = await sharp(newImg).metadata();
  assert.ok(Math.max(meta.width, meta.height) <= 1280, `max dim should shrink to <=1280, got ${meta.width}x${meta.height}`);
});

// ---------------------------------------------------------------------------
// OCR：真实 Vision 识别（本机 mac）与不存在文件错误路径
// ---------------------------------------------------------------------------

test('ocrImageToResult：真实识别 "HELLO 123" PNG（本机 Vision 不可用时跳过）', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    t.skip('当前系统没有本机 OCR 组件');
    return;
  }
  const dir = await makeTmpDir(t, 'zj-ocr-real-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const prev = process.env.ZHIJIAN_OCR_BIN;
  delete process.env.ZHIJIAN_OCR_BIN;
  let res;
  try {
    res = await ocrImageToResult(png, { languages: 'zh-Hans,en-US' });
  } catch (err) {
    if (err instanceof UserError && err.code === 'COMPONENT_MISSING') {
      t.skip(`本机 OCR 组件不可用：${err.message}`);
      return;
    }
    throw err;
  } finally {
    if (prev !== undefined) process.env.ZHIJIAN_OCR_BIN = prev;
  }
  assert.equal(res.ok, true);
  assert.equal(res.pages.length, 1);
  assert.equal(res.pages[0].page, 1);
  const text = String(res.text).replace(/\s+/g, ' ');
  assert.ok(/HELLO/i.test(text) || /123/.test(text), `识别结果未包含 HELLO 或 123：${JSON.stringify(res.text)}`);
  assert.ok(Array.isArray(res.pages[0].lines) && res.pages[0].lines.length >= 1);
  for (const line of res.pages[0].lines) {
    assert.ok(typeof line.text === 'string' && line.text.length > 0);
    for (const k of ['x', 'y', 'w', 'h']) assert.ok(line[k] >= 0 && line[k] <= 1, `${k} out of range: ${line[k]}`);
  }
});

test('ocrImageToResult：不存在文件 / 不支持的扩展名报错', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocr-err-');
  await assert.rejects(
    () => ocrImageToResult(path.join(dir, 'no-such.png')),
    (err) => err instanceof UserError && err.code === 'FILE_NOT_FOUND',
  );
  const txt = path.join(dir, 'note.txt');
  await fsp.writeFile(txt, 'hello');
  await assert.rejects(
    () => ocrImageToResult(txt),
    (err) => err instanceof UserError && err.code === 'UNSUPPORTED_FILE',
  );
  await assert.rejects(
    () => recognizeFiles([], { outDir: path.join(dir, 'out') }),
    (err) => err instanceof UserError && err.code === 'NO_FILES',
  );
});

// ---------------------------------------------------------------------------
// OCR：mock 助手 → txt / docx / 可搜索 PDF（PNG 与 PDF 输入，含中文文字层）
// ---------------------------------------------------------------------------

test('recognizeFiles：mock OCR 输出 txt / docx / 可搜索 PDF（中文可提取）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocr-mock-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: 'HELLO 123 中文测试', confidence: 0.95, x: 0.06, y: 0.5, w: 0.6, h: 0.16 },
      { text: 'Second Line', confidence: 0.9, x: 0.06, y: 0.25, w: 0.35, h: 0.12 },
    ],
  });
  const outDir = path.join(dir, 'out');

  await withOcrBin(mockBin, async () => {
    // txt
    const txtRes = await recognizeFiles([png], { outDir, format: 'txt' });
    assert.equal(txtRes.ok, true);
    assert.equal(txtRes.format, 'txt');
    assert.equal(txtRes.items.length, 1);
    const txtItem = txtRes.items[0];
    assert.equal(txtItem.ok, true, JSON.stringify(txtItem));
    assert.equal(txtItem.format, 'txt');
    assert.equal(txtItem.pages, 1);
    assert.ok(Math.abs(txtItem.confidenceAvg - 0.925) < 0.001, `confidenceAvg=${txtItem.confidenceAvg}`);
    assert.ok(txtItem.textPreview.includes('HELLO 123'));
    assert.ok(txtItem.output.endsWith('.txt'));
    const txt = await fsp.readFile(txtItem.output, 'utf8');
    assert.match(txt, /HELLO 123 中文测试/);
    assert.match(txt, /Second Line/);

    // docx
    const docxRes = await recognizeFiles([png], { outDir, format: 'docx' });
    const docxItem = docxRes.items[0];
    assert.equal(docxItem.ok, true, JSON.stringify(docxItem));
    assert.ok(docxItem.output.endsWith('.docx'));
    const docxZip = await JSZip.loadAsync(await fsp.readFile(docxItem.output), { checkCRC32: true });
    const xml = await docxZip.file('word/document.xml').async('string');
    assert.match(xml, /HELLO 123 中文测试/);
    assert.match(xml, /Second Line/);

    // 可搜索 PDF（PNG 输入）：图片 + 透明文字层
    const pdfRes = await recognizeFiles([png], { outDir, format: 'pdf' });
    const pdfItem = pdfRes.items[0];
    assert.equal(pdfItem.ok, true, JSON.stringify(pdfItem));
    assert.ok(pdfItem.output.endsWith('.pdf'));
    const extracted = await extractPdfText(pdfItem.output);
    assert.match(extracted, /HELLO 123/);
    assert.match(extracted, /中文测试/);
    assert.match(extracted, /Second Line/);
    const check = await pdfjsLib.getDocument({ data: new Uint8Array(await fsp.readFile(pdfItem.output)) }).promise;
    assert.equal(check.numPages, 1);
    await check.destroy();
  });
});

test('recognizeFiles：PDF 扫描件 → 可搜索 PDF，保留原页并叠加中文文字层', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocr-pdf-');
  const pdf = path.join(dir, 'scan.pdf');
  const srcPng = await makeHelloPng(path.join(dir, 'src.png'));
  const pngBuf = await fsp.readFile(srcPng);
  await makeImageOnlyPdf(pdf, pngBuf);
  const mockBin = await makeMockOcrBin(dir, {
    lines: [{ text: 'HELLO 123 中文测试', confidence: 0.9, x: 0.08, y: 0.45, w: 0.7, h: 0.18 }],
  });
  const outDir = path.join(dir, 'out');
  await withOcrBin(mockBin, async () => {
    const res = await recognizeFiles([pdf], { outDir, format: 'pdf' });
    const item = res.items[0];
    assert.equal(item.ok, true, JSON.stringify(item));
    assert.ok(item.output.endsWith('.pdf'));
    assert.notEqual(item.output, pdf);
    assert.equal(item.pages, 1);
    const extracted = await extractPdfText(item.output);
    assert.match(extracted, /HELLO 123/);
    assert.match(extracted, /中文测试/);
    // 原页面尺寸保持（400*0.75 x 320*0.75 = 300 x 240 pt）
    const { PDFDocument } = await import('pdf-lib');
    const outDoc = await PDFDocument.load(await fsp.readFile(item.output));
    assert.equal(outDoc.getPageCount(), 1);
    const size = outDoc.getPage(0).getSize();
    assert.ok(Math.abs(size.width - 300) < 0.5 && Math.abs(size.height - 240) < 0.5, `size=${JSON.stringify(size)}`);

    // ocrImageToResult 也支持 PDF 输入
    const one = await ocrImageToResult(pdf);
    assert.equal(one.ok, true);
    assert.equal(one.pages.length, 1);
    assert.equal(one.pages[0].page, 1);
    assert.match(one.text, /HELLO 123/);
  });
});

test('scanWorkflow：默认增强 + 可搜索 PDF / txt / docx 输出', async (t) => {
  const dir = await makeTmpDir(t, 'zj-scan-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const mockBin = await makeMockOcrBin(dir, {
    lines: [{ text: 'SCANNED HELLO 123', confidence: 0.88, x: 0.06, y: 0.5, w: 0.6, h: 0.16 }],
  });
  const outDir = path.join(dir, 'out');
  await withOcrBin(mockBin, async () => {
    const res = await scanWorkflow([png], { outDir, output: 'searchable-pdf' });
    assert.equal(res.ok, true);
    assert.equal(res.output, 'searchable-pdf');
    const item = res.items[0];
    assert.equal(item.ok, true, JSON.stringify(item));
    assert.equal(item.enhanced, true);
    assert.ok(item.output.endsWith('-searchable.pdf'));
    assert.ok(item.warnings === undefined || Array.isArray(item.warnings));
    const extracted = await extractPdfText(item.output);
    assert.match(extracted, /SCANNED HELLO 123/);

    const txt = await scanWorkflow([png], { outDir, output: 'txt', enhance: false });
    assert.equal(txt.items[0].ok, true, JSON.stringify(txt.items[0]));
    assert.equal(txt.items[0].enhanced, false);
    assert.match(await fsp.readFile(txt.items[0].output, 'utf8'), /SCANNED HELLO 123/);

    const docx = await scanWorkflow([png], { outDir, output: 'docx', enhance: false });
    assert.equal(docx.items[0].ok, true, JSON.stringify(docx.items[0]));
    const zip = await JSZip.loadAsync(await fsp.readFile(docx.items[0].output), { checkCRC32: true });
    assert.match(await zip.file('word/document.xml').async('string'), /SCANNED HELLO 123/);
  });

  await assert.rejects(
    () => scanWorkflow(['/tmp/definitely-missing-zj-scan.png'], { outDir }),
    (err) => err instanceof UserError && err.code === 'FILE_NOT_FOUND',
  );
});

// ---------------------------------------------------------------------------
// OCR：表格识别 → Excel
// ---------------------------------------------------------------------------

test('linesToTableRows：按行分组、按多空格与左边界间隙分列', () => {
  const rows = linesToTableRows([
    { text: 'Name', x: 0.05, y: 0.75, w: 0.15, h: 0.06 },
    { text: 'Age', x: 0.5, y: 0.75, w: 0.1, h: 0.06 },
    { text: 'Alice', x: 0.05, y: 0.6, w: 0.15, h: 0.06 },
    { text: '30', x: 0.5, y: 0.6, w: 0.06, h: 0.06 },
    { text: 'Bob', x: 0.05, y: 0.45, w: 0.12, h: 0.06 },
    { text: '25', x: 0.5, y: 0.45, w: 0.06, h: 0.06 },
  ]);
  assert.deepEqual(rows, [
    ['Name', 'Age'],
    ['Alice', '30'],
    ['Bob', '25'],
  ]);
  // 单个识别行内用多空格分隔的单元格
  const split = linesToTableRows([
    { text: 'A   B', x: 0.1, y: 0.5, w: 0.5, h: 0.05 },
  ]);
  assert.deepEqual(split, [['A', 'B']]);
  assert.deepEqual(linesToTableRows([]), []);
});

test('recognizeTable：mock OCR 行框 → Excel（数值列写成数字）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-table-');
  const png = await makeHelloPng(path.join(dir, 'table.png'));
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: 'Name', confidence: 0.9, x: 0.05, y: 0.75, w: 0.15, h: 0.06 },
      { text: 'Age', confidence: 0.9, x: 0.5, y: 0.75, w: 0.08, h: 0.06 },
      { text: 'Alice', confidence: 0.9, x: 0.05, y: 0.58, w: 0.15, h: 0.06 },
      { text: '30', confidence: 0.9, x: 0.5, y: 0.58, w: 0.06, h: 0.06 },
      { text: 'Bob', confidence: 0.9, x: 0.05, y: 0.41, w: 0.12, h: 0.06 },
      { text: '25', confidence: 0.9, x: 0.5, y: 0.41, w: 0.06, h: 0.06 },
    ],
  });
  await withOcrBin(mockBin, async () => {
    const res = await recognizeTable(png, { outDir: path.join(dir, 'out') });
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 1);
    const item = res.items[0];
    assert.equal(item.ok, true, JSON.stringify(item));
    assert.equal(item.rows, 3);
    assert.equal(item.columns, 2);
    assert.ok(item.output.endsWith('.xlsx'));
    assert.ok(res.output === item.output);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(item.output);
    const ws = wb.worksheets[0];
    assert.equal(ws.rowCount, 3);
    assert.equal(ws.getCell(1, 1).value, 'Name');
    assert.equal(ws.getCell(1, 2).value, 'Age');
    assert.equal(ws.getCell(2, 1).value, 'Alice');
    assert.equal(ws.getCell(2, 2).value, 30);
    assert.equal(ws.getCell(3, 1).value, 'Bob');
    assert.equal(ws.getCell(3, 2).value, 25);
  });
  await assert.rejects(
    () => recognizeTable(path.join(dir, 'missing.png'), { outDir: path.join(dir, 'out') }),
    (err) => err instanceof UserError && err.code === 'FILE_NOT_FOUND',
  );
});
