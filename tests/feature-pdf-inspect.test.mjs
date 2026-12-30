// 1.2.0 新工具测试：P18 PDF 体检（pdf-inspect）
// 运行：/Applications/裁页入画.app/Contents/Resources/bin/node --test tests/feature-pdf-inspect.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { inspectPdfs, inspectPdf } from '../src/core/pdf-inspect.mjs';
import { makeZeroPagePdf } from './helpers.mjs';

const require = createRequire(import.meta.url);
const pdfLib = require('@cantoo/pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const { PDFDocument, StandardFonts, rgb, degrees, PDFName } = pdfLib;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FONT_PATH = path.resolve(HERE, '../resources/fonts/NotoSansSC-Regular.otf');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-feature-pdf-inspect-'));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(SRC, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const P = (name) => path.join(SRC, name);
const O = (name) => path.join(OUT, name);
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

async function buildTwoPagePdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([595.28, 841.89]); // A4
  p1.drawText('Hello PDF', { x: 50, y: 700, size: 20, font });
  p1.drawRectangle({ x: 50, y: 400, width: 100, height: 80, color: rgb(1, 0, 0) });
  doc.addPage([595.28, 841.89]); // 空白页
  doc.setTitle('Test Title');
  doc.setAuthor('Tester');
  doc.setSubject('Subject X');
  doc.setKeywords(['k1', 'k2']);
  doc.setCreator('pdf-test');
  doc.setProducer('pdf-test-producer');
  const bytes = await doc.save();
  fs.writeFileSync(file, bytes);
  return bytes;
}

test('pdf-inspect：两页 A4（文字+矩形 / 空白页）→ 页数、空白页、字体、元数据、报告与只读', async () => {
  const file = P('a.pdf');
  const bytes = await buildTwoPagePdf(file);
  const out = O('basic');
  const r = await inspectPdfs([file], { outDir: out });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  assert.equal(r.outputs.length, 1);
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(path.basename(it.output), 'a.report.md');
  assert.ok(fs.existsSync(it.output));
  const s = it.summary;
  assert.equal(s.pages, 2);
  assert.equal(s.encrypted, false);
  assert.equal(s.readable, true);
  assert.equal(s.bookmarks, 0);
  assert.equal(s.formFields, 0);
  assert.equal(s.images, 0);
  assert.equal(s.links, 0);
  assert.deepEqual(s.blankPages, [2]);
  assert.equal(s.mixedSizes, false);
  assert.equal(s.fonts.total, 1);
  assert.equal(s.fonts.notEmbedded, 0, '标准 14 字体不计入 notEmbedded');
  assert.equal(s.fonts.standard, 1);
  assert.equal(s.fonts.embedded, 0);
  assert.equal(s.metadata.title, 'Test Title');
  assert.equal(s.metadata.author, 'Tester');
  assert.equal(s.metadata.subject, 'Subject X');
  assert.equal(s.metadata.creator, 'pdf-test');
  assert.equal(s.metadata.producer, 'pdf-test-producer');
  assert.equal(s.metadata.keywords, 'k1 k2');
  assert.equal(s.pageSizes[0].paper, 'A4 纵向');
  assert.ok(Math.abs(s.pageSizes[0].widthMm - 210) < 0.5);
  assert.ok(Math.abs(s.pageSizes[0].heightMm - 297) < 0.5);
  assert.equal(s.pageSizes[0].widthPt, 595.28);
  assert.equal(s.pageSizes[0].heightPt, 841.89);
  // 报告内容（Markdown）
  const md = fs.readFileSync(it.output, 'utf8');
  assert.ok(md.includes('# PDF 体检报告'));
  assert.ok(md.includes('Test Title'));
  assert.ok(md.includes('第 2 页'));
  assert.ok(md.includes('Helvetica'));
  assert.ok(md.includes('通用基础字体'));
  assert.ok(md.includes('判定口径'));
  assert.ok(md.includes('空白页（保守判定）'));
  assert.ok(md.includes('不修改原文件'));
  // 原文件未被改
  assert.ok(Buffer.from(bytes).equals(await fsp.readFile(file)));

  // txt 与 json 报告格式
  const rTxt = await inspectPdf(file, { outDir: out, report: 'txt' });
  assert.equal(path.basename(rTxt.output), 'a.report.txt');
  const txt = fs.readFileSync(rTxt.output, 'utf8');
  assert.ok(txt.includes('页数：2'));
  assert.ok(txt.includes('空白页：第 2 页'));
  assert.ok(txt.includes('已嵌入 0'));
  const rJson = await inspectPdf(file, { outDir: out, report: 'json' });
  assert.equal(path.basename(rJson.output), 'a.report.json');
  const j = JSON.parse(fs.readFileSync(rJson.output, 'utf8'));
  assert.equal(j.summary.pages, 2);
  assert.deepEqual(j.summary.blankPages, [2]);
  assert.equal(j.summary.fonts.total, 1);
  assert.equal(j.summary.fonts.notEmbedded, 0);
  assert.equal(j.metadata.title, 'Test Title');
  assert.equal(j.fonts.list[0].baseFont, 'Helvetica');
  assert.equal(j.fonts.list[0].embedded, false);
  assert.equal(j.fonts.list[0].standard, true);
  assert.ok(Array.isArray(j.rules) && j.rules.length >= 5);
  assert.equal(j.pageDetails.length, 2);
  assert.equal(j.pageDetails[0].textChars, 'HelloPDF'.length);
  assert.equal(j.pageDetails[0].blank, false);
  assert.equal(j.pageDetails[1].blank, true);
  assert.equal(j.pageDetails[0].images, 0);
  // 页面资源统计的图片/绘制：第 1 页有矩形（绘制内容 = 有）
  assert.equal(j.pageDetails[0].hasDrawing, true);
});

