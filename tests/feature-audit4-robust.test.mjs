// 第四轮审计（2026-12-30-audit-round4）修复包 2 回归：
//   R4C-03 证件照名单只做精确认定（匹配文本 === 原文件名 或 去扩展名文件名），不再做子串匹配；
//   R4C-08 normalizeResult 中 { ok:false, skipped:true } 的跳过项不计 failed；
//   R4C-10 normalizeResult 不收集 ok:false 项的 output（ok 缺省按旧项兼容收集）；
//   R4C-12 history/presets/config 的 JSON 损坏时先原子备份为 <file>.corrupt-<timestamp> 再当空加载，
//           无法备份时拒绝覆盖（FILE_ACCESS），正常文件不产生备份。
// 临时目录用 os.tmpdir，测试结束清理；不依赖外部样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { makeIdPhotos } from '../src/core/photo-id.mjs';
import { normalizeResult, statusOf } from '../src/core/run-utils.mjs';
import { createHistory } from '../src/core/history.mjs';
import { createPresets } from '../src/core/presets.mjs';
import { loadSettingsFrom, saveSettingsTo, applySettingsPatch, DEFAULT_SETTINGS } from '../src/core/settings.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-audit4-robust-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

function sub(name) {
  const d = path.join(ROOT, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

async function solid(file, w, h, color, format = 'jpeg') {
  const p = sharp({ create: { width: w, height: h, channels: 3, background: color } });
  await (format === 'jpeg' ? p.jpeg({ quality: 95 }) : p.png()).toFile(file);
  return file;
}

function backupsOf(dir, base) {
  return fs.readdirSync(dir).filter((n) => n.startsWith(base + '.corrupt-')).sort();
}

// ───────────────────────── R4C-03 名单只做精确认定 ─────────────────────────

test('R4C-03 makeIdPhotos：名单仅精确匹配（含/去扩展名，区分大小写）；张三丰.jpg 不配名单「张三」；未匹配沿用原名并写清未精确匹配', async () => {
  const src = sub('roster-src');
  const names = ['张三丰.jpg', '张三.jpg', '王芳.jpg', 'photo_王芳_001.jpg', 'IMG_9.jpg', 'img_9.jpg', '李娜 已交.jpg', '未登记.jpg'];
  const files = [];
  const colors = ['#aa3333', '#33aa33', '#3333aa', '#aa33aa', '#aaaa33', '#33aaaa', '#aa8833', '#777777'];
  for (let i = 0; i < names.length; i += 1) files.push(await solid(path.join(src, names[i]), 180, 240, colors[i]));
  const roster = [
    '张三,A1,张三',
    '王芳,E003,王芳',
    'IMG_9.jpg,E005,钱七',
    '李娜,E002,李娜',
    '王芳,E009,王芳九',
  ].join('\n');
  const r = await makeIdPhotos(files, { outDir: sub('roster-out'), spec: '1inch', fit: 'cover', pad: 'white', roster });

  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  const outNames = r.items.map((it) => path.basename(it.output));
  assert.deepEqual(outNames, [
    '张三丰-证件照.jpg', // 名单只有「张三」→ 不再子串命中，沿用原名
    'A1_张三.jpg', // 去扩展名精确相等
    'E003_王芳.jpg', // 匹配文本重复出现两行 → 取第一行（保留现规则）
    'photo_王芳_001-证件照.jpg', // 「王芳」是子串但不是精确相等 → 不匹配
    'E005_钱七.jpg', // 原文件名（含扩展名）精确相等
    'img_9-证件照.jpg', // 区分大小写：img_9 ≠ IMG_9.jpg，不匹配
    '李娜 已交-证件照.jpg', // 无子串匹配
    '未登记-证件照.jpg',
  ]);
  assert.equal(r.items[1].roster.matchType, 'exact');
  assert.equal(r.items[1].roster.matchedText, '张三');
  assert.equal(r.items[1].roster.id, 'A1');
  assert.equal(r.items[2].roster.matchType, 'exact');
  assert.equal(r.items[2].roster.id, 'E003');
  assert.equal(r.items[4].roster.matchType, 'exact');
  assert.equal(r.items[4].roster.id, 'E005');
  for (const idx of [0, 3, 5, 6, 7]) {
    assert.equal(r.items[idx].roster, undefined, `${names[idx]} 未精确匹配，不应有 roster 信息（${JSON.stringify(r.items[idx].roster)}）`);
  }
  // 未精确匹配的项沿用原名，notes 逐项写清「未精确匹配，沿用原名」
  const unmatchedNote = r.notes.find((n) => n.includes('未精确匹配'));
  assert.ok(unmatchedNote, `notes 应写清未精确匹配：${JSON.stringify(r.notes)}`);
  for (const n of ['张三丰.jpg', 'photo_王芳_001.jpg', 'img_9.jpg', '李娜 已交.jpg', '未登记.jpg']) {
    assert.ok(unmatchedNote.includes(n), `未精确匹配 notes 应包含 ${n}：${unmatchedNote}`);
  }
  assert.ok(unmatchedNote.includes('沿用原名'), `未匹配 notes 应写明沿用原名：${unmatchedNote}`);
  assert.ok(!r.notes.some((n) => n.includes('子串')), `notes 不应再出现子串匹配提示：${JSON.stringify(r.notes)}`);
  assert.ok(
    r.notes.some((n) => n.includes('王芳') && n.includes('出现 2 次')),
    `重复匹配文本应取第一行并提示：${JSON.stringify(r.notes)}`,
  );
  // RF-01 兼容：同一匹配文本多行但只有一个文件 → 仍取第一行并 notes 提示（现有行为）
  assert.ok(
    r.notes.some((n) => n.includes('出现 2 次') && n.includes('已取第一行（E003 / 王芳）')),
    `多行名单只有一个文件时应说明已取第一行：${JSON.stringify(r.notes)}`,
  );
});

test('R4C-03 makeIdPhotos：精确匹配文本先 trim，其余（含前导/尾随空格）视为不同文件名不匹配', async () => {
  const src = sub('roster-trim-src');
  const a = await solid(path.join(src, '排版甲.jpg'), 180, 240, '#996633');
  const b = await solid(path.join(src, '排版乙.jpg'), 180, 240, '#663399');
  const roster = '  排版甲  ,E101,甲\n'; // 匹配文本两端带空格 → parseRoster 已 trim
  const r = await makeIdPhotos([a, b], { outDir: sub('roster-trim-out'), spec: '1inch', roster });
  assert.equal(path.basename(r.items[0].output), 'E101_甲.jpg');
  assert.equal(r.items[0].roster.matchType, 'exact');
  assert.equal(path.basename(r.items[1].output), '排版乙-证件照.jpg');
  assert.equal(r.items[1].roster, undefined);
});

// ───────────────────────── R4C-08 / R4C-10 normalizeResult ─────────────────────────

test('R4C-10 normalizeResult：ok:false 项的 output 不再进 outputs；failed 计数不变；ok 缺省的旧项仍收；正常项不受影响', () => {
  const r = normalizeResult({
    ok: true,
    items: [
      { input: '/in/a.txt', output: '/out/a.txt', ok: true },
      { input: '/in/b.txt', output: '/out/b.txt', ok: false, code: 'EACCES', error: '无法复制到 b.txt' },
      { input: '/in/c.txt', output: '/out/c.txt' }, // 旧项：ok 缺省 → 视为成功，收
      { input: '/in/d.txt', ok: false, skipped: true, code: 'DUPLICATE' },
    ],
  });
  assert.deepEqual(r.outputs, ['/out/a.txt', '/out/c.txt']);
  assert.equal(r.failed, 1);
  assert.equal(statusOf(r), 'partial');
});

test('R4C-08 normalizeResult：{ok:false, skipped:true} 的跳过项不计 failed（不拖成 partial）；其余 ok:false 仍计', () => {
  const onlySkipped = normalizeResult({
    ok: true,
    items: [
      { input: '/in/a', output: '/out/a.jpg', ok: true },
      { input: '/in/b', ok: false, skipped: true, code: 'DUPLICATE', duplicateOf: '/in/a' },
    ],
  });
  assert.deepEqual(onlySkipped.outputs, ['/out/a.jpg']);
  assert.equal(onlySkipped.failed, 0);
  assert.equal(statusOf(onlySkipped), 'success');

  const mixed = normalizeResult({
    ok: true,
    items: [
      { input: '/in/a', output: '/out/a.jpg', ok: true },
      { input: '/in/b', ok: false, skipped: true, code: 'DUPLICATE' },
      { input: '/in/c', output: '/out/c.jpg', ok: false, code: 'EACCES', error: '失败' },
    ],
  });
  assert.deepEqual(mixed.outputs, ['/out/a.jpg']);
  assert.equal(mixed.failed, 1);
  assert.equal(statusOf(mixed), 'partial');

  // 显式 failed 计数不被 skipped 冲掉：取 max（原有行为不变）
  const explicit = normalizeResult({ items: [{ ok: false, skipped: true }, { ok: false, error: 'x' }], failed: 2 });
  assert.equal(explicit.failed, 2);
  // 全部是 skipped 且没有其它失败 → 不算失败
  const allSkipped = normalizeResult({ items: [{ ok: false, skipped: true }, { ok: false, skipped: true }] });
  assert.equal(allSkipped.failed, 0);
  assert.equal(statusOf(allSkipped), 'success');
});

test('R4C-08 端到端：证件照内容去重真实运行 → normalizeResult.failed=0、statusOf=success、outputs 只含实际产物', async () => {
  const src = sub('dedupe-src');
  const a = await solid(path.join(src, '重复A.jpg'), 300, 400, '#336699');
  const dup = path.join(src, '重复B.jpg');
  fs.copyFileSync(a, dup);
  const out = sub('dedupe-out');
  const r = await makeIdPhotos([a, dup], { outDir: out, dedupe: true, spec: '1inch', fit: 'cover', pad: 'white', layout: 'single' });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  assert.equal(r.skipped, 1);
  assert.equal(r.items[1].ok, false);
  assert.equal(r.items[1].skipped, true);
  assert.equal(r.items[1].code, 'DUPLICATE');
  const nr = normalizeResult(r);
  assert.equal(nr.failed, 0, `去重跳过不应计成 failed：${JSON.stringify(nr)}`);
  assert.equal(statusOf(nr), 'success');
  assert.deepEqual(nr.outputs, [r.items[0].output]);
  assert.equal(fs.existsSync(nr.outputs[0]), true);
  assert.ok(r.notes.some((n) => n.includes('去重') && n.includes('重复B.jpg')));
});

// ───────────────────────── R4C-12 损坏 JSON 先备份、不静默覆盖 ─────────────────────────

test('R4C-12 history：损坏 JSON → load 返回 [] 且目录出现 .corrupt-*（原坏字节）；再次 load 不再备份；随后 add 成功；正常文件不产生备份', () => {
  const dir = sub('history-corrupt');
  const file = path.join(dir, 'history.json');
  const bad = '{"schema":1,"tasks":[{"id":"old1","title":"旧任务1"},{"id":"old2","title":"旧任务2"},BROKEN';
  fs.writeFileSync(file, bad);
  const h = createHistory(dir);
  assert.deepEqual(h.load(), []);
  let backups = backupsOf(dir, 'history.json');
  assert.equal(backups.length, 1, `损坏文件应备份一次：${JSON.stringify(fs.readdirSync(dir))}`);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad, '备份内容必须是原坏字节');
  assert.equal(fs.existsSync(file), false, '坏文件应被移走（之后 save 不再看到坏文件，也不会每次 load 重复备份）');
  // 再次 load 不产生第二个备份
  assert.deepEqual(h.load(), []);
  backups = backupsOf(dir, 'history.json');
  assert.equal(backups.length, 1);
  // 随后写入成功，新文件是合法 JSON
  h.add({ tool: 'text-tidy', title: '新任务', outputs: [] });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.schema, 1);
  assert.equal(saved.tasks.length, 1);
  assert.equal(saved.tasks[0].title, '新任务');
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad, '备份内容不因后续写入改变');
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0);

  // 正常文件：load 两次 + 写入都不产生备份
  const okDir = sub('history-ok');
  const h2 = createHistory(okDir);
  h2.add({ tool: 'text-tidy', title: '正常任务', outputs: [] });
  createHistory(okDir).load();
  createHistory(okDir).load();
  h2.add({ tool: 'text-tidy', title: '正常任务2', outputs: [] });
  assert.deepEqual(backupsOf(okDir, 'history.json'), []);
  assert.equal(createHistory(okDir).load().length, 2);
});

