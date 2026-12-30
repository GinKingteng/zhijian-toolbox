// 指间轻转 · 第三轮优化 C3（真实场景补缺口）：ocr-extract 字段抽取
//
// 覆盖：
// - 纯函数 extractFieldsFromText：中文/英文标签、7 类字段、无标签留空、多候选取首、
//   ¥/千分位金额、日期归一化与非法日期、长度边界、类型校验；
// - extractFields（mock OCR 注入，跨平台、不依赖本机组件）：
//   汇总 xlsx（一行一文件、列=文件名+类型、缺字段留空）、说明工作表与 notes「启发式，请核对」、
//   多候选说明、uniquePath 不覆盖、languages / pages / password 透传、部分失败与全失败抛首个、
//   组件缺失/输入错误的错误码原样透传；
// - 真实 OCR 集成：合成带中文标签文字的图片 → 本机 OCR（macOS Vision / Windows OCR）→ 汇总 xlsx；
//   系统/组件不可用时明确 t.skip 并写明原因，不假通过。
// 临时文件全部在 os.tmpdir 下，测试结束清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import ExcelJS from 'exceljs';
import { UserError } from '../src/core/errors.mjs';
import { extractFields, extractFieldsFromText } from '../src/core/ocr-extract.mjs';
import { recognizeFiles } from '../src/core/ocr-tools.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');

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

let exportSeq = 0;

function registerCjkFont() {
  const candidates = [
    fileURLToPath(new URL('../resources/fonts/NotoSansSC-Regular.otf', import.meta.url)),
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
    '/Library/Fonts/Arial Unicode.ttf',
    'C:\\Windows\\Fonts\\msyh.ttc',
    'C:\\Windows\\Fonts\\simhei.ttf',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  ];
  for (const p of candidates) {
    if (!fs.existsSync(p)) continue;
    try {
      if (GlobalFonts.registerFromPath(p, 'ZJExtractSC')) return 'ZJExtractSC';
    } catch { /* 尝试下一个字体 */ }
  }
  return '';
}

async function makePng(file, lines = [], { width = 1600, height = 520, fontPx = 72 } = {}) {
  const family = lines.length ? registerCjkFont() : '';
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  if (lines.length) {
    if (!family) return false;
    ctx.fillStyle = '#000000';
    ctx.font = `${fontPx}px ${family}`;
    lines.forEach((line, i) => ctx.fillText(line, 60, 130 + i * 130));
  }
  await fsp.writeFile(file, canvas.toBuffer('image/png'));
  return true;
}

/**
 * 生成一个 mock OCR 助手：
 * - responses 为数组时按调用次序返回（每次调用计数累加；超出取最后一项）；
 * - responses 为对象时按识别图片 basename（图片 image-0001.png / PDF page-0001.png）取；
 * - 每项 { lines } 正常输出；{ fail: 'stderr 文本' } 直接退出 1 模拟 OCR 失败；
 * - 每次调用把 { base, opts } 追加写入 log 文件，用于断言 languages/pages 透传。
 */
async function makeOcrMock(dir, { responses, name = 'mock' } = {}) {
  exportSeq += 1;
  const bin = path.join(dir, `${name}-${exportSeq}.mjs`);
  const stateFile = path.join(dir, `${name}-${exportSeq}.state.json`);
  const logFile = path.join(dir, `${name}-${exportSeq}.log.jsonl`);
  const script = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    `const stateFile = ${JSON.stringify(stateFile)};`,
    `const logFile = ${JSON.stringify(logFile)};`,
    `const responses = ${JSON.stringify(responses)};`,
    "const image = process.argv[2] || '';",
    "const opts = JSON.parse(process.argv[3] || '{}');",
    'fs.appendFileSync(logFile, JSON.stringify({ base: path.basename(image), opts }) + "\\n");',
    'let n = 0;',
    'try { n = JSON.parse(fs.readFileSync(stateFile, "utf8")).n || 0; } catch { /* first call */ }',
    'fs.writeFileSync(stateFile, JSON.stringify({ n: n + 1 }));',
    'let cfg;',
    'if (Array.isArray(responses)) cfg = responses[Math.min(n, responses.length - 1)];',
    'else if (responses && Object.prototype.hasOwnProperty.call(responses, path.basename(image))) cfg = responses[path.basename(image)];',
    'if (cfg && cfg.fail) { process.stderr.write(String(cfg.fail)); process.exit(1); }',
    "const lines = ((cfg && cfg.lines) || []).map((l) => ({ confidence: 0.95, x: 0.05, y: 0.5, w: 0.6, h: 0.1, ...l }));",
    'process.stdout.write(JSON.stringify({ lines }));',
  ].join('\n') + '\n';
  await fsp.writeFile(bin, script, 'utf8');
  return { bin, log: logFile };
}

