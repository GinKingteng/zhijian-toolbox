// 指间轻转 · 第四轮审计（按新方法）修复包 4b 回归测试
// 覆盖：
//   RE-01 xlsx 合并单元格读取：只左上主单元格带值、其余被合并单元格为空（不复制展开）；合并表头不复制成多列；双行合并表头不把第二行当数据
//   RE-13 xlsx 输入支持 skipRows（table-tools 与 table-merge）：两行标题 xlsx skipRows=1 后表头正确；CSV 旧行为不变
//   RE-03 diff 重复键不丢行：同键按出现顺序配对，多余行进「仅在主表」/「仅在附表」；顶层 keys 与报告口径同步
//   RE-04 diff 数值等价：1000.00 == 1000.0、300.5 == 300.50（有限数字且 Number 相等）；1000.01 != 1000.0；空串 != 0
//   RE-05 mask 支持银行卡：maskMode=bankcard 强制；auto 识别 13–19 位（列名关键词）与 16–19 位纯数字 → 前4后4；10 位编号不误判为银行卡
//   RE-10 多工作表 xlsx 只读第一张时 warnings 说明；单表不提示
// 夹具全部自造，写入 os.tmpdir 并在结束时清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { convertTables } from '../src/core/table-tools.mjs';
import { mergeTables } from '../src/core/table-merge.mjs';

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-audit4-tables2-'));
test.after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true });
});

let seq = 0;
async function newOut() {
  seq += 1;
  const d = path.join(TMP, `out-${seq}`);
  await fsp.mkdir(d, { recursive: true });
  return d;
}

function csvCell(v) {
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function writeCsv(name, rows) {
  const file = path.join(TMP, name);
  await fsp.writeFile(file, '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n', 'utf8');
  return file;
}

/** sheets: [{ name, rows, merges?: ['A1:C1', ...] }]；值先写再合并（ExcelJS mergeCells 保留左上值）。 */
async function writeXlsx(name, sheets) {
  const wb = new ExcelJS.Workbook();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name || 'Sheet1');
    const rows = s.rows || [];
    for (let ri = 0; ri < rows.length; ri += 1) {
      for (let ci = 0; ci < rows[ri].length; ci += 1) {
        const v = rows[ri][ci];
        if (v !== '' && v !== null && v !== undefined) ws.getCell(ri + 1, ci + 1).value = v;
      }
    }
    for (const m of s.merges || []) ws.mergeCells(m);
  }
  const file = path.join(TMP, name);
  await wb.xlsx.writeFile(file);
  return file;
}

