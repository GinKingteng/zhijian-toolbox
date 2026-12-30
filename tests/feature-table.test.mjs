// 1.2.0 新工具测试：O07 表格转换（table-convert）
// 运行：/Applications/裁页入画.app/Contents/Resources/bin/node --test tests/feature-table.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import ExcelJS from 'exceljs';
import { convertTables, MAX_TABLE_FILE_BYTES } from '../src/core/table-tools.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-feature-table-'));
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

async function buildWorkbook(file) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Data');
  ws.getRow(1).values = ['Name', 'Qty', 'Price'];
  ws.getRow(2).values = ['apple', 5, 1.5];
  // 带缓存结果的公式 → 取结果值 15
  ws.getCell('A3').value = { formula: 'SUM(B2:B4)', result: 15 };
  // 没有缓存结果的公式 → 留空并提示
  ws.getCell('A4').value = { formula: '1+1' };
  ws.getRow(5).values = ['00123', '=cmd|calc', -5];
  ws.getRow(6).values = ['a,b', 'quote"x', 'line1\nline2'];
  ws.getCell('A7').value = new Date(2024, 0, 2, 0, 0, 0);
  ws.getCell('B7').value = { richText: [{ text: 'rich' }, { text: 'Text' }] };
  ws.getCell('C7').value = { text: 'Link Text', hyperlink: 'https://example.com' };
  // 空行（应被裁掉）
  const ws2 = wb.addWorksheet('Second');
  ws2.getRow(1).values = ['x', 'y'];
  ws2.getRow(2).values = [1, 2];
  await wb.xlsx.writeFile(file);
}

test('xlsx → csv：多工作表（每表一文件）、公式结果/无缓存提示、富文本/超链接、BOM 与 CRLF、公式注入防护', async () => {
  const xlsx = P('book.xlsx');
  await buildWorkbook(xlsx);
  const out = O('xlsx-csv');
  const r = await convertTables([xlsx], { outDir: out, to: 'csv', sheet: 'all', sep: 'comma', bom: true, safe: true });
  assert.equal(r.ok, true);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[0].outputs.length, 2);
  assert.deepEqual(r.outputs.map((p) => path.basename(p)), ['book-Data.csv', 'book-Second.csv']);
  assert.equal(r.summary.length, 2);
  assert.equal(r.summary[0].sheet, 'Data');
  assert.equal(r.summary[0].rows, 7);
  assert.equal(r.summary[0].cols, 3);
  assert.equal(r.summary[1].sheet, 'Second');
  assert.equal(r.summary[1].rows, 2);
  const raw = await fsp.readFile(r.outputs[0]);
  // CSV 带 UTF-8 BOM
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const text = raw.toString('utf8').slice(1);
  assert.ok(text.includes('\r\n'), 'CSV 行尾应为 CRLF');
  const lines = text.split('\r\n');
  assert.equal(lines[0], 'Name,Qty,Price');
  assert.equal(lines[1], 'apple,5,1.5');
  // 公式取缓存结果 15；无缓存结果的公式留空
  assert.equal(lines[2], '15,,');
  assert.equal(lines[3], ',,');
  // 00123 是文本；=cmd|calc 公式注入防护加单引号；-5 是纯数字不加引号
  assert.equal(lines[4], '00123,\'=cmd|calc,-5');
  // 含分隔符/引号/换行的单元格按规则加引号
  assert.equal(lines[5], '"a,b","quote""x","line1\nline2"');
  // 日期 + 富文本 + 超链接（显示文本）
  const last = lines[6];
  assert.match(last, /^\d{4}-\d{2}-\d{2},richText,Link Text$/);
  // 无缓存结果公式有提示
  assert.ok(r.warnings && r.warnings.some((w) => w.includes('公式') && w.includes('缓存结果')));
  // 第二个工作表
  assert.equal((await fsp.readFile(r.outputs[1], 'utf8')).slice(1), 'x,y\r\n1,2\r\n');
  // 再跑一次 → 输出不被覆盖，重名追加 -2
  const r2 = await convertTables([xlsx], { outDir: out, to: 'csv' });
  assert.ok(path.basename(r2.outputs[0]).endsWith('-Data-2.csv') || path.basename(r2.outputs[0]) === 'book-Data-2.csv');
  // 关闭公式注入防护 → 不再加单引号
  const r3 = await convertTables([xlsx], { outDir: out, to: 'csv', safe: false, bom: false });
  const t3 = await fsp.readFile(r3.outputs[0], 'utf8');
  assert.ok(!t3.startsWith('\uFEFF'));
  assert.ok(t3.includes('=cmd|calc'));
  assert.ok(!t3.includes("'=cmd|calc"));
});

