// 1.2.2 开发包 C（通用批量与预设复用）：预设导出 / 导入回归。
// 覆盖：
//   AP5-01 serializePresets：信封五字段 + pretty JSON、五字段白名单、敏感键过滤（含嵌套/驼峰/中文「密码」）、
//           不可 JSON 化值剔除、不导出路径/历史/设置、无效条目跳过、不改入参；
//   AP5-02 parsePresetsImport roundtrip 保留 id/name/tool/options/createdAt、返回结构、不改入参、接受裸数组；
//   AP5-03 导入侧剔除敏感键（嵌套/数组/驼峰/中文），过深分支截断不泄漏；
//   AP5-04 文件层无效（无效 JSON / 非对象 / 信封不合格 / 缺 presets / 非文本）→ UserError PRESET_IMPORT_INVALID；
//   AP5-05 条目层无效跳过并给 warnings/rejected（未知工具、空名、options 非 plain object 等）；
//   AP5-06 id 缺失/非法/冲突 → 生成新唯一 id，不覆盖已有预设，保留已有预设置信；
//   AP5-07 超 PRESET_MAX 截断并 warning（含已有预设占容量）；
//   AP5-08 文本 >1MB、条目 >500 拒绝；200~500 条截断不拒绝；
//   AP5-09 store exportJson/importJson 落盘 roundtrip、敏感剔除、冲突不覆盖、旧接口不回归、无效导入不写盘；
//   AP5-10 损坏的 presets.json：importJson/exportJson 沿用备份逻辑；备份失败拒绝覆盖（FILE_ACCESS）。
// 临时目录用 os.tmpdir，测试结束清理；不依赖外部样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  serializePresets,
  parsePresetsImport,
  createPresets,
  PRESET_MAX,
  PRESET_IMPORT_MAX_BYTES,
  PRESET_IMPORT_HARD_MAX,
} from '../src/core/presets.mjs';
import { UserError } from '../src/core/errors.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-audit5-presets-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function sub(name) {
  const d = path.join(ROOT, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

function makePreset(over = {}) {
  return {
    id: 'p1',
    name: '压缩预设',
    tool: 'pdf-compress',
    options: { preset: 'strong' },
    createdAt: 1735600000000,
    ...over,
  };
}

function backupFiles(dir) {
  return fs.readdirSync(dir).filter((n) => n.startsWith('presets.json.corrupt-')).sort();
}

function assertInvalid(text, label) {
  assert.throws(
    () => parsePresetsImport(text),
    (e) => {
      assert.ok(e instanceof UserError, `${label}: 应是 UserError`);
      assert.equal(e.code, 'PRESET_IMPORT_INVALID', `${label}: code`);
      assert.ok(typeof e.message === 'string' && e.message.length > 0, `${label}: 应有可读说明`);
      return true;
    },
    `${label}: 应抛 PRESET_IMPORT_INVALID`,
  );
}

// ───────────────────────── AP5-01 导出清洗 ─────────────────────────

test('AP5-01 serializePresets：信封五字段、pretty JSON、只导出五字段白名单；过滤敏感键与不可 JSON 化值；不导出路径/历史/设置；不改入参', () => {
  const dropFn = () => 1;
  const source = [
    {
      id: 'keep-a',
      name: '  压缩  预设 ',
      tool: 'pdf-compress',
      options: {
        preset: 'strong',
        password: 'TOP-SECRET-pw',
        userPassword: 'u-pw',
        apiToken: 'tok-1',
        nested: { secret: 'nested-secret', keep: 1, credentials: 'cred' },
        arr: [{ password: 'arr-pw', ok: true }],
        密码: '中文密码',
        dropFn,
        undef: undefined,
        num: 3,
      },
      createdAt: 1735600000001,
      path: '/Users/someone/secret/file.pdf',
      history: [{ output: '/tmp/x' }],
      settings: { theme: 'dark' },
      extra: 'nope',
    },
    { id: 'bad-tool', name: '未知工具', tool: 'no-such-tool', options: {} },
    { id: 'no-name', name: '   ', tool: 'pdf-compress', options: {} },
    null,
    'x',
  ];
  const snapshotOf = () => JSON.stringify(source, (k, v) => (typeof v === 'function' ? '__fn__' : v));
  const before = snapshotOf();
  const txt = serializePresets(source, { exportedAt: '2026-12-31T00:00:00.000Z' });
  assert.equal(txt.includes('\n  "app": "zhijian"'), true, '应是两空格缩进的 pretty JSON');
  const env = JSON.parse(txt);
  assert.deepEqual(Object.keys(env), ['app', 'kind', 'version', 'exportedAt', 'presets']);
  assert.equal(env.app, 'zhijian');
  assert.equal(env.kind, 'presets');
  assert.equal(env.version, 1);
  assert.equal(env.exportedAt, '2026-12-31T00:00:00.000Z');
  assert.equal(env.presets.length, 1, '无效条目（未知工具/空名/非对象）不导出');
  const p = env.presets[0];
  assert.deepEqual(Object.keys(p), ['id', 'name', 'tool', 'options', 'createdAt']);
  assert.equal(p.id, 'keep-a');
  assert.equal(p.name, '压缩 预设');
  assert.equal(p.tool, 'pdf-compress');
  assert.equal(p.createdAt, 1735600000001);
  assert.deepEqual(p.options, { preset: 'strong', nested: { keep: 1 }, arr: [{ ok: true }], num: 3 });
  for (const leaked of ['TOP-SECRET-pw', 'u-pw', 'tok-1', 'nested-secret', 'cred', 'arr-pw', '中文密码', '/Users/someone', 'history', 'settings', 'theme']) {
    assert.equal(txt.includes(leaked), false, `导出文本不应包含 ${leaked}`);
  }
  assert.equal(snapshotOf(), before, '不修改入参');
  assert.equal(source[0].options.dropFn, dropFn, '函数值原引用未被改写');
  assert.ok('undef' in source[0].options, 'undefined 键未被删除或改写');
  const env2 = JSON.parse(serializePresets([], undefined));
  assert.ok(!Number.isNaN(Date.parse(env2.exportedAt)), '默认 exportedAt 为 ISO 时间');
  assert.deepEqual(env2.presets, []);
  // 导出侧重复 id：换成新唯一 id，保证导出文件可再导入且不互相覆盖
  const dupIds = JSON.parse(serializePresets([
    makePreset({ id: 'dup', name: 'A' }),
    makePreset({ id: 'dup', name: 'B' }),
  ])).presets.map((p) => p.id);
  assert.notEqual(dupIds[0], dupIds[1]);
  assert.equal(dupIds[0], 'dup');
});

// ───────────────────────── AP5-02 roundtrip ─────────────────────────

test('AP5-02 parsePresetsImport roundtrip：保留 id/name/tool/options/createdAt；返回结构完整；不改入参；接受裸数组', () => {
  const items = [
    makePreset({ id: 'p1', name: 'PDF 强压缩', tool: 'pdf-compress', options: { preset: 'strong', targetSize: '2MB', keepTextLayer: true }, createdAt: 1735600000001 }),
    makePreset({ id: 'p2', name: '图片缩放', tool: 'image-resize', options: { width: '800', height: '600', mode: 'fit' }, createdAt: 1735600000002 }),
  ];
  const txt = serializePresets(items, { exportedAt: '2026-12-31T00:00:00.000Z' });
  const existing = [{ id: 'old', name: '已有预设', tool: 'pdf-compress', options: { preset: 'light' }, createdAt: 1 }];
  const snapshot = JSON.parse(JSON.stringify(existing));
  const r = parsePresetsImport(txt, existing);
  assert.deepEqual(r.imported, items);
  assert.equal(r.skipped, 0);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.rejected, []);
  assert.deepEqual(r.presets, [existing[0], ...items]);
  assert.deepEqual(existing, snapshot, '不修改 existing 入参');

  const raw = parsePresetsImport(JSON.stringify([items[0]]));
  assert.equal(raw.imported.length, 1);
  assert.equal(raw.presets[0].id, 'p1');
  assert.equal(raw.presets[0].createdAt, 1735600000001);

  // 五字段之外的字段不进入导入结果
  const extra = JSON.parse(serializePresets([makePreset({ path: '/tmp/a', history: [1], settings: { theme: 'dark' } })]));
  extra.presets[0].options = { preset: 'light' };
  extra.presets[0].path = '/tmp/a';
  extra.presets[0].history = [1];
  extra.presets[0].settings = { theme: 'dark' };
  const r2 = parsePresetsImport(JSON.stringify(extra));
  assert.deepEqual(Object.keys(r2.imported[0]), ['id', 'name', 'tool', 'options', 'createdAt']);
  assert.equal(JSON.stringify(r2).includes('/tmp/a'), false);
});