test('R4C-12 presets：损坏 JSON → 备份原字节、load 返回 []、再次 save 成功且旧预设可找回；正常文件不产生备份', () => {
  const dir = sub('presets-corrupt');
  const file = path.join(dir, 'presets.json');
  const bad = '{"schema":1,"presets":[{"id":"p1","name":"我的预设","tool":"pdf-compress","options":{}}, BROKEN';
  fs.writeFileSync(file, bad);
  const p = createPresets(dir);
  assert.deepEqual(p.load(), []);
  let backups = backupsOf(dir, 'presets.json');
  assert.equal(backups.length, 1, `损坏文件应备份一次：${JSON.stringify(fs.readdirSync(dir))}`);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(p.load(), []);
  assert.equal(backupsOf(dir, 'presets.json').length, 1);
  p.save({ name: '新预设', tool: 'image-resize', options: {} });
  assert.deepEqual(p.load().map((x) => x.name), ['新预设']);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad, '备份内容保留旧预设');
  assert.ok(fs.readFileSync(path.join(dir, backups[0]), 'utf8').includes('我的预设'));

  const okDir = sub('presets-ok');
  const p2 = createPresets(okDir);
  p2.save({ name: '正常预设', tool: 'pdf-compress', options: {} });
  createPresets(okDir).load();
  assert.deepEqual(backupsOf(okDir, 'presets.json'), []);
});

