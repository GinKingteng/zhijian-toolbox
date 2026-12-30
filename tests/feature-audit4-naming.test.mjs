// 指间轻转 · 第四轮审计修复包 3：脚本化回归（R4C-06/07/11/15/17/19）
// 覆盖：
//   R4C-06 批量重命名 inPlace 优先于 outDir（预览与运行一致、不产生副本；main 两处分支同一规则）
//   R4C-07 归类重跑：同一文件已在目标分类目录 → skipped/unchanged，不生成 -2/-3；同名不同文件仍 -2
//   R4C-11 全局输出命名模板：remapOutputPaths 深度回填结果对象里所有含旧输出路径的字段
//   R4C-15 二维码内容（qr-code options.text）不进 history.options；main 三处历史构造走 historyOptionsFor
//   R4C-17 复制模式 COPYFILE_EXCL：计划后目标被抢占 → NAME_CONFLICT 且不覆盖
//   R4C-19 merge 书签选项组合：addBookmarks=false 且 keepSourceBookmarks 默认 true → 仍保留源书签（顶层、页码偏移）
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test tests/feature-audit4-naming.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  batchRenameFiles, remapOutputPaths, historyOptionsFor,
} from '../src/core/media-extra.mjs';
import { organizeFiles } from '../src/core/file-more.mjs';
import { mergePdfs } from '../src/core/pdf-tools.mjs';
import { writeOutlinesCompat } from '../src/core/pdf-enhance.mjs';
import { readPdfOutline } from '../src/core/pdf-bookmarks.mjs';
import { buildHistoryRecord } from '../src/core/run-utils.mjs';
import { renameOutputs } from '../src/core/naming.mjs';

const require = createRequire(import.meta.url);
const pdfLib = require('@cantoo/pdf-lib');
const { PDFDocument, StandardFonts } = pdfLib;

const HERE = path.dirname(fileURLToPath(import.meta.url));
// main.mjs 依赖 electron，纯 Node 不能直接 import；对主进程接线做源码契约断言（行为由 core 单测覆盖）。
const MAIN_SRC = fs.readFileSync(path.join(HERE, '..', 'electron', 'main.mjs'), 'utf8');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-audit4-naming-'));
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

/** 生成一个多页文字 PDF（可选大纲）。entries: [{title,page,level}] */
async function makePdf(file, texts, entries) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const t of texts) {
    const p = doc.addPage([300, 200]);
    p.drawText(t, { x: 20, y: 150, size: 14, font });
  }
  if (entries && entries.length) await writeOutlinesCompat(doc, entries);
  await fsp.writeFile(file, await doc.save());
  return file;
}

/* ================================================================== */
/* R4C-06 原地重命名 + 输出目录                                        */
/* ================================================================== */