// ───────────────────────── AP5-03 导入侧敏感键剔除 ─────────────────────────

test('AP5-03 parsePresetsImport：导入侧剔除敏感键（password/token/secret/驼峰/嵌套/数组/中文「密码」）；过深分支截断；正常选项保留', () => {
  const file = JSON.stringify({
    app: 'zhijian',
    kind: 'presets',
    version: 1,
    exportedAt: 'x',
    presets: [{
      id: 's1',
      name: '带密码的预设',
      tool: 'pdf-encrypt',
      createdAt: 7,
      options: {
        userPassword: 'u-secret',
        ownerPassword: 'o-secret',
        password: 'p-secret',
        apiToken: 'tok-secret',
        nested: { secret: 'n-secret', keep: 1, deeper: { passphrase: 'pp-secret', ok: 'yes' } },
        arr: [{ token: 'arr-tok', value: 2 }],
        密码: 'cn-secret',
        访问密码: 'cn2',
        preset: 'a',
        allowPrinting: false,
        deep: { a: { b: { c: { d: { e: { password: 'deep-secret', keepDeep: true } } } } } },
      },
    }],
  });
  const r = parsePresetsImport(file);
  assert.equal(r.imported.length, 1);
  const opts = r.imported[0].options;
  assert.deepEqual(opts, {
    nested: { keep: 1, deeper: { ok: 'yes' } },
    arr: [{ value: 2 }],
    preset: 'a',
    allowPrinting: false,
    // 超过 6 层的分支整体截断（不再携带深层对象）；下面保留的只是浅层空壳
    deep: { a: { b: { c: { d: { e: {} } } } } },
  });
  const dumped = JSON.stringify(r);
  for (const bad of ['u-secret', 'o-secret', 'p-secret', 'tok-secret', 'n-secret', 'pp-secret', 'arr-tok', 'cn-secret', 'cn2', 'deep-secret', 'keepDeep']) {
    assert.equal(dumped.includes(bad), false, `不应保留敏感值 ${bad}`);
  }
});