/** 读取 xlsx 所有工作表为字符串矩阵（number → String，空 → ''）。 */
async function readXlsx(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const sheets = wb.worksheets.map((ws) => {
    const rows = [];
    const width = Math.max(1, Number(ws.columnCount) || 0);
    for (let r = 1; r <= (Number(ws.rowCount) || 0); r += 1) {
      const row = ws.getRow(r);
      const vals = [];
      for (let c = 1; c <= width; c += 1) {
        const v = row.getCell(c).value;
        vals.push(v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
      rows.push(vals);
    }
    return { name: ws.name, rows };
  });
  return { names: sheets.map((s) => s.name), sheets };
}

async function csvLines(outFile) {
  const text = (await fsp.readFile(outFile, 'utf8')).replace(/^\uFEFF/, '');
  return text.split(/\r?\n/).filter((l) => l !== '');
}

// ───────────────────────── RE-01：合并单元格 ─────────────────────────

test('RE-01 xlsx 合并金额 B2:B4=1000：xlsx→csv 与 append 输出中 1000 只出现一次，其余被合并单元格为空', async () => {
  const file = await writeXlsx('r4b-merged-amount.xlsx', [{
    name: '流水',
    rows: [
      ['客户', '金额'],
      ['甲', 1000],
      ['乙', ''],
      ['丙', ''],
    ],
    merges: ['B2:B4'],
  }]);

  // xlsx → csv
  const conv = await convertTables([file], { outDir: await newOut(), to: 'csv', bom: false });
  const lines = await csvLines(conv.outputs[0]);
  assert.equal(lines[0], '客户,金额');
  assert.equal(lines[1], '甲,1000');
  assert.equal(lines[2], '乙,', '乙 的金额被合并单元格应为空，不得复制 1000');
  assert.equal(lines[3], '丙,', '丙 的金额被合并单元格应为空，不得复制 1000');
  assert.equal(lines.filter((l) => l.includes('1000')).length, 1, '1000 在所有行中只能出现一次');
  assert.ok(
    (conv.warnings || []).some((w) => w.includes('合并单元格')),
    `应提示检测到合并单元格并按左上角取值：${(conv.warnings || []).join(' | ')}`,
  );

  // append（table-merge 读取同一合并金额文件）
  const app = await mergeTables([file], { outDir: await newOut(), action: 'append' });
  const wb = await readXlsx(app.output);
  assert.deepEqual(wb.sheets[0].rows, [
    ['客户', '金额'],
    ['甲', '1000'],
    ['乙', ''],
    ['丙', ''],
  ], 'append 输出中合并金额只落一次，乙/丙 金额为空');
  assert.ok(
    app.warnings.some((w) => w.includes('合并单元格')),
    `mergeTables 应提示合并单元格：${app.warnings.join(' | ')}`,
  );
});

test('RE-01 合并表头 A1:C1 只出现一次（不复制成 3 个标题列）', async () => {
  const file = await writeXlsx('r4b-merged-title.xlsx', [{
    name: '流水',
    rows: [
      ['招商银行对公账户交易明细', '', ''],
      ['交易日期', '摘要', '余额'],
      ['2026-11-01', '回款', '100'],
    ],
    merges: ['A1:C1'],
  }]);
  const conv = await convertTables([file], { outDir: await newOut(), to: 'csv', bom: false });
  const lines = await csvLines(conv.outputs[0]);
  assert.equal(lines[0], '招商银行对公账户交易明细,,', '合并标题只在左上主单元格出现，其余列为空');
  assert.equal(lines.join('\n').split('招商银行对公账户交易明细').length - 1, 1, '合并标题只出现一次');
  assert.deepEqual(lines.slice(1), ['交易日期,摘要,余额', '2026-11-01,回款,100']);
});

test('RE-01 双行合并表头（A1:A2/B1:B2）喂 diff：第二行表头不当作数据，真实数据进比对', async () => {
  const main = await writeXlsx('r4b-two-row-header.xlsx', [{
    name: '回款',
    rows: [
      ['回款号', '金额'],
      ['', ''],
      ['0001', 100],
      ['0002', 200],
    ],
    merges: ['A1:A2', 'B1:B2'],
  }]);
  const other = await writeCsv('r4b-two-row-other.csv', [
    ['回款号', '金额'],
    ['0001', '100'],
    ['0002', '200'],
  ]);
  const r = await mergeTables([main, other], { outDir: await newOut(), action: 'diff', keyColumn: '回款号' });
  assert.equal(r.ok, true);
  assert.equal(r.keys.main, 2, '主表只有 2 行数据（第二行合并表头已变空行被忽略）');
  assert.equal(r.keys.paired, 2);
  assert.equal(r.keys.same, 2, '0001/100 与 0002/200 都一致');
  assert.equal(r.keys.mismatch, 0);
  assert.equal(r.keys.onlyMain, 0);
  assert.equal(r.keys.onlyOther, 0);
  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.names, ['仅在主表', '仅在附表', '不一致']);
  for (const s of wb.sheets) assert.equal(s.rows.length, 1, `${s.name} 只应有表头、无差异行`);
});

// ───────────────────────── RE-13：xlsx skipRows ─────────────────────────

test('RE-13 table-tools：两行标题 xlsx（合并标题 + 第二行表头）skipRows=1 → 表头正确，工作表名保留', async () => {
  const file = await writeXlsx('r4b-two-title.xlsx', [{
    name: '对账',
    rows: [
      ['2026年11月回款明细', ''],
      ['回款号', '金额'],
      ['0001', 100],
      ['0002', 200],
    ],
    merges: ['A1:B1'],
  }]);

  // skipRows=0：标题行仍在首行
  const r0 = await convertTables([file], { outDir: await newOut(), to: 'csv', bom: false });
  assert.equal((await csvLines(r0.outputs[0]))[0], '2026年11月回款明细,');

  // skipRows=1：跳过合并标题，第二行做表头
  const r1 = await convertTables([file], { outDir: await newOut(), to: 'csv', bom: false, skipRows: 1 });
  assert.deepEqual(await csvLines(r1.outputs[0]), ['回款号,金额', '0001,100', '0002,200']);
  assert.equal(r1.summary[0].sheet, '对账', 'summary 保留原工作表名');
  assert.equal(r1.items[0].sheets[0].sheet, '对账', 'items.sheets 保留原工作表名');
  assert.ok(r1.notes.some((n) => n.includes('skipRows') && n.includes('1')), `notes 应说明跳过 1 行：${r1.notes.join(' | ')}`);
});

test('RE-13 table-merge append/join：xlsx 两行标题 skipRows=1 后表头正确；CSV 附表（旧行为）不受 skipRows 影响', async () => {
  const main = await writeXlsx('r4b-title-append-1.xlsx', [{
    name: '回款',
    rows: [
      ['2026年11月回款明细', ''],
      ['回款号', '金额'],
      ['0001', 100],
      ['0002', 200],
    ],
    merges: ['A1:B1'],
  }]);
  const second = await writeXlsx('r4b-title-append-2.xlsx', [{
    name: '明细',
    rows: [
      ['2026年11月回款明细（续）', ''],
      ['回款号', '金额'],
      ['0003', 300],
      ['0004', 400],
    ],
    merges: ['A1:B1'],
  }]);

  const app = await mergeTables([main, second], { outDir: await newOut(), action: 'append', skipRows: 1 });
  assert.deepEqual(app.columns, ['回款号', '金额']);
  assert.equal(app.totalRows, 4);
  const appWb = await readXlsx(app.output);
  assert.deepEqual(appWb.sheets[0].rows, [
    ['回款号', '金额'],
    ['0001', '100'],
    ['0002', '200'],
    ['0003', '300'],
    ['0004', '400'],
  ]);
  assert.ok(app.notes.some((n) => n.includes('skipRows')), `notes 应说明 skipRows 已生效：${app.notes.join(' | ')}`);

  // join：主表 xlsx 需 skipRows=1；附表是普通 CSV（无标题行），保持旧行为不跳行
  const attach = await writeCsv('r4b-title-join-attach.csv', [
    ['回款号', '备注'],
    ['0001', 'A'],
    ['0002', 'B'],
  ]);
  const j = await mergeTables([main, attach], { outDir: await newOut(), action: 'join', keyColumn: '回款号', skipRows: 1 });
  assert.equal(j.ok, true);
  assert.deepEqual(j.columns, ['回款号', '金额', '备注']);
  assert.equal(j.matched, 2);
  const jWb = await readXlsx(j.output);
  assert.deepEqual(jWb.sheets[0].rows.slice(1), [
    ['0001', '100', 'A'],
    ['0002', '200', 'B'],
  ], '主表 xlsx 跳标题后表头正确，CSV 附表未被 skipRows 误跳');
  assert.ok(
    j.warnings.some((w) => w.includes('skipRows') && w.includes('CSV')),
    `对 CSV 附表应提示 skipRows 只对 xlsx 输入生效：${j.warnings.join(' | ')}`,
  );
});

test('RE-13 CSV 旧行为不变：table-tools skipRows 跳过 CSV 标题行；非法 skipRows 报 INVALID_SKIP_ROWS', async () => {
  const csv = await writeCsv('r4b-csv-title.csv', [
    ['标题行'],
    ['姓名', '数学'],
    ['张三', '95'],
  ]);
  const r = await convertTables([csv], { outDir: await newOut(), to: 'xlsx', skipRows: 1 });
  const wb = await readXlsx(r.outputs[0]);
  assert.deepEqual(wb.sheets[0].rows, [['姓名', '数学'], ['张三', '95']]);

  const badOut1 = await newOut();
  await assert.rejects(
    () => convertTables([csv], { outDir: badOut1, to: 'xlsx', skipRows: 'abc' }),
    (e) => e && e.code === 'INVALID_SKIP_ROWS',
  );
  const badOut2 = await newOut();
  await assert.rejects(
    () => mergeTables([csv], { outDir: badOut2, action: 'append', skipRows: -1 }),
    (e) => e && e.code === 'INVALID_SKIP_ROWS',
  );
});

// ───────────────────────── RE-03：diff 重复键不丢行 ─────────────────────────

test('RE-03 diff：主表 0003 两行（100.00 / 300.50）、附表 0003 一行 → 300.50 进「仅在主表」，不丢行', async () => {
  const main = await writeCsv('r4b-dup-main.csv', [
    ['回款号', '金额', '备注'],
    ['0001', '100.00', '首笔'],
    ['0003', '100.00', '第一笔'],
    ['0003', '300.50', '第二笔'],
    ['0004', '400.00', '仅主'],
  ]);
  const other = await writeCsv('r4b-dup-other.csv', [
    ['回款号', '金额'],
    ['0001', '100.0'],
    ['0003', '300.5'],
    ['0002', '200.00'],
  ]);
  const r = await mergeTables([main, other], { outDir: await newOut(), action: 'diff', keyColumn: '回款号' });
  assert.equal(r.ok, true);

  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.names, ['仅在主表', '仅在附表', '不一致']);
  const [onlyMain, onlyOther, mismatch] = wb.sheets.map((s) => s.rows);

  assert.deepEqual(onlyMain[0], ['回款号', '金额', '备注'], '仅在主表沿用主表原列');
  assert.deepEqual(onlyMain.slice(1), [
    ['0003', '300.50', '第二笔'],
    ['0004', '400.00', '仅主'],
  ], '主表多余行 300.50 必须进入仅在主表，不得丢失');
  assert.deepEqual(onlyOther[0], ['回款号', '金额'], '仅在附表沿用附表原列');
  assert.deepEqual(onlyOther.slice(1), [['0002', '200.00']]);
  assert.deepEqual(mismatch[0], ['回款号', '列', '主表值', '附表值']);
  assert.deepEqual(mismatch.slice(1), [['0003', '金额', '100.00', '300.5']], '0003 第一对按出现顺序配对（100.00 vs 300.5）');

  // 所有原始行都落在某个输出里：主表 4 行 = 配对 2 + 仅在主表 2；附表 3 行 = 配对 2 + 仅在附表 1
  assert.equal(r.keys.main, 4);
  assert.equal(r.keys.other, 3);
  assert.equal(r.keys.paired, 2);
  assert.equal(r.keys.same, 1, '0001 数值等价一致');
  assert.equal(r.keys.mismatch, 1);
  assert.equal(r.keys.onlyMain, 2, 'keys.onlyMain 与「仅在主表」行数同步');
  assert.equal(r.keys.onlyOther, 1, 'keys.onlyOther 与「仅在附表」行数同步');
  assert.equal(r.keys.dupMain, 1);
  assert.equal(r.keys.dupOther, 0);
  assert.equal(r.keys.onlyMain, r.sheets[0].rows);
  assert.equal(r.keys.onlyOther, r.sheets[1].rows);
  assert.equal(r.keys.mismatchRows, r.sheets[2].rows);

  // 报告与 notes 写明重复键处理规则
  const report = await fsp.readFile(r.report, 'utf8');
  for (const kw of ['同键按出现顺序配对', '多余行进', '不丢行', '仅在主表', '仅在附表']) {
    assert.ok(report.includes(kw), `报告应写明重复键处理规则「${kw}」：\n${report}`);
  }
  assert.ok(
    r.warnings.some((w) => w.includes('重复键') && w.includes('0003') && w.includes('不丢行')),
    `warnings 应说明重复键不丢行：${r.warnings.join(' | ')}`,
  );
  assert.ok(r.notes.some((n) => n.includes('同键按出现顺序配对') && n.includes('不丢行')), `notes 应说明重复键规则：${r.notes.join(' | ')}`);
});

