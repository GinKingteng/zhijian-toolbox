// 指间轻转 · 第三轮优化 C1（真实场景补缺口）：
//   无表单框 PDF 按 mm 坐标套打（pdf-stamp-batch）+ 坐标网格辅助（stampGrid）。
// 夹具全部自造（3 页 A4 无 AcroForm 模板 + 合成 CSV/XLSX），写入 os.tmpdir 并在结束时清理。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { listPdfFormFields } from '../src/core/pdf-extra.mjs';
import { stampPdfBatch, stampGrid } from '../src/core/pdf-stamp.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');
const STD_FONTS = path.join(path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'))), 'standard_fonts') + path.sep;
pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-realworld-stamp-'));
test.after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true });
});

const MM = 72 / 25.4; // 1mm = 2.8346pt
let seq = 0;
async function newOut() {
  seq += 1;
  const d = path.join(TMP, `out-${seq}`);
  await fsp.mkdir(d, { recursive: true });
  return d;
}

/** 用 pdfjs（不经待测模块）提取每页文字、尺寸与文字项坐标。 */
async function inspectPdf(file) {
  const data = new Uint8Array(await fsp.readFile(file));
  const task = pdfjsLib.getDocument({
    data,
    standardFontDataUrl: STD_FONTS,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const pdf = await task.promise;
  const pages = [];
  for (let p = 1; p <= pdf.numPages; p += 1) {
    const page = await pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    pages.push({
      width: vp.width,
      height: vp.height,
      text: tc.items.map((i) => i.str).join(''),
      items: tc.items.map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5] })),
    });
  }
  await task.destroy();
  return { numPages: pdf.numPages, pages };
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

/** 合成 3 页 A4 无表单框模板（0 个 AcroForm 字段；只有固定正文与留空下划线）。 */
async function makeBlankTemplate(file) {
  const doc = await Cantoo.PDFDocument.create();
  const font = await doc.embedFont(Cantoo.StandardFonts.Helvetica);
  for (let p = 1; p <= 3; p += 1) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`FORM X${p}`, { x: 60, y: 780, size: 16, font });
    page.drawLine({ start: { x: 60, y: 700 }, end: { x: 400, y: 700 }, thickness: 0.8, color: Cantoo.rgb(0.2, 0.2, 0.2) });
    page.drawLine({ start: { x: 60, y: 680 }, end: { x: 240, y: 680 }, thickness: 0.8, color: Cantoo.rgb(0.2, 0.2, 0.2) });
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

const TEMPLATE = await makeBlankTemplate(path.join(TMP, '家长通知书模板.pdf'));
const CSV = await writeCsv('名单.csv', [
  ['姓名', '班级', '学号', '语文等级'],
  ['王思远', '初二(3)班', '01', 'A'],
  ['李雨桐', '初二(3)班', '02', 'B'],
  ['张伟', '初二(3)班', '03', ''],
]);

test('夹具：模板 3 页 A4、无任何 AcroForm 字段（真实场景痛点：fillPdfBatch 会 NO_FIELDS）', async () => {
  const listed = await listPdfFormFields(TEMPLATE);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.fields, [], '模板不应有表单框');
  const info = await inspectPdf(TEMPLATE);
  assert.equal(info.numPages, 3);
  for (const p of info.pages) {
    assert.ok(Math.abs(p.width - 595.28) < 0.6 && Math.abs(p.height - 841.89) < 0.6, 'A4 尺寸');
  }
  assert.match(info.pages[0].text, /FORM X1/);
});