test('pdf-inspect：混合尺寸与 Rotate 有效尺寸（A4 + Letter + 旋转 A4）', async () => {
  const file = P('mixed.pdf');
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]); // A4 纵向
  doc.addPage([612, 792]); // Letter 纵向
  const p3 = doc.addPage([595.28, 841.89]);
  p3.setRotation(degrees(90)); // 有效尺寸 297×210mm → A4 横向
  fs.writeFileSync(file, await doc.save());
  const out = O('mixed');
  const r = await inspectPdf(file, { outDir: out, report: 'json' });
  const j = JSON.parse(fs.readFileSync(r.output, 'utf8'));
  assert.equal(j.pages, 3);
  assert.equal(j.mixedSizes, true);
  assert.equal(j.sizeDistribution.length, 3);
  const p3info = j.pageSizes[2];
  assert.equal(p3info.page, 3);
  assert.equal(p3info.rotation, 90);
  assert.equal(p3info.paper, 'A4 横向');
  assert.ok(Math.abs(p3info.widthMm - 297) < 0.5);
  assert.ok(Math.abs(p3info.heightMm - 210) < 0.5);
  assert.ok(Math.abs(p3info.widthPt - 841.89) < 0.1);
  assert.equal(j.sizeDistribution[1].paper, 'Letter 纵向');
  assert.equal(j.sizeDistribution[0].pages[0], 1);
  const md = await inspectPdf(file, { outDir: out, report: 'md' });
  const mdText = fs.readFileSync(md.output, 'utf8');
  assert.ok(mdText.includes('混合尺寸'));
  assert.ok(mdText.includes('A4 横向'));
  assert.ok(mdText.includes('Letter 纵向'));
  // 空白页判定（无文字、无绘制）：三页都是空白
  assert.deepEqual(j.summary.blankPages, [1, 2, 3]);
});