test('RE-03 diff：两表同键各 2 行按出现顺序配对（第 i 行 ↔ 第 i 行），不丢行', async () => {
  const main = await writeCsv('r4b-dup2-main.csv', [
    ['回款号', '金额'],
    ['0001', '100.00'],
    ['0001', '200.00'],
  ]);
  const other = await writeCsv('r4b-dup2-other.csv', [
    ['回款号', '金额'],
    ['0001', '100.0'],
    ['0001', '999.00'],
  ]);
  const r = await mergeTables([main, other], { outDir: await newOut(), action: 'diff', keyColumn: '回款号' });
  assert.equal(r.ok, true);
  assert.equal(r.keys.paired, 2);
  assert.equal(r.keys.same, 1, '第 1 对 100.00 vs 100.0 一致');
  assert.equal(r.keys.mismatch, 1, '第 2 对 200.00 vs 999.00 不一致');
  assert.equal(r.keys.onlyMain, 0);
  assert.equal(r.keys.onlyOther, 0);
  assert.equal(r.keys.dupMain, 1);
  assert.equal(r.keys.dupOther, 1);
  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.sheets[2].rows.slice(1), [['0001', '金额', '200.00', '999.00']], '第二对按顺序配对，不得只比较首行');
  assert.equal(wb.sheets[0].rows.length, 1);
  assert.equal(wb.sheets[1].rows.length, 1);
});