test('R4C-12 settings：损坏 config.json → load 返回默认且备份原字节；随后 save 成功；save 前也会检测坏文件；正常文件不备份', () => {
  const dir = sub('settings-corrupt');
  const file = path.join(dir, 'config.json');
  const bad = '{"version":3,"lang":"en-US","theme":"dark",BROKEN';
  fs.writeFileSync(file, bad);
  assert.deepEqual(loadSettingsFrom(dir), DEFAULT_SETTINGS);
  let backups = backupsOf(dir, 'config.json');
  assert.equal(backups.length, 1, `损坏文件应备份一次：${JSON.stringify(fs.readdirSync(dir))}`);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(loadSettingsFrom(dir), DEFAULT_SETTINGS);
  assert.equal(backupsOf(dir, 'config.json').length, 1);
  const saved = saveSettingsTo(dir, DEFAULT_SETTINGS, { theme: 'light' });
  assert.equal(saved.theme, 'light');
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(cfg.version, 3);
  assert.equal(cfg.theme, 'light');
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), bad);

  // 不经 load，直接 save：save 前检测到坏文件同样先备份再写
  const dir2 = sub('settings-corrupt-save');
  const file2 = path.join(dir2, 'config.json');
  const bad2 = '{ broken-before-save';
  fs.writeFileSync(file2, bad2);
  saveSettingsTo(dir2, DEFAULT_SETTINGS, { lang: 'en-US' });
  const backups2 = backupsOf(dir2, 'config.json');
  assert.equal(backups2.length, 1, `save 前应先备份坏文件：${JSON.stringify(fs.readdirSync(dir2))}`);
  assert.equal(fs.readFileSync(path.join(dir2, backups2[0]), 'utf8'), bad2);
  assert.equal(loadSettingsFrom(dir2).lang, 'en-US');

  // 正常文件：load + save 不产生备份
  const okDir = sub('settings-ok');
  saveSettingsTo(okDir, DEFAULT_SETTINGS, { lang: 'en-US' });
  loadSettingsFrom(okDir);
  saveSettingsTo(okDir, loadSettingsFrom(okDir), { theme: 'dark' });
  assert.deepEqual(backupsOf(okDir, 'config.json'), []);
});