test('stamp：无表单框 3 页模板 + CSV 3 行 + 2 字段 → 每行一份 3 页 PDF，文本可搜索、空值不画、多列命名正确、报告齐备', async () => {
  const outDir = await newOut();
  const layout = {
    fields: [
      { column: '姓名', page: 1, x: 20, y: 40, size: 14, align: 'left' },
      { column: '语文等级', page: 2, x: 105, y: 60, size: 12, align: 'center' },
    ],
  };
  const r = await stampPdfBatch(TEMPLATE, CSV, {
    outDir,
    layout: JSON.stringify(layout),
    nameColumn: '{班级}-{学号}-{姓名}-家长通知书',
  });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3, '3 行都应成功');
  assert.equal(r.failed, 0);
  assert.equal(r.files.length, 3);
  assert.equal(r.items.length, 3);
  assert.ok(path.basename(r.folder).endsWith('-套打'), `输出目录应为 <模板基名>-套打：${r.folder}`);
  assert.ok(r.folder.startsWith(outDir));
  assert.equal(path.basename(r.report), '套打报告.txt');
  assert.ok(r.outputs.includes(r.report), 'outputs 应包含报告');
  assert.ok(Array.isArray(r.warnings) && r.warnings.length === 0, '本例不应有警告：' + JSON.stringify(r.warnings));
  assert.equal(r.layout.fields.length, 2);
  assert.equal(r.layout.fields[0].column, '姓名');

  const expectNames = [
    '初二(3)班-01-王思远-家长通知书.pdf',
    '初二(3)班-02-李雨桐-家长通知书.pdf',
    '初二(3)班-03-张伟-家长通知书.pdf',
  ];
  for (const n of expectNames) {
    assert.ok(r.files.some((f) => path.basename(f) === n), `缺少文件 ${n}；实际：${r.files.map((f) => path.basename(f)).join('、')}`);
  }
  assert.equal(new Set(r.files.map((f) => path.basename(f))).size, 3, '文件名不应重名');

  // 逐行：行号取自数据表（表头第 1 行，数据从第 2 行起）
  const row2 = r.items.find((it) => it.row === 2);
  const row4 = r.items.find((it) => it.row === 4);
  assert.ok(row2 && row4);
  assert.equal(row2.ok, true);
  assert.equal(row2.name, '初二(3)班-01-王思远-家长通知书');
  assert.deepEqual(row2.drawnFields.map((d) => d.column).sort(), ['姓名', '语文等级']);
  assert.deepEqual(row2.skipped || [], []);
  assert.equal(row4.ok, true, '某字段空值不应让整行失败');
  assert.deepEqual(row4.drawnFields.map((d) => d.column), ['姓名'], '空的语文等级不应绘制');
  assert.ok((row4.skipped || []).some((s) => s.column === '语文等级'), '空字段应记入 skipped：' + JSON.stringify(row4.skipped));

  // pdfjs 独立读回：文本可搜索（页面内容流，非图片）
  const p1 = await inspectPdf(r.files.find((f) => path.basename(f) === expectNames[0]));
  assert.equal(p1.numPages, 3, '仍为 3 页');
  assert.ok(p1.pages.every((p) => Math.abs(p.width - 595.28) < 0.6 && Math.abs(p.height - 841.89) < 0.6), '页面尺寸不变');
  assert.ok(p1.pages[0].text.includes('王思远'), `第 1 页应搜到姓名：${p1.pages[0].text}`);
  assert.ok(p1.pages[0].text.includes('FORM X1'), '模板原正文应保留');
  assert.ok(p1.pages[1].text.includes('A'), `第 2 页应搜到等级 A：${p1.pages[1].text}`);
  assert.ok(!p1.pages[2].text.includes('A') && !p1.pages[2].text.includes('B'), '未配置字段的页不应出现等级');

  // 第 3 行（张伟）的语文等级为空：第 2 页不应画任何等级
  const p3 = await inspectPdf(r.files.find((f) => path.basename(f) === expectNames[2]));
  assert.ok(p3.pages[0].text.includes('张伟'));
  assert.ok(!p3.pages[1].text.includes('A') && !p3.pages[1].text.includes('B'), `空值不应被画出来：${p3.pages[1].text}`);

  // 交叉核对：第 2 名学生的第 1 页只有自己的姓名（不串行）
  const p2 = await inspectPdf(r.files.find((f) => path.basename(f) === expectNames[1]));
  assert.ok(p2.pages[0].text.includes('李雨桐'));
  assert.ok(!p2.pages[0].text.includes('王思远') && !p2.pages[0].text.includes('张伟'), '不应串行');
  assert.ok(p2.pages[1].text.includes('B'));

  // 报告内容
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /套打报告/);
  assert.ok(report.includes(TEMPLATE), '报告应写明模板');
  assert.ok(report.includes(CSV), '报告应写明数据表');
  assert.match(report, /姓名/);
  assert.match(report, /语文等级/);
  assert.match(report, /空值/, '报告应记录跳过的空字段');
  assert.match(report, /NotoSansSC|\.(otf|ttf|ttc)/i, '报告应写明所用字体');
  assert.match(report, /第 4 行/);
  assert.match(report, /成功/);

  // 磁盘上只有 3 份 PDF + 报告
  const onDisk = await fsp.readdir(r.folder);
  assert.equal(onDisk.filter((n) => n.endsWith('.pdf')).length, 3);
  assert.ok(onDisk.includes('套打报告.txt'));
});

