// 指间轻转 · S5：PDF→Word 可编辑增强、OCR 校对（proof）与表格识别增强 测试
//
// 说明：
// - 不依赖本机 OCR 的断言（docx 含文字/表格/图片、pages 分类、OCR 不可用降级、
//   readOcrProof/saveOcrProof 往返、recognizeTable 输出 xlsx 含“请核对”、password）全部用
//   mock OCR 助手（ZHIJIAN_OCR_BIN 注入，跨平台）或直接构造文件验证，必须通过。
// - 真正调用本机 OCR 组件的断言单独成一条测试；组件不可用时 t.skip 并写明原因。
// - 临时文件全部在 os.tmpdir 下，测试结束清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { Document, Packer, Paragraph } from 'docx';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import ExcelJS from 'exceljs';
import sharp from 'sharp';
import { UserError } from '../src/core/errors.mjs';
import { pdfToWord } from '../src/core/doc-tools.mjs';
import {
  ocrImageToResult, recognizeFiles, scanWorkflow, recognizeTable,
  readOcrProof, saveOcrProof,
} from '../src/core/ocr-tools.mjs';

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

/** 写一个忽略参数、固定输出 payload JSON 的 mock OCR 助手（Node 脚本，跨平台）。 */
async function makeMockOcrBin(dir, payload) {
  const bin = path.join(dir, 'mock-ocr.mjs');
  const script = 'process.stdout.write(' + JSON.stringify(JSON.stringify(payload)) + ');\n';
  await fsp.writeFile(bin, script, 'utf8');
  return bin;
}

async function withOcrBin(bin, fn) {
  const prev = process.env.ZHIJIAN_OCR_BIN;
  if (bin === undefined) delete process.env.ZHIJIAN_OCR_BIN;
  else process.env.ZHIJIAN_OCR_BIN = bin;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ZHIJIAN_OCR_BIN;
    else process.env.ZHIJIAN_OCR_BIN = prev;
  }
}

/** 把一页（或 N 页）“扫描件”（整页嵌入图片、无文字层）写进 PDF。 */
async function makeScanPdf(file, pngBuf, pageCount = 1) {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(pngBuf);
  for (let i = 0; i < pageCount; i += 1) {
    const page = doc.addPage([400 * 0.75, 320 * 0.75]);
    page.drawImage(img, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  }
  await fsp.writeFile(file, await doc.save());
}

/**
 * 文字页 + 表格 + 内嵌图片 + 一页扫描页 的混合 PDF（editable 增强测试用）。
 * 页 1：标题 + 3 列表格（3 行）+ 正文段落 + 内嵌图片；页 2：整页扫描图。
 */
async function makeMixedPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([460, 620]);
  p1.drawText('Quarterly Report', { x: 50, y: 560, size: 22, font });
  const rows = [
    ['Name', 'Age', 'City'],
    ['Alice', '30', 'Beijing'],
    ['Bob', '25', 'Shanghai'],
  ];
  const xs = [50, 230, 330];
  rows.forEach((cells, ri) => {
    const y = 500 - ri * 20;
    cells.forEach((text, ci) => p1.drawText(text, { x: xs[ci], y, size: 12, font }));
  });
  p1.drawText('This is editable body text.', { x: 50, y: 320, size: 12, font });
  const embeddedPng = await sharp({
    create: { width: 140, height: 90, channels: 3, background: '#2e8b7a' },
  }).png().toBuffer();
  const embeddedImg = await doc.embedPng(embeddedPng);
  p1.drawImage(embeddedImg, { x: 50, y: 100, width: 140, height: 90 });

  const scanPng = await sharp({
    create: { width: 400, height: 320, channels: 3, background: '#ffffff' },
  }).png().toBuffer();
  const scanImg = await doc.embedPng(scanPng);
  const p2 = doc.addPage([400 * 0.75, 320 * 0.75]);
  p2.drawImage(scanImg, { x: 0, y: 0, width: p2.getWidth(), height: p2.getHeight() });

  await fsp.writeFile(file, await doc.save());
}

/** 读 docx 内的 word/document.xml。 */
async function readDocx(file) {
  const zip = await JSZip.loadAsync(await fsp.readFile(file), { checkCRC32: true });
  const xml = await zip.file('word/document.xml').async('string');
  const media = Object.keys(zip.files).filter((n) => n.startsWith('word/media/') && !zip.files[n].dir);
  return { zip, xml, media };
}

