// 指间轻转 · 第二轮优化 G1（真实场景验收）：
//   A1 批量套打：nameColumn 多列模板 {列名}、多复选框组匹配（是/否侧）、旧行为回归
//   B2 成绩表转换：CSV/TSV→XLSX 数字恢复数值、skipRows、textColumns、旧行为回归
// 夹具全部自造（合成模板 + 合成数据表），写入 os.tmpdir 并在结束时清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import { readPdfFormFields } from '../src/core/pdf-extra.mjs';
import { fillPdfBatch } from '../src/core/pdf-forms-batch.mjs';
import { convertTables } from '../src/core/table-tools.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-realworld-forms-tables-'));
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

async function writeXlsx(name, rows) {
  const file = path.join(TMP, name);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('数据');
  for (const r of rows) ws.addRow(r);
  await wb.xlsx.writeFile(file);
  return file;
}

/** 合成一个单页 AcroForm 模板：spec = [{type:'text'|'checkbox', name, checked?, value?}]。 */
async function makeForm(file, spec) {
  const doc = await Cantoo.PDFDocument.create();
  const page = doc.addPage([420, 595]);
  const form = doc.getForm();
  let y = 550;
  for (const item of spec) {
    if (item.type === 'checkbox') {
      const cb = form.createCheckBox(item.name);
      cb.addToPage(page, { x: 40, y, width: 15, height: 15 });
      if (item.checked) cb.check();
    } else {
      const tf = form.createTextField(item.name);
      tf.addToPage(page, { x: 40, y, width: 220, height: 20 });
      if (item.value) tf.setText(item.value);
    }
    y -= 26;
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function readBack(file) {
  const r = await readPdfFormFields(file);
  assert.equal(r.ok, true, `readPdfFormFields 应成功：${file}`);
  return Object.fromEntries(r.fields.map((f) => [f.name, f]));
}

async function readSheet(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb.worksheets[0];
}

function isTextCell(cell) {
  return typeof cell.value === 'string' && cell.numFmt === '@';
}

// ─────────────────────────── A1：nameColumn 多列模板 ───────────────────────────

const A1_FIELDS = [
  { type: 'text', name: '工号' },
  { type: 'text', name: '姓名' },
  { type: 'text', name: '部门' },
  { type: 'checkbox', name: '背调_是' },
  { type: 'checkbox', name: '背调_否' },
];
const A1_ROWS = [
  ['工号', '姓名', '部门', '是否同意背调'],
  ['A:1', '张三', '生产部', '是'],
  ['WH002', '李四', '质检部', '否'],
  ['WH003', '王五', '生产部', '是'],
];

test('A1 nameColumn 多列模板 {工号}_{姓名}_入职登记表：输出文件名正确、safeName 生效、缺列 warning、整名空回退 行N', async () => {
  const tpl = await makeForm(path.join(TMP, 'a1-template.pdf'), A1_FIELDS);
  const csv = await writeCsv('a1-data.csv', A1_ROWS);

  const r = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: '{工号}_{姓名}_入职登记表' });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);
  assert.equal(r.failed, 0);
  // 工号 A:1 里的冒号被 safeName 清洗为下划线
  assert.deepEqual(r.files.map((f) => path.basename(f)), [
    'A_1_张三_入职登记表.pdf',
    'WH002_李四_入职登记表.pdf',
    'WH003_王五_入职登记表.pdf',
  ]);
  // 填补内容不受命名影响
  const back1 = await readBack(r.files[0]);
  assert.equal(back1['工号'].value, 'A:1');
  assert.equal(back1['姓名'].value, '张三');
  assert.equal(back1['背调_是'].checked, true);
  assert.equal(back1['背调_否'].checked, false);
  const back2 = await readBack(r.files[1]);
  assert.equal(back2['背调_是'].checked, false);
  assert.equal(back2['背调_否'].checked, true);
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /\{工号\}_\{姓名\}_入职登记表/);
  assert.match(report, /A_1_张三_入职登记表\.pdf/);

  // 占位符列不存在 → 该位置留空 + warnings 说明
  const r2 = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: '{工号}_{不存在列}_入职登记表' });
  assert.deepEqual(r2.files.map((f) => path.basename(f)), [
    'A_1__入职登记表.pdf',
    'WH002__入职登记表.pdf',
    'WH003__入职登记表.pdf',
  ]);
  assert.ok(Array.isArray(r2.warnings), 'warnings 应为数组');
  assert.ok(r2.warnings.some((w) => w.includes('不存在列')), `warnings 应说明缺列：${JSON.stringify(r2.warnings)}`);
  assert.match(await fsp.readFile(r2.report, 'utf8'), /不存在列/);

  // 整名清空 → 回退 行N
  const r3 = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: '{不存在列}' });
  assert.deepEqual(r3.files.map((f) => path.basename(f)), ['行2.pdf', '行3.pdf', '行4.pdf']);
  assert.ok(r3.warnings.some((w) => w.includes('不存在列')));

  // 模板占位符列名按宽松规则（忽略空格/大小写）匹配
  const r4 = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: '{ 工 号 }-{姓名}' });
  assert.deepEqual(r4.files.map((f) => path.basename(f)), ['A_1-张三.pdf', 'WH002-李四.pdf', 'WH003-王五.pdf']);
  assert.ok(r4.warnings.some((w) => w.includes('宽松匹配') && w.includes('工号')));
});