async function readMockLog(logFile) {
  const raw = await fsp.readFile(logFile, 'utf8').catch(() => '');
  return raw.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
}

async function makeTwoPageScanPdf(file, pngBuf) {
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(pngBuf);
  for (let i = 0; i < 2; i += 1) {
    const page = doc.addPage([300, 200]);
    page.drawImage(img, { x: 0, y: 0, width: 300, height: 200 });
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function makeEncryptedPdf(file, pngBuf, { userPassword = 'zj-extract-pw', ownerPassword = 'zj-extract-owner' } = {}) {
  const doc = await Cantoo.PDFDocument.create();
  const img = await doc.embedPng(pngBuf);
  const page = doc.addPage([300, 200]);
  page.drawImage(img, { x: 0, y: 0, width: 300, height: 200 });
  doc.encrypt({ userPassword, ownerPassword });
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function readSheetRows(file, sheetIndex = 0) {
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
// 1. 纯函数 extractFieldsFromText
// ---------------------------------------------------------------------------

test('extractFieldsFromText：中文标签抽取 7 类字段（金额去 ¥/千分位、日期归一化）', () => {
  const text = [
    '订单号：TB20261101002',
    '运单号：SF1234567890123',
    '价税合计：¥1,234.56',
    '发票号码：26442000000012345678',
    '开票日期：2026年11月5日',
    '销售方：星河科技有限公司',
    '购买方：阿凯手作',
  ].join('\n');
  const fields = extractFieldsFromText(text, '订单号,运单号,金额,发票号码,开票日期,销售方,购买方');
  assert.deepEqual(fields, {
    订单号: 'TB20261101002',
    运单号: 'SF1234567890123',
    金额: '1234.56',
    发票号码: '26442000000012345678',
    开票日期: '2026-11-05',
    销售方: '星河科技有限公司',
    购买方: '阿凯手作',
  });
});

test('extractFieldsFromText：英文标签（大小写不敏感）', () => {
  const text = [
    'Order No: A123456789',
    'Tracking Number: SF1234567890124',
    'Total: $1,299.00',
    'Invoice No.: 12345678',
    'Issue Date: 2026-11-05',
    'Seller: Acme',
    'Buyer: Akai',
  ].join('\n');
  const fields = extractFieldsFromText(text, '订单号,运单号,金额,发票号码,开票日期,销售方,购买方');
  assert.deepEqual(fields, {
    订单号: 'A123456789',
    运单号: 'SF1234567890124',
    金额: '1299.00',
    发票号码: '12345678',
    开票日期: '2026-11-05',
    销售方: 'Acme',
    购买方: 'Akai',
  });
  // 全小写/混合大小写标签同样识别
  const lower = extractFieldsFromText('order number: tb2026abc123\ntotal: 12.30\ninvoice no: 87654321', '订单号,金额,发票号码');
  assert.deepEqual(lower, { 订单号: 'tb2026abc123', 金额: '12.30', 发票号码: '87654321' });
});

test('extractFieldsFromText：无标签/空文本/标签后无内容 → 留空；默认类型 订单号,运单号,金额', () => {
  const allTypes = '订单号,运单号,金额,发票号码,开票日期,销售方,购买方';
  const emptyAll = { 订单号: '', 运单号: '', 金额: '', 发票号码: '', 开票日期: '', 销售方: '', 购买方: '' };
  assert.deepEqual(extractFieldsFromText('这是一段没有字段的文字，只有 123456 和 99.50', allTypes), emptyAll);
  assert.deepEqual(extractFieldsFromText('', allTypes), emptyAll);
  assert.deepEqual(extractFieldsFromText(null, allTypes), emptyAll);
  // 默认类型
  assert.deepEqual(extractFieldsFromText('订单号：A123456789'), {
    订单号: 'A123456789', 运单号: '', 金额: '',
  });
  // 标签后没有内容
  assert.deepEqual(extractFieldsFromText('订单号：\n运单号：\n金额：\n发票号码：\n开票日期：\n销售方：\n购买方：', allTypes), emptyAll);
});

test('extractFieldsFromText：多候选取第一个（按出现顺序）', () => {
  const text = '订单号：A111111111\n备注\n订单号：B222222222\n金额：10.00 金额：20.00\n运单号：SF111111111111\n运单号：YT222222222222';
  const fields = extractFieldsFromText(text, '订单号,运单号,金额');
  assert.deepEqual(fields, {
    订单号: 'A111111111',
    运单号: 'SF111111111111',
    金额: '10.00',
  });
});

test('extractFieldsFromText：金额支持 ¥/￥/千分位/小数/Total/无标签 ¥；无标签纯数字不误抽', () => {
  const amount = (text) => extractFieldsFromText(text, '金额').金额;
  assert.equal(amount('合计金额：¥ 2,345.60'), '2345.60');
  assert.equal(amount('价税合计：￥99.5'), '99.5');
  assert.equal(amount('金额：100'), '100');
  assert.equal(amount('Total: 1,000'), '1000');
  assert.equal(amount('Grand Total: $12,345.67'), '12345.67');
  assert.equal(amount('实付金额：人民币 88.80'), '88.80');
  assert.equal(amount('应付：¥0.50'), '0.50');
  assert.equal(amount('¥88.80'), '88.80');
  assert.equal(amount('订单总计 ￥1,234.00'), '1234.00');
  // 无标签纯数字、无币种、无金额标签 → 不误抽
  assert.equal(amount('订单号：12345678\n数量：3'), '');
  assert.equal(amount('金额待定，请联系客服'), '');
  assert.equal(amount('金额：待确认'), '');
  // 重复出现同一数值不算多候选（见 extractFields 说明），纯函数仍取首
  assert.equal(amount('金额：¥1,234.56\n价税合计（小写）¥1,234.56\n金额：¥1,234.56'), '1234.56');
});

test('extractFieldsFromText：订单号/运单号 6+ 位字母数字；发票号码 8–20 位数字（长度边界）', () => {
  const get = (text, type) => extractFieldsFromText(text, type)[type];
  assert.equal(get('订单号：AB123', '订单号'), '', '5 位不够 6 位');
  assert.equal(get('订单号：AB1234', '订单号'), 'AB1234', '6 位刚好');
  assert.equal(get('订单号：   TB20261101002', '订单号'), 'TB20261101002');
  assert.equal(get('订单编号：DD2026110100001', '订单号'), 'DD2026110100001');
  assert.equal(get('运单号：SF123', '运单号'), '', '5 位不够 6 位');
  assert.equal(get('运单号：SF1234', '运单号'), 'SF1234', '6 位刚好');
  assert.equal(get('快递单号：YT9876543210', '运单号'), 'YT9876543210');
  assert.equal(get('发票号码：1234567', '发票号码'), '', '7 位不够 8 位');
  assert.equal(get('发票号码：12345678', '发票号码'), '12345678', '8 位刚好');
  assert.equal(get('发票号码：12345678901234567890', '发票号码'), '12345678901234567890', '20 位刚好');
  assert.equal(get('发票号码：123456789012345678901', '发票号码'), '', '21 位超出');
  assert.equal(get('发票号: 26442000000012345678', '发票号码'), '26442000000012345678');
});

test('extractFieldsFromText：开票日期 YYYY-MM-DD / YYYY年M月D日 / 斜杠点号；非法日期或待定留空', () => {
  const date = (text) => extractFieldsFromText(text, '开票日期').开票日期;
  assert.equal(date('开票日期：2026-01-05'), '2026-01-05');
  assert.equal(date('开票日期：2026年1月5日'), '2026-01-05');
  assert.equal(date('开票日期：2026年11月05日'), '2026-11-05');
  assert.equal(date('Invoice Date: 2026/11/05'), '2026-11-05');
  assert.equal(date('发票日期：2026.2.9'), '2026-02-09');
  assert.equal(date('开票日期：2026-13-40'), '', '非法月日留空');
  assert.equal(date('开票日期：2026-02-30'), '', '不存在的日期留空');
  assert.equal(date('开票日期：待定'), '');
  assert.equal(date('开票日期：2026年11月'), '');
});

test('extractFieldsFromText：销售方/购买方 2–40 字符，到空白/标点；中英文标签', () => {
  const get = (text, type) => extractFieldsFromText(text, type)[type];
  assert.equal(get('销售方：星河科技有限公司 税号：9131', '销售方'), '星河科技有限公司');
  assert.equal(get('销售方名称：星河科技有限公司，地址：深圳', '销售方'), '星河科技有限公司');
  assert.equal(get('购买方名称：阿凯手作（深圳）工作室\n', '购买方'), '阿凯手作（深圳）工作室');
  assert.equal(get('销售方：A', '销售方'), '', '1 个字不够 2 个字');
  assert.equal(get('购买方：', '购买方'), '');
  // 40 字符上限：41 个连续汉字不会全部取到（最多 40）
  const longName = '测'.repeat(45);
  assert.equal(get(`购买方：${longName}`, '购买方'), '测'.repeat(40));
});

test('extractFieldsFromText：types 接受数组/中文逗号；未知类型报 INVALID_TYPES；空 types 用默认值', () => {
  const text = '订单号：A123456789\n金额：¥9.90\n销售方：星河科技';
  assert.deepEqual(extractFieldsFromText(text, ['金额', '订单号']), { 金额: '9.90', 订单号: 'A123456789' });
  assert.deepEqual(extractFieldsFromText(text, '订单号，金额'), { 订单号: 'A123456789', 金额: '9.90' });
  assert.deepEqual(extractFieldsFromText(text, '订单号,订单号,金额'), { 订单号: 'A123456789', 金额: '9.90' });
  assert.deepEqual(Object.keys(extractFieldsFromText(text, '')), ['订单号', '运单号', '金额']);
  assert.throws(
    () => extractFieldsFromText(text, '订单号,不存在的类型'),
    (err) => err instanceof UserError && err.code === 'INVALID_TYPES',
  );
});

// ---------------------------------------------------------------------------
// 2. extractFields：输入校验 / 组件错误透传（不需要本机 OCR）
// ---------------------------------------------------------------------------

test('extractFields：空文件 NO_FILES、非图片/PDF UNSUPPORTED_FILE 原样透传', async (t) => {
  const dir = await makeTmpDir(t, 'zj-extract-invalid-');
  const outDir = path.join(dir, 'out');
  await assert.rejects(
    () => extractFields([], { outDir }),
    (err) => err instanceof UserError && err.code === 'NO_FILES',
  );
  const txt = path.join(dir, 'note.txt');
  await fsp.writeFile(txt, '订单号：A123456789\n');
  await assert.rejects(
    () => extractFields([txt], { outDir }),
    (err) => err instanceof UserError && err.code === 'UNSUPPORTED_FILE',
  );
});

test('extractFields：OCR 组件缺失时 COMPONENT_MISSING 原样透传（不吞成普通失败）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-extract-component-');
  const img = path.join(dir, 'pic.png');
  await makePng(img);
  const outDir = path.join(dir, 'out');
  const missingBin = path.join(dir, 'no-such-ocr-bin');
  await withOcrBin(missingBin, async () => {
    await assert.rejects(
      () => extractFields([img], { outDir, types: '订单号,金额' }),
      (err) => err instanceof UserError && err.code === 'COMPONENT_MISSING',
    );
  });
});

// ---------------------------------------------------------------------------
// 3. extractFields：汇总表 / 多候选说明 / notes / 透传（mock OCR）
// ---------------------------------------------------------------------------

test('extractFields：OCR 文本 → 字段抽取汇总.xlsx（一行一文件、缺字段留空、多候选取首并有说明、notes 含“启发式，请核对”）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-extract-summary-');
  const img1 = path.join(dir, '订单截图-1.png');
  const img2 = path.join(dir, '订单截图-2.png');
  await makePng(img1);
  await makePng(img2);
  const mock = await makeOcrMock(dir, {
    responses: [
      { lines: [{ text: '订单号：ORD20261230001' }, { text: '金额：¥1,234.50' }] },
      {
        lines: [
          { text: '订单号：ORD20261230002' },
          { text: '订单号：ORD20261230003' },
          { text: '备注：没有标签的文字' },
        ],
      },
    ],
  });
  const outDir = path.join(dir, 'out');
  const res = await withOcrBin(mock.bin, () => extractFields([img1, img2], {
    outDir, types: '订单号,金额', languages: 'en-US',
  }));

  assert.equal(res.ok, true);
  assert.equal(res.failed, 0);
  assert.equal(res.total, 2);
  assert.equal(res.okCount, 2);
  assert.equal(res.output, path.join(outDir, '字段抽取汇总.xlsx'));
  assert.deepEqual(res.outputs, [res.output]);
  assert.ok(Array.isArray(res.notes) && res.notes.includes('启发式，请核对'), JSON.stringify(res.notes));
  assert.deepEqual(res.types, ['订单号', '金额']);

  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].ok, true);
  assert.equal(res.items[0].input, img1);
  assert.deepEqual(res.items[0].fields, { 订单号: 'ORD20261230001', 金额: '1234.50' });
  assert.equal(res.items[0].text, undefined, 'items 不返回 OCR 全文');
  assert.ok(!res.items[0].warnings || !JSON.stringify(res.items[0].warnings).includes('候选'),
    `同值/单候选不应报多候选：${JSON.stringify(res.items[0].warnings)}`);

  assert.equal(res.items[1].ok, true);
  assert.deepEqual(res.items[1].fields, { 订单号: 'ORD20261230002', 金额: '' });
  assert.ok(res.items[1].warnings && res.items[1].warnings.some((w) => w.includes('订单号') && w.includes('候选') && w.includes('ORD20261230003')),
    `多候选需在 item.warnings 注明：${JSON.stringify(res.items[1].warnings)}`);
  assert.ok(!JSON.stringify(res.items[1]).includes('备注：没有标签的文字'), 'items 不带 OCR 全文');

  // languages 透传（mock 记录了参数）
  const log = await readMockLog(mock.log);
  assert.equal(log.length, 2);
  assert.ok(log.every((e) => e.opts.languages === 'en-US'), JSON.stringify(log));

  // 汇总 xlsx：首个工作表列名/行数/值
  const { wb, ws, rows } = await readSheetRows(res.output, 0);
  assert.equal(wb.worksheets.length, 2, '含“说明”工作表');
  assert.deepEqual(rows[0], ['文件名', '订单号', '金额']);
  assert.deepEqual(rows[1], ['订单截图-1.png', 'ORD20261230001', '1234.50']);
  assert.deepEqual(rows[2], ['订单截图-2.png', 'ORD20261230002', '']);
  assert.equal(rows.length, 3, '一行一文件（表头 + 2 个文件）');
  assert.equal(ws.getCell(1, 1).font.bold, true, '表头加粗');
  assert.equal(typeof ws.getCell(2, 2).value, 'string', '订单号按文本保存（保留前导零/长串）');
  assert.equal(typeof ws.getCell(2, 3).value, 'string', '金额按文本保存（保留小数位）');

  // 说明工作表：启发式提示 + 多候选说明
  const { rows: noteRows } = await readSheetRows(res.output, 1);
  const noteText = noteRows.flat().join('\n');
  assert.match(noteText, /启发式，请核对/);
  assert.match(noteText, /订单截图-2\.png/);
  assert.match(noteText, /ORD20261230003/);

  // uniquePath：同目录再跑不覆盖
  const res2 = await withOcrBin(mock.bin, () => extractFields([img1], { outDir, types: '订单号' }));
  assert.equal(res2.output, path.join(outDir, '字段抽取汇总-2.xlsx'));
  assert.ok(fs.existsSync(res.output));
});