// ---- 非空用户密码的 RC4-40 加密 PDF（测试 fixture，仅测试使用） ---------------
// 与 tests/helpers.mjs 的 makeEncryptedPdf 同算法，区别：userPw 可非空，用于验证
// PDF 需要打开密码时（未给 → ENCRYPTED_PDF；给错 → BAD_PASSWORD；给对 → 成功）。
const RC4_PAD = Buffer.from([
  0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
  0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
]);
function rc4(key, data) {
  const S = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) S[i] = i;
  let j = 0;
  for (let i = 0; i < 256; i += 1) {
    j = (j + S[i] + key[i % key.length]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k += 1) {
    i = (i + 1) & 255;
    j = (j + S[i]) & 255;
    [S[i], S[j]] = [S[j], S[i]];
    out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
  }
  return out;
}
const md5 = (buf) => crypto.createHash('md5').update(buf).digest();
function padPw(pw) {
  const b = Buffer.from(pw, 'latin1');
  return b.length >= 32 ? b.subarray(0, 32) : Buffer.concat([b, RC4_PAD.subarray(0, 32 - b.length)]);
}
function makeUserPasswordPdf({ userPw = 'zj-secret', ownerPw = 'zhijian-fixture-owner', pages = 2 } = {}) {
  const fileId = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const P = -4;
  const O = rc4(md5(padPw(ownerPw)).subarray(0, 5), padPw(userPw));
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(P, 0);
  const key = md5(Buffer.concat([padPw(userPw), O, pBuf, fileId])).subarray(0, 5);
  const U = rc4(key, RC4_PAD);
  const objKey = (n) => {
    const b = Buffer.alloc(5);
    b.writeUIntLE(n, 0, 3);
    b.writeUInt16LE(0, 3);
    return md5(Buffer.concat([key, b])).subarray(0, 10);
  };
  const objects = [null, null, null, null, null];
  const pageIds = [];
  let nextPage = 3;
  let nextContent = 7;
  for (let p = 0; p < pages; p += 1) {
    const pageNo = nextPage;
    const contentNo = nextContent;
    nextPage += 1;
    nextContent += 1;
    pageIds.push(pageNo);
    objects[pageNo - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contentNo} 0 R >>`;
    const streamText = `BT /F1 24 Tf 40 100 Td (Encrypted page ${p + 1}) Tj ET`;
    const enc = rc4(objKey(contentNo), Buffer.from(streamText, 'latin1'));
    objects[contentNo - 1] = Buffer.concat([
      Buffer.from(`<< /Length ${enc.length} >>\nstream\n`, 'latin1'),
      enc,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages} >>`;
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[5] = `<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P ${P} >>`;

  let out = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const offsets = [0];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    const body = Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1');
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
  });
  const xref = out.length;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) tail += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 6 0 R /ID [<${fileId.toString('hex')}> <${fileId.toString('hex')}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  out = Buffer.concat([out, Buffer.from(tail, 'latin1')]);
  return out;
}

const MOCK_LINES_2 = [
  { text: '扫描页识别文字', confidence: 0.93, x: 0.1, y: 0.7, w: 0.5, h: 0.08 },
  { text: 'Second scanned line', confidence: 0.88, x: 0.1, y: 0.5, w: 0.4, h: 0.08 },
];

// ---------------------------------------------------------------------------
// 1. pdfToWord（editable）：文字/表格/图片 + 扫描页 OCR
// ---------------------------------------------------------------------------