test('stamp：XLSX 数据表同样可读（第一张工作表、表头行、每行一份）', async () => {
  const xlsx = await writeXlsx('名单.xlsx', [
    ['姓名', '班级'],
    ['王小明', '一班'],
  ]);
  const outDir = await newOut();
  const r = await stampPdfBatch(TEMPLATE, xlsx, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '姓名', page: 1, x: 30, y: 50 }] }),
    nameColumn: '{姓名}-通知',
  });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 1);
  assert.equal(path.basename(r.files[0]), '王小明-通知.pdf');
  const info = await inspectPdf(r.files[0]);
  assert.ok(info.pages[0].text.includes('王小明'), `XLSX 的值应可搜索：${info.pages[0].text}`);
});

test('stamp：nameColumn 留空时自动使用 文件名/name/filename 列（本例用 name 列），没有则用 行N', async () => {
  const csv = await writeCsv('自动文件名.csv', [
    ['姓名', 'name'],
    ['王思远', '家长通知书-王思远'],
    ['李雨桐', ''],
  ]);
  const outDir = await newOut();
  const r = await stampPdfBatch(TEMPLATE, csv, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '姓名', page: 1, x: 20, y: 40 }] }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 2);
  assert.equal(path.basename(r.files[0]), '家长通知书-王思远.pdf');
  assert.equal(r.items[0].drawnFields[0].size, 12, '未给 size 时默认 12pt');
  assert.equal(r.items[0].drawnFields[0].page, 1, '未给 page 时默认第 1 页');
  assert.equal(r.items[0].drawnFields[0].align, 'left', '未给 align 时默认 left');
  assert.deepEqual(r.files.map((f) => path.basename(f)).sort(), ['家长通知书-王思远.pdf', '行3.pdf'].sort());
});

test('stamp：缺列 → warnings 且该字段跳过，其余字段照画；报告写缺失列', async () => {
  const outDir = await newOut();
  const r = await stampPdfBatch(TEMPLATE, CSV, {
    outDir,
    layout: JSON.stringify({
      fields: [
        { column: '姓名', page: 1, x: 20, y: 40 },
        { column: '家长电话', page: 1, x: 20, y: 70 },
      ],
    }),
    nameColumn: '{姓名}-缺列测试',
  });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 3);
  assert.ok(r.warnings.some((w) => w.includes('家长电话')), '缺列应进 warnings：' + JSON.stringify(r.warnings));
  assert.ok(r.warnings.some((w) => /不存在|缺失/.test(w)), 'warning 应说明列不存在');
  for (const it of r.items) {
    assert.equal(it.ok, true);
    assert.deepEqual(it.drawnFields.map((d) => d.column), ['姓名'], '缺列字段不应绘制');
    assert.ok((it.skipped || []).some((s) => s.column === '家长电话'), '缺列字段应记入 skipped');
  }
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /缺失的列/);
  assert.match(report, /家长电话/);
  const info = await inspectPdf(r.files[0]);
  assert.ok(info.pages[0].text.includes('王思远'));
});

test('stamp：layout 的所有列都不存在 → 每行失败 STAMP_NO_FIELDS，写报告后抛错、不留 PDF', async () => {
  const outDir = await newOut();
  const err = await stampPdfBatch(TEMPLATE, CSV, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '不存在的列', page: 1, x: 20, y: 40 }] }),
  }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, '所有行都无可画字段应抛错');
  assert.equal(err.name, 'UserError');
  assert.equal(err.code, 'STAMP_NO_FIELDS');
  const folder = path.join(outDir, '家长通知书模板-套打');
  const onDisk = await fsp.readdir(folder);
  assert.ok(onDisk.includes('套打报告.txt'), '失败前应先写报告');
  assert.equal(onDisk.filter((n) => n.endsWith('.pdf')).length, 0, '不应留下任何 PDF');
  const report = await fsp.readFile(path.join(folder, '套打报告.txt'), 'utf8');
  assert.match(report, /不存在的列/);
  assert.match(report, /STAMP_NO_FIELDS/);
});

