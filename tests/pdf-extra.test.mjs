// 指间轻转 · PDF 扩展工具测试（P02–P05、P08、P10–P17）
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  pdfToExcel,
  pdfToPpt,
  extractPdfText,
  extractPdfImages,
  organizePdf,
  encryptPdf,
  removePdfPassword,
  watermarkPdf,
  addPageNumbers,
  editPdfMetadata,
  repairPdf,
  listPdfFormFields,
  fillPdfForm,
  annotatePdf,
} from '../src/core/pdf-extra.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-pdf-extra-'));
const OUT = path.join(TMP, 'out');
await fsp.mkdir(OUT, { recursive: true });
test.after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true });
});

async function outDir(name) {
  const d = path.join(OUT, name);
  await fsp.mkdir(d, { recursive: true });
  return d;
}

/* ------------------------------ 辅助 ------------------------------ */

function solidPng(w, h, color) {
  const c = createCanvas(w, h);
  const g = c.getContext('2d');
  g.fillStyle = color;
  g.fillRect(0, 0, w, h);
  return c.toBuffer('image/png');
}

function solidJpeg(w, h, color) {
  const c = createCanvas(w, h);
  const g = c.getContext('2d');
  g.fillStyle = color;
  g.fillRect(0, 0, w, h);
  return c.toBuffer('image/jpeg');
}

function pngSize(buf) {
  assert.equal(buf.readUInt32BE(0), 0x89504e47, '应为 PNG 文件（签名 89 50 4E 47）');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

async function cantooLoad(file, opts = {}) {
  return Cantoo.PDFDocument.load(await fsp.readFile(file), { updateMetadata: false, ...opts });
}

async function pdfjsItems(file, pageNo) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(await fsp.readFile(file)),
    verbosity: 0,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: false,
  });
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(pageNo);
    const viewport = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    return { items: tc.items, viewport };
  } finally {
    await task.destroy();
  }
}

async function pdfjsText(file, pageNo) {
  const { items } = await pdfjsItems(file, pageNo);
  return items.map((it) => it.str).join('');
}

async function renderPixels(file, pageNo, scale = 1) {
  const task = pdfjs.getDocument({ data: new Uint8Array(await fsp.readFile(file)), verbosity: 0, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true });
  const pdf = await task.promise;
  try {
    const page = await pdf.getPage(pageNo);
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { width: canvas.width, height: canvas.height, data: img.data };
  } finally {
    await task.destroy();
  }
}

/* ------------------------------ 夹具 ------------------------------ */

const twoPage = path.join(TMP, 'two-page.pdf');
const threePage = path.join(TMP, 'three-page.pdf');
const imagePdf = path.join(TMP, 'image.pdf');
const blankPdf = path.join(TMP, 'blank.pdf');
const formPdf = path.join(TMP, 'form.pdf');
const sigPng = path.join(TMP, 'signature.png');

async function makeTwoPagePdf(file) {
  const doc = await PDFDocument.create();
  doc.setTitle('Old title');
  doc.setAuthor('Old author');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([420, 595]);
  p1.drawText('Editable sample page 1', { x: 40, y: 540, size: 18, font });
  p1.drawText('Name', { x: 40, y: 500, size: 12, font });
  p1.drawText('Age', { x: 250, y: 500, size: 12, font });
  p1.drawText('Alice', { x: 40, y: 470, size: 12, font });
  p1.drawText('30', { x: 250, y: 470, size: 12, font });
  p1.drawText('Body line for excel text mode.', { x: 40, y: 430, size: 12, font });
  const p2 = doc.addPage([420, 595]);
  p2.drawText('Editable sample page 2', { x: 40, y: 540, size: 18, font });
  p2.drawText('Second page content here', { x: 40, y: 500, size: 12, font });
  await fsp.writeFile(file, await doc.save());
}

async function makeThreePagePdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i += 1) {
    const p = doc.addPage([420, 595]);
    p.drawText(`Editable sample page ${i}`, { x: 40, y: 540, size: 18, font });
  }
  await fsp.writeFile(file, await doc.save());
}

async function makeImagePdf(file) {
  const doc = await PDFDocument.create();
  const png = await doc.embedPng(solidPng(120, 80, '#2e8b7a'));
  const jpg = await doc.embedJpg(solidJpeg(60, 40, '#c0392b'));
  const p1 = doc.addPage([300, 220]);
  p1.drawImage(png, { x: 20, y: 100, width: 120, height: 80 });
  p1.drawImage(jpg, { x: 180, y: 100, width: 60, height: 40 });
  doc.addPage([300, 220]); // 第 2 页没有任何图片 → 应走整页渲染兜底并给出 warning
  await fsp.writeFile(file, await doc.save());
}

async function makeBlankPdf(file) {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  await fsp.writeFile(file, await doc.save());
}

async function makeFormPdf(file) {
  const doc = await Cantoo.PDFDocument.create();
  const font = await doc.embedFont(Cantoo.StandardFonts.Helvetica);
  const page = doc.addPage([420, 595]);
  page.drawText('Form fixture', { x: 40, y: 550, size: 14, font });
  const form = doc.getForm();
  const fn = form.createTextField('fullName');
  fn.addToPage(page, { x: 40, y: 500, width: 200, height: 22 });
  const note = form.createTextField('note');
  note.enableMultiline();
  note.addToPage(page, { x: 40, y: 440, width: 200, height: 50 });
  const agree = form.createCheckBox('agree');
  agree.addToPage(page, { x: 40, y: 400, width: 16, height: 16 });
  const color = form.createDropdown('color');
  color.addOptions(['red', 'blue', 'green']);
  color.addToPage(page, { x: 40, y: 350, width: 120, height: 22 });
  const size = form.createRadioGroup('size');
  size.addOptionToPage('S', page, { x: 40, y: 300, width: 14, height: 14 });
  size.addOptionToPage('M', page, { x: 80, y: 300, width: 14, height: 14 });
  const multi = form.createOptionList('multi');
  multi.addOptions(['a', 'b', 'c']);
  multi.enableMultiselect();
  multi.addToPage(page, { x: 40, y: 230, width: 100, height: 50 });
  await fsp.writeFile(file, await doc.save());
}

await makeTwoPagePdf(twoPage);
await makeThreePagePdf(threePage);
await makeImagePdf(imagePdf);
await makeBlankPdf(blankPdf);
await makeFormPdf(formPdf);
await fsp.writeFile(sigPng, solidPng(160, 60, '#1b3a8f'));

function excelRows(ws) {
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    const arr = Array.from(row.values).slice(1).map((v) => {
      if (v && typeof v === 'object') {
        if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join('');
        if (v.text !== undefined) return String(v.text);
      }
      return v === undefined || v === null ? '' : String(v);
    });
    while (arr.length && arr[arr.length - 1] === '') arr.pop();
    rows.push(arr);
  });
  return rows;
}

/* ------------------------------ P02 PDF → Excel ------------------------------ */

