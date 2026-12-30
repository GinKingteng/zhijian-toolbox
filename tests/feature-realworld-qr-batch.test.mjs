// 指间轻转 · 第三轮 C6：二维码批量生成（CSV/XLSX 数据表）+ 识别汇总（识别汇总.txt）
// 全部产物写在 os.tmpdir 临时目录，测试结束清理；不依赖任何外部样本。
// 二维码两库（qrcode-generator / jsqr）若尚未安装：QR 用例 skip，编码/列名等纯表格用例照常执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import { UserError } from '../src/core/errors.mjs';
import { qrCode } from '../src/core/image-extras.mjs';

let jsQR = null;
try {
  await import('qrcode-generator');
  const jmod = await import('jsqr');
  jsQR = jmod.default || jmod;
} catch { jsQR = null; }
const QR_SKIP = jsQR ? undefined : '缺少二维码依赖 qrcode-generator / jsqr';

async function makeTmpDir(t, prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); });
  return dir;
}

async function makeNoisePng(file, w, h) {
  // 非纯色、无二维码的图（渐变），用于「无码图」断言。
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h * 3; i += 1) buf[i] = (i * 7 + (i >> 3)) & 0x7f;
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
  return file;
}

async function decodePng(file) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const found = jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height);
  return found ? found.data : null;
}

function linesOf(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
}

async function writeXlsx(file, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('数据');
  for (const row of rows) ws.addRow(row);
  await wb.xlsx.writeFile(file);
  return file;
}

// ---------------------------------------------------------------------------
// 1) CSV 批量：3 行 → 3 PNG + 二维码汇总.txt（序号/文件名/内容一一对应）
// ---------------------------------------------------------------------------
test('qrCode 批量 generate：3 行 CSV → 3 张可解码 PNG（qr-001…003）+ 二维码汇总.txt', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-csv-');
  const csv = path.join(dir, '优惠码.csv');
  const texts = [
    'https://example.com/redeem?code=111',
    'https://example.com/redeem?code=222',
    'https://example.com/redeem?code=333',
  ];
  await fsp.writeFile(csv, ['内容', ...texts].join('\n') + '\n', 'utf8');
  const outDir = path.join(dir, 'out');
  const r = await qrCode([csv], { outDir, action: 'generate', size: 256, level: 'M' });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'generate');
  assert.equal(r.filled, 3);
  assert.equal(r.failed, 0);
  assert.equal(r.items.length, 3);
  for (let i = 0; i < 3; i += 1) {
    const it = r.items[i];
    const name = `qr-00${i + 1}.png`;
    assert.equal(it.row, i + 1, '序号应为数据行号');
    assert.equal(it.ok, true);
    assert.equal(it.text, texts[i]);
    assert.equal(path.basename(it.output), name);
    assert.ok(fs.existsSync(it.output), `应生成 ${name}`);
    const meta = await sharp(it.output).metadata();
    assert.equal(meta.format, 'png');
    assert.equal(meta.width, 256);
    assert.equal(meta.height, 256);
    assert.equal(await decodePng(it.output), texts[i], `${name} 应解回 CSV 第 ${i + 1} 行内容`);
    assert.ok(r.outputs.includes(it.output));
  }
  // 汇总：位于 outDir/二维码汇总.txt，表头 序号/文件名/内容，顺序与 CSV 行一致。
  assert.equal(r.report, path.join(outDir, '二维码汇总.txt'));
  assert.ok(fs.existsSync(r.report));
  assert.deepEqual(linesOf(r.report), [
    '序号\t文件名\t内容',
    `1\tqr-001.png\t${texts[0]}`,
    `2\tqr-002.png\t${texts[1]}`,
    `3\tqr-003.png\t${texts[2]}`,
  ]);
  assert.equal(r.outputs.length, 4);
  assert.equal(r.outputs[r.outputs.length - 1], r.report, '汇总应加入 outputs 末尾');
});