test('extractFields：pages 透传（PDF 只识别指定页），默认全部页且取首候选', async (t) => {
  const dir = await makeTmpDir(t, 'zj-extract-pages-');
  const srcPng = path.join(dir, 'src.png');
  await makePng(srcPng);
  const pdf = path.join(dir, 'two-pages.pdf');
  await makeTwoPageScanPdf(pdf, await fsp.readFile(srcPng));
  const mock = await makeOcrMock(dir, {
    responses: {
      'page-0001.png': { lines: [{ text: '订单号：PAGE1ORDER' }] },
      'page-0002.png': { lines: [{ text: '订单号：PAGE2ORDER' }] },
    },
  });
  const outDir = path.join(dir, 'out');

  const only2 = await withOcrBin(mock.bin, () => extractFields([pdf], { outDir, types: '订单号', pages: '2' }));
  assert.equal(only2.ok, true);
  assert.equal(only2.items[0].ok, true, JSON.stringify(only2.items[0]));
  assert.equal(only2.items[0].fields.订单号, 'PAGE2ORDER');
  let log = await readMockLog(mock.log);
  assert.deepEqual(log.map((e) => e.base), ['page-0002.png'], 'pages=2 只识别第 2 页');

  const all = await withOcrBin(mock.bin, () => extractFields([pdf], { outDir, types: '订单号' }));
  assert.equal(all.items[0].fields.订单号, 'PAGE1ORDER', '两页都有候选时取第一个（第 1 页）');
  log = await readMockLog(mock.log);
  assert.deepEqual(log.map((e) => e.base), ['page-0002.png', 'page-0001.png', 'page-0002.png'],
    '默认 pages 为空时两页都识别');
});