test('pdfToExcel layout：每页一个工作表，行按 y、列按 x 间距分列', async () => {
  const d = await outDir('excel-layout');
  const r = await pdfToExcel(twoPage, { outDir: d, mode: 'layout' });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'layout');
  assert.equal(r.sheetCount, 2);
  assert.equal(path.basename(r.output), 'two-page.xlsx');
  assert.ok(fs.statSync(r.output).size > 1000);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.output);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['Page 1', 'Page 2']);
  const rows = excelRows(wb.getWorksheet('Page 1'));
  const flat = rows.flat();
  for (const s of ['Name', 'Age', 'Alice', '30', 'Editable sample page 1', 'Body line for excel text mode.']) {
    assert.ok(flat.includes(s), `Page 1 应包含单元格文本 ${s}，实际：${JSON.stringify(rows)}`);
  }
  const nameRow = rows.find((row) => row.includes('Name'));
  assert.ok(nameRow.includes('Age'), '同一行的 Name 与 Age 应并存');
  assert.notEqual(nameRow.indexOf('Name'), nameRow.indexOf('Age'), 'Name/Age 应按列间距分到不同列');
  const aliceRow = rows.find((row) => row.includes('Alice'));
  assert.notEqual(aliceRow.indexOf('Alice'), aliceRow.indexOf('30'), 'Alice 与 30 应分到不同列');
  // 同一行内文本拼接：Name 在前、Age 在后
  assert.ok(nameRow.join(' ').indexOf('Name') < nameRow.join(' ').indexOf('Age'));
  const rows2 = excelRows(wb.getWorksheet('Page 2')).flat();
  assert.ok(rows2.includes('Editable sample page 2'));
  assert.ok(rows2.includes('Second page content here'));
  assert.ok(!rows2.join(' ').includes('Editable sample page 1'));
});

