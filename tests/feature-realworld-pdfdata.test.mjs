// 指间轻转 · 真实场景验收：PDF 数据正确性（G2：A1 生僻字 / A4 元数据与加密 / D4 页码）
// 每条断言对应第二轮优化任务拆解 G2.1–G2.5 与核对报告 reviewer-1 A1、reviewer-2 A4、reviewer-4 D4。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  fillPdfForm,
  encryptPdf,
  editPdfMetadata,
  addPageNumbers,
} from '../src/core/pdf-extra.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');
const { PDFDocument, PDFName, PDFRawStream, PDFDict } = Cantoo;

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-realworld-pdfdata-'));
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

// 模拟 Word 导出：Info 与 XMP 同时携带 Administrator / 电脑名（reviewer-2 A4 的样本形态）。
const OLD_XMP = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
<dc:creator><rdf:Seq><rdf:li>Administrator</rdf:li></rdf:Seq></dc:creator>
<pdf:Producer>Microsoft Word 2016 - DESKTOP-K7Q2N9B</pdf:Producer>
<xmp:CreatorTool>Microsoft Word 2016</xmp:CreatorTool>
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;

async function makeThreePage(file, { withXmp = false } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(Cantoo.StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i += 1) {
    const p = doc.addPage([420, 595]);
    p.drawText(`Editable sample page ${i}`, { x: 40, y: 520, size: 20, font });
  }
  doc.setTitle('Old title');
  doc.setAuthor('Old author');
  doc.setSubject('Old subject');
  doc.setKeywords(['oldkey1', 'oldkey2']);
  doc.setCreator('Old creator');
  doc.setProducer('Old producer');
  if (withXmp) {
    const stream = PDFRawStream.of(PDFDict.withContext(doc.context), new Uint8Array(Buffer.from(OLD_XMP, 'utf8')));
    const ref = doc.context.register(stream);
    doc.catalog.set(PDFName.of('Metadata'), ref);
  }
  await fsp.writeFile(file, await doc.save({ useObjectStreams: false }));
  return file;
}

async function makeFormPdf(file) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([420, 595]);
  const form = doc.getForm();
  const name = form.createTextField('fullName');
  name.addToPage(page, { x: 40, y: 500, width: 240, height: 24 });
  const note = form.createTextField('note');
  note.addToPage(page, { x: 40, y: 450, width: 240, height: 24 });
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function cantooLoad(file, opts = {}) {
  return PDFDocument.load(await fsp.readFile(file), { updateMetadata: false, ...opts });
}

async function openPdfjs(file, password) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(await fsp.readFile(file)),
    verbosity: 0,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
    ...(password ? { password } : {}),
  });
  return task;
}

async function pdfjsText(file, pageNo, password) {
  const task = await openPdfjs(file, password);
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(pageNo);
    const tc = await page.getTextContent();
    return tc.items.map((it) => it.str).join('');
  } finally {
    await task.destroy();
  }
}

async function pdfjsInfo(file, password) {
  const task = await openPdfjs(file, password);
  try {
    const pdf = await task.promise;
    const md = await pdf.getMetadata();
    return md.info || {};
  } finally {
    await task.destroy();
  }
}

/* ------------------------------ G2.1 + G2.5 生僻字字体覆盖 ------------------------------ */