test('pdfToWord(editable)：docx 含文字/表格/图片，逐页分类 editable/ocr', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-mix-');
  const pdf = path.join(dir, 'mixed.pdf');
  await makeMixedPdf(pdf);
  const before = await fsp.readFile(pdf);
  const mockBin = await makeMockOcrBin(dir, { lines: MOCK_LINES_2 });
  const outDir = path.join(dir, 'out');

  const res = await withOcrBin(mockBin, () => pdfToWord(pdf, { outDir, mode: 'editable' }));

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'editable');
  assert.equal(res.outputType, 'docx');
  assert.equal(res.pages, 2, 'pages 保持旧语义：总页数（number）');
  assert.equal(res.textPages, 1);
  assert.equal(res.ocrPages, 1);
  assert.equal(res.imagePages, 0);
  assert.ok(Array.isArray(res.pageDetails) && res.pageDetails.length === 2);
  assert.ok(Array.isArray(res.items) && res.items.length === 2);
  for (const d of res.pageDetails) {
    for (const k of ['page', 'kind', 'chars', 'images', 'tables']) {
      assert.ok(Object.prototype.hasOwnProperty.call(d, k), `pageDetails 缺字段 ${k}: ${JSON.stringify(d)}`);
      assert.notEqual(d[k], undefined, `pageDetails.${k} 不能是 undefined`);
    }
    assert.ok(['editable', 'image', 'ocr'].includes(d.kind));
    assert.ok(typeof d.chars === 'number');
    assert.ok(typeof d.images === 'number');
    assert.ok(typeof d.tables === 'number');
  }
  const [d1, d2] = res.pageDetails;
  assert.equal(d1.page, 1);
  assert.equal(d1.kind, 'editable');
  assert.ok(d1.chars > 0, `page 1 chars=${d1.chars}`);
  assert.equal(d1.tables, 1, `page 1 tables=${d1.tables}`);
  assert.equal(d1.images, 1, `page 1 images=${d1.images}`);
  assert.equal(d2.page, 2);
  assert.equal(d2.kind, 'ocr');
  assert.ok(d2.chars > 0, `page 2 chars=${d2.chars}`);
  assert.equal(d2.tables, 0);
  assert.ok(d2.images >= 1, 'OCR 页应保留扫描图片');

  assert.ok(Array.isArray(res.notes) && res.notes.length > 0, 'notes 应汇总逐页说明');
  assert.ok(res.notes.every((n) => typeof n === 'string' && n.length > 0));
  const notesText = res.notes.join('\n');
  assert.match(notesText, /OCR/i);
  assert.match(notesText, /第 2 页/);

  const { xml, media } = await readDocx(res.output);
  assert.match(xml, /Quarterly Report/);
  assert.match(xml, /This is editable body text\./);
  assert.match(xml, /Name/);
  assert.match(xml, /Alice/);
  assert.match(xml, /City/);
  assert.match(xml, /扫描页识别文字/);
  assert.match(xml, /Second scanned line/);
  assert.match(xml, /<w:tbl[\s>]/, '简单表格应输出为 Word 表格 <w:tbl>');
  assert.ok(media.length >= 2, `word/media 应至少含内嵌图片与扫描页图，实际 ${JSON.stringify(media)}`);
  assert.ok(before.equals(await fsp.readFile(pdf)), '原 PDF 不应被修改');
});

test('pdfToWord(editable)：OCR 不可用时扫描页降级为图片页，并明确记录（不静默）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-noocr-');
  const pdf = path.join(dir, 'scan.pdf');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  await makeScanPdf(pdf, await fsp.readFile(png), 1);
  const outDir = path.join(dir, 'out');
  const missingBin = path.join(dir, 'definitely-missing-ocr-bin');

  const res = await withOcrBin(missingBin, () => pdfToWord(pdf, { outDir, mode: 'editable' }));

  assert.equal(res.ok, true);
  assert.equal(res.pages, 1);
  assert.equal(res.imagePages, 1);
  assert.equal(res.ocrPages, 0);
  assert.equal(res.pageDetails[0].kind, 'image');
  assert.equal(res.pageDetails[0].chars, 0);
  assert.ok(res.pageDetails[0].images >= 1);
  assert.ok(res.warnings.some((w) => w.code === 'IMAGE_ONLY_PAGE' && w.page === 1), JSON.stringify(res.warnings));
  assert.ok(res.warnings.some((w) => w.code === 'OCR_UNAVAILABLE' && w.page === 1), JSON.stringify(res.warnings));
  const notesText = (res.notes || []).join('\n');
  assert.match(notesText, /OCR/);
  assert.match(notesText, /图片/);
  const { xml } = await readDocx(res.output);
  assert.match(xml, /<w:drawing/);
  assert.ok(!/<w:tbl[\s>]/.test(xml));
});