test('stamp：坐标越界 → 该行失败 STAMP_OUT_OF_PAGE，写报告后抛错、不留不完整 PDF', async () => {
  const outDir = await newOut();
  // A4 宽 210mm；x=250mm 的锚点在页面外
  const err = await stampPdfBatch(TEMPLATE, CSV, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '姓名', page: 1, x: 250, y: 40 }] }),
  }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err, '越界应报错');
  assert.equal(err.name, 'UserError');
  assert.equal(err.code, 'STAMP_OUT_OF_PAGE');
  assert.match(err.message, /第 2 行|超出页面/);
  const folder = path.join(outDir, '家长通知书模板-套打');
  const onDisk = await fsp.readdir(folder);
  assert.ok(onDisk.includes('套打报告.txt'));
  assert.equal(onDisk.filter((n) => n.endsWith('.pdf')).length, 0, '越界行不应留下 PDF');
  const report = await fsp.readFile(path.join(folder, '套打报告.txt'), 'utf8');
  assert.match(report, /STAMP_OUT_OF_PAGE/);
  assert.match(report, /姓名/);
});

test('stamp：Y 方向越界（y 超过页高 297mm）同样 STAMP_OUT_OF_PAGE', async () => {
  const outDir = await newOut();
  const err = await stampPdfBatch(TEMPLATE, CSV, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '姓名', page: 3, x: 20, y: 300 }] }),
  }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err);
  assert.equal(err.code, 'STAMP_OUT_OF_PAGE');
  assert.match(err.message, /第 3 页/);
});

test('stamp：缺字（U+20BB7 𠮷）按字体覆盖走两分支——缺字体则 FONT_GLYPH_MISSING 该行失败不留 PDF；有覆盖字体则成功且文本含「𠮷」', async () => {
  const csv = await writeCsv('生僻字.csv', [
    ['姓名'],
    ['王五'],
    ['张𠮷'],
  ]);
  const outDir = await newOut();
  const r = await stampPdfBatch(TEMPLATE, csv, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '姓名', page: 1, x: 20, y: 40 }] }),
    nameColumn: '{姓名}-通知',
  });
  assert.equal(r.ok, true);
  const rare = r.items.find((it) => it.name === '张𠮷-通知');
  const normal = r.items.find((it) => it.name === '王五-通知');
  assert.ok(rare && normal, '应有两行结果：' + JSON.stringify(r.items.map((x) => x.name)));
  assert.equal(normal.ok, true, '正常姓名应成功');
  if (rare.ok === false) {
    // 本机主分支：内置 NotoSansSC 不含 U+20BB7，整行失败、不留 PDF、不计成功
    assert.equal(rare.code, 'FONT_GLYPH_MISSING');
    assert.match(rare.error, /𠮷/, '错误应列出缺失字符');
    assert.equal(r.failed, 1);
    assert.equal(r.filled, 1);
    assert.equal(r.files.length, 1);
    assert.ok(!JSON.stringify(r.files.concat(r.outputs || [])).includes('张𠮷'), '不完整行不得进 files/outputs');
    const onDisk = (await fsp.readdir(r.folder)).filter((n) => n.endsWith('.pdf'));
    assert.deepEqual(onDisk, ['王五-通知.pdf'], '缺字行不应留下 PDF：' + onDisk.join(','));
    const report = await fsp.readFile(r.report, 'utf8');
    assert.match(report, /FONT_GLYPH_MISSING/);
    assert.match(report, /𠮷/);
  } else {
    // 若环境里有可嵌入且覆盖的字体（如系统字体），该行也应成功并产出可搜索 PDF
    assert.equal(r.failed, 0);
    assert.equal(r.filled, 2);
    assert.equal(rare.code, undefined);
    assert.ok(rare.output && path.basename(rare.output) === '张𠮷-通知.pdf');
    const info = await inspectPdf(rare.output);
    assert.ok(info.pages[0].text.includes('张𠮷'), `若成功，文本必须含「𠮷」：${info.pages[0].text}`);
  }
});