test('xlsx → csv/tsv：sheet=first、sep 选项、TSV 固定制表符且无 BOM', async () => {
  const xlsx = P('book2.xlsx');
  await buildWorkbook(xlsx);
  const out = O('xlsx-opts');
  // sheet=first → 只导出第一个工作表，单个文件不带表名
  const first = await convertTables([xlsx], { outDir: out, to: 'csv', sheet: 'first' });
  assert.deepEqual(first.outputs.map((p) => path.basename(p)), ['book2.csv']);
  assert.equal(first.summary.length, 1);
  assert.equal(first.summary[0].sheet, 'Data');
  // sep=semicolon：分隔符是 ;，含分号的文本加引号
  const semi = await convertTables([xlsx], { outDir: out, to: 'csv', sheet: 'first', sep: 'semicolon', bom: false });
  const st = await fsp.readFile(semi.outputs[0], 'utf8');
  assert.equal(st.split('\r\n')[0], 'Name;Qty;Price');
  // 分号分隔时 "a,b" 里没有分号，不需要引号；含分号/引号/换行的字段仍按规则加引号
  assert.ok(st.includes('a,b;"quote""x";"line1\nline2"'));
  // TSV：固定制表符、LF、不带 BOM、忽略 sep
  const tsv = await convertTables([xlsx], { outDir: out, to: 'tsv', sheet: 'first', sep: 'semicolon', bom: true });
  assert.equal(path.basename(tsv.outputs[0]), 'book2.tsv');
  const tt = await fsp.readFile(tsv.outputs[0], 'utf8');
  assert.ok(!tt.startsWith('\uFEFF'), 'TSV 不带 BOM');
  assert.ok(!tt.includes('\r\n'), 'TSV 行尾 LF');
  assert.equal(tt.split('\n')[0], 'Name\tQty\tPrice');
  assert.ok(tt.includes('00123\t\'=cmd|calc\t-5'));
  // 不支持的目标格式 / 选项非法
  await rejectsCode(convertTables([xlsx], { outDir: out, to: 'excel' }), 'INVALID_TARGET');
  await rejectsCode(convertTables([xlsx], { outDir: out, to: 'csv', sheet: 'all', sep: 'pipe' }), 'INVALID_SEP');
  await rejectsCode(convertTables([xlsx], { outDir: out, sheet: 'two' }), 'INVALID_SHEET');
  // xlsx → xlsx 明确提示
  await rejectsCode(convertTables([xlsx], { outDir: out, to: 'xlsx' }), 'SAME_FORMAT');
});

test('csv → xlsx：引号/字段内换行/BOM、数字恢复为数值 + 文本保持（=1+1 不是公式、前导 0 保留）、numFmt @', async () => {
  const csv = P('quoted.csv');
  fs.writeFileSync(csv, '\uFEFFName,Note\r\n"张三","a,b"\r\n"x ""y""","line1\nline2"\r\n=1+1,00123\r\n');
  const out = O('csv-xlsx');
  const r = await convertTables([csv], { outDir: out, to: 'xlsx' });
  assert.equal(r.ok, true);
  assert.equal(r.items[0].encoding, 'utf-8');
  assert.equal(path.basename(r.outputs[0]), 'quoted.xlsx');
  assert.deepEqual(r.summary[0], { output: r.outputs[0], sheet: 'quoted', rows: 4, cols: 2 });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.outputs[0]);
  const ws = wb.worksheets[0];
  assert.equal(ws.name, 'quoted');
  assert.equal(ws.getCell('A1').value, 'Name');
  assert.equal(ws.getCell('A2').value, '张三');
  assert.equal(ws.getCell('B2').value, 'a,b');
  assert.equal(ws.getCell('A3').value, 'x "y"');
  assert.equal(ws.getCell('B3').value, 'line1\nline2');
  // 字符串 '=1+1' 不会成为公式对象（读回仍是字符串，不是 {formula}）
  assert.equal(ws.getCell('A4').value, '=1+1');
  assert.equal(ws.getCell('B4').value, '00123');
  assert.equal(typeof ws.getCell('A4').value, 'string');
  assert.equal(ws.getCell('A4').formula, undefined);
  assert.equal(ws.getCell('A4').numFmt, '@');
  // 原 CSV 未被修改
  assert.ok((await fsp.readFile(csv, 'utf8')).startsWith('\uFEFFName,Note'));
});

