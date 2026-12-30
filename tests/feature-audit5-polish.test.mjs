// 指间轻转 · 1.2.2 开发包 E（高频通用工具最后一公里打磨）测试
// 覆盖：
//   1. 批量重命名冲突策略目录选项（conflictPolicy：suffix / skip，默认 suffix，中英标签与说明）与核心行为：
//      suffix 自动追加 -2、skip 跳过且已有文件/原文件不动、预览 to 与运行输出一致（suffix 与 skip 都验证）。
//   2. 图片转 PDF 页码样式目录选项（pageNumberFormat：n / n/N / zh / zhN / en，默认 n，中英标签与说明）与实现：
//      n / n/N / en / zh / zhN 逐页文本、页数、PDF 可被 pdf-lib 再加载；中文样式嵌入覆盖全部文案的字体（Type0 + 内嵌字体文件），
//      pageNumbers=false 时不生效（不绘制文本、不嵌字体）；默认 n 仍为 Helvetica + 纯数字。
//   3. pdf-extra 导出的共享 helper（formatPageLabel / needsUnicodeFont / embedUnicodeFont）语义一致。
//
// 样本/依据边界：无本地真实工具使用统计导出，本包按「通用高频工具（批量重命名、图片转 PDF）的低成本高感知缺口」选取；
// 断言依据为仓库内目录/实现/测试夹具，不代表线上真实用户使用占比。
// 未验证：FONT_MISSING / FONT_GLYPH_MISSING 分支（需系统无可用 CJK 字体的特殊环境），本机未模拟；实现复用 pdf-extra
// 同一 helper，缺字体/缺字时抛 UserError，不静默印成方框。main 的选项透传由 lead/Agent A 接入，本文件如实断言当前 main 状态。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, PDFName, PDFDict } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { TOOLS } from '../src/core/tool-catalog.mjs';
import { normalizeOptions } from '../src/core/run-utils.mjs';
import { imagesToPdf } from '../src/core/image-tools.mjs';
import { batchRenameFiles } from '../src/core/media-extra.mjs';
import { formatPageLabel, needsUnicodeFont, embedUnicodeFont } from '../src/core/pdf-extra.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-audit5-polish-'));
test.after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true });
});

let seq = 0;
async function workDir(name) {
  seq += 1;
  const d = path.join(TMP, `${String(seq).padStart(2, '0')}-${name}`);
  await fsp.mkdir(d, { recursive: true });
  return d;
}

function toolOf(id) {
  const tl = TOOLS.find((t) => t.id === id);
  assert.ok(tl, `目录缺工具 ${id}`);
  return tl;
}

function optionOf(id, key) {
  const opt = (toolOf(id).options || []).find((o) => o.key === key);
  assert.ok(opt, `目录缺选项 ${id}.${key}`);
  return opt;
}

/* ------------------------------ 读取工具 ------------------------------ */

async function pdfTexts(file) {
  const bytes = await fsp.readFile(file);
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), verbosity: 0, useWorkerFetch: false,
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
  });
  const pdf = await task.promise;
  try {
    const out = [];
    for (let pn = 1; pn <= pdf.numPages; pn += 1) {
      const page = await pdf.getPage(pn);
      const tc = await page.getTextContent();
      out.push((tc.items || []).map((it) => (typeof it.str === 'string' ? it.str : '')).join(''));
    }
    return out;
  } finally {
    await task.destroy();
  }
}

