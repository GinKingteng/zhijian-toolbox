// 1.2.0 新工具测试：F02 文件校验（file-checksum）与 F03 文本整理（text-tidy）
// 运行：/Applications/裁页入画.app/Contents/Resources/bin/node --test tests/feature-checksum-text.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { verifyFiles, tidyTexts, MAX_TEXT_FILE_BYTES } from '../src/core/file-tools.mjs';
import { TOOLS, getTool, defaultOptions } from '../src/core/tool-catalog.mjs';
import { normalizeOptions, normalizeResult } from '../src/core/run-utils.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-feature-checksum-text-'));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(SRC, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const P = (name) => path.join(SRC, name);
const O = (name) => path.join(OUT, name);
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');
const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

// ===========================================================================
// tool-catalog 契约：60 个工具（1.2.0 的 45 个 + 核心迭代三轮新增 15 个）
// ===========================================================================
test('tool-catalog：60 个工具；新工具 id/编号/分类/kind/选项默认值与中英标签；image-stitch 网格选项', () => {
  assert.equal(TOOLS.length, 60);
  const idx = (id) => TOOLS.findIndex((t) => t.id === id);
  // 新工具都在各自分类末尾，且保持分类计数：图片 15 / PDF 23 / Office 10 / OCR 4 / 网页 1 / 文件 7
  assert.equal(idx('image-idphoto'), idx('image-pipeline') + 1);
  assert.equal(idx('pdf-inspect'), idx('pdf-annotate') + 1);
  assert.equal(idx('table-convert'), idx('pptx-organize') + 1);
  assert.equal(idx('file-checksum'), idx('batch-rename') + 1);
  assert.equal(idx('text-tidy'), idx('batch-rename') + 2);
  // 每类工具数量
  const counts = {};
  for (const t of TOOLS) counts[t.cat] = (counts[t.cat] || 0) + 1;
  assert.deepEqual(counts, { image: 15, pdf: 23, office: 10, ocr: 4, web: 1, file: 7 });

  const check = (id, exp) => {
    const t = getTool(id);
    assert.ok(t, `存在工具 ${id}`);
    for (const k of ['cat', 'num', 'kind', 'multiple']) assert.equal(t[k], exp[k], `${id}.${k}`);
    assert.ok(t.name.zh && t.name.en, `${id} 名称有中英文`);
    assert.ok(t.desc.zh && t.desc.en, `${id} 描述有中英文`);
    assert.deepEqual(t.options.map((o) => o.key), exp.keys, `${id} 选项键`);
    assert.deepEqual(defaultOptions(t), exp.defaults, `${id} 选项默认值`);
    // 选项的中英文标签 / 选择项中英标签都要有
    for (const o of t.options) {
      assert.ok(o.label && o.label.zh && o.label.en, `${id}.${o.key} 标签双语`);
      assert.ok(o.type, `${id}.${o.key} type`);
      if (o.type === 'select') {
        for (const c of o.choices) assert.ok(c.value !== undefined && c.zh && c.en, `${id}.${o.key} 选择项 ${c.value} 双语`);
      }
      if (o.type === 'text' || o.type === 'textarea') assert.ok(o.placeholder && o.placeholder.zh !== undefined && o.placeholder.en !== undefined, `${id}.${o.key} placeholder`);
    }
    // 键不重复
    assert.equal(new Set(t.options.map((o) => o.key)).size, t.options.length, `${id} 选项键不重复`);
  };
  check('file-checksum', { cat: 'file', num: 'F02', kind: 'any', multiple: true, keys: ['algo', 'expected', 'report'], defaults: { algo: 'sha256', expected: '', report: true } });
  check('text-tidy', { cat: 'file', num: 'F03', kind: 'texts', multiple: true, keys: ['trim', 'dropEmpty', 'dedupe', 'sort', 'case', 'eol', 'mdTable', 'bom', 'stats'], defaults: { trim: true, dropEmpty: true, dedupe: false, sort: 'none', case: 'none', eol: 'keep', mdTable: false, bom: false, stats: true } });
  check('table-convert', { cat: 'office', num: 'O07', kind: 'tables', multiple: true, keys: ['to', 'sheet', 'sep', 'bom', 'safe', 'skipRows', 'textColumns'], defaults: { to: 'csv', sheet: 'all', sep: 'comma', bom: true, safe: true, skipRows: 0, textColumns: '' } });
  check('pdf-inspect', { cat: 'pdf', num: 'P18', kind: 'pdfs', multiple: true, keys: ['report', 'password'], defaults: { report: 'md', password: '' } });
  check('image-idphoto', { cat: 'image', num: 'I13', kind: 'images', multiple: false, keys: ['spec', 'dpi', 'custom', 'fit', 'pad', 'layout', 'layoutMode', 'perSheet', 'roster', 'dedupe', 'mirror', 'autoOrient', 'cropAnchor'], defaults: { spec: '1inch', dpi: 300, custom: '', fit: 'cover', pad: 'white', layout: 'single', layoutMode: 'per-file', perSheet: 0, roster: '', dedupe: false, mirror: false, autoOrient: false, cropAnchor: 'center' } });
  // idphoto 选项范围锁定
  const idPhoto = getTool('image-idphoto');
  const dpiOpt = idPhoto.options.find((o) => o.key === 'dpi');
  assert.deepEqual([dpiOpt.min, dpiOpt.max], [150, 600]);
  assert.deepEqual(idPhoto.options.find((o) => o.key === 'spec').choices.map((c) => c.value), ['1inch', 'big1inch', '2inch', 'small2inch', 'custom']);
  assert.deepEqual(idPhoto.options.find((o) => o.key === 'fit').choices.map((c) => c.value), ['cover', 'contain']);
  assert.deepEqual(idPhoto.options.find((o) => o.key === 'pad').choices.map((c) => c.value), ['white', 'transparent']);
  assert.deepEqual(idPhoto.options.find((o) => o.key === 'layout').choices.map((c) => c.value), ['single', 'photo6', 'photo5']);
  // image-stitch：新增 mode/cols/rows/bg，保持旧的 direction/gap/background/filename/format 与默认值
  const stitch = getTool('image-stitch');
  assert.deepEqual(stitch.options.map((o) => o.key), ['direction', 'mode', 'cols', 'rows', 'gap', 'background', 'bg', 'filename', 'format']);
  const sd = defaultOptions(stitch);
  assert.equal(sd.mode, 'auto');
  assert.equal(sd.cols, 3);
  assert.equal(sd.rows, 0);
  assert.equal(sd.gap, 0);
  assert.equal(sd.bg, '#ffffff');
  assert.equal(sd.direction, 'vertical');
  assert.equal(sd.format, 'png');
  assert.deepEqual(stitch.options.find((o) => o.key === 'mode').choices.map((c) => c.value), ['auto', 'grid', 'nine']);
  assert.deepEqual(stitch.options.find((o) => o.key === 'cols').min, 1);
  assert.deepEqual(stitch.options.find((o) => o.key === 'cols').max, 12);
  // PDF 体检的 password 是敏感键（名称含 password，供隐私方向剥离）
  assert.ok(getTool('pdf-inspect').options.some((o) => /password/i.test(o.key)));
  // 主进程 normalizeOptions 对 5 个新工具的归一：补默认值、数字夹到 min/max、开关归一
  assert.deepEqual(normalizeOptions('file-checksum', {}), { algo: 'sha256', expected: '', report: true });
  const tidyDefaults = normalizeOptions('text-tidy', { dedupe: 'yes', sort: 'desc' });
  assert.equal(tidyDefaults.trim, true);
  assert.equal(tidyDefaults.dedupe, true);
  assert.equal(tidyDefaults.sort, 'desc');
  assert.equal(tidyDefaults.eol, 'keep');
  assert.equal(tidyDefaults.mdTable, false);
  assert.equal(tidyDefaults.bom, false);
  const tabDefaults = normalizeOptions('table-convert', { to: 'tsv', safe: 'false' });
  assert.deepEqual([tabDefaults.to, tabDefaults.sheet, tabDefaults.sep, tabDefaults.bom, tabDefaults.safe], ['tsv', 'all', 'comma', true, false]);
  const idOpts = normalizeOptions('image-idphoto', { dpi: 999, spec: 'custom', fit: 'contain' });
  assert.deepEqual([idOpts.dpi, idOpts.spec, idOpts.fit, idOpts.pad, idOpts.layout], [600, 'custom', 'contain', 'white', 'single']);
  const pdfOpts = normalizeOptions('pdf-inspect', { password: 'pw', report: 'json' });
  assert.deepEqual([pdfOpts.password, pdfOpts.report], ['pw', 'json']);
  const stOpts = normalizeOptions('image-stitch', { mode: 'grid', cols: 2, bg: '#000000' });
  assert.deepEqual([stOpts.mode, stOpts.cols, stOpts.rows, stOpts.gap, stOpts.bg, stOpts.direction], ['grid', 2, 0, 0, '#000000', 'vertical']);
  // normalizeResult 从 output / outputs / items[].output 收集产物
  assert.deepEqual(normalizeResult({ output: '/x/校验报告.txt' }).outputs, ['/x/校验报告.txt']);
  assert.deepEqual(normalizeResult({ outputs: ['/x/a.csv', '/x/b.csv', '/x/a.csv'] }).outputs, ['/x/a.csv', '/x/b.csv']);
  assert.equal(normalizeResult({ items: [{ ok: false }, { ok: true }] }).failed, 1);
});

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

// ===========================================================================
// F02 file-checksum
// ===========================================================================
test('verifyFiles：空文件/SHA-256、SHA-1、MD5 已知值；无期望值只计算并出报告', async () => {
  const empty = P('empty.txt');
  fs.writeFileSync(empty, '');
  const out = O('ck-empty');
  const r = await verifyFiles([empty], { outDir: out, algo: 'sha256' });
  assert.equal(r.ok, true);
  assert.equal(r.algo, 'sha256');
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.hash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(it.status, 'unchecked');
  assert.equal(it.size, 0);
  assert.deepEqual({ matched: r.matched, mismatched: r.mismatched, unchecked: r.unchecked }, { matched: 0, mismatched: 0, unchecked: 1 });
  assert.equal(path.basename(r.output), '校验报告.txt');
  assert.ok(fs.existsSync(r.output));
  const report = fs.readFileSync(r.output, 'utf8');
  assert.ok(report.includes('empty.txt'));
  assert.ok(report.includes(it.hash));
  assert.ok(report.includes('unchecked'));
  assert.ok(report.includes('SHA-256'));

  const m = await verifyFiles([empty], { outDir: out, algo: 'md5', report: false });
  assert.equal(m.items[0].hash, 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(m.output, undefined);
  const s1 = await verifyFiles([empty], { outDir: out, algo: 'sha1', report: false });
  assert.equal(s1.items[0].hash, 'da39a3ee5e6b4b0d3255bfef95601890afd80709');
  await rejectsCode(verifyFiles([empty], { outDir: out, algo: 'sha512' }), 'INVALID_ALGO');
});

test('verifyFiles：单文件裸哈希比对（大小写不敏感）、不一致、长度不符被忽略', async () => {
  const f = P('data1.bin');
  const buf = Buffer.from('hello world\n');
  fs.writeFileSync(f, buf);
  const h = sha256(buf);
  const out = O('ck-single');
  // 大写哈希也一致
  const ok = await verifyFiles([f], { outDir: out, expected: h.toUpperCase(), report: false });
  assert.equal(ok.items[0].status, 'matched');
  assert.equal(ok.matched, 1);
  assert.deepEqual(ok.items[0].expected, [h]);
  // 不一致
  const bad = await verifyFiles([f], { outDir: out, expected: '0'.repeat(64), report: false });
  assert.equal(bad.items[0].status, 'mismatched');
  assert.equal(bad.mismatched, 1);
  // 32 位 MD5 填在 SHA-256 下 → 被忽略，标 unchecked 并提示
  const wrongLen = await verifyFiles([f], { outDir: out, expected: 'd41d8cd98f00b204e9800998ecf8427e', report: false });
  assert.equal(wrongLen.items[0].status, 'unchecked');
  assert.equal(wrongLen.ignored, 1);
  assert.ok(wrongLen.warnings && wrongLen.warnings.some((w) => w.includes('已忽略')));
  // 注释行/空行忽略
  const withComment = await verifyFiles([f], { outDir: out, expected: `# checksum\n\n${h}`, report: false });
  assert.equal(withComment.items[0].status, 'matched');
  assert.equal(withComment.ignored, 0);
});

test('verifyFiles：多文件「哈希 文件名」按文件名匹配；未匹配的标 unchecked；裸哈希不参与', async () => {
  const a = P('a.txt');
  const b = P('b.TXT');
  const c = P('c.txt');
  fs.writeFileSync(a, 'alpha');
  fs.writeFileSync(b, 'beta');
  fs.writeFileSync(c, 'gamma');
  const ha = sha256(fs.readFileSync(a));
  const hb = sha256(fs.readFileSync(b));
  const out = O('ck-multi');
  // b.TXT 用 b.txt 去匹配：不区分大小写
  const expected = `${ha}  a.txt\n${'f'.repeat(64)}  b.txt\n${'1'.repeat(64)}  missing.txt\n${'2'.repeat(64)}\n`;
  const r = await verifyFiles([a, b, c], { outDir: out, expected });
  const byName = Object.fromEntries(r.items.map((x) => [x.name, x]));
  assert.equal(byName['a.txt'].status, 'matched');
  assert.equal(byName['b.TXT'].status, 'mismatched');
  assert.equal(byName['c.txt'].status, 'unchecked');
  assert.deepEqual({ matched: r.matched, mismatched: r.mismatched, unchecked: r.unchecked }, { matched: 1, mismatched: 1, unchecked: 1 });
  assert.ok(r.warnings.some((w) => w.includes('多文件')), '多文件里裸哈希应有提示');
  assert.ok(r.warnings.some((w) => w.includes('missing.txt')), '未匹配的期望文件名应有提示');
  const report = fs.readFileSync(r.output, 'utf8');
  assert.ok(report.includes('matched') && report.includes('mismatched') && report.includes('unchecked'));
  assert.ok(report.includes(ha));
  // 第二次运行：报告重名 → 校验报告-2.txt，不覆盖
  const r2 = await verifyFiles([a], { outDir: out, expected: ha });
  assert.equal(path.basename(r2.output), '校验报告-2.txt');
  assert.ok(fs.existsSync(r.output));
  // 路径形式的期望文件名（sub/x.txt）也能按 basename 匹配
  const r3 = await verifyFiles([a], { outDir: out, expected: `${ha} *sub/dir/a.txt`, report: false });
  assert.equal(r3.items[0].status, 'matched');
  // MD5 与 SHA-1 同样支持「哈希 文件名」
  const r4 = await verifyFiles([a, b], { outDir: out, algo: 'md5', expected: `${md5(fs.readFileSync(a))}  a.txt\n${md5(fs.readFileSync(b))}  b.TXT`, report: false });
  assert.deepEqual([r4.matched, r4.mismatched], [2, 0]);
  const r5 = await verifyFiles([a], { outDir: out, algo: 'sha1', expected: `${sha1(fs.readFileSync(a))}  a.txt`, report: false });
  assert.equal(r5.items[0].status, 'matched');
});

test('verifyFiles：大文件分块流式哈希与取消', async () => {
  const big = P('big.bin');
  const buf = crypto.randomBytes(3 * 1024 * 1024 + 123);
  fs.writeFileSync(big, buf);
  const out = O('ck-big');
  const r = await verifyFiles([big], { outDir: out, expected: sha256(buf), report: false });
  assert.equal(r.items[0].status, 'matched');
  assert.equal(r.items[0].size, buf.length);
  // 已取消的信号：直接 CANCELLED
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(verifyFiles([big], { outDir: out, signal: ac.signal }), 'CANCELLED');
  // isCancelled 回调：在开始时返回 true → CANCELLED
  await rejectsCode(verifyFiles([big], { outDir: out, isCancelled: () => true }), 'CANCELLED');
  // 输入不存在 / 空列表
  await rejectsCode(verifyFiles([], { outDir: out }), 'NO_FILES');
  await rejectsCode(verifyFiles([P('nope.bin')], { outDir: out }), 'FILE_NOT_FOUND');
});

// ===========================================================================
// F03 text-tidy
// ===========================================================================
test('tidyTexts：trim/dropEmpty/dedupe/sort asc/case lower/eol crlf/bom/stats', async () => {
  const f = P('sample.txt');
  fs.writeFileSync(f, '  Beta  \n  alpha\n\n  alpha  \nGamma\n');
  const out = O('tidy-basic');
  const r = await tidyTexts([f], { outDir: out, trim: true, dropEmpty: true, dedupe: true, sort: 'asc', case: 'lower', eol: 'crlf', bom: true, stats: true });
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.mode, 'txt');
  assert.equal(path.basename(it.output), 'sample.tidy.txt');
  assert.equal(it.encoding, 'utf-8');
  const text = fs.readFileSync(it.output, 'utf8');
  assert.equal(text, '\uFEFFalpha\r\nbeta\r\ngamma\r\n');
  assert.equal(it.stats.lines, 3);
  assert.equal(it.stats.chars, 'alphabetagamma'.length);
  assert.equal(it.stats.uniqueLines, 3);
  assert.equal(it.stats.removedEmpty, 1);
  assert.equal(it.stats.duplicatesRemoved, 1);
  assert.equal(it.stats.originalLines, 5);
  assert.equal(r.stats.lines, 3);
  assert.ok(r.notes.join(' ').includes('3 行'));
  // 原文件没被改
  assert.equal(fs.readFileSync(f, 'utf8'), '  Beta  \n  alpha\n\n  alpha  \nGamma\n');
  // 同名输出第二次 → sample.tidy-2.txt（不覆盖）
  const r2 = await tidyTexts([f], { outDir: out });
  assert.equal(path.basename(r2.items[0].output), 'sample.tidy-2.txt');
});

test('tidyTexts：数字排序（行首数值，非数字行最后）、大小写 title/upper、eol keep', async () => {
  const f = P('nums.txt');
  fs.writeFileSync(f, '10 apple\n2 banana\nabc\n1.5 cherry\n-3 delta\n');
  const out = O('tidy-sort');
  const r = await tidyTexts([f], { outDir: out, sort: 'num', eol: 'lf' });
  const text = fs.readFileSync(r.items[0].output, 'utf8');
  assert.equal(text, '-3 delta\n1.5 cherry\n2 banana\n10 apple\nabc\n');
  // desc：字符串降序
  const f2 = P('words.txt');
  fs.writeFileSync(f2, 'apple\nbanana\ncherry\n');
  const r2 = await tidyTexts([f2], { outDir: out, sort: 'desc' });
  assert.equal(fs.readFileSync(r2.items[0].output, 'utf8'), 'cherry\nbanana\napple\n');
  // title / upper
  const f3 = P('case.txt');
  fs.writeFileSync(f3, 'hello wORLD\nfoo-bar\n');
  const r3 = await tidyTexts([f3], { outDir: out, case: 'title' });
  assert.equal(fs.readFileSync(r3.items[0].output, 'utf8'), 'Hello World\nFoo-bar\n');
  const r4 = await tidyTexts([f3], { outDir: out, case: 'upper' });
  assert.equal(fs.readFileSync(r4.items[0].output, 'utf8'), 'HELLO WORLD\nFOO-BAR\n');
  const r5 = await tidyTexts([f3], { outDir: out, case: 'lower' });
  assert.equal(fs.readFileSync(r5.items[0].output, 'utf8'), 'hello world\nfoo-bar\n');
  // eol=keep：CRLF 输入 → CRLF 输出
  const f4 = P('crlf.txt');
  fs.writeFileSync(f4, 'a\r\nb\r\n');
  const r6 = await tidyTexts([f4], { outDir: out, eol: 'keep' });
  assert.equal(fs.readFileSync(r6.items[0].output, 'utf8'), 'a\r\nb\r\n');
  assert.equal(r6.items[0].eol, 'crlf');
  // 没有结尾换行的输入：输出也不加
  const f5 = P('noend.txt');
  fs.writeFileSync(f5, 'x\ny');
  const r7 = await tidyTexts([f5], { outDir: out });
  assert.equal(fs.readFileSync(r7.items[0].output, 'utf8'), 'x\ny');
});

test('tidyTexts：编码自动识别（UTF-8 BOM / GB18030 / UTF-16LE BOM）', async () => {
  const out = O('tidy-enc');
  // GB18030：中文测试\n第二行\n
  const gb = Buffer.from('d6d0cec4b2e2cad40ab5dab6fed0d00a', 'hex');
  const fgb = P('gbk.txt');
  fs.writeFileSync(fgb, gb);
  const r = await tidyTexts([fgb], { outDir: out });
  assert.equal(r.items[0].encoding, 'gb18030');
  assert.equal(fs.readFileSync(r.items[0].output, 'utf8'), '中文测试\n第二行\n');
  // UTF-16LE 带 BOM
  const f16 = P('utf16.txt');
  fs.writeFileSync(f16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Hello\n世界\n', 'utf16le')]));
  const r2 = await tidyTexts([f16], { outDir: out });
  assert.equal(r2.items[0].encoding, 'utf-16le');
  assert.equal(fs.readFileSync(r2.items[0].output, 'utf8'), 'Hello\n世界\n');
  // UTF-8 带 BOM（BOM 不进入内容）
  const f8 = P('utf8bom.txt');
  fs.writeFileSync(f8, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('A\nB\n')]));
  const r3 = await tidyTexts([f8], { outDir: out });
  assert.equal(r3.items[0].encoding, 'utf-8');
  assert.equal(fs.readFileSync(r3.items[0].output, 'utf8'), 'A\nB\n');
  // 批量混合：都成功
  const r4 = await tidyTexts([fgb, f16, f8], { outDir: out });
  assert.equal(r4.items.filter((x) => x.ok).length, 3);
  assert.equal(r4.failed, 0);
  assert.equal(r4.stats.files, 3);
});