test('A1 nameColumn 旧行为回归：单列精确/宽松、模板无花括号按单列、留空自动找 文件名/name/filename、找不到用 行N', async () => {
  const tpl = await makeForm(path.join(TMP, 'a1-legacy-template.pdf'), A1_FIELDS);
  const csv = await writeCsv('a1-legacy-data.csv', A1_ROWS);

  // 单列精确
  const single = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: '工号' });
  assert.deepEqual(single.files.map((f) => path.basename(f)), ['A_1.pdf', 'WH002.pdf', 'WH003.pdf']);

  // 单列宽松（列名带空格）并给 warning
  const loose = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: ' 工 号 ' });
  assert.deepEqual(loose.files.map((f) => path.basename(f)), ['A_1.pdf', 'WH002.pdf', 'WH003.pdf']);
  assert.ok(loose.warnings.some((w) => w.includes('宽松匹配') && w.includes('工号')));

  // 模板无花括号（即使含字面下划线/文字）按单列名处理：找不到该列 → 行N
  const noTemplate = await fillPdfBatch(tpl, csv, { outDir: await newOut(), nameColumn: '工号_姓名_入职登记表' });
  assert.deepEqual(noTemplate.files.map((f) => path.basename(f)), ['行2.pdf', '行3.pdf', '行4.pdf']);
  assert.match(await fsp.readFile(noTemplate.report, 'utf8'), /工号_姓名_入职登记表/);

  // 留空 → 自动找 文件名 / name / filename
  const csvAuto = await writeCsv('a1-auto.csv', [
    ['工号', '姓名', '文件名'],
    ['WH001', '张三', '入职表-张三'],
    ['WH002', '李四', '入职表-李四'],
  ]);
  const auto = await fillPdfBatch(tpl, csvAuto, { outDir: await newOut() });
  assert.deepEqual(auto.files.map((f) => path.basename(f)), ['入职表-张三.pdf', '入职表-李四.pdf']);

  const csvAutoName = await writeCsv('a1-auto-name.csv', [
    ['工号', '姓名', 'name'],
    ['WH001', '张三', 'name-张三'],
  ]);
  const autoName = await fillPdfBatch(tpl, csvAutoName, { outDir: await newOut() });
  assert.deepEqual(autoName.files.map((f) => path.basename(f)), ['name-张三.pdf']);

  const csvAutoFilename = await writeCsv('a1-auto-filename.csv', [
    ['工号', '姓名', 'filename'],
    ['WH001', '张三', 'file-张三'],
  ]);
  const autoFilename = await fillPdfBatch(tpl, csvAutoFilename, { outDir: await newOut() });
  assert.deepEqual(autoFilename.files.map((f) => path.basename(f)), ['file-张三.pdf']);

  // 只有 fullName 等其他列时不会被当成自动命名列 → 行N
  const csvNoAuto = await writeCsv('a1-no-auto.csv', [
    ['工号', '姓名', 'fullName'],
    ['WH001', '张三', '张三'],
  ]);
  const noAuto = await fillPdfBatch(tpl, csvNoAuto, { outDir: await newOut() });
  assert.deepEqual(noAuto.files.map((f) => path.basename(f)), ['行2.pdf']);
});

// ─────────────────────────── A1：多复选框组 ───────────────────────────

