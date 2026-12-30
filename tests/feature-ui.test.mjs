// 指间轻转 · 2026-12-30 核心迭代 S8 渲染层回归（不启动 Electron）
// 覆盖：image-pipeline 可视化步骤构建器（纯函数 + 与 core multiStepImages 真实往返）、
// pdf-visual-organize 工作台 plan、OCR 置信度换算、7 项界面入口 / IPC 调用 / i18n 双语文案。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { STRINGS } from '../src/renderer/i18n.js';
import { TOOLS, CATEGORIES } from '../src/core/tool-catalog.mjs';
import * as MediaExtra from '../src/core/media-extra.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-feature-ui-'));
after(async () => {
  // Windows 上刚被 sharp 读过的临时文件可能短暂占用：重试清理，不让清理失败把界面测试判红。
  for (let i = 0; i < 12; i += 1) {
    try { fs.rmSync(TMP, { recursive: true, force: true }); return; } catch { await new Promise((r) => setTimeout(r, 150)); }
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略残留临时目录 */ }
});

function sliceBetween(startMarker, endMarker) {
  const a = APP.indexOf(startMarker);
  const b = APP.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `app.js 缺少区段：${startMarker}`);
  return APP.slice(a, b);
}
function loadPure() {
  const code = sliceBetween('/* ==== S8-UI-PURE-BEGIN ====', '/* ==== S8-UI-PURE-END ==== */');
  return new Function(`${code}\nreturn { PIPELINE_STEP_OPS, PIPELINE_STEP_LIMIT, PIPELINE_IMAGE_FORMATS, WB_PAGE_LIMIT, pipelineStepDefaults, parsePipelineSteps, serializePipelineSteps, buildPdfPlanFromFiles, ocrConfidencePct, ocrLowInfo };`)();
}
const pure = loadPure();

/* ---------------- 1) image-pipeline 可视化步骤构建器 ---------------- */
test('步骤构建器：默认 steps 可解析；9 类操作（无 annotate）可往返序列化', () => {
  const dflt = pure.parsePipelineSteps('resize,1024,fit\nconvert,webp,80');
  assert.equal(dflt.ok, true);
  assert.equal(dflt.steps.length, 2);
  assert.equal(dflt.steps[0].op, 'resize');
  assert.equal(dflt.steps[0].width, '1024');
  assert.equal(dflt.steps[0].mode, 'fit');
  assert.equal(dflt.steps[1].op, 'convert');
  assert.equal(dflt.steps[1].format, 'webp');
  assert.equal(dflt.steps[1].quality, '80');
  assert.equal(pure.serializePipelineSteps(dflt.steps), 'resize,1024\nconvert,webp,80');

  assert.deepEqual([...pure.PIPELINE_STEP_OPS].sort(), ['compress', 'convert', 'crop', 'flipH', 'flipV', 'resize', 'rotate', 'stripMeta', 'watermark'].sort());
  assert.equal(pure.PIPELINE_STEP_OPS.includes('annotate'), false, '标注打码不在文本语法支持范围内');

  const src = [
    '# 注释行忽略',
    'resize,800,600,fill',
    'resize,50%',
    'crop,10,0,20,0',
    'rotate,180',
    'flipH',
    'flipV',
    'watermark,样例,bottom-right,0.5,24,#ffffff',
    'compress,300KB,80',
    'convert,png,90',
    'stripMeta',
  ].join('\n');
  const r = pure.parsePipelineSteps(src);
  assert.equal(r.ok, true);
  assert.equal(r.steps.length, 10);
  assert.equal(r.steps[5].op, 'flipV');
  assert.equal(r.steps[6].text, '样例');
  assert.equal(r.steps[6].color, '#ffffff');
  assert.equal(r.steps[7].targetBytes, '300KB');
  assert.equal(r.steps[1].percent, '50');
  assert.equal(r.steps[1].mode, 'percent');

  const out = pure.serializePipelineSteps(r.steps);
  const again = pure.parsePipelineSteps(out);
  assert.equal(again.ok, true);
  assert.deepEqual(again.steps, r.steps, '序列化后再解析应得到同样的步骤结构');
  assert.ok(out.includes('resize,800,600,fill'));
  assert.ok(out.includes('compress,300KB,80'));
  assert.ok(out.includes('watermark,样例,bottom-right,0.5,24,#ffffff'));

  // resize 只有宽度时：resize,800,fit → resize,800（core 默认 fit）
  const w = pure.parsePipelineSteps('resize,800,fit');
  assert.equal(w.ok, true);
  assert.equal(pure.serializePipelineSteps(w.steps), 'resize,800');
  assert.equal(pure.serializePipelineSteps([{ op: 'resize', width: '', height: '600', mode: 'fit', allowEnlarge: false }]), 'resize', '没有宽度时不输出孤立高度（文本语法要求宽度在前）');
});