test('pdfToWord(editable)：本机 OCR 真实识别扫描页（组件不可用时跳过）', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    t.skip('当前系统没有本机 OCR 组件（仅 macOS Vision / Windows.Media.Ocr）');
    return;
  }
  const dir = await makeTmpDir(t, 'zj-ocrword-real-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const pdf = path.join(dir, 'scan.pdf');
  await makeScanPdf(pdf, await fsp.readFile(png), 1);
  const outDir = path.join(dir, 'out');

  const res = await withOcrBin(undefined, () => pdfToWord(pdf, { outDir, mode: 'editable' }));

  if (res.pageDetails[0].kind === 'image'
    && res.warnings.some((w) => ['OCR_UNAVAILABLE', 'OCR_EMPTY', 'OCR_FAILED'].includes(w.code))) {
    const w = res.warnings.find((x) => ['OCR_UNAVAILABLE', 'OCR_EMPTY', 'OCR_FAILED'].includes(x.code)) || {};
    t.skip(`本机 OCR 组件不可用/未识别出文字：${w.message || '未知原因'}`);
    return;
  }
  assert.equal(res.ok, true);
  assert.equal(res.pageDetails[0].kind, 'ocr', JSON.stringify(res.pageDetails));
  assert.ok(res.pageDetails[0].chars > 0);
  assert.equal(res.ocrPages, 1);
  const { xml, media } = await readDocx(res.output);
  assert.ok(/HELLO/i.test(xml) || /123/.test(xml), '真实 Vision 识别结果应写入 docx');
  assert.ok(media.length >= 1);
});

// ---------------------------------------------------------------------------
// 2. pdfToWord：password
// ---------------------------------------------------------------------------

test('pdfToWord：需要打开密码的 PDF —— 未给 ENCRYPTED_PDF / 给错 BAD_PASSWORD / 给对成功', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-pw-');
  const pdf = path.join(dir, 'locked.pdf');
  await fsp.writeFile(pdf, makeUserPasswordPdf({ userPw: 'zj-secret', pages: 2 }));
  const outDir = path.join(dir, 'out');

  await assert.rejects(
    () => pdfToWord(pdf, { outDir, mode: 'editable' }),
    (err) => err instanceof UserError && err.code === 'ENCRYPTED_PDF',
  );
  await assert.rejects(
    () => pdfToWord(pdf, { outDir, mode: 'editable', password: 'wrong-pass' }),
    (err) => err instanceof UserError && err.code === 'BAD_PASSWORD',
  );
  const res = await pdfToWord(pdf, { outDir, mode: 'editable', password: 'zj-secret' });
  assert.equal(res.ok, true);
  assert.equal(res.pages, 2);
  assert.equal(res.textPages, 2);
  const { xml } = await readDocx(res.output);
  assert.match(xml, /Encrypted page 1/);
  assert.match(xml, /Encrypted page 2/);
});

// ---------------------------------------------------------------------------
// 3. recognizeFiles：完整文本 / 逐行 / 置信度如实标注
// ---------------------------------------------------------------------------

test('recognizeFiles：items 含完整 text 与逐行 lines；有逐行置信度时保留', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-lines-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: 'HELLO 123 中文测试', confidence: 0.95, x: 0.06, y: 0.5, w: 0.6, h: 0.16 },
      { text: 'Second Line', confidence: 0.9, x: 0.06, y: 0.25, w: 0.35, h: 0.12 },
    ],
  });
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mockBin, () => recognizeFiles([png], { outDir, format: 'txt' }));
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.text, 'HELLO 123 中文测试\nSecond Line');
  assert.ok(Array.isArray(item.lines) && item.lines.length === 2, JSON.stringify(item.lines));
  assert.equal(item.lines[0].page, 1);
  assert.equal(item.lines[0].text, 'HELLO 123 中文测试');
  assert.ok(Math.abs(item.lines[0].confidence - 0.95) < 0.001, `line confidence=${item.lines[0].confidence}`);
  assert.equal(item.lines[1].text, 'Second Line');
  assert.ok(Math.abs(item.lines[1].confidence - 0.9) < 0.001);
  assert.equal(item.confidenceAvailable, true);
  assert.ok(Math.abs(item.confidenceAvg - 0.925) < 0.001);
  assert.equal(await fsp.readFile(item.output, 'utf8'), item.text + '\n');

  // txt 校对读取应得到同一份完整文本
  const proof = await readOcrProof(item.output);
  assert.equal(proof.text, item.text + '\n');
});

