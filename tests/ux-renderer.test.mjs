// 指间轻转 · 渲染层交互回归（不启动 Electron）：搜索统一、⌘K 空查询去重、i18n 错误码覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRINGS } from '../src/renderer/i18n.js';
import { TOOLS, CATEGORIES } from '../src/core/tool-catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8');
function sliceBetween(startMarker, endMarker) {
  const a = APP.indexOf(startMarker);
  const b = APP.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `app.js 缺少区段：${startMarker}`);
  return APP.slice(a, b);
}
const uniq = (arr) => { const out = []; const seen = new Set(); for (const x of arr || []) { if (x == null) continue; const k = String(x); if (seen.has(k)) continue; seen.add(k); out.push(x); } return out; };
const l10n = (o, l, f) => { if (!o) return f || ''; if (typeof o === 'string') return o; return o[l] || o[l === 'en-US' ? 'en' : 'zh'] || o.zh || o.en || f || ''; };
const catById = (id) => CATEGORIES.find((c) => c.id === id) || null;
const catName = (c) => l10n(c && c.name, 'zh-CN');
const toolById = (id) => TOOLS.find((t) => t.id === id) || null;
const catTools = (id) => TOOLS.filter((t) => t.cat === id);
const toolName = (tl) => l10n(tl && tl.name, 'zh-CN') || (tl && tl.id) || '';
const toolDesc = (tl) => l10n(tl && tl.desc, 'zh-CN') || '';
const historySort = (l) => (l || []).slice();
const state = { tools: TOOLS, categories: CATEGORIES, history: [{ tool: 'image-compress' }, { tool: 'pdf-merge' }, { tool: 'image-compress' }], presetMeta: { defaults: {}, pins: [] } };
const fakeT = (k, vars) => (vars && vars.n !== undefined ? `${k}:${vars.n}` : k);

function loadApi() {
  const searchCode = sliceBetween('/* ---------- 搜索：工具页与 ⌘K', 'function toolCardsHtml');
  const paletteCode = sliceBetween('function recentToolIds()', 'function renderPalette()');
  return new Function(
    'uniq', 'l10n', 'catName', 'catById', 'state', 'toolById', 'catTools', 'toolName', 'toolDesc', 'historySort', 't',
    `${searchCode}\n${paletteCode}\nreturn { toolMatches, buildPaletteGroups, recentToolIds, searchTokens };`,
  )(uniq, l10n, catName, catById, state, toolById, catTools, toolName, toolDesc, historySort, fakeT);
}
const api = loadApi();
const idsFor = (q) => TOOLS.filter((tl) => api.toolMatches(tl, q)).map((t) => t.id);
const has = (list, id) => list.includes(id);

test('搜索统一：分词 + 同义词 + 别名，转 Word / 转 pdf / 改名 / 表格 等用例命中正确', () => {
  const zWord = idsFor('转 Word');
  assert.ok(has(zWord, 'pdf-to-word'), '转 Word 应命中 PDF 转 Word');
  assert.ok(has(zWord, 'office-to-pdf'), '转 Word 应命中 Office 转 PDF');
  assert.equal(has(zWord, 'pdf-encrypt'), false, 'password 不应被 word 误命中');
  assert.equal(has(zWord, 'ocr-recognize'), false, '转成 TXT 或 Word 不应被当作"转 Word"');

  for (const q of ['转 pdf', '转pdf']) {
    const zPdf = idsFor(q);
    // 2026-12-30：新增的 Office 转图片/文本会先经 PDF，按“转 pdf”搜索一并命中；PDF 转 Word/图片不命中。
    assert.deepEqual(zPdf.sort(), ['image-to-pdf', 'office-to-image', 'office-to-pdf', 'office-to-text'], `${q} 只应命中会“转成 PDF”的工具`);
    assert.equal(has(zPdf, 'pdf-to-word'), false);
    assert.equal(has(zPdf, 'pdf-to-images'), false);
  }
  for (const q of ['转word', '转 word']) {
    const z = idsFor(q);
    assert.ok(has(z, 'pdf-to-word'));
    assert.ok(has(z, 'office-to-pdf'));
  }
  assert.deepEqual(idsFor('改名'), ['batch-rename']);
  const table = idsFor('表格');
  assert.ok(has(table, 'pdf-to-excel'));
  assert.ok(has(table, 'ocr-table'));
  assert.equal(has(table, 'xlsx-compress'), false, 'Excel 压缩不应被"表格"误命中');
  assert.ok(has(table, 'pdf-to-word'), 'PDF 转 Word 可把简单表格转成 Word 表格，应命中“表格”');
  // 新工具描述里出现“合并 PDF”相关字样（书签/工作台说明），因此只断言 pdf-merge 必中且不误伤无关工具
  const mergedPdf = idsFor('合并 PDF');
  assert.ok(has(mergedPdf, 'pdf-merge'));
  assert.equal(has(mergedPdf, 'image-to-pdf'), false);
  const pw = idsFor('密码');
  assert.ok(has(pw, 'pdf-encrypt') && has(pw, 'pdf-remove-password'));
  // 空查询在工具页不做过滤（由调用方决定展示全部），匹配函数返回 true
  assert.equal(api.toolMatches(TOOLS[0], '  '), true);
});