test('R4C-12 退票：无法备份损坏文件时写入被拒绝（FILE_ACCESS），坏文件原样保留不被覆盖', () => {
  const dir = sub('backup-fail');
  const hFile = path.join(dir, 'history.json');
  const pFile = path.join(dir, 'presets.json');
  const sFile = path.join(dir, 'config.json');
  const badH = '{"tasks":[BROKEN';
  const badP = '{"presets":[BROKEN';
  const badS = '{"lang":"en-US",BROKEN';
  fs.writeFileSync(hFile, badH);
  fs.writeFileSync(pFile, badP);
  fs.writeFileSync(sFile, badS);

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
    // load 遇到损坏：备份失败（权限）也不能崩，按空/默认返回
    const h = createHistory(dir);
    assert.deepEqual(h.load(), []);
    const p = createPresets(dir);
    assert.deepEqual(p.load(), []);
    assert.deepEqual(loadSettingsFrom(dir), DEFAULT_SETTINGS);
    assert.equal(fs.readFileSync(hFile, 'utf8'), badH, '备份失败后坏文件仍原样保留');
    assert.equal(fs.readFileSync(pFile, 'utf8'), badP);
    assert.equal(fs.readFileSync(sFile, 'utf8'), badS);
    // 写入：拒绝覆盖，抛 FILE_ACCESS
    assert.throws(() => h.add({ title: '新任务' }), (e) => e && e.code === 'FILE_ACCESS');
    assert.throws(() => p.save({ name: '新预设', tool: 'image-resize', options: {} }), (e) => e && e.code === 'FILE_ACCESS');
    assert.throws(() => saveSettingsTo(dir, DEFAULT_SETTINGS, { lang: 'en-US' }), (e) => e && e.code === 'FILE_ACCESS');
    assert.equal(fs.readFileSync(hFile, 'utf8'), badH, '写入被拒后坏文件字节不变');
    assert.equal(fs.readFileSync(pFile, 'utf8'), badP);
    assert.equal(fs.readFileSync(sFile, 'utf8'), badS);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.corrupt-')), []);
  } finally {
    fs.renameSync = origRename;
  }
  // 恢复权限后：下一次写入先备份坏文件再成功写入
  const h2 = createHistory(dir);
  h2.add({ title: '新任务' });
  const hBackups = backupsOf(dir, 'history.json');
  assert.equal(hBackups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, hBackups[0]), 'utf8'), badH);
  assert.equal(JSON.parse(fs.readFileSync(hFile, 'utf8')).tasks[0].title, '新任务');
});