test('R4C-06：勾选 inPlace 时原地优先 —— 预览 to 在源目录、实跑原地改名、outDir 不产生副本', async () => {
  const root = await workDir('r4c06');
  const src = path.join(root, 'src');
  const out = path.join(root, 'out');
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(out, { recursive: true });
  const x1 = path.join(src, 'x1.txt');
  const x2 = path.join(src, 'x2.txt');
  await fsp.writeFile(x1, 'one');
  await fsp.writeFile(x2, 'two');
  const base = { inPlace: true, outDir: out, pattern: 'doc_{index}' };

  const preview = await batchRenameFiles([x1, x2], { ...base, dryRun: true });
  assert.equal(preview.mode, 'in-place', 'inPlace+outDir 预览必须是原地模式');
  assert.deepEqual(preview.preview.map((p) => p.to), [path.join(src, 'doc_1.txt'), path.join(src, 'doc_2.txt')]);

  const run = await batchRenameFiles([x1, x2], { ...base, dryRun: false });
  assert.equal(run.mode, 'in-place', 'inPlace+outDir 运行必须是原地模式');
  assert.equal(run.renamed, 2);
  assert.equal(run.copied, 0);
  assert.deepEqual(run.preview.map((p) => p.to), preview.preview.map((p) => p.to), '同一文件/规则下预览的 to 必须与运行的 to 完全一致');
  assert.deepEqual(run.items.map((it) => it.output), [path.join(src, 'doc_1.txt'), path.join(src, 'doc_2.txt')]);
  assert.deepEqual((await fsp.readdir(src)).sort(), ['doc_1.txt', 'doc_2.txt']);
  assert.equal(await fsp.readFile(path.join(src, 'doc_1.txt'), 'utf8'), 'one');
  assert.equal(await fsp.readFile(path.join(src, 'doc_2.txt'), 'utf8'), 'two');
  assert.deepEqual(await fsp.readdir(out), [], '指定了 outDir 也不应复制出副本');

  // 非 inPlace：outDir 仍然走 copy（回归）
  const s2 = path.join(root, 'src2');
  const o2 = path.join(root, 'out2');
  await fsp.mkdir(s2, { recursive: true });
  await fsp.mkdir(o2, { recursive: true });
  const y1 = path.join(s2, 'y1.txt');
  await fsp.writeFile(y1, 'y');
  const copied = await batchRenameFiles([y1], { outDir: o2, pattern: 'renamed_{index}', dryRun: false });
  assert.equal(copied.mode, 'copy');
  assert.equal(copied.copied, 1);
  assert.deepEqual(await fsp.readdir(o2), ['renamed_1.txt']);
  assert.ok(fs.existsSync(y1), '非原地模式不改源文件');

  // main 层：batch-rename case 与 rename-preview 都无条件忽略 inPlace 时的 outDir
  assert.match(MAIN_SRC, /case 'batch-rename': \{[\s\S]{0,800}?if \(o\.inPlace === true\) delete opts\.outDir;/, 'main batch-rename 应在 inPlace 时无条件忽略 outDir');
  assert.match(MAIN_SRC, /if \(action === 'rename-preview'\) \{[\s\S]{0,1200}?if \(opts\.inPlace === true\) delete callOpts\.outDir;/, 'main rename-preview 应在 inPlace 时忽略 outDir');
  assert.doesNotMatch(MAIN_SRC, /if \(o\.inPlace === true && !\(typeof o\.outDir === 'string' && o\.outDir\.trim\(\)\)\) delete opts\.outDir;/, '旧的“仅 outDir 为空才删”分支必须移除');

  // 目标已存在且未显式指定冲突策略：main 两处默认都是 suffix，预览 to 与运行 to 必须一致（-2）
  assert.match(MAIN_SRC, /if \(action === 'rename-preview'\) \{[\s\S]{0,900}?conflictPolicy: \['skip', 'suffix'\]\.includes\(opts\.conflictPolicy\) \? opts\.conflictPolicy : 'suffix',/, 'rename-preview 应与 batch-rename 运行分支使用同一默认冲突策略');
  const s3 = path.join(root, 'src3');
  const o3 = path.join(root, 'out3');
  await fsp.mkdir(s3, { recursive: true });
  await fsp.mkdir(o3, { recursive: true });
  const z1 = path.join(s3, 'z.txt');
  await fsp.writeFile(z1, 'new');
  await fsp.writeFile(path.join(o3, 'renamed.txt'), 'OLD');
  const previewSuffix = await batchRenameFiles([z1], { outDir: o3, pattern: 'renamed', dryRun: true, conflictPolicy: 'suffix' });
  const runSuffix = await batchRenameFiles([z1], { outDir: o3, pattern: 'renamed', dryRun: false, conflictPolicy: 'suffix' });
  assert.deepEqual(previewSuffix.preview.map((p) => p.to), runSuffix.preview.map((p) => p.to), '冲突场景（默认 suffix）预览 to 必须等于运行 to');
  assert.equal(path.basename(runSuffix.items[0].output), 'renamed-2.txt');
  assert.equal(await fsp.readFile(path.join(o3, 'renamed.txt'), 'utf8'), 'OLD', '冲突时已有目标不被覆盖');
});

/* ================================================================== */
/* R4C-07 归类重跑改名                                                 */
/* ================================================================== */

test('R4C-07：归类重跑 —— 同一文件已在目标分类目录时跳过（unchanged），不生成 -2/-3', async () => {
  const root = await workDir('r4c07');
  const a = path.join(root, 'a.txt');
  const b = path.join(root, 'b.txt');
  await fsp.writeFile(a, 'A');
  await fsp.writeFile(b, 'B');

  const r1 = await organizeFiles([a, b], { outDir: root, layout: 'ext', dryRun: false });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.outputs.slice().sort(), [path.join(root, 'txt', 'a.txt'), path.join(root, 'txt', 'b.txt')]);

  const r2 = await organizeFiles(r1.outputs, { outDir: root, layout: 'ext', dryRun: false });
  assert.equal(r2.ok, true);
  assert.equal(r2.failed, 0);
  assert.equal(r1.skipped, 0, '第一遍没有跳过项');
  assert.equal(r2.skipped, 2, '第二遍两个文件都计入 skipped');
  assert.ok(r2.notes.some((n) => n.includes('跳过 2 个已在目标位置的文件')), 'notes 应说明跳过数量');
  assert.deepEqual(r2.outputs, [], '已在目标位置的文件不应再作为新输出');
  assert.equal(r2.plan.length, 2);
  for (const p of r2.plan) {
    assert.equal(p.skipped, true, '第二遍 plan 必须标记 skipped');
    assert.equal(p.unchanged, true);
    assert.equal(path.resolve(p.to), path.resolve(p.from), '目标必须仍是源文件自身（不生成 -2）');
  }
  for (const it of r2.items) {
    assert.equal(it.ok, true);
    assert.equal(it.skipped, true);
    assert.equal(it.unchanged, true);
  }
  assert.deepEqual((await fsp.readdir(path.join(root, 'txt'))).sort(), ['a.txt', 'b.txt'], '磁盘不得出现 -2/-3 文件');

  // 第三遍同样稳定
  const r3 = await organizeFiles(r1.outputs, { outDir: root, layout: 'ext', dryRun: false });
  assert.deepEqual(r3.outputs, []);
  assert.deepEqual((await fsp.readdir(path.join(root, 'txt'))).sort(), ['a.txt', 'b.txt']);

  // 预览（dryRun 默认 true）也标 skipped，不把已在位的文件当成待移动
  const rp = await organizeFiles(r1.outputs, { outDir: root, layout: 'ext' });
  assert.equal(rp.plan.every((p) => p.skipped === true && p.unchanged === true), true);
  assert.equal(rp.items.every((it) => it.skipped === true), true);
  assert.equal(rp.skipped, 2);

  // custom 规则同样：已归档的文件重跑保持不变
  const customRoot = await workDir('r4c07-custom');
  const doc = path.join(customRoot, '问卷_初稿.docx');
  await fsp.writeFile(doc, 'docx');
  const rules = '01_问卷: 问卷, *.docx';
  const k1 = await organizeFiles([doc], { outDir: customRoot, layout: 'custom', rules, dryRun: false });
  assert.equal(k1.outputs[0], path.join(customRoot, '01_问卷', '问卷_初稿.docx'));
  const k2 = await organizeFiles(k1.outputs, { outDir: customRoot, layout: 'custom', rules, dryRun: false });
  assert.deepEqual(k2.outputs, []);
  assert.equal(k2.plan[0].skipped, true);
  assert.equal(k2.plan[0].unchanged, true);
  assert.deepEqual(await fsp.readdir(path.join(customRoot, '01_问卷')), ['问卷_初稿.docx']);
});

test('R4C-07：不同来源的同名文件仍追加 -2（防覆盖），只有“输入路径 === 目标路径”才跳过', async () => {
  const root = await workDir('r4c07-distinct');
  const in1 = path.join(root, 'in', 's1');
  const in2 = path.join(root, 'in', 's2');
  const out = path.join(root, 'out');
  await fsp.mkdir(in1, { recursive: true });
  await fsp.mkdir(in2, { recursive: true });
  const c1 = path.join(in1, 'a.txt');
  const c2 = path.join(in2, 'a.txt');
  await fsp.writeFile(c1, 'first');
  await fsp.writeFile(c2, 'second');

  const m1 = await organizeFiles([c1], { outDir: out, layout: 'ext', dryRun: false });
  const m2 = await organizeFiles([c2], { outDir: out, layout: 'ext', dryRun: false });
  assert.equal(m1.outputs[0], path.join(out, 'txt', 'a.txt'));
  assert.equal(m2.outputs[0], path.join(out, 'txt', 'a-2.txt'), '不同来源的同名文件必须 -2，不能跳过或覆盖');
  assert.equal(m2.plan[0].skipped, undefined);
  assert.equal(await fsp.readFile(path.join(out, 'txt', 'a.txt'), 'utf8'), 'first');
  assert.equal(await fsp.readFile(path.join(out, 'txt', 'a-2.txt'), 'utf8'), 'second');

  // 同一批里：已在位的 a.txt 跳过，另一个来源的同名 a.txt 追加下一个空位（已有 a.txt / a-2.txt → a-3.txt）
  const c3 = path.join(root, 'in', 's3', 'a.txt');
  await fsp.mkdir(path.dirname(c3), { recursive: true });
  await fsp.writeFile(c3, 'third');
  const m3 = await organizeFiles([m1.outputs[0], c3], { outDir: out, layout: 'ext', dryRun: false });
  assert.deepEqual(m3.outputs, [path.join(out, 'txt', 'a-3.txt')], '只有来源不同的那个文件是新输出');
  assert.equal(m3.plan[0].skipped, true);
  assert.equal(m3.plan[0].unchanged, true);
  assert.equal(m3.plan[1].skipped, undefined);
  assert.equal(m3.plan[1].to, path.join(out, 'txt', 'a-3.txt'));
  assert.equal(await fsp.readFile(m1.outputs[0], 'utf8'), 'first', '已在位文件内容不变');
  assert.equal(await fsp.readFile(path.join(out, 'txt', 'a-2.txt'), 'utf8'), 'second', '已有 -2 文件内容不变');
});

/* ================================================================== */
/* R4C-11 全局输出命名模板：深度回填                                    */
/* ================================================================== */

test('R4C-11：remapOutputPaths 深度回填 sheets/layout/report/files 字符串数组/pages/嵌套 items，且不改入参', () => {
  const R = (p) => path.resolve('/tmp/zj-audit4-old', p);
  const N = (p) => path.resolve('/tmp/zj-audit4-new', p);
  const map = new Map();
  for (const p of ['sheet-1.png', 'layout.png', 'report.txt', 'files-1.pdf', 'files-2.pdf', 'page-1.png', 'item.png', 'item-layout.png', 'nested.txt', 'top.png']) {
    map.set(R(p), N(p));
  }
  const result = {
    output: R('top.png'),
    outputs: [R('top.png'), R('item.png')],
    sheets: [{ output: R('sheet-1.png'), width: 100 }, { output: R('item.png') }],
    layout: { output: R('layout.png'), cols: 2 },
    report: R('report.txt'),
    files: [R('files-1.pdf'), R('files-2.pdf')],
    pages: [{ output: R('page-1.png'), page: 1 }],
    items: [
      { input: '/input/keep.pdf', output: R('item.png'), ok: true, layout: { output: R('item-layout.png') }, outputs: [R('nested.txt')] },
      { ok: false, code: 'E', error: `无法写入：${R('top.png')}`, output: R('top.png') },
    ],
    notes: [`改名提示：${R('top.png')}`],
    meta: { input: '/input/keep.pdf', template: '{name}', count: 2, flag: true, none: null, list: [1, 'x', { deep: R('files-1.pdf') }] },
  };
  const before = JSON.stringify(result);

  const out = remapOutputPaths(result, map);
  assert.equal(JSON.stringify(result), before, '不得原地修改入参对象');

  assert.equal(out.output, N('top.png'));
  assert.deepEqual(out.outputs, [N('top.png'), N('item.png')]);
  assert.deepEqual(out.sheets, [{ output: N('sheet-1.png'), width: 100 }, { output: N('item.png') }]);
  assert.equal(out.layout.output, N('layout.png'));
  assert.equal(out.layout.cols, 2);
  assert.equal(out.report, N('report.txt'));
  assert.deepEqual(out.files, [N('files-1.pdf'), N('files-2.pdf')], 'files 字符串数组逐个回填');
  assert.equal(out.pages[0].output, N('page-1.png'));
  assert.equal(out.items[0].input, '/input/keep.pdf', '输入路径不得被改');
  assert.equal(out.items[0].output, N('item.png'));
  assert.equal(out.items[0].layout.output, N('item-layout.png'));
  assert.deepEqual(out.items[0].outputs, [N('nested.txt')]);
  assert.equal(out.items[1].output, N('top.png'));
  assert.equal(out.items[1].error, `无法写入：${R('top.png')}`, '非完整等于旧路径的字符串不应被替换');
  assert.equal(out.notes[0], `改名提示：${R('top.png')}`);
  assert.deepEqual(out.meta, {
    input: '/input/keep.pdf', template: '{name}', count: 2, flag: true, none: null,
    list: [1, 'x', { deep: N('files-1.pdf') }],
  });

  // 空映射 / 非对象入参：原样返回
  assert.deepEqual(remapOutputPaths(result, new Map()), result);
  assert.equal(remapOutputPaths('x', map), 'x');
  assert.equal(remapOutputPaths(null, map), null);
});

test('R4C-11：真实 renameOutputs 的路径 map 经 remapOutputPaths 回填后，所有字段都指向磁盘上存在的新文件', async () => {
  const root = await workDir('r4c11');
  const out = path.join(root, 'out');
  await fsp.mkdir(out, { recursive: true });
  const old = {
    top: path.join(out, 'top.png'),
    sheet: path.join(out, 'sheet-1.png'),
    layout: path.join(out, 'layout.png'),
    report: path.join(out, 'report.txt'),
    f1: path.join(out, 'file1.pdf'),
    f2: path.join(out, 'file2.pdf'),
  };
  for (const [k, p] of Object.entries(old)) await fsp.writeFile(p, k);
  const outputs = Object.values(old);
  const applied = await renameOutputs(outputs, 'zj_{tool}_{index}', { toolId: 'audit4' });
  assert.equal(applied.failed, 0);
  const map = new Map();
  for (const it of applied.items) if (it && it.ok && it.from && it.to) map.set(path.resolve(it.from), it.to);
  assert.equal(map.size, outputs.length);

  // 输入文件另放一处（不是本轮被模板改名的输出）：输入路径不得出现在 map 中，也不得被改
  const inputFile = path.join(root, 'input', 'source.pdf');
  await fsp.mkdir(path.dirname(inputFile), { recursive: true });
  await fsp.writeFile(inputFile, 'src');
  const result = {
    output: old.top,
    outputs: outputs.slice(),
    sheets: [{ output: old.sheet }],
    layout: { output: old.layout },
    report: old.report,
    files: [old.f1, old.f2],
    items: [{ input: inputFile, output: old.top, layout: { output: old.layout }, outputs: [old.sheet] }],
  };
  const remapped = remapOutputPaths(result, map);
  const all = [
    remapped.output, ...remapped.outputs, remapped.sheets[0].output, remapped.layout.output,
    remapped.report, ...remapped.files, remapped.items[0].output, remapped.items[0].layout.output,
    ...remapped.items[0].outputs,
  ];
  for (const p of all) {
    assert.ok(fs.existsSync(p), `回填后的路径应存在：${p}`);
    assert.equal(path.dirname(p), out, '命名模板是同目录改名，回填后仍在原目录');
  }
  assert.equal(remapped.items[0].input, inputFile, '不在 pathMap 中的输入路径保持不变');

  // main 层：旧的逐字段白名单替换为统一深度回填
  assert.match(MAIN_SRC, /mediaExtra\.remapOutputPaths\(result, map\)/, 'main 应调用 mediaExtra.remapOutputPaths(result, map) 统一回填');
  assert.doesNotMatch(MAIN_SRC, /typeof result\.output === 'string'\) result\.output = remap\(result\.output\)/, '旧的逐字段白名单回填应已移除');
});

/* ================================================================== */
/* R4C-15 二维码内容不进历史                                            */
/* ================================================================== */

test('R4C-15：qr-code 历史选项剔除 text，其它工具/选项不受影响，历史记录任何字段不含二维码内容', () => {
  const secret = 'WIFI:T:WPA;S:Office;P:supersecret123;;';
  const opts = { action: 'generate', text: secret, size: 256, level: 'M' };

  const clean = historyOptionsFor('qr-code', opts);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'text'), false, 'qr-code 历史选项必须剔除 text');
  assert.deepEqual(clean, { action: 'generate', size: 256, level: 'M' });
  assert.equal(opts.text, secret, '不得修改原 options（当次任务仍需使用内容生成二维码）');

  assert.equal(historyOptionsFor('pdf-merge', opts), opts, '其它工具不剔除 text');
  const batch = historyOptionsFor('qr-code', { action: 'generate', text: secret, contentColumn: '内容', nameColumn: '编号' });
  assert.deepEqual(batch, { action: 'generate', contentColumn: '内容', nameColumn: '编号' }, '只剔内容键，列名配置保留');
  // 旧版/审计脚本用同义键 content（normalizeOptions 对目录外字段原样透传）：同样不得进历史
  const legacy = historyOptionsFor('qr-code', { action: 'generate', content: secret, size: 128 });
  assert.deepEqual(legacy, { action: 'generate', size: 128 });
  assert.ok(!JSON.stringify(legacy).includes('supersecret123'));

  const rec = buildHistoryRecord({
    toolId: 'qr-code', files: [], outputs: ['/tmp/x.png'], failed: 0, outDir: '/tmp',
    durationMs: 1, status: 'success', options: clean,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(rec.options, 'text'), false);
  assert.ok(!JSON.stringify(rec).includes('supersecret123'), '历史记录任何字段都不得出现二维码内容');

  // 对照：未过滤时内容确实会进 options（说明修复点）
  const leak = buildHistoryRecord({
    toolId: 'qr-code', files: [], outputs: ['/tmp/x.png'], failed: 0, outDir: '/tmp',
    durationMs: 1, status: 'success', options: opts,
  });
  assert.equal(leak.options.text, secret);

  // main 三处 buildHistoryRecord（catch / failed / 成功）都走 historyOptionsFor
  assert.equal((MAIN_SRC.match(/buildHistoryRecord\(/g) || []).length, 3, 'main 应有 3 处历史构造');
  assert.equal((MAIN_SRC.match(/options: mediaExtra\.historyOptionsFor\(toolId, options\)/g) || []).length, 3, '三处历史构造都必须用 historyOptionsFor 清理 options');
});

/* ================================================================== */
/* R4C-17 复制模式 TOCTOU（COPYFILE_EXCL）                              */
/* ================================================================== */

test('R4C-17：复制模式计划后、执行前目标被抢占 → NAME_CONFLICT，不覆盖已存在的目标', async () => {
  const root = await workDir('r4c17');
  const src = path.join(root, 'src');
  const out = path.join(root, 'out');
  await fsp.mkdir(src, { recursive: true });
  await fsp.mkdir(out, { recursive: true });
  const f1 = path.join(src, 'file1.txt');
  const f2 = path.join(src, 'file2.txt');
  await fsp.writeFile(f1, 'one');
  await fsp.writeFile(f2, 'two');

  let injected = false;
  const r = await batchRenameFiles([f1, f2], {
    outDir: out,
    pattern: 'renamed_{index}',
    conflictPolicy: 'skip',
    dryRun: false,
    onProgress: (info) => {
      if (!injected && info && info.stage === 'batch-rename' && info.current === 1) {
        injected = true;
        // 计划已经完成、copyFile 尚未执行：此时抢占目标文件
        fs.writeFileSync(path.join(out, 'renamed_1.txt'), 'INJECTED');
      }
    },
  });
  assert.equal(injected, true, 'onProgress 时机应早于第一项 copyFile');
  assert.equal(r.ok, true);
  assert.equal(r.failed, 1);
  assert.equal(r.copied, 1);
  const it1 = r.items.find((it) => it.input === f1);
  assert.equal(it1.ok, false);
  assert.equal(it1.code, 'NAME_CONFLICT', 'EEXIST 应报 NAME_CONFLICT，而不是笼统的 FILE_ACCESS');
  assert.equal(await fsp.readFile(path.join(out, 'renamed_1.txt'), 'utf8'), 'INJECTED', '已存在目标绝不能被覆盖');
  assert.equal(await fsp.readFile(path.join(out, 'renamed_2.txt'), 'utf8'), 'two');
  assert.equal(await fsp.readFile(f1, 'utf8'), 'one', '复制模式不改源文件');

  // 唯一一项也冲突：全部失败 → 抛 NAME_CONFLICT（沿用“全部失败才抛”的约定）
  const root2 = await workDir('r4c17-allfail');
  const src2 = path.join(root2, 'src');
  const out2 = path.join(root2, 'out');
  await fsp.mkdir(src2, { recursive: true });
  await fsp.mkdir(out2, { recursive: true });
  const g = path.join(src2, 'g.txt');
  await fsp.writeFile(g, 'G');
  let injected2 = false;
  await assert.rejects(
    () => batchRenameFiles([g], {
      outDir: out2,
      pattern: 'only',
      dryRun: false,
      onProgress: (info) => {
        if (!injected2 && info && info.stage === 'batch-rename') {
          injected2 = true;
          fs.writeFileSync(path.join(out2, 'only.txt'), 'KEEP');
        }
      },
    }),
    (e) => e && e.code === 'NAME_CONFLICT',
  );
  assert.equal(injected2, true);
  assert.equal(await fsp.readFile(path.join(out2, 'only.txt'), 'utf8'), 'KEEP', '全部失败时也不能覆盖目标');
});

/* ================================================================== */
/* R4C-19 merge 书签选项组合                                            */
/* ================================================================== */

test('R4C-19：mergePdfs 关闭文件名书签仍保留源书签（顶层、页码偏移）；两个都关才无书签', async () => {
  const d = await workDir('r4c19');
  const a = await makePdf(path.join(d, 'book-a-searchable.pdf'), ['A1', 'A2', 'A3'], [
    { title: '前言', page: 1, level: 1 },
    { title: '第一章', page: 2, level: 1 },
    { title: '第一小节', page: 2, level: 2 },
    { title: '附录', page: 3, level: 1 },
  ]);
  const b = await makePdf(path.join(d, 'book-b-ocr.pdf'), ['B1', 'B2'], [
    { title: 'B章', page: 1, level: 1 },
    { title: 'B节', page: 2, level: 2 },
  ]);

  const r = await mergePdfs([a, b], { outDir: d, filename: 'nobm-keep-source', addBookmarks: false });
  assert.equal(r.ok, true);
  assert.equal(r.addBookmarks, false);
  assert.equal(r.keepSourceBookmarks, true);
  assert.equal(r.pageCount, 5);
  assert.equal(r.bookmarks, 6, '6 条源书签（不是 0）');
  const outline = await readPdfOutline(r.output);
  assert.deepEqual(outline, [
    { title: '前言', page: 1, level: 1 },
    { title: '第一章', page: 2, level: 1 },
    { title: '第一小节', page: 2, level: 2 },
    { title: '附录', page: 3, level: 1 },
    { title: 'B章', page: 4, level: 1 },
    { title: 'B节', page: 5, level: 2 },
  ]);
  assert.equal(outline.some((e) => e.title === 'book-a' || e.title === 'book-b'), false, '不添加文件名级书签');

  const none = await mergePdfs([a, b], { outDir: d, filename: 'nobm-no-source', addBookmarks: false, keepSourceBookmarks: false });
  assert.equal(none.bookmarks, 0);
  assert.deepEqual(await readPdfOutline(none.output), []);

  // 回归：addBookmarks 默认 true + keepSourceBookmarks=false → 仅文件名级书签
  const withFileOnly = await mergePdfs([a, b], { outDir: d, filename: 'bm-no-source', keepSourceBookmarks: false });
  assert.equal(withFileOnly.bookmarks, 2);
  assert.deepEqual(await readPdfOutline(withFileOnly.output), [
    { title: 'book-a', page: 1, level: 1 },
    { title: 'book-b', page: 4, level: 1 },
  ]);
});