test('fillPdfForm：生僻字按字体覆盖校验——可显示则成功且文本可提取，缺字则 FONT_GLYPH_MISSING 不静默', async () => {
  const d = await outDir('glyph');
  const formPdf = await makeFormPdf(path.join(TMP, 'form-glyph.pdf'));

  // 普通中文 + 生僻字「㛃」(U+36C3)：随包 NotoSansSC 覆盖，应成功并在展平后文本可提取。
  const ok = await fillPdfForm(formPdf, {
    outDir: d,
    fields: { fullName: '陈㛃', note: 'Hello 你好' },
    flatten: true,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.filledCount, 2);
  assert.equal(ok.failedCount, 0);
  assert.ok(ok.items.every((i) => i.ok), JSON.stringify(ok.items));
  const text = await pdfjsText(ok.output, 1);
  assert.ok(text.includes('陈㛃'), `可显示的生僻字应写入页面并可提取，实际：${text.slice(0, 200)}`);
  assert.ok(text.includes('Hello 你好'), '普通中文与 ASCII 应可提取');

  // 单字段普通中文填写旧行为不变（不展平也能回读字段值）。
  const normal = await fillPdfForm(formPdf, { outDir: d, fields: { fullName: '张三' } });
  assert.equal(normal.ok, true);
  assert.equal(normal.filledCount, 1);
  assert.equal(normal.failedCount, 0);
  const normalDoc = await cantooLoad(normal.output);
  assert.equal(normalDoc.getForm().getTextField('fullName').getText(), '张三');

  // 包内 NotoSansSC 不覆盖「𠮷」(U+20BB7)。若本机存在其它可嵌入且覆盖的候选字体 → 成功且文本含该字；
  // 否则必须抛 FONT_GLYPH_MISSING 并列出缺失字符。两种都合法，绝不允许“成功但缺字/方框”。
  let result = null;
  let error = null;
  try {
    result = await fillPdfForm(formPdf, { outDir: d, fields: { fullName: '张𠮷' }, flatten: true });
  } catch (e) {
    error = e;
  }
  if (error) {
    assert.equal(error.code, 'FONT_GLYPH_MISSING', `缺字应报 FONT_GLYPH_MISSING，实际：${error.code} ${error.message}`);
    assert.match(error.message, /𠮷/, `错误信息应列出缺失字符，实际：${error.message}`);
  } else {
    assert.equal(result.ok, true);
    assert.equal(result.filledCount, 1);
    assert.equal(result.failedCount, 0);
    const rareText = await pdfjsText(result.output, 1);
    assert.ok(rareText.includes('𠮷'), `若填写成功则文本必须含「𠮷」，实际：${rareText.slice(0, 200)}`);
  }
});

test('fillPdfForm：缺字字段标 FONT_GLYPH_MISSING，其它正常字段仍成功（不静默成方框报成功）', async () => {
  const d = await outDir('glyph-partial');
  const formPdf = await makeFormPdf(path.join(TMP, 'form-glyph-partial.pdf'));
  const r = await fillPdfForm(formPdf, {
    outDir: d,
    fields: { fullName: '张𠮷', note: '正常备注' },
  });
  assert.equal(r.ok, true);
  const bad = r.items.find((i) => i.field === 'fullName');
  const good = r.items.find((i) => i.field === 'note');
  assert.equal(good.ok, true, JSON.stringify(r.items));
  assert.equal(bad.ok, false, '缺字字段不能报成功');
  assert.equal(bad.code, 'FONT_GLYPH_MISSING');
  assert.match(bad.error, /𠮷/);
  assert.equal(r.filledCount, 1);
  assert.equal(r.failedCount, 1);
  // 正常字段写入成功；缺字字段没有被写入缺字值（更没有被方框外观掩盖）。
  const doc = await cantooLoad(r.output);
  assert.equal(doc.getForm().getTextField('note').getText(), '正常备注');
  assert.notEqual(doc.getForm().getTextField('fullName').getText(), '张𠮷');
});

/* ------------------------------ G2.2 加密保留元数据 ------------------------------ */

test('encryptPdf：加密后带密码读回 Title/Author/Subject/Keywords/Creator/Producer 原值（自检）', async () => {
  const d = await outDir('encrypt-meta');
  const src = await makeThreePage(path.join(TMP, 'encrypt-src.pdf'));
  const srcBefore = await fsp.readFile(src);
  const r = await encryptPdf(src, { outDir: d, userPassword: 'Qingteng-2026' });
  assert.equal(r.ok, true);
  assert.equal(r.encrypted, true);
  const encBytes = await fsp.readFile(r.output);
  // 无密码仍打不开。
  await assert.rejects(() => PDFDocument.load(encBytes, { updateMetadata: false }), '无密码不应能打开');
  // 带密码打开（pdf-lib 与 pdfjs 双通道）读回原始元数据。
  const doc = await PDFDocument.load(encBytes, { updateMetadata: false, password: 'Qingteng-2026' });
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getTitle(), 'Old title');
  assert.equal(doc.getAuthor(), 'Old author');
  assert.equal(doc.getSubject(), 'Old subject');
  assert.equal(doc.getKeywords(), 'oldkey1 oldkey2');
  assert.equal(doc.getCreator(), 'Old creator');
  assert.equal(doc.getProducer(), 'Old producer');
  const info = await pdfjsInfo(r.output, 'Qingteng-2026');
  assert.equal(info.Title, 'Old title');
  assert.equal(info.Author, 'Old author');
  assert.equal(info.Subject, 'Old subject');
  assert.ok(srcBefore.equals(await fsp.readFile(src)), '原文件不应被改写');
});