test('RE-03 diff：主表 key 三行、附表一行 → 多出的两行全部进「仅在主表」', async () => {
  const main = await writeCsv('r4b-dup3-main.csv', [
    ['回款号', '金额'],
    ['0003', '100.00'],
    ['0003', '200.00'],
    ['0003', '300.50'],
  ]);
  const other = await writeCsv('r4b-dup3-other.csv', [
    ['回款号', '金额'],
    ['0003', '100.0'],
  ]);
  const r = await mergeTables([main, other], { outDir: await newOut(), action: 'diff', keyColumn: '回款号' });
  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.sheets[0].rows.slice(1), [
    ['0003', '200.00'],
    ['0003', '300.50'],
  ]);
  assert.equal(r.keys.onlyMain, 2);
  assert.equal(r.keys.same, 1);
  assert.equal(r.keys.mismatch, 0);
});

// ───────────────────────── RE-04：diff 数值等价 ─────────────────────────

test('RE-04 diff：1000.00 与 1000.0、300.5 与 300.50、¥120.50 与 120.5、￥1,234.56 与 1,234.56 视为一致；1000.01 与 1000.0、空串与 0 不一致', async () => {
  const main = await writeCsv('r4b-num-main.csv', [
    ['运单号', '重量', '金额'],
    ['A001', '1000.00', '1000.00'],
    ['A002', '1000.01', '1000.0'],
    ['A003', ' 300.5 ', 'x'],
    ['A004', '', '0'],
    ['A005', '¥120.50', '1,234.56'],
    ['A006', '100', '¥ 88'],
    ['A007', '￥1,234.56', '¥ 88'],
  ]);
  const other = await writeCsv('r4b-num-other.csv', [
    ['运单号', '重量', '金额'],
    ['A001', '1000.0', '1000.0'],
    ['A002', '1000.0', '1000.00'],
    ['A003', '300.50', 'x'],
    ['A004', '0', '0'],
    ['A005', '120.5', '1,234.56'],
    ['A006', '100.00', '88'],
    ['A007', '1,234.56', '88'],
  ]);
  const r = await mergeTables([main, other], { outDir: await newOut(), action: 'diff', keyColumn: '运单号' });
  assert.equal(r.ok, true);
  assert.equal(r.keys.same, 5, 'A001/A003/A005/A006/A007 数值等价应一致（含 ¥/￥、千分位、100 vs 100.00）');
  assert.equal(r.keys.mismatch, 2, 'A002 重量 1000.01≠1000.0；A004 空串≠0');
  assert.equal(r.keys.paired, 7);
  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.sheets[2].rows.slice(1), [
    ['A002', '重量', '1000.01', '1000.0'],
    ['A004', '重量', '', '0'],
  ], '数值不等才进「不一致」，空串不得被当作数字 0');

  const report = await fsp.readFile(r.report, 'utf8');
  assert.ok(report.includes('数值是否相等') || report.includes('数值相等'), `报告应写明数值等价规则：\n${report}`);
  assert.ok(report.includes('1000.00') && report.includes('1000.0'), `报告应举例 1000.00 与 1000.0 视为一致：\n${report}`);
  assert.ok(report.includes('¥/￥') && report.includes('千分位'), `报告应写明 ¥/￥ 与千分位逗号解析规则：\n${report}`);
  assert.ok(report.includes('字符串'), `报告应写明否则按字符串比较：\n${report}`);
  assert.ok(r.notes.some((n) => n.includes('数值')), `notes 应说明数值等价：${r.notes.join(' | ')}`);
});