// ---------------------------------------------------------------------------
// 2) XLSX 批量：同上，且自动找「内容」列与「编号」列（文件名按编号列）
// ---------------------------------------------------------------------------
test('qrCode 批量 generate：3 行 XLSX → 3 PNG + 汇总；自动识别内容列与编号列', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-xlsx-');
  const xlsx = await writeXlsx(path.join(dir, '运单二维码.xlsx'), [
    ['备注', '内容', '编号'],
    ['第一行', 'https://example.com/ship/1001', 'NO-01'],
    ['第二行', 'https://example.com/ship/1002', 'NO-02'],
    ['第三行', 'https://example.com/ship/1003', 'NO-03'],
  ]);
  const outDir = path.join(dir, 'out');
  const r = await qrCode([xlsx], { outDir, action: 'generate', size: 300 });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);
  assert.equal(r.failed, 0);
  const expectTexts = ['https://example.com/ship/1001', 'https://example.com/ship/1002', 'https://example.com/ship/1003'];
  for (let i = 0; i < 3; i += 1) {
    const it = r.items[i];
    const name = `NO-0${i + 1}.png`;
    assert.equal(it.row, i + 1);
    assert.equal(it.ok, true);
    assert.equal(it.text, expectTexts[i]);
    assert.equal(path.basename(it.output), name, '文件名应取「编号」列');
    assert.equal(await decodePng(it.output), expectTexts[i]);
  }
  assert.deepEqual(linesOf(r.report), [
    '序号\t文件名\t内容',
    `1\tNO-01.png\t${expectTexts[0]}`,
    `2\tNO-02.png\t${expectTexts[1]}`,
    `3\tNO-03.png\t${expectTexts[2]}`,
  ]);
  assert.equal(r.report, path.join(outDir, '二维码汇总.txt'));
});

// ---------------------------------------------------------------------------
// 3) contentColumn / nameColumn 显式生效；指定列不存在 → 明确报错
// ---------------------------------------------------------------------------
test('qrCode 批量 generate：contentColumn/nameColumn 指定列生效，文件名做 safeName 清理', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-cols-');
  const csv = path.join(dir, '列指定.csv');
  await fsp.writeFile(csv, [
    '甲,乙,丙',
    'https://wrong.example/1,https://right.example/1,名称 一/二',
    'https://wrong.example/2,https://right.example/2,名称:三',
    'https://wrong.example/3,https://right.example/3,名称?四',
  ].join('\n') + '\n', 'utf8');
  const outDir = path.join(dir, 'out');
  const r = await qrCode([csv], { outDir, action: 'generate', contentColumn: '乙', nameColumn: '丙' });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);
  assert.equal(r.items.length, 3);
  assert.equal(r.items[0].text, 'https://right.example/1', '内容应取 contentColumn 指定的乙列，而不是第一列');
  assert.equal(r.items[1].text, 'https://right.example/2');
  assert.equal(r.items[2].text, 'https://right.example/3');
  assert.equal(path.basename(r.items[0].output), '名称 一_二.png');
  assert.equal(path.basename(r.items[1].output), '名称_三.png');
  assert.equal(path.basename(r.items[2].output), '名称_四.png');
  assert.equal(await decodePng(r.items[0].output), 'https://right.example/1');
  assert.ok(linesOf(r.report).includes(`1\t名称 一_二.png\thttps://right.example/1`));
  assert.equal(r.contentColumn, '乙');
  assert.equal(r.nameColumn, '丙');

  // 指定了不存在的列：不静默回退第一列，明确报错。
  await assert.rejects(
    () => qrCode([csv], { outDir: path.join(dir, 'bad1'), action: 'generate', contentColumn: '不存在的内容列' }),
    (e) => e instanceof UserError && e.code === 'QR_COLUMN_NOT_FOUND',
  );
  await assert.rejects(
    () => qrCode([csv], { outDir: path.join(dir, 'bad2'), action: 'generate', contentColumn: '乙', nameColumn: '不存在的名字列' }),
    (e) => e instanceof UserError && e.code === 'QR_COLUMN_NOT_FOUND',
  );
});