test('A1 多复选框组：下划线/连字符/中文后缀三组按基名匹配，是/否/√/x/同意/不同意/0 映射到是/否侧', async () => {
  const tpl = await makeForm(path.join(TMP, 'groups-template.pdf'), [
    { type: 'text', name: '姓名' },
    { type: 'checkbox', name: '背调_yes' },
    { type: 'checkbox', name: '背调_no' },
    { type: 'checkbox', name: 'beidiao-yes' },
    { type: 'checkbox', name: 'beidiao-no' },
    { type: 'checkbox', name: '是否同意背调-是' },
    { type: 'checkbox', name: '是否同意背调-否' },
  ]);
  const csv = await writeCsv('groups-data.csv', [
    ['姓名', '背调', 'beidiao', '是否同意背调'],
    ['甲', '是', '否', '是'],
    ['乙', '否', '同意', '不同意'],
    ['丙', '√', 'x', '0'],
  ]);
  const r = await fillPdfBatch(tpl, csv, { outDir: await newOut() });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);

  // match 报告结构：组匹配项带 group/fields/yesFields/noFields/field=基名
  const groups = r.match.matched.filter((m) => m && m.group === true);
  assert.equal(groups.length, 3, `应识别 3 个复选框组：${JSON.stringify(r.match.matched)}`);
  const g1 = groups.find((m) => m.column === '背调');
  assert.ok(g1, '列「背调」应匹配到 背调_yes/背调_no 组');
  assert.equal(g1.field, '背调');
  assert.deepEqual([...g1.fields].sort(), ['背调_no', '背调_yes']);
  assert.deepEqual([...g1.yesFields], ['背调_yes']);
  assert.deepEqual([...g1.noFields], ['背调_no']);

  // 逐份读回
  const ba = await readBack(r.files[0]);
  assert.equal(ba['背调_yes'].checked, true);
  assert.equal(ba['背调_no'].checked, false);
  assert.equal(ba['beidiao-yes'].checked, false);
  assert.equal(ba['beidiao-no'].checked, true);
  assert.equal(ba['是否同意背调-是'].checked, true);
  assert.equal(ba['是否同意背调-否'].checked, false);

  const bb = await readBack(r.files[1]);
  assert.equal(bb['背调_yes'].checked, false);
  assert.equal(bb['背调_no'].checked, true);
  assert.equal(bb['beidiao-yes'].checked, true);
  assert.equal(bb['beidiao-no'].checked, false);
  assert.equal(bb['是否同意背调-是'].checked, false);
  assert.equal(bb['是否同意背调-否'].checked, true);

  const bc = await readBack(r.files[2]);
  assert.equal(bc['背调_yes'].checked, true);
  assert.equal(bc['背调_no'].checked, false);
  assert.equal(bc['beidiao-yes'].checked, true);
  assert.equal(bc['beidiao-no'].checked, false);
  assert.equal(bc['是否同意背调-是'].checked, false);
  assert.equal(bc['是否同意背调-否'].checked, true);

  // 组字段不再出现在 missing 里
  assert.ok(!r.match.missing.includes('背调_yes'));
  assert.ok(!r.match.missing.includes('是否同意背调-是'));
  assert.equal(r.warnings.some((w) => w.includes('复选框组') && w.includes('未')), false);
});

test('A1 组值映射全覆盖（含空→否侧）；无法识别时全部不勾（模板原勾选也取消）并进报告', async () => {
  // 模板：确认-是 预先勾上，用来验证“无法识别 → 不勾”确实取消了原勾选
  const tpl = await makeForm(path.join(TMP, 'group-values-template.pdf'), [
    { type: 'text', name: '姓名' },
    { type: 'checkbox', name: '确认-是', checked: true },
    { type: 'checkbox', name: '确认-否' },
  ]);
  const tplBack = await readBack(tpl);
  assert.equal(tplBack['确认-是'].checked, true, '夹具模板应预勾选 确认-是');

  const cases = [
    ['是', 'yes'], ['yes', 'yes'], ['TRUE', 'yes'], ['1', 'yes'], ['同意', 'yes'], ['√', 'yes'], ['x', 'yes'],
    ['否', 'no'], ['no', 'no'], ['false', 'no'], ['0', 'no'], ['不同意', 'no'], ['', 'no'],
  ];
  const rows = [['姓名', '确认']];
  for (const [v] of cases) rows.push([`行-${v || '空'}`, v]);
  rows.push(['行-unknown', '也许']);
  const csv = await writeCsv('group-values-data.csv', rows);
  const r = await fillPdfBatch(tpl, csv, { outDir: await newOut() });
  assert.equal(r.ok, true);
  assert.equal(r.filled, cases.length + 1);
  for (let i = 0; i < cases.length; i += 1) {
    const [raw, side] = cases[i];
    const back = await readBack(r.files[i]);
    assert.equal(back['确认-是'].checked, side === 'yes', `值「${raw}」应映射到 ${side} 侧（是框）`);
    assert.equal(back['确认-否'].checked, side === 'no', `值「${raw}」应映射到 ${side} 侧（否框）`);
  }
  // 无法识别：两框都不勾
  const last = r.items[r.items.length - 1];
  const badBack = await readBack(last.output);
  assert.equal(badBack['确认-是'].checked, false, '无法识别时原勾选的 确认-是 也应被取消');
  assert.equal(badBack['确认-否'].checked, false, '无法识别时 确认-否 不勾');
  assert.ok(Array.isArray(last.skipped) && last.skipped.some((s) => s.group === true && /无法识别/.test(s.reason)), `skipped 应记录无法识别：${JSON.stringify(last.skipped)}`);
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /也许/);
  assert.match(report, /无法识别/);
});

