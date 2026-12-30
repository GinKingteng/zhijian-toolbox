// 指间轻转 · 第三轮优化 C2（真实场景补缺口）：跨表纵向拼接 / 按关键列合并 / 对账差异 / 列脱敏
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test tests/feature-realworld-table-merge.test.mjs
// 夹具全部自造（合成表格），写入 os.tmpdir 并在结束时清理；原文件不被修改由断言保护。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { mergeTables } from '../src/core/table-merge.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-realworld-table-merge-'));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(SRC, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function newOut() {
  seq += 1;
  const d = path.join(OUT, `case-${seq}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const P = (name) => path.join(SRC, name);
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function csvCell(v) {
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function writeCsv(name, rows, opts = {}) {
  const file = P(name);
  const { delimiter = ',', bom = true } = opts;
  const text = rows.map((r) => r.map(csvCell).join(delimiter)).join('\r\n') + '\r\n';
  fs.writeFileSync(file, (bom ? '\uFEFF' : '') + text, 'utf8');
  return file;
}
function writeTsv(name, rows) {
  const file = P(name);
  const text = rows.map((r) => r.map(csvCell).join('\t')).join('\n') + '\n';
  fs.writeFileSync(file, text, 'utf8');
  return file;
}
async function writeXlsx(name, headers, rows, sheetName = 'Sheet1') {
  const file = P(name);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.addRow(headers);
  for (const r of rows) ws.addRow(r);
  await wb.xlsx.writeFile(file);
  return file;
}
async function readSheet(file, index = 0) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[index];
  assert.ok(ws, `工作簿里缺第 ${index + 1} 个工作表：${file}`);
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r += 1) {
    const row = [];
    for (let c = 1; c <= ws.columnCount; c += 1) {
      const v = ws.getRow(r).getCell(c).value;
      row.push(v === null || v === undefined ? '' : v);
    }
    rows.push(row);
  }
  return { wb, ws, rows, sheetNames: wb.worksheets.map((w) => w.name) };
}
async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

test('append：按列名对齐（列序=首表+新列）、新列补空、CSV/XLSX 混用且 0301/长号码保持文本', async () => {
  const a = await writeXlsx('a.xlsx', ['学号', '姓名', '电话'], [
    ['0301', '张三', '13812341234'],
    ['0302', '李四', '13800001111'],
  ]);
  const b = writeCsv('b.csv', [
    [' 姓名 ', '学号', '备注', '身份证号'],
    ['王五', '0303', '新转入', '110101199003071234'],
    ['赵六', '0304', '', ''],
  ]);
  const before = [sha(a), sha(b)];
  const r = await mergeTables([a, b], { outDir: newOut(), action: 'append' });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'append');
  assert.equal(path.basename(r.output), 'a-拼接.xlsx');
  assert.deepEqual(r.outputs, [r.output]);
  assert.equal(r.totalRows, 4);
  assert.deepEqual(r.columns, ['学号', '姓名', '电话', '备注', '身份证号']);
  assert.equal(r.files.length, 2);
  assert.equal(r.files[0].rows, 2);
  assert.equal(r.files[1].rows, 2);

  const { rows } = await readSheet(r.output);
  assert.deepEqual(rows[0], ['学号', '姓名', '电话', '备注', '身份证号']);
  assert.deepEqual(rows[1], ['0301', '张三', '13812341234', '', '']);
  assert.deepEqual(rows[2], ['0302', '李四', '13800001111', '', '']);
  assert.deepEqual(rows[3], ['0303', '王五', '', '新转入', '110101199003071234']);
  assert.deepEqual(rows[4], ['0304', '赵六', '', '', '']);
  assert.equal(typeof rows[3][0], 'string', '0303 必须是字符串');
  assert.equal(typeof rows[3][4], 'string', '18 位号码必须是字符串');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.output);
  const ws = wb.worksheets[0];
  assert.equal(ws.getCell('A4').value, '0303');
  assert.equal(ws.getCell('A4').numFmt, '@');
  assert.equal(ws.getCell('E4').numFmt, '@');
  assert.equal(sha(a), before[0], '原 xlsx 不应被修改');
  assert.equal(sha(b), before[1], '原 csv 不应被修改');

  // 默认 action=append；同名输出不覆盖，追加 -2
  const out2 = newOut();
  const rDefault = await mergeTables([a, b], { outDir: out2 });
  assert.equal(path.basename(rDefault.output), 'a-拼接.xlsx');
  const rAgain = await mergeTables([a, b], { outDir: out2 });
  assert.equal(path.basename(rAgain.output), 'a-拼接-2.xlsx');
  assert.equal(fs.existsSync(rDefault.output) && fs.existsSync(rAgain.output), true);

  // outputName 覆盖输出文件名（自动补 .xlsx）
  const rNamed = await mergeTables([a, b], { outDir: newOut(), outputName: '汇总-2026.xlsx' });
  assert.equal(path.basename(rNamed.output), '汇总-2026.xlsx');

  // 只给一张表也允许 append（输出一份列对齐的副本）
  const rOne = await mergeTables([a], { outDir: newOut() });
  assert.equal(rOne.totalRows, 2);
  assert.deepEqual(rOne.columns, ['学号', '姓名', '电话']);
});

test('append：TSV 与 UTF-16LE BOM 分号 CSV 输入、表头去空格后对齐、分号自动探测', async () => {
  const a = await writeXlsx('enc-a.xlsx', ['学号', '班级'], [['0301', '1班']]);
  const tsv = writeTsv('enc-c.tsv', [
    [' 学号 ', ' 备注 '],
    ['0302', 'TSV 新列'],
  ]);
  const f16 = P('enc-b.csv');
  fs.writeFileSync(f16, Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('学号;班级\r\n0303;2班\r\n', 'utf16le'),
  ]));
  const r = await mergeTables([a, f16, tsv], { outDir: newOut() });
  assert.deepEqual(r.columns, ['学号', '班级', '备注']);
  const { rows } = await readSheet(r.output);
  assert.deepEqual(rows.slice(1), [
    ['0301', '1班', ''],
    ['0303', '2班', ''],
    ['0302', '', 'TSV 新列'],
  ]);
});

test('join：按学号带出姓名/班级，重复键取首并 warning，未匹配留空，冲突列 _2，输出合并报告', async () => {
  const main = await writeXlsx('join-main.xlsx', ['学号', '姓名', '数学'], [
    ['0301', '张三', '90'],
    ['0302', '李四', '80'],
    ['0305', '王五', '70'],
  ]);
  const attach = writeCsv('join-attach.csv', [
    ['学号', '姓名', '班级'],
    [' 0301 ', '张三丰', '1班'],
    ['0301', '重复名', '2班'],
    ['0302', '李四', '1班'],
    ['0309', '附外人', '3班'],
  ]);
  const r = await mergeTables([main, attach], { outDir: newOut(), action: 'join', keyColumn: '学号' });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'join');
  assert.equal(path.basename(r.output), 'join-main-合并.xlsx');
  assert.equal(path.basename(r.report), 'join-main-合并报告.txt');
  assert.deepEqual(r.outputs, [r.output, r.report]);
  assert.deepEqual(r.columns, ['学号', '姓名', '数学', '姓名_2', '班级']);
  assert.equal(r.matched, 2);
  assert.equal(r.unmatched, 1);
  assert.equal(r.duplicateKeys, 1);
  assert.equal(r.files.length, 2);
  assert.equal(r.files[0].role, 'main');
  assert.equal(r.files[1].role, 'attach');
  assert.ok(r.warnings.some((w) => w.includes('重复键') && w.includes('0301')), `应警告重复键：${r.warnings.join(' | ')}`);

  const { rows } = await readSheet(r.output);
  assert.deepEqual(rows[0], ['学号', '姓名', '数学', '姓名_2', '班级']);
  assert.deepEqual(rows[1], ['0301', '张三', 90, '张三丰', '1班']);
  assert.deepEqual(rows[2], ['0302', '李四', 80, '李四', '1班']);
  assert.deepEqual(rows[3], ['0305', '王五', 70, '', '']);

  const report = await fsp.readFile(r.report, 'utf8');
  for (const kw of ['匹配', '未匹配', '重复键', '缺列', '学号', '0305', '0309', 'join-attach.csv']) {
    assert.ok(report.includes(kw), `报告应包含「${kw}」：\n${report}`);
  }

  // 指定 valueColumns：只带入指定列（重复列名去重）；缺失列 warning + 报告「缺列」
  const r2 = await mergeTables([main, attach], { outDir: newOut(), action: 'join', keyColumn: '学号', valueColumns: '班级,班级,不存在的列' });
  assert.deepEqual(r2.columns, ['学号', '姓名', '数学', '班级']);
  assert.ok(r2.warnings.some((w) => w.includes('缺少列') && w.includes('不存在的列')), `应警告缺列：${r2.warnings.join(' | ')}`);
  const rows2 = (await readSheet(r2.output)).rows;
  assert.deepEqual(rows2[1], ['0301', '张三', 90, '1班']);
  const report2 = await fsp.readFile(r2.report, 'utf8');
  assert.ok(report2.includes('缺列') && report2.includes('不存在的列'));

  // 三表：其余表都按 key 追加到主表右侧
  const attach2 = await writeXlsx('join-attach2.xlsx', ['学号', '电话'], [
    ['0301', '13812341234'],
    ['0305', '13800001111'],
  ]);
  const r3 = await mergeTables([main, attach, attach2], { outDir: newOut(), action: 'join', keyColumn: '学号' });
  assert.deepEqual(r3.columns, ['学号', '姓名', '数学', '姓名_2', '班级', '电话']);
  const rows3 = (await readSheet(r3.output)).rows;
  assert.deepEqual(rows3[1], ['0301', '张三', 90, '张三丰', '1班', '13812341234']);
  assert.deepEqual(rows3[2], ['0302', '李四', 80, '李四', '1班', '']);
  assert.deepEqual(rows3[3], ['0305', '王五', 70, '', '', '13800001111']);
  assert.equal(r3.matched, 3);
  assert.equal(r3.unmatched, 0);
});

test('diff：仅在主表/仅在附表/不一致/一致四种；三 sheet、报告汇总与数值等价比较；重复键按出现顺序配对、不丢行', async () => {
  const main = await writeXlsx('diff-main.xlsx', ['运单号', '重量', '运费', '备注'], [
    ['A001', '1.0', '10', 'ok'],
    ['A002', '2.0', '20', 'ok'],
    ['A003', '3.0', '30', '仅主'],
    [' A005 ', '5.0', '50', '空格键'],
    ['A006', '6.0', ' 60 ', '空格值'],
  ]);
  const other = writeCsv('diff-other.csv', [
    ['运单号', '重量', '运费'],
    ['A001', '1.0', '10'],
    ['A002', '2.0', '25'],
    ['A004', '4.0', '40'],
    ['A004', '4.0', '999'],
    ['A005', '5.0', '50'],
    ['A006', '6.0', '60'],
  ]);
  const r = await mergeTables([main, other], { outDir: newOut(), action: 'diff', keyColumn: '运单号' });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'diff');
  assert.equal(path.basename(r.output), 'diff-main-对账差异.xlsx');
  assert.equal(path.basename(r.report), 'diff-main-对账差异报告.txt');
  assert.deepEqual(r.outputs, [r.output, r.report]);
  assert.deepEqual(r.columns, ['重量', '运费']);
  assert.deepEqual(r.sheets, [
    { sheet: '仅在主表', rows: 1 },
    { sheet: '仅在附表', rows: 2 },
    { sheet: '不一致', rows: 1 },
  ]);
  assert.deepEqual(r.keys, {
    main: 5,
    other: 6,
    mainKeys: 5,
    otherKeys: 5,
    union: 6,
    common: 4,
    onlyMain: 1,
    onlyOther: 2,
    onlyMainKeys: 1,
    onlyOtherKeys: 1,
    mismatch: 1,
    mismatchRows: 1,
    same: 3,
    paired: 4,
    dupMain: 0,
    dupOther: 1,
  });
  assert.equal(r.totalRows, 6);
  assert.ok(r.warnings.some((w) => w.includes('重复键') && w.includes('A004')), `应警告重复键：${r.warnings.join(' | ')}`);

  const wb = await readSheet(r.output);
  assert.deepEqual(wb.sheetNames, ['仅在主表', '仅在附表', '不一致']);
  const onlyMain = await readSheet(r.output, 0);
  assert.deepEqual(onlyMain.rows[0], ['运单号', '重量', '运费', '备注']);
  assert.deepEqual(onlyMain.rows.slice(1), [['A003', '3.0', '30', '仅主']]);
  const onlyOther = await readSheet(r.output, 1);
  assert.deepEqual(onlyOther.rows[0], ['运单号', '重量', '运费']);
  assert.deepEqual(onlyOther.rows.slice(1), [['A004', '4.0', '40'], ['A004', '4.0', '999']], '附表重复键 A004 两行都保留，不丢行');
  const mismatch = await readSheet(r.output, 2);
  assert.deepEqual(mismatch.rows[0], ['运单号', '列', '主表值', '附表值']);
  assert.deepEqual(mismatch.rows.slice(1), [['A002', '运费', '20', '25']]);
  const allDiffText = JSON.stringify([onlyMain.rows, onlyOther.rows, mismatch.rows]);
  assert.ok(!allDiffText.includes('A001') && !allDiffText.includes('A005') && !allDiffText.includes('A006'), '一致的键不应出现在差异表里');

  const report = await fsp.readFile(r.report, 'utf8');
  for (const kw of ['仅在主表', '仅在附表', '不一致', '重量', '运费', '一致', '仅在主表：1', '仅在附表：2', '不一致：1']) {
    assert.ok(report.includes(kw), `报告应包含「${kw}」：\n${report}`);
  }

  // 指定 valueColumns=重量：4 个共同键的重量都一致 → 不一致 0（A002 的运费差不比）
  const r2 = await mergeTables([main, other], { outDir: newOut(), action: 'diff', keyColumn: '运单号', valueColumns: '重量' });
  assert.deepEqual(r2.columns, ['重量']);
  assert.deepEqual(r2.sheets, [
    { sheet: '仅在主表', rows: 1 },
    { sheet: '仅在附表', rows: 2 },
    { sheet: '不一致', rows: 0 },
  ]);
  assert.equal(r2.keys.same, 4);

  // 指定了缺失的比对列：warning 并跳过；剩余列仍比对
  const r3 = await mergeTables([main, other], { outDir: newOut(), action: 'diff', keyColumn: '运单号', valueColumns: '运费,缺失列' });
  assert.deepEqual(r3.columns, ['运费']);
  assert.ok(r3.warnings.some((w) => w.includes('缺失列')), `应警告缺失列：${r3.warnings.join(' | ')}`);
  assert.equal(r3.sheets[2].rows, 1);
});

test('mask auto：手机号/身份证/邮箱/姓名/地址/无法识别→***，空值留空，原名-脱敏.xlsx 且原件不动；请求列有找不到的 → 不输出脱敏文件', async () => {
  const src = await writeXlsx('mask.xlsx', ['姓名', '电话', '身份证', '邮箱', '地址', '备注', 'EnglishName'], [
    ['张三', '13812341234', '110101199003071234', 'zhangsan@example.com', '北京市朝阳区建国路88号', '普通备注', 'Alice'],
    ['李四', '13800001111', '11010119900307123X', 'lisi@test.cn', '上海市浦东新区世纪大道1号', '', 'Bob'],
    ['王五', '021-12345678', '12345', 'not-an-email', '短地址', '说明', 'Charlie'],
  ]);
  const before = sha(src);
  const r = await mergeTables([src], {
    outDir: newOut(),
    action: 'mask',
    maskColumns: '姓名,电话,身份证,邮箱,地址,备注',
    maskMode: 'auto',
  });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'mask');
  assert.equal(path.basename(r.output), 'mask-脱敏.xlsx');
  assert.equal(path.basename(r.report), '脱敏报告.txt');
  assert.ok(r.outputs.includes(r.output) && r.outputs.includes(r.report));
  assert.equal(r.totalRows, 3);
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].ok, true);
  assert.equal(r.files[0].output, r.output);
  assert.deepEqual(r.files[0].columns, ['姓名', '电话', '身份证', '邮箱', '地址', '备注', 'EnglishName']);
  assert.equal(r.files[0].maskedColumns[0].column, '姓名');
  assert.equal(r.files[0].maskedColumns[1].column, '电话');
  assert.deepEqual(r.files[0].maskedColumns[1].rules, { phone: 2, full: 1 });
  assert.deepEqual(r.files[0].missingColumns, []);

  const { rows } = await readSheet(r.output);
  assert.deepEqual(rows[0], ['姓名', '电话', '身份证', '邮箱', '地址', '备注', 'EnglishName']);
  assert.deepEqual(rows[1], ['张*', '138****1234', '110101********1234', 'z***@example.com', '北京市朝阳区***', '***', 'Alice']);
  assert.deepEqual(rows[2], ['李*', '138****1111', '110101********123X', 'l***@test.cn', '上海市浦东新***', '', 'Bob']);
  assert.deepEqual(rows[3], ['王*', '***', '***', '***', '短地址***', '***', 'Charlie']);

  const report = await fsp.readFile(r.report, 'utf8');
  for (const kw of ['姓名', '电话', '身份证', '邮箱', '地址', '备注', '手机号', '身份证', '邮箱', '地址', '全部 ***']) {
    assert.ok(report.includes(kw), `报告应包含「${kw}」：\n${report}`);
  }
  assert.equal(sha(src), before, '原文件必须保持不变');
  assert.equal(fs.existsSync(src), true);

  // 请求的列里只要有一个找不到 → 不输出「-脱敏.xlsx」（避免未脱敏列以脱敏文件名交付）
  const strictOut = newOut();
  await rejectsCode(mergeTables([src], { outDir: strictOut, action: 'mask', maskColumns: '姓名,不存在列', maskMode: 'auto' }), 'MASK_COLUMNS_NOT_FOUND');
  assert.ok(!fs.existsSync(path.join(strictOut, 'mask-脱敏.xlsx')), '部分缺列也不应输出脱敏文件');
  assert.ok(fs.existsSync(path.join(strictOut, '脱敏报告.txt')), '应先写脱敏报告');
});

test('mask 强制模式：phone/name/address/email/idcard/full 逐个生效；非规范值不泄露；未选中列不动', async () => {
  const headers = ['姓名', '电话', '邮箱', '身份证', '地址', '备注'];
  const src = await writeXlsx('mask-forced.xlsx', headers, [
    ['张三', '13812341234', 'a@b.com', '110101199003071234', '北京市朝阳区建国路88号', 'x'],
    ['李四', '12345', 'x', '123', '短', 'y'],
  ]);
  const cases = [
    ['姓名', 'name', ['张*', '李*']],
    ['电话', 'phone', ['138****1234', '***']],
    ['邮箱', 'email', ['a***@b.com', '***']],
    ['身份证', 'idcard', ['110101********1234', '***']],
    ['地址', 'address', ['北京市朝阳区***', '短***']],
    ['备注', 'full', ['***', '***']],
  ];
  for (const [col, mode, expect] of cases) {
    const ci = headers.indexOf(col);
    const r = await mergeTables([src], { outDir: newOut(), action: 'mask', maskColumns: col, maskMode: mode });
    const { rows } = await readSheet(r.output);
    assert.deepEqual([rows[1][ci], rows[2][ci]], expect, `${mode} 强制模式`);
    const report = await fsp.readFile(r.report, 'utf8');
    assert.ok(report.includes(col) && report.includes(mode), `报告应写明列「${col}」与规则 ${mode}：\n${report}`);
  }
  const r = await mergeTables([src], { outDir: newOut(), action: 'mask', maskColumns: '备注', maskMode: 'full' });
  const { rows } = await readSheet(r.output);
  assert.equal(rows[1][0], '张三');
  assert.equal(rows[1][1], '13812341234');
  assert.equal(rows[1][2], 'a@b.com');
});

test('mask 多文件（XLSX+CSV）：每份 <原名>-脱敏.xlsx、报告汇总各列规则；输出到源目录也不改原件', async () => {
  const x = await writeXlsx('m1.xlsx', ['姓名', '电话'], [['张三', '13812341234']]);
  const c = writeCsv('m2.csv', [['姓名', '电话'], ['李四', '13800001111']]);
  const bx = sha(x);
  const bc = sha(c);
  const r = await mergeTables([x, c], { outDir: newOut(), action: 'mask', maskColumns: '姓名,电话' });
  assert.equal(r.files.length, 2);
  for (const f of r.files) {
    assert.equal(f.ok, true);
    assert.ok(fs.existsSync(f.output), `输出应存在：${f.output}`);
  }
  assert.deepEqual(
    r.outputs.filter((p) => p.endsWith('.xlsx')).map((p) => path.basename(p)),
    ['m1-脱敏.xlsx', 'm2-脱敏.xlsx'],
  );
  assert.ok(r.outputs.some((p) => p.endsWith('脱敏报告.txt')));
  const o1 = await readSheet(r.files[0].output);
  assert.deepEqual(o1.rows.slice(1), [['张*', '138****1234']]);
  const o2 = await readSheet(r.files[1].output);
  assert.deepEqual(o2.rows.slice(1), [['李*', '138****1111']]);
  assert.equal(sha(x), bx);
  assert.equal(sha(c), bc);

  // 输出目录 == 源目录：仍然只写新文件，不改原件
  const r2 = await mergeTables([x], { outDir: SRC, action: 'mask', maskColumns: '姓名' });
  assert.equal(path.dirname(r2.output), SRC);
  assert.equal(path.basename(r2.output), 'm1-脱敏.xlsx');
  assert.equal(sha(x), bx);
  assert.deepEqual((await readSheet(r2.output)).rows[1], ['张*', '13812341234']);
});

test('错误码：INVALID_ACTION / KEY_COLUMN_REQUIRED / KEY_COLUMN_NOT_FOUND / NEED_TWO_TABLES / NO_MASK_COLUMNS / INVALID_MASK_MODE / UNSUPPORTED_FILE / OUT_DIR_REQUIRED / NO_FILES', async () => {
  const a = await writeXlsx('err-a.xlsx', ['学号', '姓名'], [['0301', '张三']]);
  const b = await writeXlsx('err-b.xlsx', ['姓名'], [['李四']]);
  const outDir = newOut();
  await rejectsCode(mergeTables([a], { outDir, action: 'bogus' }), 'INVALID_ACTION');
  await rejectsCode(mergeTables([a, b], { outDir, action: 'join', keyColumn: '  ' }), 'KEY_COLUMN_REQUIRED');
  await rejectsCode(mergeTables([a, b], { outDir, action: 'diff', keyColumn: '' }), 'KEY_COLUMN_REQUIRED');
  await rejectsCode(mergeTables([a, b], { outDir, action: 'join', keyColumn: '学号' }), 'KEY_COLUMN_NOT_FOUND');
  await rejectsCode(mergeTables([a, b], { outDir, action: 'diff', keyColumn: '学号' }), 'KEY_COLUMN_NOT_FOUND');
  await rejectsCode(mergeTables([a], { outDir, action: 'diff', keyColumn: '学号' }), 'NEED_TWO_TABLES');
  await rejectsCode(mergeTables([a], { outDir, action: 'join', keyColumn: '学号' }), 'NEED_TWO_TABLES');
  await rejectsCode(mergeTables([a], { outDir, action: 'mask', maskColumns: ' ， ' }), 'NO_MASK_COLUMNS');
  await rejectsCode(mergeTables([a], { outDir, action: 'mask' }), 'NO_MASK_COLUMNS');
  await rejectsCode(mergeTables([a], { outDir, action: 'mask', maskColumns: '姓名', maskMode: 'blur' }), 'INVALID_MASK_MODE');
  const txt = P('err-note.txt');
  fs.writeFileSync(txt, 'x');
  await rejectsCode(mergeTables([txt], { outDir }), 'UNSUPPORTED_FILE');
  await rejectsCode(mergeTables([a], {}), 'OUT_DIR_REQUIRED');
  await rejectsCode(mergeTables([], { outDir }), 'NO_FILES');
});
