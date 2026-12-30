// 指间轻转 · PDF/Office 核心修复测试（D1–D4、D8、P0-4 form-fields、fill-form 字段兼容）
// 运行：node --test tests/pdf-core.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, PDFName, PDFString } from 'pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { TOOL_MAP } from '../src/core/tool-catalog.mjs';
import { normalizeOptions } from '../src/core/run-utils.mjs';
import {
  extractPdfText, extractPdfImages, organizePdf, addPageNumbers, encryptPdf,
  listPdfFormFields, fillPdfForm, readPdfFormFields, toFormFieldsPayload,
} from '../src/core/pdf-extra.mjs';
import { legacyTargetFor, detectLibreOffice, legacyOfficeConvert } from '../src/core/office-extra.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-pdf-core-'));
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

function solidPng(w, h, color) {
  const c = createCanvas(w, h);
  const g = c.getContext('2d');
  g.fillStyle = color;
  g.fillRect(0, 0, w, h);
  return c.toBuffer('image/png');
}

async function pdfPageText(file, pageNo) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(await fsp.readFile(file)),
    verbosity: 0,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: true,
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

async function makeTwoPagePdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([420, 595]);
  p1.drawText('Alpha', { x: 40, y: 540, size: 18, font });
  const p2 = doc.addPage([420, 595]);
  p2.drawText('Beta', { x: 40, y: 540, size: 18, font });
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function makeImagePdf(file) {
  const doc = await PDFDocument.create();
  const png = await doc.embedPng(solidPng(120, 80, '#2e8b7a'));
  const p1 = doc.addPage([300, 220]);
  p1.drawImage(png, { x: 20, y: 100, width: 120, height: 80 });
  doc.addPage([300, 220]); // 第 2 页没有内嵌图 → 默认模式兜底整页渲染
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function makeFormPdf(file) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([420, 595]);
  const form = doc.getForm();
  const name = form.createTextField('fullName');
  name.addToPage(page, { x: 40, y: 500, width: 200, height: 22 });
  const agree = form.createCheckBox('agree');
  agree.addToPage(page, { x: 40, y: 460, width: 16, height: 16 });
  const color = form.createDropdown('color');
  color.addOptions(['red', 'blue', 'green']);
  color.addToPage(page, { x: 40, y: 420, width: 120, height: 22 });
  const locked = form.createTextField('locked');
  locked.addToPage(page, { x: 40, y: 380, width: 200, height: 22 });
  locked.enableReadOnly();
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function makeXfaPdf(file) {
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  const acro = doc.context.obj({ Fields: [] });
  acro.set(PDFName.of('XFA'), PDFString.of('<?xml version="1.0"?><xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/"/>'));
  doc.catalog.set(PDFName.of('AcroForm'), acro);
  await fsp.writeFile(file, await doc.save());
  return file;
}

/* ------------------------------ D1 页码样式 ------------------------------ */

test('D1 页码样式：目录每个 format 值都输出正确文案（不再输出字面量 zh/en）', async () => {
  const twoPage = await makeTwoPagePdf(path.join(TMP, 'two-page-d1.pdf'));
  const fmt = TOOL_MAP['pdf-page-numbers'].options.find((o) => o.key === 'format');
  assert.deepEqual(fmt.choices.map((c) => c.value), ['n', 'n/N', 'zh', 'zhN', 'en']);
  assert.equal(fmt.default, 'n/N');
  const label = {
    n: (n) => String(n),
    'n/N': (n, m) => `${n}/${m}`,
    zh: (n) => `第 ${n} 页`,
    zhN: (n, m) => `第 ${n} 页 / 共 ${m} 页`,
    en: (n, m) => `Page ${n} of ${m}`,
  };
  for (const choice of fmt.choices) {
    const d = await outDir(`pagenum-${choice.value.replace('/', 'x')}`);
    const r = await addPageNumbers(twoPage, { outDir: d, format: choice.value });
    assert.equal(r.ok, true);
    const t1 = await pdfPageText(r.output, 1);
    const t2 = await pdfPageText(r.output, 2);
    assert.ok(t1.includes('Alpha') && t2.includes('Beta'), `原内容应保留：${t1} / ${t2}`);
    assert.ok(t1.includes(label[choice.value](1, 2)), `format=${choice.value} 第 1 页缺少「${label[choice.value](1, 2)}」，实际：${t1}`);
    assert.ok(t2.includes(label[choice.value](2, 2)), `format=${choice.value} 第 2 页缺少「${label[choice.value](2, 2)}」，实际：${t2}`);
    assert.ok(!/\bzh\b/.test(t1) && !/\ben\b/.test(t1), `不应输出字面量 zh/en：${t1}`);
    if (choice.value === 'zh' || choice.value === 'zhN') assert.ok(r.font && r.font !== 'Helvetica', `${choice.value} 样式应嵌入中文字体，实际：${r.font}`);
    if (choice.value === 'en') assert.equal(r.font, 'Helvetica');
  }
  // 目录默认值 n/N 经 normalizeOptions 走 main 路径，输出 1/2、2/2
  const def = normalizeOptions('pdf-page-numbers', {});
  assert.equal(def.format, 'n/N');
  const r = await addPageNumbers(twoPage, { outDir: await outDir('pagenum-default'), ...def });
  assert.ok((await pdfPageText(r.output, 1)).includes('1/2'));
  assert.ok((await pdfPageText(r.output, 2)).includes('2/2'));
});

/* ------------------------------ D2 页面整理旋转 ------------------------------ */

test('D2 页面整理 rotate：目录 number 视为旋转全部页，数组/对象照旧', async () => {
  const twoPage = await makeTwoPagePdf(path.join(TMP, 'two-page-d2.pdf'));
  const rotOpt = TOOL_MAP['pdf-organize'].options.find((o) => o.key === 'rotate');
  assert.equal(rotOpt.type, 'number');
  assert.equal(rotOpt.default, 0);
  const d = await outDir('organize');

  const r = await organizePdf(twoPage, { outDir: d, rotate: 90 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rotated, [{ page: 1, deg: 90 }, { page: 2, deg: 90 }]);
  const out = await PDFDocument.load(await fsp.readFile(r.output));
  assert.equal(out.getPage(0).getRotation().angle, 90);
  assert.equal(out.getPage(1).getRotation().angle, 90);
  assert.notEqual(r.output, twoPage);

  // 经 normalizeOptions 后仍为 number（main 直接透传）
  const norm = normalizeOptions('pdf-organize', { rotate: 180 });
  assert.equal(norm.rotate, 180);
  const r2 = await organizePdf(twoPage, { outDir: d, ...norm });
  const out2 = await PDFDocument.load(await fsp.readFile(r2.output));
  assert.equal(out2.getPage(0).getRotation().angle, 180);
  assert.equal(out2.getPage(1).getRotation().angle, 180);

  // 数组 / 对象照旧
  const r3 = await organizePdf(twoPage, { outDir: d, rotate: [{ page: 2, deg: 270 }] });
  const out3 = await PDFDocument.load(await fsp.readFile(r3.output));
  assert.equal(out3.getPage(0).getRotation().angle, 0);
  assert.equal(out3.getPage(1).getRotation().angle, 270);
  const r4 = await organizePdf(twoPage, { outDir: d, rotate: { 1: 180 } });
  const out4 = await PDFDocument.load(await fsp.readFile(r4.output));
  assert.equal(out4.getPage(0).getRotation().angle, 180);
  assert.equal(out4.getPage(1).getRotation().angle, 0);

  // 目录默认 0：不旋转
  const r5 = await organizePdf(twoPage, { outDir: d, ...normalizeOptions('pdf-organize', {}) });
  const out5 = await PDFDocument.load(await fsp.readFile(r5.output));
  assert.equal(out5.getPage(0).getRotation().angle, 0);
  assert.equal(out5.getPage(1).getRotation().angle, 0);

  // 非 90 倍数仍报 INVALID_ROTATION
  await assert.rejects(() => organizePdf(twoPage, { outDir: d, rotate: 45 }), (e) => e.code === 'INVALID_ROTATION');
});

/* ------------------------------ D3 提取文字 merge ------------------------------ */

test('D3 提取文字 merge：true 无页分隔、false 保留页分隔，main 路径输出不同', async () => {
  const twoPage = await makeTwoPagePdf(path.join(TMP, 'two-page-d3.pdf'));
  const d = await outDir('extract-merge');

  const merged = await extractPdfText(twoPage, { outDir: d, merge: true });
  const split = await extractPdfText(twoPage, { outDir: d, merge: false });
  const mt = await fsp.readFile(merged.output, 'utf8');
  const st = await fsp.readFile(split.output, 'utf8');
  assert.ok(mt.includes('Alpha') && mt.includes('Beta'));
  assert.ok(!mt.includes('----- 第 1 页 -----'), `merge:true 不应有页分隔：${mt}`);
  assert.ok(st.includes('----- 第 1 页 -----') && st.includes('----- 第 2 页 -----'), `merge:false 应有页分隔：${st}`);
  assert.notEqual(mt, st);
  assert.notEqual(merged.output, split.output);

  // 显式 pageBreaks 优先于 merge
  const pb = await extractPdfText(twoPage, { outDir: d, merge: true, pageBreaks: true });
  assert.ok((await fsp.readFile(pb.output, 'utf8')).includes('----- 第 1 页 -----'));

  // 与 main 同一路径：normalizeOptions 补目录默认 merge=true → 无页分隔
  const def = normalizeOptions('pdf-extract-text', {});
  assert.equal(def.merge, true);
  const viaMain = await extractPdfText(twoPage, { outDir: d, ...def });
  assert.ok(!(await fsp.readFile(viaMain.output, 'utf8')).includes('----- 第 1 页 -----'));
  const viaMainOff = await extractPdfText(twoPage, { outDir: d, ...normalizeOptions('pdf-extract-text', { merge: false }) });
  assert.ok((await fsp.readFile(viaMainOff.output, 'utf8')).includes('----- 第 1 页 -----'));
  assert.notEqual(await fsp.readFile(viaMain.output, 'utf8'), await fsp.readFile(viaMainOff.output, 'utf8'));
});

/* ------------------------------ D4 提取图片整页截图 ------------------------------ */

test('D4 提取图片整页截图：pageRenders 跳过内嵌图、每页一张 page-render，命名与计数正确', async () => {
  const imagePdf = await makeImagePdf(path.join(TMP, 'image-d4.pdf'));
  const twoPage = await makeTwoPagePdf(path.join(TMP, 'two-page-d4.pdf'));
  const d = await outDir('extract-images');

  const r = await extractPdfImages(imagePdf, { outDir: d, dpi: 72, pageRenders: true });
  assert.equal(r.ok, true);
  assert.equal(r.embeddedCount, 0);
  assert.equal(r.renderedCount, 2);
  assert.equal(r.pageCount, 2);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.items.map((it) => it.source), ['page-render', 'page-render']);
  assert.deepEqual(r.items.map((it) => path.basename(it.output)), ['page-1-img-1.png', 'page-2-img-1.png']);
  assert.deepEqual(r.items.map((it) => it.page), [1, 2]);
  for (const it of r.items) {
    assert.ok(it.width > 0 && it.height > 0);
    const buf = await fsp.readFile(it.output);
    assert.equal(buf.readUInt32BE(0), 0x89504e47, '应为 PNG（签名 89 50 4E 47）');
  }
  assert.ok(!r.warnings.some((w) => w.code === 'PAGE_RENDERED_NOT_EMBEDDED'), '用户主动选择整页截图不应出现兜底告警');

  // 无内嵌图 PDF 开启后产出数量 = 页数
  const r2 = await extractPdfImages(twoPage, { outDir: d, dpi: 72, pageRenders: true });
  assert.equal(r2.pageCount, 2);
  assert.equal(r2.items.length, 2);
  assert.equal(r2.items.length, r2.pageCount);
  assert.ok(r2.items.every((it) => it.source === 'page-render'));

  // 关闭 pageRenders 时仍提取内嵌图（现有行为不变）
  const r3 = await extractPdfImages(imagePdf, { outDir: d, dpi: 72 });
  assert.ok(r3.embeddedCount >= 1, `默认应提取内嵌图：${JSON.stringify(r3.items)}`);
  assert.equal(path.basename(r3.items[0].output), 'page-1-img-1.png');
  assert.equal(r3.items[0].source, 'embedded');
});

/* ------------------------------ D8 旧版 Office 转换 ------------------------------ */

test('D8 旧版 Office 转换：按扩展名选同类型新版格式（.doc→docx / .xls→xlsx / .ppt→pptx），目录文案更新', async () => {
  assert.equal(legacyTargetFor('a.doc', 'same'), 'docx');
  assert.equal(legacyTargetFor('a.xls', 'same'), 'xlsx');
  assert.equal(legacyTargetFor('a.ppt', 'same'), 'pptx');
  assert.equal(legacyTargetFor('a.XLS', 'same'), 'xlsx');
  assert.equal(legacyTargetFor('a.xls'), 'xlsx');
  assert.equal(legacyTargetFor('a.xls', 'pdf'), 'pdf');
  assert.equal(legacyTargetFor('a.doc', 'xlsx'), 'xlsx', '显式目标保持原样（向后兼容）');
  assert.equal(legacyTargetFor('a.txt', 'same'), '');
  assert.equal(legacyTargetFor('a.xls', 'bogus'), '');

  const target = TOOL_MAP['office-legacy-convert'].options.find((o) => o.key === 'target');
  assert.deepEqual(target.choices.map((c) => c.value), ['same', 'pdf']);
  assert.equal(target.default, 'same');
  assert.match(target.choices[0].zh, /同类型新版格式/);
  assert.match(target.choices[0].en, /Same-type modern format/);
  assert.match(target.choices[0].en, /modern format/);

  const d = await outDir('legacy-target');
  await assert.rejects(
    () => legacyOfficeConvert(['a.xls'], { outDir: d, target: 'bogus' }),
    (e) => e.code === 'INVALID_TARGET',
  );
  // 本机没有 LibreOffice 时验证映射后的路径报错清晰（不依赖真实转换）
  const fake = path.join(d, 'legacy.xls');
  await fsp.writeFile(fake, 'not a real xls');
  if (!detectLibreOffice()) {
    await assert.rejects(
      () => legacyOfficeConvert([fake], { outDir: d, target: 'same' }),
      (e) => e.code === 'COMPONENT_MISSING' && /Office 转换组件/.test(e.message),
    );
  }
});

/* ------------------------------ P0-4 表单字段 IPC ------------------------------ */

test('P0-4 form-fields：读取文本框/复选/下拉/只读，锁定形状与只读标记；无表单返回空数组', async () => {
  const formPdf = await makeFormPdf(path.join(TMP, 'form-p0-4.pdf'));
  const twoPage = await makeTwoPagePdf(path.join(TMP, 'two-page-p0-4.pdf'));

  const raw = await listPdfFormFields(formPdf);
  assert.equal(raw.ok, true);
  assert.equal(raw.count, 4);
  const byRaw = Object.fromEntries(raw.fields.map((f) => [f.name, f]));
  assert.equal(byRaw.fullName.type, 'text');
  assert.equal(byRaw.agree.type, 'checkbox');
  assert.equal(byRaw.agree.checked, false);
  assert.equal(byRaw.color.type, 'dropdown');
  assert.deepEqual(byRaw.color.options, ['red', 'blue', 'green']);
  assert.equal(byRaw.locked.readOnly, true);
  assert.equal(byRaw.fullName.readOnly, false);

  const ipc = await readPdfFormFields(formPdf);
  assert.equal(ipc.ok, true);
  assert.equal(ipc.count, 4);
  assert.equal(ipc.fields.length, 4);
  const allowedKeys = new Set(['name', 'type', 'value', 'options', 'checked', 'readOnly']);
  for (const f of ipc.fields) {
    for (const k of Object.keys(f)) assert.ok(allowedKeys.has(k), `form-fields IPC 字段不应包含 ${k}`);
    assert.equal(typeof f.name, 'string');
    assert.equal(typeof f.type, 'string');
    assert.ok('value' in f);
    assert.equal(typeof f.readOnly, 'boolean');
  }
  const by = Object.fromEntries(ipc.fields.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(by).sort(), ['agree', 'color', 'fullName', 'locked']);
  assert.equal(by.fullName.type, 'text');
  assert.equal(by.fullName.value, '');
  assert.equal(by.agree.type, 'checkbox');
  assert.equal(by.agree.checked, false);
  assert.equal(by.agree.value, false);
  assert.deepEqual(by.color.options, ['red', 'blue', 'green']);
  assert.equal(by.color.value, '');
  assert.equal(by.locked.readOnly, true);
  assert.equal(by.fullName.readOnly, false);

  // toFormFieldsPayload 对失败结构归一
  assert.deepEqual(
    toFormFieldsPayload({ ok: false, error: { code: 'XFA_FORM', message: 'x' } }),
    { ok: false, error: { code: 'XFA_FORM', message: 'x' } },
  );

  // 无表单返回空数组
  const none = await readPdfFormFields(twoPage);
  assert.deepEqual(none, { ok: true, fields: [], count: 0 });
});

test('P0-4 form-fields：加密无密码/XFA/缺失文件返回 {ok:false,error} 不抛错', async () => {
  const formPdf = await makeFormPdf(path.join(TMP, 'form-p0-4-err.pdf'));
  const d = await outDir('form-ipc-errors');
  const enc = await encryptPdf(formPdf, { outDir: d, userPassword: 'secret123' });
  const noPw = await readPdfFormFields(enc.output);
  assert.equal(noPw.ok, false);
  assert.equal(noPw.error.code, 'ENCRYPTED_PDF');
  assert.ok(typeof noPw.error.message === 'string' && noPw.error.message.length > 0);
  assert.ok(!JSON.stringify(noPw).includes('secret123'), '错误返回不应包含密码');
  const withPw = await readPdfFormFields(enc.output, { password: 'secret123' });
  assert.equal(withPw.ok, true);
  assert.equal(withPw.count, 4);

  const missing = await readPdfFormFields(path.join(TMP, 'no-such-form.pdf'));
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'FILE_NOT_FOUND');

  const xfaPdf = await makeXfaPdf(path.join(TMP, 'xfa-form.pdf'));
  const xfa = await readPdfFormFields(xfaPdf);
  assert.equal(xfa.ok, false);
  assert.equal(xfa.error.code, 'XFA_FORM');
  assert.match(xfa.error.message, /XFA/);
});