test('stamp：maxWidth 超宽自动缩字号（最小 6pt）；align 左/中/右以 x 为锚点；值不被截断仍可搜索', async () => {
  const csv = await writeCsv('评语.csv', [
    ['姓名', '评语'],
    ['王思远', '该生本学期表现优秀，特此表扬'],
  ]);
  const outDir = await newOut();
  const r = await stampPdfBatch(TEMPLATE, csv, {
    outDir,
    layout: JSON.stringify({
      fields: [
        { column: '姓名', page: 1, x: 100, y: 30, size: 12, align: 'left' },
        { column: '姓名', page: 1, x: 100, y: 50, size: 12, align: 'right' },
        { column: '姓名', page: 1, x: 100, y: 70, size: 12, align: 'center' },
        { column: '评语', page: 1, x: 20, y: 100, size: 20, maxWidth: 15 },
        { column: '评语', page: 1, x: 20, y: 120, size: 20, maxWidth: 40 },
      ],
    }),
    nameColumn: '{姓名}-对齐',
  });
  assert.equal(r.ok, true);
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.drawnFields.length, 5);
  const [left, right, center, tight, fit] = it.drawnFields;
  assert.equal(left.align, 'left');
  assert.equal(right.align, 'right');
  assert.equal(center.align, 'center');
  const width12 = left.width;
  assert.ok(width12 > 0);

  // 15mm 太窄：缩到最小 6pt 仍超 maxWidth，size 应为 6；40mm 能放下：size 在 6~20pt 之间且宽≈40mm
  assert.equal(tight.size, 6, `极窄 maxWidth 应缩到最小 6pt，实际 ${tight.size}`);
  assert.ok(tight.width > 15 * MM, '6pt 仍超 15mm 时应如实记录宽度（不截断文字）');
  assert.ok(fit.size > 6 && fit.size < 20, `40mm 应缩到 6~20pt 之间，实际 ${fit.size}`);
  assert.ok(Math.abs(fit.width - 40 * MM) < 0.6, `缩后宽度应约等于 maxWidth 40mm，实际 ${fit.width}pt`);
  assert.ok(tight.note || fit.note, '缩小应带说明');

  // pdfjs 读回：三次姓名 + 两次完整评语（不截断），并按锚点验证对齐几何
  const info = await inspectPdf(r.files[0]);
  const page = info.pages[0];
  assert.ok(page.text.includes('该生本学期表现优秀，特此表扬'), '评语应完整可搜索（不截断）');
  const nameItems = page.items.filter((x) => String(x.str).includes('王思远'));
  assert.equal(nameItems.length, 3, '应画了三次姓名：' + JSON.stringify(nameItems));
  const anchor = 100 * MM;
  const near = (a, b) => Math.abs(a - b) < 1.2;
  const xs = nameItems.map((i) => i.x).sort((a, b) => a - b);
  // 右对齐起点 = anchor - width；居中 = anchor - width/2；左对齐 = anchor
  assert.ok(xs.some((x) => near(x, anchor)), `左对齐起点应为 100mm=${anchor}pt，实际 x=${xs}`);
  assert.ok(xs.some((x) => near(x, anchor - width12)), `右对齐起点应为 anchor-width，实际 x=${xs}`);
  assert.ok(xs.some((x) => near(x, anchor - width12 / 2)), `居中起点应为 anchor-width/2，实际 x=${xs}`);
});

test('grid：输出《模板基名-坐标网格.pdf》，页数/尺寸不变，10/50mm 网格与 0/50/100…坐标数字可搜索，模板文件不被改写', async () => {
  const outDir = await newOut();
  const before = await inspectPdf(TEMPLATE);
  const g = await stampGrid(TEMPLATE, { outDir });
  assert.equal(g.ok, true);
  assert.equal(path.basename(g.output), '家长通知书模板-坐标网格.pdf');
  assert.deepEqual(g.outputs, [g.output]);
  assert.equal(g.pageCount, 3);
  assert.ok(g.output.startsWith(outDir));

  const info = await inspectPdf(g.output);
  assert.equal(info.numPages, 3);
  for (const p of info.pages) {
    assert.ok(Math.abs(p.width - 595.28) < 0.6 && Math.abs(p.height - 841.89) < 0.6, '页面尺寸不变');
  }
  // 模板正文保留 + 坐标数字（顶部 0/50/100/150/200；左侧 0/50/…/250）
  assert.ok(info.pages[0].text.includes('FORM X1'), '模板正文应保留');
  for (const n of ['50', '100', '150', '200', '250']) {
    assert.ok(info.pages[0].text.includes(n), `网格文字应可搜索到 ${n}：${info.pages[0].text}`);
  }
  assert.ok(info.pages[0].text.includes('0'));
  assert.ok(info.pages[2].text.includes('FORM X3'), '每页都叠加网格');
  assert.ok(info.pages[2].text.includes('100'), '第 3 页也应有坐标数字');

  // 原模板未被改写
  const after = await inspectPdf(TEMPLATE);
  assert.equal(after.pages[0].text, before.pages[0].text, '模板内容不应被改');
  assert.ok(!after.pages[0].text.includes('100'), '模板本身不应带坐标数字');
});

