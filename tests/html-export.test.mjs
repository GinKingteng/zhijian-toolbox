// 指间轻转 · 「编辑网页」后端（electron/html-export.mjs）单测：表格读取、导出路径、本地资源复制、
// folder/zip/html 导出、URL 绝对化与打开、模板、zip/目录加载。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {
  readTable, parseCsv, defaultExportPath, ensureExportExtension, assertExportTarget,
  extractHtmlReferences, extractCssReferences, resolveLocalAssets, copyAssets, writeHtmlSite,
  zipFolder, exportHtmlFile, exportFolder, exportZip, exportPng, exportPdf,
  absolutizeHtml, nameFromHtml, openUrlHtml, createHtmlTemplate, findHtmlEntry, loadHtmlEntry,
  EXPORT_DIR_NAME, TABLE_MAX_ROWS, TEMPLATE_NAMES, MAX_URL_LENGTH,
} from '../electron/html-export.mjs';

function mkTmp(t, prefix = 'zhijian-html-export-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

// ───────────────────────────── 表格读取 ─────────────────────────────

test('parseCsv：UTF-8 BOM、引号字段、引号内逗号/换行、"" 转义、CRLF', () => {
  const rows = parseCsv('\ufeff名称,价格\r\n"苹果, 红",3\r\n"多\n行","说""好"""\r\n');
  assert.deepEqual(rows, [
    ['名称', '价格'],
    ['苹果, 红', '3'],
    ['多\n行', '说"好"'],
  ]);
  assert.deepEqual(parseCsv('a,b\n1,2'), [['a', 'b'], ['1', '2']]);
  assert.deepEqual(parseCsv('single'), [['single']]);
  assert.deepEqual(parseCsv('a,,c\n'), [['a', '', 'c']]);
});

test('readTable：CSV 跳过空行、返回真实 totalRows 与明细行', async (t) => {
  const dir = mkTmp(t);
  const file = path.join(dir, '名单.csv');
  fs.writeFileSync(file, '\ufeff姓名,备注\r\n张三,"第一行\n第二行"\r\n,\r\n   ,  \r\n李四,"带,逗号"\r\n');
  const r = await readTable(file);
  assert.deepEqual(r.rows, [
    ['姓名', '备注'],
    ['张三', '第一行\n第二行'],
    ['李四', '带,逗号'],
  ]);
  assert.equal(r.totalRows, 3);
  assert.ok(r.sheetName.includes('名单'), 'sheetName 应来自文件名: ' + r.sheetName);
});

test('readTable：CSV 超过 2000 行时仅返回前 2000 行，totalRows 为真实总数', async (t) => {
  const dir = mkTmp(t);
  const file = path.join(dir, 'big.csv');
  const lines = ['列A,列B'];
  for (let i = 1; i <= 2105; i += 1) lines.push(`第${i}行,${i}`);
  fs.writeFileSync(file, lines.join('\n'));
  const r = await readTable(file);
  assert.equal(TABLE_MAX_ROWS, 2000);
  assert.equal(r.totalRows, 2106);
  assert.equal(r.rows.length, 2000);
  assert.equal(r.rows[0][0], '列A');
  assert.equal(r.rows[1999][0], '第1999行');
  assert.equal(r.rows[1999][1], '1999');
});

test('readTable：xlsx 读取首个可见工作表、跳过空行、单元格转为字符串', async (t) => {
  const dir = mkTmp(t);
  const file = path.join(dir, '销售 数据.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('销售表');
  ws.getCell('A1').value = '产品';
  ws.getCell('B1').value = '数量';
  ws.getCell('A2').value = '苹果';
  ws.getCell('B2').value = 42;
  // 第 3 行留空
  ws.getCell('A4').value = '香蕉';
  ws.getCell('B4').value = 0;
  ws.getCell('C4').value = new Date(Date.UTC(2026, 0, 2));
  await wb.xlsx.writeFile(file);
  const r = await readTable(file);
  assert.equal(r.sheetName, '销售表');
  assert.equal(r.totalRows, 3);
  assert.equal(r.rows.length, 3);
  assert.deepEqual(r.rows[0], ['产品', '数量', '']);
  assert.deepEqual(r.rows[1], ['苹果', '42', '']);
  assert.equal(r.rows[2][0], '香蕉');
  assert.equal(r.rows[2][1], '0');
});

test('readTable：缺文件 NO_FILES；坏文件/不支持类型/空文件 BAD_TABLE', async (t) => {
  const dir = mkTmp(t);
  await assert.rejects(() => readTable(''), (e) => e.code === 'NO_FILES');
  await assert.rejects(() => readTable(path.join(dir, '不存在.xlsx')), (e) => e.code === 'NO_FILES');
  const bad = path.join(dir, '坏表格.xlsx');
  fs.writeFileSync(bad, 'this is definitely not a xlsx file');
  await assert.rejects(() => readTable(bad), (e) => e.code === 'BAD_TABLE' && /读不出来/.test(e.message));
  const txt = path.join(dir, 'a.txt');
  fs.writeFileSync(txt, 'a,b');
  await assert.rejects(() => readTable(txt), (e) => e.code === 'BAD_TABLE');
  const empty = path.join(dir, 'empty.csv');
  fs.writeFileSync(empty, '');
  await assert.rejects(() => readTable(empty), (e) => e.code === 'BAD_TABLE');
  const blank = path.join(dir, 'blank.csv');
  fs.writeFileSync(blank, ',,\n , \n');
  await assert.rejects(() => readTable(blank), (e) => e.code === 'BAD_TABLE');
});

// ───────────────────────────── 导出路径与目标校验 ─────────────────────────────

test('defaultExportPath：源文件同目录「指间轻转输出」/ 原名-已修改 + 后缀，重名递增', (t) => {
  const dir = mkTmp(t);
  const source = path.join(dir, '我的 页面.html');
  const root = path.join(dir, EXPORT_DIR_NAME);
  assert.equal(EXPORT_DIR_NAME, '指间轻转输出');
  assert.equal(defaultExportPath({ format: 'folder', sourcePath: source }), path.join(root, '我的 页面-已修改'));
  assert.equal(defaultExportPath({ format: 'zip', sourcePath: source }), path.join(root, '我的 页面-已修改.zip'));
  assert.equal(defaultExportPath({ format: 'pdf', sourcePath: source }), path.join(root, '我的 页面-已修改.pdf'));
  assert.equal(defaultExportPath({ format: 'png', sourcePath: source }), path.join(root, '我的 页面-已修改.png'));
  assert.equal(defaultExportPath({ format: 'html', sourcePath: source }), path.join(root, '我的 页面-已修改.html'));
  // 不写入源文件所在目录：结果永远在子目录里
  assert.notEqual(path.dirname(defaultExportPath({ format: 'html', sourcePath: source })), path.dirname(source));

  // 无源目录 → documentsDir
  const docs = path.join(dir, '文档');
  assert.equal(defaultExportPath({ format: 'html', sourcePath: '', documentsDir: docs }), path.join(docs, EXPORT_DIR_NAME, '网页-已修改.html'));
  assert.equal(defaultExportPath({ format: 'pdf', sourcePath: 'relative.xhtml', documentsDir: docs }), path.join(docs, EXPORT_DIR_NAME, 'relative-已修改.pdf'));

  // 重名递增
  fs.mkdirSync(path.join(root, '我的 页面-已修改'), { recursive: true });
  assert.equal(defaultExportPath({ format: 'folder', sourcePath: source }), path.join(root, '我的 页面-已修改 (1)'));
  fs.mkdirSync(path.join(root, '我的 页面-已修改 (1)'));
  assert.equal(defaultExportPath({ format: 'folder', sourcePath: source }), path.join(root, '我的 页面-已修改 (2)'));
  write(path.join(root, '我的 页面-已修改.pdf'), 'x');
  assert.equal(defaultExportPath({ format: 'pdf', sourcePath: source }), path.join(root, '我的 页面-已修改 (1).pdf'));

  // suggestedName
  assert.equal(defaultExportPath({ format: 'html', sourcePath: source, suggestedName: '产品介绍' }), path.join(root, '产品介绍-已修改.html'));
  assert.equal(defaultExportPath({ format: 'png', sourcePath: source, suggestedName: '旧版-已修改.png' }), path.join(root, '旧版-已修改.png'));
  assert.throws(() => defaultExportPath({ format: 'exe', sourcePath: source }), (e) => e.code === 'BAD_FORMAT');
});

test('ensureExportExtension：只补/保留对应后缀；folder 不加后缀', () => {
  assert.equal(ensureExportExtension('/x/a', 'pdf'), '/x/a.pdf');
  assert.equal(ensureExportExtension('/x/a.PDF', 'pdf'), '/x/a.PDF');
  assert.equal(ensureExportExtension('/x/a.pdf', 'pdf'), '/x/a.pdf');
  assert.equal(ensureExportExtension('/x/a', 'zip'), '/x/a.zip');
  assert.equal(ensureExportExtension('/x/a', 'png'), '/x/a.png');
  assert.equal(ensureExportExtension('/x/a', 'html'), '/x/a.html');
  assert.equal(ensureExportExtension('/x/a.htm', 'html'), '/x/a.htm');
  assert.equal(ensureExportExtension('/x/a', 'folder'), '/x/a');
});

test('assertExportTarget：不覆盖源文件、不写回源目录（folder 可为源目录子目录）', (t) => {
  const dir = mkTmp(t);
  const src = path.join(dir, 'page.html');
  fs.writeFileSync(src, '<html></html>');
  const sub = path.join(dir, EXPORT_DIR_NAME, 'page-已修改');
  const code = (c) => (e) => e.code === c;

  assert.throws(() => assertExportTarget({ format: 'html', sourcePath: src, outputPath: src }), code('OVERWRITE_SOURCE'));
  assert.equal(assertExportTarget({ format: 'html', sourcePath: src, outputPath: src, confirmOverwrite: true }), path.resolve(src));
  assert.throws(() => assertExportTarget({ format: 'html', sourcePath: src, outputPath: path.join(dir, 'copy.html') }), code('BAD_PATH'));
  assert.equal(assertExportTarget({ format: 'html', sourcePath: src, outputPath: path.join(sub, 'x.html') }), path.join(sub, 'x.html'));
  assert.throws(() => assertExportTarget({ format: 'png', sourcePath: src, outputPath: path.join(dir, 'x.png') }), code('BAD_PATH'));
  assert.equal(assertExportTarget({ format: 'png', sourcePath: src, outputPath: path.join(dir, EXPORT_DIR_NAME, 'x.png') }), path.join(dir, EXPORT_DIR_NAME, 'x.png'));
  assert.throws(() => assertExportTarget({ format: 'folder', sourcePath: src, outputPath: dir }), code('BAD_PATH'));
  assert.equal(assertExportTarget({ format: 'folder', sourcePath: src, outputPath: sub }), path.join(sub));
  assert.throws(() => assertExportTarget({ format: 'zip', sourcePath: src, outputPath: src }), code('OVERWRITE_SOURCE'));
  assert.throws(() => assertExportTarget({ format: 'docx', sourcePath: src, outputPath: sub }), code('BAD_FORMAT'));
  assert.throws(() => assertExportTarget({ format: 'html', sourcePath: src, outputPath: '' }), code('BAD_PATH'));
  // 没有 sourcePath 时不做源目录限制
  assert.equal(assertExportTarget({ format: 'pdf', sourcePath: '', outputPath: path.join(dir, 'a.pdf') }), path.join(dir, 'a.pdf'));
});

// ───────────────────────────── 本地资源解析 / 复制 ─────────────────────────────

function buildSiteFixture(t) {
  const root = mkTmp(t);
  const srcDir = path.join(root, '源 网页');
  fs.mkdirSync(srcDir, { recursive: true });
  write(path.join(root, 'outside.txt'), 'OUTSIDE');
  write(path.join(srcDir, 'img', 'hero.png'), 'PNG-1');
  write(path.join(srcDir, 'img', 'hero@2x.png'), 'PNG-2');
  write(path.join(srcDir, 'img', 'bg.svg'), '<svg/>');
  write(path.join(srcDir, 'img', '中文 图片.png'), 'PNG-ZH');
  write(path.join(srcDir, 'fonts', 'a.woff2'), 'FONT-A');
  write(path.join(srcDir, 'css', 'more.css'), '.more{background:url(\'../img/bg.svg\')}\n');
  write(path.join(srcDir, 'css', 'site.css'), [
    '@import "more.css";',
    'body{background:url("../img/hero.png")}',
    '@font-face{font-family:x;src:url(../fonts/a.woff2) format("woff2")}',
    '.ext{background:url(https://cdn.example.com/x.png)}',
    '.miss{background:url(../img/not-there.png)}',
    '.data{background:url(data:image/png;base64,AAAA)}',
  ].join('\n'));
  write(path.join(srcDir, 'app.js'), 'console.log(1);');
  write(path.join(srcDir, 'not-referenced.txt'), '不再使用的旧资料');
  write(path.join(srcDir, 'page.html'), '<html><body>源文件</body></html>');
  const html = [
    '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>测试页</title>',
    '<link rel="stylesheet" href="css/site.css">',
    '<style>.inline{background:url("img/hero.png")}</style>',
    '</head><body>',
    '<img src="img/hero.png" srcset="img/hero.png 1x, img/hero@2x.png 2x">',
    '<img src="img/%E4%B8%AD%E6%96%87%20%E5%9B%BE%E7%89%87.png">',
    '<p style="background-image:url(\'img/hero.png\')">hi</p>',
    '<img src="img/not-there.png"><img src="../outside.txt"><img src="/etc/passwd">',
    '<img src="data:image/png;base64,AAAA"><img src="https://example.com/remote.png">',
    '<a href="https://example.com/go">外链</a><a href="#top">锚点</a>',
    '<script src="app.js"></script>',
    '<script>var inline = "img/hero.png";</script>',
    '</body></html>',
  ].join('\n');
  return { root, srcDir, srcPath: path.join(srcDir, 'page.html'), html };
}

test('extractHtmlReferences / extractCssReferences：收集静态引用，跳过注释与脚本正文', () => {
  const html = '<link href="a.css"><img src="b.png" srcset="c.png 1x, d.png 2x"><p style="background:url(\'e.png\')"></p>'
    + '<style>.x{background:url(f.png)}</style><script src="g.js"></script><script>var s = "<img src=\'nope.png\'>";</script>'
    + '<!-- <img src="comment.png"> --><div data-bg="h.png" poster="i.jpg"></div>';
  const refs = extractHtmlReferences(html);
  for (const want of ['a.css', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png', 'g.js']) assert.ok(refs.includes(want), '缺少 ' + want + ': ' + JSON.stringify(refs));
  assert.ok(!refs.includes('nope.png'));
  assert.ok(!refs.includes('comment.png'));
  assert.deepEqual(extractCssReferences('@import "a.css"; .x{background:url(b.png)} .y{background:url(\'c.png\')} .z{background:url("d.png")}'), ['b.png', 'c.png', 'd.png', 'a.css']);
});

test('resolveLocalAssets：只返回源目录内存在的本地文件（解引用、srcset、style、<style>、解码 %XX）', async (t) => {
  const { srcDir, html } = buildSiteFixture(t);
  const got = await resolveLocalAssets(html, srcDir);
  const rels = got.map((a) => a.rel).sort();
  assert.deepEqual(rels, ['app.js', 'css/site.css', 'img/hero.png', 'img/hero@2x.png', 'img/中文 图片.png'].sort());
  for (const a of got) {
    assert.ok(path.isAbsolute(a.abs));
    assert.ok(fs.existsSync(a.abs));
    assert.ok(!a.rel.includes('..'));
  }
  // 不存在的目录 / 空白目录安全返回
  assert.deepEqual(await resolveLocalAssets(html, path.join(srcDir, '不存在')), []);
  assert.deepEqual(await resolveLocalAssets(html, ''), []);
  assert.deepEqual(await resolveLocalAssets('<img src="a.png">', srcDir), []);
});

test('copyAssets：递归复制被引用 CSS 的 url()/@import 资源，保持相对路径，跳过外部/缺失/逃逸文件', async (t) => {
  const { srcDir, html } = buildSiteFixture(t);
  const out = path.join(srcDir, EXPORT_DIR_NAME, 'page-已修改');
  const r = await copyAssets({ html, sourceDir: srcDir, outDir: out, entryName: 'page.html' });
  const rels = r.copied.map((c) => c.rel).sort();
  assert.deepEqual(rels, ['app.js', 'css/more.css', 'css/site.css', 'fonts/a.woff2', 'img/bg.svg', 'img/hero.png', 'img/hero@2x.png', 'img/中文 图片.png'].sort());
  assert.equal(r.files, rels.length);
  for (const c of r.copied) assert.ok(fs.existsSync(c.dest), '应已写入 ' + c.dest);
  assert.equal(fs.readFileSync(path.join(out, 'fonts', 'a.woff2'), 'utf8'), 'FONT-A');
  assert.equal(fs.readFileSync(path.join(out, 'img', 'bg.svg'), 'utf8'), '<svg/>');
  assert.ok(!fs.existsSync(path.join(out, 'not-referenced.txt')));
  assert.ok(!fs.existsSync(path.join(out, 'outside.txt')));
  assert.ok(!fs.existsSync(path.join(srcDir, EXPORT_DIR_NAME, 'outside.txt')));
});

test('writeHtmlSite：入口用源文件名（非 html 源则 index.html），files 含入口，size 为写入内容总字节', async (t) => {
  const { srcDir, srcPath, html } = buildSiteFixture(t);
  const out1 = path.join(srcDir, EXPORT_DIR_NAME, 'page-已修改');
  const r1 = await writeHtmlSite({ html, sourcePath: srcPath, outDir: out1 });
  assert.equal(r1.entryName, 'page.html');
  assert.equal(fs.readFileSync(path.join(out1, 'page.html'), 'utf8'), html);
  assert.equal(r1.files, 9);
  assert.ok(r1.list.includes('page.html') && r1.list.includes('css/more.css'));
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  const assetBytes = ['app.js', 'css/more.css', 'css/site.css', 'fonts/a.woff2', 'img/bg.svg', 'img/hero.png', 'img/hero@2x.png', 'img/中文 图片.png']
    .reduce((n, rel) => n + fs.statSync(path.join(srcDir, rel)).size, 0);
  assert.equal(r1.size, htmlBytes + assetBytes);

  const out2 = path.join(srcDir, EXPORT_DIR_NAME, 'zip-已修改');
  const r2 = await writeHtmlSite({ html, sourcePath: path.join(srcDir, '原始.zip'), outDir: out2 });
  assert.equal(r2.entryName, 'index.html');
  assert.ok(fs.existsSync(path.join(out2, 'index.html')));

  // 没有任何可解析资源时仅写入口 html
  const plainOut = path.join(srcDir, EXPORT_DIR_NAME, 'plain');
  const r3 = await writeHtmlSite({ html: '<p>纯文字</p>', sourcePath: srcPath, outDir: plainOut });
  assert.equal(r3.files, 1);
  assert.deepEqual(fs.readdirSync(plainOut), ['page.html']);
});

// ───────────────────────────── 导出：html / folder / zip / png / pdf ─────────────────────────────

test('exportHtmlFile：写入 html 文件并返回 path/outDir/name/size', async (t) => {
  const dir = mkTmp(t);
  const out = path.join(dir, EXPORT_DIR_NAME, 'a-已修改.html');
  const html = '<!doctype html><html><body>已修改</body></html>';
  const r = await exportHtmlFile({ html, outputPath: out });
  assert.deepEqual(r, { path: path.resolve(out), outDir: path.resolve(path.dirname(out)), name: 'a-已修改.html', size: Buffer.byteLength(html, 'utf8') });
  assert.equal(fs.readFileSync(out, 'utf8'), html);
  // 非源文件目标允许覆盖已有导出
  const r2 = await exportHtmlFile({ html: '<p>第二次</p>', outputPath: out });
  assert.equal(fs.readFileSync(out, 'utf8'), '<p>第二次</p>');
  assert.equal(r2.size, Buffer.byteLength('<p>第二次</p>', 'utf8'));
  await assert.rejects(() => exportHtmlFile({ html: 'x', outputPath: '' }), (e) => e.code === 'BAD_PATH');
});

test('exportHtmlFile：给来源路径时把本地样式、图片、脚本内联，单网页可独立打开', async (t) => {
  const dir = mkTmp(t);
  const srcDir = path.join(dir, 'site');
  const srcPath = path.join(srcDir, 'index.html');
  write(path.join(srcDir, 'assets', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  write(path.join(srcDir, 'assets', 'a.css'), '.a{background:url("pic.png")}');
  write(path.join(srcDir, 'app.js'), 'window.__hello=1;');
  const html = '<!doctype html><html><head><link rel="stylesheet" href="assets/a.css"></head><body><h1>Hi</h1><img src="assets/pic.png"><script src="app.js"></script></body></html>';
  write(srcPath, html);
  const out = path.join(dir, 'single.html');
  const r = await exportHtmlFile({ html, outputPath: out, sourcePath: srcPath });
  const saved = fs.readFileSync(out, 'utf8');
  assert.equal(r.size, Buffer.byteLength(saved, 'utf8'));
  assert.ok(saved.includes('data:image/png;base64,'), '图片没内联');
  assert.ok(saved.includes('data:image/png;base64,'), 'CSS 图片没内联');
  assert.ok(saved.includes('background:url("data:image/png;base64,'), 'CSS url 没内联');
  assert.ok(saved.includes('window.__hello=1;'), '脚本没内联');
  assert.ok(!saved.includes('src="assets/pic.png"'));
  assert.ok(!saved.includes('href="assets/a.css"'));
  assert.ok(!saved.includes('src="app.js"'));
  assert.ok(!saved.includes('file://'));
});

test('exportFolder：写入口 + 被引用本地资源，返回 files 为写入文件总数，不复制整个目录', async (t) => {
  const { root, srcDir, srcPath, html } = buildSiteFixture(t);
  const out = path.join(srcDir, EXPORT_DIR_NAME, 'page-已修改');
  const r = await exportFolder({ html, sourcePath: srcPath, outputPath: out });
  assert.equal(r.path, out);
  assert.equal(r.outDir, out);
  assert.equal(r.name, 'page-已修改');
  assert.equal(r.files, 9);
  assert.equal(typeof r.size, 'number');
  assert.equal(r.size, fs.statSync(path.join(out, 'img', 'hero.png')).size + Buffer.byteLength(html, 'utf8') + fs.readdirSync(path.join(out), { recursive: true }).filter((f) => f.endsWith('app.js')).reduce((n, f) => n + fs.statSync(path.join(out, f)).size, 0) + ['css/more.css', 'css/site.css', 'fonts/a.woff2', 'img/bg.svg', 'img/hero@2x.png', 'img/中文 图片.png'].reduce((n, f) => n + fs.statSync(path.join(out, f)).size, 0));
  assert.equal(fs.readFileSync(path.join(out, 'page.html'), 'utf8'), html);
  for (const rel of ['app.js', 'css/site.css', 'css/more.css', 'fonts/a.woff2', 'img/hero.png', 'img/hero@2x.png', 'img/bg.svg', 'img/中文 图片.png']) {
    assert.ok(fs.existsSync(path.join(out, rel)), '缺少 ' + rel);
  }
  assert.ok(!fs.existsSync(path.join(out, 'not-referenced.txt')));
  assert.ok(!fs.existsSync(path.join(out, 'outside.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'outside.txt')) || fs.readFileSync(path.join(root, 'outside.txt'), 'utf8') === 'OUTSIDE');
  // 源文件与源目录未被改动
  assert.equal(fs.readFileSync(srcPath, 'utf8'), '<html><body>源文件</body></html>');
  assert.equal(fs.readFileSync(path.join(srcDir, 'page.html'), 'utf8'), '<html><body>源文件</body></html>');
  assert.ok(fs.existsSync(path.join(srcDir, 'not-referenced.txt')));
  // outputPath 是文件时拒绝
  const filePath = path.join(srcDir, EXPORT_DIR_NAME, '不是目录.txt');
  write(filePath, 'x');
  await assert.rejects(() => exportFolder({ html, sourcePath: srcPath, outputPath: filePath }), (e) => e.code === 'BAD_PATH');
});

test('exportZip：与 folder 相同内容打包为 zip（入口 + 资源，递归 CSS），size 为 zip 字节数', async (t) => {
  const { srcDir, srcPath, html } = buildSiteFixture(t);
  const out = path.join(srcDir, EXPORT_DIR_NAME, 'page-已修改.zip');
  const r = await exportZip({ html, sourcePath: srcPath, outputPath: out });
  assert.equal(r.path, out);
  assert.equal(r.outDir, path.dirname(out));
  assert.equal(r.name, 'page-已修改.zip');
  assert.equal(r.size, fs.statSync(out).size);
  assert.equal(r.files, 9);
  assert.ok(r.size > 100);
  const zip = await new JSZip().loadAsync(fs.readFileSync(out));
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir).sort();
  assert.deepEqual(names, ['app.js', 'css/more.css', 'css/site.css', 'fonts/a.woff2', 'img/bg.svg', 'img/hero.png', 'img/hero@2x.png', 'img/中文 图片.png', 'page.html'].sort());
  assert.equal(await zip.file('page.html').async('string'), html);
  assert.equal(await zip.file('fonts/a.woff2').async('string'), 'FONT-A');
  // zipFolder 纯内存结果一致
  const mem = await zipFolder({ html, sourcePath: srcPath });
  assert.equal(mem.files, 9);
  assert.ok(Buffer.isBuffer(mem.buffer));
  assert.equal(mem.entryName, 'page.html');
  assert.equal(fs.readFileSync(srcPath, 'utf8'), '<html><body>源文件</body></html>');
});

test('exportPng/exportPdf：缺 BrowserWindow 注入时抛中文 EXPORT_FAILED（不泄露原始异常）', async (t) => {
  const dir = mkTmp(t);
  const html = '<html><body>hi</body></html>';
  await assert.rejects(() => exportPng({ html, outputPath: path.join(dir, 'a.png') }), (e) => e.code === 'EXPORT_FAILED' && /导出图片失败/.test(e.message));
  await assert.rejects(() => exportPdf({ html, outputPath: path.join(dir, 'a.pdf') }), (e) => e.code === 'EXPORT_FAILED' && /导出 PDF 失败/.test(e.message));
  await assert.rejects(() => exportPng({ html, outputPath: '' }), (e) => e.code === 'BAD_PATH');
  await assert.rejects(() => exportPdf({ html, outputPath: '' }), (e) => e.code === 'BAD_PATH');
});

// ───────────────────────────── URL 绝对化 / 打开网址 ─────────────────────────────

test('absolutizeHtml：相对 URL（src/href/srcset/style/<style>）改绝对并注入 <base>，脚本正文不改写', () => {
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>相对页</title><link rel="stylesheet" href="css/site.css"></head>'
    + '<body style="background:url(\'img/bg.png\')">'
    + '<img src="img/a.png" srcset="img/a.png 1x, img/b.png 2x">'
    + '<a href="about.html">关于</a><a href="#sec">锚</a><a href="https://other.test/x">外</a><a href="//cdn.test/y">协议</a>'
    + '<img src="data:image/png;base64,AAA"><img src="//cdn.test/x.png">'
    + '<script>var u=\'a.png\'; if (x < 1) {}</script>'
    + '<style>.x{background:url(../up.png)}</style></body></html>';
  const base = 'https://example.com/site/page.html';
  const out = absolutizeHtml(html, base);
  assert.equal((out.match(/<base\b/g) || []).length, 1);
  assert.ok(out.includes(`<base href="${base}">`));
  assert.ok(out.includes('href="https://example.com/site/css/site.css"'));
  assert.ok(out.includes('src="https://example.com/site/img/a.png"'));
  assert.ok(out.includes('srcset="https://example.com/site/img/a.png 1x, https://example.com/site/img/b.png 2x"'));
  assert.ok(out.includes('href="https://example.com/site/about.html"'));
  assert.ok(out.includes('href="#sec"'));
  assert.ok(out.includes('https://other.test/x'));
  assert.ok(out.includes('href="https://cdn.test/y"'));
  assert.ok(out.includes('src="https://cdn.test/x.png"'));
  assert.ok(out.includes('src="data:image/png;base64,AAA"'));
  assert.ok(out.includes('style="background:url(&quot;https://example.com/site/img/bg.png&quot;)"'));
  assert.ok(out.includes("var u='a.png';"), '脚本正文不应被改写');
  assert.ok(out.includes('.x{background:url("https://example.com/up.png")}'));
  // 无 head 的片段：base 前置，相对路径基于文档 URL
  const frag = absolutizeHtml('<p>hi</p><img src="a.png">', 'https://x.test/dir/page.html');
  assert.ok(frag.startsWith('<base href="https://x.test/dir/page.html">'));
  assert.ok(frag.includes('src="https://x.test/dir/a.png"'));
});

test('absolutizeHtml：已有 <base href> 作为解析基准并替换为唯一 base；无 baseUrl 原样返回', () => {
  const html = '<html><head><base href="https://cdn.test/base/"><link href="a.css"></head><body><img src="p.png"></body></html>';
  const out = absolutizeHtml(html, 'https://example.com/page.html');
  assert.equal((out.match(/<base\b/g) || []).length, 1);
  assert.ok(out.includes('<base href="https://cdn.test/base/">'));
  assert.ok(out.includes('href="https://cdn.test/base/a.css"'));
  assert.ok(out.includes('src="https://cdn.test/base/p.png"'));
  const same = '<p>不变</p>';
  assert.equal(absolutizeHtml(same, ''), same);
});

test('nameFromHtml：优先 <title>，其次 URL 文件名/主机名', () => {
  assert.equal(nameFromHtml('<html><head><title>  A &amp; B  </title></head></html>', 'https://example.com/'), 'A & B');
  assert.equal(nameFromHtml('<p>无标题</p>', 'https://example.com/docs/guide%20book.html'), 'guide book');
  assert.equal(nameFromHtml('<p>无标题</p>', 'https://example.com/'), 'example.com');
  assert.ok(nameFromHtml('<p></p>', '').length > 0);
});

test('openUrlHtml：相对 URL 绝对化、返回 baseUrl/name、按 charset 解码、跟随重定向后的最终地址', async () => {
  const body = '<!doctype html><html><head><meta charset="utf-8"><title>远程 页面</title></head><body><img src="pics/a.png"><a href="../up.html">上</a></body></html>';
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  const r = await openUrlHtml('https://example.com/dir/page.html?x=1', { fetchImpl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://example.com/dir/page.html?x=1');
  assert.equal(calls[0].init.redirect, 'follow');
  assert.ok(calls[0].init.signal, '应传 AbortSignal 以支持 30s 超时');
  assert.equal(r.baseUrl, 'https://example.com/dir/page.html?x=1');
  assert.equal(r.name, '远程 页面');
  assert.ok(r.html.includes('<base href="https://example.com/dir/page.html?x=1">'));
  assert.ok(r.html.includes('src="https://example.com/dir/pics/a.png"'));
  assert.ok(r.html.includes('href="https://example.com/up.html"'));

  // 重定向后的最终 URL 作为 base（res.url 与请求 URL 不同）
  const redirected = {
    ok: true, status: 200, url: 'https://final.test/new/dir/index.html',
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/html' : null) },
    arrayBuffer: async () => Buffer.from('<html><head><title>终页</title></head><body><img src="img/z.png"></body></html>', 'utf8'),
  };
  const r2 = await openUrlHtml('https://example.com/old', { fetchImpl: async () => redirected });
  assert.equal(r2.baseUrl, 'https://final.test/new/dir/index.html');
  assert.equal(r2.name, '终页');
  assert.ok(r2.html.includes('src="https://final.test/new/dir/img/z.png"'));

  // GBK（meta 声明）解码
  const gbkBytes = Buffer.concat([
    Buffer.from('<html><head><meta charset="gbk"><title>', 'ascii'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb1, 0xea, 0xcc, 0xe2]), // 中文标题
    Buffer.from('</title></head><body>正常</body></html>', 'utf8'),
  ]);
  const r3 = await openUrlHtml('http://example.com/gbk.html', {
    fetchImpl: async () => new Response(gbkBytes, { status: 200, headers: { 'content-type': 'text/html' } }),
  });
  assert.equal(r3.name, '中文标题');
  // GBK（Content-Type 声明）解码
  const r4 = await openUrlHtml('http://example.com/gbk2.html', {
    fetchImpl: async () => new Response(gbkBytes, { status: 200, headers: { 'content-type': 'text/html; charset=gbk' } }),
  });
  assert.equal(r4.name, '中文标题');
});

test('openUrlHtml：只允许 http/https 且 ≤2048 字符；空、畸形、超长、非 http 一律 BAD_URL', async () => {
  const never = async () => { throw new Error('不应发起请求'); };
  for (const bad of ['', '   ', 'not a url', 'javascript:alert(1)', 'file:///etc/passwd', 'ftp://example.com/a', 'data:text/html,hi', 'chrome://settings']) {
    await assert.rejects(() => openUrlHtml(bad, { fetchImpl: never }), (e) => e.code === 'BAD_URL', '应拒绝: ' + JSON.stringify(bad));
  }
  const long = `https://example.com/?q=${'a'.repeat(MAX_URL_LENGTH)}`;
  assert.ok(long.length > MAX_URL_LENGTH);
  await assert.rejects(() => openUrlHtml(long, { fetchImpl: never }), (e) => e.code === 'BAD_URL' && /太长/.test(e.message));
  // 恰好 2048 字符允许通过校验（由 fetchImpl 接住）
  const prefix = 'https://example.com/?q=';
  const exact = prefix + 'a'.repeat(MAX_URL_LENGTH - prefix.length);
  assert.equal(exact.length, MAX_URL_LENGTH);
  await assert.rejects(() => openUrlHtml(exact, { fetchImpl: never }), (e) => e.code === 'FETCH_FAILED');
});

test('openUrlHtml：非 2xx / 网络异常 / 超时 / 非网页类型 / 超大响应均抛中文 FETCH_FAILED，不暴露英文原名', async () => {
  await assert.rejects(
    () => openUrlHtml('https://example.com/404', { fetchImpl: async () => new Response('Not Found', { status: 404 }) }),
    (e) => e.code === 'FETCH_FAILED' && /这个网页打不开/.test(e.message) && e.message.includes('404') && !/Not Found/i.test(e.message),
  );
  await assert.rejects(
    () => openUrlHtml('https://example.com/err', { fetchImpl: async () => { throw new TypeError('fetch failed: connect ECONNREFUSED 127.0.0.1'); } }),
    (e) => e.code === 'FETCH_FAILED' && /这个网页打不开/.test(e.message) && !/ECONNREFUSED|fetch failed|TypeError/i.test(e.message),
  );
  // 超时：fetch 实现只在 signal abort 时 reject
  const hang = (url, init) => new Promise((_res, rej) => {
    init.signal.addEventListener('abort', () => rej(new DOMException('The operation was aborted', 'AbortError')));
  });
  await assert.rejects(
    () => openUrlHtml('https://example.com/slow', { fetchImpl: hang, timeoutMs: 25 }),
    (e) => e.code === 'FETCH_FAILED' && /超时/.test(e.message) && !/abort/i.test(e.message),
  );
  // 非网页 Content-Type
  for (const ct of ['application/pdf', 'image/png', 'application/octet-stream', 'video/mp4']) {
    await assert.rejects(
      () => openUrlHtml('https://example.com/f.pdf', { fetchImpl: async () => new Response('x', { status: 200, headers: { 'content-type': ct } }) }),
      (e) => e.code === 'FETCH_FAILED' && /不是网页/.test(e.message),
      '应拒绝类型 ' + ct,
    );
  }
  // 响应体超过上限（arrayBuffer 路径）
  await assert.rejects(
    () => openUrlHtml('https://example.com/big', { fetchImpl: async () => new Response('<html>' + 'x'.repeat(500), { status: 200 }), maxBytes: 100 }),
    (e) => e.code === 'FETCH_FAILED' && /太大/.test(e.message),
  );
  // 流式读取超过上限（getReader 路径）
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 20; i += 1) controller.enqueue(new Uint8Array(50).fill(65));
      controller.close();
    },
  });
  await assert.rejects(
    () => openUrlHtml('https://example.com/stream', { fetchImpl: async () => new Response(stream, { status: 200 }), maxBytes: 200 }),
    (e) => e.code === 'FETCH_FAILED' && /太大/.test(e.message),
  );
  // Content-Length 预检直接拒绝
  let readCalled = false;
  const declaredHuge = {
    ok: true, status: 200, url: 'https://example.com/huge',
    headers: { get: (k) => (String(k).toLowerCase() === 'content-length' ? String(100 * 1024 * 1024) : String(k).toLowerCase() === 'content-type' ? 'text/html' : null) },
    body: { getReader: () => { readCalled = true; throw new Error('should not read'); } },
  };
  await assert.rejects(
    () => openUrlHtml('https://example.com/huge', { fetchImpl: async () => declaredHuge, maxBytes: 1000 }),
    (e) => e.code === 'FETCH_FAILED' && /太大/.test(e.message),
  );
  assert.equal(readCalled, false, 'Content-Length 超限时不应读取响应体');
  // 重定向到非 http 协议
  const badFinal = { ok: true, status: 200, url: 'ftp://evil.test/x', headers: { get: () => 'text/html' }, arrayBuffer: async () => Buffer.from('<html></html>') };
  await assert.rejects(() => openUrlHtml('https://example.com/x', { fetchImpl: async () => badFinal }), (e) => e.code === 'FETCH_FAILED');
  // fetch 返回非 2xx 且无 status 字段
  await assert.rejects(() => openUrlHtml('https://example.com/x', { fetchImpl: async () => ({ ok: false, status: 0 }) }), (e) => e.code === 'FETCH_FAILED' && /打不开/.test(e.message));
});

// ───────────────────────────── 模板 ─────────────────────────────

test('createHtmlTemplate：5 种模板（blank/onepage/event/resume/portfolio）均为无脚本的中文 HTML', () => {
  assert.deepEqual([...TEMPLATE_NAMES].sort(), ['blank', 'event', 'onepage', 'portfolio', 'resume']);
  const names = new Set();
  for (const key of TEMPLATE_NAMES) {
    const t = createHtmlTemplate(key);
    assert.ok(t.name && typeof t.name === 'string', key + ' 应有名称');
    names.add(t.name);
    assert.match(t.html, /^<!DOCTYPE html>/i, key);
    assert.match(t.html, /<html lang="zh-CN">/, key);
    assert.ok(t.html.includes('</html>'), key);
    assert.ok(t.html.includes('<style>'), key + ' 应含内嵌样式');
    assert.ok(!/<script\b/i.test(t.html), key + ' 不应含脚本');
    assert.ok(!/\son[a-z]+\s*=/i.test(t.html), key + ' 不应含内联事件');
    assert.ok(!/\bjavascript:/i.test(t.html), key + ' 不应含 javascript: URL');
    assert.ok(t.html.length > 500, key + ' 模板不应过短');
  }
  assert.equal(names.size, 5);
  assert.throws(() => createHtmlTemplate('custom'), (e) => e.code === 'BAD_TEMPLATE');
  assert.throws(() => createHtmlTemplate(''), (e) => e.code === 'BAD_TEMPLATE');
  assert.throws(() => createHtmlTemplate(undefined), (e) => e.code === 'BAD_TEMPLATE');
  assert.notEqual(createHtmlTemplate('blank').html, createHtmlTemplate('onepage').html);
});

// ───────────────────────────── zip / 目录加载（html-load 扩展） ─────────────────────────────

test('loadHtmlEntry：html 文件、含 index.html 的目录、仅一个 html 的目录', async (t) => {
  const dir = mkTmp(t);
  const html = '<!doctype html><html><head><title>本地页</title></head><body>ok</body></html>';
  const file = path.join(dir, 'page.html');
  fs.writeFileSync(file, html);
  const r1 = await loadHtmlEntry(file);
  assert.equal(r1.path, path.resolve(file));
  assert.equal(r1.sourcePath, path.resolve(file));
  assert.equal(r1.dir, path.resolve(dir));
  assert.equal(r1.name, 'page.html');
  assert.equal(r1.html, html);
  assert.equal(r1.size, Buffer.byteLength(html));
  assert.equal(r1.scriptHeavy, false);

  // 含 index.html 的目录（有子页面也优先 index）
  const site = path.join(dir, 'site');
  write(path.join(site, 'index.html'), html);
  write(path.join(site, 'other.html'), '<html><body>other</body></html>');
  write(path.join(site, 'assets', 'a.css'), 'body{}');
  const r2 = await loadHtmlEntry(site);
  assert.equal(r2.path, path.join(site, 'index.html'));
  assert.equal(r2.sourcePath, path.resolve(site));
  assert.equal(r2.dir, site);
  assert.equal(r2.name, 'index.html');
  assert.equal(r2.html, html);

  // 没有 index，只有唯一 html（在子目录里）也能找到
  const single = path.join(dir, 'single');
  write(path.join(single, 'sub', 'only.htm'), '<html><body>only</body></html>');
  write(path.join(single, 'readme.txt'), 'x');
  const r3 = await loadHtmlEntry(single);
  assert.equal(r3.path, path.join(single, 'sub', 'only.htm'));
  assert.equal(r3.sourcePath, path.resolve(single));
  assert.equal(r3.name, 'only.htm');

  // 多个 html 且没有 index → BAD_HTML
  const multi = path.join(dir, 'multi');
  write(path.join(multi, 'a.html'), '<html></html>');
  write(path.join(multi, 'b.html'), '<html></html>');
  await assert.rejects(() => loadHtmlEntry(multi), (e) => e.code === 'BAD_HTML' && /多个 HTML/.test(e.message));
  // 空目录 / 只有文本文件 → BAD_HTML
  const emptyDir = path.join(dir, 'empty');
  fs.mkdirSync(emptyDir);
  await assert.rejects(() => loadHtmlEntry(emptyDir), (e) => e.code === 'BAD_HTML' && /没有找到/.test(e.message));
  const txt = path.join(dir, 'note.txt');
  fs.writeFileSync(txt, 'hello');
  await assert.rejects(() => loadHtmlEntry(txt), (e) => e.code === 'BAD_HTML');
  await assert.rejects(() => loadHtmlEntry(path.join(dir, 'missing.html')), (e) => e.code === 'OPEN_FAILED');
  await assert.rejects(() => loadHtmlEntry(''), (e) => e.code === 'BAD_HTML');
  // 超 8MB 的 html
  const huge = path.join(dir, 'huge.html');
  fs.writeFileSync(huge, '<html>' + 'x'.repeat(8 * 1024 * 1024 + 10) + '</html>');
  await assert.rejects(() => loadHtmlEntry(huge), (e) => e.code === 'TOO_LARGE');
});

test('loadHtmlEntry：zip 解压到临时目录后找到入口并返回 {path,dir,name,html,size,scriptHeavy}', async (t) => {
  const dir = mkTmp(t);
  const tempRoot = path.join(dir, 'temp');
  fs.mkdirSync(tempRoot, { recursive: true });
  const zipFile = path.join(dir, '打包的网页.zip');
  const html = '<!doctype html><html><head><title>压缩包里的页</title></head><body><img src="img/a.png"></body></html>';
  const zip = new JSZip();
  zip.file('site/index.html', html);
  zip.file('site/img/a.png', Buffer.from('PNGDATA'));
  zip.file('site/about.html', '<html>about</html>');
  zip.file('__MACOSX/site/._index.html', 'junk');
  fs.writeFileSync(zipFile, await zip.generateAsync({ type: 'nodebuffer' }));

  const r = await loadHtmlEntry(zipFile, { tempRoot });
  const realTemp = fs.realpathSync.native(tempRoot);
  const realEntry = fs.realpathSync.native(r.path);
  assert.ok(realEntry.startsWith(path.join(realTemp, 'zhijian-html-open') + path.sep), r.path);
  assert.ok(r.path.endsWith(path.join('site', 'index.html')));
  assert.equal(r.sourcePath, path.resolve(zipFile));
  assert.equal(r.dir, path.dirname(r.path));
  assert.equal(r.name, 'index.html');
  assert.equal(r.html, html);
  assert.equal(r.size, Buffer.byteLength(html));
  assert.equal(typeof r.scriptHeavy, 'boolean');
  assert.equal(fs.readFileSync(path.join(r.dir, 'img', 'a.png'), 'utf8'), 'PNGDATA');
  assert.ok(fs.existsSync(path.join(r.dir, 'about.html')));
  assert.ok(!fs.existsSync(path.join(r.dir, '__MACOSX')));

  // zip 根目录直接放 index.html
  const zipFlat = path.join(dir, 'flat.zip');
  const z2 = new JSZip();
  z2.file('index.html', '<html><body>flat</body></html>');
  fs.writeFileSync(zipFlat, await z2.generateAsync({ type: 'nodebuffer' }));
  const r2 = await loadHtmlEntry(zipFlat, { tempRoot });
  assert.equal(r2.name, 'index.html');
  assert.ok(r2.path.startsWith(path.join(realTemp, 'zhijian-html-open') + path.sep));
  assert.ok(r2.html.includes('flat'));

  // zip 内多个 html 且无 index → BAD_HTML
  const zipMulti = path.join(dir, 'multi.zip');
  const z3 = new JSZip();
  z3.file('a.html', '<html></html>');
  z3.file('b.html', '<html></html>');
  fs.writeFileSync(zipMulti, await z3.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(() => loadHtmlEntry(zipMulti, { tempRoot }), (e) => e.code === 'BAD_HTML' && /多个 HTML/.test(e.message));

  // 损坏的 zip → 中文 BAD_HTML（不暴露英文原始错误）
  const broken = path.join(dir, 'broken.zip');
  fs.writeFileSync(broken, 'this is not a zip file');
  await assert.rejects(() => loadHtmlEntry(broken, { tempRoot }), (e) => e.code === 'BAD_HTML' && /打不开/.test(e.message) && !/invalid|corrupt|central directory/i.test(e.message));

  // 没有 html 的 zip → BAD_HTML
  const noHtml = path.join(dir, 'no-html.zip');
  const z4 = new JSZip();
  z4.file('readme.txt', 'hello');
  fs.writeFileSync(noHtml, await z4.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(() => loadHtmlEntry(noHtml, { tempRoot }), (e) => e.code === 'BAD_HTML' && /没有找到/.test(e.message));
});
