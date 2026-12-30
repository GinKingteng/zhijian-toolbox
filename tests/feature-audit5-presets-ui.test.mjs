// 1.2.2 开发包 C（预设导出/导入）接线契约测试。
// 纯静态/契约类：不启动 Electron，只校验 main/app/i18n 的接线与文案成对。
// 覆盖：
//   AP5-UI-01 main.mjs：preset-export / preset-import 两个 action 的 dialog、文件读写、大小检查、返回结构与错误映射；
//   AP5-UI-02 app.js：预设页工具栏导出/导入按钮（data-act/data-testid）、分发 case、导出成功 toast/取消静默、
//              导入成功更新 state.presets + prunePresetMeta + savePresetMeta + 重渲染 + 汇总 toast + 跳过原因模态；
//              新函数不含硬编码中文；
//   AP5-UI-03 i18n.js：新 key 与复用 key 中英成对、占位符一致、t() 渲染数量；err.PRESET_IMPORT_INVALID 存在且不重复；
//   AP5-UI-04 核心与 UI 对齐：核心的 5 种 rejected.reason 全被 app.js 映射；main 导入 PRESET_IMPORT_MAX_BYTES。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRINGS, makeT } from '../src/renderer/i18n.js';
import { toUserError, UserError } from '../src/core/errors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.mjs'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
const i18nSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n.js'), 'utf8');
const presetsSrc = fs.readFileSync(path.join(ROOT, 'src/core/presets.mjs'), 'utf8');

function actionBlock(src, name) {
  const marker = `action === '${name}'`;
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `main.mjs 应有 ${marker}`);
  const rest = src.slice(start + marker.length);
  const next = rest.indexOf("if (action === '");
  return src.slice(start, next >= 0 ? start + marker.length + next : src.length);
}

function between(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `未找到 ${startMarker}`);
  const e = src.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, `未找到 ${endMarker}`);
  return src.slice(s, e);
}

function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

const CJK = /[\u3400-\u9fff]/;

// ───────────────────────── AP5-UI-01 main.mjs ─────────────────────────

test('AP5-UI-01 main.mjs：preset-export / preset-import 两个 action（dialog、UTF-8 文件读写、1MB 检查、返回结构、错误映射）', () => {
  assert.equal(mainSrc.includes("import { createPresets, PRESET_IMPORT_MAX_BYTES } from '../src/core/presets.mjs';"), true, 'main 应导入 PRESET_IMPORT_MAX_BYTES');

  const exp = actionBlock(mainSrc, 'preset-export');
  assert.ok(exp.includes('presets.exportJson()'), '导出应调 presets.exportJson()');
  assert.ok(exp.includes('dialog.showSaveDialog(mainWindow || undefined'), '导出应弹保存对话框');
  assert.ok(exp.includes('zhijian-presets-${stamp}.json'), '默认文件名应为 zhijian-presets-YYYYMMDD.json 模式');
  assert.ok(exp.includes("extensions: ['json']"), '保存对话框应有 JSON filter');
  assert.ok(exp.includes('canceled: true'), '取消应返回 canceled:true');
  assert.ok(/canceled:\s*false,\s*path:\s*file,\s*count/.test(exp), '成功应返回 { canceled:false, path, count }');
  assert.ok(exp.includes("fsp.writeFile(file, text, 'utf8')"), '应写 UTF-8 文件');
  assert.equal(exp.includes('presets.save('), false, '导出不应改预设存储');
  assert.equal(exp.includes('presets.remove('), false, '导出不应改预设存储');

  const imp = actionBlock(mainSrc, 'preset-import');
  assert.ok(imp.includes('dialog.showOpenDialog(mainWindow || undefined'), '导入应弹打开对话框');
  assert.ok(imp.includes("properties: ['openFile']"), '打开对话框应选文件');
  assert.ok(imp.includes("extensions: ['json']"), '打开对话框应有 JSON filter');
  assert.ok(imp.includes('fsp.stat(file)'), '导入应先 stat');
  assert.ok(imp.includes('st.size > PRESET_IMPORT_MAX_BYTES'), '应检查文件 >1MB');
  assert.ok(imp.includes("new UserError('PRESET_IMPORT_INVALID'"), '文件过大应抛 PRESET_IMPORT_INVALID');
  assert.ok(imp.includes("fsp.readFile(file, 'utf8')"), '应按 UTF-8 读文件');
  assert.ok(imp.includes('presets.importJson(text)'), '应调 presets.importJson(text)');
  assert.ok(imp.includes('canceled: true'), '取消应返回 canceled:true');
  assert.ok(imp.includes('canceled: false, ...result'), '成功应返回 { canceled:false, ...结果 }');
  assert.equal(imp.includes('presets.save('), false, '导入通过 importJson 落盘，不直接 save');
  assert.equal(imp.includes('presets.remove('), false, '导入不应删预设');

  // 既有 IPC 错误映射：catch 里 toUserError 原样保留 UserError 的 code，渲染层才能按 code 本地化。
  assert.ok(mainSrc.includes('const u = toUserError(err);'), 'main 应使用 toUserError');
  assert.ok(mainSrc.includes('code: u.code || \'ERROR\''), 'main 应把 code 传回渲染层');
  const mapped = toUserError(new UserError('PRESET_IMPORT_INVALID', 'x'));
  assert.equal(mapped.code, 'PRESET_IMPORT_INVALID', 'PRESET_IMPORT_INVALID 必须原样传回');
  assert.equal(mapped.message, 'x');
});