test('pdfToExcel table：首行加粗；text 模式一行一单元格；pages 选页', async () => {
  const d = await outDir('excel-table');
  const rt = await pdfToExcel(twoPage, { outDir: d, mode: 'table' });
  assert.equal(rt.ok, true);
  assert.equal(path.basename(rt.output), 'two-page.xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(rt.output);
  const ws = wb.getWorksheet('Page 1');
  assert.equal(ws.getRow(1).getCell(1).value, 'Editable sample page 1');
  assert.equal(ws.getRow(1).getCell(1).font?.bold, true, 'table 模式首行应加粗');
  const nameRow = excelRows(ws).find((row) => row.includes('Name'));
  assert.ok(nameRow.indexOf('Name') !== nameRow.indexOf('Age'));

  const rx = await pdfToExcel(twoPage, { outDir: d, mode: 'text', pages: '2' });
  assert.equal(rx.ok, true);
  assert.equal(rx.sheetCount, 1);
  assert.equal(rx.pageCount, 1);
  assert.deepEqual(rx.pages, [2]);
  assert.equal(path.basename(rx.output), 'two-page-2.xlsx');
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.readFile(rx.output);
  assert.deepEqual(wb2.worksheets.map((w) => w.name), ['Page 2']);
  const rows = excelRows(wb2.getWorksheet('Page 2'));
  assert.ok(rows.some((row) => row.length === 1 && row[0] === 'Editable sample page 2'), 'text 模式应一行一个单元格');
  assert.ok(rows.some((row) => row.length === 1 && row[0] === 'Second page content here'));
  assert.ok(!rows.flat().join(' ').includes('Editable sample page 1'));
});

test('pdfToExcel 无文字 PDF：抛 NO_TEXT', async () => {
  const d = await outDir('excel-notext');
  await assert.rejects(
    () => pdfToExcel(blankPdf, { outDir: d }),
    (e) => e.code === 'NO_TEXT' && /没有可提取的文字/.test(e.message),
  );
  assert.deepEqual(await fsp.readdir(d), [], '失败时不应写出损坏的 xlsx');
});

/* ------------------------------ P03 PDF → PPT ------------------------------ */

test('pdfToPpt：每页一张幻灯片，版式按页面比例（420x595pt），图片真实嵌入', async () => {
  const d = await outDir('ppt');
  const r = await pdfToPpt(twoPage, { outDir: d, dpi: 72, pages: '1-2' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.equal(r.dpi, 72);
  assert.equal(path.basename(r.output), 'two-page.pptx');
  assert.ok(Math.abs(r.slideWidthIn - 420 / 72) < 1e-6, `slideWidthIn=${r.slideWidthIn}`);
  assert.ok(Math.abs(r.slideHeightIn - 595 / 72) < 1e-6, `slideHeightIn=${r.slideHeightIn}`);
  const zip = await JSZip.loadAsync(await fsp.readFile(r.output));
  const names = Object.keys(zip.files);
  assert.ok(names.includes('ppt/slides/slide1.xml'));
  assert.ok(names.includes('ppt/slides/slide2.xml'));
  assert.ok(!names.includes('ppt/slides/slide3.xml'));
  const s1 = await zip.file('ppt/slides/slide1.xml').async('string');
  const s2 = await zip.file('ppt/slides/slide2.xml').async('string');
  assert.match(s1, /<p:pic>|<a:blip/);
  assert.match(s2, /<p:pic>|<a:blip/);
  const pres = await zip.file('ppt/presentation.xml').async('string');
  const cx = Math.round(r.slideWidthIn * 914400);
  const cy = Math.round(r.slideHeightIn * 914400);
  assert.ok(pres.includes(`<p:sldSz cx="${cx}" cy="${cy}"`), `presentation.xml 的 sldSz 应为 ${cx}x${cy}`);
  const media = names.filter((n) => n.startsWith('ppt/media/') && !n.endsWith('/'));
  assert.ok(media.length >= 2, `应有 2 张渲染页图，实际 media：${JSON.stringify(media)}`);
  const dims = [];
  for (const m of media) {
    const b = await zip.file(m).async('nodebuffer');
    if (b.length > 24 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') dims.push(pngSize(b));
  }
  assert.ok(dims.some((s) => s.width === 420 && s.height === 595), `dpi=72 应渲染为 420x595，实际 ${JSON.stringify(dims)}`);
});

test('pdfToPpt：dpi 144 提高渲染分辨率，pages 只转选中的页', async () => {
  const d = await outDir('ppt-dpi');
  const r = await pdfToPpt(twoPage, { outDir: d, dpi: 144, pages: '1' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 1);
  assert.deepEqual(r.pages, [1]);
  const zip = await JSZip.loadAsync(await fsp.readFile(r.output));
  const names = Object.keys(zip.files);
  assert.ok(names.includes('ppt/slides/slide1.xml'));
  assert.ok(!names.includes('ppt/slides/slide2.xml'));
  const media = names.filter((n) => n.startsWith('ppt/media/') && !n.endsWith('/'));
  let dims = [];
  for (const m of media) {
    const b = await zip.file(m).async('nodebuffer');
    if (b.length > 24 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG') dims.push(pngSize(b));
  }
  assert.ok(dims.some((s) => s.width === 840 && s.height === 1190), `dpi=144 应渲染为 840x1190，实际 ${JSON.stringify(dims)}`);
  // pptx 能被 zip 完整解析（无损坏条目）
  assert.ok(await zip.file('ppt/presentation.xml').async('string'));
});

/* ------------------------------ P04 提取文字 ------------------------------ */

test('extractPdfText：UTF-8 文本、分页标记、pages 选页、chars 计数', async () => {
  const d = await outDir('text');
  const r = await extractPdfText(twoPage, { outDir: d, pages: '1-2' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.deepEqual(r.pages, [1, 2]);
  assert.equal(path.basename(r.output), 'two-page.txt');
  const txt = await fsp.readFile(r.output, 'utf8');
  assert.ok(txt.includes('Editable sample page 1'));
  assert.match(txt, /Editable sample page 2/);
  assert.match(txt, /第 1 页/);
  assert.match(txt, /第 2 页/);
  assert.match(txt, /Name +Age/);
  assert.match(txt, /Alice +30/);
  assert.match(txt, /Second page content here/);
  assert.ok(r.chars >= 80, `chars=${r.chars}`);
  assert.equal(r.size, Buffer.byteLength(txt, 'utf8'));
  assert.ok(r.size > 0);

  // 只取第 2 页，关闭分页标记
  const r2 = await extractPdfText(twoPage, { outDir: d, pages: '2', pageBreaks: false });
  assert.equal(r2.pageCount, 1);
  const txt2 = await fsp.readFile(r2.output, 'utf8');
  assert.ok(txt2.includes('Editable sample page 2'));
  assert.ok(!txt2.includes('Editable sample page 1'));
  assert.ok(!/第 2 页/.test(txt2));

  // 中间页（3 页文档取第 2 页）
  const r3 = await extractPdfText(threePage, { outDir: d, pages: '2' });
  const t3 = await fsp.readFile(r3.output, 'utf8');
  assert.match(t3, /Editable sample page 2/);
  assert.ok(!t3.includes('Editable sample page 1'));
  assert.ok(!t3.includes('Editable sample page 3'));
});

test('extractPdfText 无文字 PDF：抛 NO_TEXT', async () => {
  const d = await outDir('text-notext');
  await assert.rejects(() => extractPdfText(blankPdf, { outDir: d }), (e) => e.code === 'NO_TEXT');
  assert.deepEqual(await fsp.readdir(d), []);
});

/* ------------------------------ P05 提取图片 ------------------------------ */

test('extractPdfImages：内嵌 PNG/JPEG 原样提取，无内嵌图页面整页渲染并在 warnings 说明', async () => {
  const d = await outDir('images');
  const r = await extractPdfImages(imagePdf, { outDir: d, dpi: 72 });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.ok(fs.existsSync(r.folder));
  assert.equal(r.folder, r.output);
  assert.equal(path.basename(r.folder), 'image-images');
  assert.equal(r.embeddedCount, 2);
  assert.equal(r.renderedCount, 1);
  const embedded = r.items.filter((i) => i.source === 'embedded');
  assert.equal(embedded.length, 2);
  assert.deepEqual(embedded.map((i) => `${i.width}x${i.height}`).sort(), ['120x80', '60x40']);
  for (const it of r.items) {
    assert.equal(it.ok, true);
    assert.ok(fs.existsSync(it.output), `图片应存在：${it.output}`);
    assert.match(path.basename(it.output), /^page-\d+-img-\d+\.png$/);
    const b = await fsp.readFile(it.output);
    const s = pngSize(b);
    assert.equal(s.width, it.width);
    assert.equal(s.height, it.height);
    assert.equal(b.length, it.size);
  }
  const rendered = r.items.find((i) => i.source === 'page-render');
  assert.ok(rendered, '第 2 页应走整页渲染兜底');
  assert.equal(rendered.page, 2);
  assert.equal(path.basename(rendered.output), 'page-2-img-1.png');
  assert.equal(rendered.width, 300);
  assert.equal(rendered.height, 220);
  const w = r.warnings.find((x) => x.code === 'PAGE_RENDERED_NOT_EMBEDDED' && x.page === 2);
  assert.ok(w, 'warnings 必须明确说明第 2 页是整页渲染而不是内嵌原图');
  assert.match(w.message, /不是内嵌原图/);
  assert.ok(!r.warnings.some((x) => x.code === 'PAGE_RENDERED_NOT_EMBEDDED' && x.page === 1), '第 1 页有内嵌图，不应退化渲染');
});

test('extractPdfImages：纯文字 PDF 全部按页渲染为 page-render，embeddedCount 为 0', async () => {
  const d = await outDir('images-render');
  const r = await extractPdfImages(twoPage, { outDir: d, dpi: 72 });
  assert.equal(r.ok, true);
  assert.equal(r.embeddedCount, 0);
  assert.equal(r.renderedCount, 2);
  assert.equal(r.items.length, 2);
  assert.ok(r.items.every((i) => i.source === 'page-render'));
  assert.deepEqual(r.items.map((i) => path.basename(i.output)).sort(), ['page-1-img-1.png', 'page-2-img-1.png']);
  assert.equal(r.warnings.filter((x) => x.code === 'PAGE_RENDERED_NOT_EMBEDDED').length, 2);
  const pngs = r.items.map((i) => pngSize(fs.readFileSync(i.output)));
  assert.ok(pngs.some((s) => s.width === 420 && s.height === 595), `dpi=72 应为 420x595，实际 ${JSON.stringify(pngs)}`);
});

/* ------------------------------ P08 页面整理 ------------------------------ */

test('organizePdf：order 重排 + deletePages 删除 + rotate 旋转累加，输出为新文件', async () => {
  const d = await outDir('organize');
  const orig = await fsp.readFile(threePage);
  const r = await organizePdf(threePage, { outDir: d, order: '3,1-2', deletePages: '2', rotate: { 1: 90, 3: 180 } });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.deepEqual(r.pages, [3, 1]);
  assert.deepEqual(r.deleted, [2]);
  assert.deepEqual(r.rotated.map((x) => [x.page, x.deg]).sort(), [[1, 90], [3, 180]]);
  assert.equal(path.basename(r.output), 'three-page-organized.pdf');
  const outDoc = await cantooLoad(r.output);
  assert.equal(outDoc.getPageCount(), 2);
  assert.equal(outDoc.getPage(0).getRotation().angle, 180, '第 1 页（原第 3 页）应旋转 180°');
  assert.equal(outDoc.getPage(1).getRotation().angle, 90, '第 2 页（原第 1 页）应旋转 90°');
  const r1 = await extractPdfText(r.output, { outDir: d, pageBreaks: false, pages: '1' });
  const r2 = await extractPdfText(r.output, { outDir: d, pages: '2' });
  const t1 = await fsp.readFile(r1.output, 'utf8');
  const t2 = await fsp.readFile(r2.output, 'utf8');
  assert.match(t1, /Editable sample page 3/);
  assert.match(t2, /Editable sample page 1/);
  assert.ok(!t2.includes('Editable sample page 2'));
  assert.ok(orig.equals(await fsp.readFile(threePage)), '原文件不应被修改');
  assert.equal(r.originalBytes, orig.length);
});

test('organizePdf：数组页序（含重复页）、同页旋转累加、filename、仅删页', async () => {
  const d = await outDir('organize2');
  // 重复页 + 数组旋转累加
  // 重复页（orig 2 出现两次）+ 同一页旋转累加两次 90 → 两个副本都转 180°
  const r = await organizePdf(threePage, {
    outDir: d,
    order: [2, 1, 2],
    rotate: [{ page: 2, deg: 90 }, { page: 2, deg: 90 }],
    filename: '自定义名称.pdf',
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.pages, [2, 1, 2]);
  assert.equal(r.pageCount, 3);
  assert.deepEqual(r.rotated, [{ page: 2, deg: 180 }]);
  assert.equal(path.basename(r.output), '自定义名称.pdf');
  const outDoc = await cantooLoad(r.output);
  assert.equal(outDoc.getPageCount(), 3);
  assert.equal(outDoc.getPage(0).getRotation().angle, 180, '第 1 个副本（orig 2）应旋转 180°');
  assert.equal(outDoc.getPage(1).getRotation().angle, 0, 'orig 1 未要求旋转');
  assert.equal(outDoc.getPage(2).getRotation().angle, 180, '第 2 个副本（orig 2）应旋转 180°');
  const texts = [];
  for (const pn of [1, 2, 3]) texts.push(await pdfjsText(r.output, pn));
  assert.ok(texts[0].includes('Editable sample page 2'));
  assert.ok(texts[1].includes('Editable sample page 1'));
  assert.ok(texts[2].includes('Editable sample page 2'));
});

test('organizePdf：默认只删除不重排；rotate 在已旋转页上累加；边界错误', async () => {
  const d = await outDir('organize3');
  const r = await organizePdf(threePage, { outDir: d, deletePages: '2', rotate: [{ page: 3, deg: 90 }] });
  assert.deepEqual(r.pages, [1, 3]);
  assert.equal(r.pageCount, 2);
  const doc = await cantooLoad(r.output);
  assert.equal(doc.getPage(0).getRotation().angle, 0);
  assert.equal(doc.getPage(1).getRotation().angle, 90);

  // 在已有 90° 旋转的页面上再转 90° → 180°
  const r2 = await organizePdf(r.output, { outDir: d, rotate: { 2: 90 } });
  const doc2 = await cantooLoad(r2.output);
  assert.equal(doc2.getPage(1).getRotation().angle, 180, '旋转应在页面现有 rotation 上累加');

  await assert.rejects(() => organizePdf(threePage, { outDir: d, rotate: { 1: 45 } }), (e) => e.code === 'INVALID_ROTATION');
  await assert.rejects(() => organizePdf(threePage, { outDir: d, deletePages: '1-3' }), (e) => e.code === 'PDF_EMPTY');
  await assert.rejects(() => organizePdf(threePage, { outDir: d, order: '4' }), (e) => e.code === 'INVALID_RANGE');
  await assert.rejects(() => organizePdf(threePage, { outDir: d, order: 'abc' }), (e) => e.code === 'INVALID_RANGE');
  await assert.rejects(() => organizePdf(threePage, { outDir: d, rotate: { 9: 90 } }), (e) => e.code === 'INVALID_RANGE');
});

/* ------------------------------ P10/P11 加密与解除 ------------------------------ */

test('encryptPdf / removePdfPassword：用户密码、所有者密码、错误密码、重复加密', async () => {
  const d = await outDir('crypt');
  const orig = await fsp.readFile(twoPage);
  await assert.rejects(() => encryptPdf(twoPage, { outDir: d }), (e) => e.code === 'PASSWORD_REQUIRED');
  const r = await encryptPdf(twoPage, {
    outDir: d,
    userPassword: 'user123',
    ownerPassword: 'owner456',
    permissions: { printing: 'highResolution', copying: false, modifying: false, annotating: false, fillingForms: true },
  });
  assert.equal(r.ok, true);
  assert.equal(r.encrypted, true);
  assert.equal(r.hasUserPassword, true);
  assert.equal(r.hasOwnerPassword, true);
  assert.equal(r.pageCount, 2);
  assert.equal(r.permissions.printing, 'highResolution');
  assert.equal(r.permissions.copying, false);
  assert.equal(path.basename(r.output), 'two-page-encrypted.pdf');
  const encBytes = await fsp.readFile(r.output);
  await assert.rejects(() => Cantoo.PDFDocument.load(encBytes, { updateMetadata: false }), '无密码不应能打开');
  await assert.rejects(() => Cantoo.PDFDocument.load(encBytes, { updateMetadata: false, password: '' }));
  await assert.rejects(() => Cantoo.PDFDocument.load(encBytes, { updateMetadata: false, password: 'wrong-pw' }));
  const d1 = await Cantoo.PDFDocument.load(encBytes, { updateMetadata: false, password: 'user123' });
  assert.equal(d1.getPageCount(), 2);
  const d2 = await Cantoo.PDFDocument.load(encBytes, { updateMetadata: false, password: 'owner456' });
  assert.equal(d2.getPageCount(), 2);

  // 其它工具读加密文件：无密码 → ENCRYPTED_PDF；带密码 → 正常
  await assert.rejects(() => extractPdfText(r.output, { outDir: d }), (e) => e.code === 'ENCRYPTED_PDF');
  const rt = await extractPdfText(r.output, { outDir: d, password: 'user123' });
  assert.match(await fsp.readFile(rt.output, 'utf8'), /Editable sample page 1/);
  const rw = await watermarkPdf(r.output, { outDir: d, password: 'user123', text: 'CONFIDENTIAL' });
  assert.equal(rw.ok, true);
  await assert.rejects(() => watermarkPdf(r.output, { outDir: d, text: 'CONFIDENTIAL' }), (e) => e.code === 'ENCRYPTED_PDF');

  // 解除密码：错误/缺失 → BAD_PASSWORD；正确 → 输出可无密码读取
  await assert.rejects(() => removePdfPassword(r.output, { outDir: d, password: 'nope' }), (e) => e.code === 'BAD_PASSWORD');
  await assert.rejects(() => removePdfPassword(r.output, { outDir: d }), (e) => e.code === 'BAD_PASSWORD');
  const rr = await removePdfPassword(r.output, { outDir: d, password: 'user123' });
  assert.equal(rr.ok, true);
  assert.equal(rr.wasEncrypted, true);
  assert.equal(rr.pageCount, 2);
  assert.equal(path.basename(rr.output), 'two-page-encrypted-unlocked.pdf');
  const clean = await PDFDocument.load(await fsp.readFile(rr.output));
  assert.equal(clean.getPageCount(), 2);
  const txt2 = await fsp.readFile((await extractPdfText(rr.output, { outDir: d })).output, 'utf8');
  assert.match(txt2, /Editable sample page 1/);
  assert.match(txt2, /Editable sample page 2/);

  // 已加密文件再次加密：需要源密码
  await assert.rejects(() => encryptPdf(r.output, { outDir: d, userPassword: 'newpass' }), (e) => e.code === 'ENCRYPTED_PDF');
  const re = await encryptPdf(r.output, { outDir: d, password: 'user123', userPassword: 'newpass', ownerPassword: 'newowner' });
  await assert.rejects(async () => Cantoo.PDFDocument.load(await fsp.readFile(re.output), { updateMetadata: false, password: 'user123' }));
  const reDoc = await Cantoo.PDFDocument.load(await fsp.readFile(re.output), { updateMetadata: false, password: 'newpass' });
  assert.equal(reDoc.getPageCount(), 2);

  // 仅所有者密码：无密码不可加载，但空密码（用户密码为空）可打开与解除
  const ro = await encryptPdf(twoPage, { outDir: d, ownerPassword: 'owner-only', permissions: { copying: false, printing: false } });
  assert.equal(ro.hasUserPassword, false);
  assert.equal(ro.hasOwnerPassword, true);
  await assert.rejects(async () => Cantoo.PDFDocument.load(await fsp.readFile(ro.output), { updateMetadata: false }));
  const emptied = await extractPdfText(ro.output, { outDir: d, password: '' });
  assert.match(await fsp.readFile(emptied.output, 'utf8'), /Editable sample page 2/);
  const roRemove = await removePdfPassword(ro.output, { outDir: d, password: '' });
  assert.equal(roRemove.wasEncrypted, true);
  const roClean = await PDFDocument.load(await fsp.readFile(roRemove.output));
  assert.equal(roClean.getPageCount(), 2);

  assert.ok(orig.equals(await fsp.readFile(twoPage)), '原文件不应被修改');
});

/* ------------------------------ P12 水印 ------------------------------ */

test('watermarkPdf：中文平铺水印（系统字体嵌入、文字可提取）、原文件不变', async () => {
  const d = await outDir('watermark');
  const orig = await fsp.readFile(twoPage);
  const r = await watermarkPdf(twoPage, { outDir: d, text: '机密 中文水印', fontSize: 40, opacity: 0.3, position: 'tile', rotation: -30, pages: '1-2' });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.deepEqual(r.pages, [1, 2]);
  assert.equal(path.basename(r.output), 'two-page-watermarked.pdf');
  assert.ok(r.font && /Arial Unicode|Heiti|Songti|Hiragino|PingFang|Noto Sans SC|NotoSansSC|Noto/.test(r.font), `应嵌入中文系统字体，实际：${r.font}`);
  const loaded = await cantooLoad(r.output);
  assert.equal(loaded.getPageCount(), 2);
  for (const pn of [1, 2]) {
    const txt = await pdfjsText(r.output, pn);
    assert.ok(txt.includes('机密'), `第 ${pn} 页水印文字应可提取，实际：${txt.slice(0, 140)}`);
    assert.ok(txt.includes('中文水印'), `第 ${pn} 页水印文字应可提取，实际：${txt.slice(0, 140)}`);
    assert.ok(txt.includes(`Editable sample page ${pn}`), '原有文字应保留');
  }
  assert.ok((await fsp.stat(r.output)).size > orig.length);
  assert.ok(orig.equals(await fsp.readFile(twoPage)), '原文件不应被修改');
});

test('watermarkPdf：英文水印位置（bottom-right）、图片水印、空内容/缺失图片报错', async () => {
  const d = await outDir('watermark2');
  const r2 = await watermarkPdf(twoPage, { outDir: d, text: 'CONFIDENTIAL', position: 'bottom-right', fontSize: 14, rotation: 0 });
  assert.equal(r2.ok, true);
  assert.equal(r2.font, 'Helvetica');
  const v = await pdfjsItems(r2.output, 1);
  const txt = v.items.map((i) => i.str).join('');
  assert.ok(txt.includes('CONFIDENTIAL'));
  const wm = v.items.filter((it) => it.str.includes('CONFIDENTIAL'));
  assert.ok(wm.length >= 1, '应能定位水印文字项');
  const right = Math.max(...wm.map((it) => it.transform[4] + it.width));
  const expectedRight = v.viewport.width - Math.min(v.viewport.width, v.viewport.height) * 0.06;
  assert.ok(Math.abs(right - expectedRight) < 2.5, `水印右边缘应距页边 6%，期望 ${expectedRight}，实际 ${right}`);
  assert.ok(wm[0].transform[5] < 60, `水印应在页面底部，baseline=${wm[0].transform[5]}`);
  // 只在第 1 页加水印时第 2 页不应出现水印
  const r21 = await watermarkPdf(twoPage, { outDir: d, text: 'ONLYPAGE1', position: 'center', pages: '1', rotation: 0 });
  assert.equal(r21.pageCount, 1);
  assert.ok((await pdfjsText(r21.output, 1)).includes('ONLYPAGE1'));
  assert.ok(!(await pdfjsText(r21.output, 2)).includes('ONLYPAGE1'));

  // 图片水印（无文字）
  const r3 = await watermarkPdf(twoPage, { outDir: d, imagePath: sigPng, position: 'center', opacity: 0.5 });
  assert.equal(r3.ok, true);
  assert.equal(r3.font, null);
  const doc3 = await cantooLoad(r3.output);
  assert.equal(doc3.getPageCount(), 2);
  assert.ok((await fsp.stat(r3.output)).size > (await fsp.stat(twoPage)).size);

  await assert.rejects(() => watermarkPdf(twoPage, { outDir: d, text: '' }), (e) => e.code === 'INVALID_INPUT');
  await assert.rejects(() => watermarkPdf(twoPage, { outDir: d, text: '   ' }), (e) => e.code === 'INVALID_INPUT');
  await assert.rejects(() => watermarkPdf(twoPage, { outDir: d, imagePath: path.join(TMP, 'no-such.png') }), (e) => e.code === 'FILE_NOT_FOUND');
});

/* ------------------------------ P13 页码 ------------------------------ */

test('addPageNumbers：第n页（start=3、中文居中）、n/N、Page n、top-right 与选页', async () => {
  const d = await outDir('pagenum');
  const r = await addPageNumbers(twoPage, { outDir: d, start: 3, format: '第n页', position: 'bottom-center', margin: 24, fontSize: 12 });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.equal(r.totalPages, 2);
  assert.deepEqual(r.pagesDrawn, [1, 2]);
  assert.equal(r.start, 3);
  assert.equal(path.basename(r.output), 'two-page-numbered.pdf');
  assert.ok(r.font && r.font !== 'Helvetica', `中文页码应嵌入系统字体，实际：${r.font}`);
  const v1 = await pdfjsItems(r.output, 1);
  const v2 = await pdfjsItems(r.output, 2);
  const a1 = v1.items.map((i) => i.str).join('');
  const a2 = v2.items.map((i) => i.str).join('');
  assert.ok(a1.includes('第3页'), `第 1 页应标「第3页」，实际：${a1}`);
  assert.ok(!a1.includes('第4页'));
  assert.ok(a2.includes('第4页'), `第 2 页应标「第4页」，实际：${a2}`);
  assert.ok(!a2.includes('第3页'));
  const wm = v1.items.filter((it) => it.str.includes('第3页'));
  assert.ok(wm.length >= 1);
  const left = Math.min(...wm.map((it) => it.transform[4]));
  const right = Math.max(...wm.map((it) => it.transform[4] + it.width));
  assert.ok(Math.abs((left + right) / 2 - v1.viewport.width / 2) < 2.5, `应在水平方向居中：left=${left} right=${right}`);
  const baseY = Math.min(...wm.map((it) => it.transform[5]));
  assert.ok(baseY > 5 && baseY < 40, `应在页面底部，baseline=${baseY}`);
  // 原始内容仍在
  assert.ok(a1.includes('Editable sample page 1'));

  // n/N 默认 start=1
  const r2 = await addPageNumbers(twoPage, { outDir: d, format: 'n/N' });
  assert.ok((await pdfjsText(r2.output, 1)).includes('1/2'));
  assert.ok((await pdfjsText(r2.output, 2)).includes('2/2'));

  // Page n 右上角、仅第 2 页
  const r3 = await addPageNumbers(twoPage, { outDir: d, format: 'Page n', position: 'top-right', pages: '2', start: 2 });
  assert.equal(r3.pageCount, 1);
  assert.deepEqual(r3.pagesDrawn, [2]);
  assert.equal(r3.font, 'Helvetica');
  const v3 = await pdfjsItems(r3.output, 2);
  const t3 = v3.items.map((i) => i.str).join('');
  assert.ok(t3.includes('Page 2'));
  const wm3 = v3.items.filter((it) => it.str.includes('Page 2'));
  const right3 = Math.max(...wm3.map((it) => it.transform[4] + it.width));
  assert.ok(Math.abs(right3 - (v3.viewport.width - 24)) < 2.5, `右上角页码右边缘应为页宽-24：${right3}`);
  const topY = Math.max(...wm3.map((it) => it.transform[5]));
  assert.ok(topY > v3.viewport.height - 60, `应在页面顶部：baseline=${topY}`);
  // 第 1 页不应有 Page 1 页码
  assert.ok(!(await pdfjsText(r3.output, 1)).includes('Page 1'));
  // 未选中的页码不应出现
  assert.ok(!t3.includes('Page 1') || t3.includes('Page 2'));

  // 格式回退：未知格式按模板原样输出，不崩
  const r4 = await addPageNumbers(twoPage, { outDir: d, format: 'NO_SUCH_ptr', pages: '1' });
  assert.equal(r4.ok, true);
  const t4 = await pdfjsText(r4.output, 1);
  assert.ok(t4.length > 0);
});

/* ------------------------------ P14 元数据 ------------------------------ */

test('editPdfMetadata：设置标题/作者/主题/关键词/创建者/生产者，读回一致', async () => {
  const d = await outDir('metadata');
  const orig = await cantooLoad(twoPage);
  assert.equal(orig.getTitle(), 'Old title');
  assert.equal(orig.getAuthor(), 'Old author');
  const r = await editPdfMetadata(twoPage, {
    outDir: d,
    title: '季度报告 · 2024',
    author: '张三',
    subject: 'PDF 元数据测试',
    keywords: ['指间轻转', 'PDF', 'metadata'],
    creator: 'Doc Creator v1',
    producer: 'Producer 指间轻转',
  });
  assert.equal(r.ok, true);
  assert.equal(path.basename(r.output), 'two-page-metadata.pdf');
  assert.equal(r.metadata.title, '季度报告 · 2024');
  assert.equal(r.metadata.author, '张三');
  assert.equal(r.metadata.subject, 'PDF 元数据测试');
  assert.equal(r.metadata.keywords, '指间轻转 PDF metadata');
  assert.equal(r.metadata.creator, 'Doc Creator v1');
  assert.equal(r.metadata.producer, 'Producer 指间轻转');
  assert.deepEqual(Object.keys(r.applied).sort(), ['author', 'creator', 'keywords', 'producer', 'subject', 'title']);
  const loaded = await cantooLoad(r.output);
  assert.equal(loaded.getTitle(), '季度报告 · 2024');
  assert.equal(loaded.getAuthor(), '张三');
  assert.equal(loaded.getSubject(), 'PDF 元数据测试');
  assert.equal(loaded.getKeywords(), '指间轻转 PDF metadata');
  assert.equal(loaded.getCreator(), 'Doc Creator v1');
  assert.equal(loaded.getProducer(), 'Producer 指间轻转');
  assert.equal(loaded.getPageCount(), 2);
  // 空值：显式设为空字符串
  const r2 = await editPdfMetadata(twoPage, { outDir: d, title: 'Only title', author: '' });
  assert.equal(r2.metadata.title, 'Only title');
  assert.equal(r2.metadata.author, '');
  const loaded2 = await cantooLoad(r2.output);
  assert.equal(loaded2.getTitle(), 'Only title');
  assert.ok(!loaded2.getAuthor(), 'author 显式置空后应读回空');
  // 只改一个字段时其余字段保持原值
  assert.equal(loaded2.getSubject() ?? '', '');
  // 原文件不变
  const still = await cantooLoad(twoPage);
  assert.equal(still.getTitle(), 'Old title');
});

/* ------------------------------ P15 修复 ------------------------------ */

test('repairPdf：可恢复的损坏（startxref 偏移错误）重写成功；截断/非 PDF 抛 PDF_CORRUPT', async () => {
  const d = await outDir('repair');
  const bytes = Buffer.from(await fsp.readFile(twoPage));
  // 1) 正常文件也能重写
  const ok = await repairPdf(twoPage, { outDir: d });
  assert.equal(ok.ok, true);
  assert.equal(ok.pageCount, 2);
  assert.equal(path.basename(ok.output), 'two-page-repaired.pdf');
  const loaded = await PDFDocument.load(await fsp.readFile(ok.output));
  assert.equal(loaded.getPageCount(), 2);
  assert.equal(ok.originalBytes, bytes.length);
  assert.ok(ok.size > 0);
  // 2) startxref 指向错误偏移：pdf-lib 可容错重写
  const raw = bytes.toString('latin1');
  const badXref = raw.replace(/startxref\s+(\d+)\s+%%EOF\s*$/, 'startxref\n999999\n%%EOF\n');
  assert.notEqual(badXref, raw, '夹具篡改必须生效');
  const badXrefFile = path.join(TMP, 'bad-xref.pdf');
  await fsp.writeFile(badXrefFile, Buffer.from(badXref, 'latin1'));
  const r2 = await repairPdf(badXrefFile, { outDir: d });
  assert.equal(r2.ok, true);
  assert.equal(r2.pageCount, 2);
  const loaded2 = await PDFDocument.load(await fsp.readFile(r2.output));
  assert.equal(loaded2.getPageCount(), 2);
  const txt = await pdfjsText(r2.output, 1);
  assert.ok(txt.includes('Editable sample page 1'));
  // 3) 尾部附加垃圾字节也可重写
  const tailFile = path.join(TMP, 'tail-garbage.pdf');
  await fsp.writeFile(tailFile, Buffer.concat([bytes, Buffer.from('\nGARBAGE TRAILING DATA 0123456789\n')]));
  const r3 = await repairPdf(tailFile, { outDir: d });
  assert.equal(r3.ok, true);
  assert.equal((await PDFDocument.load(await fsp.readFile(r3.output))).getPageCount(), 2);
  // 4) 截断文件无法修复 → PDF_CORRUPT
  const cutFile = path.join(TMP, 'truncated.pdf');
  await fsp.writeFile(cutFile, bytes.subarray(0, bytes.length - 40));
  await assert.rejects(() => repairPdf(cutFile, { outDir: d }), (e) => e.code === 'PDF_CORRUPT');
  // 5) 非 PDF 内容 → PDF_CORRUPT
  const junk = path.join(TMP, 'junk.pdf');
  await fsp.writeFile(junk, 'not a pdf at all');
  await assert.rejects(() => repairPdf(junk, { outDir: d }), (e) => e.code === 'PDF_CORRUPT');
  // 6) 修复不修改原文件
  assert.ok(bytes.equals(await fsp.readFile(twoPage)));
});

/* ------------------------------ P16 表单 ------------------------------ */

test('listPdfFormFields：读出 6 个字段的类型、选项、初始值', async () => {
  const r = await listPdfFormFields(formPdf);
  assert.equal(r.ok, true);
  assert.equal(r.count, 6);
  const by = Object.fromEntries(r.fields.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(by).sort(), ['agree', 'color', 'fullName', 'multi', 'note', 'size']);
  assert.equal(by.fullName.type, 'text');
  assert.equal(by.fullName.value, '');
  assert.equal(by.note.type, 'text');
  assert.equal(by.agree.type, 'checkbox');
  assert.equal(by.agree.checked, false);
  assert.equal(by.agree.value, false);
  assert.equal(by.color.type, 'dropdown');
  assert.deepEqual(by.color.options, ['red', 'blue', 'green']);
  assert.equal(by.color.value, '');
  assert.equal(by.size.type, 'radio');
  assert.deepEqual(by.size.options, ['S', 'M']);
  assert.equal(by.multi.type, 'optionlist');
  assert.deepEqual(by.multi.options, ['a', 'b', 'c']);
  assert.equal(by.multi.multiSelect, true);
  assert.deepEqual(by.multi.value, []);
  for (const f of r.fields) assert.equal(f.readOnly, false);
  // 普通 PDF 没有表单
  const none = await listPdfFormFields(twoPage);
  assert.equal(none.ok, true);
  assert.equal(none.count, 0);
  assert.deepEqual(none.fields, []);
});

test('fillPdfForm：文本（含中文）、复选框、下拉、单选、多选列表填充并校验外观', async () => {
  const d = await outDir('form');
  const orig = await fsp.readFile(formPdf);
  const r = await fillPdfForm(formPdf, {
    outDir: d,
    fields: { fullName: '张三 Zhang', note: 'Hello 你好', agree: true, color: 'blue', size: 'M', multi: ['a', 'c'] },
    flatten: false,
  });
  assert.equal(r.ok, true);
  assert.equal(r.filledCount, 6);
  assert.equal(r.failedCount, 0);
  assert.equal(r.flattened, false);
  assert.equal(path.basename(r.output), 'form-filled.pdf');
  assert.ok(r.items.every((i) => i.ok), JSON.stringify(r.items));
  assert.ok(orig.equals(await fsp.readFile(formPdf)), '原文件不应被修改');
  const doc = await cantooLoad(r.output);
  const form = doc.getForm();
  assert.equal(form.getTextField('fullName').getText(), '张三 Zhang');
  assert.equal(form.getTextField('note').getText(), 'Hello 你好');
  assert.equal(form.getCheckBox('agree').isChecked(), true);
  assert.deepEqual(form.getDropdown('color').getSelected(), ['blue']);
  assert.equal(form.getRadioGroup('size').getSelected(), 'M');
  assert.deepEqual(form.getOptionList('multi').getSelected(), ['a', 'c']);
  // 列表 / 选项回读
  const list = await listPdfFormFields(r.output);
  const by = Object.fromEntries(list.fields.map((f) => [f.name, f]));
  assert.equal(by.fullName.value, '张三 Zhang');
  assert.equal(by.agree.checked, true);
  assert.equal(by.color.value, 'blue');
  assert.equal(by.size.value, 'M');
  assert.deepEqual(by.multi.value, ['a', 'c']);
  // 未展平时 pdfjs getTextContent 只提取页面内容流、不提取 Widget 外观流，
  // 所以这里用渲染像素验证中文确实画进了 fullName 字段区域（用户坐标 x 40..240、y 500..522）。
  const img = await renderPixels(r.output, 1, 2);
  let dark = 0;
  for (let y = 150; y < 190; y += 1) {
    for (let x = 84; x < 476; x += 1) {
      const i = (y * img.width + x) * 4;
      if (img.data[i] < 120 && img.data[i + 1] < 120 && img.data[i + 2] < 120) dark += 1;
    }
  }
  assert.ok(dark > 700, `中文文本应绘制进 fullName 字段区域（暗像素 ${dark}，未填写时约 392）`);
});

test('fillPdfForm：字符串/数组入参、flatten 展平、部分失败、全失败与非法值', async () => {
  const d = await outDir('form2');
  // 字符串 textarea 入参（值内的 '=' 保留）
  const r = await fillPdfForm(formPdf, {
    outDir: d,
    fields: 'fullName=李四=test\nagree=yes\ncolor=green\nnote=Line one\nmulti=a',
    flatten: true,
  });
  assert.equal(r.ok, true);
  assert.equal(r.flattened, true);
  assert.equal(r.filledCount, 5);
  assert.equal(r.failedCount, 0);
  assert.ok(r.items.every((i) => i.ok), JSON.stringify(r.items));
  assert.equal(r.items.find((i) => i.field === 'fullName').ok, true);
  const list = await listPdfFormFields(r.output);
  assert.equal(list.count, 0, 'flatten 后不应再有表单字段');
  const fdoc = await cantooLoad(r.output);
  assert.equal(fdoc.getForm().getFields().length, 0, 'flatten 后 AcroForm 字段应清空');
  const txt = await pdfjsText(r.output, 1);
  assert.ok(txt.includes('李四=test'), `展平后的字段文本应留在页面上，实际：${txt.slice(0, 300)}`);
  assert.ok(txt.includes('Line one'));

  // 数组入参 [{name,value}] + 部分失败仍输出
  const r2 = await fillPdfForm(formPdf, {
    outDir: d,
    fields: [{ name: 'fullName', value: '王五' }, { name: 'noSuchField', value: 'x' }],
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.filledCount, 1);
  assert.equal(r2.failedCount, 1);
  const nf = r2.items.find((i) => i.field === 'noSuchField');
  assert.equal(nf.ok, false);
  assert.equal(nf.code, 'FIELD_NOT_FOUND');
  assert.equal((await cantooLoad(r2.output)).getForm().getTextField('fullName').getText(), '王五');

  // 非法下拉选项：部分失败
  const r3 = await fillPdfForm(formPdf, { outDir: d, fields: { fullName: '赵六', color: 'purple' } });
  assert.equal(r3.ok, true);
  assert.equal(r3.filledCount, 1);
  const badColor = r3.items.find((i) => i.field === 'color');
  assert.equal(badColor.ok, false);
  assert.ok(badColor.code);
  // 全部失败 → 抛错（错误码取首个失败项）
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: { noSuchField: 'x' } }), (e) => e.code === 'FIELD_NOT_FOUND');
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: { color: 'purple' } }), (e) => /FIELD_FAILED|INVALID_VALUE/.test(e.code));
  // 空字段 / 无表单
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: {} }), (e) => e.code === 'NO_FIELDS');
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: '' }), (e) => e.code === 'NO_FIELDS');
  await assert.rejects(() => fillPdfForm(twoPage, { outDir: d, fields: { fullName: 'x' } }), (e) => e.code === 'NO_FIELDS');
  // 无 '=' 的行
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: 'no-equals-sign' }), (e) => e.code === 'INVALID_INPUT');
});

