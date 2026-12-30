// 指间轻转 1.2.2 开发包 A 回归（不启动 Electron）：
// 1) normalizeResult 统一结果协议（outputs/failed/notes 向后兼容 + warnings/skipped/summary）
// 2) 主进程 runTool 返回 summary/warnings；image-to-pdf 白名单透传 pageNumberFormat
// 3) 渲染层统一摘要条（data-testid="result-summary"）、warnings 可见且不与 notes 重复
// 4) 高风险默认安全确认 dangerousRunInfo 的判定矩阵与 enqueueRun 先确认后入队接线
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeResult } from '../src/core/run-utils.mjs';
import { STRINGS } from '../src/renderer/i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 统一换行，避免 Windows 检出 CRLF 时含 \n 的切片标记找不到（CI 平台差异）。
const APP = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8').replace(/\r\n/g, '\n');
const MAIN = fs.readFileSync(path.join(ROOT, 'electron/main.mjs'), 'utf8').replace(/\r\n/g, '\n');

function sliceBetween(src, start, end) {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `缺少区段：${start} → ${end}`);
  return src.slice(a, b);
}

/** 从 app.js 抽取 S8-UI-PURE 区段，只返回本测试需要的纯函数。 */
function loadPure(names) {
  const code = sliceBetween(APP, '/* ==== S8-UI-PURE-BEGIN ====', '/* ==== S8-UI-PURE-END ==== */');
  return new Function(`${code}\nreturn { ${names.join(', ')} };`)();
}
const pure = loadPure(['resultSummaryOf', 'dangerousRunInfo']);

/* ======================= 1) normalizeResult 统一结果协议 ======================= */

test('normalizeResult：items 混合成功/失败/跳过，warnings 取原始条目，notes 仍为 warnings+notes 合并', () => {
  const r = normalizeResult({
    items: [
      { output: '/a/1.png' },
      { ok: false, output: '/a/bad.png', error: 'x' },
      { ok: false, skipped: true, output: '/a/skip.png' },
      { output: '/a/2.png', ok: true },
    ],
    failed: 1,
    warnings: ['w1', '', '   ', null, undefined, { code: 'W', message: 'w2' }],
    notes: ['n1', null],
  });
  // 原有语义不变：失败/跳过项即便带 output 也不进 outputs
  assert.deepEqual(r.outputs, ['/a/1.png', '/a/2.png']);
  assert.equal(r.failed, 1);
  // warnings 只收 r.warnings 的非空原始条目
  assert.deepEqual(r.warnings, ['w1', { code: 'W', message: 'w2' }]);
  // notes 仍保持 warnings+notes 合并语义
  assert.deepEqual(r.notes, ['w1', { code: 'W', message: 'w2' }, 'n1']);
  assert.equal(r.skipped, 1);
  assert.deepEqual(r.summary, { total: 4, succeeded: 2, failed: 1, skipped: 1, warnings: 2 });
});

test('normalizeResult：files / images 数组形状同样统计；多个数组只取第一个非空数组，不重复计', () => {
  const f = normalizeResult({
    files: [{ output: '/o/a.pdf', ok: true }, { output: '/o/b.pdf', ok: false, error: 'bad' }, { ok: false, skipped: true, output: '/o/c.pdf' }],
  });
  assert.equal(f.failed, 1);
  assert.equal(f.skipped, 1);
  assert.deepEqual(f.outputs, ['/o/a.pdf']);
  assert.deepEqual(f.summary, { total: 3, succeeded: 1, failed: 1, skipped: 1, warnings: 0 });

  const im = normalizeResult({ images: [{ output: '/o/1.png' }, { output: '/o/2.png' }, { ok: false, skipped: true }] });
  assert.equal(im.failed, 0);
  assert.equal(im.skipped, 1);
  assert.deepEqual(im.summary, { total: 3, succeeded: 2, failed: 0, skipped: 1, warnings: 0 });

  // items 非空时成功/失败/跳过只按第一个非空数组统计；但顶层 failed 保留既有语义（统计所有数组里 ok:false 且非 skipped 的项），
  // summary.total 至少覆盖 failed+skipped，避免出现「失败 3 > 总数 1」的自相矛盾（复核修复）。
  const multi = normalizeResult({
    items: [{ ok: true }],
    files: [{ ok: false }, { ok: false }],
    images: [{ ok: false }],
  });
  // summary 的成功/失败/跳过只按第一个非空数组（与总数同口径）；顶层 failed 仍是所有数组的失败汇总，不注入 summary。
  assert.deepEqual(multi.summary, { total: 1, succeeded: 1, failed: 0, skipped: 0, warnings: 0 });
  assert.equal(multi.failed, 3);

  // items 为空数组时跳过它，取下一个非空数组
  const next = normalizeResult({ items: [], files: [{ ok: false }, { ok: true }], images: [{ ok: false }] });
  assert.deepEqual(next.summary, { total: 2, succeeded: 1, failed: 1, skipped: 0, warnings: 0 });
});