test('A1 同侧多个字段：选中侧全部 true、其余全部 false；列名精确指向组内字段时仍按单字段旧行为', async () => {
  // 同侧多个字段的组：背调_yes / 背调_y / 背调_no
  const tplMulti = await makeForm(path.join(TMP, 'group-multi-template.pdf'), [
    { type: 'checkbox', name: '背调_yes' },
    { type: 'checkbox', name: '背调_y' },
    { type: 'checkbox', name: '背调_no' },
  ]);
  const csvMulti = await writeCsv('group-multi-data.csv', [
    ['背调'],
    ['是'],
    ['否'],
  ]);
  const rm = await fillPdfBatch(tplMulti, csvMulti, { outDir: await newOut() });
  assert.equal(rm.filled, 2);
  const g = rm.match.matched.find((m) => m.group === true);
  assert.ok(g);
  assert.equal(g.field, '背调');
  assert.deepEqual([...g.fields].sort(), ['背调_no', '背调_y', '背调_yes']);
  const m1 = await readBack(rm.files[0]);
  assert.equal(m1['背调_yes'].checked, true);
  assert.equal(m1['背调_y'].checked, true);
  assert.equal(m1['背调_no'].checked, false);
  const m2 = await readBack(rm.files[1]);
  assert.equal(m2['背调_yes'].checked, false);
  assert.equal(m2['背调_y'].checked, false);
  assert.equal(m2['背调_no'].checked, true);

  // 列名精确等于组内字段名（背调_是）→ 单字段旧行为：false 只取消该框，不会去勾另一侧
  const tplField = await makeForm(path.join(TMP, 'group-field-column-template.pdf'), [
    { type: 'checkbox', name: '背调_是' },
    { type: 'checkbox', name: '背调_否' },
  ]);
  const csvField = await writeCsv('group-field-column-data.csv', [
    ['背调_是'],
    ['true'],
    ['false'],
  ]);
  const rf = await fillPdfBatch(tplField, csvField, { outDir: await newOut() });
  assert.equal(rf.filled, 2);
  assert.ok(rf.match.matched.some((m) => m.field === '背调_是' && !m.group), '精确指向字段的列应走单字段匹配');
  const f1 = await readBack(rf.files[0]);
  assert.equal(f1['背调_是'].checked, true);
  assert.equal(f1['背调_否'].checked, false);
  const f2 = await readBack(rf.files[1]);
  assert.equal(f2['背调_是'].checked, false);
  assert.equal(f2['背调_否'].checked, false, '单字段旧行为：false 只取消自身，不勾另一侧');
});