test('步骤构建器：中文逗号也认；非法行/ annotate / 空文本返回 ok:false 与行号（原文不丢）', () => {
  const c = pure.parsePipelineSteps('resize，640，fit');
  assert.equal(c.ok, true);
  assert.equal(c.steps[0].width, '640');
  assert.equal(c.steps[0].mode, 'fit');

  const raw = 'resize,800\nannotate,rect,0,0,10,10,#000000\nconvert,webp';
  const bad = pure.parsePipelineSteps(raw);
  assert.equal(bad.ok, false);
  assert.equal(bad.line, 2);
  assert.equal(bad.error.startsWith('op:'), true);
  assert.equal(bad.steps.length, 0);

  const empty = pure.parsePipelineSteps('');
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty');
  assert.equal(pure.parsePipelineSteps('# 只有注释').ok, false);

  const badResize = pure.parsePipelineSteps('resize,800,weird');
  assert.equal(badResize.ok, false);
  assert.equal(badResize.line, 1);

  // 解析失败时渲染层只显示提示与切回高级模式，不写回 steps（不覆盖原文本）
  const panel = sliceBetween('function renderPipelinePanel()', 'function pipelineFieldChanged(');
  assert.ok(panel.includes('pipe-parse-error'), '解析失败应有提示');
  assert.ok(panel.includes('data-act="pipeline-advanced"'), '解析失败应提供切回高级模式');
  const fieldChanged = sliceBetween('function pipelineFieldChanged(', 'function pipelineMutate(');
  assert.ok(fieldChanged.includes('if (!parsed.ok) return;'), '解析失败时直接返回');
  assert.ok(fieldChanged.indexOf('if (!parsed.ok) return;') < fieldChanged.indexOf('ts.options.steps = text;'), '解析失败分支不覆盖原文');
});

test('步骤构建器：序列化文本能被 core multiStepImages 实际执行（resize/rotate/convert/stripMeta）', async () => {
  const img = path.join(TMP, 'pipe-src.png');
  const outDir = path.join(TMP, 'pipe-out');
  fs.mkdirSync(outDir, { recursive: true });
  await sharp({ create: { width: 120, height: 80, channels: 3, background: '#336699' } }).png().toFile(img);
  const parsed = pure.parsePipelineSteps('resize,60\nrotate,90\nconvert,webp,80\nstripMeta');
  assert.equal(parsed.ok, true);
  const steps = pure.serializePipelineSteps(parsed.steps);
  const r = await MediaExtra.multiStepImages([img], { outDir, steps });
  assert.equal(r.ok, true);
  const item = (r.items || [])[0];
  assert.ok(item && item.ok, 'core 应成功处理构建器序列化出的 steps');
  assert.ok(fs.existsSync(item.output));
  const meta = await sharp(item.output).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 40, '120×80 → resize 宽 60 → 60×40 → rotate 90 → 40×60');
  assert.equal(meta.height, 60);
});

/* ---------------- 2) pdf-visual-organize 工作台 plan ---------------- */
test('工作台计划：按输入文件顺序拼接、排除已删除页、旋转归一；拆分映射到输出页序号且忽略末页', () => {
  const files = ['/a.pdf', '/b.pdf'];
  const items = {
    '/a.pdf': {
      pages: [
        { page: 2, rotate: 90, deleted: false, splitAfter: true },
        { page: 1, rotate: 0, deleted: true, splitAfter: false },
        { page: 3, rotate: 0, deleted: false, splitAfter: false },
      ],
    },
    '/b.pdf': { pages: [{ page: 1, rotate: 270, deleted: false, splitAfter: true }] },
  };
  const plan = pure.buildPdfPlanFromFiles(files, items);
  assert.deepEqual(plan.pages, [
    { source: 0, page: 2, rotate: 90 },
    { source: 0, page: 3, rotate: 0 },
    { source: 1, page: 1, rotate: 270 },
  ]);
  assert.deepEqual(plan.splits, [1], '第 1 个输出页后拆分；末页的拆分标记忽略');

  const rev = pure.buildPdfPlanFromFiles(['/b.pdf', '/a.pdf'], items);
  assert.deepEqual(rev.pages.map((p) => [p.source, p.page]), [[0, 1], [1, 2], [1, 3]]);
  assert.equal(rev.pages[0].rotate, 270);
  assert.deepEqual(rev.splits, [1, 2]);

  const empty = pure.buildPdfPlanFromFiles([], {});
  assert.deepEqual(empty, { pages: [], splits: [] });

  // 旋转归一（负数/超范围）
  const norm = pure.buildPdfPlanFromFiles(['/x.pdf'], { '/x.pdf': { pages: [{ page: 1, rotate: -90, deleted: false }, { page: 2, rotate: 450, deleted: false }] } });
  assert.deepEqual(norm.pages.map((p) => p.rotate), [270, 90]);
});

