// run 通道纯函数：选项归一、结果归一、历史记录构造（不包含任何密码/隐私选项）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOptions, normalizeResult, statusOf, buildHistoryRecord, coerceBool } from '../src/core/run-utils.mjs';
import { DEFAULT_SETTINGS, loadSettingsFrom, saveSettingsTo, usageAllowed } from '../src/core/settings.mjs';
import { createPresets } from '../src/core/presets.mjs';
import { createHistory, HISTORY_MAX } from '../src/core/history.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'zj-runutils-')); }

test('normalizeOptions：数值字符串转数字并夹取范围，开关字符串转布尔，缺省补目录默认值，未知键原样透传', () => {
  const o = normalizeOptions('image-compress', { targetValue: '800', targetUnit: 'KB', allowResize: 'false', outDir: '/tmp/out', unknownKey: 'x' });
  assert.equal(o.targetValue, 800);
  assert.equal(o.allowResize, false);
  assert.equal(o.outFormat, 'keep');
  assert.equal(o.targetUnit, 'KB');
  assert.equal(o.outDir, '/tmp/out');
  assert.equal(o.unknownKey, 'x');

  const o2 = normalizeOptions('pdf-to-images', { dpi: '9999', format: 'png' });
  assert.equal(typeof o2.dpi, 'number');
  assert.equal(o2.dpi, 600, 'dpi 应被夹到目录上限 600');
  assert.equal(o2.format, 'png');

  const o3 = normalizeOptions('batch-rename', { start: '5', step: '2', dryRun: 'true', inPlace: 1, useIndex: 'yes' });
  assert.equal(o3.start, 5);
  assert.equal(o3.step, 2);
  assert.equal(o3.dryRun, true);
  assert.equal(o3.inPlace, true);
  assert.equal(o3.useIndex, true);

  // 非法数值回退默认值；非法开关回退默认值
  const o4 = normalizeOptions('image-resize', { width: 'abc', height: '' });
  assert.equal(typeof o4.width, 'number');
  assert.equal(typeof o4.height, 'number');

  // 危险键被丢弃
  const raw = JSON.parse('{"__proto__": {"polluted": true}, "width": "300"}');
  const o5 = normalizeOptions('image-resize', raw);
  assert.equal(({}).polluted, undefined);
  assert.equal(o5.width, 300);
});

test('coerceBool：常见真/假字符串与数字', () => {
  for (const v of [true, 1, '1', 'true', 'TRUE', 'yes', 'on', ' true ']) assert.equal(coerceBool(v, false), true, String(v));
  for (const v of [false, 0, '0', 'false', 'no', 'off', 'FALSE']) assert.equal(coerceBool(v, true), false, String(v));
  assert.equal(coerceBool('maybe', true), true);
  assert.equal(coerceBool('', true), true);
  assert.equal(coerceBool('', false), false);
});

test('normalizeResult：收集 output/outputs/files[].output/images[].output/items[].output 并去重', () => {
  const r = normalizeResult({
    output: '/a/x.pdf',
    outputs: ['/a/x.pdf', '/a/y.pdf'],
    files: [{ output: '/a/y.pdf' }, { output: '/a/z.pdf' }],
    images: [{ output: '/a/i1.png' }],
    items: [{ output: '/a/i2.png' }, { output: '/a/z.pdf' }, { ok: false, error: 'bad' }],
    failed: 1,
    warnings: ['w1', '', null, { code: 'W', message: 'w2' }],
    notes: ['n1'],
  });
  assert.deepEqual(r.outputs, ['/a/x.pdf', '/a/y.pdf', '/a/i2.png', '/a/z.pdf', '/a/i1.png']);
  assert.equal(r.failed, 1);
  assert.equal(r.notes.length, 3);
  assert.deepEqual(r.notes, ['w1', { code: 'W', message: 'w2' }, 'n1']);
  assert.equal(statusOf(r), 'partial');
});