test('extractFields：password 透传（无密码 ENCRYPTED_PDF / 错密码 BAD_PASSWORD / 对密码成功）', async (t) => {
  const dir = await makeTmpDir(t, 'zj-extract-password-');
  const srcPng = path.join(dir, 'src.png');
  await makePng(srcPng);
  const pdf = path.join(dir, 'locked.pdf');
  await makeEncryptedPdf(pdf, await fsp.readFile(srcPng), { userPassword: 'zj-extract-pw' });
  const mock = await makeOcrMock(dir, {
    responses: [{ lines: [{ text: '订单号：LOCKED123456' }, { text: '金额：66.60' }] }],
  });
  const outDir = path.join(dir, 'out');

  await withOcrBin(mock.bin, async () => {
    await assert.rejects(
      () => extractFields([pdf], { outDir, types: '订单号,金额' }),
      (err) => err instanceof UserError && err.code === 'ENCRYPTED_PDF',
    );
    await assert.rejects(
      () => extractFields([pdf], { outDir, types: '订单号,金额', password: 'wrong-pw' }),
      (err) => err instanceof UserError && err.code === 'BAD_PASSWORD',
    );
    const res = await extractFields([pdf], { outDir, types: '订单号,金额', password: 'zj-extract-pw' });
    assert.equal(res.ok, true);
    assert.equal(res.failed, 0);
    assert.deepEqual(res.items[0].fields, { 订单号: 'LOCKED123456', 金额: '66.60' });
  });
});

