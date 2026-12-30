// 指间轻转 · 第四轮审计（R4C-01 / 02 / 04 / 05 / 09 / 16 / 18）回归测试
// 覆盖：
//   R4C-01 GBK / UTF-16LE BOM / UTF-8 BOM CSV → pdf-forms-batch / pdf-stamp 字段与文件名正确；坏字节明确 DATA_ENCODING_UNSUPPORTED 且不产出
//   R4C-02 CSV 引号未闭合 → table-convert / table-merge / qr-code 三处都抛 CSV_UNTERMINATED_QUOTE（带行号）且不产出
//   R4C-04 mask 列名一个都找不到 / 0 数据行 / 命中空表头 → 不输出 -脱敏.xlsx，文件项 ok:false + MASK_COLUMNS_NOT_FOUND，全失败抛错（报告先写）
//          部分缺列 → 照常输出，warnings/报告/report 字段显式写「未脱敏」；大小写仅不同且唯一 → 自动匹配并 warning
//   R4C-05 模板页 /Rotate 非 0 → stamp / grid 都拒绝 STAMP_ROTATED_PAGE；/Rotate=0 正常
//   R4C-09 / R4C-18 文案：append/join 不再写「全部按字符串写入」，改为「数字恢复为数值（≤9 位有效数字），前导零/长号码/手机号等保持文本」
//   R4C-16 append/join 数值阈值 ≤9 位有效数字（10 位编号/11 位手机号保持文本）；列名仅大小写不同 → warnings 提示（不自动合并）
// 夹具全部自造（合成模板 + 合成数据表），写入 os.tmpdir 并在结束时清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import { fillPdfBatch } from '../src/core/pdf-forms-batch.mjs';
import { readPdfFormFields } from '../src/core/pdf-extra.mjs';
import { stampPdfBatch, stampGrid } from '../src/core/pdf-stamp.mjs';
import { convertTables } from '../src/core/table-tools.mjs';
import { mergeTables } from '../src/core/table-merge.mjs';
import { qrCode } from '../src/core/image-extras.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-audit4-csv-'));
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