test('RF-06 append/join：¥/￥ 前缀与千分位金额恢复为数值（可求和、不保留原格式），0301/19 位卡号/手机号仍文本', async () => {
  const a = await writeCsv('r4b-money-append.csv', [
    ['学号', '金额', '备注金额', '卡号', '手机号'],
    ['0301', '¥1,234.56', '¥ 88', '6222021234567890123', '13800138000'],
    ['0302', '1,234.56', '120.50', '6222021234567890124', '13900139000'],
  ]);
  const r = await mergeTables([a], { outDir: await newOut(), action: 'append' });
  assert.equal(r.ok, true);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.output);
  const ws = wb.worksheets[0];
  const v = (row, col) => ws.getRow(row).getCell(col).value;
  // 金额恢复为 number（原样 ¥/千分位格式不保留）
  assert.equal(v(2, 2), 1234.56);
  assert.equal(typeof v(2, 2), 'number');
  assert.equal(v(3, 2), 1234.56);
  assert.equal(typeof v(3, 2), 'number');
  assert.equal(v(2, 3), 88);
  assert.equal(typeof v(2, 3), 'number');
  assert.equal(v(3, 3), 120.5);
  assert.equal(typeof v(3, 3), 'number');
  // 求和正确
  assert.ok(Math.abs(v(2, 2) + v(3, 2) - 2469.12) < 1e-9, `金额列求和应为 2469.12，实际 ${v(2, 2) + v(3, 2)}`);
  assert.ok(Math.abs(v(2, 3) + v(3, 3) - 208.5) < 1e-9, `备注金额列求和应为 208.5，实际 ${v(2, 3) + v(3, 3)}`);
  // 保护：0301 / 19 位卡号 / 手机号 仍为文本
  assert.equal(v(2, 1), '0301');
  assert.equal(typeof v(2, 1), 'string');
  assert.equal(v(2, 4), '6222021234567890123');
  assert.equal(typeof v(2, 4), 'string');
  assert.equal(v(2, 5), '13800138000');
  assert.equal(typeof v(2, 5), 'string');
  assert.equal(v(3, 1), '0302');
  assert.ok(r.notes.some((n) => n.includes('¥') && n.includes('千分位')), `append notes 应说明金额恢复：${r.notes.join(' | ')}`);

  // join：附表金额列同样恢复为数值，卡号/手机号保持文本
  const main = await writeCsv('r4b-money-join-main.csv', [
    ['学号', '姓名'],
    ['0301', '张三'],
  ]);
  const attach = await writeCsv('r4b-money-join-attach.csv', [
    ['学号', '金额', '卡号', '手机号'],
    ['0301', '¥1,234.56', '6222021234567890123', '13800138000'],
  ]);
  const j = await mergeTables([main, attach], { outDir: await newOut(), action: 'join', keyColumn: '学号' });
  assert.equal(j.ok, true);
  assert.deepEqual(j.columns, ['学号', '姓名', '金额', '卡号', '手机号']);
  const jwb = new ExcelJS.Workbook();
  await jwb.xlsx.readFile(j.output);
  const jws = jwb.worksheets[0];
  assert.equal(jws.getRow(2).getCell(3).value, 1234.56);
  assert.equal(typeof jws.getRow(2).getCell(3).value, 'number');
  assert.equal(jws.getRow(2).getCell(4).value, '6222021234567890123');
  assert.equal(typeof jws.getRow(2).getCell(4).value, 'string');
  assert.equal(jws.getRow(2).getCell(5).value, '13800138000');
  const report = await fsp.readFile(j.report, 'utf8');
  assert.ok(report.includes('¥') && report.includes('千分位'), `合并报告应说明金额恢复：\n${report}`);
});

