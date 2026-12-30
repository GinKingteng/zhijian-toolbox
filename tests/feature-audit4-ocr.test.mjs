// 指间轻转 · 第四轮审计修复包 4a（RE-06 / RE-07 / RE-08 / RE-17）
//
// 覆盖：
// - RE-06 recognizeTable 写 xlsx：纯数字且无前导零、有效数字 ≤9 位才写数值（分数/金额）；
//   18 位身份证、手机号、前导零学号、19 位银行卡号、带字母/连字符编号、千分位一律写文本（numFmt '@'）；
// - RE-07 销售方/购买方：「销售方：」「销售方名称：」「销售方信息 名称：」「销方：」与英文 Seller/Buyer，
//   不得把「信息」「名称」当公司名；匹配失败留空；
// - RE-08 金额口径：金额优先价税合计（含税），其次合计/合计金额/金额/¥ 金额；新增「税额」「价税合计」字段；
// - RE-17 健壮性：标签字间空格、紧凑日期、英文/带字母发票号；未抽到的字段在 warnings/说明工作表标明；
// - extractFields（mock OCR）端到端：数电票版式 → 汇总 xlsx，说明工作表写金额口径。
// 临时文件全部在 os.tmpdir 下，测试结束清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import ExcelJS from 'exceljs';
import { UserError } from '../src/core/errors.mjs';
import { extractFields, extractFieldsFromText, FIELD_TYPES } from '../src/core/ocr-extract.mjs';
import { recognizeTable } from '../src/core/ocr-tools.mjs';

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

async function makeTmpDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
  return dir;
}

async function withOcrBin(bin, fn) {
  const prev = process.env.ZHIJIAN_OCR_BIN;
  if (bin === undefined) delete process.env.ZHIJIAN_OCR_BIN;
  else process.env.ZHIJIAN_OCR_BIN = bin;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ZHIJIAN_OCR_BIN;
    else process.env.ZHIJIAN_OCR_BIN = prev;
  }
}

/** 生成一张白底 PNG（mock OCR 忽略内容，只要求是合法图片）。 */
async function makePng(file) {
  const canvas = createCanvas(1000, 320);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 1000, 320);
  await fsp.writeFile(file, canvas.toBuffer('image/png'));
  return file;
}

/** mock OCR 助手：固定输出 payload JSON（{ lines:[...] }），跨平台、不依赖本机组件。 */
async function makeMockOcrBin(dir, payload, name = 'mock-ocr') {
  const bin = path.join(dir, `${name}.mjs`);
  await fsp.writeFile(bin, 'process.stdout.write(' + JSON.stringify(JSON.stringify(payload)) + ');\n', 'utf8');
  return bin;
}

async function readXlsxRows(file, sheetIndex = 0) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[sheetIndex];
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r += 1) {
    const row = [];
    for (let c = 1; c <= ws.columnCount; c += 1) {
      const v = ws.getCell(r, c).value;
      row.push(v === null || v === undefined ? '' : String(v));
    }
    rows.push(row);
  }
  return { wb, ws, rows };
}

// ---------------------------------------------------------------------------
// 1. RE-06：recognizeTable 写 xlsx 的数字/文本规则
// ---------------------------------------------------------------------------