test('normalizeResult：failed 取计数与 ok:false 条目数的较大值；无输出无失败=success，有失败无输出=failed', () => {
  const r1 = normalizeResult({ items: [{ output: '/a' }, { ok: false }, { ok: false }] });
  assert.equal(r1.failed, 2);
  assert.equal(statusOf(r1), 'partial');
  const r2 = normalizeResult({ output: '/a/x' });
  assert.equal(r2.failed, 0);
  assert.equal(statusOf(r2), 'success');
  const r3 = normalizeResult({ items: [{ ok: false, error: 'e1' }], failed: 1 });
  assert.equal(r3.outputs.length, 0);
  assert.equal(statusOf(r3), 'failed');
  const r4 = normalizeResult(null);
  // normalizeResult 新增 warnings/skipped/summary 字段：原三字段语义不变，全等断言改为逐字段断言并覆盖新增字段。
  assert.deepEqual(r4.outputs, []);
  assert.equal(r4.failed, 0);
  assert.deepEqual(r4.notes, []);
  assert.deepEqual(r4.warnings, []);
  assert.equal(r4.skipped, 0);
  assert.deepEqual(r4.summary, { total: 0, succeeded: 0, failed: 0, skipped: 0, warnings: 0 });
});

test('buildHistoryRecord：含任务元信息、产物、inputFiles 与脱敏 options；不含密码', () => {
  const rec = buildHistoryRecord({
    toolId: 'pdf-encrypt', files: ['/in/合同.pdf', '/in/b.pdf'], outputs: ['/out/合同_加密.pdf'], failed: 0,
    outDir: '/out', durationMs: 1234.6, status: 'success',
    options: { password: 'secret-password', userPassword: 'secret-password', ownerPassword: 'secret-password', preset: 'strong', allowPrinting: false },
  });
  assert.equal(rec.tool, 'pdf-encrypt');
  assert.equal(rec.status, 'success');
  assert.equal(rec.durationMs, 1235);
  assert.equal(rec.inputs, 2);
  assert.equal(rec.inputCount, 2);
  assert.equal(rec.outputCount, 1);
  assert.equal(rec.outDir, '/out');
  assert.equal(rec.base, '合同');
  assert.deepEqual(rec.outputs, ['/out/合同_加密.pdf']);
  assert.equal(typeof rec.options, 'object');
  assert.equal(rec.options.preset, 'strong');
  assert.equal(rec.options.allowPrinting, false);
  assert.equal('password' in rec.options, false);
  assert.equal('userPassword' in rec.options, false);
  assert.equal('ownerPassword' in rec.options, false);
  assert.deepEqual(rec.inputFiles, ['/in/合同.pdf', '/in/b.pdf'].map((p) => path.resolve(p)));
  assert.equal('userPassword' in rec, false);
  assert.equal('ownerPassword' in rec, false);
  assert.equal('password' in rec, false);
  assert.ok(rec.title.includes('合同') || rec.title.includes('2'), rec.title);
  assert.ok(!JSON.stringify(rec).includes('secret-password'));
  const cancelled = buildHistoryRecord({ toolId: 'pdf-encrypt', files: ['/in/a.pdf'], outputs: [], failed: 0, outDir: '/out', durationMs: 5, status: 'cancelled', errorMessage: '已取消' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.summary.includes('已取消'), true);
  const failed = buildHistoryRecord({ toolId: 'pdf-to-word', files: ['/in/a.pdf'], outputs: [], failed: 0, outDir: '/out', durationMs: 5, status: 'failed', errorMessage: '解析失败' });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.failed, 1);
  assert.equal(failed.summary.includes('失败'), true);
  // 未传 options 时记为空对象，保证新记录字段形状稳定
  assert.deepEqual(failed.options, {});
});