/* ------------------------------ P17 批注与签名 ------------------------------ */

test('annotatePdf：高亮、中文多行批注、ASCII 批注、签名图片，输出可加载且原文件不变', async () => {
  const d = await outDir('annotate');
  const orig = await fsp.readFile(twoPage);
  const r = await annotatePdf(twoPage, {
    outDir: d,
    highlights: [
      { page: 1, x: 0.1, y: 0.08, w: 0.5, h: 0.06, color: '#ffe600', opacity: 0.5 },
      { page: 2, x: 0.2, y: 0.2, w: 0.3, h: 0.1, color: 'yellow' },
    ],
    notes: [
      { page: 1, x: 0.1, y: 0.3, text: '已阅，同意。\n请于周五前回复。', color: '#c0392b', fontSize: 14 },
      { page: 2, x: 0.1, y: 0.5, text: 'ASCII note', fontSize: 12 },
    ],
    signatureImage: { path: sigPng, page: 1, x: 0.6, y: 0.8, w: 0.25 },
  });
  assert.equal(r.ok, true);
  assert.equal(r.pageCount, 2);
  assert.equal(r.items.length, 5);
  assert.deepEqual(r.items.map((i) => i.type), ['highlight', 'highlight', 'note', 'note', 'signature']);
  assert.ok(r.items.every((i) => i.ok), JSON.stringify(r.items));
  assert.equal(path.basename(r.output), 'two-page-annotated.pdf');
  const loaded = await cantooLoad(r.output);
  assert.equal(loaded.getPageCount(), 2);
  const t1 = await pdfjsText(r.output, 1);
  assert.ok(t1.includes('Editable sample page 1'), '原有文字应保留');
  assert.ok(t1.includes('已阅，同意。'), `中文批注应可提取，实际：${t1.slice(0, 240)}`);
  assert.ok(t1.includes('请于周五前回复'), `第二行批注应可提取，实际：${t1.slice(0, 300)}`);
  const t2 = await pdfjsText(r.output, 2);
  assert.ok(t2.includes('ASCII note'));
  assert.ok((await fsp.stat(r.output)).size > orig.length, '加入图片后文件应更大');
  assert.ok(orig.equals(await fsp.readFile(twoPage)), '原文件不应被修改');
});