// ───────────────────────── 额外：settings 字段路径不回归（旧测试 tests/qa-core.test.mjs 覆盖） ─────────────────────────

test('settings：outputNameTemplate 的 load/apply/save 字段路径不回归（trim + 200 字符上限 + 卸载默认空串）', () => {
  const dir = sub('settings-template');
  assert.equal(DEFAULT_SETTINGS.outputNameTemplate, '');
  const patched = applySettingsPatch(DEFAULT_SETTINGS, { outputNameTemplate: '  导出_{name}_{index}  ' });
  assert.equal(patched.outputNameTemplate, '导出_{name}_{index}');
  const long = applySettingsPatch(DEFAULT_SETTINGS, { outputNameTemplate: 'x'.repeat(300) });
  assert.equal(long.outputNameTemplate.length, 200);
  saveSettingsTo(dir, DEFAULT_SETTINGS, { outputNameTemplate: '  报表_{n}  ', usageConsent: 'declined', onboarded: true });
  const loaded = loadSettingsFrom(dir);
  assert.equal(loaded.outputNameTemplate, '报表_{n}');
  assert.equal(loaded.usageConsent, 'declined');
  assert.equal(loaded.onboarded, true);
  const normalized = loadSettingsFrom(dir);
  assert.equal(normalized.lang, 'zh-CN');
  assert.equal(normalized.theme, 'system');
  assert.equal(normalized.outputDir, '');
});

// ───────────────────────── RF-01（红队 F）名单多行按输入顺序逐行消费 ─────────────────────────

test('RF-01 makeIdPhotos：名单同一匹配文本多行 → 同名多文件按输入顺序逐行消费（第1张→第1行，第2张→第2行）', async () => {
  const d1 = sub('rf01-a1');
  const d2 = sub('rf01-a2');
  const f1 = await solid(path.join(d1, '张三.jpg'), 180, 240, '#aa1111');
  const f2 = await solid(path.join(d2, '张三.jpg'), 180, 240, '#11aa11');
  const roster = ['张三,001,张三', '张三,002,张三'].join('\n');
  const r = await makeIdPhotos([f1, f2], { outDir: sub('rf01-out1'), spec: '1inch', fit: 'cover', pad: 'white', roster });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  assert.deepEqual(
    r.items.map((it) => path.basename(it.output)),
    ['001_张三.jpg', '002_张三.jpg'],
    '第 1 张用第 1 行、第 2 张用第 2 行，不能都配到第一行',
  );
  assert.deepEqual(r.items.map((it) => it.roster), [
    { id: '001', name: '张三', matchedText: '张三', matchType: 'exact' },
    { id: '002', name: '张三', matchedText: '张三', matchType: 'exact' },
  ]);
  assert.ok(
    r.notes.some((n) => n.includes('逐行') && n.includes('「张三」')),
    `多行名单被多张照片消费时应说明按输入顺序逐行匹配：${JSON.stringify(r.notes)}`,
  );
  assert.ok(!r.notes.some((n) => n.includes('行已用完')), `两行刚好用完不应报行已用完：${JSON.stringify(r.notes)}`);
  assert.ok(!r.notes.some((n) => n.includes('名单中未匹配到文件')), `两行都已消费，不应再报名单行未匹配：${JSON.stringify(r.notes)}`);
});