/* ------------------------------ G2.3 元数据 XMP / clearAll / 加密源警告 ------------------------------ */

test('editPdfMetadata：清除 Catalog /Metadata 与旧 XMP 字节，返回 warnings，其它 Info 字段不被误改', async () => {
  const d = await outDir('metadata-xmp');
  const src = await makeThreePage(path.join(TMP, 'xmp-src.pdf'), { withXmp: true });
  const rawSrc = (await fsp.readFile(src)).toString('latin1');
  assert.ok(rawSrc.includes('Administrator') && rawSrc.includes('DESKTOP-K7Q2N9B'), '夹具本身应含旧 XMP 字符串');
  const r = await editPdfMetadata(src, {
    outDir: d,
    title: '员工手册（2026 版）',
    author: '行政人事部',
    creator: '',
    producer: '',
  });
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.warnings), '返回结构应新增 warnings 数组');
  assert.equal(r.warnings.some((w) => w.code === 'OUTPUT_NOT_ENCRYPTED'), false, '未加密源不应产生未加密警告');
  const outBytes = await fsp.readFile(r.output);
  const doc = await PDFDocument.load(outBytes, { updateMetadata: false });
  assert.equal(doc.catalog.lookup(PDFName.of('Metadata')), undefined, 'Catalog 不应再引用 /Metadata');
  const rawOut = outBytes.toString('latin1');
  assert.ok(!rawOut.includes('Administrator'), '输出字节不应残留旧 XMP 的 Administrator');
  assert.ok(!rawOut.includes('DESKTOP-K7Q2N9B'), '输出字节不应残留旧 XMP 的电脑名');
  assert.equal(doc.getTitle(), '员工手册（2026 版）');
  assert.equal(doc.getAuthor(), '行政人事部');
  assert.equal(doc.getSubject(), 'Old subject');
  assert.equal(doc.getCreator() ?? '', '');
  assert.equal(doc.getProducer() ?? '', '');
});

test('editPdfMetadata：clearAll 先清空六项再写传入值；不传 clearAll 时未传字段保持旧值', async () => {
  const d = await outDir('metadata-clear');
  const src = await makeThreePage(path.join(TMP, 'clear-src.pdf'));
  const r = await editPdfMetadata(src, { outDir: d, clearAll: true, title: '只剩标题', author: '行政人事部' });
  assert.equal(r.ok, true);
  const doc = await cantooLoad(r.output);
  assert.equal(doc.getTitle(), '只剩标题');
  assert.equal(doc.getAuthor(), '行政人事部');
  assert.equal(doc.getSubject() ?? '', '');
  assert.equal(doc.getKeywords() ?? '', '');
  assert.equal(doc.getCreator() ?? '', '');
  assert.equal(doc.getProducer() ?? '', '');
  assert.equal(r.metadata.subject, '');
  assert.equal(r.metadata.keywords, '');
  assert.equal(r.metadata.creator, '');
  assert.equal(r.metadata.producer, '');
  // 不传 clearAll（默认 false）时只改传入字段，其余保持旧值。
  const r2 = await editPdfMetadata(src, { outDir: d, title: '只改标题' });
  const doc2 = await cantooLoad(r2.output);
  assert.equal(doc2.getTitle(), '只改标题');
  assert.equal(doc2.getAuthor(), 'Old author');
  assert.equal(doc2.getSubject(), 'Old subject');
  // 原文件不变。
  const still = await cantooLoad(src);
  assert.equal(still.getTitle(), 'Old title');
});

