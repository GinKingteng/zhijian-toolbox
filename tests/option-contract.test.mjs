// 选项契约：每个目录选项都必须在主进程/核心/渲染层之一被真正读取（不允许只在目录里出现、实现里没人用的死选项）。
// 2026-12-30 核心迭代新增 12 个工具与 P1 增强选项一并纳入。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, TOOL_COUNT } from '../src/core/tool-catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function readSources() {
  const files = [];
  const main = path.join(ROOT, 'electron', 'main.mjs');
  if (fs.existsSync(main)) files.push(main);
  const coreDir = path.join(ROOT, 'src', 'core');
  for (const f of fs.readdirSync(coreDir)) {
    if (!f.endsWith('.mjs')) continue;
    if (f === 'tool-catalog.mjs') continue; // 目录定义本身不算“被读取”
    files.push(path.join(coreDir, f));
  }
  const renderer = path.join(ROOT, 'src', 'renderer', 'app.js');
  if (fs.existsSync(renderer)) files.push(renderer);
  return files.map((f) => fs.readFileSync(f, 'utf8'));
}

test('选项契约：每个目录选项 key 在实现里都被读取（无死选项）', () => {
  const sources = readSources();
  const dead = [];
  for (const tl of TOOLS) {
    for (const opt of tl.options || []) {
      const key = String(opt.key || '');
      if (!key) { dead.push(`${tl.id}:<empty>`); continue; }
      const re = new RegExp(`(^|[^A-Za-z0-9_$])${escapeRe(key)}([^A-Za-z0-9_$]|$)`);
      if (!sources.some((s) => re.test(s))) dead.push(`${tl.id}.${key}`);
    }
  }
  assert.deepEqual(dead, [], `目录里有未被任何实现读取的选项：${dead.join(', ')}`);
});

test('2026-12-30 新增工具都在目录里且选项 key 符合契约', () => {
  const expectNew = {
    'pdf-to-markdown': ['ocrScanned', 'mergeParagraphs', 'password'],
    'pdf-bookmarks': ['action', 'format', 'bookmarks', 'password'],
    'zip-tool': ['action', 'filename'],
    'pdf-fill-batch': ['nameColumn', 'flatten', 'matchLoose', 'password'],
    'pdf-visual-organize': ['plan', 'password'],
    'file-duplicates': ['action', 'moveDir', 'match', 'threshold', 'blurDetect', 'keepBy'],
    'qr-code': ['action', 'text', 'size', 'level', 'contentColumn', 'nameColumn'],
    'image-ico': ['sizes', 'square'],
    'image-effects': ['radius', 'shadow', 'shadowBlur', 'shadowOpacity', 'shadowOffsetY', 'borderWidth', 'borderColor', 'format'],
    'office-to-image': ['format', 'dpi'],
    'office-to-text': ['tabular'],
    'file-organize': ['layout', 'rules', 'dryRun'],
    'pdf-stamp-batch': ['action', 'layout', 'nameColumn', 'password'],
    'table-merge': ['action', 'keyColumn', 'valueColumns', 'maskColumns', 'maskMode', 'outputName', 'skipRows'],
    'ocr-extract': ['types', 'languages', 'pages', 'password'],
  };
  for (const [id, keys] of Object.entries(expectNew)) {
    const tl = TOOLS.find((t) => t.id === id);
    assert.ok(tl, `缺工具 ${id}`);
    assert.ok(tl.name.zh && tl.name.en && tl.desc.zh && tl.desc.en, `${id} 缺中英文名称/描述`);
    const got = (tl.options || []).map((o) => o.key);
    assert.deepEqual(got, keys, `${id} 选项 key 与契约不一致`);
    for (const o of tl.options || []) {
      assert.ok(o.label && o.label.zh && o.label.en, `${id}.${o.key} 缺中英标签`);
      if (o.type === 'select') assert.ok(Array.isArray(o.choices) && o.choices.length >= 2, `${id}.${o.key} 选项集不完整`);
    }
  }
  assert.equal(TOOL_COUNT, 60);
});

test('每个 PDF 输入工具都有统一的 password 选项（加密 PDF 全链路）', () => {
  const pdfTools = TOOLS.filter((t) => t.cat === 'pdf' || t.kind === 'pdfs');
  const noPw = pdfTools.filter((t) => !(t.options || []).some((o) => o.key === 'password')).map((t) => t.id);
  assert.deepEqual(noPw, [], `缺 password 选项：${noPw.join(', ')}`);
  // PDF 分类 22 个 + 图片类里的 pdf-to-images（PDF 输入）
  assert.ok(pdfTools.length >= 23);
});

test('第二轮真实场景修复选项都在目录里（可读性保护/水印参数/合版/去空格/表格导入/书签保留/页码/清空元数据/自定义归类）', () => {
  const has = (id, key) => {
    const tl = TOOLS.find((t) => t.id === id);
    return !!tl && (tl.options || []).some((o) => o.key === key);
  };
  for (const [id, key] of [
    ['image-compress', 'protectReadability'],
    ['image-watermark', 'marginPct'], ['image-watermark', 'imageWidthPct'],
    ['image-idphoto', 'layoutMode'], ['image-idphoto', 'perSheet'],
    ['batch-rename', 'cleanSpaces'],
    ['table-convert', 'skipRows'], ['table-convert', 'textColumns'],
    ['pdf-merge', 'keepSourceBookmarks'],
    ['pdf-page-numbers', 'pages'], ['pdf-page-numbers', 'format'],
    ['pdf-metadata', 'clearAll'],
    ['file-organize', 'rules'],
  ]) assert.ok(has(id, key), `缺第二轮选项 ${id}.${key}`);
  const fmt = TOOLS.find((t) => t.id === 'pdf-page-numbers').options.find((o) => o.key === 'format');
  assert.ok(fmt.choices.some((c) => c.value === 'zhN'), 'pdf-page-numbers 缺 zhN 样式');
  const org = TOOLS.find((t) => t.id === 'file-organize').options.find((o) => o.key === 'layout');
  assert.ok(org.choices.some((c) => c.value === 'custom'), 'file-organize 缺 custom 方式');
});

test('增强选项都在目录里（P1 清单）', () => {
  const has = (id, key) => {
    const tl = TOOLS.find((t) => t.id === id);
    return !!tl && (tl.options || []).some((o) => o.key === key);
  };
  for (const [id, key] of [
    ['pdf-merge', 'addBookmarks'], ['pdf-split', 'mode'], ['pdf-compress', 'targetSize'], ['pdf-compress', 'keepTextLayer'],
    ['pdf-repair', 'mode'], ['image-to-pdf', 'perPage'], ['image-to-pdf', 'pageNumbers'],
    ['image-pipeline', 'stepsMode'], ['batch-rename', 'pattern'],
  ]) assert.ok(has(id, key), `缺增强选项 ${id}.${key}`);
  const splitMode = TOOLS.find((t) => t.id === 'pdf-split').options.find((o) => o.key === 'mode');
  assert.ok(splitMode.choices.some((c) => c.value === 'bookmarks'), 'pdf-split.mode 缺 bookmarks 选项');
});