test('recognizeFiles：系统 OCR 不提供逐行置信度时如实标注（confidence=null + warning）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-noconf-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: 'NoConf A', x: 0.06, y: 0.5, w: 0.4, h: 0.16 },
      { text: 'NoConf B', x: 0.06, y: 0.25, w: 0.4, h: 0.12 },
    ],
  });
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mockBin, () => recognizeFiles([png], { outDir, format: 'txt' }));
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.text, 'NoConf A\nNoConf B');
  assert.equal(item.lines.length, 2);
  assert.equal(item.lines[0].confidence, null);
  assert.equal(item.lines[1].confidence, null);
  assert.equal(item.confidenceAvailable, false);
  assert.equal(item.confidenceAvg, null);
  assert.ok(Array.isArray(item.warnings) && item.warnings.some((w) => w.code === 'NO_LINE_CONFIDENCE'),
    `应带 NO_LINE_CONFIDENCE 标注：${JSON.stringify(item.warnings)}`);

  // scanWorkflow 的 txt 输出项同样带 text/lines
  const scan = await withOcrBin(mockBin, () => scanWorkflow([png], { outDir, output: 'txt', enhance: false }));
  const sItem = scan.items[0];
  assert.equal(sItem.ok, true, JSON.stringify(sItem));
  assert.equal(sItem.text, 'NoConf A\nNoConf B');
  assert.ok(Array.isArray(sItem.lines) && sItem.lines.length === 2);
  assert.equal(sItem.confidenceAvailable, false);
});

test('ocr-tools：加密 PDF 的 password（recognizeFiles / recognizeTable）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-pw2-');
  const pdf = path.join(dir, 'locked.pdf');
  await fsp.writeFile(pdf, makeUserPasswordPdf({ userPw: 'zj-secret', pages: 2 }));
  await makeHelloPng(path.join(dir, 'hello.png'));
  // 渲染用的输入不需要真实内容；mock OCR 固定返回一张两行两列的小表
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: 'Name', confidence: 0.9, x: 0.05, y: 0.75, w: 0.15, h: 0.06 },
      { text: 'Age', confidence: 0.9, x: 0.5, y: 0.75, w: 0.08, h: 0.06 },
      { text: 'Alice', confidence: 0.9, x: 0.05, y: 0.58, w: 0.15, h: 0.06 },
      { text: '30', confidence: 0.9, x: 0.5, y: 0.58, w: 0.06, h: 0.06 },
    ],
  });
  const outDir = path.join(dir, 'out');

  // 未给密码 → 逐项失败并带 ENCRYPTED_PDF
  const noPw = await withOcrBin(mockBin, () => recognizeFiles([pdf], { outDir, format: 'txt' }));
  assert.equal(noPw.ok, true);
  assert.equal(noPw.items[0].ok, false);
  assert.equal(noPw.items[0].code, 'ENCRYPTED_PDF');
  // 给错 → BAD_PASSWORD
  const badPw = await withOcrBin(mockBin, () => recognizeFiles([pdf], { outDir, format: 'txt', password: 'wrong' }));
  assert.equal(badPw.items[0].ok, false);
  assert.equal(badPw.items[0].code, 'BAD_PASSWORD');
  // 给对 → 成功，输出含 mock 文本
  const okPw = await withOcrBin(mockBin, () => recognizeFiles([pdf], { outDir, format: 'txt', password: 'zj-secret' }));
  assert.equal(okPw.items[0].ok, true, JSON.stringify(okPw.items[0]));
  assert.match(await fsp.readFile(okPw.items[0].output, 'utf8'), /Name/);
  // 表格识别同样透传 password
  const tbl = await withOcrBin(mockBin, () => recognizeTable(pdf, { outDir, password: 'zj-secret' }));
  assert.equal(tbl.items[0].ok, true, JSON.stringify(tbl.items[0]));
  assert.ok(tbl.items[0].output.endsWith('.xlsx'));
});

// ---------------------------------------------------------------------------
// 4. OCR 校对：readOcrProof / saveOcrProof
// ---------------------------------------------------------------------------