// ---------------------------------------------------------------------------
// 4) 空内容行跳过并在汇总说明：序号保持与数据行对应（跳过行占号、不出文件）
// ---------------------------------------------------------------------------
test('qrCode 批量 generate：内容为空/纯空白的行跳过并在汇总说明，序号仍与数据行对应', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-skip-');
  const csv = path.join(dir, '有空行.csv');
  await fsp.writeFile(csv, [
    '内容,编号',
    'https://example.com/a,B-01',
    '   ,B-02',
    ',',
    'https://example.com/c,B-03',
    'https://example.com/d,B-04',
  ].join('\n') + '\n', 'utf8');
  const outDir = path.join(dir, 'out');
  const r = await qrCode([csv], { outDir, action: 'generate' });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);
  assert.equal(r.failed, 0, '跳过不算失败');
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items.map((x) => x.row), [1, 3, 4], '被跳过行不生成条目，后面的行号不错位');
  assert.deepEqual(r.items.map((x) => path.basename(x.output)), ['B-01.png', 'B-03.png', 'B-04.png']);
  assert.equal(r.items[1].text, 'https://example.com/c');
  assert.equal(await decodePng(r.items[1].output), 'https://example.com/c');
  assert.deepEqual(r.skipped, [{ row: 2, reason: '内容为空' }]);
  assert.ok(!fs.existsSync(path.join(outDir, 'B-02.png')), '空内容行不应产生 PNG');
  const lines = linesOf(r.report);
  // 数据行（非 # 注释行）应是表头 + 3 个实际生成的行，序号与数据行对应。
  assert.deepEqual(lines.filter((l) => !l.startsWith('#')), [
    '序号\t文件名\t内容',
    '1\tB-01.png\thttps://example.com/a',
    '3\tB-03.png\thttps://example.com/c',
    '4\tB-04.png\thttps://example.com/d',
  ]);
  assert.ok(lines.some((l) => l.startsWith('#') && l.includes('第 2 行') && l.includes('跳过')), `汇总应说明第 2 行被跳过：${JSON.stringify(lines)}`);
});

// ---------------------------------------------------------------------------
// 5) CSV 编码自动识别：UTF-8 BOM / UTF-16LE BOM 不丢表头与内容
// ---------------------------------------------------------------------------
test('qrCode 批量 generate：CSV 自动识别 UTF-8 BOM 与 UTF-16LE 编码', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-enc-');
  const bomCsv = path.join(dir, 'bom.csv');
  await fsp.writeFile(bomCsv, '\uFEFF内容\nhttps://example.com/bom\n', 'utf8');
  const r1 = await qrCode([bomCsv], { outDir: path.join(dir, 'out-bom'), action: 'generate' });
  assert.equal(r1.filled, 1);
  assert.equal(r1.items[0].text, 'https://example.com/bom', 'UTF-8 BOM 不应破坏表头识别');
  assert.equal(path.basename(r1.items[0].output), 'qr-001.png');
  assert.equal(await decodePng(r1.items[0].output), 'https://example.com/bom');

  const u16 = path.join(dir, 'u16.csv');
  const body = '内容,编号\nhttps://example.com/u16,U-01\n';
  await fsp.writeFile(u16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]));
  const r2 = await qrCode([u16], { outDir: path.join(dir, 'out-u16'), action: 'generate' });
  assert.equal(r2.filled, 1);
  assert.equal(r2.items[0].text, 'https://example.com/u16', 'UTF-16LE BOM 应自动识别');
  assert.equal(path.basename(r2.items[0].output), 'U-01.png');
  assert.equal(await decodePng(r2.items[0].output), 'https://example.com/u16');
});

// ---------------------------------------------------------------------------
// 6) decode：汇总写入 识别汇总.txt（文件名\t结果 / 文件名\t失败：<code>），追加写入，items 语义不变
// ---------------------------------------------------------------------------
test('qrCode decode：成功+无码各一 → 识别汇总.txt 含成功与失败两行、追加写入，items/outputs 兼容', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-sum-');
  const genDir = path.join(dir, 'gen');
  const payload = '运单号：SF1234567890';
  const g = await qrCode([], { outDir: genDir, text: payload, size: 300 });
  const blank = await makeNoisePng(path.join(dir, '无码-截图.png'), 200, 200);
  const outDir = path.join(dir, 'out');

  // 混合：无码图 + 有码图（按输入顺序写汇总）。
  const r = await qrCode([blank, g.output], { outDir, action: 'decode' });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2, 'items 语义不变：每个输入一张');
  assert.equal(r.items[0].ok, false);
  assert.equal(r.items[0].input, blank);
  assert.equal(r.items[0].code, 'QR_NOT_FOUND');
  assert.equal(r.items[0].output, undefined);
  assert.equal(r.items[1].ok, true);
  assert.equal(r.items[1].input, g.output);
  assert.equal(r.items[1].text, payload);
  assert.ok(r.items[1].output.endsWith('-qr.txt'), '成功项仍输出逐图 -qr.txt');
  assert.equal(await fsp.readFile(r.items[1].output, 'utf8'), payload);
  assert.equal(r.failed, 1);
  const summary = path.join(outDir, '识别汇总.txt');
  assert.equal(r.outputs[0], r.items[1].output, '成功 txt 仍在 outputs 开头');
  assert.equal(r.outputs[r.outputs.length - 1], summary, '汇总应放在 outputs 末尾');
  assert.equal(r.outputs.length, 2);
  assert.deepEqual(linesOf(summary), [
    `无码-截图.png\t失败：QR_NOT_FOUND`,
    `qrcode.png\t${payload}`,
  ]);

  // 再识别一次同一张图 → 追加写入同一份 识别汇总.txt，旧行保留。
  const second = await qrCode([g.output], { outDir, action: 'decode' });
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].ok, true);
  assert.notEqual(second.items[0].output, r.items[1].output, '逐图 txt 仍用 uniquePath 防覆盖');
  assert.equal(second.outputs[second.outputs.length - 1], summary);
  assert.deepEqual(linesOf(summary), [
    `无码-截图.png\t失败：QR_NOT_FOUND`,
    `qrcode.png\t${payload}`,
    `qrcode.png\t${payload}`,
  ], '识别汇总.txt 应是追加写入，不是覆盖');
});

