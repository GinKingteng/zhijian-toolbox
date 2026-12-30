// 指间轻转 · P21 PDF 表单 CSV/Excel 批量填写测试（先写断言，再实现）
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ExcelJS from 'exceljs';
import { readPdfFormFields } from '../src/core/pdf-extra.mjs';
import { fillPdfBatch } from '../src/core/pdf-forms-batch.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-forms-batch-'));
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

const TEMPLATE = path.join(TMP, '报名表.pdf');

/** 模板：文本（含中文）、复选框、下拉、单选、多选列表；另含两列宽松匹配会冲突的字段与一个未对应列的字段。 */
async function makeTemplate(file) {
  const doc = await Cantoo.PDFDocument.create();
  const page = doc.addPage([420, 595]);
  const form = doc.getForm();
  const addText = (name, y) => {
    const f = form.createTextField(name);
    f.addToPage(page, { x: 40, y, width: 240, height: 22 });
  };
  addText('fullName', 520);
  addText('email', 485);
  addText('phone', 450);
  addText('addressLine1', 415);
  addText('address_line_1', 380);
  const agree = form.createCheckBox('agree');
  agree.addToPage(page, { x: 40, y: 340, width: 16, height: 16 });
  const color = form.createDropdown('color');
  color.addOptions(['red', 'blue', 'green']);
  color.addToPage(page, { x: 40, y: 300, width: 120, height: 22 });
  const size = form.createRadioGroup('size');
  size.addOptionToPage('S', page, { x: 40, y: 260, width: 14, height: 14 });
  size.addOptionToPage('M', page, { x: 80, y: 260, width: 14, height: 14 });
  const multi = form.createOptionList('multi');
  multi.addOptions(['a', 'b', 'c']);
  multi.enableMultiselect();
  multi.addToPage(page, { x: 40, y: 200, width: 100, height: 50 });
  await fsp.writeFile(file, await doc.save());
}

await makeTemplate(TEMPLATE);
const TEMPLATE_BYTES = await fsp.readFile(TEMPLATE);