test('readOcrProof/saveOcrProof：txt 与 docx 往返一致（含空行、XML 特殊字符、tab）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-proof-');
  // ---- txt ----
  const txt = path.join(dir, 'proof.txt');
  await fsp.writeFile(txt, '原始第一行\n第二行', 'utf8');
  const txtRead = await readOcrProof(txt);
  assert.equal(txtRead.ok, true);
  assert.equal(txtRead.text, '原始第一行\n第二行');
  const txtSaved = await saveOcrProof(txt, '校对后第一行\n第二行\n');
  assert.equal(txtSaved.ok, true);
  assert.equal((await readOcrProof(txt)).text, '校对后第一行\n第二行\n');
  assert.equal(await fsp.readFile(txt, 'utf8'), '校对后第一行\n第二行\n');
  // UTF-8 BOM 读取时去掉
  await fsp.writeFile(txt, '\ufeffBOM 行\n', 'utf8');
  assert.equal((await readOcrProof(txt)).text, 'BOM 行\n');

  // ---- docx ----
  const docx = path.join(dir, 'proof.docx');
  const doc = new Document({
    sections: [{ children: [new Paragraph('第一段 & <tag>'), new Paragraph(''), new Paragraph('第二段')] }],
  });
  await fsp.writeFile(docx, await Packer.toBuffer(doc));
  const docxRead = await readOcrProof(docx);
  assert.equal(docxRead.ok, true);
  assert.equal(docxRead.text, '第一段 & <tag>\n\n第二段');
  const proofText = '校对后：第一段 & <tag>\n\n第二段 "quoted"\n第三段\t带制表符';
  const docxSaved = await saveOcrProof(docx, proofText);
  assert.equal(docxSaved.ok, true);
  assert.equal((await readOcrProof(docx)).text, proofText);
  const zip = await JSZip.loadAsync(await fsp.readFile(docx), { checkCRC32: true });
  assert.ok(zip.file('word/document.xml'), '重建后的 docx 必须是有效 OOXML');

  // ---- 不支持的格式 ----
  const pdf = path.join(dir, 'searchable.pdf');
  await fsp.writeFile(pdf, '%PDF-1.4\n');
  await assert.rejects(
    () => readOcrProof(pdf),
    (err) => err instanceof UserError && err.code === 'OCR_PROOF_UNSUPPORTED',
  );
  await assert.rejects(
    () => saveOcrProof(pdf, 'x'),
    (err) => err instanceof UserError && err.code === 'OCR_PROOF_UNSUPPORTED',
  );
  const md = path.join(dir, 'note.md');
  await fsp.writeFile(md, '# x');
  await assert.rejects(
    () => readOcrProof(md),
    (err) => err instanceof UserError && err.code === 'OCR_PROOF_UNSUPPORTED',
  );
  await assert.rejects(
    () => saveOcrProof(md, 'x'),
    (err) => err instanceof UserError && err.code === 'OCR_PROOF_UNSUPPORTED',
  );
  await assert.rejects(
    () => readOcrProof(path.join(dir, 'missing.txt')),
    (err) => err instanceof UserError && err.code === 'FILE_NOT_FOUND',
  );
});

test('OCR 输出 docx 可被 readOcrProof 读回原文、saveOcrProof 校对后可重新写入', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-proof2-');
  const png = await makeHelloPng(path.join(dir, 'hello.png'));
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: 'HELLO 123 中文测试', confidence: 0.95, x: 0.06, y: 0.5, w: 0.6, h: 0.16 },
      { text: 'Second Line', confidence: 0.9, x: 0.06, y: 0.25, w: 0.35, h: 0.12 },
    ],
  });
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mockBin, () => recognizeFiles([png], { outDir, format: 'docx' }));
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.format, 'docx');
  assert.equal(item.text, 'HELLO 123 中文测试\nSecond Line');
  assert.equal((await readOcrProof(item.output)).text, item.text);
  await saveOcrProof(item.output, '校对后 HELLO 123\n第二行');
  assert.equal((await readOcrProof(item.output)).text, '校对后 HELLO 123\n第二行');
});

// ---------------------------------------------------------------------------
// 5. recognizeTable 增强：PDF → Excel、请核对、多页多 sheet、分表/跨列
// ---------------------------------------------------------------------------