/* ---------------- 3) OCR 置信度 ---------------- */
test('OCR 置信度：0..1 小数与 0..100 百分数都能识别；平均<70 或逐行<60 提示低置信度', () => {
  assert.equal(pure.ocrConfidencePct(0.981), 98);
  assert.equal(pure.ocrConfidencePct(55.4), 55);
  assert.equal(pure.ocrConfidencePct(null), null);
  assert.equal(pure.ocrConfidencePct(''), null);

  const lowAvg = pure.ocrLowInfo({ confidenceAvg: 0.55, lines: [{ confidence: 0.9 }] });
  assert.equal(lowAvg.avg, 55);
  assert.equal(lowAvg.lowLines, 0);
  assert.equal(lowAvg.warn, true, '平均 55% < 70% 应提示');

  const lowLine = pure.ocrLowInfo({ confidenceAvg: 0.92, lines: [{ confidence: 0.95 }, { confidence: 0.5 }, { confidence: null }] });
  assert.equal(lowLine.avg, 92);
  assert.equal(lowLine.lowLines, 1, '0.5 记为一行低置信度；null 行（Windows OCR）不计');
  assert.equal(lowLine.warn, true);

  const fine = pure.ocrLowInfo({ confidenceAvg: 0.93, lines: [{ confidence: 0.9 }, { confidence: 0.88 }] });
  assert.equal(fine.warn, false);
  assert.equal(fine.lowLines, 0);

  const pctScale = pure.ocrLowInfo({ confidenceAvg: 58, segments: [{ conf: 45 }, { conf: 80 }] });
  assert.equal(pctScale.avg, 58);
  assert.equal(pctScale.lowLines, 1);
  assert.equal(pctScale.warn, true);

  const unknown = pure.ocrLowInfo({ confidenceAvg: null });
  assert.equal(unknown.avg, null);
  assert.equal(unknown.warn, false, '拿不到置信度时不提示');
  assert.deepEqual(pure.ocrLowInfo(null), { avg: null, lowLines: 0, warn: false });
});

