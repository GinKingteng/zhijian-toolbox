// 指间轻转 · Office 压缩（D9/P0-7）与 OCR 增强（P0-10：pages / skipTextPages / languages）测试
// 运行：node --test tests/office-ocr.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import sharp from 'sharp';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { Document, Packer, Paragraph } from 'docx';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { TOOL_MAP } from '../src/core/tool-catalog.mjs';
import { compressOfficeMedia, compressOfficeWithMode } from '../src/core/office-extra.mjs';
import { recognizeFiles, scanWorkflow } from '../src/core/ocr-tools.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

async function makeTmpDir(t, prefix = 'zj-office-ocr-') {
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

function drawPngBuffer({ width = 800, height = 300, lines = [] } = {}) {
  registerTestFont();
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#000000';
  for (const line of lines) {
    ctx.font = line.font || 'bold 96px ZJTestSans';
    ctx.fillText(line.text, line.x ?? 60, line.y ?? 170);
  }
  return canvas.toBuffer('image/png');
}

/** mock OCR 助手：把图片临时文件名里的页码和收到的 languages 回显到文本，便于断言 pages/skipTextPages/多语言。 */
async function makePageAwareMockOcr(dir) {
  const bin = path.join(dir, 'mock-ocr-pages.mjs');
  const script = [
    "const img = process.argv[2] || '';",
    "const opts = JSON.parse(process.argv[3] || '{}');",
    "const m = /page-(\\d+)/.exec(img) || [];",
    "const page = m[1] ? String(Number(m[1])) : '1';",
    "const text = 'OCR PAGE ' + page + ' LANG ' + String(opts.languages || '');",
    "process.stdout.write(JSON.stringify({ lines: [{ text, confidence: 0.9, x: 0.06, y: 0.5, w: 0.7, h: 0.16 }] }));",
  ].join('\n');
  await fsp.writeFile(bin, script, 'utf8');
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

async function makeDocxWithImage(dir, name, imageBuf, mediaName) {
  const src = path.join(dir, name);
  const doc = new Document({ sections: [{ children: [new Paragraph('D9 media test 123')] }] });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(doc));
  zip.file(mediaName, imageBuf);
  const bytes = await zip.generateAsync({
    type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 },
    platform: 'DOS', streamFiles: false,
  });
  await fsp.writeFile(src, bytes);
  const originalXml = await zip.file('word/document.xml').async('string');
  return { src, bytes, originalXml };
}

/* ------------------------------ D9 Office 压缩 ------------------------------ */

test('D9 目录契约：docx/pptx/xlsx-compress 都是 mode=repack|images（默认 repack），不再有死开关 repack', () => {
  for (const id of ['docx-compress', 'pptx-compress', 'xlsx-compress']) {
    const tool = TOOL_MAP[id];
    assert.ok(tool, `${id} 应存在`);
    const mode = tool.options.find((o) => o.key === 'mode');
    assert.ok(mode, `${id} 应有 mode 选项`);
    assert.equal(mode.type, 'select');
    assert.deepEqual(mode.choices.map((c) => c.value), ['repack', 'images']);
    assert.equal(mode.default, 'repack');
    assert.ok(mode.choices.every((c) => c.zh && c.en), '每个选项应有中英文案');
    assert.ok(!tool.options.some((o) => o.key === 'repack'), `${id} 不应再保留 repack 死开关`);
  }
});