// ───────────────────────── AP5-04 文件层无效 ─────────────────────────

test('AP5-04 文件层校验：无效 JSON / 非对象 / 信封不合格 / 缺 presets / 非文本 → PRESET_IMPORT_INVALID（人话），合法信封与裸数组通过', () => {
  const cases = [
    ['空字符串', ''],
    ['空白', '   \n\t '],
    ['非法 JSON', '{"app":"zhijian",'],
    ['null', 'null'],
    ['数字', '42'],
    ['字符串', '"presets"'],
    ['布尔', 'true'],
    ['空对象（缺信封字段）', '{}'],
    ['缺 presets', JSON.stringify({ app: 'zhijian', kind: 'presets', version: 1 })],
    ['presets 非数组', JSON.stringify({ app: 'zhijian', kind: 'presets', version: 1, presets: {} })],
    ['app 不符', JSON.stringify({ app: 'other', kind: 'presets', version: 1, presets: [] })],
    ['kind 不符', JSON.stringify({ app: 'zhijian', kind: 'settings', version: 1, presets: [] })],
    ['version 不符', JSON.stringify({ app: 'zhijian', kind: 'presets', version: 2, presets: [] })],
    ['其它结构对象', JSON.stringify({ presets: [] })],
  ];
  for (const [label, txt] of cases) assertInvalid(txt, label);
  for (const badText of [undefined, null, 123, {}, []]) {
    assert.throws(
      () => parsePresetsImport(badText),
      (e) => e instanceof UserError && e.code === 'PRESET_IMPORT_INVALID',
      `非文本 ${String(badText)} 应拒绝`,
    );
  }
  const env = parsePresetsImport(JSON.stringify({ app: 'zhijian', kind: 'presets', version: 1, exportedAt: 'x', presets: [] }));
  assert.deepEqual(env.presets, []);
  const raw = parsePresetsImport('[]');
  assert.deepEqual(raw.presets, []);
});