test('extractFields：部分失败仍输出汇总（失败行留空、failed 计数）；全失败抛首个错误', async (t) => {
  const dir = await makeTmpDir(t, 'zj-extract-partial-');
  const img1 = path.join(dir, 'a.png');
  const img2 = path.join(dir, 'b.png');
  await makePng(img1);
  await makePng(img2);

  // 部分失败：第 2 个文件 OCR 失败
  const partialMock = await makeOcrMock(dir, {
    name: 'partial',
    responses: [{ lines: [{ text: '订单号：OKFILE123456' }] }, { fail: 'mock ocr exploded' }],
  });
  const outDir = path.join(dir, 'out-partial');
  const partial = await withOcrBin(partialMock.bin, () => extractFields([img1, img2], { outDir, types: '订单号,金额' }));
  assert.equal(partial.ok, true);
  assert.equal(partial.failed, 1);
  assert.equal(partial.okCount, 1);
  assert.equal(partial.items.length, 2);
  assert.equal(partial.items[0].ok, true);
  assert.equal(partial.items[0].fields.订单号, 'OKFILE123456');
  assert.equal(partial.items[1].ok, false);
  assert.equal(partial.items[1].code, 'OCR_FAILED');
  assert.deepEqual(partial.items[1].fields, { 订单号: '', 金额: '' });
  const { rows } = await readSheetRows(partial.output, 0);
  assert.deepEqual(rows[0], ['文件名', '订单号', '金额']);
  assert.deepEqual(rows[1], ['a.png', 'OKFILE123456', '']);
  assert.deepEqual(rows[2], ['b.png', '', '']);

  // 全失败：抛首个错误（错误码/消息来自第一个失败项），不产出汇总
  const allFailMock = await makeOcrMock(dir, {
    name: 'allfail',
    responses: [{ fail: 'first ocr failure' }, { fail: 'second ocr failure' }],
  });
  const outDir2 = path.join(dir, 'out-allfail');
  await withOcrBin(allFailMock.bin, async () => {
    await assert.rejects(
      () => extractFields([img1, img2], { outDir: outDir2, types: '订单号' }),
      (err) => err instanceof UserError && err.code === 'OCR_FAILED' && /first ocr failure|文字识别失败/.test(err.message),
    );
  });
  assert.equal(fs.existsSync(path.join(outDir2, '字段抽取汇总.xlsx')), false, '全失败不产出汇总表');
});