test('A1 单 checkbox 旧行为不变：true/false 映射、无法识别不填保持原值；单独带后缀字段不组成组', async () => {
  const tpl = await makeForm(path.join(TMP, 'single-checkbox-template.pdf'), [
    { type: 'text', name: '姓名' },
    { type: 'checkbox', name: '同意' },
    { type: 'checkbox', name: '确认-是' },
  ]);
  const csv = await writeCsv('single-checkbox-data.csv', [
    ['姓名', '同意', '确认-是'],
    ['甲', '是', 'true'],
    ['乙', '否', 'false'],
    ['丙', 'maybe', 'yes'],
  ]);
  const r = await fillPdfBatch(tpl, csv, { outDir: await newOut() });
  assert.equal(r.filled, 3);
  // 确认-是 没有配对的 确认-否 → 不构成组，按旧单字段匹配列「确认-是」
  const m = r.match.matched.find((x) => x.field === '确认-是');
  assert.ok(m && !m.group, '单独带后缀的 checkbox 字段不应被当成组');
  const a = await readBack(r.files[0]);
  assert.equal(a['同意'].checked, true);
  assert.equal(a['确认-是'].checked, true);
  const b = await readBack(r.files[1]);
  assert.equal(b['同意'].checked, false);
  assert.equal(b['确认-是'].checked, false);
  const c = await readBack(r.files[2]);
  assert.equal(c['同意'].checked, false, '无法识别 → 不填，保持模板原值 false');
  assert.equal(c['确认-是'].checked, true);
  assert.ok(c['同意'] && r.items[2].skipped.some((s) => s.column === '同意' && /勾选值无法识别/.test(s.reason)));
});

// ─────────────────────────── B2：convertTables ───────────────────────────

test('B2 convertTables：CSV→XLSX 数字恢复（95/88.5 数值；0301/18 位身份证/带单位/破折号/带空格/前导零保持文本）', async () => {
  const csv = await writeCsv('scores.csv', [
    ['姓名', '学号', '数学', '语文', '身份证号', '备注', '单位', '千分位', '科学', '空格', '前导零', '小数', '长整数', '有效15', '有效16', '公式'],
    ['张三', '0301', '95', '88.5', '110101199001011234', '—', '95分', '1,234', '1e3', ' 95', '00', '0.5', '123456789012345', '0.123456789012345', '0.1234567890123456', '=1+1'],
    ['李四', '301', '100', '60.0', '110101199001011235', '正常', '90 分', '12,345.6', '2E5', '', '0', '.5', '1234567890123456', '123456789012345', '', '-5'],
  ]);
  const out = await newOut();
  const r = await convertTables([csv], { outDir: out, to: 'xlsx' });
  assert.equal(r.ok, true);
  const ws = await readSheet(r.outputs[0]);
  const cell = (a) => ws.getCell(a);

  // 文本保持：前导零 / 18 位长号码 / 破折号 / 单位 / 科学计数 / 带空格 / 公式（千分位金额改为数值，口径与跨表 append/join 一致）
  const textExpect = [
    ['B2', '0301'], ['E2', '110101199001011234'], ['F2', '—'], ['G2', '95分'],
    ['I2', '1e3'], ['J2', ' 95'], ['K2', '00'], ['O2', '0.1234567890123456'], ['P2', '=1+1'],
    ['E3', '110101199001011235'], ['F3', '正常'], ['G3', '90 分'], ['I3', '2E5'],
    ['M3', '1234567890123456'],
  ];
  for (const [addr, expected] of textExpect) {
    assert.equal(cell(addr).value, expected, `${addr} 应保持文本「${expected}」`);
    assert.ok(isTextCell(cell(addr)), `${addr} 应为字符串且 numFmt @，实际：${JSON.stringify(cell(addr).value)} / ${cell(addr).numFmt}`);
  }
  // 空单元格保持空（不是 0，也不是 "0"）
  assert.ok(cell('O3').value === '' || cell('O3').value === null, `O3 空单元格应保持空：${JSON.stringify(cell('O3').value)}`);

  // 数值恢复：95、88.5、301、100、60.0→60、0.5、.5→0.5、-5、15 位长整数
  const numExpect = [
    ['C2', 95], ['D2', 88.5], ['H2', 1234], ['L2', 0.5], ['M2', 123456789012345], ['N2', 0.123456789012345],
    ['B3', 301], ['C3', 100], ['D3', 60], ['H3', 12345.6], ['L3', 0.5], ['N3', 123456789012345], ['P3', -5],
  ];
  for (const [addr, expected] of numExpect) {
    assert.equal(cell(addr).value, expected, `${addr} 应为数值 ${expected}`);
    assert.equal(typeof cell(addr).value, 'number', `${addr} 类型应为 number`);
    assert.notEqual(cell(addr).numFmt, '@', `${addr} 数值不应带 numFmt @`);
  }
  // K3 '0' 转为数值 0（无前导零的单个 0）
  assert.equal(cell('K3').value, 0);
  assert.equal(typeof cell('K3').value, 'number');

  // notes 说明新规则（数值 + 文本保持）
  const notes = r.notes.join('\n');
  assert.match(notes, /数值/);
  assert.match(notes, /文本/);
  // 原 CSV 未被修改
  assert.ok((await fsp.readFile(csv, 'utf8')).includes('0301'));
});