// ───────────────────────── AP5-05 条目层无效跳过 ─────────────────────────

test('AP5-05 条目层无效：非对象 / 空名 / 未知工具 / options 非 plain object → 逐条跳过并给出 warnings 与 rejected，不整体失败', () => {
  const txt = JSON.stringify([
    { id: 'ok1', name: '  保留一  ', tool: 'pdf-compress', options: { preset: 'light' }, createdAt: 1 },
    null,
    42,
    'str',
    [],
    { id: 'x', name: '   ', tool: 'pdf-compress', options: {} },
    { id: 'x', name: 123, tool: 'pdf-compress', options: {} },
    { id: 'x', name: '未来工具', tool: 'tool-from-the-future', options: {} },
    { id: 'x', name: '工具为空', tool: '', options: {} },
    { id: 'x', name: '数组选项', tool: 'pdf-compress', options: [] },
    { id: 'x', name: '字符串选项', tool: 'pdf-compress', options: 'x' },
    { id: 'x', name: '缺 options', tool: 'pdf-compress' },
    { id: 'ok2', name: '保留二', tool: 'image-resize', options: { width: '100' }, createdAt: 2 },
  ]);
  const r = parsePresetsImport(txt);
  assert.deepEqual(r.imported.map((p) => p.name), ['保留一', '保留二']);
  assert.deepEqual(
    r.rejected.map((x) => x.reason),
    ['not-object', 'not-object', 'not-object', 'not-object', 'missing-name', 'missing-name', 'unknown-tool', 'unknown-tool', 'bad-options', 'bad-options', 'bad-options'],
  );
  assert.deepEqual(r.rejected.map((x) => x.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  assert.equal(r.skipped, 11);
  assert.equal(r.warnings.length, 11);
  assert.equal(r.rejected.length, 11);
  assert.ok(r.warnings[0].includes('第 2 条'), 'warning 带 1 基序号');
  assert.ok(r.warnings.some((w) => w.includes('第 8 条') && w.includes('未来工具') && w.includes('不支持的工具')));
  assert.ok(r.warnings.some((w) => w.includes('选项格式无效')));
  assert.equal(r.presets.length, 2);
  assert.equal(r.presets[0].id, 'ok1');
  assert.equal(r.presets[0].name, '保留一');
});

// ───────────────────────── AP5-06 id 冲突 / 缺失 / 非法 ─────────────────────────

test('AP5-06 id 缺失/非法/与已有冲突 → 生成新唯一 id，不覆盖已有预设；合法不冲突 id 保留', () => {
  const existing = [
    { id: 'dup', name: '已有压缩', tool: 'pdf-compress', options: { preset: 'light' }, createdAt: 11 },
    { id: 'keep-old', name: '已有图片', tool: 'image-resize', options: { width: '10' }, createdAt: 12 },
  ];
  const existingSnapshot = JSON.parse(JSON.stringify(existing));
  const incoming = [
    { id: 'dup', name: '同名冲突', tool: 'pdf-compress', options: { preset: 'strong' }, createdAt: 21 },
    { id: 'keep-old', name: '另一个冲突', tool: 'image-resize', options: { width: '20' }, createdAt: 22 },
    { name: '缺 id', tool: 'pdf-compress', options: {}, createdAt: 23 },
    { id: 12345, name: '数字 id', tool: 'pdf-compress', options: {}, createdAt: 24 },
    { id: '   ', name: '空白 id', tool: 'pdf-compress', options: {}, createdAt: 25 },
    { id: '  fresh-1  ', name: '合法 id 带空格', tool: 'pdf-compress', options: {}, createdAt: 26 },
    { id: 'fresh-1', name: '与上一条新 id 冲突', tool: 'pdf-compress', options: {}, createdAt: 27 },
  ];
  const r = parsePresetsImport(JSON.stringify(incoming), existing);
  assert.equal(r.imported.length, 7);
  assert.equal(r.skipped, 0);
  assert.notEqual(r.imported[0].id, 'dup');
  assert.notEqual(r.imported[1].id, 'keep-old');
  for (const [i, badId] of [[2, undefined], [3, '12345'], [4, '']]) {
    assert.equal(typeof r.imported[i].id, 'string');
    assert.ok(r.imported[i].id.length > 0, `第 ${i + 1} 条应生成新 id`);
    assert.notEqual(r.imported[i].id, badId);
  }
  assert.equal(r.imported[5].id, 'fresh-1', '合法 id（trim 后）保留');
  assert.notEqual(r.imported[6].id, 'fresh-1', '与前面导入条目冲突 → 新 id');
  const ids = r.presets.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, '合并后所有 id 唯一');
  assert.deepEqual(r.presets[0], existing[0], '已有预设不被覆盖');
  assert.deepEqual(r.presets[1], existing[1], '已有预设不被覆盖');
  assert.equal(r.presets[0].options.preset, 'light');
  assert.equal(r.imported[0].options.preset, 'strong');
  assert.equal(r.imported[0].name, '同名冲突');
  assert.deepEqual(existing, existingSnapshot, '不修改 existing 入参');
});

// ───────────────────────── AP5-07 超 PRESET_MAX 截断 ─────────────────────────

test('AP5-07 超 PRESET_MAX：已有预设优先占位，导入条目按文件顺序截断并 warning；已有 200 条时全部跳过', () => {
  const existing199 = Array.from({ length: 199 }, (_, i) => ({
    id: `e${i}`, name: `已有${i}`, tool: 'pdf-compress', options: { preset: 'light' }, createdAt: i,
  }));
  const incoming3 = [1, 2, 3].map((i) => ({ id: `n${i}`, name: `导入${i}`, tool: 'pdf-compress', options: {}, createdAt: i }));
  const r = parsePresetsImport(JSON.stringify(incoming3), existing199);
  assert.equal(r.presets.length, PRESET_MAX);
  assert.equal(r.imported.length, 1);
  assert.deepEqual(r.imported.map((p) => p.id), ['n1']);
  assert.equal(r.skipped, 2);
  assert.equal(r.warnings.length, 2);
  assert.equal(r.rejected.every((x) => x.reason === 'limit'), true);
  assert.equal(r.rejected.every((x) => x.message.includes('上限')), true);
  assert.equal(r.presets[199].id, 'n1');
  assert.equal(r.presets.slice(0, 199).every((p, i) => p.id === `e${i}`), true, '已有 199 条全部保留');

  // 文件自身 250 条（≤500 硬上限）：截断到 200，其余 50 条跳过并 warning
  const many = Array.from({ length: 250 }, (_, i) => ({ id: `m${i}`, name: `批量${i}`, tool: 'pdf-compress', options: {}, createdAt: i }));
  const r2 = parsePresetsImport(JSON.stringify(many));
  assert.equal(r2.presets.length, PRESET_MAX);
  assert.equal(r2.imported.length, PRESET_MAX);
  assert.equal(r2.skipped, 50);
  assert.equal(r2.warnings.length, 50);
  assert.equal(r2.warnings.every((w) => w.includes('上限')), true);
  assert.equal(r2.rejected.every((x) => x.reason === 'limit'), true);

  // 已有 200 条：没有剩余名额，导入 1 条也被跳过
  const full = Array.from({ length: 200 }, (_, i) => ({ id: `f${i}`, name: `满${i}`, tool: 'pdf-compress', options: {} }));
  const r3 = parsePresetsImport(JSON.stringify([{ id: 'x', name: '多一个', tool: 'pdf-compress', options: {} }]), full);
  assert.equal(r3.presets.length, PRESET_MAX);
  assert.equal(r3.imported.length, 0);
  assert.equal(r3.skipped, 1);
  assert.equal(r3.rejected[0].reason, 'limit');
});

// ───────────────────────── AP5-08 大小 / 条数硬上限 ─────────────────────────

test('AP5-08 防内存滥用：文本超过 1MB 拒绝；文件条目超过 500 拒绝；opts 可调低上限', () => {
  assertInvalid('x'.repeat(PRESET_IMPORT_MAX_BYTES + 1), '超过 1MB 的文本');
  assertInvalid('[' + ' '.repeat(PRESET_IMPORT_MAX_BYTES) + ']', '超过 1MB 的合法 JSON');
  assert.throws(() => parsePresetsImport('[]', [], { maxBytes: 1 }), (e) => e.code === 'PRESET_IMPORT_INVALID', 'opts.maxBytes 可调低');

  const tooMany = Array.from({ length: PRESET_IMPORT_HARD_MAX + 1 }, (_, i) => ({ id: `h${i}`, name: `条${i}`, tool: 'pdf-compress', options: {} }));
  const tooManyTxt = JSON.stringify(tooMany);
  assert.ok(Buffer.byteLength(tooManyTxt) <= PRESET_IMPORT_MAX_BYTES, '夹具本身应在 1MB 内，确保命中的是条数上限');
  assertInvalid(tooManyTxt, '501 条（超过硬上限 500）');
  assert.throws(
    () => parsePresetsImport(JSON.stringify([{ name: 'a', tool: 'pdf-compress', options: {} }, { name: 'b', tool: 'pdf-compress', options: {} }]), [], { hardMaxEntries: 1 }),
    (e) => e.code === 'PRESET_IMPORT_INVALID',
    'opts.hardMaxEntries 可调低',
  );

  // 500 条刚好在硬上限内：只截断到 200 并 warning，不整体失败
  const exactly = Array.from({ length: PRESET_IMPORT_HARD_MAX }, (_, i) => ({ id: `k${i}`, name: `刚好${i}`, tool: 'pdf-compress', options: {} }));
  const r = parsePresetsImport(JSON.stringify(exactly));
  assert.equal(r.imported.length, PRESET_MAX);
  assert.equal(r.skipped, PRESET_IMPORT_HARD_MAX - PRESET_MAX);
  assert.equal(r.presets.length, PRESET_MAX);
});

// ───────────────────────── AP5-09 store ─────────────────────────

test('AP5-09 createPresets().exportJson/importJson：落盘 roundtrip、敏感剔除、冲突不覆盖、旧接口不回归、无效导入不写盘', () => {
  const dirA = sub('store-a');
  const a = createPresets(dirA);
  // 旧接口回归：同名同工具覆盖；带密码的选项不落盘
  a.save({ name: '压缩一', tool: 'pdf-compress', options: { preset: 'light', password: 'pw-1' } });
  a.save({ name: '压缩一', tool: 'pdf-compress', options: { preset: 'strong', password: 'pw-2' } });
  a.save({ name: '二维码', tool: 'qr-code', options: { text: 'https://example.com', size: 256 } });
  const before = a.load();
  assert.equal(before.length, 2);
  assert.equal(before.some((p) => p.options.password !== undefined), false);
  const exported = a.exportJson({ exportedAt: '2026-12-31T00:00:00.000Z' });
  assert.equal(exported.includes('pw-1'), false);
  assert.equal(exported.includes('pw-2'), false);
  assert.equal(exported.includes('password'), false);
  const env = JSON.parse(exported);
  assert.equal(env.app, 'zhijian');
  assert.equal(env.kind, 'presets');
  assert.equal(env.version, 1);
  assert.equal(env.exportedAt, '2026-12-31T00:00:00.000Z');
  assert.equal(env.presets.length, 2);

  // 导入到新的数据目录（换机场景）：字段逐项保留
  const dirB = sub('store-b');
  const b = createPresets(dirB);
  const r = b.importJson(exported);
  assert.equal(r.imported.length, 2);
  assert.equal(r.skipped, 0);
  assert.deepEqual(r.presets, before);
  assert.deepEqual(b.load(), before, '写盘后重新读出一致');
  assert.equal(fs.existsSync(path.join(dirB, 'presets.json')), true);

  // 已有同 id 的目录再导入：生成新 id、不覆盖已有
  const dirC = sub('store-c');
  const c = createPresets(dirC);
  c.importJson(exported);
  const r2 = c.importJson(exported);
  assert.equal(r2.presets.length, 4);
  assert.equal(r2.imported.length, 2);
  assert.notEqual(r2.imported[0].id, before[0].id);
  assert.notEqual(r2.imported[1].id, before[1].id);
  assert.equal(new Set(r2.presets.map((p) => p.id)).size, 4);
  assert.deepEqual(r2.presets.slice(0, 2), before, '原有两条预设不被覆盖');
  assert.deepEqual(c.load(), r2.presets);

  // 旧接口 remove 仍可用
  const after = c.remove(r2.presets[0].id);
  assert.equal(after.length, 3);

  // 无效导入：抛 PRESET_IMPORT_INVALID 且不写盘
  const snapshot = fs.readFileSync(path.join(dirC, 'presets.json'), 'utf8');
  assert.throws(() => c.importJson('not json'), (e) => e instanceof UserError && e.code === 'PRESET_IMPORT_INVALID');
  assert.equal(fs.readFileSync(path.join(dirC, 'presets.json'), 'utf8'), snapshot);
  assert.deepEqual(c.load(), after);
});

// ───────────────────────── AP5-10 损坏文件保护 ─────────────────────────

test('AP5-10 损坏的 presets.json：importJson/exportJson 沿用备份逻辑；备份失败拒绝覆盖（FILE_ACCESS）且坏文件字节不变', () => {
  const bad = '{"schema":1,"presets":[{"id":"old","name":"旧预设","tool":"pdf-compress","options":{}}, BROKEN';
  const txt = serializePresets([makePreset({ id: 'new-1', name: '导入预设' })]);

  // (a) 损坏可备份：importJson 先备份坏文件，再把导入结果写入
  const dir = sub('corrupt-ok');
  fs.writeFileSync(path.join(dir, 'presets.json'), bad);
  const p = createPresets(dir);
  const r = p.importJson(txt);
  assert.deepEqual(r.presets.map((x) => x.id), ['new-1']);
  const backups = backupFiles(dir);
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad, '备份保留坏文件原字节');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'presets.json'), 'utf8')).presets[0].id, 'new-1');
  assert.deepEqual(p.load().map((x) => x.id), ['new-1']);

  // (b) 导出遇到损坏：走 load 的备份逻辑 → 备份后按空列表导出
  const dir2 = sub('corrupt-export');
  fs.writeFileSync(path.join(dir2, 'presets.json'), bad);
  const p2 = createPresets(dir2);
  const exported = p2.exportJson();
  assert.deepEqual(JSON.parse(exported).presets, []);
  assert.equal(backupFiles(dir2).length, 1);
  assert.equal(fs.existsSync(path.join(dir2, 'presets.json')), false, '坏文件已隔离，未被静默覆盖');

  // (c) 备份失败：importJson 拒绝覆盖（FILE_ACCESS），坏文件原样保留、不产生备份
  const dir3 = sub('corrupt-nobackup');
  const badFile = path.join(dir3, 'presets.json');
  fs.writeFileSync(badFile, bad);
  const origRename = fs.renameSync;
  fs.renameSync = function patchedRename(from, to) {
    if (String(to).includes('.corrupt-')) {
      const e = new Error('EACCES: permission denied, rename');
      e.code = 'EACCES';
      throw e;
    }
    return origRename.call(fs, from, to);
  };
  try {
    const p3 = createPresets(dir3);
    assert.throws(
      () => p3.importJson(txt),
      (e) => e instanceof UserError && e.code === 'FILE_ACCESS',
      '损坏文件无法备份时写入必须被拒绝',
    );
    assert.equal(fs.readFileSync(badFile, 'utf8'), bad, '坏文件字节不变');
    assert.equal(backupFiles(dir3).length, 0);
  } finally {
    fs.renameSync = origRename;
  }
});
test('复核修复 R5P-07：200 条较大预设导出后可被自身导入（导出/导入字节上限一致）', () => {
  const big = Array.from({ length: PRESET_MAX }, (_, i) => ({
    id: `big${i}`, name: `大预设${i}`, tool: 'pdf-compress',
    options: { note: 'x'.repeat(6000) }, createdAt: i + 1,
  }));
  const text = serializePresets(big, { exportedAt: '2026-12-31T00:00:00.000Z' });
  assert.ok(Buffer.byteLength(text, 'utf8') > 1024 * 1024, '夹具应超过旧 1MB 上限');
  assert.ok(Buffer.byteLength(text, 'utf8') <= PRESET_IMPORT_MAX_BYTES, '导出应不超过声明上限');
  const r = parsePresetsImport(text, []);
  assert.equal(r.imported.length, PRESET_MAX);
  assert.equal(r.skipped, 0);
  assert.equal(r.presets.length, PRESET_MAX);
});