// ---------------------------------------------------------------------------
// 4. 真实 OCR 集成（合成带标签文字图片；不可用则明确跳过）
// ---------------------------------------------------------------------------

test('OCR 集成：合成带中文标签文字图片 → 真实 OCR → 字段抽取汇总.xlsx', async (t) => {
  if (process.platform !== 'darwin' && process.platform !== 'win32') {
    t.skip('当前系统没有本机 OCR 组件（仅 macOS Vision / Windows.Media.Ocr）');
    return;
  }
  const dir = await makeTmpDir(t, 'zj-extract-real-');
  const png = path.join(dir, 'synthetic-order.png');
  const drawn = await makePng(png, [
    '订单号：A123456789',
    '运单号：SF1234567890123',
    '金额：99.50',
  ]);
  if (!drawn) {
    t.skip('没有可用的中文字体，无法合成带中文标签的图片');
    return;
  }
  const outDir = path.join(dir, 'out');

  // 先探测本机 OCR 是否能识别中文标签：Windows CI 可能没有中文 OCR 语言包（不得把环境缺失误判为产品失败）。
  let probe;
  try {
    probe = await withOcrBin(undefined, () => recognizeFiles([png], { outDir: path.join(dir, 'probe'), format: 'txt' }));
  } catch (err) {
    if (err instanceof UserError) { t.skip(`本机 OCR 组件不可用：${err.message || err}`); return; }
    throw err;
  }
  const probeItem = probe && probe.items && probe.items[0];
  const probeText = probeItem && probeItem.text ? String(probeItem.text) : '';
  if (!probeItem || !probeItem.ok || !/订单号/.test(probeText) || !/运单号/.test(probeText) || !/金额/.test(probeText)) {
    t.skip(`本机 OCR 未识别出中文标签（可能缺少中文 OCR 语言包）：text=${JSON.stringify(probeText.slice(0, 80))}`);
    return;
  }

  let res;
  try {
    res = await withOcrBin(undefined, () => extractFields([png], { outDir, types: '订单号,运单号,金额' }));
  } catch (err) {
    if (err instanceof UserError && err.code === 'COMPONENT_MISSING') {
      t.skip(`本机 OCR 组件不可用：${err.message || err}`);
      return;
    }
    throw err;
  }

  assert.equal(res.ok, true);
  assert.equal(res.failed, 0, JSON.stringify(res.items));
  const item = res.items[0];
  assert.equal(item.ok, true, JSON.stringify(item));
  assert.equal(item.fields.订单号, 'A123456789', `OCR 字段：${JSON.stringify(item.fields)}；warnings=${JSON.stringify(item.warnings || [])}`);
  assert.equal(item.fields.运单号, 'SF1234567890123', `OCR 字段：${JSON.stringify(item.fields)}`);
  assert.equal(item.fields.金额, '99.50', `OCR 字段：${JSON.stringify(item.fields)}`);
  assert.ok(res.notes.includes('启发式，请核对'), JSON.stringify(res.notes));

  const { rows } = await readSheetRows(res.output, 0);
  assert.deepEqual(rows[0], ['文件名', '订单号', '运单号', '金额']);
  assert.deepEqual(rows[1], ['synthetic-order.png', 'A123456789', 'SF1234567890123', '99.50']);
  assert.equal(rows.length, 2);
});