test('RE-06 recognizeTable 写 xlsx：18 位身份证等长号码/前导零/带字母编号保持文本，≤9 位有效数字的分数金额写数值', async (t) => {
  const dir = await makeTmpDir(t, 'zj-audit4-table-');
  const png = await makePng(path.join(dir, 'table.png'));
  const header = ['姓名', '身份证号', '手机号', '学号', '银行卡号', '编号', '分数', '金额', '千分位'];
  const data = ['李四', '110101199003071230', '13800138000', '0301', '6222021234567890123', 'INV-2026-001', '95', '123.45', '1,234.56'];
  const colX = (i) => 0.03 + i * 0.105;
  const lines = [];
  header.forEach((text, i) => lines.push({ text, confidence: 0.95, x: colX(i), y: 0.75, w: 0.04, h: 0.06 }));
  data.forEach((text, i) => lines.push({ text, confidence: 0.95, x: colX(i), y: 0.60, w: 0.04, h: 0.06 }));
  const mockBin = await makeMockOcrBin(dir, { lines });
  const outDir = path.join(dir, 'out');

  const res = await withOcrBin(mockBin, () => recognizeTable(png, { outDir }));
  assert.equal(res.ok, true, JSON.stringify(res));
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.ok(item.output.endsWith('.xlsx'));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(item.output);
  const ws = wb.worksheets[0];
  const colOf = (name) => {
    for (let c = 1; c <= ws.columnCount; c += 1) if (ws.getCell(1, c).value === name) return c;
    return -1;
  };
  const cellOf = (name) => {
    const c = colOf(name);
    assert.ok(c > 0, `表头应含列：${name}；实际表头：${JSON.stringify([...Array(ws.columnCount)].map((_, i) => ws.getCell(1, i + 1).value))}`);
    return ws.getCell(2, c);
  };

  // 18 位纯数字身份证：读回必须是原样字符串，不能变 number 丢精度
  const idCell = cellOf('身份证号');
  assert.equal(typeof idCell.value, 'string', `身份证号必须是文本，实际 ${typeof idCell.value}：${idCell.value}`);
  assert.equal(idCell.value, '110101199003071230');
  assert.equal(idCell.numFmt, '@', '身份证号单元格 numFmt 应为 @');

  // 手机号（11 位）、前导零学号、19 位银行卡号、带字母/连字符编号：文本
  for (const [name, expected] of [
    ['手机号', '13800138000'],
    ['学号', '0301'],
    ['银行卡号', '6222021234567890123'],
    ['编号', 'INV-2026-001'],
  ]) {
    const cell = cellOf(name);
    assert.equal(typeof cell.value, 'string', `${name} 必须是文本，实际 ${typeof cell.value}：${cell.value}`);
    assert.equal(cell.value, expected, `${name} 读回应为 ${expected}`);
    assert.equal(cell.numFmt, '@', `${name} 单元格 numFmt 应为 @`);
  }

  // 千分位文本按 table-merge 的写回规则（无千分位才恢复数值）保持文本
  const thousand = cellOf('千分位');
  assert.equal(typeof thousand.value, 'string', `千分位文本应保持文本，实际 ${typeof thousand.value}`);
  assert.equal(thousand.value, '1,234.56');

  // 纯数字、无前导零、≤9 位有效数字：分数/金额写数值，便于求和
  assert.strictEqual(cellOf('分数').value, 95);
  assert.strictEqual(cellOf('金额').value, 123.45);
  assert.equal(cellOf('姓名').value, '李四');
});

// ---------------------------------------------------------------------------
// 2. RE-07：销售方/购买方 字段抽取
// ---------------------------------------------------------------------------

test('RE-07 销售方/购买方：销售方：/销售方名称：/销售方信息 名称：/销方： 版式与英文；不得抽出「信息」「名称」；匹配失败留空', () => {
  const one = (text, type) => extractFieldsFromText(text, type)[type];

  assert.equal(one('销售方：星河科技有限公司', '销售方'), '星河科技有限公司');
  assert.equal(one('销售方名称：上海晨光文具股份有限公司', '销售方'), '上海晨光文具股份有限公司');
  assert.equal(one('销售方信息 名称：上海晨光文具股份有限公司', '销售方'), '上海晨光文具股份有限公司');
  assert.equal(one('购买方信息 名称：上海某某科技有限公司', '购买方'), '上海某某科技有限公司');
  assert.equal(one('销方：北京风华有限公司', '销售方'), '北京风华有限公司');
  assert.equal(one('购方：阿凯手作', '购买方'), '阿凯手作');
  // 数电票常见换行版式：销售方信息\n名称：…
  assert.equal(one('销售方信息\n名称：上海晨光文具股份有限公司', '销售方'), '上海晨光文具股份有限公司');
  // 同一段文本里同时有购买方/销售方，各取各的
  const both = extractFieldsFromText('购买方信息 名称：上海某某科技有限公司\n销售方信息 名称：上海晨光文具股份有限公司', '销售方,购买方');
  assert.deepEqual(both, { 销售方: '上海晨光文具股份有限公司', 购买方: '上海某某科技有限公司' });

  // 英文 Seller/Buyer 保留（含多词公司名）
  assert.equal(one('Seller Name: Acme Corp Ltd', '销售方'), 'Acme Corp Ltd');
  assert.equal(one('Buyer: Best Buy Ltd', '购买方'), 'Best Buy Ltd');
  assert.equal(one('Seller: Acme', '销售方'), 'Acme');

  // 匹配失败留空；不得把「信息」「名称」当公司名
  assert.equal(one('销售方信息 名称：', '销售方'), '');
  assert.equal(one('销售方信息', '销售方'), '');
  assert.equal(one('销售方：名称', '销售方'), '');
  assert.equal(one('购买方信息 名称：信息', '购买方'), '');
  // 以「信息」开头的真公司名不得被黑名单误杀
  assert.equal(one('销售方：信息科技有限公司', '销售方'), '信息科技有限公司');
});