test('tidyTexts：Markdown 表格 → xlsx（多表多工作表、转义、对齐、缺列补齐、表头加粗）', async () => {
  const f = P('tables.md');
  fs.writeFileSync(f, [
    '# 标题',
    '',
    '| 名称 | 数量 | 备注 |',
    '| :--- | ---: | :---: |',
    '| apple | 5 | a\\|b |',
    '| banana | 10 |',
    '',
    '普通文字',
    '',
    '| x | y |',
    '| --- | --- |',
    '| 1 | 2 |',
    '| 3 |',
    '',
  ].join('\n'));
  const out = O('tidy-md');
  const r = await tidyTexts([f], { outDir: out, mdTable: true });
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.mode, 'xlsx');
  assert.equal(path.basename(it.output), 'tables.xlsx');
  assert.equal(it.tables, 2);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(it.output);
  assert.equal(wb.worksheets.length, 2);
  const ws1 = wb.worksheets[0];
  assert.equal(ws1.name, 'Table1');
  assert.equal(ws1.getCell('A1').value, '名称');
  assert.equal(ws1.getCell('A1').font && ws1.getCell('A1').font.bold, true);
  assert.equal(ws1.getCell('A2').value, 'apple');
  assert.equal(ws1.getCell('B2').value, '5');
  assert.equal(ws1.getCell('C2').value, 'a|b');
  assert.equal(ws1.getCell('A3').value, 'banana');
  assert.equal(ws1.getCell('B3').value, '10');
  assert.equal(ws1.getCell('C3').value ?? '', '');
  assert.equal(ws1.getCell('A2').alignment && ws1.getCell('A2').alignment.horizontal, 'left');
  assert.equal(ws1.getCell('B2').alignment && ws1.getCell('B2').alignment.horizontal, 'right');
  assert.equal(ws1.getCell('C2').alignment && ws1.getCell('C2').alignment.horizontal, 'center');
  const ws2 = wb.worksheets[1];
  assert.equal(ws2.name, 'Table2');
  assert.deepEqual(['A1', 'B1', 'A2', 'B2', 'A3', 'B3'].map((c) => ws2.getCell(c).value ?? ''), ['x', 'y', '1', '2', '3', '']);
  // 表格文字里以 = 开头的内容不会变成公式（按文本写入）
  const f2 = P('formula.md');
  fs.writeFileSync(f2, '| a | b |\n| --- | --- |\n| =1+1 | +cmd |\n');
  const r2 = await tidyTexts([f2], { outDir: out, mdTable: true });
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.readFile(r2.items[0].output);
  assert.equal(wb2.worksheets[0].getCell('A2').value, '=1+1');
  assert.equal(wb2.worksheets[0].getCell('B2').value, '+cmd');
});