test('action 分派：stampPdfBatch 传 action=grid（第二参数为 opts 对象或第三参数）转到 stampGrid；未知 action 报 INVALID_ACTION', async () => {
  const outDir = await newOut();
  // 2 参形式：stampPdfBatch(template, { action:'grid', outDir })
  const g1 = await stampPdfBatch(TEMPLATE, { action: 'grid', outDir });
  assert.equal(g1.pageCount, 3);
  assert.ok(path.basename(g1.output).endsWith('-坐标网格.pdf'));

  const outDir2 = await newOut();
  // 3 参形式：dataFile 为 null、opts.action=grid
  const g2 = await stampPdfBatch(TEMPLATE, null, { action: 'grid', outDir: outDir2 });
  assert.equal(g2.pageCount, 3);
  assert.ok(g2.output.startsWith(outDir2));

  const outDir3 = await newOut();
  const err = await stampPdfBatch(TEMPLATE, CSV, { action: 'unknown', outDir: outDir3 }).then(
    () => null,
    (e) => e,
  );
  assert.ok(err);
  assert.equal(err.code, 'INVALID_ACTION');
});

test('layout 校验：非法 JSON / 空 fields / 非法 align / 非数字 x / page 超出模板页数 → INVALID_LAYOUT；缺 dataFile → NO_FILES', async () => {
  const outDir = await newOut();
  const cases = [
    ['不是 JSON', '{fields: oops'],
    ['空 fields', JSON.stringify({ fields: [] })],
    ['缺少 fields', JSON.stringify({})],
    ['align 非法', JSON.stringify({ fields: [{ column: '姓名', x: 10, y: 10, align: 'justify' }] })],
    ['x 非数字', JSON.stringify({ fields: [{ column: '姓名', x: 'abc', y: 10 }] })],
    ['缺少 column', JSON.stringify({ fields: [{ x: 10, y: 10 }] })],
    ['page 非整数', JSON.stringify({ fields: [{ column: '姓名', page: 1.5, x: 10, y: 10 }] })],
    ['page 超出模板页数', JSON.stringify({ fields: [{ column: '姓名', page: 4, x: 10, y: 10 }] })],
    ['size 非法', JSON.stringify({ fields: [{ column: '姓名', x: 10, y: 10, size: -3 }] })],
    ['maxWidth 非法', JSON.stringify({ fields: [{ column: '姓名', x: 10, y: 10, maxWidth: 0 }] })],
  ];
  for (const [label, layout] of cases) {
    const err = await stampPdfBatch(TEMPLATE, CSV, { outDir, layout }).then(
      () => null,
      (e) => e,
    );
    assert.ok(err, `${label} 应报错`);
    assert.equal(err.name, 'UserError', label);
    assert.equal(err.code, 'INVALID_LAYOUT', `${label} 实际：${err.code} ${err.message}`);
  }
  // 没给 layout
  const noLayout = await stampPdfBatch(TEMPLATE, CSV, { outDir }).then(
    () => null,
    (e) => e,
  );
  assert.equal(noLayout && noLayout.code, 'INVALID_LAYOUT');

  // 缺少数据表
  const noData = await stampPdfBatch(TEMPLATE, undefined, {
    outDir,
    layout: JSON.stringify({ fields: [{ column: '姓名', x: 10, y: 10 }] }),
  }).then(
    () => null,
    (e) => e,
  );
  assert.equal(noData && noData.code, 'NO_FILES');

  // 缺少 outDir
  const noOut = await stampPdfBatch(TEMPLATE, CSV, {
    layout: JSON.stringify({ fields: [{ column: '姓名', x: 10, y: 10 }] }),
  }).then(
    () => null,
    (e) => e,
  );
  assert.equal(noOut && noOut.code, 'INVALID_INPUT');
});