// ---------------------------------------------------------------------------
// 3. RE-08：金额口径与 税额/价税合计 字段
// ---------------------------------------------------------------------------

test('RE-08 金额口径：优先价税合计（含税），其次合计/合计金额/金额/¥；税额与价税合计可抽', () => {
  const f = (text, types) => extractFieldsFromText(text, types);

  // 各版式基本抽取
  assert.equal(f('合计金额 300.00', '金额').金额, '300.00');
  assert.equal(f('价税合计 113.00', '金额').金额, '113.00');
  assert.equal(f('金额 ¥99.50', '金额').金额, '99.50');
  assert.equal(f('税额 13.00', '税额').税额, '13.00');
  assert.equal(f('价税合计 113.00', '价税合计').价税合计, '113.00');

  // 同一文本多标签：金额 = 价税合计（含税 113.00），不是不含税合计 300.00
  const mixed = '合计金额 300.00\n税额 39.00\n价税合计 113.00';
  assert.deepEqual(f(mixed, '金额,税额,价税合计'), { 金额: '113.00', 税额: '39.00', 价税合计: '113.00' });

  // 数电票：合计行（不含税）在价税合计（小写）之前；价税合计（大写）…（小写）¥… 也能读
  const digital = '合 计 ¥300.00 ¥39.00\n价税合计（大写）叁佰叁拾玖圆整（小写）¥339.00';
  assert.equal(f(digital, '金额').金额, '339.00');
  assert.equal(f(digital, '价税合计').价税合计, '339.00');

  // 「不含税合计」不是「含税合计」：价税合计仍最优先；单独出现时按合计处理
  assert.equal(f('不含税合计 300.00\n价税合计 113.00', '金额').金额, '113.00');
  assert.equal(f('不含税金额 300.00', '金额').金额, '300.00');
  // 只有「合计」行（无价税合计）→ 取合计
  assert.equal(f('合计 300.00\n合计金额 300.00\n金额 300.00', '金额').金额, '300.00');
  // 只有明细行金额 → 第一个匹配
  assert.equal(f('金额 99.50\n金额 88.00', '金额').金额, '99.50');
  // 无标签的 ¥ 兜底不抢「合计」/「价税合计」，也不抢单价
  assert.equal(f('单价 ¥25.00\n合计 300.00\n价税合计 339.00', '金额').金额, '339.00');
  assert.equal(f('单价 ¥25.00\n合计 300.00', '金额').金额, '300.00');
  assert.equal(f('¥88.80', '金额').金额, '88.80');
  // 币种/千分位
  assert.equal(f('价税合计（小写）￥1,234.56', '金额').金额, '1234.56');

  // 新字段在 FIELD_TYPES 与 INVALID_TYPES 消息里
  assert.deepEqual(FIELD_TYPES, ['订单号', '运单号', '金额', '税额', '价税合计', '发票号码', '开票日期', '销售方', '购买方']);
  assert.throws(
    () => f('税额 13.00', '不存在的类型'),
    (err) => err instanceof UserError && err.code === 'INVALID_TYPES' && /税额/.test(err.message) && /价税合计/.test(err.message),
  );
});

// ---------------------------------------------------------------------------
// 4. RE-17：健壮性（标签字间空格 / 紧凑日期 / 英文与带字母发票号）
// ---------------------------------------------------------------------------

test('RE-17 健壮性：标签字间空格、紧凑日期、英文/带字母发票号', () => {
  const g = (text, types) => extractFieldsFromText(text, types);

  const spaced = '发 票 号 码 ： 26442000000012345678\n开 票 日 期 ： 2026年1月2日\n价 税 合 计 ： ¥113.00';
  assert.deepEqual(g(spaced, '发票号码,开票日期,金额'), {
    发票号码: '26442000000012345678',
    开票日期: '2026-01-02',
    金额: '113.00',
  });

  // 日期格式
  assert.equal(g('开票日期：2026年1月2日', '开票日期').开票日期, '2026-01-02');
  assert.equal(g('开票日期：2026-01-02', '开票日期').开票日期, '2026-01-02');
  assert.equal(g('开票日期：2026/1/2', '开票日期').开票日期, '2026-01-02');
  assert.equal(g('开票日期：20260102', '开票日期').开票日期, '2026-01-02');
  assert.equal(g('开票日期：20261340', '开票日期').开票日期, '', '非法紧凑日期留空');

  // 发票号：英文标签 + 带字母/连字符；纯数字边界不回归
  assert.equal(g('Invoice No: INV-2026-00123', '发票号码').发票号码, 'INV-2026-00123');
  assert.equal(g('Invoice Number: A12345678', '发票号码').发票号码, 'A12345678');
  assert.equal(g('发票号码：26442000000012345678', '发票号码').发票号码, '26442000000012345678');
  assert.equal(g('发票号码：1234567', '发票号码').发票号码, '', '7 位纯数字仍不够 8 位');
  assert.equal(g('发票号码：123456789012345678901', '发票号码').发票号码, '', '21 位纯数字仍超出 20 位');
});