// ───────────────────────── AP5-UI-02 app.js ─────────────────────────

test('AP5-UI-02 app.js：预设页按钮 + 分发 + 导出/导入处理（更新状态、prune/save meta、重渲染、汇总 toast、跳过原因模态）；新函数无硬编码中文', () => {
  const page = between(appSrc, 'function renderPresetsPage() {', 'function usePreset(id) {');
  assert.ok(page.includes('class="preset-toolbar"'), '按钮应在 .preset-toolbar 内');
  assert.ok(page.includes('data-act="preset-export"') && page.includes('data-testid="preset-export"'), '应有导出按钮（data-act + data-testid）');
  assert.ok(page.includes('data-act="preset-import"') && page.includes('data-testid="preset-import"'), '应有导入按钮（data-act + data-testid）');
  assert.ok(page.includes("t('presets.export')"), '导出按钮文案应走 i18n');
  assert.ok(page.includes("t('presets.import')"), '导入按钮文案应走 i18n');

  assert.ok(appSrc.includes("case 'preset-export': await exportPresets(); break;"), 'data-act 分发应有 preset-export');
  assert.ok(appSrc.includes("case 'preset-import': await importPresets(); break;"), 'data-act 分发应有 preset-import');

  const exportFn = between(appSrc, 'async function exportPresets() {', 'function importSkipReasonText(item) {');
  const exportCode = stripComments(exportFn);
  assert.ok(exportCode.includes("call('preset-export')"), '导出应调 IPC preset-export');
  assert.ok(exportCode.includes('if (!r || r.canceled) return'), '取消应静默返回');
  assert.ok(exportCode.includes("toast(t('presets.exported', { n: Number(r.count) || 0 }))"), '导出成功应按 count 弹 toast');
  assert.ok(exportCode.includes('catch (err) { toast(errMsg(err)); }'), '导出错误应 toast 错误码文案');

  const skipFn = between(appSrc, 'function importSkipReasonText(item) {', 'function showImportReport(rejected) {');
  const skipCode = stripComments(skipFn);
  for (const reason of ['not-object', 'missing-name', 'unknown-tool', 'bad-options', 'limit']) {
    assert.ok(skipCode.includes(`'${reason}'`), `跳过的 reason 应映射 ${reason}`);
  }
  assert.ok(skipCode.includes("'presets.importSkip.'"), '跳过原因应走 i18n key 前缀');

  const reportFn = between(appSrc, 'function showImportReport(rejected) {', 'async function importPresets() {');
  const reportCode = stripComments(reportFn);
  assert.ok(reportCode.includes('openModal('), '跳过原因应可见（模态）');
  assert.ok(reportCode.includes("t('presets.importWarningsTitle', { n: rejected.length })"), '模态标题应含跳过数量');
  assert.ok(reportCode.includes('importSkipReasonText'), '模态应逐条列原因');
  assert.ok(reportCode.includes("t('presets.importSkipMore'"), '超过显示上限应有“还有 N 条”提示');
  assert.ok(reportCode.includes('closeModal()'), '模态应可关闭');

  const importFn = between(appSrc, 'async function importPresets() {', 'async function savePreset() {');
  const importCode = stripComments(importFn);
  assert.ok(importCode.includes("call('preset-import')"), '导入应调 IPC preset-import');
  assert.ok(importCode.includes('if (!r || r.canceled) return'), '取消应静默返回');
  assert.ok(importCode.includes('state.presets = Array.isArray(r.presets) ? r.presets : state.presets'), '导入成功应更新 state.presets');
  assert.ok(importCode.includes('prunePresetMeta();'), '导入成功应清理失效 presetMeta');
  assert.ok(importCode.includes('savePresetMeta();'), '导入成功应保存 presetMeta');
  assert.ok(importCode.includes('scheduleRender();'), '导入成功应重渲染');
  assert.ok(importCode.includes("t('presets.importResult', { n: imported, m: skipped })"), '有跳过时 toast 汇总 imported/skipped');
  assert.ok(importCode.includes("t('presets.imported', { n: imported })"), '无跳过时用 imported 文案（含数量）');
  assert.ok(importCode.includes('showImportReport(r.rejected)'), '有 rejected 时应展示跳过原因');
  assert.ok(importCode.includes('catch (err) { toast(errMsg(err)); }'), '导入错误应 toast 错误码文案');

  // 文案必须走 i18n：新增的 4 个函数（去注释后）不得出现中文硬编码。
  for (const [name, code] of [['exportPresets', exportCode], ['importSkipReasonText', skipCode], ['showImportReport', reportCode], ['importPresets', importCode]]) {
    assert.equal(CJK.test(code), false, `${name} 不应含硬编码中文（文案走 t()）`);
  }
});