test('csv/tsv → xlsx：GB18030、UTF-16LE BOM 与分隔符自动探测（分号）', async () => {
  const out = O('enc-xlsx');
  // GB18030：姓名,年龄\n张三,20\n
  const gb = Buffer.from('d0d5c3fb2cc4eac1e40ad5c5c8fd2c32300a', 'hex');
  const fgb = P('gbk.csv');
  fs.writeFileSync(fgb, gb);
  const r = await convertTables([fgb], { outDir: out, to: 'xlsx' });
  assert.equal(r.items[0].encoding, 'gb18030');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.outputs[0]);
  const ws = wb.worksheets[0];
  // 第二轮优化起：无前导零、≤15 位有效数字的纯数字文本（此处 '20'）恢复为数值类型（第二轮 G1 第 3 条）
  assert.deepEqual([ws.getCell('A1').value, ws.getCell('B1').value, ws.getCell('A2').value, ws.getCell('B2').value], ['姓名', '年龄', '张三', 20]);
  // UTF-16LE + BOM，分号分隔（csv 扩展名 → 自动探测分号）
  const f16 = P('utf16.csv');
  fs.writeFileSync(f16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a;b\n1;2\n', 'utf16le')]));
  const r2 = await convertTables([f16], { outDir: out, to: 'xlsx' });
  assert.equal(r2.items[0].encoding, 'utf-16le');
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.readFile(r2.outputs[0]);
  const ws2 = wb2.worksheets[0];
  // 纯数字文本 '1'/'2' 恢复为数值类型（第二轮 G1 第 3 条）
  assert.deepEqual([ws2.getCell('A1').value, ws2.getCell('B1').value, ws2.getCell('A2').value, ws2.getCell('B2').value], ['a', 'b', 1, 2]);
  // TSV 输入按制表符解析
  const tsv = P('in.tsv');
  fs.writeFileSync(tsv, 'k\tv\n1\t2\n3\t4\n');
  const r3 = await convertTables([tsv], { outDir: out, to: 'csv', bom: false });
  assert.equal((await fsp.readFile(r3.outputs[0], 'utf8')), 'k,v\r\n1,2\r\n3,4\r\n');
});

test('csv ↔ tsv 换分隔符；输入分隔符自动探测（分号 / 制表符）与输出 BOM/行尾差异', async () => {
  const out = O('swap');
  const csv = P('swap.csv');
  fs.writeFileSync(csv, 'a,b\n1,2\n');
  const t = await convertTables([csv], { outDir: out, to: 'tsv' });
  assert.equal(path.basename(t.outputs[0]), 'swap.tsv');
  assert.equal(await fsp.readFile(t.outputs[0], 'utf8'), 'a\tb\n1\t2\n');
  const tsv = P('swap2.tsv');
  fs.writeFileSync(tsv, 'a\tb\n1\t2\n');
  const c = await convertTables([tsv], { outDir: out, to: 'csv' });
  assert.equal(c.outputs[0], path.join(out, 'swap2.csv'));
  assert.equal(await fsp.readFile(c.outputs[0], 'utf8'), '\uFEFFa,b\r\n1,2\r\n');
  // csv 用分号分隔的输入，自动探测出 ;
  const semi = P('semi.csv');
  fs.writeFileSync(semi, 'a;b\n1;2\n');
  const c2 = await convertTables([semi], { outDir: out, to: 'csv', bom: false });
  assert.equal(await fsp.readFile(c2.outputs[0], 'utf8'), 'a,b\r\n1,2\r\n');
});

test('空工作簿 / 空文件 / 非法输入 / 大小上限 / 取消', async () => {
  const out = O('errors');
  // 空工作簿（有工作表但没有任何数据）
  const emptyWb = P('empty.xlsx');
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('Empty');
  await wb.xlsx.writeFile(emptyWb);
  await rejectsCode(convertTables([emptyWb], { outDir: out, to: 'csv' }), 'EMPTY_WORKBOOK');
  // 空 CSV 文件
  const emptyCsv = P('empty.csv');
  fs.writeFileSync(emptyCsv, '');
  await rejectsCode(convertTables([emptyCsv], { outDir: out, to: 'xlsx' }), 'EMPTY_FILE');
  // 只含空行的 CSV 也算空
  const blankCsv = P('blank.csv');
  fs.writeFileSync(blankCsv, '\n\r\n\n');
  await rejectsCode(convertTables([blankCsv], { outDir: out, to: 'xlsx' }), 'EMPTY_FILE');
  // 不支持的扩展名 / 不存在的文件 / 空列表
  const txt = P('note.txt');
  fs.writeFileSync(txt, 'x');
  await rejectsCode(convertTables([txt], { outDir: out, to: 'xlsx' }), 'UNSUPPORTED_FILE');
  await rejectsCode(convertTables([P('nope.csv')], { outDir: out, to: 'xlsx' }), 'FILE_NOT_FOUND');
  await rejectsCode(convertTables([], { outDir: out }), 'NO_FILES');
  // 超过 50MB 的稀疏文件
  const big = P('huge.csv');
  fs.closeSync(fs.openSync(big, 'w'));
  fs.truncateSync(big, MAX_TABLE_FILE_BYTES + 1);
  await rejectsCode(convertTables([big], { outDir: out, to: 'xlsx' }), 'FILE_TOO_LARGE');
  // 取消
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(convertTables([csvFile(out)], { outDir: out, to: 'xlsx', signal: ac.signal }), 'CANCELLED');
});

function csvFile(out) {
  const f = path.join(SRC, 'cancel.csv');
  fs.writeFileSync(f, 'a,b\n1,2\n');
  return f;
}
