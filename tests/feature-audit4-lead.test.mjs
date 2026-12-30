// 第四轮 lead 补充：文字水印不透明度真实生效；OCR 空结果不得静默成功（带 OCR_EMPTY 告警）
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { watermarkImages } from '../src/core/media-extra.mjs';
import { recognizeFiles } from '../src/core/ocr-tools.mjs';
import { extractFieldsFromText } from '../src/core/ocr-extract.mjs';
import { mergeTables } from '../src/core/table-merge.mjs';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-audit4-lead-'));
test.after(async () => { await fsp.rm(TMP, { recursive: true, force: true }); });

async function minRed(file) {
  const { data } = await sharp(await fsp.readFile(file)).raw().toBuffer({ resolveWithObject: true });
  let min = 255;
  for (let i = 0; i < data.length; i += 3) min = Math.min(min, data[i]);
  return min;
}

test('文字水印：opacity 0.3 与 1 实际输出不同（不再被忽略）', async () => {
  const src = path.join(TMP, 'in.png');
  await sharp({ create: { width: 320, height: 220, channels: 3, background: '#ffffff' } }).png().toFile(src);
  const out = path.join(TMP, 'out');
  await fsp.mkdir(out, { recursive: true });
  const full = await watermarkImages([src], { outDir: out, text: 'WATERMARK', position: 'center', opacity: 1, fontSize: 44, color: '#000000' });
  const light = await watermarkImages([src], { outDir: out, text: 'WATERMARK', position: 'center', opacity: 0.3, fontSize: 44, color: '#000000' });
  const minFull = await minRed(full.items[0].output);
  const minLight = await minRed(light.items[0].output);
  assert.ok(minFull <= 10, 'opacity=1 的文字应接近纯黑，实际最小红通道 ' + minFull);
  assert.ok(minLight >= 100 && minLight <= 220, 'opacity=0.3 的文字应明显变浅（约 70% 白），实际 ' + minLight);
  assert.ok(minLight - minFull >= 80, '两种不透明度输出应明显不同');
});

test('OCR 空结果：空白图片不写“成功无提示”，带 OCR_EMPTY 告警', async (t) => {
  const src = path.join(TMP, 'blank.png');
  await sharp({ create: { width: 500, height: 300, channels: 3, background: '#ffffff' } }).png().toFile(src);
  const out = path.join(TMP, 'ocr-out');
  await fsp.mkdir(out, { recursive: true });
  let r;
  try {
    r = await recognizeFiles([src], { outDir: out, format: 'txt', languages: 'en-US' });
  } catch (e) {
    const code = e && e.code;
    if (code === 'COMPONENT_MISSING' || code === 'OCR_UNAVAILABLE') { t.skip('本机 OCR 组件不可用：' + code); return; }
    throw e;
  }
  const it = r.items[0];
  // 允许两种“不静默”结果：① 明确失败（ok:false + 错误码，如本机 OCR 对空白图报 OCR_FAILED/OCR_EMPTY）；
  // ② 成功但结果为空时必须带 OCR_EMPTY 告警。唯一不可接受的是 ok:true 且空文本且无任何告警。
  if (it.ok === false) {
    assert.ok(it.code, '失败项必须有错误码');
    assert.ok(String(it.error || '').length > 0, '失败项必须有错误说明');
    return;
  }
  if (String(it.text || '').trim() !== '') { t.skip('本机 OCR 对空白图返回了文本，无法验证空结果告警（不判定通过）'); return; }
  const w = Array.isArray(it.warnings) ? it.warnings : [];
  assert.ok(w.some((x) => x && x.code === 'OCR_EMPTY'), '空结果 item 应有 OCR_EMPTY 告警: ' + JSON.stringify(w));
  assert.ok(Array.isArray(r.warnings) && r.warnings.some((x) => x && x.code === 'OCR_EMPTY'), '顶层应有 OCR_EMPTY 汇总告警');
});

// ── 复核补充（红队 E/F 独立复核发现）：税额推断、前导零对账、二维码持久化、书签告警 ──

