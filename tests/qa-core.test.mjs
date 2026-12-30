// 指间轻转 · 边界/错误处理回归测试（文件命名、页码范围、输入展开、设置、错误分类）
// 运行：node --test tests/qa-core.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  safeName, uniquePath, parseRanges, baseOf, naturalCompare, formatBytes, isImage, isPdf, ensureDir,
} from '../src/core/files.mjs';
import { UserError, toUserError, errorCodeOf } from '../src/core/errors.mjs';
import {
  MAX_FILES, scanDir, expandInputs, baseOutDir, numOr,
} from '../src/core/inputs.mjs';
import {
  DEFAULT_SETTINGS, normalizeSettings, loadSettingsFrom, applySettingsPatch, saveSettingsTo,
} from '../src/core/settings.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-qa-core-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
function fresh(name) {
  seq += 1;
  const d = path.join(tmpRoot, `${seq}-${name}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function touch(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('safeName：非法字符、保留名、空名、超长中文名', () => {
  assert.equal(safeName('a/b:c*d?e"f<g>h|i'), 'a_b_c_d_e_f_g_h_i');
  assert.equal(safeName('CON'), '_CON');
  assert.equal(safeName('nul'), '_nul');
  assert.equal(safeName('com1.txt'), '_com1.txt');
  assert.equal(safeName('LPT9.tar.gz'), '_LPT9.tar.gz');
  assert.equal(safeName('console'), 'console'); // 仅完整匹配保留名
  assert.equal(safeName('  .hidden  '), '.hidden');
  assert.equal(safeName('...'), 'file');
  assert.equal(safeName(''), 'file');
  assert.equal(safeName('', '未命名'), '未命名');
  assert.equal(safeName('a\u0000b\nc'), 'a_b_c');
  assert.equal(safeName('正常 文件名（中文）'), '正常 文件名（中文）');
  const long = safeName('长'.repeat(120));
  assert.ok(Buffer.byteLength(long, 'utf8') <= 150, '截断后 UTF-8 字节数不超过 150');
  assert.ok(long.startsWith('长'));
  assert.ok(!/[\uFFFD]$/.test(long), '不应该截断在多字节字符中间');
});

test('uniquePath：重名时追加 -2、-3，不覆盖已有文件', () => {
  const d = fresh('unique');
  const out = path.join(d, '指间轻转输出');
  fs.mkdirSync(out);
  assert.equal(uniquePath(out, '报告', '.pdf'), path.join(out, '报告.pdf'));
  touch(path.join(out, '报告.pdf'), 'existing');
  assert.equal(uniquePath(out, '报告', '.pdf'), path.join(out, '报告-2.pdf'));
  touch(path.join(out, '报告-2.pdf'), 'existing2');
  assert.equal(uniquePath(out, '报告', '.pdf'), path.join(out, '报告-3.pdf'));
  // 特殊名字也经过 safeName
  assert.equal(uniquePath(out, 'a:b', '.png'), path.join(out, 'a_b.png'));
});

test('parseRanges：合法组合、重排合并、错误输入', () => {
  // 空串 / 仅空白 = 全部页面
  assert.deepEqual(parseRanges('', 5), [[1, 5]]);
  assert.deepEqual(parseRanges('   ', 3), [[1, 3]]);
  const cases = [
    ['1-3', 5, [[1, 3]]],
    ['1,3,5', 5, [[1, 1], [3, 3], [5, 5]]], // 保持书写顺序，不排序
    ['1，3；5', 5, [[1, 1], [3, 3], [5, 5]]], // 全角逗号/分号
    ['1 3 5', 5, [[1, 1], [3, 3], [5, 5]]], // 空格分隔
    ['1-2,2-3', 5, [[1, 2], [2, 3]]], // 重叠范围原样返回，由渲染/拆分环节去重
    ['1,1', 5, [[1, 1], [1, 1]]],
    ['1-1', 1, [[1, 1]]],
    ['2-5,1-3', 5, [[2, 5], [1, 3]]],
  ];
  for (const [s, total, want] of cases) assert.deepEqual(parseRanges(s, total), want, `ranges "${s}"`);
  for (const bad of ['abc', '0-2', '2-1', '1-99', '6', '1-', '-3', '1-2-3', '2.5', '1..3', '1~3', '1 - 2', '1–3']) {
    assert.throws(() => parseRanges(bad, 5), (e) => e.code === 'INVALID_RANGE', `应该拒绝 "${bad}"`);
  }
  assert.throws(() => parseRanges('1', 0), (e) => e.code === 'PDF_EMPTY');
  assert.throws(() => parseRanges('1-2', -3), (e) => e.code === 'PDF_EMPTY');
});

test('files 小工具：baseOf/naturalCompare/formatBytes/isImage/isPdf', () => {
  assert.equal(baseOf('/a/b/照片.Long.JPG'), '照片.Long');
  assert.equal(baseOf('noext'), 'noext');
  assert.ok(naturalCompare('img2', 'img10') < 0);
  assert.ok(naturalCompare('第2页', '第10页') < 0);
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(isImage('/a/b.PNG'), true);
  assert.equal(isImage('/a/b.txt'), false);
  assert.equal(isPdf('/a/b.PDF'), true);
  assert.equal(isPdf('/a/b.pdf.jpg'), false);
});

test('errorCodeOf：损坏图片、加密/损坏 PDF、文件权限错误分类', () => {
  assert.equal(errorCodeOf(new UserError('PDF_CORRUPT', 'x')), 'PDF_CORRUPT');
  assert.equal(errorCodeOf(new Error('Input file contains unsupported image format')), 'IMAGE_CORRUPT');
  assert.equal(errorCodeOf(new Error('Input file has corrupt header: pngload: end of stream')), 'IMAGE_CORRUPT');
  assert.equal(errorCodeOf(new Error('Input document to PDFDocument.load is encrypted, please decrypt it first')), 'ENCRYPTED_PDF');
  assert.equal(errorCodeOf(Object.assign(new Error('no such file'), { code: 'ENOENT' })), 'FILE_ACCESS');
  assert.equal(errorCodeOf(Object.assign(new Error('busy'), { code: 'EBUSY' })), 'FILE_ACCESS');
  assert.equal(errorCodeOf(new Error('some PDF syntax error')), 'PDF_CORRUPT');
  assert.equal(errorCodeOf(new Error('完全未知的错误')), 'UNKNOWN');
  const wrapped = toUserError(Object.assign(new Error('EACCES: permission denied, open /x'), { code: 'EACCES' }));
  assert.equal(wrapped.code, 'FILE_ACCESS');
  assert.equal(wrapped.detail, 'EACCES');
  assert.equal(toUserError(new UserError('BAD', '原样')).message, '原样');
});

test('scanDir/expandInputs：混合文件夹、跳过隐藏项/输出目录/node_modules、去重', async () => {
  const root = fresh('scan');
  const src = path.join(root, '资料 夹');
  touch(path.join(src, 'b10.png'));
  touch(path.join(src, 'b2.jpg'));
  touch(path.join(src, 'a.PDF'));
  touch(path.join(src, 'note.txt'));
  touch(path.join(src, '.DS_Store'));
  touch(path.join(src, '.hidden.png'));
  touch(path.join(src, 'sub', 'c.webp'));
  touch(path.join(src, 'sub', 'deep', 'd.jpeg'));
  touch(path.join(src, 'node_modules', 'x.png'));
  touch(path.join(src, '纸间输出', 'out.png'));
  touch(path.join(src, 'Zhijian Qingzhuan Output', 'out2.png'));
  touch(path.join(src, '纸间输出', 'out3.png'));
  touch(path.join(root, '单独.pdf'));

  const img = await scanDir(src, true, false);
  assert.deepEqual(img.files.map((p) => path.relative(src, p)), ['b2.jpg', 'b10.png', path.join('sub', 'c.webp'), path.join('sub', 'deep', 'd.jpeg')]);
  assert.equal(img.truncated, false);
  const pdf = await scanDir(src, false, true);
  assert.deepEqual(pdf.files.map((p) => path.relative(src, p)), ['a.PDF']);

  assert.deepEqual(await expandInputs([src, path.join(src, 'sub')], true, false), [
    path.join(src, 'b2.jpg'), path.join(src, 'b10.png'), path.join(src, 'sub', 'c.webp'), path.join(src, 'sub', 'deep', 'd.jpeg'),
  ]);
  // 同一路径重复给出只算一次
  const single = await expandInputs([path.join(root, '单独.pdf'), path.join(root, '单独.pdf')], false, true);
  assert.deepEqual(single, [path.join(root, '单独.pdf')]);
  // 目录里没有匹配文件
  await assert.rejects(expandInputs([fresh('empty')], true, false), (e) => e.code === 'NO_FILES');
  await assert.rejects(expandInputs([], true, false), (e) => e.code === 'NO_FILES');
  // 不存在 / 不支持
  await assert.rejects(expandInputs([path.join(root, 'nope.pdf')], false, true), (e) => e.code === 'FILE_NOT_FOUND');
  await assert.rejects(expandInputs([path.join(src, 'note.txt')], true, false), (e) => e.code === 'UNSUPPORTED_FILE');
  // 内部调用路径（runTool）不经渲染层过滤时，给图片工具传 PDF 也应被拒绝
  await assert.rejects(expandInputs([path.join(root, '单独.pdf')], true, false), (e) => e.code === 'UNSUPPORTED_FILE');
  await assert.rejects(expandInputs([path.join(src, 'b2.jpg')], false, true), (e) => e.code === 'UNSUPPORTED_FILE');
  // 嵌套层级过深不收集
  const deepRoot = fresh('deep');
  let d = deepRoot;
  for (let i = 0; i < 8; i += 1) d = path.join(d, `l${i}`);
  touch(path.join(d, 'too-deep.png'));
  touch(path.join(deepRoot, 'ok.png'));
  const deep = await scanDir(deepRoot, true, false);
  assert.deepEqual(deep.files.map((p) => path.basename(p)), ['ok.png']);
});

test('批量上限 1000：恰好 1000 通过，1001 明确报 TOO_MANY_FILES（不静默截断）', async () => {
  const dir = fresh('limit1000');
  for (let i = 0; i < 1000; i += 1) touch(path.join(dir, `图${String(i + 1).padStart(4, '0')}.png`));
  // 再放一些非匹配文件，不应计入上限
  for (let i = 0; i < 50; i += 1) touch(path.join(dir, `note-${i}.txt`));
  const okScan = await scanDir(dir, true, false);
  assert.equal(okScan.files.length, 1000);
  assert.equal(okScan.truncated, false);
  const list = await expandInputs([dir], true, false);
  assert.equal(list.length, 1000);
  assert.equal(MAX_FILES, 1000);
  // 第 1001 个文件
  touch(path.join(dir, '溢出.png'));
  const overScan = await scanDir(dir, true, false);
  assert.equal(overScan.files.length, 1000);
  assert.equal(overScan.truncated, true);
  await assert.rejects(expandInputs([dir], true, false), (e) => e.code === 'TOO_MANY_FILES');
  // 显式传入 1001 个文件路径（如系统多选）
  const files1001 = Array.from({ length: 1001 }, (_, i) => okScan.files[i % 1000]);
  files1001[1000] = path.join(dir, '溢出.png');
  await assert.rejects(expandInputs(files1001, true, false), (e) => e.code === 'TOO_MANY_FILES');
  // 多目录累加超过上限
  const dir2 = fresh('limit1000-b');
  touch(path.join(dir2, 'extra.png'));
  const dirA = fresh('limit1000-a');
  for (let i = 0; i < 1000; i += 1) touch(path.join(dirA, `a${i}.png`));
  await assert.rejects(expandInputs([dirA, dir2], true, false), (e) => e.code === 'TOO_MANY_FILES');
});

test('baseOutDir：默认目录按语言、显式目录优先、自动创建', async () => {
  const root = fresh('outdir');
  const f = path.join(root, 'src', 'a.png');
  touch(f);
  const zh = await baseOutDir({}, [f], 'zh-CN');
  assert.equal(zh, path.join(root, 'src', '指间轻转输出'));
  assert.ok(fs.statSync(zh).isDirectory());
  const en = await baseOutDir({}, [f], 'en-US');
  assert.equal(en, path.join(root, 'src', 'Zhijian Qingzhuan Output'));
  const explicit = path.join(root, 'my output', '中文 目录');
  const got = await baseOutDir({ outDir: explicit }, [f], 'zh-CN');
  assert.equal(got, explicit);
  assert.ok(fs.statSync(explicit).isDirectory());
  // 显式目录是文件时 ensureDir 抛错（由 main 的 toUserError 转为 BAD_OUTPUT_DIR）
  const fileAsDir = path.join(root, 'afile');
  touch(fileAsDir);
  assert.throws(() => baseOutDir({ outDir: fileAsDir }, [f], 'zh-CN'));
  // 不存在的目录会被递归创建（类似于 app 内新建子目录）
  const created = await baseOutDir({ outDir: path.join(root, 'missing', 'x') }, [f], 'zh-CN');
  assert.ok(fs.statSync(created).isDirectory());
  assert.throws(() => baseOutDir({}, [], 'zh-CN'));
});

test('numOr：空值回落默认值，越界夹紧，非数字回落', () => {
  assert.equal(numOr('', 40, 0, 100), 40);
  assert.equal(numOr(null, 40, 0, 100), 40);
  assert.equal(numOr(undefined, 40, 0, 100), 40);
  assert.equal(numOr('   ', 40, 0, 100), 40);
  assert.equal(numOr('abc', 40, 0, 100), 40);
  assert.equal(numOr(NaN, 40, 0, 100), 40);
  assert.equal(numOr(Infinity, 40, 0, 100), 40);
  assert.equal(numOr('80', 40, 0, 40), 40);
  assert.equal(numOr(-5, 40, 0, 40), 0);
  assert.equal(numOr(12.6, 40, 1, 100), 12.6);
});

test('settings：保存→重载、白名单字段、非法输出目录拒绝且不破坏已有配置（v2）', () => {
  const data = fresh('data');
  assert.deepEqual(loadSettingsFrom(data), DEFAULT_SETTINGS); // 无文件 → 默认
  assert.deepEqual(DEFAULT_SETTINGS, {
    lang: 'zh-CN', theme: 'system', outputDir: '', usageConsent: 'granted', onboarded: false, outputNameTemplate: '',
  });
  let cur = loadSettingsFrom(data);
  cur = saveSettingsTo(data, cur, { lang: 'en-US', theme: 'dark', outputDir: '' });
  assert.deepEqual(cur, {
    lang: 'en-US', theme: 'dark', outputDir: '', usageConsent: 'granted', onboarded: false, outputNameTemplate: '',
  });
  assert.deepEqual(loadSettingsFrom(data), cur);
  // 未知字段/非法取值被忽略
  assert.deepEqual(normalizeSettings({ lang: 'fr', theme: 'neon', outputDir: 5, extra: 'x' }), DEFAULT_SETTINGS);
  const outDir = path.join(data, '输出 目录');
  fs.mkdirSync(outDir);
  cur = saveSettingsTo(data, cur, { outputDir: outDir, lang: '系统' });
  assert.equal(cur.outputDir, outDir);
  assert.equal(cur.lang, 'en-US');
  // 非法输出目录（不存在 / 是文件）→ 抛 BAD_OUTPUT_DIR，且 config 与返回值不被改动
  const before = fs.readFileSync(path.join(data, 'config.json'), 'utf8');
  assert.throws(() => applySettingsPatch(cur, { outputDir: path.join(data, '不存在') }), (e) => e.code === 'BAD_OUTPUT_DIR');
  const fileAsDir = path.join(data, 'config.json');
  assert.throws(() => saveSettingsTo(data, cur, { outputDir: fileAsDir, lang: 'zh-CN' }), (e) => e.code === 'BAD_OUTPUT_DIR');
  assert.equal(fs.readFileSync(path.join(data, 'config.json'), 'utf8'), before);
  // 清空输出目录恢复默认
  cur = saveSettingsTo(data, cur, { outputDir: '   ' });
  assert.equal(cur.outputDir, '');
  // 统计同意（v2）：默认开启（granted）；用户可改为 declined；未知值被忽略
  assert.equal(cur.usageConsent, 'granted');
  assert.equal(applySettingsPatch(cur, { usageConsent: 'declined' }).usageConsent, 'declined');
  assert.equal(applySettingsPatch(cur, { usageConsent: 'yes' }).usageConsent, 'granted');
  cur = saveSettingsTo(data, cur, { usageConsent: 'granted' });
  cur = saveSettingsTo(data, cur, { usageConsent: 'granted', onboarded: true });
  assert.equal(cur.usageConsent, 'granted');
  assert.equal(cur.onboarded, true);
  assert.equal(loadSettingsFrom(data).usageConsent, 'granted');
  cur = saveSettingsTo(data, cur, { usageConsent: 'declined' });
  assert.equal(cur.usageConsent, 'declined');
  assert.equal(loadSettingsFrom(data).usageConsent, 'declined');
  assert.equal(cur.onboarded, true, '未传的字段保持原值');
  // 旧版 usage 布尔值迁移：true → granted（默认开启），false → declined；旧数据不删
  const legacyTrue = fresh('legacy-true');
  fs.writeFileSync(path.join(legacyTrue, 'config.json'), JSON.stringify({ lang: 'zh-CN', theme: 'light', outputDir: '', usage: true, extra: 1 }));
  const migrated = loadSettingsFrom(legacyTrue);
  assert.deepEqual(migrated, { lang: 'zh-CN', theme: 'light', outputDir: '', usageConsent: 'granted', onboarded: false, outputNameTemplate: '' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacyTrue, 'config.json'), 'utf8')).usage, true, '读取迁移不删除旧数据');
  assert.equal(normalizeSettings({ usage: false }).usageConsent, 'declined');
  assert.equal(normalizeSettings({ usageConsent: 'unknown' }).usageConsent, 'granted');
  assert.equal(normalizeSettings({ usageConsent: 'declined' }).usageConsent, 'declined');
  // 损坏的 config.json → 回落默认值，不崩溃
  fs.writeFileSync(path.join(data, 'config.json'), '{ not json');
  assert.deepEqual(loadSettingsFrom(data), DEFAULT_SETTINGS);
  // 没有遗留临时文件
  assert.deepEqual(fs.readdirSync(data).filter((n) => n.includes('.tmp-')), []);
});

test('ensureDir 与中文/英文/空格路径', async () => {
  const root = fresh('path 中文 and space');
  const d = ensureDir(path.join(root, '导出 结果', '子 目录'));
  assert.ok(fs.statSync(d).isDirectory());
  const f = path.join(d, '测试 file.txt');
  await fsp.writeFile(f, 'hello');
  assert.equal(await fsp.readFile(f, 'utf8'), 'hello');
});