test('tidyTexts：mdTable 开启但没有表格 → 正常输出文本并说明；空文件与大小上限', async () => {
  const f = P('plain.txt');
  fs.writeFileSync(f, 'no table\nline two\n');
  const out = O('tidy-md-none');
  const r = await tidyTexts([f], { outDir: out, mdTable: true });
  assert.equal(r.items[0].mode, 'txt');
  assert.ok(r.items[0].output.endsWith('.tidy.txt'));
  assert.ok(r.items[0].note && r.items[0].note.includes('未识别到 Markdown 表格'));
  assert.ok(r.warnings.some((w) => w.includes('未识别到 Markdown 表格')));
  // 空文件
  const empty = P('empty.txt');
  fs.writeFileSync(empty, '');
  await rejectsCode(tidyTexts([empty], { outDir: out }), 'EMPTY_FILE');
  // 超过 50MB 的单文件（稀疏文件不占磁盘）
  const big = P('huge.txt');
  fs.closeSync(fs.openSync(big, 'w'));
  fs.truncateSync(big, MAX_TEXT_FILE_BYTES + 1);
  await rejectsCode(tidyTexts([big], { outDir: out }), 'FILE_TOO_LARGE');
  await rejectsCode(tidyTexts([], { outDir: out }), 'NO_FILES');
  await rejectsCode(tidyTexts([f], { outDir: out, sort: 'random' }), 'INVALID_SORT');
  await rejectsCode(tidyTexts([f], { outDir: out, case: 'camel' }), 'INVALID_CASE');
  await rejectsCode(tidyTexts([f], { outDir: out, eol: 'cr' }), 'INVALID_EOL');
  // 取消
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(tidyTexts([f], { outDir: out, signal: ac.signal }), 'CANCELLED');
});