test('qrCode decode：单张成功 → outputs=[逐图txt, 识别汇总.txt]，汇总一行', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-one-');
  const genDir = path.join(dir, 'gen');
  const payload = 'https://example.com/one';
  const g = await qrCode([], { outDir: genDir, text: payload, size: 300 });
  const outDir = path.join(dir, 'out');
  const r = await qrCode([g.output], { outDir, action: 'decode' });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[0].text, payload);
  assert.equal(r.failed, 0);
  const summary = path.join(outDir, '识别汇总.txt');
  assert.deepEqual(r.outputs, [r.items[0].output, summary]);
  assert.deepEqual(linesOf(summary), [`qrcode.png\t${payload}`]);
  assert.ok(Array.isArray(r.notes) && r.notes.length > 0, 'notes 限制说明保留');
});

test('qrCode decode：全部无码仍按旧行为抛 QR_NOT_FOUND，但失败原因写入 识别汇总.txt', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-allfail-');
  const blank = await makeNoisePng(path.join(dir, '全无码.png'), 200, 200);
  const outDir = path.join(dir, 'out');
  await assert.rejects(
    () => qrCode([blank], { outDir, action: 'decode' }),
    (e) => e instanceof UserError && e.code === 'QR_NOT_FOUND',
  );
  assert.deepEqual(linesOf(path.join(outDir, '识别汇总.txt')), ['全无码.png\t失败：QR_NOT_FOUND']);
});

// ---------------------------------------------------------------------------
// 7) 单条模式（无表格文件）回归：返回结构与旧行为不变
// ---------------------------------------------------------------------------
test('qrCode generate 单条回归：无表格文件时仍返回 output/items，qrcode.png 重复生成加序号', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-single-');
  const outDir = path.join(dir, 'out');
  const a = await qrCode([], { outDir, action: 'generate', text: '单条回归' });
  assert.equal(a.ok, true);
  assert.equal(a.action, 'generate');
  assert.equal(a.output, path.join(outDir, 'qrcode.png'));
  assert.deepEqual(a.outputs, [a.output]);
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].output, a.output);
  assert.equal(a.items[0].ok, true);
  assert.equal(a.text, '单条回归');
  assert.equal(a.failed, 0);
  assert.equal(a.report, undefined, '单条模式不应带批量汇总字段');
  assert.equal(await decodePng(a.output), '单条回归');
  const b = await qrCode([], { outDir, action: 'generate', text: '第二条' });
  assert.equal(path.basename(b.output), 'qrcode-2.png');
  assert.equal(b.items[0].output, b.output);
});

test('qrCode generate 单条：表格以外的输入文件（如图片）不触发批量模式', { skip: QR_SKIP }, async (t) => {
  const dir = await makeTmpDir(t, 'zj-qr-nontable-');
  const img = await makeNoisePng(path.join(dir, 'random.png'), 64, 64);
  const outDir = path.join(dir, 'out');
  const r = await qrCode([img], { outDir, action: 'generate', text: '忽略非表格输入' });
  assert.equal(r.output, path.join(outDir, 'qrcode.png'));
  assert.equal(r.items.length, 1);
  assert.equal(r.text, '忽略非表格输入');
  assert.equal(await decodePng(r.output), '忽略非表格输入');
});