// ───────────────────────── RE-05：mask 银行卡 ─────────────────────────

test('RE-05 mask auto：19 位银行卡（列名「银行卡号」）→ 前4后4；13–19 位带空格/连字符同样识别；异常值 ***', async () => {
  const src = await writeCsv('r4b-bankcard.csv', [
    ['姓名', '银行卡号', '手机号', '订单号', 'Bank Card'],
    ['张三', '6222021234567890123', '13800138000', '1234567890', '6222-0212-3456-7890'],
    ['李四', '6222 0212 3456 7890', '13900139000', '12345678901', '12345'],
    ['王五', '12345', '13700137000', '9876543210', '6222021234567890'],
  ]);
  const r = await mergeTables([src], {
    outDir: await newOut(),
    action: 'mask',
    maskColumns: '银行卡号,Bank Card',
    maskMode: 'auto',
  });
  assert.equal(r.ok, true);
  const wb = await readXlsx(r.output);
  const rows = wb.sheets[0].rows;
  assert.deepEqual(rows[1].slice(1, 3), ['6222****0123', '13800138000']);
  assert.deepEqual(rows[2].slice(1, 3), ['6222****7890', '13900139000']);
  assert.deepEqual(rows[3].slice(1, 3), ['***', '13700137000']);
  assert.equal(rows[1][4], '6222****7890', '英文列名 Bank Card 的 16 位带连字符卡号 → 前4后4');
  assert.equal(rows[2][4], '***', '5 位数字不按银行卡，兜底 ***');
  assert.equal(rows[3][4], '6222****7890', '无分隔符 16 位数字 → 前4后4');
  // 普通 10/11 位编号（订单号未选中）保持原样，不被误当银行卡脱敏
  assert.deepEqual(rows.slice(1).map((x) => x[3]), ['1234567890', '12345678901', '9876543210']);
  const bankCol = r.files[0].maskedColumns.find((m) => m.column === '银行卡号');
  assert.deepEqual(bankCol.rules, { bankcard: 2, full: 1 });
  const report = await fsp.readFile(r.report, 'utf8');
  assert.ok(report.includes('前 4 后 4') || report.includes('前4后4'), `脱敏报告应写明银行卡规则：\n${report}`);
});