function csvCell(v) {
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

async function writeCsv(name, rows) {
  const file = path.join(TMP, name);
  await fsp.writeFile(file, '\uFEFF' + rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n', 'utf8');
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

async function readBack(file) {
  const r = await readPdfFormFields(file);
  assert.equal(r.ok, true, `readPdfFormFields 应成功：${file}`);
  return Object.fromEntries(r.fields.map((f) => [f.name, f]));
}

test('CSV 3 行：宽松表头匹配、text/checkbox/dropdown/radio/optionlist 填充、nameColumn 命名、报告与模板不变', async () => {
  const csv = await writeCsv('data.csv', [
    ['Full Name', 'email', 'AGREE', 'Color', 'size', 'multi', 'unused_col'],
    ['张三', 'zhang@example.com', '是', 'red', 'M', 'a,b', 'foo'],
    ['李四', 'li@example.com', 'no', 'blue', 'S', 'c', 'bar'],
    ['王五', '', '1', 'green', 'M', 'a,c', 'baz'],
  ]);
  const outDir = await newOut();
  const r = await fillPdfBatch(TEMPLATE, csv, { outDir, nameColumn: 'Full Name' });

  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);
  assert.equal(r.failed, 0);
  assert.equal(r.items.length, 3);
  assert.equal(r.files.length, 3);
  assert.equal(path.basename(r.folder), '报名表-批量填写');
  assert.ok(r.folder.startsWith(outDir));
  assert.deepEqual(r.files.map((f) => path.basename(f)), ['张三.pdf', '李四.pdf', '王五.pdf']);
  await fsp.access(r.report);
  assert.equal(path.basename(r.report), '字段匹配报告.txt');

  // match 汇总
  const m = r.match;
  assert.ok(m.matched.some((x) => x.column === 'Full Name' && x.field === 'fullName' && x.loose === true), 'Full Name 宽松匹配 fullName');
  assert.ok(m.matched.some((x) => x.column === 'email' && x.field === 'email' && x.loose === false), 'email 精确匹配');
  assert.ok(m.matched.some((x) => x.column === 'AGREE' && x.field === 'agree'));
  assert.ok(m.matched.some((x) => x.column === 'Color' && x.field === 'color'));
  assert.ok(m.matched.some((x) => x.column === 'size' && x.field === 'size'));
  assert.ok(m.matched.some((x) => x.column === 'multi' && x.field === 'multi'));
  assert.ok(m.unmatched.includes('unused_col'), '未匹配的表头列');
  assert.ok(m.missing.includes('phone'), '模板里没有对应列的字段');
  assert.ok(m.missing.includes('addressLine1'));
  assert.ok(m.missing.includes('address_line_1'));
  assert.deepEqual(m.ambiguous, []);

  // 读回第 1 份
  const a = await readBack(r.files[0]);
  assert.equal(a.fullName.value, '张三');
  assert.equal(a.email.value, 'zhang@example.com');
  assert.equal(a.agree.checked, true);
  assert.equal(a.color.value, 'red');
  assert.equal(a.size.value, 'M');
  assert.deepEqual(a.multi.value, ['a', 'b']);
  assert.equal(a.phone.value, '');

  // 读回第 2 份
  const b = await readBack(r.files[1]);
  assert.equal(b.fullName.value, '李四');
  assert.equal(b.email.value, 'li@example.com');
  assert.equal(b.agree.checked, false);
  assert.equal(b.color.value, 'blue');
  assert.equal(b.size.value, 'S');
  assert.deepEqual(b.multi.value, ['c']);

  // 读回第 3 份（空邮箱保持空）
  const c = await readBack(r.files[2]);
  assert.equal(c.fullName.value, '王五');
  assert.equal(c.email.value, '');
  assert.equal(c.agree.checked, true);
  assert.equal(c.color.value, 'green');
  assert.equal(c.size.value, 'M');
  assert.deepEqual(c.multi.value, ['a', 'c']);

  // 报告
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /unused_col/);
  assert.match(report, /phone/);
  assert.match(report, /Full Name/);
  assert.match(report, /张三\.pdf/);
  assert.match(report, /第 2 行/);
  assert.match(report, /李四\.pdf/);
  assert.match(report, /王五\.pdf/);

  // 模板字节不变、模板字段仍为空
  assert.ok(TEMPLATE_BYTES.equals(await fsp.readFile(TEMPLATE)), '模板文件字节不应改变');
  const tpl = await readBack(TEMPLATE);
  assert.equal(tpl.fullName.value, '');
  assert.equal(tpl.agree.checked, false);
  assert.equal(tpl.color.value, '');
});

test('xlsx 数据表同样通过；未给 nameColumn 用 行N；flatten 透传后字段被展平', async () => {
  const xlsx = await writeXlsx('data.xlsx', [
    ['fullName', 'email', 'agree', 'color', 'size', 'multi'],
    ['赵六', 'zhao@example.com', 'x', 'blue', 'S', 'b'],
    ['钱七', 'qian@example.com', 'false', 'red', 'M', 'a'],
  ]);
  const outDir = await newOut();
  const r = await fillPdfBatch(TEMPLATE, xlsx, { outDir });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 2);
  assert.equal(r.failed, 0);
  assert.deepEqual(r.files.map((f) => path.basename(f)).sort(), ['行2.pdf', '行3.pdf']);
  assert.ok(r.match.matched.some((x) => x.column === 'fullName' && x.field === 'fullName' && x.loose === false));
  assert.ok(r.match.unmatched.length === 0);

  const a = await readBack(r.files.find((f) => f.endsWith('行2.pdf')));
  assert.equal(a.fullName.value, '赵六');
  assert.equal(a.email.value, 'zhao@example.com');
  assert.equal(a.agree.checked, true);
  assert.equal(a.color.value, 'blue');
  assert.equal(a.size.value, 'S');
  assert.deepEqual(a.multi.value, ['b']);

  const b = await readBack(r.files.find((f) => f.endsWith('行3.pdf')));
  assert.equal(b.fullName.value, '钱七');
  assert.equal(b.agree.checked, false);
  assert.equal(b.color.value, 'red');
  assert.equal(b.size.value, 'M');
  assert.deepEqual(b.multi.value, ['a']);

  // flatten 透传：展平后字段为空
  const rf = await fillPdfBatch(TEMPLATE, xlsx, { outDir: await newOut(), flatten: true });
  assert.equal(rf.filled, 2);
  assert.ok(rf.items.every((it) => it.ok && it.flattened === true));
  for (const f of rf.files) {
    const flat = await readPdfFormFields(f);
    assert.equal(flat.ok, true);
    assert.equal(flat.fields.length, 0, '展平后不应再有可填字段');
  }
});

test('nameColumn 为空或列不存在时用 行N；报告写明原因', async () => {
  const csv = await writeCsv('names.csv', [
    ['fullName', 'email'],
    ['', 'a@example.com'],
    ['周八', 'zhou@example.com'],
  ]);
  const r = await fillPdfBatch(TEMPLATE, csv, { outDir: await newOut(), nameColumn: 'fullName' });
  assert.equal(r.filled, 2);
  assert.deepEqual(r.files.map((f) => path.basename(f)), ['行2.pdf', '周八.pdf']);

  const r2 = await fillPdfBatch(TEMPLATE, csv, { outDir: await newOut(), nameColumn: 'no_such_column' });
  assert.equal(r2.filled, 2);
  assert.deepEqual(r2.files.map((f) => path.basename(f)), ['行2.pdf', '行3.pdf']);
  assert.match(await fsp.readFile(r2.report, 'utf8'), /no_such_column/);
});