// ───────────────────────── AP5-UI-03 i18n ─────────────────────────

const NEW_KEYS = [
  'presets.exportCanceled',
  'presets.importCanceled',
  'presets.importResult',
  'presets.importWarningsTitle',
  'presets.importWarningsDesc',
  'presets.importSkipMore',
  'presets.importSkip.notObject',
  'presets.importSkip.missingName',
  'presets.importSkip.unknownTool',
  'presets.importSkip.badOptions',
  'presets.importSkip.limit',
  'presets.importSkip.generic',
];
const REUSED_KEYS = ['presets.export', 'presets.import', 'presets.exported', 'presets.imported', 'err.PRESET_IMPORT_INVALID'];

test('AP5-UI-03 i18n：新 key 与复用 key 中英成对、占位符一致、t() 渲染含数量；err.PRESET_IMPORT_INVALID 存在且只出现一次', () => {
  for (const key of [...NEW_KEYS, ...REUSED_KEYS]) {
    const v = STRINGS[key];
    assert.ok(Array.isArray(v) && v.length === 2, `${key} 应为 [zh, en]`);
    assert.ok(typeof v[0] === 'string' && v[0].trim().length > 0, `${key} 中文不能为空`);
    assert.ok(typeof v[1] === 'string' && v[1].trim().length > 0, `${key} 英文不能为空`);
    assert.notEqual(v[0], v[1], `${key} 中英文不应相同`);
    assert.match(v[0], CJK, `${key} 中文应含中文`);
    assert.equal(CJK.test(v[1]), false, `${key} 英文不应含中文`);
    const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join(',');
    assert.equal(placeholders(v[0]), placeholders(v[1]), `${key} 中英文占位符应一致`);
    const occurrences = i18nSrc.split(`'${key}':`).length - 1;
    assert.equal(occurrences, 1, `${key} 在 i18n.js 中应恰好定义一次（出现 ${occurrences} 次）`);
  }

  const zh = makeT('zh-CN');
  const en = makeT('en-US');
  assert.equal(zh('presets.export'), '导出预设');
  assert.equal(en('presets.export'), 'Export presets');
  assert.equal(zh('presets.import'), '导入预设');
  assert.equal(en('presets.import'), 'Import presets');
  assert.equal(zh('presets.exported', { n: 3 }), '已导出 3 个预设');
  assert.equal(en('presets.exported', { n: 3 }), 'Exported 3 preset(s)');
  assert.equal(zh('presets.imported', { n: 2 }), '已导入 2 个预设');
  assert.equal(en('presets.imported', { n: 2 }), 'Imported 2 preset(s)');
  assert.equal(zh('presets.importResult', { n: 2, m: 1 }), '已导入 2 个预设，跳过 1 个');
  assert.equal(en('presets.importResult', { n: 2, m: 1 }), 'Imported 2 preset(s), skipped 1');
  assert.equal(zh('presets.importWarningsTitle', { n: 3 }), '有 3 个预设未导入');
  assert.equal(en('presets.importWarningsTitle', { n: 3 }), '3 preset(s) were not imported');
  assert.match(zh('presets.importSkip.unknownTool', { n: 4 }), /第 4 条/);
  assert.match(en('presets.importSkip.unknownTool', { n: 4 }), /Entry 4/);
  // 缺 key 时 t() 会原样返回 key：确保上面每条都真的命中了文案。
  for (const key of [...NEW_KEYS, ...REUSED_KEYS]) {
    assert.notEqual(zh(key), key, `${key} 中文应命中文案`);
    assert.notEqual(en(key), key, `${key} 英文应命中文案`);
  }
  assert.ok('err.PRESET_IMPORT_INVALID' in STRINGS, 'err.PRESET_IMPORT_INVALID 应存在（A 包已加，不重复加）');
});

// ───────────────────────── AP5-UI-04 核心与 UI 对齐 ─────────────────────────

test('AP5-UI-04 核心 rejected.reason 5 种全部被 app.js 映射；main 导出常量来自核心', () => {
  for (const reason of ['not-object', 'missing-name', 'unknown-tool', 'bad-options', 'limit']) {
    assert.ok(presetsSrc.includes(`'${reason}'`), `核心 presets.mjs 应产出 reason ${reason}`);
  }
  const skipFn = stripComments(between(appSrc, 'function importSkipReasonText(item) {', 'function showImportReport(rejected) {'));
  for (const reason of ['not-object', 'missing-name', 'unknown-tool', 'bad-options', 'limit']) {
    assert.ok(skipFn.includes(`'${reason}'`), `app.js 应映射核心 reason ${reason}`);
  }
  assert.ok(appSrc.includes("showImportReport(r.rejected)"), 'app.js 应把 rejected 交给可见报告');
});