test('recognizeTable：扫描件 PDF 多页 → 每页一个 sheet 的 xlsx，warnings 固定含“请核对”', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-table-pdf-');
  const pdf = path.join(dir, 'scan-table.pdf');
  const png = await makeHelloPng(path.join(dir, 'src.png'));
  await makeScanPdf(pdf, await fsp.readFile(png), 2);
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
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mockBin, () => recognizeTable(pdf, { outDir }));

  assert.equal(res.ok, true);
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.ok(item.output.endsWith('.xlsx'));
  assert.equal(item.pages, 2);
  assert.equal(item.rows, 6);
  assert.equal(item.columns, 2);
  assert.ok(Array.isArray(item.sheets) && item.sheets.length === 2, JSON.stringify(item.sheets));
  assert.deepEqual(item.sheets.map((s) => s.page), [1, 2]);
  for (const s of item.sheets) {
    assert.ok(typeof s.name === 'string' && s.name.length > 0);
    assert.equal(s.rows, 3);
    assert.equal(s.columns, 2);
    assert.ok(typeof s.table === 'number');
  }
  assert.ok(JSON.stringify(item.warnings).includes('请核对'), JSON.stringify(item.warnings));
  assert.ok(JSON.stringify(res.warnings).includes('请核对'), JSON.stringify(res.warnings));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(item.output);
  assert.equal(wb.worksheets.length, 2);
  assert.equal(wb.worksheets[0].getCell(1, 1).value, 'Name');
  assert.equal(wb.worksheets[0].getCell(2, 1).value, 'Alice');
  assert.equal(wb.worksheets[0].getCell(2, 2).value, 30);
  assert.equal(wb.worksheets[1].getCell(3, 1).value, 'Bob');
  assert.equal(wb.worksheets[1].getCell(3, 2).value, 25);
});

test('recognizeTable：空行分表 + 跨列表头合并（尽力）→ 同页多 sheet 与合并单元格', async (t) => {
  const dir = await makeTmpDir(t, 'zj-ocrword-table-split-');
  const png = await makeHelloPng(path.join(dir, 'src.png'));
  const pdf = path.join(dir, 'one.pdf');
  await makeScanPdf(pdf, await fsp.readFile(png), 1);
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: '基本信息', confidence: 0.9, x: 0.05, y: 0.86, w: 0.6, h: 0.06 },
      { text: 'Name', confidence: 0.9, x: 0.05, y: 0.76, w: 0.15, h: 0.06 },
      { text: 'Age', confidence: 0.9, x: 0.5, y: 0.76, w: 0.08, h: 0.06 },
      { text: 'Alice', confidence: 0.9, x: 0.05, y: 0.64, w: 0.15, h: 0.06 },
      { text: '30', confidence: 0.9, x: 0.5, y: 0.64, w: 0.06, h: 0.06 },
      // 大行距 → 第二张表
      { text: 'Other', confidence: 0.9, x: 0.05, y: 0.30, w: 0.15, h: 0.06 },
      { text: 'Value', confidence: 0.9, x: 0.5, y: 0.30, w: 0.12, h: 0.06 },
      { text: 'Foo', confidence: 0.9, x: 0.05, y: 0.20, w: 0.12, h: 0.06 },
      { text: 'Bar', confidence: 0.9, x: 0.5, y: 0.20, w: 0.10, h: 0.06 },
    ],
  });
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mockBin, () => recognizeTable(pdf, { outDir }));
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.ok(Array.isArray(item.sheets) && item.sheets.length === 2, JSON.stringify(item.sheets));
  assert.equal(item.sheets[0].rows, 3, '第一张表应含跨列表头行（3 行）');
  assert.equal(item.sheets[0].columns, 2);
  assert.equal(item.sheets[1].rows, 2);
  assert.equal(item.sheets[1].columns, 2);
  assert.equal(item.sheets[0].page, 1);
  assert.equal(item.sheets[1].page, 1);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(item.output);
  assert.equal(wb.worksheets.length, 2);
  const ws = wb.worksheets[0];
  assert.equal(ws.getCell(1, 1).value, '基本信息');
  assert.equal(ws.getCell(2, 1).value, 'Name');
  assert.equal(ws.getCell(2, 2).value, 'Age');
  assert.equal(ws.getCell(3, 1).value, 'Alice');
  assert.equal(ws.getCell(3, 2).value, 30);
  const merges = ws.model.merges || [];
  assert.ok(merges.length >= 1, `应有合并单元格：${JSON.stringify(merges)}`);
  const ws2 = wb.worksheets[1];
  assert.equal(ws2.getCell(1, 1).value, 'Other');
  assert.equal(ws2.getCell(2, 2).value, 'Bar');
});