test('RF-01 makeIdPhotos：同名三文件两行名单 → 第3张未匹配沿用原名，notes 写明「名单中该匹配文本的行已用完」', async () => {
  const files = [
    await solid(path.join(sub('rf01-b1'), '张秀兰.jpg'), 180, 240, '#cc1111'),
    await solid(path.join(sub('rf01-b2'), '张秀兰.jpg'), 180, 240, '#11cc11'),
    await solid(path.join(sub('rf01-b3'), '张秀兰.jpg'), 180, 240, '#1111cc'),
  ];
  const roster = ['张秀兰,F01,张秀兰', '张秀兰,F02,张秀兰'].join('\n');
  const r = await makeIdPhotos(files, { outDir: sub('rf01-out2'), spec: '1inch', fit: 'cover', pad: 'white', roster });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  assert.deepEqual(
    r.items.map((it) => path.basename(it.output)),
    ['F01_张秀兰.jpg', 'F02_张秀兰.jpg', '张秀兰-证件照.jpg'],
    '前两张逐行消费名单，第三张行已用完应沿用原名',
  );
  assert.equal(r.items[0].roster.id, 'F01');
  assert.equal(r.items[1].roster.id, 'F02');
  assert.equal(r.items[2].roster, undefined, '行已用完的同名文件不得再配到任何名单行');
  const exhausted = r.notes.find((n) => n.includes('行已用完'));
  assert.ok(exhausted, `notes 应写明名单中该匹配文本的行已用完：${JSON.stringify(r.notes)}`);
  assert.ok(exhausted.includes('张秀兰'), `耗尽说明应指明匹配文本：${exhausted}`);
  assert.ok(exhausted.includes('张秀兰.jpg'), `耗尽说明应列出受影响的文件名：${exhausted}`);
  assert.ok(exhausted.includes('沿用原名'), `耗尽说明应写明沿用原名：${exhausted}`);
  const unmatched = r.notes.find((n) => n.includes('未精确匹配'));
  assert.ok(unmatched && unmatched.includes('张秀兰.jpg'), `第三张应计入未匹配汇总：${JSON.stringify(r.notes)}`);
  assert.ok(!r.notes.some((n) => n.includes('名单中未匹配到文件')), `两行名单都已用掉，不应再报未用行：${JSON.stringify(r.notes)}`);
});

test('RF-01 makeIdPhotos：名单只有 1 行时，第 2 张同名文件按未匹配沿用原名并提示行已用完', async () => {
  const f1 = await solid(path.join(sub('rf01-c1'), '李四.jpg'), 180, 240, '#22aa88');
  const f2 = await solid(path.join(sub('rf01-c2'), '李四.jpg'), 180, 240, '#aa2288');
  const roster = '李四,L01,李四\n';
  const r = await makeIdPhotos([f1, f2], { outDir: sub('rf01-out3'), spec: '1inch', fit: 'cover', pad: 'white', roster });
  assert.deepEqual(r.items.map((it) => path.basename(it.output)), ['L01_李四.jpg', '李四-证件照.jpg']);
  assert.equal(r.items[0].roster.id, 'L01');
  assert.equal(r.items[1].roster, undefined);
  assert.ok(
    r.notes.some((n) => n.includes('行已用完') && n.includes('李四') && n.includes('李四.jpg')),
    `单行名单用完后应提示行已用完并列出文件名：${JSON.stringify(r.notes)}`,
  );
  assert.ok(r.notes.some((n) => n.includes('未精确匹配') && n.includes('李四.jpg')));
});