/* ---------------- 4) 渲染层源码断言：7 项界面入口 / 事件 / IPC ---------------- */
test('渲染层源码：工作台 / 构建器 / 重命名预览 / OCR 校对 / 修复检查 / 设置模板入口齐全', () => {
  for (const fn of [
    'renderPdfWorkbenchPanel', 'renderWorkbenchBody', 'wbPageAction', 'wbMovePage', 'wbLoadItem', 'wbOnLoaded', 'wbWritePlan',
    'renderPipelinePanel', 'pipelineFieldChanged', 'pipelineMutate', 'runPipelinePreview', 'renderPipelinePreview',
    'renderRenamePanel', 'runRenamePreview', 'updateRenamePreviewDom', 'renderRenamePreviewInner',
    'openOcrProof', 'ocrProofBtnHtml', 'renderRepairPanel', 'runRepairCheck',
  ]) {
    assert.ok(new RegExp(`function ${fn}\\(`).test(APP), `缺少函数 ${fn}`);
  }
  for (const act of [
    'wb-tab', 'wb-reload', 'wb-retry', 'wb-up', 'wb-down', 'wb-first', 'wb-last', 'wb-rotate', 'wb-delete', 'wb-restore', 'wb-split',
    'pipeline-add', 'pipeline-up', 'pipeline-down', 'pipeline-remove', 'pipeline-preview', 'pipeline-advanced',
    'rename-undo', 'ocr-proof', 'repair-check', 'setting-output-name',
  ]) {
    assert.ok(APP.includes(`case '${act}'`), `事件处理缺少 ${act}`);
  }
  for (const ipc of ["'pdf-thumbs'", "'rename-preview'", "'rename-undo'", "'ocr-proof-read'", "'ocr-proof-save'", "'pdf-repair-pages'", "'pipeline-preview'"]) {
    assert.ok(APP.includes(ipc), `缺少 IPC 调用 ${ipc}`);
  }

  // 自定义面板挂载进选项面板；OCR 校对按钮挂在输出行
  assert.ok(APP.includes('tl.id === \'pdf-visual-organize\' ? renderPdfWorkbenchPanel() : \'\''));
  assert.ok(APP.includes('visualSteps ? renderPipelinePanel() : \'\''));
  assert.ok(APP.includes('tl.id === \'batch-rename\' ? renderRenamePanel() : \'\''));
  assert.ok(APP.includes('tl.id === \'pdf-repair\' ? renderRepairPanel() : \'\''));
  assert.ok(APP.includes('ocrProofBtnHtml(p, res)'));

  // 工作台：300 页上限 + 拖拽 + 实时写回 options.plan
  assert.ok(APP.includes('const WB_PAGE_LIMIT = 300;'));
  assert.ok(APP.includes('data-wb-page'));
  assert.ok(APP.includes('wbWritePlan(ts)'));
  assert.ok(APP.includes('ts.options.plan = text;'));
  assert.ok(/data-act="wb-split"/.test(APP));
  const wbAction = sliceBetween('function wbPageAction(', 'function wbMovePage(');
  assert.ok(wbAction.includes('wbWritePlan(ts)') && wbAction.includes('updateWorkbenchDom(ts)'), '工作台操作后局部更新，不整页重绘');

  // 构建器：参数字段实时写回 steps、解析失败不覆盖、切回高级、预览
  assert.ok(APP.includes('data-input="pipe-field"'));
  assert.ok(APP.includes('data-change="pipe-field"'));
  assert.ok(APP.includes('data-act="pipeline-advanced"'));
  assert.ok(APP.includes('data-testid="pipe-preview-result"'));
  assert.ok(APP.includes('data-testid="pipe-preview-error"'));
  assert.ok(APP.includes('pipelineMode(ts) === \'visual\''));
  assert.ok(APP.includes('(tl.options || []).filter((o) => !(visualSteps && o.key === \'steps\'))'), 'visual 模式隐藏原 textarea，advanced 显示原 textarea');
  // 预览防抖 420ms；按钮立即（30ms）；失败只置 error 不动 steps
  assert.ok(APP.includes('runPipelinePreview(ts); }, wait != null ? wait : 420);'));
  assert.ok(APP.includes("schedulePipelinePreview(state.tool, true, 30)"));
  const runPv = sliceBetween('async function runPipelinePreview(', 'function renderPipelinePanel(');
  assert.ok(!/ts\.options\.steps\s*=/.test(runPv), '预览失败不得清空/改写原步骤');

  // 重命名：pattern 输入实时（防抖 320ms）；失焦不整页重绘；撤销在结果区
  assert.ok(APP.includes('data-input="rename-pattern"'));
  assert.ok(APP.includes('runRenamePreview(); }, 320);'));
  const onInput = sliceBetween('function onInput(e)', 'function isTypingTarget(');
  assert.ok(onInput.includes("kind === 'rename-pattern'"));
  assert.ok(!/scheduleRender\(\)/.test(onInput.slice(onInput.indexOf("kind === 'rename-pattern'"), onInput.indexOf("} else if (kind === 'pipe-field')"))), '输入 pattern 时不整页重绘');
  assert.ok(APP.includes('data-testid="rename-undo-result"'));
  assert.ok(APP.includes('data-testid="rename-undo"'));
  assert.ok(APP.includes("call('rename-preview', { files, options })"));
  assert.ok(APP.includes("call('rename-undo', {})"));

  // OCR：只对 .txt/.docx 输出给校对按钮；模态有保存/取消；低置信度提示
  assert.ok(APP.includes("if (ext !== '.txt' && ext !== '.docx') return '';"));
  assert.ok(APP.includes('data-act="ocr-proof"'));
  assert.ok(APP.includes("id: 'ocr-proof-cancel'"));
  assert.ok(APP.includes("id: 'ocr-proof-save'"));
  assert.ok(APP.includes('data-testid="ocr-confidence-tip"'));
  assert.ok(APP.includes("call('ocr-proof-read', { path })"));
  assert.ok(APP.includes("call('ocr-proof-save', { path, text: val })"));

  // pdf-repair：只由按钮触发（不在文件变更/打开工具时自动调用 pdf-repair-pages）
  assert.ok(APP.includes('data-act="repair-check"'));
  assert.ok(APP.includes('data-testid="repair-row"'));
  const callSites = APP.split("call('pdf-repair-pages'");
  assert.equal(callSites.length - 1, 1, 'pdf-repair-pages 只应在 runRepairCheck 里调用一次');
  const openTail = sliceBetween('function openTool(id, opts = {})', 'function openEditor(');
  assert.ok(openTail.includes("tool.id === 'pdf-repair'") && !openTail.includes('pdf-repair-pages'));
  const afterTail = sliceBetween('async function afterToolFilesChanged(', 'async function addPathsToTool(');
  assert.ok(afterTail.includes("tl.id === 'pdf-repair'") && !afterTail.includes('pdf-repair-pages'));

  // 设置 → 通用：输出命名模板输入 + 沿用 saveSetting
  assert.ok(APP.includes('data-testid="setting-output-name"'));
  assert.ok(APP.includes('data-change="setting-output-name"'));
  assert.ok(APP.includes('id="settingOutputName"'));
  assert.ok(APP.includes("saveSetting({ outputNameTemplate: raw })"));
  assert.ok(APP.includes('placeholder="{name}-{date}-{index}"'), '命名模板输入应提示可用变量');
  assert.ok(APP.includes('s.outputNameTemplate || \'\''));

  // 工具总数动态：i18n 用 {n}，app.js 传 state.tools.length
  assert.ok(APP.includes("t('wb.allToolsCount', { n: state.tools.length })"));

  // 样式：新组件类存在
  for (const cls of ['.wb-panel', '.wb-tabs', '.wb-grid', '.wb-page', '.wb-btn', '.pipe-panel', '.pipe-step', '.pipe-field', '.pipe-preview-box', '.rename-list', '.rename-row', '.ocr-proof-text', '.repair-panel', '.repair-list', '.repair-row']) {
    assert.ok(CSS.includes(cls), `styles.css 缺少 ${cls}`);
  }
});