test('类型不匹配不填并记入报告；空值保持模板原值；单行失败不影响其它行', async () => {
  const csv = await writeCsv('mixed.csv', [
    ['fullName', 'email', 'agree', 'color', 'unused_col'],
    ['赵六', 'zz@example.com', 'maybe', 'purple', 'foo'],
    ['', '', '', '', 'x'],
    ['孙七', 'sun@example.com', '✓', 'green', 'bar'],
  ]);
  const r = await fillPdfBatch(TEMPLATE, csv, { outDir: await newOut() });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 2);
  assert.equal(r.failed, 1);
  assert.deepEqual(r.files.map((f) => path.basename(f)), ['行2.pdf', '行4.pdf']);

  const bad = r.items.find((it) => !it.ok);
  assert.equal(bad.row, 3);
  assert.equal(bad.code, 'NO_FIELDS');

  const a = await readBack(r.files[0]);
  assert.equal(a.fullName.value, '赵六');
  assert.equal(a.email.value, 'zz@example.com');
  assert.equal(a.agree.checked, false, 'maybe 无法识别 → 不填，保持模板原值（未勾选）');
  assert.equal(a.color.value, '', 'purple 不在选项里 → 不填');

  const b = await readBack(r.files[1]);
  assert.equal(b.fullName.value, '孙七');
  assert.equal(b.agree.checked, true, '✓ 应视为勾选');
  assert.equal(b.color.value, 'green');

  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /maybe/);
  assert.match(report, /purple/);
  assert.match(report, /第 3 行/);
  assert.match(report, /失败/);
  assert.match(report, /NO_FIELDS/);
});

test('全部行失败时抛出首个错误（UserError，带行号）', async () => {
  const csv = await writeCsv('allfail.csv', [
    ['fullName', 'email', 'unused_col'],
    ['', '', 'x'],
    ['', '', 'y'],
  ]);
  const outDir = await newOut();
  await assert.rejects(
    () => fillPdfBatch(TEMPLATE, csv, { outDir }),
    (e) => e.name === 'UserError' && e.code === 'NO_FIELDS' && /第 2 行/.test(e.message),
  );
});

test('matchLoose=false 时只做精确匹配，宽松表头列进入 unmatched', async () => {
  const csv = await writeCsv('exact.csv', [
    ['fullName', 'AGREE', 'unused_col'],
    ['吴九', 'yes', 'foo'],
  ]);
  const r = await fillPdfBatch(TEMPLATE, csv, { outDir: await newOut(), matchLoose: false });
  assert.equal(r.filled, 1);
  assert.ok(r.match.matched.some((x) => x.column === 'fullName' && x.field === 'fullName' && x.loose === false));
  assert.ok(r.match.unmatched.includes('AGREE'));
  assert.ok(r.match.missing.includes('agree'));
  const back = await readBack(r.files[0]);
  assert.equal(back.fullName.value, '吴九');
  assert.equal(back.agree.checked, false);
  assert.match(await fsp.readFile(r.report, 'utf8'), /AGREE/);
});

test('宽松匹配命中多个字段时记为 ambiguous、不填，并在报告中列出候选', async () => {
  const csv = await writeCsv('ambiguous.csv', [
    ['Address Line 1', 'fullName'],
    ['朝阳路 1 号', '郑十'],
  ]);
  const r = await fillPdfBatch(TEMPLATE, csv, { outDir: await newOut() });
  assert.equal(r.filled, 1);
  assert.equal(r.match.ambiguous.length, 1);
  assert.equal(r.match.ambiguous[0].column, 'Address Line 1');
  assert.deepEqual(r.match.ambiguous[0].candidates.slice().sort(), ['addressLine1', 'address_line_1']);
  assert.ok(!r.match.unmatched.includes('Address Line 1'), 'ambiguous 列单独归类');
  const back = await readBack(r.files[0]);
  assert.equal(back.fullName.value, '郑十');
  assert.equal(back.addressLine1.value, '');
  assert.equal(back.address_line_1.value, '');
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /Address Line 1/);
  assert.match(report, /addressLine1/);
  assert.match(report, /address_line_1/);
});

test('不支持的数据表格式报 DATA_UNSUPPORTED；缺少 outDir 报 INVALID_INPUT', async () => {
  const bad = path.join(TMP, 'data.txt');
  await fsp.writeFile(bad, 'a,b\n1,2\n');
  const outDir = await newOut();
  await assert.rejects(() => fillPdfBatch(TEMPLATE, bad, { outDir }), (e) => e.code === 'DATA_UNSUPPORTED');
  await assert.rejects(() => fillPdfBatch(TEMPLATE, bad, {}), (e) => e.code === 'INVALID_INPUT');
});
