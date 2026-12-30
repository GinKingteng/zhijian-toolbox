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

// ── 按工具定位主进程（2026-12-31 新增）──────────────────────────────────────
// 原断言只查 key 是否在整份实现源码里出现，通用名（password/size/quality/format）会被别的工具命中。
// 这里从 electron/main.mjs 的 callCore switch 按工具提取 case 块（到下一个同级 case/default 为止，
// 含 fallthrough 共用块），要求该工具的每个目录选项 key 在自己的 case 块里被引用；
// 块内 `...o` / `...options` 是把整包选项明确透传给核心的通用路由，视为已转发（例如 { ...o, ...base }）。
// 只有确属合理的非执行选项才允许进入 allowlist，且必须写明证据；过期条目会让测试失败，防止悄悄放宽门禁。
const MAIN_CASE_ALLOWLIST = new Map([
  // 只影响渲染层编辑器的呈现（visual / advanced 两种编辑界面），不参与主进程执行：
  // src/renderer/app.js 读取 ts.options.stepsMode 决定显示可视化步骤还是文本语法编辑器；
  // 实际执行始终由 steps 选项传入 multiStepImages。
  ['image-pipeline.stepsMode', '渲染层编辑模式（src/renderer/app.js 读取），不是执行参数'],
]);

function stripJsComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * 从 electron/main.mjs 的 callCore 函数中提取 toolId → case 块文本。
 * - 按 4 空格缩进的 `case '<id>':` / `default:` 识别同级 case（嵌套 switch 缩进更深，不会误切）；
 * - fallthrough（如 docx-compress / pptx-compress / xlsx-compress 共用一个块）：若某个 case 标签到下一个 case
 *   之间只有空白/其它 case 标签、没有代码，则把块的结束位置顺延到实际带代码的那组 case 之后。
 */
function extractCallCoreCaseBlocks(src) {
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => /^(?:async\s+)?function\s+callCore\s*\(/.test(l));
  assert.notEqual(start, -1, 'electron/main.mjs 缺少 callCore 函数');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^}/.test(lines[i])) { end = i; break; }
  }
  const labels = [];
  for (let i = start + 1; i < end; i += 1) {
    const m = lines[i].match(/^    (?:case\s+'([^']+)'|default)\s*:/);
    if (m) labels.push({ id: m[1] || 'default', line: i });
  }
  assert.ok(labels.length > 0, '未能从 callCore 提取到任何 case 块');
  const blocks = new Map();
  for (let idx = 0; idx < labels.length; idx += 1) {
    const lbl = labels[idx];
    if (!lbl.id || lbl.id === 'default') continue;
    let li = idx;
    for (;;) {
      const a = labels[li];
      const b = labels[li + 1];
      const chunk = lines.slice(a.line + 1, b ? b.line : end);
      const codeLines = chunk.filter((x) => x.trim() && !/^\s*(?:case\s+'[^']*'|default)\s*:\s*$/.test(x));
      if (codeLines.length > 0 || !b) break;
      li += 1; // 纯标签、无代码 → fallthrough，进入下一组
    }
    const b = labels[li + 1];
    blocks.set(lbl.id, stripJsComments(lines.slice(lbl.line, b ? b.line : end).join('\n')));
  }
  return blocks;
}

test('选项契约：主进程 callCore 按工具定位 case 块，每个目录选项都在该工具块内被读取/透传', () => {
  const mainPath = path.join(ROOT, 'electron', 'main.mjs');
  assert.ok(fs.existsSync(mainPath), '缺少 electron/main.mjs');
  const blocks = extractCallCoreCaseBlocks(fs.readFileSync(mainPath, 'utf8'));
  const missing = [];
  for (const tl of TOOLS) {
    const options = tl.options || [];
    if (!options.length) continue;
    const block = blocks.get(tl.id);
    if (!block) { missing.push(`${tl.id}:<main 缺 case>`); continue; }
    const forwardsAllOptions = /\.\.\.\s*(?:o|options)\b/.test(block);
    for (const opt of options) {
      const key = String(opt.key || '');
      if (!key) { missing.push(`${tl.id}:<empty>`); continue; }
      if (MAIN_CASE_ALLOWLIST.has(`${tl.id}.${key}`)) continue;
      if (forwardsAllOptions) continue;
      const re = new RegExp(`(^|[^A-Za-z0-9_$])${escapeRe(key)}([^A-Za-z0-9_$]|$)`);
      if (!re.test(block)) missing.push(`${tl.id}.${key}`);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `以下目录选项未在自己的 callCore case 块内出现（通用名不能靠别的工具命中）：${missing.join(', ')}`,
  );
  // allowlist 必须仍对应真实目录选项，防止过期条目悄悄放宽门禁
  for (const [entry, reason] of MAIN_CASE_ALLOWLIST) {
    assert.ok(typeof reason === 'string' && reason.trim(), `allowlist ${entry} 缺原因说明`);
    const dot = entry.lastIndexOf('.');
    const tid = entry.slice(0, dot);
    const key = entry.slice(dot + 1);
    const tool = TOOLS.find((t) => t.id === tid);
    assert.ok(tool && (tool.options || []).some((o) => o.key === key), `allowlist 过期：${entry} 不在目录中`);
  }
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