// ---------------------------------------------------------------------------
// 5. extractFields（mock OCR）端到端：数电票版式 + 说明工作表口径
// ---------------------------------------------------------------------------

test('extractFields（mock OCR）：数电票版式 → 销售方/购买方/金额/税额/价税合计/发票号/日期，说明工作表写金额口径', async (t) => {
  const dir = await makeTmpDir(t, 'zj-audit4-extract-');
  const img = path.join(dir, 'invoice.png');
  await makePng(img);
  const mockBin = await makeMockOcrBin(dir, {
    lines: [
      { text: '发 票 号 码 ： 26442000000012345678' },
      { text: '开 票 日 期 ： 2026年1月2日' },
      { text: '购买方信息 名称：上海某某科技有限公司' },
      { text: '销售方信息 名称：上海晨光文具股份有限公司' },
      { text: '合 计 ¥300.00 ¥39.00' },
      { text: '价税合计（小写）¥339.00' },
      { text: '税额 39.00' },
    ],
  }, 'mock-invoice');
  const outDir = path.join(dir, 'out');
  const types = '发票号码,开票日期,销售方,购买方,金额,税额,价税合计';
  const res = await withOcrBin(mockBin, () => extractFields([img], { outDir, types }));

  assert.equal(res.ok, true);
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.deepEqual(item.fields, {
    发票号码: '26442000000012345678',
    开票日期: '2026-01-02',
    销售方: '上海晨光文具股份有限公司',
    购买方: '上海某某科技有限公司',
    金额: '339.00',
    税额: '39.00',
    价税合计: '339.00',
  });
  assert.ok(res.notes.includes('启发式，请核对'), JSON.stringify(res.notes));
  assert.ok(res.notes.some((n) => n.includes('金额=优先价税合计（含税）')), JSON.stringify(res.notes));

  const { wb, ws, rows } = await readXlsxRows(res.output, 0);
  assert.equal(wb.worksheets.length, 2, '含“说明”工作表');
  assert.deepEqual(rows[0], ['文件名', '发票号码', '开票日期', '销售方', '购买方', '金额', '税额', '价税合计']);
  assert.deepEqual(rows[1], [
    'invoice.png', '26442000000012345678', '2026-01-02', '上海晨光文具股份有限公司', '上海某某科技有限公司', '339.00', '39.00', '339.00',
  ]);
  for (let c = 2; c <= 8; c += 1) {
    assert.equal(typeof ws.getCell(2, c).value, 'string', `第 ${c} 列应为文本`);
    assert.equal(ws.getCell(2, c).numFmt, '@', `第 ${c} 列 numFmt 应为 @`);
  }

  const { rows: noteRows } = await readXlsxRows(res.output, 1);
  const noteText = noteRows.flat().join('\n');
  assert.match(noteText, /金额=优先价税合计（含税）/, '说明工作表须写明金额口径');
  assert.match(noteText, /空值=未抽到/, '说明工作表须说明空值含义');
});

test('RE-17 未抽到的字段在 item.warnings 与说明工作表里标明「未抽到」', async (t) => {
  const dir = await makeTmpDir(t, 'zj-audit4-missing-');
  const img = path.join(dir, 'no-order.png');
  await makePng(img);
  const mockBin = await makeMockOcrBin(dir, { lines: [{ text: '金额：99.50' }] }, 'mock-missing');
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mockBin, () => extractFields([img], { outDir, types: '订单号,金额' }));

  assert.equal(res.ok, true);
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.deepEqual(item.fields, { 订单号: '', 金额: '99.50' });
  assert.ok(Array.isArray(item.warnings) && item.warnings.some((w) => w.includes('订单号') && w.includes('未抽到')),
    `抽不到的字段应写明「未抽到」：${JSON.stringify(item.warnings)}`);
  assert.ok(!item.warnings.some((w) => w.includes('金额') && w.includes('未抽到')), '抽到的字段不应标未抽到');

  const { rows: noteRows } = await readXlsxRows(res.output, 1);
  const noteText = noteRows.flat().join('\n');
  assert.match(noteText, /订单号/);
  assert.match(noteText, /未抽到（请核对）/);
});