test('annotatePdf：字符串批注保留逗号；部分失败仍输出有效条目；全失败抛错', async () => {
  const d = await outDir('annotate2');
  // 字符串 notes：页,x,y,文字（只在第 3 个逗号处分割，后续逗号保留）
  const r = await annotatePdf(twoPage, {
    outDir: d,
    notes: '1,0.1,0.1,已阅,同意,请回复\n2,0.2,0.2,Second note, with comma',
  });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2);
  assert.ok(r.items.every((i) => i.ok));
  const t1 = await pdfjsText(r.output, 1);
  assert.ok(t1.includes('已阅,同意,请回复'), `批注文字内的逗号应保留，实际：${t1.slice(0, 200)}`);
  assert.ok((await pdfjsText(r.output, 2)).includes('Second note, with comma'));

  // 部分失败：好高亮 + 坏批注行 + 不存在的签名图 → 仍输出带好高亮的 PDF
  const r2 = await annotatePdf(twoPage, {
    outDir: d,
    highlights: [{ page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.05 }],
    notes: 'bad-line',
    signatureImage: path.join(TMP, 'nope.png'),
  });
  assert.equal(r2.ok, true);
  const bad = r2.items.filter((i) => !i.ok);
  assert.equal(bad.length, 2);
  const codes = bad.map((i) => i.code);
  assert.ok(codes.includes('INVALID_NOTE'), JSON.stringify(bad));
  assert.ok(codes.includes('FILE_NOT_FOUND'), JSON.stringify(bad));
  assert.ok(r2.items.some((i) => i.ok && i.type === 'highlight'));
  assert.ok(fs.existsSync(r2.output));

  // 各种全失败
  await assert.rejects(() => annotatePdf(twoPage, { outDir: d, notes: 'bad-line' }), (e) => e.code === 'INVALID_NOTE');
  await assert.rejects(() => annotatePdf(twoPage, { outDir: d, highlights: [{ page: 99, x: 0.1, y: 0.1, w: 0.2, h: 0.1 }] }), (e) => e.code === 'INVALID_RANGE');
  await assert.rejects(() => annotatePdf(twoPage, { outDir: d, highlights: [{ page: 1, x: 2, y: 0.1, w: 0.2, h: 0.1 }] }), (e) => e.code === 'INVALID_INPUT');
  await assert.rejects(() => annotatePdf(twoPage, { outDir: d, highlights: [{ page: 1, x: 0.1, y: 0.1, w: 0, h: 0.1 }] }), (e) => e.code === 'INVALID_INPUT');
  await assert.rejects(() => annotatePdf(twoPage, { outDir: d }), (e) => e.code === 'INVALID_INPUT');
  await assert.rejects(() => annotatePdf(twoPage, { outDir: d, notes: '1,0.1,0.1,   ' }), (e) => e.code === 'INVALID_INPUT');
});