test('buildHistoryRecord：inputFiles 最多 50 个绝对路径且去重；options 脱敏后 ≤2KB', () => {
  const files = [];
  for (let i = 0; i < 80; i += 1) files.push(`/in/f${i}.pdf`);
  files.push('/in/f0.pdf');
  const rec = buildHistoryRecord({ toolId: 'pdf-merge', files, outputs: [], failed: 0, outDir: '/out', durationMs: 1, status: 'success' });
  assert.equal(rec.inputFiles.length, 50);
  assert.ok(rec.inputFiles.every((p) => path.isAbsolute(p)));
  assert.equal(new Set(rec.inputFiles).size, 50);
  const big = buildHistoryRecord({
    toolId: 'pdf-fill-form', files: ['/in/a.pdf'], outputs: [], failed: 0, outDir: '/out', durationMs: 1, status: 'success',
    options: { fields: { name: '张三', note: 'x'.repeat(6000) }, flatten: true, token: 't-secret' },
  });
  assert.ok(Buffer.byteLength(JSON.stringify(big.options), 'utf8') <= 2048, 'options JSON 不超过 2KB');
  assert.equal('token' in big.options, false);
  assert.ok(!JSON.stringify(big).includes('t-secret'));
  const camel = buildHistoryRecord({
    toolId: 'pdf-encrypt', files: ['/in/a.pdf'], outputs: [], failed: 0, outDir: '/out', durationMs: 1, status: 'success',
    options: { PDFPassword: 'a', apiToken: 'b', mySecret: 'c', owner_password: 'd', ok: 1 },
  });
  assert.deepEqual(camel.options, { ok: 1 });
});

test('旧版 config v2 的 system 语言迁移为中文', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 2, lang: 'system', theme: 'system', outputDir: '', usageConsent: 'granted', onboarded: true }));
  assert.equal(loadSettingsFrom(dir).lang, 'zh-CN');
  saveSettingsTo(dir, loadSettingsFrom(dir), { lang: 'system' });
  assert.equal(loadSettingsFrom(dir).lang, 'system');
});