test('RE-05 mask auto：列名不含关键词但 19 位纯数字 → 前4后4；10 位编号（即使被选中）按 full 全打码，不按银行卡', async () => {
  const src = await writeCsv('r4b-bankcard-no-kw.csv', [
    ['姓名', '编号', '订单号'],
    ['张三', '6222021234567890123', '1234567890'],
    ['李四', '6222021234567890', '1234567891'],
  ]);
  const r = await mergeTables([src], {
    outDir: await newOut(),
    action: 'mask',
    maskColumns: '编号,订单号',
    maskMode: 'auto',
  });
  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.sheets[0].rows.slice(1).map((x) => x.slice(1)), [
    ['6222****0123', '***'],
    ['6222****7890', '***'],
  ]);
  const rules = Object.fromEntries(r.files[0].maskedColumns.map((m) => [m.column, m.rules]));
  assert.deepEqual(rules['编号'], { bankcard: 2 });
  assert.deepEqual(rules['订单号'], { full: 2 }, '10 位编号不命中银行卡规则');
});

test('RE-05 mask 强制 bankcard：13–19 位数字（去空格/连字符）→ 前4后4；其余一律 ***', async () => {
  const src = await writeCsv('r4b-bankcard-forced.csv', [
    ['备注', '账号', '其它'],
    ['13800138000', '6222021234567890', '6222 0212 3456 7890'],
    ['6222-0212-3456-7890-A', '12345', '62220212345678901'],
  ]);
  const r = await mergeTables([src], {
    outDir: await newOut(),
    action: 'mask',
    maskColumns: '备注,账号,其它',
    maskMode: 'bankcard',
  });
  assert.equal(r.ok, true);
  assert.equal(r.files[0].maskedColumns.every((m) => m.mode === 'bankcard'), true);
  const wb = await readXlsx(r.output);
  assert.deepEqual(wb.sheets[0].rows[1], ['***', '6222****7890', '6222****7890']);
  assert.deepEqual(wb.sheets[0].rows[2], ['***', '***', '6222****8901']);
  // 明文绝不出现在输出中
  const flat = JSON.stringify(wb.sheets);
  assert.ok(!flat.includes('6222021234567890'), '完整卡号不得出现在脱敏输出');
  assert.ok(!flat.includes('13800138000'), '非银行卡形状的强制值不得原样泄露');
});