test('normalizeResult：无可用数组时按 total/count/outputs.length/failed 一致回退（total = succeeded + failed + skipped）', () => {
  const single = normalizeResult({ output: '/o/x.pdf' });
  assert.deepEqual(single.summary, { total: 1, succeeded: 1, failed: 0, skipped: 0, warnings: 0 });

  const explicitTotal = normalizeResult({ total: 5, outputs: ['a', 'b'], failed: 1 });
  assert.deepEqual(explicitTotal.summary, { total: 5, succeeded: 4, failed: 1, skipped: 0, warnings: 0 });

  const countOnly = normalizeResult({ count: 4, failedCount: 1, outputs: ['a'] });
  assert.deepEqual(countOnly.summary, { total: 4, succeeded: 3, failed: 1, skipped: 0, warnings: 0 });

  const fromOutputs = normalizeResult({ outputs: ['a', 'b', 'c'], failed: 1 });
  assert.deepEqual(fromOutputs.summary, { total: 4, succeeded: 3, failed: 1, skipped: 0, warnings: 0 });

  const withSkipped = normalizeResult({ outputs: ['a'], skipped: 2, failed: 1 });
  assert.equal(withSkipped.skipped, 2);
  assert.deepEqual(withSkipped.summary, { total: 4, succeeded: 1, failed: 1, skipped: 2, warnings: 0 });

  // 显式 total 小于 failed+skipped 时以计数为准，succeeded 不会为负
  const clamped = normalizeResult({ total: 1, failed: 2, skipped: 1 });
  assert.deepEqual(clamped.summary, { total: 3, succeeded: 0, failed: 2, skipped: 1, warnings: 0 });

  // notes 不计入 warnings
  const notesOnly = normalizeResult({ notes: ['n1', 'n2'] });
  assert.equal(notesOnly.summary.warnings, 0);
  assert.equal(notesOnly.notes.length, 2);
});

test('normalizeResult：单输出、全部失败、取消/空结果', () => {
  const allFailed = normalizeResult({ items: [{ ok: false, error: 'e1' }, { ok: false, error: 'e2' }] });
  assert.equal(allFailed.outputs.length, 0);
  assert.deepEqual(allFailed.summary, { total: 2, succeeded: 0, failed: 2, skipped: 0, warnings: 0 });

  const failedOnly = normalizeResult({ failed: 3, warnings: ['w'] });
  assert.deepEqual(failedOnly.summary, { total: 3, succeeded: 0, failed: 3, skipped: 0, warnings: 1 });

  const empty = normalizeResult(null);
  assert.deepEqual(empty, {
    outputs: [], failed: 0, notes: [], warnings: [], skipped: 0,
    summary: { total: 0, succeeded: 0, failed: 0, skipped: 0, warnings: 0 },
  });

  const cancelled = normalizeResult({ cancelled: true, outputs: [], items: [] });
  assert.deepEqual(cancelled.summary, { total: 0, succeeded: 0, failed: 0, skipped: 0, warnings: 0 });

  // 所有 summary 字段都是非负整数
  for (const r of [allFailed, failedOnly, empty, cancelled]) {
    for (const v of Object.values(r.summary)) assert.ok(Number.isInteger(v) && v >= 0);
  }
});

/* ======================= 2) 主进程接线 ======================= */