test('annotatePdf：旋转 90° 页面上高亮按视觉坐标（左上原点 0-1 归一化）落在正确位置', async () => {
  const d = await outDir('annotate2-rot');
  // order [2,1]，原第 2 页旋转 90° → 输出第 1 页视觉尺寸 595x420
  const ro = await organizePdf(twoPage, { outDir: d, order: [2, 1], rotate: { 2: 90 }, filename: 'rot90' });
  const ra = await annotatePdf(ro.output, {
    outDir: d,
    highlights: [{ page: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.1, color: '#ffff00', opacity: 0.5 }],
  });
  assert.equal(ra.ok, true);
  const px = await renderPixels(ra.output, 1, 1);
  assert.equal(px.width, 595, '旋转 90° 后视觉宽度应为 595');
  assert.equal(px.height, 420, '旋转 90° 后视觉高度应为 420');
  const at = (x, y) => {
    const i = (y * px.width + x) * 4;
    return [px.data[i], px.data[i + 1], px.data[i + 2]];
  };
  // 视觉区域：x∈[59.5,238]，y∈[42,84]（左上原点）；中心 (150,62)
  const center = at(150, 63);
  assert.ok(center[0] > 230 && center[1] > 230 && center[2] < 190, `高亮区域应偏黄，实际 rgb=${center}`);
  const before = at(150, 20); // 高亮上方
  assert.ok(before[0] > 245 && before[1] > 245 && before[2] > 245, `高亮外应为白色，实际 rgb=${before}`);
  const outside = at(500, 350);
  assert.ok(outside[0] > 245 && outside[1] > 245 && outside[2] > 245, `页面空白处应为白色，实际 rgb=${outside}`);
});