async function listDir(dir) {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

async function rejectsCode(promise, code, messagePattern) {
  await assert.rejects(promise, (err) => {
    assert.equal(err && err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    if (messagePattern) assert.match(err.message, messagePattern, `错误信息应匹配 ${messagePattern}：${err.message}`);
    return true;
  });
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

async function sheetOf(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  const cell = (r, c) => ws.getRow(r).getCell(c);
  return { wb, ws, cell, val: (r, c) => cell(r, c).value };
}

/** 合成单页 AcroForm 模板：字段 name / dept。 */
async function makeFormTemplate(file) {
  const doc = await Cantoo.PDFDocument.create();
  const page = doc.addPage([420, 595]);
  const form = doc.getForm();
  const f1 = form.createTextField('name');
  f1.addToPage(page, { x: 40, y: 500, width: 220, height: 20 });
  const f2 = form.createTextField('dept');
  f2.addToPage(page, { x: 40, y: 460, width: 220, height: 20 });
  await fsp.writeFile(file, await doc.save());
  return file;
}

/** 合成带 /Rotate 的无表单框模板：rotations 为每页旋转角（0 不设）。 */
async function makeRotatedStampTemplate(file, rotations) {
  const doc = await Cantoo.PDFDocument.create();
  for (const rot of rotations) {
    const page = doc.addPage([420, 595]);
    if (rot) page.setRotation(Cantoo.degrees(rot));
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

// ───────────────────────── R4C-01：CSV 编码探测 ─────────────────────────

// GBK: "name,dept\r\n张三,生产部\r\n李四,质检部\r\n"
const GBK_CSV_B64 = 'bmFtZSxkZXB0DQrVxcj9LMn6svqyvw0KwO7LxCzWyrzssr8NCg==';
const DATA_TEXT = 'name,dept\r\n张三,生产部\r\n李四,质检部\r\n';

function csvCaseBuffers() {
  return [
    ['gbk', Buffer.from(GBK_CSV_B64, 'base64')],
    ['utf16le-bom', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(DATA_TEXT, 'utf16le')])],
    ['utf8-bom', Buffer.from('\uFEFF' + DATA_TEXT, 'utf8')],
  ];
}

test('R4C-01 fillPdfBatch：GBK / UTF-16LE BOM / UTF-8 BOM CSV 的字段值与输出文件名正确（不乱码）', async () => {
  const tpl = await makeFormTemplate(path.join(TMP, 'r4c01-form-template.pdf'));
  for (const [label, buf] of csvCaseBuffers()) {
    const csv = path.join(TMP, `r4c01-${label}.csv`);
    await fsp.writeFile(csv, buf);
    const outDir = await newOut();
    const r = await fillPdfBatch(tpl, csv, { outDir, nameColumn: 'name' });
    assert.equal(r.ok, true, `${label}: ok`);
    assert.equal(r.filled, 2, `${label}: filled 2`);
    assert.equal(r.failed, 0, `${label}: failed 0`);
    assert.deepEqual(r.files.map((f) => path.basename(f)), ['张三.pdf', '李四.pdf'], `${label}: 文件名不应乱码`);
    for (const [file, wantName, wantDept] of [[r.files[0], '张三', '生产部'], [r.files[1], '李四', '质检部']]) {
      const got = await readPdfFormFields(file);
      const map = Object.fromEntries((got.fields || []).map((f) => [f.name, f.value]));
      assert.equal(map.name, wantName, `${label}: 字段 name 应为 ${wantName}，实际 ${map.name}`);
      assert.equal(map.dept, wantDept, `${label}: 字段 dept 应为 ${wantDept}，实际 ${map.dept}`);
    }
  }
});

test('R4C-01 stampPdfBatch：GBK / UTF-16LE BOM / UTF-8 BOM CSV 套打值与文件名正确（不乱码）', async () => {
  const tpl = await makeRotatedStampTemplate(path.join(TMP, 'r4c01-stamp-template.pdf'), [0]);
  const layout = JSON.stringify({
    fields: [
      { column: 'name', page: 1, x: 20, y: 30, size: 14 },
      { column: 'dept', page: 1, x: 20, y: 50, size: 14 },
    ],
  });
  for (const [label, buf] of csvCaseBuffers()) {
    const csv = path.join(TMP, `r4c01-stamp-${label}.csv`);
    await fsp.writeFile(csv, buf);
    const outDir = await newOut();
    const r = await stampPdfBatch(tpl, csv, { outDir, layout, nameColumn: 'name' });
    assert.equal(r.ok, true, `${label}: ok`);
    assert.equal(r.filled, 2, `${label}: filled 2`);
    assert.deepEqual(r.files.map((f) => path.basename(f)), ['张三.pdf', '李四.pdf'], `${label}: 文件名不应乱码`);
    const item0 = r.items[0];
    const drawn = Object.fromEntries(item0.drawnFields.map((d) => [d.column, d.value]));
    assert.equal(drawn.name, '张三', `${label}: 套打 name 值`);
    assert.equal(drawn.dept, '生产部', `${label}: 套打 dept 值`);
    const item1 = r.items[1];
    const drawn1 = Object.fromEntries(item1.drawnFields.map((d) => [d.column, d.value]));
    assert.equal(drawn1.name, '李四', `${label}: 套打 name 值`);
    assert.equal(drawn1.dept, '质检部', `${label}: 套打 dept 值`);
  }
});

test('R4C-01 坏字节（无效 UTF-16LE BOM / 随机 0xFF 字节）→ DATA_ENCODING_UNSUPPORTED 且不产出任何文件', async () => {
  const tplForm = await makeFormTemplate(path.join(TMP, 'r4c01-bad-form-template.pdf'));
  const tplStamp = await makeRotatedStampTemplate(path.join(TMP, 'r4c01-bad-stamp-template.pdf'), [0]);
  const layout = JSON.stringify({ fields: [{ column: 'name', page: 1, x: 20, y: 30, size: 14 }] });
  const badCases = [
    ['utf16le-invalid', Buffer.from([0xff, 0xfe, 0x00, 0xd8])], // BOM + 孤立高代理
    ['garbage-ff', Buffer.from([0xff, 0xff, 0xff, 0xff])], // 不是 UTF-8 / UTF-16 / GB18030
  ];
  for (const [label, buf] of badCases) {
    const bad = path.join(TMP, `r4c01-bad-${label}.csv`);
    await fsp.writeFile(bad, buf);

    const out1 = await newOut();
    await rejectsCode(fillPdfBatch(tplForm, bad, { outDir: out1, nameColumn: 'name' }), 'DATA_ENCODING_UNSUPPORTED');
    assert.deepEqual(await listDir(out1), [], `${label}: fillPdfBatch 失败时不应产出文件/目录`);

    const out2 = await newOut();
    await rejectsCode(stampPdfBatch(tplStamp, bad, { outDir: out2, layout, nameColumn: 'name' }), 'DATA_ENCODING_UNSUPPORTED');
    assert.deepEqual(await listDir(out2), [], `${label}: stampPdfBatch 失败时不应产出文件/目录`);
  }
});

// ───────────────────────── R4C-02：CSV 引号未闭合 ─────────────────────────

const UNTERMINATED_CSV = '\uFEFF姓名,分数\n"张三,95\n李四,88.5\n王五,70\n';

test('R4C-02 table-convert：CSV 引号未闭合 → CSV_UNTERMINATED_QUOTE（带行号），不产出 xlsx', async () => {
  const bad = path.join(TMP, 'r4c02-bad.csv');
  await fsp.writeFile(bad, UNTERMINATED_CSV, 'utf8');
  const outDir = await newOut();
  await rejectsCode(convertTables([bad], { outDir, to: 'xlsx' }), 'CSV_UNTERMINATED_QUOTE', /第 2 行/);
  assert.deepEqual(await listDir(outDir), [], '解析失败时不应产出文件');
});

test('R4C-02 table-merge：CSV 引号未闭合 → CSV_UNTERMINATED_QUOTE（带行号），不产出 xlsx', async () => {
  const bad = path.join(TMP, 'r4c02-bad-merge.csv');
  await fsp.writeFile(bad, UNTERMINATED_CSV, 'utf8');
  const outDir = await newOut();
  await rejectsCode(mergeTables([bad], { outDir, action: 'append' }), 'CSV_UNTERMINATED_QUOTE', /第 2 行/);
  assert.deepEqual(await listDir(outDir), [], '解析失败时不应产出文件');
});

test('R4C-02 qr-code 批量：CSV 引号未闭合 → CSV_UNTERMINATED_QUOTE（带行号），不产出 PNG', async () => {
  const bad = path.join(TMP, 'r4c02-bad-qr.csv');
  await fsp.writeFile(bad, UNTERMINATED_CSV, 'utf8');
  const outDir = await newOut();
  await rejectsCode(qrCode([bad], { outDir, action: 'generate' }), 'CSV_UNTERMINATED_QUOTE', /第 2 行/);
  assert.deepEqual(await listDir(outDir), [], '解析失败时不应产出 PNG/汇总');
});

test('R4C-02 引号内有合法换行（已闭合）仍可正常解析，不误报', async () => {
  const good = path.join(TMP, 'r4c02-good-quoted.csv');
  await fsp.writeFile(good, '\uFEFF姓名,备注\n"张三","第一行\n第二行"\n', 'utf8');
  const outDir = await newOut();
  const r = await convertTables([good], { outDir, to: 'xlsx' });
  assert.equal(r.ok, true);
  const { val } = await sheetOf(r.outputs[0]);
  assert.equal(val(2, 1), '张三');
  assert.equal(val(2, 2), '第一行\n第二行');
});

// ───────────────────────── R4C-04：脱敏列名写错 / 缺列 ─────────────────────────

test('R4C-04 mask 列名写错（一个都找不到）→ 抛 MASK_COLUMNS_NOT_FOUND、不输出 -脱敏.xlsx，报告先写', async () => {
  const a = await writeCsv('r4c04-wrong.csv', [
    ['姓名', '手机号', '备注'],
    ['张三', '13800138000', '普通'],
    ['李四', '13900139000', '普通'],
  ]);
  const outDir = await newOut();
  await rejectsCode(
    mergeTables([a], { outDir, action: 'mask', maskColumns: '手机号码', maskMode: 'phone' }),
    'MASK_COLUMNS_NOT_FOUND',
  );
  const names = await listDir(outDir);
  assert.ok(!names.some((n) => n.endsWith('.xlsx')), `不得输出任何 xlsx（尤其 -脱敏.xlsx）：${names.join(', ')}`);
  assert.ok(names.includes('脱敏报告.txt'), `应先写脱敏报告再抛错：${names.join(', ')}`);
  const report = await fsp.readFile(path.join(outDir, '脱敏报告.txt'), 'utf8');
  assert.ok(report.includes('手机号码'), '报告应写明用户请求的列');
  assert.ok(report.includes('MASK_COLUMNS_NOT_FOUND'), '报告应写明错误码');
});

test('R4C-04 mask 数据表只有表头（0 数据行）→ MASK_COLUMNS_NOT_FOUND，不输出 -脱敏.xlsx', async () => {
  const b = await writeCsv('r4c04-header-only.csv', [['姓名', '手机号']]);
  const outDir = await newOut();
  await rejectsCode(
    mergeTables([b], { outDir, action: 'mask', maskColumns: '姓名', maskMode: 'name' }),
    'MASK_COLUMNS_NOT_FOUND',
  );
  const names = await listDir(outDir);
  assert.ok(!names.some((n) => n.endsWith('.xlsx')), `不得输出 xlsx：${names.join(', ')}`);
});

test('R4C-04 mask 命中列全是空表头（自动命名的「列N」）→ MASK_COLUMNS_NOT_FOUND，不输出 -脱敏.xlsx', async () => {
  const c = await writeCsv('r4c04-empty-header.csv', [
    ['姓名', '', '手机号'],
    ['张三', '男', '13800138000'],
  ]);
  const outDir = await newOut();
  await rejectsCode(
    mergeTables([c], { outDir, action: 'mask', maskColumns: '列2', maskMode: 'full' }),
    'MASK_COLUMNS_NOT_FOUND',
  );
  const names = await listDir(outDir);
  assert.ok(!names.some((n) => n.endsWith('.xlsx')), `不得输出 xlsx：${names.join(', ')}`);
});

test('R4C-04 mask 部分列缺失 → 不输出脱敏文件，抛 MASK_COLUMNS_NOT_FOUND；报告写明缺列（避免未脱敏列以「脱敏」交付）', async () => {
  const d = await writeCsv('r4c04-partial.csv', [
    ['姓名', '手机号', '备注'],
    ['张三', '13800138000', '普通'],
    ['李四', '13900139000', '普通'],
  ]);
  const outDir = await newOut();
  await rejectsCode(
    mergeTables([d], { outDir, action: 'mask', maskColumns: '姓名,手机号码', maskMode: 'auto' }),
    'MASK_COLUMNS_NOT_FOUND',
  );
  const names = await listDir(outDir);
  assert.ok(!names.some((n) => n.endsWith('.xlsx')), `部分列找不到时不得输出脱敏文件：${names.join(', ')}`);
  assert.ok(names.includes('脱敏报告.txt'), `应先写脱敏报告：${names.join(', ')}`);
  const report = await fsp.readFile(path.join(outDir, '脱敏报告.txt'), 'utf8');
  assert.ok(report.includes('MASK_COLUMNS_NOT_FOUND'), `报告应写明错误码：\n${report}`);
  assert.ok(report.includes('手机号码'), `报告应写明缺失列：\n${report}`);
  assert.ok(report.includes('未输出脱敏文件'), `报告应写明未输出：\n${report}`);
});

test('R4C-04/RF-19 mask 重复同名列（手机号 / 手机号_2）一并脱敏，第二列不泄露', async () => {
  const d = await writeCsv('r4c04-dupcol.csv', [
    ['姓名', '手机号', '手机号', '银行卡号'],
    ['张三', '13800138000', '13900139000', '6222021234567890123'],
  ]);
  const outDir = await newOut();
  const r = await mergeTables([d], { outDir, action: 'mask', maskColumns: '姓名,手机号,银行卡号', maskMode: 'auto' });
  assert.equal(r.ok, true);
  const cols = r.files[0].maskedColumns.map((m) => m.column);
  assert.ok(cols.includes('手机号') && cols.includes('手机号_2'), `重复列应都脱敏：${JSON.stringify(cols)}`);
  const { val } = await sheetOf(r.output);
  assert.equal(val(2, 1), '张*');
  assert.equal(val(2, 2), '138****8000');
  assert.equal(val(2, 3), '139****9000', '第二个同名列也必须脱敏');
  assert.equal(val(2, 4), '6222****0123', '银行卡列应脱敏');
  assert.ok(r.warnings.some((w) => w.includes('重复同名列') && w.includes('手机号_2')), `应有重复同名列告警：${r.warnings.join(' | ')}`);
});

test('R4C-04 mask 列名大小写仅不同且唯一（phone vs Phone）→ 自动匹配并 warning 说明', async () => {
  const e = await writeCsv('r4c04-case.csv', [
    ['姓名', 'Phone'],
    ['张三', '13800138000'],
  ]);
  const outDir = await newOut();
  const r = await mergeTables([e], { outDir, action: 'mask', maskColumns: 'phone', maskMode: 'phone' });
  assert.equal(r.ok, true);
  assert.equal(r.files[0].maskedColumns.length, 1);
  assert.equal(r.files[0].maskedColumns[0].column, 'Phone', '报告/结果应写实际匹配到的表头名');
  assert.ok(
    r.warnings.some((w) => w.includes('大小写') && w.includes('Phone') && w.includes('phone')),
    `应 warning 说明大小写匹配：${r.warnings.join(' | ')}`,
  );
  const { val } = await sheetOf(r.output);
  assert.equal(val(2, 2), '138****8000');
});

test('R4C-04 mask 多文件部分失败：失败文件项 ok:false + MASK_COLUMNS_NOT_FOUND，成功文件照常输出', async () => {
  const bad = await writeCsv('r4c04-two-bad.csv', [
    ['姓名', '备注'],
    ['李四', 'x'],
  ]);
  const good = await writeCsv('r4c04-two-ok.csv', [
    ['姓名', '手机号'],
    ['张三', '13800138000'],
  ]);
  const outDir = await newOut();
  const r = await mergeTables([bad, good], { outDir, action: 'mask', maskColumns: '手机号', maskMode: 'phone' });
  assert.equal(r.ok, true);
  const badFile = r.files.find((f) => path.basename(f.input) === 'r4c04-two-bad.csv');
  const okFile = r.files.find((f) => path.basename(f.input) === 'r4c04-two-ok.csv');
  assert.equal(badFile.ok, false);
  assert.equal(badFile.code, 'MASK_COLUMNS_NOT_FOUND');
  assert.equal(badFile.output, undefined, '失败文件项不应带 output');
  assert.equal(okFile.ok, true);
  assert.equal(fs.existsSync(okFile.output), true);
  assert.equal(r.failed, 1);
  const names = await listDir(outDir);
  assert.ok(!names.includes('r4c04-two-bad-脱敏.xlsx'), '失败文件不得输出 -脱敏.xlsx');
  assert.ok(names.includes('r4c04-two-ok-脱敏.xlsx'));
  assert.ok(r.warnings.some((w) => w.includes('r4c04-two-bad.csv') && w.includes('未输出')), `应警告失败文件：${r.warnings.join(' | ')}`);
});

test('R4C-04 mask 多文件全部缺列 → 先写报告再抛 MASK_COLUMNS_NOT_FOUND，不输出任何 xlsx', async () => {
  const bad1 = await writeCsv('r4c04-allbad-1.csv', [['姓名', '备注'], ['张三', 'a']]);
  const bad2 = await writeCsv('r4c04-allbad-2.csv', [['姓名', '备注'], ['李四', 'b']]);
  const outDir = await newOut();
  await rejectsCode(
    mergeTables([bad1, bad2], { outDir, action: 'mask', maskColumns: '手机号', maskMode: 'phone' }),
    'MASK_COLUMNS_NOT_FOUND',
  );
  const names = await listDir(outDir);
  assert.ok(!names.some((n) => n.endsWith('.xlsx')), `不得输出 xlsx：${names.join(', ')}`);
  assert.ok(names.includes('脱敏报告.txt'), `应先写报告：${names.join(', ')}`);
  const report = await fsp.readFile(path.join(outDir, '脱敏报告.txt'), 'utf8');
  assert.ok(report.includes('MASK_COLUMNS_NOT_FOUND'));
  assert.ok(report.includes('r4c04-allbad-1.csv') && report.includes('r4c04-allbad-2.csv'));
});

// ───────────────────────── R4C-05：/Rotate 页面 ─────────────────────────

test('R4C-05 stampPdfBatch：模板第 1 页 /Rotate=90 → STAMP_ROTATED_PAGE（页面提示 + 角度），不产出', async () => {
  const rot = await makeRotatedStampTemplate(path.join(TMP, 'r4c05-rot90.pdf'), [90]);
  const csv = await writeCsv('r4c05-data.csv', [['name'], ['张三']]);
  const layout = JSON.stringify({ fields: [{ column: 'name', page: 1, x: 20, y: 30, size: 14 }] });
  const outDir = await newOut();
  await rejectsCode(
    stampPdfBatch(rot, csv, { outDir, layout, nameColumn: 'name' }),
    'STAMP_ROTATED_PAGE',
    /第 1 页带旋转（90°）/,
  );
  assert.deepEqual(await listDir(outDir), [], '旋转页拒绝时不产出');
});

test('R4C-05 模板第 2 页 /Rotate=270 → STAMP_ROTATED_PAGE 指出第 2 页与角度', async () => {
  const rot = await makeRotatedStampTemplate(path.join(TMP, 'r4c05-rot270.pdf'), [0, 270]);
  const csv = await writeCsv('r4c05-data2.csv', [['name'], ['张三']]);
  const layout = JSON.stringify({ fields: [{ column: 'name', page: 1, x: 20, y: 30, size: 14 }] });
  const outDir = await newOut();
  await rejectsCode(
    stampPdfBatch(rot, csv, { outDir, layout, nameColumn: 'name' }),
    'STAMP_ROTATED_PAGE',
    /第 2 页带旋转（270°）/,
  );
});

test('R4C-05 grid（stampPdfBatch action=grid 与 stampGrid）：旋转页都拒绝 STAMP_ROTATED_PAGE，不产出', async () => {
  const rot = await makeRotatedStampTemplate(path.join(TMP, 'r4c05-rot180.pdf'), [180]);
  const out1 = await newOut();
  await rejectsCode(
    stampPdfBatch(rot, { action: 'grid', outDir: out1 }),
    'STAMP_ROTATED_PAGE',
    /第 1 页带旋转（180°）/,
  );
  assert.deepEqual(await listDir(out1), [], 'grid 拒绝时不产出');
  const out2 = await newOut();
  await rejectsCode(stampGrid(rot, { outDir: out2 }), 'STAMP_ROTATED_PAGE', /第 1 页带旋转（180°）/);
  assert.deepEqual(await listDir(out2), [], 'stampGrid 拒绝时不产出');
});

test('R4C-05 /Rotate=0 的模板：stampPdfBatch 与 stampGrid 正常成功', async () => {
  const tpl = await makeRotatedStampTemplate(path.join(TMP, 'r4c05-rot0.pdf'), [0]);
  const csv = await writeCsv('r4c05-data0.csv', [['name'], ['张三']]);
  const layout = JSON.stringify({ fields: [{ column: 'name', page: 1, x: 20, y: 30, size: 14 }] });
  const r = await stampPdfBatch(tpl, csv, { outDir: await newOut(), layout, nameColumn: 'name' });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 1);
  assert.equal(path.basename(r.files[0]), '张三.pdf');
  const g = await stampGrid(tpl, { outDir: await newOut() });
  assert.equal(g.ok, true);
  assert.equal(g.pageCount, 1);
});

// ───────────────────────── R4C-09 / R4C-18：文案与真实写入类型一致 ─────────────────────────

test('R4C-09 append：notes 写「数字恢复为数值（≤9 位有效数字），前导零/长号码/手机号保持文本」，不再写「全部按字符串写入」', async () => {
  const a = await writeCsv('r4c09-a.csv', [
    ['姓名', '分数', '学号', '手机号'],
    ['张三', '95', '0301', '13800138000'],
    ['李四', '88.5', '0302', '13900139000'],
  ]);
  const b = await writeCsv('r4c09-b.csv', [
    ['姓名', '分数', '学号', '手机号'],
    ['王五', '70', '1234567890', '13700137000'],
  ]);
  const outDir = await newOut();
  const r = await mergeTables([a, b], { outDir, action: 'append' });
  assert.equal(r.ok, true);

  const allNotes = r.notes.join('\n');
  assert.ok(!allNotes.includes('全部按字符串写入'), `notes 不应再写「全部按字符串写入」：${allNotes}`);
  assert.ok(!allNotes.includes('15 位'), `notes 不应再写 15 位口径：${allNotes}`);
  assert.ok(
    r.notes.some((n) => n.includes('数字恢复为数值') && n.includes('9 位有效数字') && n.includes('前导零') && n.includes('手机号') && n.includes('保持文本')),
    `notes 应写明数值恢复规则：${allNotes}`,
  );

  const { val, cell } = await sheetOf(r.output);
  // 95、88.5、70 → 数值
  assert.equal(val(2, 2), 95);
  assert.equal(typeof val(2, 2), 'number');
  assert.equal(val(3, 2), 88.5);
  assert.equal(typeof val(3, 2), 'number');
  assert.equal(val(4, 2), 70);
  // 前导零、长号码、10 位编号、11 位手机号 → 文本（numFmt @）
  assert.equal(val(2, 3), '0301');
  assert.equal(typeof val(2, 3), 'string');
  assert.equal(cell(2, 3).numFmt, '@');
  assert.equal(val(4, 3), '1234567890');
  assert.equal(typeof val(4, 3), 'string');
  assert.equal(cell(4, 3).numFmt, '@');
  assert.equal(val(2, 4), '13800138000');
  assert.equal(typeof val(2, 4), 'string');
  assert.equal(cell(2, 4).numFmt, '@');
});

test('R4C-09/R4C-18 join：notes 与合并报告同样改成 ≤9 位数值恢复口径，不再写「全部按字符串写入」', async () => {
  const main = await writeCsv('r4c09-join-a.csv', [
    ['学号', '姓名', '分数'],
    ['0301', '张三', '95'],
  ]);
  const attach = await writeCsv('r4c09-join-b.csv', [
    ['学号', '班级'],
    ['0301', '1班'],
  ]);
  const r = await mergeTables([main, attach], { outDir: await newOut(), action: 'join', keyColumn: '学号' });
  assert.equal(r.ok, true);
  const allNotes = r.notes.join('\n');
  assert.ok(!allNotes.includes('全部按字符串写入'), `join notes 不应再写「全部按字符串写入」：${allNotes}`);
  assert.ok(allNotes.includes('9 位有效数字'), `join notes 应写 ≤9 位有效数字：${allNotes}`);
  const report = await fsp.readFile(r.report, 'utf8');
  assert.ok(!report.includes('全部按字符串写入'), '合并报告不应再写「全部按字符串写入」');
  assert.ok(!report.includes('值按读入的字符串写入'), '合并报告不应再写「值按读入的字符串写入」');
  assert.ok(report.includes('9 位有效数字') && report.includes('前导零') && report.includes('手机号') && report.includes('保持文本'),
    `合并报告应写明数值恢复规则：\n${report}`);

  const { val } = await sheetOf(r.output);
  assert.equal(val(2, 3), 95);
  assert.equal(typeof val(2, 3), 'number');
});

// ───────────────────────── R4C-16：数值阈值 ≤9 + 列名大小写 ─────────────────────────

test('R4C-16 append：10 位纯数字编号保持文本；Name/name 仅大小写不同 → warning 提示（不自动合并）', async () => {
  const a = await writeCsv('r4c16-a.csv', [
    ['Name', '编号'],
    ['张三', '1234567890'],
  ]);
  const b = await writeCsv('r4c16-b.csv', [
    ['name', '编号'],
    ['李四', '1234567891'],
  ]);
  const outDir = await newOut();
  const r = await mergeTables([a, b], { outDir, action: 'append' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.columns, ['Name', '编号', 'name']);
  assert.ok(
    r.warnings.some((w) => w.includes('仅大小写不同') && w.includes('Name') && w.includes('name')),
    `warnings 应提示仅大小写不同的列名：${r.warnings.join(' | ')}`,
  );

  const { val, cell } = await sheetOf(r.output);
  assert.deepEqual([val(2, 1), val(2, 2), val(2, 3)], ['张三', '1234567890', '']);
  assert.deepEqual([val(3, 1), val(3, 2), val(3, 3)], ['', '1234567891', '李四']);
  assert.equal(typeof val(2, 2), 'string', '10 位编号必须保持文本（≤9 位才恢复数值）');
  assert.equal(typeof val(3, 2), 'string');
  assert.equal(cell(2, 2).numFmt, '@');
  assert.equal(cell(3, 2).numFmt, '@');
});

test('R4C-16 join：Name/name 仅大小写不同 → warning 提示；数值阈值同为 ≤9 位', async () => {
  const main = await writeCsv('r4c16-join-m.csv', [
    ['Name', '编号', '分数'],
    ['张三', '0301', '88.5'],
  ]);
  const attach = await writeCsv('r4c16-join-t.csv', [
    ['name', '编号'],
    ['李四', '0301'],
  ]);
  const r = await mergeTables([main, attach], { outDir: await newOut(), action: 'join', keyColumn: '编号' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.columns, ['Name', '编号', '分数', 'name']);
  assert.ok(
    r.warnings.some((w) => w.includes('仅大小写不同') && w.includes('Name') && w.includes('name')),
    `join warnings 应提示仅大小写不同的列名：${r.warnings.join(' | ')}`,
  );
  const { val } = await sheetOf(r.output);
  assert.equal(val(2, 1), '张三');
  assert.equal(val(2, 4), '李四');
  assert.equal(val(2, 3), 88.5);
  assert.equal(typeof val(2, 3), 'number');
});

test('R4C-16 append：仅首尾空格不同的列名（「 Name 」 vs「Name」）自动对齐，不拆列也不产生大小写警告', async () => {
  const a = await writeCsv('r4c16-space-a.csv', [['Name', '编号'], ['张三', '0301']]);
  const b = await writeCsv('r4c16-space-b.csv', [[' Name ', '编号'], ['李四', '0302']]);
  const r = await mergeTables([a, b], { outDir: await newOut(), action: 'append' });
  assert.deepEqual(r.columns, ['Name', '编号'], '首尾空格 trim 后同名列应合并为同一列（去空格对齐，不回归）');
  assert.ok(!r.warnings.some((w) => w.includes('仅大小写不同')), `首尾空格已对齐，不应报大小写警告：${r.warnings.join(' | ')}`);
  const { val } = await sheetOf(r.output);
  assert.deepEqual([val(2, 1), val(3, 1)], ['张三', '李四']);
});