/* ---------------- 5) 搜索：12 个新工具中英文关键词 ---------------- */
const NEW_TOOL_IDS = ['pdf-to-markdown', 'pdf-bookmarks', 'zip-tool', 'pdf-fill-batch', 'pdf-visual-organize', 'file-duplicates', 'qr-code', 'image-ico', 'image-effects', 'office-to-image', 'office-to-text', 'file-organize'];
function loadSearchApi() {
  const uniq = (arr) => { const out = []; const seen = new Set(); for (const x of arr || []) { if (x == null) continue; const k = String(x); if (seen.has(k)) continue; seen.add(k); out.push(x); } return out; };
  const l10n = (o, l, f) => { if (!o) return f || ''; if (typeof o === 'string') return o; return o[l] || o[l === 'en-US' ? 'en' : 'zh'] || o.zh || o.en || f || ''; };
  const catById = (id) => CATEGORIES.find((c) => c.id === id) || null;
  const catName = (c) => l10n(c && c.name, 'zh-CN');
  const toolById = (id) => TOOLS.find((t) => t.id === id) || null;
  const catTools = (id) => TOOLS.filter((t) => t.cat === id);
  const toolName = (tl) => l10n(tl && tl.name, 'zh-CN') || (tl && tl.id) || '';
  const toolDesc = (tl) => l10n(tl && tl.desc, 'zh-CN') || '';
  const historySort = (l) => (l || []).slice();
  const state = { tools: TOOLS, categories: CATEGORIES, history: [], presetMeta: { defaults: {}, pins: [] } };
  const fakeT = (k, vars) => (vars && vars.n !== undefined ? `${k}:${vars.n}` : k);
  const searchCode = sliceBetween('/* ---------- 搜索：工具页与 ⌘K', 'function toolCardsHtml');
  const paletteCode = sliceBetween('function recentToolIds()', 'function renderPalette()');
  return new Function(
    'uniq', 'l10n', 'catName', 'catById', 'state', 'toolById', 'catTools', 'toolName', 'toolDesc', 'historySort', 't',
    `${searchCode}\n${paletteCode}\nreturn { toolMatches, SEARCH_ALIASES };`,
  )(uniq, l10n, catName, catById, state, toolById, catTools, toolName, toolDesc, historySort, fakeT);
}
const searchApi = loadSearchApi();