/* ------------------------------ 通用错误 / 取消 / 进度 ------------------------------ */

test('错误与边界：坏文件统一 PDF_CORRUPT、缺文件、不支持类型、页码越界', async () => {
  const d = await outDir('errors');
  const bad = path.join(TMP, 'bad.pdf');
  await fsp.writeFile(bad, 'this is definitely not a pdf');
  const cases = [
    ['extractPdfText', () => extractPdfText(bad, { outDir: d })],
    ['extractPdfImages', () => extractPdfImages(bad, { outDir: d })],
    ['pdfToExcel', () => pdfToExcel(bad, { outDir: d })],
    ['pdfToPpt', () => pdfToPpt(bad, { outDir: d })],
    ['organizePdf', () => organizePdf(bad, { outDir: d })],
    ['encryptPdf', () => encryptPdf(bad, { outDir: d, userPassword: 'x' })],
    ['removePdfPassword', () => removePdfPassword(bad, { outDir: d })],
    ['watermarkPdf', () => watermarkPdf(bad, { outDir: d, text: 'x' })],
    ['addPageNumbers', () => addPageNumbers(bad, { outDir: d })],
    ['editPdfMetadata', () => editPdfMetadata(bad, { outDir: d, title: 'x' })],
    ['repairPdf', () => repairPdf(bad, { outDir: d })],
    ['listPdfFormFields', () => listPdfFormFields(bad)],
    ['fillPdfForm', () => fillPdfForm(bad, { outDir: d, fields: { a: 'b' } })],
    ['annotatePdf', () => annotatePdf(bad, { outDir: d, notes: '1,0.1,0.1,x' })],
  ];
  for (const [name, fn] of cases) {
    await assert.rejects(fn, (e) => {
      assert.equal(e.code, 'PDF_CORRUPT', `${name} 对坏文件应抛 PDF_CORRUPT，实际 code=${e.code} message=${e.message}`);
      return true;
    });
  }
  await assert.rejects(() => extractPdfText(path.join(TMP, 'missing.pdf'), { outDir: d }), (e) => e.code === 'FILE_NOT_FOUND');
  await assert.rejects(() => extractPdfText(twoPage, { outDir: d, pages: '3' }), (e) => e.code === 'INVALID_RANGE');
  await assert.rejects(() => extractPdfText(twoPage, { outDir: d, pages: '1-5' }), (e) => e.code === 'INVALID_RANGE');

  const txtFile = path.join(TMP, 'not-pdf.txt');
  await fsp.writeFile(txtFile, 'hello');
  await assert.rejects(() => extractPdfText(txtFile, { outDir: d }), (e) => e.code === 'UNSUPPORTED_FILE');
});