test('D9 Office 压缩：repack 仅重打包（体积不变），images 档压缩内嵌大图且 ZIP 可打开', async (t) => {
  const dir = await makeTmpDir(t, 'zj-office-d9-');
  const outDir = path.join(dir, 'out');
  const big = await sharp({
    create: { width: 1400, height: 1400, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 45 } },
  }).jpeg({ quality: 96 }).toBuffer();
  const { src, bytes, originalXml } = await makeDocxWithImage(dir, 'big-image.docx', big, 'word/media/image1.jpg');

  // 仅重打包：不触碰内嵌图片，体积不增大；素材已是 level 9，无收益时输出原文件副本（字节数不变）
  const repack = await compressOfficeWithMode([src], { outDir, kind: 'docx', mode: 'repack' });
  assert.equal(repack.ok, true);
  assert.equal(repack.mode, 'repack');
  const ri = repack.items[0];
  assert.equal(ri.ok, true, JSON.stringify(ri));
  assert.equal(ri.newBytes, ri.originalBytes, '仅重打包档体积应保持不变');
  assert.ok(ri.newBytes <= bytes.length);
  const rz = await JSZip.loadAsync(await fsp.readFile(ri.output), { checkCRC32: true });
  assert.equal(await rz.file('word/document.xml').async('string'), originalXml);
  assert.ok((await rz.file('word/media/image1.jpg').async('nodebuffer')).equals(big), '仅重打包档不应改动内嵌图片');
  assert.ok(ri.savedBytes === 0 ? (ri.note === 'officeAlreadyTight' && typeof ri.reason === 'string' && ri.reason.length > 0) : ri.savedBytes > 0);

  // 连内嵌图片一起压缩：体积变小、图片被替换、ZIP 可打开、文档 XML 不变、源文件不被覆盖
  const media = await compressOfficeWithMode([src], { outDir, kind: 'docx', mode: 'images' });
  assert.equal(media.ok, true);
  assert.equal(media.mode, 'images');
  const mi = media.items[0];
  assert.equal(mi.ok, true, JSON.stringify(mi));
  assert.equal(mi.imagesTotal, 1);
  assert.equal(mi.imagesReplaced, 1);
  assert.equal(mi.imagesSkipped, 0);
  assert.ok(mi.newBytes < mi.originalBytes, `图片档应更小：${JSON.stringify(mi)}`);
  assert.ok(mi.savedBytes > 0);
  assert.notEqual(mi.output, src);
  assert.ok(bytes.equals(await fsp.readFile(src)), '源文件不应被修改');
  const mz = await JSZip.loadAsync(await fsp.readFile(mi.output), { checkCRC32: true });
  assert.equal(await mz.file('word/document.xml').async('string'), originalXml);
  const newImg = await mz.file('word/media/image1.jpg').async('nodebuffer');
  assert.ok(newImg.length < big.length, '内嵌图片应被重编码变小');
  const meta = await sharp(newImg).metadata();
  assert.ok(Math.max(meta.width, meta.height) <= 1920, `默认 balanced 档长边应 <=1920，实际 ${meta.width}x${meta.height}`);
});

test('D9 无收益说明：images 档无内嵌图且重打包无增益时给出 note + reason，不增大体积', async (t) => {
  const dir = await makeTmpDir(t, 'zj-office-nogain-');
  const outDir = path.join(dir, 'out');
  const doc = new Document({ sections: [{ children: [new Paragraph('no media doc 123')] }] });
  const zip = await JSZip.loadAsync(await Packer.toBuffer(doc));
  const bytes = await zip.generateAsync({
    type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 },
    platform: 'DOS', streamFiles: false,
  });
  const src = path.join(dir, 'no-media.docx');
  await fsp.writeFile(src, bytes);

  const r = await compressOfficeMedia([src], { outDir, kind: 'docx' });
  const item = r.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.imagesTotal, 0);
  assert.equal(item.imagesReplaced, 0);
  assert.equal(item.imagesSkipped, 0);
  assert.equal(item.newBytes, item.originalBytes);
  assert.equal(item.note, 'mediaNoGainOrAlreadyTight');
  assert.match(item.reason, /没有可压缩的内嵌图片/);
  assert.ok(bytes.equals(await fsp.readFile(src)), '源文件不应被修改');
  const outZip = await JSZip.loadAsync(await fsp.readFile(item.output), { checkCRC32: true });
  assert.ok(outZip.file('word/document.xml'), '输出应为可打开的 docx');
});