test('editPdfMetadata：加密源编辑输出未加密时返回 OUTPUT_NOT_ENCRYPTED 警告，不静默丢密码', async () => {
  const d = await outDir('metadata-encrypted-src');
  const src = await makeThreePage(path.join(TMP, 'enc-src2.pdf'));
  const enc = await encryptPdf(src, { outDir: d, userPassword: 'Qingteng-2026' });
  const before = await fsp.readFile(enc.output);
  const r = await editPdfMetadata(enc.output, {
    outDir: d,
    password: 'Qingteng-2026',
    title: '新标题',
    author: '行政部',
  });
  assert.equal(r.ok, true);
  assert.ok(Array.isArray(r.warnings));
  const w = r.warnings.find((x) => x.code === 'OUTPUT_NOT_ENCRYPTED');
  assert.ok(w, `应返回 OUTPUT_NOT_ENCRYPTED 警告，实际：${JSON.stringify(r.warnings)}`);
  assert.match(String(w.message), /未加密/);
  // 输出确实未加密（无密码可打开），且元数据写入成功。
  const outBytes = await fsp.readFile(r.output);
  const plain = await PDFDocument.load(outBytes, { updateMetadata: false });
  assert.equal(plain.getPageCount(), 3);
  assert.equal(plain.getTitle(), '新标题');
  assert.equal(plain.getAuthor(), '行政部');
  // 原加密源未被改写，仍需密码。
  assert.ok(before.equals(await fsp.readFile(enc.output)));
  await assert.rejects(() => PDFDocument.load(before, { updateMetadata: false }));
});

/* ------------------------------ G2.4 页码 zhN 与 pages 范围 ------------------------------ */

test('addPageNumbers：format=zhN 输出「第 N 页 / 共 M 页」，pages=2-3 只画第 2、3 页，旧格式不变', async () => {
  const d = await outDir('pagenum-zhN');
  const src = await makeThreePage(path.join(TMP, 'pages-src.pdf'));
  const r = await addPageNumbers(src, { outDir: d, format: 'zhN' });
  assert.equal(r.ok, true);
  assert.equal(r.totalPages, 3);
  assert.deepEqual(r.pagesDrawn, [1, 2, 3]);
  assert.ok(r.font && r.font !== 'Helvetica', `zhN 应嵌入中文字体，实际：${r.font}`);
  for (let i = 1; i <= 3; i += 1) {
    const t = await pdfjsText(r.output, i);
    assert.match(t, new RegExp(`第\\s*${i}\\s*页\\s*/\\s*共\\s*3\\s*页`), `第 ${i} 页页码应可提取，实际：${t.slice(0, 200)}`);
  }
  // 页码范围：只有第 2、3 页画页码（沿用现有 pages 实现），未选中的第 1 页没有页码。
  const r2 = await addPageNumbers(src, { outDir: d, format: 'zhN', pages: '2-3' });
  assert.equal(r2.pageCount, 2);
  assert.deepEqual(r2.pagesDrawn, [2, 3]);
  assert.equal(r2.totalPages, 3);
  const t1 = await pdfjsText(r2.output, 1);
  assert.ok(!/共\s*3\s*页/.test(t1), `未选中的第 1 页不应出现页码，实际：${t1.slice(0, 200)}`);
  assert.match(await pdfjsText(r2.output, 2), /第\s*1\s*页\s*\/\s*共\s*3\s*页/);
  assert.match(await pdfjsText(r2.output, 3), /第\s*2\s*页\s*\/\s*共\s*3\s*页/);
  // 旧格式保持不变。
  const r3 = await addPageNumbers(src, { outDir: d, format: 'zh' });
  assert.match(await pdfjsText(r3.output, 1), /第\s*1\s*页/);
  assert.ok(!/共\s*3\s*页/.test(await pdfjsText(r3.output, 1)), 'zh 格式仍为「第 N 页」');
  const r4 = await addPageNumbers(src, { outDir: d, format: 'n/N' });
  assert.match(await pdfjsText(r4.output, 2), /2\/3/);
  // 越界页码范围仍按现有实现报 INVALID_RANGE。
  await assert.rejects(() => addPageNumbers(src, { outDir: d, pages: '4-5' }), (e) => e.code === 'INVALID_RANGE');
});

test('editPdfMetadata：设置 Producer/Creator 后保存不被 pdf-lib 覆盖（写回与磁盘读回一致）', async () => {
  const d = await outDir('metadata-producer');
  const src = await makeThreePage(path.join(TMP, 'producer-src.pdf'));
  const r = await editPdfMetadata(src, { outDir: d, producer: 'P1', creator: 'ZJ Creator' });
  assert.equal(r.ok, true);
  assert.equal(r.metadata.producer, 'P1');
  const doc = await cantooLoad(r.output);
  assert.equal(doc.getProducer(), 'P1', '保存后的 Producer 不应被 pdf-lib 默认元数据覆盖');
  assert.equal(doc.getCreator(), 'ZJ Creator');
});