test('取消与进度：opts.signal / opts.isCancelled 抛 CANCELLED；onProgress 逐页回调', async () => {
  const d = await outDir('cancel');
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => pdfToExcel(twoPage, { outDir: d, signal: ac.signal }), (e) => e.code === 'CANCELLED');
  await assert.rejects(() => pdfToPpt(twoPage, { outDir: d, signal: AbortSignal.abort() }), (e) => e.code === 'CANCELLED');
  await assert.rejects(() => extractPdfText(twoPage, { outDir: d, isCancelled: () => true }), (e) => e.code === 'CANCELLED');
  await assert.rejects(() => extractPdfImages(twoPage, { outDir: d, signal: AbortSignal.abort() }), (e) => e.code === 'CANCELLED');
  await assert.rejects(() => addPageNumbers(twoPage, { outDir: d, signal: AbortSignal.abort() }), (e) => e.code === 'CANCELLED');
  assert.equal(d, path.join(OUT, 'cancel'));

  const prog = [];
  const r = await pdfToExcel(twoPage, { outDir: d, mode: 'text', onProgress: (p) => prog.push({ ...p }) });
  assert.equal(r.ok, true);
  assert.equal(prog.length, 2);
  assert.deepEqual(prog.map((p) => p.current), [1, 2]);
  assert.deepEqual(prog.map((p) => p.total), [2, 2]);
  assert.ok(prog.every((p) => typeof p.label === 'string' && p.label.length > 0));
});