test('P0-4 fill-form：fields 数组/对象/字符串兼容，只读字段给出 FIELD_READONLY 且可回读', async () => {
  const formPdf = await makeFormPdf(path.join(TMP, 'form-p0-4-fill.pdf'));
  const d = await outDir('fill-fields');

  // 数组（ux 按 form-fields 列表点选后提交的形状）
  const r1 = await fillPdfForm(formPdf, {
    outDir: d,
    fields: [
      { name: 'fullName', value: '张三' },
      { name: 'agree', value: true },
      { name: 'color', value: 'blue' },
      { name: 'locked', value: '不允许' },
    ],
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.filledCount, 3);
  assert.equal(r1.failedCount, 1);
  const failed = r1.items.find((i) => i.field === 'locked');
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'FIELD_READONLY');
  const read1 = await readPdfFormFields(r1.output);
  assert.equal(read1.ok, true);
  const by1 = Object.fromEntries(read1.fields.map((f) => [f.name, f]));
  assert.equal(by1.fullName.value, '张三');
  assert.equal(by1.agree.checked, true);
  assert.equal(by1.agree.value, true);
  assert.equal(by1.color.value, 'blue');

  // 对象
  const r2 = await fillPdfForm(formPdf, { outDir: d, fields: { fullName: '李四', agree: false, color: 'green' } });
  assert.equal(r2.ok, true);
  assert.equal(r2.filledCount, 3);
  const by2 = Object.fromEntries((await readPdfFormFields(r2.output)).fields.map((f) => [f.name, f]));
  assert.equal(by2.fullName.value, '李四');
  assert.equal(by2.agree.checked, false);
  assert.equal(by2.color.value, 'green');

  // 字符串（旧文本兜底）
  const r3 = await fillPdfForm(formPdf, { outDir: d, fields: 'fullName=王五\ncolor=red' });
  assert.equal(r3.ok, true);
  const by3 = Object.fromEntries((await readPdfFormFields(r3.output)).fields.map((f) => [f.name, f]));
  assert.equal(by3.fullName.value, '王五');
  assert.equal(by3.color.value, 'red');

  // 非法数组项/空 fields 仍按既有错误
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: [{ value: 'x' }] }), (e) => e.code === 'INVALID_INPUT');
  await assert.rejects(() => fillPdfForm(formPdf, { outDir: d, fields: [] }), (e) => e.code === 'NO_FIELDS');
});

test('P0-4/D8/D9 IPC 接线：main.mjs 存在 form-fields 分支与相关分派', async () => {
  const src = await fsp.readFile(path.join(ROOT, 'electron/main.mjs'), 'utf8');
  assert.match(src, /action === 'form-fields'/);
  assert.match(src, /readPdfFormFields/);
  assert.match(src, /compressOfficeWithMode/);
  assert.match(src, /pick\('format', 'languages', 'dpi', 'pages', 'skipTextPages', 'password'\)/);
  assert.match(src, /pick\('languages', 'enhance', 'dpi', 'pages', 'skipTextPages', 'password'\)/);
  assert.match(src, /target: o\.target \|\| 'same'/);
});