test('D9 无收益说明：内嵌小图不可再压时 reason 说明原因', async (t) => {
  const dir = await makeTmpDir(t, 'zj-office-nogain2-');
  const outDir = path.join(dir, 'out');
  const tinyPng = drawPngBuffer({ width: 8, height: 8, lines: [] });
  const { src } = await makeDocxWithImage(dir, 'tiny-image.docx', tinyPng, 'word/media/image1.png');
  const r = await compressOfficeMedia([src], { outDir, kind: 'docx' });
  const item = r.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.imagesTotal, 1);
  assert.ok(item.newBytes <= item.originalBytes, '体积不得增大');
  if (item.newBytes === item.originalBytes) {
    assert.equal(item.note, 'mediaNoGainOrAlreadyTight');
    assert.ok(typeof item.reason === 'string' && item.reason.length > 0, '无收益时应给出原因');
  }
});

/* ------------------------------ P0-10 OCR 增强 ------------------------------ */

async function extractPdfPageText(file, pageNo) {
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(await fsp.readFile(file)),
    useWorkerFetch: false, isEvalSupported: false, verbosity: 0,
  });
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(pageNo);
    const tc = await page.getTextContent();
    return (tc.items || []).map((it) => (typeof it.str === 'string' ? it.str : '')).join(' ');
  } finally {
    try { await pdf.destroy(); } catch { /* ignore */ }
    try { await task.destroy(); } catch { /* ignore */ }
  }
}