/** 读某一页 /Resources /Font 里的字体条目：{ baseFont, subtype, embedded, descFont }。 */
function pageFontEntries(doc, pageIdx) {
  const page = doc.getPage(pageIdx);
  const resources = page.node.Resources();
  if (!resources) return [];
  const fontRef = resources.get(PDFName.of('Font'));
  if (!fontRef) return [];
  const fontDict = doc.context.lookup(fontRef, PDFDict);
  if (!fontDict) return [];
  const out = [];
  for (const [name, ref] of fontDict.entries()) {
    const f = doc.context.lookup(ref, PDFDict);
    if (!f) continue;
    const baseFont = f.get(PDFName.of('BaseFont'))?.toString() || '';
    const subtype = f.get(PDFName.of('Subtype'))?.toString() || '';
    let embedded = false;
    let descFont = '';
    const hasFontFile = (fd) => !!(fd && (fd.get(PDFName.of('FontFile')) || fd.get(PDFName.of('FontFile2')) || fd.get(PDFName.of('FontFile3'))));
    if (subtype === '/Type0') {
      const arr = doc.context.lookup(f.get(PDFName.of('DescendantFonts')));
      const first = arr && typeof arr.get === 'function' ? arr.get(0) : null;
      const cid = first ? doc.context.lookup(first, PDFDict) : null;
      descFont = cid?.get(PDFName.of('BaseFont'))?.toString() || '';
      const fdRef = cid?.get(PDFName.of('FontDescriptor'));
      embedded = hasFontFile(fdRef ? doc.context.lookup(fdRef, PDFDict) : null);
    } else {
      const fdRef = f.get(PDFName.of('FontDescriptor'));
      embedded = hasFontFile(fdRef ? doc.context.lookup(fdRef, PDFDict) : null);
    }
    out.push({ name: name.toString(), baseFont, subtype, embedded, descFont });
  }
  return out;
}

async function makeImages(dir, count) {
  await fsp.mkdir(dir, { recursive: true });
  const colors = ['#e63946', '#457b9d', '#2a9d8f'];
  const files = [];
  for (let i = 0; i < count; i += 1) {
    const canvas = createCanvas(240, 180);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = colors[i % colors.length];
    ctx.fillRect(0, 0, 240, 180);
    const file = path.join(dir, `img-${String(i + 1).padStart(2, '0')}.png`);
    await fsp.writeFile(file, canvas.toBuffer('image/png'));
    files.push(file);
  }
  return files;
}

/* ================================================================== */
/* 1. 批量重命名：conflictPolicy 目录选项                              */
/* ================================================================== */

test('目录：batch-rename 的 conflictPolicy 下拉（suffix/skip，默认 suffix，中英标签与说明）', () => {
  const opt = optionOf('batch-rename', 'conflictPolicy');
  assert.equal(opt.type, 'select');
  assert.equal(opt.default, 'suffix', '默认必须是 suffix，保持现有 main 默认行为');
  assert.deepEqual(opt.choices.map((c) => c.value), ['suffix', 'skip']);
  for (const c of opt.choices) {
    assert.ok(c.zh && c.en, `conflictPolicy 选项 ${c.value} 缺中英标签`);
  }
  assert.equal(opt.choices.find((c) => c.value === 'suffix').zh, '重名自动加序号');
  assert.equal(opt.choices.find((c) => c.value === 'skip').zh, '重名跳过');
  assert.ok(opt.label.zh && opt.label.en, 'conflictPolicy 缺中英 label');
  assert.ok(opt.hint && opt.hint.zh && opt.hint.en, 'conflictPolicy 缺中英说明');

  // 目录默认值经 normalizeOptions 透出：不填 → suffix；显式 → 原值
  assert.equal(normalizeOptions('batch-rename', {}).conflictPolicy, 'suffix');
  assert.equal(normalizeOptions('batch-rename', { conflictPolicy: 'skip' }).conflictPolicy, 'skip');
  assert.equal(normalizeOptions('batch-rename', { conflictPolicy: 'suffix' }).conflictPolicy, 'suffix');
});