test('主进程 runTool：normalizeResult 解构 warnings/summary，成功返回对象带 summary 与 warnings，notes 保留', () => {
  assert.ok(
    MAIN.includes('let { outputs, failed, notes, warnings, summary } = normalizeResult(result);'),
    'runTool 需从 normalizeResult 解构 warnings/summary',
  );
  const ret = sliceBetween(MAIN, "  const resultObj = result && typeof result === 'object' ? result : {};", '\n}\n\n// ');
  assert.ok(ret.includes('ok: true'));
  assert.ok(ret.includes('historyItem: hist'));
  assert.ok(ret.includes('notes'));
  assert.ok(ret.includes('status'));
  assert.ok(/\bwarnings\b/.test(ret), '成功返回对象需带 warnings');
  assert.ok(/\bsummary\b/.test(ret), '成功返回对象需带 summary');
  // 历史记录字段不因本次改动改变：历史仍由 buildHistoryRecord 生成，summary/warnings 不写进历史记录入参
  const histBlock = sliceBetween(
    MAIN,
    "  sendProgress(runState, { taskKey: runState.taskKey, tool: toolId, total, current: total, file: '', stage: 'done' });",
    "  const resultObj = result && typeof result === 'object' ? result : {};",
  );
  assert.ok(histBlock.includes('history.add(buildHistoryRecord({ toolId, files, outputs, failed, outDir, durationMs: Date.now() - startedAt, status, options: mediaExtra.historyOptionsFor(toolId, options) }))'));
  assert.ok(!/summary|warnings/.test(histBlock), '历史记录入参不新增 summary/warnings 字段');
});