/** 3 页混合 PDF：第 1 页有文字层（pdf-lib 绘制），第 2/3 页是整页图片（无文字层，模拟扫描页）。 */
async function makeMixedPdf(file, imagePng) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([400, 300]);
  p1.drawText('TEXT LAYER PAGE ONE', { x: 30, y: 200, size: 18, font });
  const img = await doc.embedPng(imagePng);
  for (let i = 0; i < 2; i += 1) {
    const p = doc.addPage([400, 300]);
    p.drawImage(img, { x: 0, y: 0, width: 400, height: 300 });
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

test('P0-10 目录契约：ocr-recognize/ocr-scan 有 pages(text)、skipTextPages(switch，默认开)、languages(text 多选)', () => {
  for (const id of ['ocr-recognize', 'ocr-scan']) {
    const tool = TOOL_MAP[id];
    const pages = tool.options.find((o) => o.key === 'pages');
    const skip = tool.options.find((o) => o.key === 'skipTextPages');
    const langs = tool.options.find((o) => o.key === 'languages');
    assert.ok(pages && pages.type === 'text', `${id}.pages 应为 text`);
    assert.ok(typeof pages.default === 'string');
    assert.ok(skip && skip.type === 'switch', `${id}.skipTextPages 应为 switch`);
    assert.equal(skip.default, true);
    assert.ok(langs && langs.type === 'text', `${id}.languages 应为 text（逗号分隔）`);
    assert.match(langs.label.zh, /多选|逗号/);
    assert.ok(langs.default.includes('zh-Hans') && langs.default.includes('en-US'));
  }
});

test('P0-10 OCR：pages 页码范围 + skipTextPages 跳过已有文字层页，skippedTextPages 计数正确（recognizeFiles / scanWorkflow）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocr-p010-');
  const pngPath = path.join(dir, 'scan.png');
  await fsp.writeFile(pngPath, drawPngBuffer({ width: 800, height: 300, lines: [{ text: 'HELLO 123' }] }));
  const pdf = await makeMixedPdf(path.join(dir, 'mixed.pdf'), await fsp.readFile(pngPath));
  const mockBin = await makePageAwareMockOcr(dir);
  const outDir = path.join(dir, 'out');

  await withOcrBin(mockBin, async () => {
    // pages 只处理第 2-3 页（默认不跳过文字层；这里范围里没有文字层页）
    const ranged = await recognizeFiles([pdf], { outDir, format: 'txt', pages: '2-3' });
    const rItem = ranged.items[0];
    assert.equal(rItem.ok, true, JSON.stringify(rItem));
    assert.equal(rItem.pages, 2);
    assert.deepEqual(rItem.skippedTextPages, []);
    const txtRange = await fsp.readFile(rItem.output, 'utf8');
    assert.match(txtRange, /OCR PAGE 2/);
    assert.match(txtRange, /OCR PAGE 3/);
    assert.doesNotMatch(txtRange, /OCR PAGE 1/);

    // skipTextPages：第 1 页已有文字层 → 跳过并记入 skippedTextPages，不产出 OCR 文字
    const skipped = await recognizeFiles([pdf], { outDir, format: 'txt', pages: '1-3', skipTextPages: true });
    const item = skipped.items[0];
    assert.equal(item.ok, true, JSON.stringify(item));
    assert.deepEqual(item.skippedTextPages, [1]);
    assert.equal(item.pages, 2);
    const txt = await fsp.readFile(item.output, 'utf8');
    assert.doesNotMatch(txt, /OCR PAGE 1/, '有文字层的第 1 页应被跳过，不产出 OCR 文字');
    assert.match(txt, /OCR PAGE 2/);
    assert.match(txt, /OCR PAGE 3/);

    // scanWorkflow 同样支持 pages / skipTextPages
    const scan = await scanWorkflow([pdf], {
      outDir, output: 'txt', enhance: false, pages: '1-3', skipTextPages: true,
    });
    const sItem = scan.items[0];
    assert.equal(sItem.ok, true, JSON.stringify(sItem));
    assert.deepEqual(sItem.skippedTextPages, [1]);
    assert.equal(sItem.pages, 2);
    const sTxt = await fsp.readFile(sItem.output, 'utf8');
    assert.doesNotMatch(sTxt, /OCR PAGE 1/);
    assert.match(sTxt, /OCR PAGE 2/);
    assert.match(sTxt, /OCR PAGE 3/);

    // 页码范围越界 → 单文件失败项带 INVALID_RANGE（不崩）
    const bad = await recognizeFiles([pdf], { outDir, format: 'txt', pages: '9-10' });
    assert.equal(bad.items[0].ok, false);
    assert.equal(bad.items[0].code, 'INVALID_RANGE');
  });
});

test('P0-10 OCR：可搜索 PDF 在页码范围/跳过页下保持原页数，只给识别页叠加文字层', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocr-p010-pdf-');
  const pngPath = path.join(dir, 'scan.png');
  await fsp.writeFile(pngPath, drawPngBuffer({ width: 800, height: 300, lines: [{ text: 'HELLO 123' }] }));
  const pdf = await makeMixedPdf(path.join(dir, 'mixed.pdf'), await fsp.readFile(pngPath));
  const mockBin = await makePageAwareMockOcr(dir);
  const outDir = path.join(dir, 'out');

  await withOcrBin(mockBin, async () => {
    const res = await recognizeFiles([pdf], { outDir, format: 'pdf', pages: '1-3', skipTextPages: true });
    const item = res.items[0];
    assert.equal(item.ok, true, JSON.stringify(item));
    assert.deepEqual(item.skippedTextPages, [1]);
    assert.equal(item.pages, 2);
    assert.ok(item.output.endsWith('-ocr.pdf'));
    const check = await pdfjsLib.getDocument({ data: new Uint8Array(await fsp.readFile(item.output)) }).promise;
    assert.equal(check.numPages, 3, '输出 PDF 应保留原 PDF 全部页');
    await check.destroy();
    const p1 = await extractPdfPageText(item.output, 1);
    const p2 = await extractPdfPageText(item.output, 2);
    const p3 = await extractPdfPageText(item.output, 3);
    assert.match(p1, /TEXT LAYER PAGE ONE/, '第 1 页原有文字层应保留');
    assert.doesNotMatch(p1, /OCR PAGE 1/, '有文字层的第 1 页不应再叠加 OCR 文字');
    assert.match(p2, /OCR PAGE 2/, '第 2 页应叠加 OCR 文字层');
    assert.match(p3, /OCR PAGE 3/, '第 3 页应叠加 OCR 文字层');
  });
});

