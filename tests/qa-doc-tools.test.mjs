// 指间轻转 · PDF 转 Word 与 Office 无损压缩测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { pdfToWord, compressOffice } from '../src/core/doc-tools.mjs';
import { expandInputs, baseOutDir } from '../src/core/inputs.mjs';

async function makeTextPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i += 1) {
    const p = doc.addPage([420, 595]);
    p.drawText(`Editable sample page ${i}`, { x: 40, y: 520, size: 20, font });
    p.drawText('Second line of body text for testing paragraphs.', { x: 40, y: 490, size: 12, font });
  }
  await fsp.writeFile(file, await doc.save());
}
async function makeImagePdf(file) {
  const png = await sharp({ create: { width: 200, height: 120, channels: 3, background: '#2e8b7a' } }).png().toBuffer();
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(png);
  const p = doc.addPage([300, 220]);
  p.drawImage(img, { x: 20, y: 20, width: 200, height: 120 });
  await fsp.writeFile(file, await doc.save());
}
async function makeOoxml(file, part, extra) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  zip.file(part, extra || '<root>' + 'hello'.repeat(300) + '</root>');
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  await fsp.writeFile(file, buf);
  return buf;
}
test('pdfToWord：文字 PDF 输出可编辑 docx，含文本', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-doc-'));
  const pdf = path.join(dir, 'sample.pdf');
  await makeTextPdf(pdf);
  const res = await pdfToWord(pdf, { outDir: path.join(dir, 'out'), mode: 'editable' });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'editable');
  assert.equal(res.outputType, 'docx');
  assert.equal(res.pages, 2);
  assert.equal(res.textPages, 2);
  const buf = await fsp.readFile(res.output);
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /Editable sample page 1/);
  assert.match(xml, /Second line of body text/);
  assert.ok(buf.length > 1000);
});
test('pdfToWord：默认保留原版式，按原页面尺寸逐页嵌入高清图片', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-doc-'));
  const pdf = path.join(dir, 'sample.pdf');
  await makeTextPdf(pdf);
  const res = await pdfToWord(pdf, { outDir: path.join(dir, 'out') });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'layout');
  assert.equal(res.pages, 2);
  assert.equal(res.imagePages, 2);
  assert.equal(res.textPages, 0);
  assert.equal(res.warnings.length, 0);
  const buf = await fsp.readFile(res.output);
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /<w:drawing/);
  assert.equal((xml.match(/<w:drawing/g) || []).length >= 2, true);
  assert.match(xml, /w:pgSz w:w="8400" w:h="11900"/);
  const media = Object.keys(zip.files).filter((n) => n.startsWith('word/media/'));
  assert.equal(media.length, 2);
});
test('pdfToWord：经典扫描页按图片保留并给出警告', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-doc-'));
  const pdf = path.join(dir, 'scan.pdf');
  await makeImagePdf(pdf);
  const res = await pdfToWord(pdf, { outDir: path.join(dir, 'out'), mode: 'editable' });
  assert.equal(res.imagePages, 1);
  assert.equal(res.textPages, 0);
  assert.ok(res.warnings.some((w) => w.code === 'IMAGE_ONLY_PAGE' && w.page === 1));
  const zip = await JSZip.loadAsync(await fsp.readFile(res.output));
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /<w:drawing/);
});
for (const kind of ['docx', 'pptx', 'xlsx']) {
  test(`compressOffice：${kind} 无损且不改内容`, async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-office-'));
    const part = kind === 'docx' ? 'word/document.xml' : kind === 'pptx' ? 'ppt/presentation.xml' : 'xl/workbook.xml';
    const file = path.join(dir, `a.${kind}`);
    const content = '<root>' + 'office-content-'.repeat(2000) + '</root>';
    await makeOoxml(file, part, content);
    const res = await compressOffice([file], { kind, outDir: path.join(dir, 'out') });
    assert.equal(res.okCount, 1);
    const item = res.items[0];
    assert.equal(item.ok, true);
    const outZip = await JSZip.loadAsync(await fsp.readFile(item.output));
    const outContent = await outZip.file(part).async('string');
    assert.equal(outContent, content);
    assert.ok(item.newBytes <= item.originalBytes);
  });
}
test('compressOffice：损坏文件逐条报错不中断', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-office-'));
  const bad = path.join(dir, 'bad.docx'); await fsp.writeFile(bad, 'not zip');
  const good = path.join(dir, 'good.docx'); await makeOoxml(good, 'word/document.xml');
  const res = await compressOffice([bad, good], { kind: 'docx', outDir: path.join(dir, 'out') });
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].ok, false);
  assert.equal(res.items[0].code, 'OFFICE_CORRUPT');
  assert.equal(res.items[1].ok, true);
});
test('expandInputs 支持 officeExts 与文件夹递归', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-input-'));
  const sub = path.join(dir, 'sub'); await fsp.mkdir(sub);
  await fsp.writeFile(path.join(dir, 'a.docx'), 'x');
  await fsp.writeFile(path.join(sub, 'b.docx'), 'x');
  await fsp.writeFile(path.join(dir, 'no.txt'), 'x');
  const files = await expandInputs([dir], false, false, { officeExts: ['.docx'] });
  assert.equal(files.length, 2);
  assert.ok(files.every((f) => f.endsWith('.docx')));
});
test('输出默认目录为中英文新名', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-out-'));
  const f = path.join(dir, 'x.pdf'); await fsp.writeFile(f, 'x');
  const zh = await baseOutDir({}, [f], 'zh-CN');
  const en = await baseOutDir({}, [f], 'en-US');
  assert.equal(path.basename(zh), '指间轻转输出');
  assert.equal(path.basename(en), 'Zhijian Qingzhuan Output');
});