test('设置 v2 默认值与 patch：outputDir/lang/theme/usageConsent/onboarded', () => {
  const dir = tmp();
  const s0 = loadSettingsFrom(dir);
  assert.equal(s0.lang, 'zh-CN');
  assert.equal(s0.theme, 'system');
  assert.equal(s0.outputDir, '');
  assert.equal(s0.usageConsent, 'granted');
  assert.equal(s0.onboarded, false);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ lang: 'en-US', theme: 'dark', outputDir: '/x', usageConsent: 'granted', onboarded: true }));
  const s1 = loadSettingsFrom(dir);
  assert.equal(s1.lang, 'en-US');
  assert.equal(s1.theme, 'dark');
  saveSettingsTo(dir, s1, { lang: 'system' });
  const s2 = loadSettingsFrom(dir);
  assert.equal(s2.lang, 'system');
  assert.equal(s2.outputDir, '/x');
  saveSettingsTo(dir, s2, { onbogus: 'ignored' });
  assert.equal(loadSettingsFrom(dir).lang, 'system');
  assert.equal(DEFAULT_SETTINGS.usageConsent, 'granted');
  // 旧数据迁移为 config.json 新结构（v2）
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(raw.version, 3);
  // usage 启用条件：granted 且未锁定
  const s3 = { ...loadSettingsFrom(dir), usageConsent: 'declined' };
  assert.equal(usageAllowed(s3, false), false);
  assert.equal(usageAllowed({ ...s3, usageConsent: 'granted' }, false), true);
  assert.equal(usageAllowed({ ...s3, usageConsent: 'granted' }, true), false);
  assert.equal(usageAllowed({ ...s3, usageConsent: 'declined' }, false), false);
  assert.equal(usageAllowed(null, false), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('预设：保存/去重更新/删除，字段 id/name/tool/options/createdAt', () => {
  const dir = tmp();
  const p = createPresets(dir);
  assert.deepEqual(p.load(), []);
  p.save({ name: '我的压缩', tool: 'image-compress', options: { targetValue: 300 } });
  let list = p.load();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '我的压缩');
  assert.equal(list[0].tool, 'image-compress');
  assert.deepEqual(list[0].options, { targetValue: 300 });
  assert.equal(typeof list[0].id, 'string');
  assert.equal(typeof list[0].createdAt, 'number');
  const id = list[0].id;
  p.save({ id, name: '改名', tool: 'pdf-compress', options: { preset: 'small' } });
  list = p.load();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, id);
  assert.equal(list[0].name, '改名');
  assert.equal(list[0].tool, 'pdf-compress');
  assert.throws(() => p.save({ name: '', tool: 'image-compress', options: {} }), /预设名称/); // 空名拒绝
  assert.equal(p.load().length, 1);
  p.remove(id);
  assert.deepEqual(p.load(), []);
  // 同名同工具：再次保存直接覆盖更新，不产生重复项
  p.save({ name: '同名预设', tool: 'pdf-compress', options: { preset: 'light' } });
  p.save({ name: '同名预设', tool: 'pdf-compress', options: { preset: 'strong' } });
  assert.equal(p.load().length, 1);
  assert.equal(p.load()[0].options.preset, 'strong');
  // 同名但不同工具：各自独立，不互相覆盖
  p.save({ name: '同名预设', tool: 'image-compress', options: { targetValue: 200 } });
  assert.equal(p.load().length, 2);
  // 密码类选项仍被剥离
  p.save({ name: '带密码', tool: 'pdf-encrypt', options: { password: 'pw', userPassword: 'pw', preset: 'a' } });
  const withPw = p.load().find((x) => x.name === '带密码');
  assert.deepEqual(withPw.options, { preset: 'a' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('历史：上限 500（PRD），删除单条与清空', () => {
  const dir = tmp();
  const h = createHistory(dir, HISTORY_MAX);
  assert.equal(HISTORY_MAX, 500);
  for (let i = 0; i < 505; i += 1) h.add({ tool: 'image-compress', title: `t${i}`, summary: '', outputs: [], outDir: '/o', inputs: 1, failed: 0, inputCount: 1, outputCount: 0, durationMs: 1, status: 'success' });
  let list = h.load();
  assert.equal(list.length, 500);
  assert.equal(list[0].title, 't504');
  assert.equal(list[list.length - 1].title, 't5');
  const id = list[0].id;
  h.remove(id);
  list = h.load();
  assert.equal(list.length, 499);
  assert.equal(list.some((x) => x.id === id), false);
  h.clear();
  assert.deepEqual(h.load(), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('隐私键识别：密码类键（含驼峰 userPassword/ownerPassword/pdfPassword）不进历史与预设', async () => {
  const { isSensitiveKey, stripSensitive } = await import('../src/core/privacy.mjs');
  for (const k of ['password', 'userPassword', 'ownerPassword', 'pdfPassword', 'sourcePassword', 'user_password', 'pwd', 'passwd', 'secret', 'apiToken', 'clientSecret', 'credential', 'pin', '打开密码']) {
    assert.equal(isSensitiveKey(k), true, k);
  }
  for (const k of ['outDir', 'targetValue', 'width', 'keywords', 'title', 'author', 'find', 'replace', 'prefix', 'filename', 'background', 'pass'] ) {
    if (k === 'pass') continue; // 'pass' 是敏感词本身
    assert.equal(isSensitiveKey(k), false, k);
  }
  const stripped = stripSensitive({ userPassword: 'a', ownerPassword: 'b', password: 'c', nested: { pdfPassword: 'd', width: 3 }, list: [{ token: 'e' }, { quality: 80 }], outDir: '/o' });
  assert.deepEqual(stripped, { nested: { width: 3 }, list: [{}, { quality: 80 }], outDir: '/o' });
});