test('密码：加密模板 prompt 密码（缺密码 ENCRYPTED_PDF / 错密码 BAD_PASSWORD），给对密码能套打与出网格', async () => {
  const enc = path.join(TMP, '加密模板.pdf');
  {
    const doc = await Cantoo.PDFDocument.create();
    const font = await doc.embedFont(Cantoo.StandardFonts.Helvetica);
    const page = doc.addPage([420, 595]);
    page.drawText('LOCKED', { x: 40, y: 540, size: 14, font });
    doc.encrypt({ userPassword: 'abcd1234' });
    await fsp.writeFile(enc, await doc.save({ useObjectStreams: false }));
  }
  const csv = await writeCsv('加密数据.csv', [['姓名'], ['王五']]);
  const layout = JSON.stringify({ fields: [{ column: '姓名', page: 1, x: 20, y: 30 }] });
  const outDir = await newOut();

  const noPass = await stampPdfBatch(enc, csv, { outDir, layout }).then(() => null, (e) => e);
  assert.equal(noPass && noPass.code, 'ENCRYPTED_PDF');
  const badPass = await stampPdfBatch(enc, csv, { outDir, layout, password: 'wrong' }).then(() => null, (e) => e);
  assert.equal(badPass && badPass.code, 'BAD_PASSWORD');
  const noPassGrid = await stampGrid(enc, { outDir }).then(() => null, (e) => e);
  assert.equal(noPassGrid && noPassGrid.code, 'ENCRYPTED_PDF');

  const ok = await stampPdfBatch(enc, csv, { outDir, layout, password: 'abcd1234' });
  assert.equal(ok.ok, true);
  assert.equal(ok.filled, 1);
  // 输出已解密（与 pdf-extra 其它工具一致）：pdfjs 无需密码即可提取套打文字
  const info = await inspectPdf(ok.files[0]);
  assert.ok(info.pages[0].text.includes('王五'), `加密模板套打后文字应可搜索：${info.pages[0].text}`);
  assert.ok(info.pages[0].text.includes('LOCKED'), '模板原正文保留');
  const g = await stampGrid(enc, { outDir, password: 'abcd1234' });
  assert.equal(g.ok, true);
  const gi = await inspectPdf(g.output);
  assert.ok(gi.pages[0].text.includes('50'));
});

test('stamp：空行/全空值行 → 该行失败 STAMP_NO_FIELDS（不产出空白模板 PDF），其它行照常成功', async () => {
  // 第 3 行不是全空行（备注有值），但 layout 用到的两列都是空 → 没有可套打的值
  const csv = await writeCsv('空行.csv', [
    ['姓名', '语文等级', '备注'],
    ['王思远', 'A', ''],
    ['', '', '无'],
    ['李雨桐', 'B', ''],
  ]);
  const outDir = await newOut();
  const r = await stampPdfBatch(TEMPLATE, csv, {
    outDir,
    layout: JSON.stringify({
      fields: [
        { column: '姓名', page: 1, x: 20, y: 40 },
        { column: '语文等级', page: 1, x: 20, y: 60 },
      ],
    }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.filled, 2);
  assert.equal(r.failed, 1);
  const bad = r.items.find((it) => it.row === 3);
  assert.ok(bad, '空值行应出现在 items：' + JSON.stringify(r.items.map((x) => ({ row: x.row, ok: x.ok, code: x.code }))));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'STAMP_NO_FIELDS');
  // 未指定 nameColumn 且表里没有 文件名/name/filename 列 → 行N（N 为数据表里的实际行号）
  assert.equal(bad.name, '行3');
  assert.equal(r.items.find((it) => it.row === 2).name, '行2');
  assert.equal(r.files.length, 2);
  const onDisk = (await fsp.readdir(r.folder)).filter((n) => n.endsWith('.pdf'));
  assert.deepEqual(onDisk.sort(), ['行2.pdf', '行4.pdf'].sort());
  const report = await fsp.readFile(r.report, 'utf8');
  assert.match(report, /STAMP_NO_FIELDS/);
  assert.match(report, /行3/);
});