test('B2 convertTables：skipRows=2 跳过两行标题（表头/数据从第 3 行开始）；textColumns 支持列名与 1 起列号并强制文本', async () => {
  const csv = await writeCsv('skip-rows.csv', [
    ['2025学年度第一学期期末成绩表'],
    ['初二3班（阅卷系统导出）'],
    ['姓名', '学号', '数学', '语文', '身份证号'],
    ['张三', '0301', '95', '88.5', '110101199001011234'],
    ['李四', '301', '87', '91.5', '110101199001011235'],
  ]);
  const r = await convertTables([csv], { outDir: await newOut(), to: 'xlsx', skipRows: 2, textColumns: '学号,语文' });
  assert.equal(r.ok, true);
  assert.equal(r.items[0].rows, 3, '跳过 2 行后剩 3 行（表头 + 2 数据）');
  assert.equal(r.summary[0].rows, 3);
  assert.equal(r.summary[0].cols, 5);
  const ws = await readSheet(r.outputs[0]);
  assert.deepEqual([1, 2, 3, 4, 5].map((c) => ws.getCell(1, c).value), ['姓名', '学号', '数学', '语文', '身份证号']);
  assert.equal(ws.getCell(2, 1).value, '张三');
  assert.equal(ws.getCell(3, 1).value, '李四');
  // 学号：0301 本来就有前导零保持文本；301 本来会变数值，被 textColumns 强制成文本
  assert.ok(isTextCell(ws.getCell(2, 2)), `学号 0301 应是文本：${ws.getCell(2, 2).value}/${ws.getCell(2, 2).numFmt}`);
  assert.equal(ws.getCell(2, 2).value, '0301');
  assert.equal(ws.getCell(3, 2).value, '301');
  assert.ok(isTextCell(ws.getCell(3, 2)), 'textColumns 应把无前导零的学号 301 强制为文本');
  // 数学列未在 textColumns → 数值
  assert.equal(ws.getCell(2, 3).value, 95);
  assert.equal(typeof ws.getCell(2, 3).value, 'number');
  // 语文列被 textColumns 强制文本（88.5 不会变数值）
  assert.equal(ws.getCell(2, 4).value, '88.5');
  assert.ok(isTextCell(ws.getCell(2, 4)), 'textColumns 应把语文列 88.5 强制为文本');
  assert.equal(ws.getCell(3, 4).value, '91.5');
  assert.ok(isTextCell(ws.getCell(3, 4)));
  // 跳过的标题行不应出现在输出里
  const all = [];
  ws.eachRow((row) => all.push(row.values.slice(1).map(String)));
  assert.ok(!all.some((r0) => r0.some((c) => c.includes('2025学年度'))), '第 1 行标题不应出现在输出里');
  assert.ok(!all.some((r0) => r0.some((c) => c.includes('阅卷系统导出'))), '第 2 行标题不应出现在输出里');

  // 1 起始列号形式：textColumns='3' → 数学列强制文本
  const r2 = await convertTables([csv], { outDir: await newOut(), to: 'xlsx', skipRows: 2, textColumns: '3' });
  const ws2 = await readSheet(r2.outputs[0]);
  assert.equal(ws2.getCell(2, 3).value, '95');
  assert.ok(isTextCell(ws2.getCell(2, 3)), '列号 3 应强制数学列为文本');
  assert.equal(ws2.getCell(2, 2).value, '0301', '未在 textColumns 的学号 0301 仍因前导零保持文本');
  assert.equal(typeof ws2.getCell(2, 2).value, 'string');

  // 界面传入的 skipRows 可能是字符串
  const r3 = await convertTables([csv], { outDir: await newOut(), to: 'xlsx', skipRows: '2', textColumns: '学号' });
  assert.equal(r3.items[0].rows, 3);
});