test('税额抽取：多行明细+合计行 → 39.00；单行明细 → 13.00（不再跨行抓「（小写）」价税合计）', () => {
  const multi = `电子发票（普通发票）
发票号码：26442000000012345678
开票日期：2026年11月05日
项目名称 规格型号 单位 数量 单价 金额 税率/征收率 税额
*办公用品*A4打印纸 箱 10 25.00 250.00 13% 32.50
*办公用品*签字笔 盒 5 10.00 50.00 13% 6.50
合 计 ¥300.00 ¥39.00
价税合计（大写）叁佰叁拾玖圆整 （小写）¥339.00`;
  const f1 = extractFieldsFromText(multi, ['金额', '税额', '价税合计']);
  assert.equal(f1.金额, '339.00');
  assert.equal(f1.税额, '39.00', `多行明细的税额应为合计行最后一列：${JSON.stringify(f1)}`);
  assert.equal(f1.价税合计, '339.00');

  const single = `增值税电子普通发票
货物或应税劳务、服务名称 金额 税率 税额
办公用品 100.00 13% 13.00
价税合计（大写）壹佰壹拾叁圆整 （小写）¥113.00`;
  const f2 = extractFieldsFromText(single, ['金额', '税额', '价税合计']);
  assert.equal(f2.金额, '113.00');
  assert.equal(f2.税额, '13.00', `单行明细的税额应为明细行最后一列：${JSON.stringify(f2)}`);
  assert.equal(f2.价税合计, '113.00');

  // 显式标签仍优先
  const f3 = extractFieldsFromText('价税合计 ¥339.00\n金额 ¥300.00\n税额 ¥39.00', ['金额', '税额', '价税合计']);
  assert.deepEqual(f3, { 金额: '339.00', 税额: '39.00', 价税合计: '339.00' });
});

test('diff 前导零编号按字符串比较：0301 vs 301 不得判为同一键；数值金额仍等价', async () => {
  const d = path.join(TMP, 'diff-zero');
  await fsp.mkdir(d, { recursive: true });
  const a = path.join(d, 'a.csv'); const b = path.join(d, 'b.csv');
  await fsp.writeFile(a, '学号,金额\n0301,100\nA01,200.5\n', 'utf8');
  await fsp.writeFile(b, '学号,金额\n301,100\nA01,200.50\n', 'utf8');
  const r = await mergeTables([a, b], { outDir: path.join(d, 'out'), action: 'diff', keyColumn: '学号' });
  assert.equal(r.ok, true);
  assert.equal(r.keys.onlyMain, 1, '0301 应只在主表');
  assert.equal(r.keys.onlyOther, 1, '301 应只在附表');
  assert.equal(r.keys.mismatch, 0, 'A01 的 200.5 与 200.50 应数值等价');
  assert.deepEqual(r.sheets, [{ sheet: '仅在主表', rows: 1 }, { sheet: '仅在附表', rows: 1 }, { sheet: '不一致', rows: 0 }]);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(r.output);
  const values = (name, row) => { const ws = wb.getWorksheet(name); return ws.getRow(row).values.slice(1).map((v) => String(v)); };
  assert.deepEqual(values('仅在主表', 2), ['0301', '100']);
  assert.deepEqual(values('仅在附表', 2), ['301', '100']);
});

test('渲染层不把二维码内容写进草稿/队列/上次选项（与主进程历史一致）', async () => {
  const app = await fsp.readFile(new URL('../src/renderer/app.js', import.meta.url), 'utf8');
  assert.match(app, /function sanitizeOptionsMap\(options, toolId\)/);
  assert.ok(app.includes("String(toolId || '') === 'qr-code'"), 'qr-code 应剔除 text/content');
  assert.ok(app.includes('cleanQ.options = sanitizeOptionsMap(cleanQ.options, cleanQ.tool)'), '队列保存应按工具清理');
  assert.ok(app.includes('sanitizeOptionsMap(x.options, x.tool)'), '队列读取应按工具清理');
  assert.ok(app.includes('sanitizeOptionsMap(d.options, id)'), '草稿读取应按工具清理');
  assert.ok(app.includes('sanitizeOptionsMap(opts, id)'), '上次选项读取应按工具清理');
});

test('书签读取失败不再静默：合并/拆分/页面整理均记录 BOOKMARKS_UNREADABLE 告警', async () => {
  const pt = await fsp.readFile(new URL('../src/core/pdf-tools.mjs', import.meta.url), 'utf8');
  const pe = await fsp.readFile(new URL('../src/core/pdf-enhance.mjs', import.meta.url), 'utf8');
  assert.ok(pt.includes('BOOKMARKS_UNREADABLE'), 'pdf-tools 应发出 BOOKMARKS_UNREADABLE 告警');
  assert.ok((pt.match(/BOOKMARKS_UNREADABLE/g) || []).length >= 2, '合并与拆分都应告警');
  assert.ok(pe.includes('BOOKMARKS_UNREADABLE'), '页面整理应发出 BOOKMARKS_UNREADABLE 告警');
});