test('⌘K 空查询去重：每个工具只出现一次，flat 与唯一 id 数一致', () => {
  const built = api.buildPaletteGroups('');
  const ids = built.flat.map((x) => x.id);
  assert.equal(ids.length, new Set(ids).size, 'flat 不应有重复项');
  const toolIds = ids.filter((id) => !String(id).startsWith('cmd:'));
  assert.equal(toolIds.length, TOOLS.length, '每个工具应恰好出现一次');
  assert.equal(new Set(toolIds).size, TOOLS.length);
  const rec = api.recentToolIds();
  for (const id of rec) assert.equal(toolIds.filter((x) => x === id).length, 1, `最近使用 ${id} 不应在分类组重复`);
  assert.equal(ids.length, TOOLS.length + 5, '空查询 = 工具 + 5 个快捷入口');
});

test('⌘K 有输入时与工具页共用同一匹配；命令按名称/描述/关键词命中', () => {
  const built = api.buildPaletteGroups('转 Word');
  const tools = built.flat.filter((x) => x.kind === 'tool').map((x) => x.id).sort();
  assert.deepEqual(tools, idsFor('转 Word').sort());
  const cmd = api.buildPaletteGroups('队列').flat.filter((x) => x.kind === 'cmd').map((x) => x.id);
  assert.deepEqual(cmd, ['cmd:queue']);
});

test('i18n：每条 zh/en 成对非空，所有 UserError 错误码都有 err.* 文案', () => {
  for (const [key, v] of Object.entries(STRINGS)) {
    assert.ok(Array.isArray(v) && v.length === 2 && v[0] && v[1], `文案 ${key} 缺少中文或英文`);
  }
  const files = [
    ...fs.readdirSync(path.join(ROOT, 'electron')).filter((f) => f.endsWith('.mjs')).map((f) => `electron/${f}`),
    ...fs.readdirSync(path.join(ROOT, 'src/core')).filter((f) => f.endsWith('.mjs')).map((f) => `src/core/${f}`),
  ];
  const codes = new Set();
  for (const rel of files) {
    const s = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of s.matchAll(/UserError\('([A-Z_0-9]+)'/g)) codes.add(m[1]);
  }
  const missing = [...codes].filter((c) => !Object.prototype.hasOwnProperty.call(STRINGS, `err.${c}`));
  assert.deepEqual(missing, [], `以下错误码缺少 err.* 文案：${missing.join(', ')}`);
  for (const k of ['kind.tables', 'kind.texts', 'err.XFA_FORM', 'err.ALL_PAGES_SKIPPED', 'err.GENERIC', 'err.CANCELLED']) {
    assert.ok(STRINGS[k], `缺少必需文案 ${k}`);
  }
  // 工具数改为随目录动态传入 {n}（2026-12-30 从 45 增到 57），中英文案都保留占位符或写明 57。
  const atc = String(STRINGS['wb.allToolsCount'][0]) + '|' + String(STRINGS['wb.allToolsCount'][1]);
  assert.ok(/\{n\}/.test(atc) || atc.includes('57'), '工具总数文案应动态传 {n} 或写明 57');
});

test('渲染层源码：密码类选项渲染为掩码输入；隐私脱敏函数覆盖驼峰与嵌套', () => {
  assert.ok(/type="password"/.test(APP) && /pass\(word\)\?\|pwd\|密码/.test(APP), 'renderOption 应对 password 类选项使用掩码输入');
  const privacyCode = sliceBetween('const SENSITIVE_KEY_RE', 'function uid(');
  const priv = new Function('LS', `${privacyCode}\nreturn { stripSensitiveDeep, sanitizeOptionsMap, isSensitiveKey };`)({});
  const raw = { password: 'a', userPassword: 'b', ownerPassword: 'c', PDFPassword: 'd', apiToken: 'e', mySecret: 'f', owner_password: 'g', '打开密码': 'h', normal: 1, nested: { password: 'x', keep: 'y' }, arr: [{ token: 't', ok: true }] };
  const out = priv.stripSensitiveDeep(raw);
  assert.deepEqual(out, { normal: 1, nested: { keep: 'y' }, arr: [{ ok: true }] });
  assert.deepEqual(priv.sanitizeOptionsMap(null), {});
});