test('B2 convertTables 选项边界：skipRows 默认 0，CSV/TSV 与 xlsx 输入均生效；非法 skipRows 报 INVALID_SKIP_ROWS；跳完报 EMPTY_FILE；textColumns 找不到列只 warning', async () => {
  const csv = await writeCsv('skip-edge.csv', [['标题行'], ['姓名', '数学'], ['张三', '95']]);

  // 默认 skipRows=0：标题行仍在第 1 行
  const r0 = await convertTables([csv], { outDir: await newOut(), to: 'xlsx' });
  const ws0 = await readSheet(r0.outputs[0]);
  assert.equal(ws0.getCell('A1').value, '标题行');
  assert.equal(r0.items[0].rows, 3);

  // skipRows=1
  const r1 = await convertTables([csv], { outDir: await newOut(), to: 'xlsx', skipRows: 1 });
  const ws1 = await readSheet(r1.outputs[0]);
  assert.equal(ws1.getCell('A1').value, '姓名');
  assert.equal(ws1.getCell('B2').value, 95);
  assert.equal(r1.items[0].rows, 2);

  // csv → tsv 同样应用 skipRows
  const rTsv = await convertTables([csv], { outDir: await newOut(), to: 'tsv', skipRows: 1 });
  assert.equal(await fsp.readFile(rTsv.outputs[0], 'utf8'), '姓名\t数学\n张三\t95\n');

  // xlsx 输入同样应用 skipRows（RE-13）：跳过工作表开头 1 行标题后再导出
  const xlsx = await writeXlsx('skip-apply.xlsx', [['标题行'], ['姓名', '数学'], ['张三', 95]]);
  const rXlsx = await convertTables([xlsx], { outDir: await newOut(), to: 'csv', skipRows: 1, bom: false });
  assert.equal(await fsp.readFile(rXlsx.outputs[0], 'utf8'), '姓名,数学\r\n张三,95\r\n');

  // 非法 skipRows
  for (const bad of [-1, 1.5, 'abc', 1001, '3x']) {
    const badOut = await newOut();
    await assert.rejects(
      () => convertTables([csv], { outDir: badOut, to: 'xlsx', skipRows: bad }),
      (e) => e.name === 'UserError' && e.code === 'INVALID_SKIP_ROWS',
      `skipRows=${bad} 应报 INVALID_SKIP_ROWS`,
    );
  }
  // 跳过全部行 → EMPTY_FILE
  const emptyOut = await newOut();
  await assert.rejects(
    () => convertTables([csv], { outDir: emptyOut, to: 'xlsx', skipRows: 3 }),
    (e) => e.name === 'UserError' && e.code === 'EMPTY_FILE',
  );

  // textColumns 指定不存在的列名 / 超出范围的列号 → 只 warning，不失败
  const rWarn = await convertTables([csv], { outDir: await newOut(), to: 'xlsx', skipRows: 1, textColumns: '学号,数学,99' });
  assert.equal(rWarn.ok, true);
  assert.ok(Array.isArray(rWarn.warnings), 'warnings 应为数组');
  assert.ok(rWarn.warnings.some((w) => w.includes('学号')), `应提示列「学号」找不到：${JSON.stringify(rWarn.warnings)}`);
  assert.ok(rWarn.warnings.some((w) => w.includes('99')), `应提示列号 99 超出范围：${JSON.stringify(rWarn.warnings)}`);
  const wsWarn = await readSheet(rWarn.outputs[0]);
  assert.equal(wsWarn.getCell(2, 2).value, '95');
  assert.ok(isTextCell(wsWarn.getCell(2, 2)), '列名「数学」仍应生效为文本');
});

test('B2 convertTables 旧行为回归：xlsx→csv / csv↔tsv 不涉及数字恢复；安全默认值与公式注入防护不变', async () => {
  const xlsx = await writeXlsx('legacy-xlsx.xlsx', [['Name', 'Qty'], ['apple', 5], ['00123', '=cmd|calc']]);
  const r = await convertTables([xlsx], { outDir: await newOut(), to: 'csv', bom: false });
  const text = await fsp.readFile(r.outputs[0], 'utf8');
  assert.equal(text, 'Name,Qty\r\napple,5\r\n00123,\'=cmd|calc\r\n');

  // csv → tsv 仍是分隔符转换（文本原样，不做数值恢复）
  const csv = await writeCsv('legacy-swap.csv', [['姓名', '分数'], ['张三', '95']]);
  const t = await convertTables([csv], { outDir: await newOut(), to: 'tsv' });
  assert.equal(await fsp.readFile(t.outputs[0], 'utf8'), '姓名\t分数\n张三\t95\n');
});