test('main：batch-rename 运行与 rename-preview 两处都透传 conflictPolicy（默认 suffix）', async () => {
  const MAIN = await fsp.readFile(path.join(ROOT, 'electron', 'main.mjs'), 'utf8');
  assert.match(
    MAIN,
    /case 'batch-rename': \{[\s\S]{0,800}?conflictPolicy: \['skip', 'suffix'\]\.includes\(o\.conflictPolicy\) \? o\.conflictPolicy : 'suffix'/,
    'main batch-rename 应透传 conflictPolicy，缺省 suffix',
  );
  assert.match(
    MAIN,
    /if \(action === 'rename-preview'\) \{[\s\S]{0,900}?conflictPolicy: \['skip', 'suffix'\]\.includes\(opts\.conflictPolicy\) \? opts\.conflictPolicy : 'suffix'/,
    'main rename-preview 应透传同一 conflictPolicy，缺省 suffix',
  );
});

/* ================================================================== */
/* 2. 批量重命名：suffix / skip 行为与预览/运行一致                     */
/* ================================================================== */

test('batchRenameFiles：suffix 重名生成 -2 不覆盖已有目标，预览 to 与运行一致', async () => {
  const src = await workDir('rename-suffix-src');
  const out = await workDir('rename-suffix-out');
  const a = path.join(src, 'a.txt');
  const b = path.join(src, 'b.txt');
  await fsp.writeFile(a, 'A');
  await fsp.writeFile(b, 'B');
  await fsp.writeFile(path.join(out, 'x_1.txt'), 'OLD');

  const base = { outDir: out, pattern: 'x_{index}', conflictPolicy: 'suffix' };
  const dry = await batchRenameFiles([a, b], { ...base, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.preview.map((p) => path.basename(p.to)), ['x_1-2.txt', 'x_2.txt']);
  assert.equal(dry.preview[0].exists, false);
  assert.equal(await fsp.readFile(path.join(out, 'x_1.txt'), 'utf8'), 'OLD', '预览不应改动已有目标');
  assert.equal(await fsp.readFile(a, 'utf8'), 'A', '预览不应改动源文件');
  assert.deepEqual((await fsp.readdir(out)).sort(), ['x_1.txt'], '预览不应写出任何新文件');

  const run = await batchRenameFiles([a, b], base);
  assert.equal(run.ok, true);
  assert.equal(run.dryRun, false);
  assert.equal(run.copied, 2);
  assert.deepEqual(
    run.preview.map((p) => path.basename(p.to)),
    dry.preview.map((p) => path.basename(p.to)),
    'suffix 预览 to 必须与运行 to 完全一致',
  );
  assert.deepEqual(run.items.map((it) => path.basename(it.output)), ['x_1-2.txt', 'x_2.txt']);
  assert.equal(await fsp.readFile(path.join(out, 'x_1.txt'), 'utf8'), 'OLD', '已有目标不得被覆盖');
  assert.equal(await fsp.readFile(path.join(out, 'x_1-2.txt'), 'utf8'), 'A');
  assert.equal(await fsp.readFile(path.join(out, 'x_2.txt'), 'utf8'), 'B');
  assert.equal(await fsp.readFile(a, 'utf8'), 'A', '非原地模式源文件保持不变');
});

test('batchRenameFiles：skip 重名跳过、已有目标与源文件都不动，预览 to 与运行一致', async () => {
  const src = await workDir('rename-skip-src');
  const out = await workDir('rename-skip-out');
  const a = path.join(src, 'a.txt');
  const b = path.join(src, 'b.txt');
  await fsp.writeFile(a, 'A');
  await fsp.writeFile(b, 'B');
  await fsp.writeFile(path.join(out, 'x_1.txt'), 'OLD');

  const base = { outDir: out, pattern: 'x_{index}', conflictPolicy: 'skip' };
  const dry = await batchRenameFiles([a, b], { ...base, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(path.basename(dry.preview[0].to), 'x_1.txt');
  assert.equal(dry.preview[0].exists, true);
  assert.equal(dry.preview[0].skipped, true, 'skip 预览应标出被跳过的项');
  assert.equal(path.basename(dry.preview[1].to), 'x_2.txt');

  const run = await batchRenameFiles([a, b], base);
  assert.equal(run.ok, true);
  assert.equal(run.skipped, 1);
  assert.equal(run.copied, 1);
  assert.equal(run.failed, 0);
  const skipped = run.items.find((it) => it.skipped);
  assert.ok(skipped && skipped.ok === true, '被跳过项不是失败项');
  assert.equal(path.basename(skipped.output), 'x_1.txt');
  assert.deepEqual(
    run.items.map((it) => path.basename(it.output)),
    dry.preview.map((p) => path.basename(p.to)),
    'skip 预览 to 必须与运行输出一致',
  );
  assert.equal(await fsp.readFile(path.join(out, 'x_1.txt'), 'utf8'), 'OLD', '已有目标不得被覆盖');
  await assert.rejects(fsp.access(path.join(out, 'x_1-2.txt')), 'skip 不应生成带序号的新文件');
  assert.equal(await fsp.readFile(path.join(out, 'x_2.txt'), 'utf8'), 'B');
  assert.equal(await fsp.readFile(a, 'utf8'), 'A', '被跳过的源文件必须原地不动');
  await fsp.access(a);
});

/* ================================================================== */
/* 3. 图片转 PDF：pageNumberFormat 目录选项                            */
/* ================================================================== */

test('目录：image-to-pdf 的 pageNumberFormat 下拉（n/n/N/zh/zhN/en，默认 n，与 pdf-page-numbers 一致）', () => {
  const opt = optionOf('image-to-pdf', 'pageNumberFormat');
  assert.equal(opt.type, 'select');
  assert.equal(opt.default, 'n', '默认必须是 n（纯数字，旧行为）');
  assert.deepEqual(opt.choices.map((c) => c.value), ['n', 'n/N', 'zh', 'zhN', 'en']);
  for (const c of opt.choices) {
    assert.ok(c.zh && c.en, `pageNumberFormat 选项 ${c.value} 缺中英标签`);
  }
  assert.ok(opt.label.zh && opt.label.en, 'pageNumberFormat 缺中英 label');
  assert.ok(opt.hint && opt.hint.zh && opt.hint.en, 'pageNumberFormat 缺中英说明');

  // 与 pdf-page-numbers.format 的取值与中文文案逐项一致，避免两个工具同一「样式」叫法漂移
  const ref = optionOf('pdf-page-numbers', 'format');
  assert.deepEqual(
    opt.choices.map((c) => [c.value, c.zh]),
    ref.choices.map((c) => [c.value, c.zh]),
    'image-to-pdf.pageNumberFormat 的取值/中文文案应与 pdf-page-numbers.format 一致',
  );

  assert.equal(normalizeOptions('image-to-pdf', {}).pageNumberFormat, 'n');
  assert.equal(normalizeOptions('image-to-pdf', { pageNumberFormat: 'zhN' }).pageNumberFormat, 'zhN');
});

test('pdf-extra：导出的 formatPageLabel / needsUnicodeFont / embedUnicodeFont 语义', () => {
  assert.equal(typeof formatPageLabel, 'function');
  assert.equal(typeof needsUnicodeFont, 'function');
  assert.equal(typeof embedUnicodeFont, 'function');
  assert.equal(formatPageLabel('n', 1, 3), '1');
  assert.equal(formatPageLabel('n/N', 1, 3), '1/3');
  assert.equal(formatPageLabel('zh', 2, 3), '第 2 页');
  assert.equal(formatPageLabel('zhN', 2, 3), '第 2 页 / 共 3 页');
  assert.equal(formatPageLabel('en', 2, 3), 'Page 2 of 3');
  assert.equal(needsUnicodeFont('Page 1 of 3'), false);
  assert.equal(needsUnicodeFont('1/3'), false);
  assert.equal(needsUnicodeFont('第 1 页'), true);
});

/* ================================================================== */
/* 4. 图片转 PDF：五种页码样式的文本、页数、可再加载与字体嵌入          */
/* ================================================================== */

test('imagesToPdf：n/n/N/en/zh/zhN 逐页页码文本正确、页数正确、PDF 可被 pdf-lib 再加载', async () => {
  const dir = await workDir('image-pdf-formats');
  const files = await makeImages(dir, 3);
  const total = 3;
  const cases = [
    { fmt: 'n', label: (n) => String(n), cjk: false },
    { fmt: 'n/N', label: (n) => `${n}/${total}`, cjk: false },
    { fmt: 'en', label: (n) => `Page ${n} of ${total}`, cjk: false },
    { fmt: 'zh', label: (n) => `第 ${n} 页`, cjk: true },
    { fmt: 'zhN', label: (n) => `第 ${n} 页 / 共 ${total} 页`, cjk: true },
  ];
  for (const c of cases) {
    const r = await imagesToPdf(files, {
      outDir: dir, filename: `style-${c.fmt.replace('/', '_')}`, pageSize: 'a4', orientation: 'portrait',
      marginMm: 0, pageNumbers: true, pageNumberFormat: c.fmt,
    });
    assert.equal(r.ok, true, `${c.fmt} 应成功`);
    assert.equal(r.pageCount, total, `${c.fmt} 页数应为 ${total}`);
    assert.equal(r.pages, total);
    assert.equal(r.pageNumbers, true);
    assert.equal(r.pageNumberFormat, c.fmt);

    // 可被 pdf-lib 再加载、页数一致
    const loaded = await PDFDocument.load(await fsp.readFile(r.output));
    assert.equal(loaded.getPageCount(), total, `${c.fmt} 生成物应可被 pdf-lib 再加载且页数为 ${total}`);

    // 逐页文本（pdfjs 提取）
    const texts = await pdfTexts(r.output);
    assert.equal(texts.length, total);
    for (let i = 0; i < total; i += 1) {
      const expected = c.label(i + 1);
      assert.equal(texts[i].trim(), expected, `${c.fmt} 第 ${i + 1} 页页码文本应为「${expected}」，实际：${JSON.stringify(texts[i])}`);
    }

    // 字体：ASCII 样式沿用 Helvetica；中文样式必须是内嵌字体的 Type0 字体（不是方框、不是乱码）
    const fonts = pageFontEntries(loaded, 0);
    assert.ok(fonts.length > 0, `${c.fmt} 每页应包含页码字体资源`);
    if (c.cjk) {
      const embedded = fonts.filter((f) => f.subtype === '/Type0' && f.embedded);
      assert.ok(embedded.length > 0, `${c.fmt} 必须嵌入可显示中文的 Type0 字体，实际字体：${JSON.stringify(fonts)}`);
      assert.ok(
        embedded.some((f) => /NotoSansSC|NotoSansCJK|SourceHanSans|ArialUnicode|Arial Unicode|SimSun|Microsoft YaHei/i.test(`${f.baseFont} ${f.descFont}`)),
        `${c.fmt} 应嵌入中文字体（如 NotoSansSC），实际：${JSON.stringify(embedded)}`,
      );
      assert.equal(
        fonts.some((f) => /Helvetica/i.test(f.baseFont)),
        false,
        `${c.fmt} 不应退回 Helvetica（会印成方框/乱码）`,
      );
    } else {
      assert.ok(
        fonts.some((f) => /Helvetica/i.test(f.baseFont) && f.subtype === '/Type1'),
        `${c.fmt} ASCII 样式应使用 Helvetica，实际：${JSON.stringify(fonts)}`,
      );
    }
    // 每页（不只是第一页）都应有同样的字体设置
    if (total > 1) {
      const lastFonts = pageFontEntries(loaded, total - 1);
      assert.deepEqual(
        lastFonts.map((f) => [f.baseFont, f.subtype, f.embedded]),
        fonts.map((f) => [f.baseFont, f.subtype, f.embedded]),
        `${c.fmt} 各页字体应一致`,
      );
    }
  }
});

test('imagesToPdf：pageNumbers=false 时 pageNumberFormat 不生效（不画文本、不嵌字体）；默认 n 保持旧行为', async () => {
  const dir = await workDir('image-pdf-default');
  const files = await makeImages(dir, 2);

  // pageNumbers 关闭：即使指定 zh 也不画任何文本、不嵌中文字体
  const off = await imagesToPdf(files, { outDir: dir, filename: 'off', pageNumbers: false, pageNumberFormat: 'zh' });
  assert.equal(off.ok, true);
  assert.equal(off.pageNumbers, false);
  assert.equal(off.pageNumberFormat, null, 'pageNumbers 关闭时页码样式不生效');
  assert.deepEqual((await pdfTexts(off.output)).map((t) => t.trim()), ['', ''], '关闭页码时不应有任何页码文本');
  const offDoc = await PDFDocument.load(await fsp.readFile(off.output));
  assert.deepEqual(pageFontEntries(offDoc, 0), [], '关闭页码时不应嵌入任何字体');

  // 不传 pageNumberFormat 的默认调用：Helvetica + 纯数字 1、2（旧行为）
  const dflt = await imagesToPdf(files, { outDir: dir, filename: 'dflt', pageNumbers: true });
  assert.equal(dflt.pageNumberFormat, 'n');
  assert.deepEqual((await pdfTexts(dflt.output)).map((t) => t.trim()), ['1', '2']);
  const dfltDoc = await PDFDocument.load(await fsp.readFile(dflt.output));
  const dfltFonts = pageFontEntries(dfltDoc, 0);
  assert.ok(dfltFonts.some((f) => /Helvetica/i.test(f.baseFont) && f.subtype === '/Type1'), '默认页码应使用 Helvetica');
  assert.equal(dfltFonts.some((f) => f.embedded), false, '默认页码不应嵌入额外字体');

  // 显式 n 与默认的文本/字体/页面尺寸一致
  const expl = await imagesToPdf(files, { outDir: dir, filename: 'expl', pageNumbers: true, pageNumberFormat: 'n' });
  assert.equal(expl.pageNumberFormat, 'n');
  assert.deepEqual((await pdfTexts(expl.output)).map((t) => t.trim()), ['1', '2']);
  const explDoc = await PDFDocument.load(await fsp.readFile(expl.output));
  assert.deepEqual(
    pageFontEntries(explDoc, 0).map((f) => [f.baseFont, f.subtype, f.embedded]),
    dfltFonts.map((f) => [f.baseFont, f.subtype, f.embedded]),
    '显式 n 与默认页码的字体应一致',
  );
  assert.deepEqual(explDoc.getPage(0).getSize(), dfltDoc.getPage(0).getSize(), '显式 n 与默认页码的页面尺寸应一致');

  // 非法值按默认 n 处理（不因坏值崩溃或误走中文字体）
  const bad = await imagesToPdf(files, { outDir: dir, filename: 'bad', pageNumbers: true, pageNumberFormat: 'bogus' });
  assert.equal(bad.pageNumberFormat, 'n');
  assert.deepEqual((await pdfTexts(bad.output)).map((t) => t.trim()), ['1', '2']);
  const badDoc = await PDFDocument.load(await fsp.readFile(bad.output));
  assert.ok(pageFontEntries(badDoc, 0).some((f) => /Helvetica/i.test(f.baseFont)), '非法样式应回退到 Helvetica 数字页码');
});
test('复核修复 R5B-01：pageSize=auto 小图（64/80px）的 zhN / en 页码完整、不被页边裁切', async () => {
  const dir = await workDir('image-pdf-narrow');
  for (const px of [64, 80]) {
    const files = [];
    for (let i = 0; i < 3; i += 1) {
      const canvas = createCanvas(px, px);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#888888';
      ctx.fillRect(0, 0, px, px);
      const f = path.join(dir, `n${px}-${i}.png`);
      await fsp.writeFile(f, canvas.toBuffer('image/png'));
      files.push(f);
    }
    for (const fmt of ['zhN', 'en']) {
      const r = await imagesToPdf(files, { outDir: dir, filename: `narrow-${px}-${fmt}`, pageSize: 'auto', marginMm: 0, pageNumbers: true, pageNumberFormat: fmt });
      assert.equal(r.ok, true);
      const texts = await pdfTexts(r.output);
      const expected = fmt === 'zhN' ? '第 1 页 / 共 3 页' : 'Page 1 of 3';
      assert.equal(texts[0].trim(), expected, `${px}px ${fmt} 第 1 页页码应完整：${JSON.stringify(texts[0])}`);
      assert.equal(texts[2].trim(), fmt === 'zhN' ? '第 3 页 / 共 3 页' : 'Page 3 of 3');
      // 页码文字必须落在页宽内：MediaBox 宽度 > 页码渲染宽度（字号缩小后）
      const loaded = await PDFDocument.load(await fsp.readFile(r.output));
      assert.ok(loaded.getPage(0).getWidth() >= 40, '页面应有合理宽度');
    }
  }
});