test('RE-05 INVALID_MASK_MODE 错误消息列出 bankcard', async () => {
  const src = await writeCsv('r4b-bankcard-badmode.csv', [['银行卡号'], ['6222021234567890123']]);
  const badOut = await newOut();
  await assert.rejects(
    () => mergeTables([src], { outDir: badOut, action: 'mask', maskColumns: '银行卡号', maskMode: 'blur' }),
    (e) => {
      assert.equal(e && e.code, 'INVALID_MASK_MODE');
      assert.ok(e.message.includes('bankcard'), `错误消息应列出 bankcard：${e.message}`);
      return true;
    },
  );
});

// ───────────────────────── RE-10：多工作表提示 ─────────────────────────

test('RE-10 多工作表 xlsx（append/join）warnings 说明只读取第一张「正常发票」；单表不提示', async () => {
  const multi = await writeXlsx('r4b-multi.xlsx', [
    { name: '正常发票', rows: [['回款号', '金额'], ['0001', 100]] },
    { name: '作废发票', rows: [['回款号', '金额'], ['0002', 200]] },
  ]);
  const app = await mergeTables([multi], { outDir: await newOut(), action: 'append' });
  assert.equal(app.ok, true);
  assert.ok(
    app.warnings.some((w) => w.includes('r4b-multi.xlsx 有多张工作表，只读取了第一张「正常发票」')),
    `append 应提示多工作表只读第一张：${app.warnings.join(' | ')}`,
  );
  const appWb = await readXlsx(app.output);
  assert.deepEqual(appWb.sheets[0].rows, [['回款号', '金额'], ['0001', '100']], '只含第一张表的数据');

  // join 同样提示
  const attach = await writeCsv('r4b-multi-attach.csv', [['回款号', '备注'], ['0001', 'A']]);
  const j = await mergeTables([multi, attach], { outDir: await newOut(), action: 'join', keyColumn: '回款号' });
  assert.ok(
    j.warnings.some((w) => w.includes('r4b-multi.xlsx 有多张工作表，只读取了第一张「正常发票」')),
    `join 应提示多工作表只读第一张：${j.warnings.join(' | ')}`,
  );
  assert.equal(j.matched, 1);

  // 单表不提示
  const single = await writeXlsx('r4b-single.xlsx', [
    { name: 'Sheet1', rows: [['回款号', '金额'], ['0001', 100]] },
  ]);
  const appSingle = await mergeTables([single], { outDir: await newOut(), action: 'append' });
  assert.ok(
    !appSingle.warnings.some((w) => w.includes('多张工作表')),
    `单表不应有多工作表提示：${appSingle.warnings.join(' | ')}`,
  );
});