test('搜索关键词：12 个新工具都有 zh/en 别名，常见中英文搜索都能命中', () => {
  for (const id of NEW_TOOL_IDS) {
    const alias = searchApi.SEARCH_ALIASES[id];
    assert.ok(Array.isArray(alias) && alias.length >= 2, `新工具 ${id} 缺少搜索关键词`);
    assert.ok(alias.some((x) => /[\u3400-\u9fff]/.test(String(x))), `${id} 缺少中文关键词`);
    assert.ok(alias.some((x) => /[a-z]/i.test(String(x))), `${id} 缺少英文关键词`);
  }
  const hits = (q) => TOOLS.filter((tl) => searchApi.toolMatches(tl, q)).map((tl) => tl.id);
  const expectHit = (q, id) => assert.ok(hits(q).includes(id), `搜索「${q}」应命中 ${id}（实际：${hits(q).join(',') || '无'}）`);
  expectHit('markdown', 'pdf-to-markdown');
  expectHit('转md', 'pdf-to-markdown');
  expectHit('书签', 'pdf-bookmarks');
  expectHit('bookmark', 'pdf-bookmarks');
  expectHit('zip', 'zip-tool');
  expectHit('解压', 'zip-tool');
  expectHit('unzip', 'zip-tool');
  expectHit('批量填表', 'pdf-fill-batch');
  expectHit('缩略图', 'pdf-visual-organize');
  expectHit('查重', 'file-duplicates');
  expectHit('duplicate', 'file-duplicates');
  expectHit('二维码', 'qr-code');
  expectHit('qrcode', 'qr-code');
  expectHit('ico', 'image-ico');
  expectHit('favicon', 'image-ico');
  expectHit('圆角', 'image-effects');
  expectHit('rounded', 'image-effects');
  expectHit('office转图片', 'office-to-image');
  expectHit('office转文本', 'office-to-text');
  expectHit('归类', 'file-organize');
  expectHit('organize', 'file-organize');
});

/* ---------------- 6) i18n 双语文案 ---------------- */
test('i18n：zh/en 成对非空，英文列不含中文；新增界面 key 齐全；app.js 静态 key 都能查到', () => {
  for (const [key, v] of Object.entries(STRINGS)) {
    assert.ok(Array.isArray(v) && v.length === 2 && v[0] && v[1], `文案 ${key} 缺少中文或英文`);
    assert.ok(!/[\u3400-\u9fff]/.test(String(v[1])), `英文文案 ${key} 含中文：${v[1]}`);
  }
  for (const prefix of ['org.', 'pipe.', 'rename.', 'ocr.', 'repair.', 'settings.outputName']) {
    assert.ok(Object.keys(STRINGS).some((k) => k.startsWith(prefix)), `缺少 ${prefix}* 文案组`);
  }
  for (const k of [
    'org.title', 'org.tooMany', 'org.splitShort', 'org.restore', 'pipe.title', 'pipe.parseError', 'pipe.previewFailed',
    'pipe.op.resize', 'pipe.op.flipH', 'pipe.op.stripMeta', 'pipe.mode.percent', 'pipe.field.heightHint',
    'rename.title', 'rename.summary', 'rename.undo', 'rename.undoDone',
    'ocr.proof', 'ocr.proofTitle', 'ocr.proofSave', 'ocr.lowBadge', 'ocr.lowAvg',
    'repair.check', 'repair.readable', 'repair.unreadable',
    'settings.outputName', 'settings.outputNameSaved', 'settings.outputNameCleared',
  ]) {
    assert.ok(STRINGS[k], `缺少界面文案 ${k}`);
  }
  // 工具计数动态化：文案用 {n}，由 app.js 传入工具总数
  assert.ok(String(STRINGS['wb.allToolsCount'][0]).includes('{n}') && String(STRINGS['wb.allToolsCount'][1]).includes('{n}'), '工具总数文案应为 {n} 占位');
  // app.js 里所有静态 t('...') key 都必须存在（动态拼接的 onboarding.stepN / xxx.opN 等以 '.' 结尾的除外）
  const used = new Set();
  for (const m of APP.matchAll(/\bt\('([A-Za-z][A-Za-z0-9_.]*)'/g)) used.add(m[1]);
  const missing = [...used].filter((k) => !k.endsWith('.') && k !== 'onboarding.step' && !Object.prototype.hasOwnProperty.call(STRINGS, k));
  assert.deepEqual(missing, [], `app.js 引用了不存在的文案：${missing.join(', ')}`);
});