test('pdf-inspect：加密 PDF —— 无密码/正确密码/错误密码都不抛错，报告不出现密码', async () => {
  const file = P('enc.pdf');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([300, 200]);
  p.drawText('secret content', { x: 20, y: 100, size: 14, font });
  doc.setTitle('Enc Title');
  doc.encrypt({ userPassword: 'user-secret-pw', ownerPassword: 'owner-secret-pw' });
  const bytes = await doc.save();
  fs.writeFileSync(file, bytes);
  const out = O('enc');

  // 无密码：只报加密、无法打开；其它项不猜测
  const r1 = await inspectPdf(file, { outDir: out });
  const s1 = r1.summary;
  assert.equal(s1.encrypted, true);
  assert.equal(s1.readable, false);
  assert.equal(s1.passwordRequired, true);
  assert.equal(s1.reason, 'needs-password');
  assert.equal(s1.pages, null);
  assert.equal(s1.bookmarks, null);
  assert.equal(s1.formFields, null);
  assert.equal(s1.images, null);
  assert.equal(s1.blankPages, null);
  assert.equal(s1.fonts.total, null);
  assert.equal(s1.fonts.notEmbedded, null);
  assert.equal(path.basename(r1.output), 'enc.report.md');
  const md1 = fs.readFileSync(r1.output, 'utf8');
  assert.ok(md1.includes('加密'));
  assert.ok(md1.includes('需要打开密码'));
  assert.ok(!md1.includes('user-secret-pw'));
  assert.ok(!md1.includes('owner-secret-pw'));

  // 正确密码：能打开，仍标记加密；内容可读；密码不进报告
  const r2 = await inspectPdf(file, { outDir: out, password: 'user-secret-pw', report: 'json' });
  const s2 = r2.summary;
  assert.equal(s2.encrypted, true);
  assert.equal(s2.readable, true);
  assert.equal(s2.pages, 1);
  assert.deepEqual(s2.blankPages, []);
  assert.equal(s2.metadata.title, 'Enc Title');
  assert.ok(s2.fonts.total >= 1);
  const raw2 = fs.readFileSync(r2.output, 'utf8');
  assert.ok(!raw2.includes('user-secret-pw'));
  assert.ok(!raw2.includes('owner-secret-pw'));

  // 错误密码：不抛错，明确「密码不正确或不是打开密码」
  const r3 = await inspectPdf(file, { outDir: out, password: 'wrong-pw', report: 'json' });
  assert.equal(r3.summary.encrypted, true);
  assert.equal(r3.summary.readable, false);
  assert.equal(r3.summary.reason, 'bad-password');
  assert.equal(r3.summary.passwordRequired, true);
  const raw3 = fs.readFileSync(r3.output, 'utf8');
  assert.ok(!raw3.includes('wrong-pw'));
  // 原加密文件未被改动
  assert.ok(Buffer.from(bytes).equals(await fsp.readFile(file)));
});

test('pdf-inspect：嵌入字体（中文字体子集 → Type0/已嵌入）与标准字体区分', async () => {
  const file = P('font.pdf');
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await fsp.readFile(FONT_PATH), { subset: true });
  const p = doc.addPage([300, 200]);
  p.drawText('字体嵌入测试', { x: 10, y: 100, size: 14, font });
  fs.writeFileSync(file, await doc.save());
  const out = O('font');
  const r = await inspectPdf(file, { outDir: out, report: 'json' });
  const j = JSON.parse(fs.readFileSync(r.output, 'utf8'));
  assert.equal(j.fonts.notEmbedded, 0, '嵌入的字体不应计为未嵌入');
  assert.ok(j.fonts.total >= 1);
  const emb = j.fonts.list.find((f) => f.embedded === true);
  assert.ok(emb, '应检测到至少一个已嵌入字体');
  assert.equal(emb.standard, false);
  assert.equal(j.summary.fonts.notEmbedded, 0);
  assert.equal(j.summary.fonts.embedded, j.fonts.list.filter((f) => f.embedded === true).length);
});