test('P0-10 OCR：languages 多选兼容数组/逗号串/单值别名，并传给 OCR 助手', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocr-lang-');
  const pngPath = path.join(dir, 'scan.png');
  await fsp.writeFile(pngPath, drawPngBuffer({ width: 800, height: 300, lines: [{ text: 'HELLO 123' }] }));
  const mockBin = await makePageAwareMockOcr(dir);
  const outDir = path.join(dir, 'out');

  await withOcrBin(mockBin, async () => {
    const a = await recognizeFiles([pngPath], { outDir, format: 'txt', languages: ['zh-Hans', 'en-US'] });
    assert.match(await fsp.readFile(a.items[0].output, 'utf8'), /LANG zh-Hans,en-US/);
    const b = await recognizeFiles([pngPath], { outDir, format: 'txt', languages: 'zh-Hans，en-US' });
    assert.match(await fsp.readFile(b.items[0].output, 'utf8'), /LANG zh-Hans,en-US/);
    const c = await recognizeFiles([pngPath], { outDir, format: 'txt', languages: 'zh-CN' });
    assert.match(await fsp.readFile(c.items[0].output, 'utf8'), /LANG zh-Hans/);
    const d = await scanWorkflow([pngPath], { outDir, output: 'txt', enhance: false, languages: ['zh-Hant', 'en-US'] });
    assert.match(await fsp.readFile(d.items[0].output, 'utf8'), /LANG zh-Hant,en-US/);
  });
});

test('P0-10 OCR（真实系统 OCR，macOS Vision）：有文字层的页跳过，图片扫描页被识别', async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('仅 macOS 做真实 Vision 验证');
    return;
  }
  const dir = await makeTmpDir(t, 'zj-ocr-real-p010-');
  const imgPng = drawPngBuffer({
    width: 1000, height: 320,
    lines: [{ text: 'HELLO 123', font: 'bold 96px ZJTestSans', x: 60, y: 170 }],
  });
  const pdf = path.join(dir, 'mixed-real.pdf');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([1000, 320]);
  p1.drawText('TEXT LAYER PAGE ONE', { x: 30, y: 200, size: 24, font });
  const emb = await doc.embedPng(imgPng);
  const p2 = doc.addPage([1000, 320]);
  p2.drawImage(emb, { x: 0, y: 0, width: 1000, height: 320 });
  await fsp.writeFile(pdf, await doc.save());

  const prev = process.env.ZHIJIAN_OCR_BIN;
  delete process.env.ZHIJIAN_OCR_BIN;
  let res;
  try {
    res = await recognizeFiles([pdf], { outDir: path.join(dir, 'out'), format: 'txt', pages: '1-2', skipTextPages: true });
  } catch (err) {
    if (err && err.code === 'COMPONENT_MISSING') {
      t.skip(`本机 OCR 组件不可用：${err.message}`);
      return;
    }
    throw err;
  } finally {
    if (prev !== undefined) process.env.ZHIJIAN_OCR_BIN = prev;
  }
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.deepEqual(item.skippedTextPages, [1]);
  assert.equal(item.pages, 1);
  const txt = await fsp.readFile(item.output, 'utf8');
  assert.doesNotMatch(txt, /OCR PAGE/);
  const flat = txt.replace(/\s+/g, ' ');
  assert.ok(/HELLO/i.test(flat) || /123/.test(flat), `真实 Vision 应识别出 HELLO 123，实际：${JSON.stringify(txt)}`);
});