test('主进程 callCore：image-to-pdf 只透传白名单内的 pageNumberFormat，缺省/非法回退 n', () => {
  const branch = sliceBetween(MAIN, "    case 'image-to-pdf': {", "    case 'image-info':");
  assert.ok(branch.includes("['n', 'n/N', 'zh', 'zhN', 'en'].includes(o.pageNumberFormat) ? o.pageNumberFormat : 'n'"), 'pageNumberFormat 白名单透传');
  assert.ok(/pageNumberFormat:\s*\[/.test(branch), '传给 imagesToPdf 的参数需含 pageNumberFormat');
  assert.ok(branch.includes("pageNumbers: o.pageNumbers === true"), '既有 pageNumbers 透传保持不变');
});

/* ======================= 3) 渲染层统一摘要条 ======================= */

test('resultSummaryOf：优先读 d.summary / res.summary / result.summary；旧数据回退无 undefined/NaN', () => {
  const fromData = pure.resultSummaryOf({
    ok: true,
    data: { summary: { total: 4, succeeded: 2, failed: 1, skipped: 1, warnings: 2 }, failed: 1, outputs: ['a', 'b'], result: {} },
  });
  assert.deepEqual(fromData, { total: 4, succeeded: 2, failed: 1, skipped: 1, warnings: 2 });

  const fromTop = pure.resultSummaryOf({ ok: true, data: {}, summary: { total: 2, succeeded: 1, failed: 1, skipped: 0, warnings: 0 } });
  assert.deepEqual(fromTop, { total: 2, succeeded: 1, failed: 1, skipped: 0, warnings: 0 });

  const fromCore = pure.resultSummaryOf({ ok: true, data: { result: { summary: { total: 3, succeeded: 3, failed: 0, skipped: 0, warnings: 1 } } } });
  assert.deepEqual(fromCore, { total: 3, succeeded: 3, failed: 0, skipped: 0, warnings: 1 });

  // 兼容直接传入结果数据（无 {ok, data} 包裹）
  const direct = pure.resultSummaryOf({ total: 2, failed: 0, outputs: ['a'], result: { summary: { total: 2, succeeded: 2, failed: 0, skipped: 0, warnings: 1 } } });
  assert.deepEqual(direct, { total: 2, succeeded: 2, failed: 0, skipped: 0, warnings: 1 });
  const directLegacy = pure.resultSummaryOf({ total: 2, failed: 1, outputs: ['a'] });
  assert.deepEqual(directLegacy, { total: 2, succeeded: 1, failed: 1, skipped: 0, warnings: 0 });

  // 旧数据（无 summary）：用 total/failed/outputs/failures 回退
  const legacy = pure.resultSummaryOf({
    ok: true,
    data: { total: 3, failed: 1, outputs: ['a', 'b'], result: { items: [{ ok: true }, { ok: false }, { ok: true }] } },
  });
  assert.deepEqual(legacy, { total: 3, succeeded: 2, failed: 1, skipped: 0, warnings: 0 });

  const legacyNoTotal = pure.resultSummaryOf({ ok: true, data: { failed: 1, outputs: ['a'], warnings: ['w'] } });
  assert.deepEqual(legacyNoTotal, { total: 2, succeeded: 1, failed: 1, skipped: 0, warnings: 1 });

  const legacySkip = pure.resultSummaryOf({ ok: true, data: { total: 3, outputs: ['a'], result: { skipped: [{ name: 'x' }] } } });
  assert.deepEqual(legacySkip, { total: 3, succeeded: 2, failed: 0, skipped: 1, warnings: 0 });

  const failedRes = pure.resultSummaryOf({ ok: false, error: { code: 'ALL_FAILED' }, historyItem: { failed: 2 } });
  assert.deepEqual(failedRes, { total: 2, succeeded: 0, failed: 2, skipped: 0, warnings: 0 });

  const empty = pure.resultSummaryOf(null);
  assert.deepEqual(empty, { total: 0, succeeded: 0, failed: 0, skipped: 0, warnings: 0 });

  // 损坏/缺字段的 summary 不得产生 undefined/NaN/负数
  const broken = pure.resultSummaryOf({ ok: true, data: { summary: { total: 'x', succeeded: undefined, failed: NaN, skipped: -2, warnings: null } } });
  assert.deepEqual(broken, { total: 0, succeeded: 0, failed: 0, skipped: 0, warnings: 0 });
  for (const r of [fromData, fromTop, fromCore, legacy, legacyNoTotal, legacySkip, failedRes, empty, broken]) {
    for (const v of Object.values(r)) assert.ok(Number.isInteger(v) && v >= 0, `summary 值应为非负整数：${v}`);
  }
});

test('渲染层接线：非取消结果渲染统一摘要条（含成功/部分/全部失败/部分失败），warnings 可见且去重', () => {
  assert.ok(APP.includes('data-testid="result-summary"'), '结果区需有 data-testid="result-summary"');
  const card = sliceBetween(APP, 'function renderResultCard(tl, res) {', 'function renderToolRecent(tl) {');
  assert.ok(card.includes('const summaryBar = resultSummaryBarHtml(res);'));
  const errorBranch = sliceBetween(card, "if (kind === 'failed' || kind === 'cancelled'", 'const notes = notesTexts(res);');
  assert.ok(errorBranch.includes("${!cancelled ? summaryBar : ''}"), '全部失败/错误卡显示摘要条，取消结果不显示');
  const notesIdx = card.indexOf('const notes = notesTexts(res);');
  const barIdx = card.indexOf('${summaryBar}', notesIdx);
  assert.ok(notesIdx > 0 && barIdx > notesIdx, '成功/部分/部分失败等非取消卡片显示摘要条');

  const bar = sliceBetween(APP, 'function resultSummaryBarHtml(res) {', 'function renderResultCard(tl, res) {');
  assert.ok(bar.includes('resultSummaryOf(res)'), '摘要条数据来自 resultSummaryOf');
  for (const k of ['result.summarySuccess', 'result.summaryFailed', 'result.summarySkipped', 'result.summaryWarnings']) {
    assert.ok(bar.includes(`t('${k}'`), `摘要条缺少 ${k}`);
  }

  // notesTexts 合并 notes 与 warnings，末尾 uniq 去重，warnings 非空时可见
  const notesFn = sliceBetween(APP, 'function notesTexts(res) {', 'function outcomeKind(res) {');
  assert.ok(notesFn.includes('d.warnings') && notesFn.includes('result.warnings') && notesFn.includes('res && res.warnings'));
  assert.ok(notesFn.includes('uniq(out)'), 'notes 与 warnings 合并后需去重避免重复展示');
});

/* ======================= 4) 高风险默认安全确认 ======================= */

test('dangerousRunInfo：仅 batch-rename 原地执行 / file-organize 实际移动 / file-duplicates move 需要确认', () => {
  const unsafe = [
    ['batch-rename', { inPlace: true, dryRun: false }, 'in-place-rename'],
    ['batch-rename', { inPlace: true }, 'in-place-rename'], // dryRun !== true 即视为实际执行
    ['file-organize', { dryRun: false }, 'organize-move'],
    ['file-duplicates', { action: 'move' }, 'duplicate-move'],
  ];
  for (const [tool, opts, kind] of unsafe) {
    const info = pure.dangerousRunInfo(tool, opts);
    assert.ok(info, `${tool} ${JSON.stringify(opts)} 应命确认`);
    assert.equal(info.kind, kind);
    assert.ok(typeof info.titleKey === 'string' && info.titleKey.length > 0);
    assert.ok(typeof info.bodyKey === 'string' && info.bodyKey.length > 0);
    for (const key of [info.titleKey, info.bodyKey]) {
      assert.ok(Array.isArray(STRINGS[key]) && String(STRINGS[key][0]).trim() && String(STRINGS[key][1]).trim(), `缺少双语安全文案 ${key}`);
    }
  }
  const safe = [
    ['batch-rename', { inPlace: true, dryRun: true }], // 预览
    ['batch-rename', { inPlace: false, dryRun: false }], // 只生成副本
    ['batch-rename', {}],
    ['batch-rename', null],
    ['file-organize', { dryRun: true }],
    ['file-organize', {}],
    ['file-duplicates', { action: 'report' }],
    ['file-duplicates', {}],
    ['pdf-merge', { dryRun: false, inPlace: true, action: 'move' }],
  ];
  for (const [tool, opts] of safe) {
    assert.equal(pure.dangerousRunInfo(tool, opts), null, `${tool} ${JSON.stringify(opts)} 不应弹确认`);
  }
});

test('高风险确认统一门禁：enqueueRun 防抖保留；enqueueRunWith 确认后入队；startNext/重试也会拦（复核 R5P-02）', () => {
  const enq = sliceBetween(APP, 'function enqueueRun() {', '/** 重试失败项');
  assert.ok(enq.includes('if (Date.now() - (state.enqueueAt || 0) < 350) return;'), '原有 350ms 防抖保留');
  assert.ok(enq.includes('enqueueRunWith(tl, ts.files.slice(), buildRunOptions(tl, ts), ts.outDir || \'\');'), 'enqueueRun 统一走 enqueueRunWith 的确认门禁');

  const withFn = sliceBetween(APP, 'function enqueueRunWith(', 'function enqueueRun() {');
  assert.ok(withFn.includes('const danger = dangerousRunInfo(tl.id, opts);'), '构建队列项前判定风险');
  assert.ok(withFn.includes('if (danger && gate.confirmed !== true) {'));
  assert.ok(withFn.includes('danger: true') && withFn.includes("t('safety.confirmRun')"), '确认框使用 danger 样式与 i18n 文案');
  assert.ok(withFn.includes('enqueueRunWith(tl, files, options, outDir, { confirmed: true })'), '确认后才带 confirmed 真正入队');
  assert.ok(withFn.includes('confirmed: !danger || gate.confirmed === true'));

  const retry = sliceBetween(APP, 'function retryResultOnce() {', 'function revealToolResult');
  assert.ok(retry.includes('if (dangerousRunInfo(tl.id, retryOpts))'), '重试高风险任务也先确认');
  const start = sliceBetween(APP, 'async function startNext() {', 'let res = null;');
  assert.ok(start.includes('const queuedDanger = dangerousRunInfo(entry.tool, entry.options);'), '队列恢复/开始下一项前判定风险');
  assert.ok(start.includes('if (queuedDanger && entry.confirmed !== true)'), '无 confirmed 标记的旧队列条目必须确认');
  assert.ok(start.includes("onConfirm: () => { entry.confirmed = true; startNext(); }"), '确认后才真正执行');
  // 队列持久化不保存 confirmed，重启后高风险条目会再次确认
  const snap = sliceBetween(APP, 'function queueSnapshot() {', 'function persistQueueNow()');
  assert.equal(snap.includes('confirmed'), false, '队列快照不持久化 confirmed 标记');
});

/* ======================= 5) i18n 双语 key ======================= */

test('i18n：摘要条与高风险确认 key 中英成对非空、英文列无中文、占位齐全；app.js 静态 t() key 全部存在', () => {
  const keys = [
    'result.summarySuccess', 'result.summaryFailed', 'result.summarySkipped', 'result.summaryWarnings',
    'safety.renameTitle', 'safety.renameBody', 'safety.organizeTitle', 'safety.organizeBody',
    'safety.duplicatesTitle', 'safety.duplicatesBody', 'safety.confirmRun',
  ];
  for (const k of keys) {
    const v = STRINGS[k];
    assert.ok(Array.isArray(v) && v.length === 2 && String(v[0]).trim() && String(v[1]).trim(), `缺少双语 key ${k}`);
    assert.ok(!/[\u3400-\u9fff]/.test(String(v[1])), `英文文案 ${k} 含中文`);
  }
  for (const k of ['result.summarySuccess', 'result.summaryFailed', 'result.summarySkipped', 'result.summaryWarnings']) {
    assert.ok(String(STRINGS[k][0]).includes('{n}') && String(STRINGS[k][1]).includes('{n}'), `${k} 需带 {n} 占位`);
  }
  const used = new Set();
  for (const m of APP.matchAll(/\bt\('([A-Za-z][A-Za-z0-9_.]*)'/g)) used.add(m[1]);
  const missing = [...used].filter((k) => !k.endsWith('.') && k !== 'onboarding.step' && !Object.prototype.hasOwnProperty.call(STRINGS, k));
  assert.deepEqual(missing, [], `app.js 引用了不存在的文案：${missing.join(', ')}`);
});
// ===== 复核修复回归（R5P-01/03/04/06） =====

test('复核修复：顶层 total/skipped 不丢失；skipped 项即使带 output 也不进 outputs', () => {
  const qr = normalizeResult({ total: 3, skipped: 1, items: [{ ok: true, output: '/a' }, { ok: true, output: '/b' }] });
  assert.deepEqual(qr.summary, { total: 3, succeeded: 2, failed: 0, skipped: 1, warnings: 0 });
  assert.equal(qr.skipped, 1);
  const rename = normalizeResult({ items: [{ ok: true, output: '/same.txt', skipped: true }, { ok: true, output: '/new.txt' }], total: 2 });
  assert.deepEqual(rename.outputs, ['/new.txt'], '跳过项 output 指向既有文件，不得收入产物');
  assert.deepEqual(rename.summary, { total: 2, succeeded: 1, failed: 0, skipped: 1, warnings: 0 });
});

test('复核修复：危险动作判定同核心口径（MOVE / 移动 / 字符串 false）；旧业务 summary 不劫持回退', () => {
  assert.ok(pure.dangerousRunInfo('file-duplicates', { action: 'MOVE' }), '大写 MOVE 应确认');
  assert.ok(pure.dangerousRunInfo('file-duplicates', { action: ' move ' }), '带空格 MOVE 应确认');
  assert.ok(pure.dangerousRunInfo('file-organize', { dryRun: 'false' }), '字符串 false 应确认');
  assert.ok(pure.dangerousRunInfo('batch-rename', { inPlace: 'true', dryRun: 'false' }), '字符串布尔应确认');
  assert.equal(pure.dangerousRunInfo('file-duplicates', { action: 'REPORT' }), null);
  // 旧工具 result.summary 是业务字段（PDF 体检），不是协议 summary
  const legacy = pure.resultSummaryOf({ ok: true, data: { result: { summary: { pages: 3, fonts: 2 } }, outputs: ['/out.md'] } });
  assert.equal(legacy.total, 1);
  assert.equal(legacy.succeeded, 1);
  // 静态：failureListOf 不计 skipped、noteTextOf 不再把未知告警丢成空串
  assert.ok(APP.includes("if (typeof x !== 'object' || x.ok === true || x.skipped === true) return;"), 'failureListOf 应排除 skipped 项');
  assert.ok(!APP.includes("return (lang === 'zh-CN' || !looksCJK(n)) ? n : '';"), 'noteTextOf 不得隐藏未知告警正文');
});

test('复核修复 R5P-12：批量重命名预览也不把计划目标当 outputs', () => {
  assert.ok(MAIN.includes("toolId === 'batch-rename' && result && result.dryRun === true"), 'main 应处理 batch-rename dryRun');
  const seg = sliceBetween(MAIN, "toolId === 'batch-rename' && result && result.dryRun === true", "toolId === 'file-organize' && result && result.dryRun === true");
  assert.ok(seg.includes('planned: it.output, output: undefined'), '预览项应保留 planned，移除 output');
});