test('pdf-inspect：仅所有者密码（空用户密码）的加密 PDF 可用空密码打开，仍标记加密且不泄露密码', async () => {
  const file = P('owner-only.pdf');
  const doc = await PDFDocument.create();
  doc.addPage([200, 300]);
  doc.setTitle('Owner Only');
  doc.encrypt({ ownerPassword: 'owner-only-pw' });
  fs.writeFileSync(file, await doc.save());
  const out = O('owner-only');
  const r = await inspectPdf(file, { outDir: out, report: 'json' });
  assert.equal(r.summary.encrypted, true);
  assert.equal(r.summary.readable, true);
  assert.equal(r.summary.passwordRequired, true);
  assert.equal(r.summary.pages, 1);
  assert.equal(r.summary.metadata.title, 'Owner Only');
  const raw = fs.readFileSync(r.output, 'utf8');
  assert.ok(!raw.includes('owner-only-pw'));
});

test('pdf-inspect：表单字段与链接注释计数；零页 PDF 不崩', async () => {
  const file = P('form.pdf');
  const doc = await PDFDocument.create();
  const p = doc.addPage([300, 200]);
  const form = doc.getForm();
  const tf = form.createTextField('name');
  tf.setText('x');
  tf.addToPage(p, { x: 10, y: 10, width: 100, height: 20 });
  // 手动挂一个 /Link 注释
  const link = doc.context.obj({
    Type: 'Annot', Subtype: 'Link', Rect: [10, 40, 100, 70], Border: [0, 0, 0],
    A: { Type: 'Action', S: 'URI', URI: 'https://example.com' },
  });
  const linkRef = doc.context.register(link);
  p.node.set(PDFName.of('Annots'), doc.context.obj([linkRef]));
  fs.writeFileSync(file, await doc.save());
  const out = O('form');
  const r = await inspectPdf(file, { outDir: out, report: 'json' });
  const j = JSON.parse(fs.readFileSync(r.output, 'utf8'));
  assert.equal(j.formFields, 1);
  assert.equal(j.links, 1);
  assert.equal(j.summary.formFields, 1);
  assert.equal(j.summary.links, 1);
  assert.deepEqual(j.summary.blankPages, [], '有表单/链接注释的页不是空白页');

  // 零页 PDF：页数 0，不崩
  const zero = P('zero.pdf');
  fs.writeFileSync(zero, makeZeroPagePdf());
  const rz = await inspectPdf(zero, { outDir: out });
  assert.equal(rz.summary.pages, 0);
  assert.ok(fs.existsSync(rz.output));
});

test('pdf-inspect：批量部分失败、损坏 PDF、非法参数与取消', async () => {
  const good = P('good.pdf');
  await buildTwoPagePdf(good);
  const bad = P('bad.pdf');
  fs.writeFileSync(bad, 'this is not a pdf');
  const out = O('errors');
  // 单文件损坏 → PDF_CORRUPT
  await rejectsCode(inspectPdf(bad, { outDir: out }), 'PDF_CORRUPT');
  // 批量：坏文件记入 items，好文件照样出报告
  const r = await inspectPdfs([good, bad], { outDir: out });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 1);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[1].ok, false);
  assert.equal(r.items[1].code, 'PDF_CORRUPT');
  assert.equal(r.outputs.length, 1);
  assert.ok(r.warnings.some((w) => w.includes('bad.pdf')));
  // 非 PDF 扩展名 → UNSUPPORTED_FILE
  const note = P('note.txt');
  fs.writeFileSync(note, 'x');
  await rejectsCode(inspectPdfs([note], { outDir: out }), 'UNSUPPORTED_FILE');
  // 非法报告格式 / 空列表 / 缺少输出目录
  await rejectsCode(inspectPdf(good, { outDir: out, report: 'html' }), 'INVALID_REPORT_FORMAT');
  await rejectsCode(inspectPdfs([], { outDir: out }), 'NO_FILES');
  await rejectsCode(inspectPdf(good, {}), 'OUT_DIR_REQUIRED');
  // 取消
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(inspectPdf(good, { outDir: out, signal: ac.signal }), 'CANCELLED');
});
