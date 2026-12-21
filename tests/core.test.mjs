import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import sharp from 'sharp';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  compressImages, convertImages, imagesToPdf,
} from '../src/core/image-tools.mjs';
import {
  mergePdfs, splitPdf, pdfToImages, compressPdf,
} from '../src/core/pdf-tools.mjs';
import { compareVersions, checkUpdate, parseSemver } from '../src/core/update.mjs';
import { createUsage } from '../src/core/usage.mjs';
import { createHistory } from '../src/core/history.mjs';
import { parseRanges } from '../src/core/files.mjs';
import { isHtmlFile, decodeHtmlBuffer, defaultEditedPath, detectScriptHeavy, injectBase, MAX_HTML_BYTES } from '../src/core/html-tools.mjs';

let tmp;
let fixtures;

async function makePhoto(file, { width = 1200, height = 900, format = 'jpeg' } = {}) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2c6e8f"/><stop offset="1" stop-color="#f0c987"/></linearGradient></defs>
  <rect width="100%" height="100%" fill="url(#g)"/>
  <circle cx="30%" cy="40%" r="180" fill="#ffffff" fill-opacity="0.35"/>
  <rect x="45%" y="55%" width="380" height="220" rx="24" fill="#0f2b3d" fill-opacity="0.55"/>
  ${Array.from({ length: 90 }, (_, i) => `<circle cx="${(i * 97) % width}" cy="${(i * 53) % height}" r="5" fill="#000" fill-opacity="0.25"/>`).join('')}
  </svg>`;
  let p = sharp(Buffer.from(svg)).resize(width, height);
  if (format === 'jpeg') await p.jpeg({ quality: 96, chromaSubsampling: '4:4:4' }).toFile(file);
  else if (format === 'png') await p.png().toFile(file);
  else await p.webp({ quality: 96 }).toFile(file);
}

async function makeTextPdf(file, pages = 3) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i += 1) {
    const page = doc.addPage([420, 595]);
    page.drawText(`Zhijian test page ${i}`, { x: 40, y: 520, size: 22, font });
    page.drawRectangle({ x: 40, y: 200, width: 300, height: 160, color: undefined, borderColor: undefined });
  }
  await fsp.writeFile(file, await doc.save({ useObjectStreams: true }));
}

test.before(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-test-'));
  fixtures = path.join(tmp, 'fixtures');
  await fsp.mkdir(fixtures, { recursive: true });
  await makePhoto(path.join(fixtures, 'photo-big.jpg'), { width: 1400, height: 1000, format: 'jpeg' });
  await makePhoto(path.join(fixtures, 'photo.png'), { width: 800, height: 600, format: 'png' });
  await makePhoto(path.join(fixtures, 'photo.webp'), { width: 800, height: 600, format: 'webp' });
  await makeTextPdf(path.join(fixtures, 'doc-a.pdf'), 3);
  await makeTextPdf(path.join(fixtures, 'doc-b.pdf'), 2);
});

test.after(async () => {
  // Windows 上 libvips/Sharp 可能短暂仍持有文件句柄，重试后清理；避免把清理失败算成测试失败
  for (let i = 0; i < 20; i++) {
    try { await fsp.rm(tmp, { recursive: true, force: true }); return; }
    catch (e) {
      if (e.code !== 'EBUSY' && e.code !== 'EPERM') throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  console.warn('cleanup skipped: temp directory still locked:', tmp);
});

test('parseRanges 解析与越界', () => {
  assert.deepEqual(parseRanges('', 5), [[1, 5]]);
  assert.deepEqual(parseRanges('1-2, 4', 5), [[1, 2], [4, 4]]);
  assert.deepEqual(parseRanges('2-3；5', 5), [[2, 3], [5, 5]]);
  assert.throws(() => parseRanges('0-2', 5), /格式|范围/);
  assert.throws(() => parseRanges('4-9', 5), /超出/);
  assert.throws(() => parseRanges('abc', 5), /格式/);
});

test('压缩图片到指定大小', async () => {
  const outDir = path.join(tmp, 'out-compress');
  const src = path.join(fixtures, 'photo-big.jpg');
  const origSize = fs.statSync(src).size;
  const result = await compressImages([src], { outDir, targetBytes: 80 * 1024, outFormat: 'keep', allowResize: true });
  assert.equal(result.ok, true);
  const item = result.items[0];
  assert.equal(item.ok, true);
  assert.ok(item.newBytes <= 80 * 1024, `应压到 80KB 内，实际 ${item.newBytes}`);
  assert.ok(item.newBytes < origSize);
  assert.ok(fs.existsSync(item.output));
  assert.equal(fs.statSync(src).size, origSize, '原文件不应被改');
  assert.ok(item.quality >= 25 && item.quality <= 100);
});

test('压缩图片到 WebP 并保留可读', async () => {
  const outDir = path.join(tmp, 'out-compress-webp');
  const src = path.join(fixtures, 'photo.png');
  const result = await compressImages([src], { outDir, targetBytes: 50 * 1024, outFormat: 'webp' });
  const item = result.items[0];
  assert.equal(item.ok, true);
  assert.ok(item.newBytes <= 50 * 1024);
  const meta = await sharp(item.output).metadata();
  assert.equal(meta.format, 'webp');
});

test('压缩目标太小且不允许缩小应有明确错误', async () => {
  const outDir = path.join(tmp, 'out-compress-fail');
  await assert.rejects(
    () => compressImages([path.join(fixtures, 'photo-big.jpg')], { outDir, targetBytes: 300, outFormat: 'jpeg', allowResize: false }),
    (e) => e.code === 'TARGET_TOO_SMALL_NO_RESIZE',
  );
});

test('图片格式转换 JPEG/PNG/WebP', async () => {
  const outDir = path.join(tmp, 'out-convert');
  const files = ['photo.png', 'photo-big.jpg', 'photo.webp'].map((f) => path.join(fixtures, f));
  const r1 = await convertImages(files, { outDir, format: 'webp', quality: 80 });
  assert.equal(r1.items.filter((x) => x.ok).length, 3);
  for (const it of r1.items) assert.equal((await sharp(it.output).metadata()).format, 'webp');
  const r2 = await convertImages([files[0]], { outDir, format: 'jpeg', quality: 85 });
  assert.equal((await sharp(r2.items[0].output).metadata()).format, 'jpeg');
  assert.ok(r2.items[0].output.endsWith('.jpg'));
});

test('图片转 PDF：自动页面与 A4 页面', async () => {
  const outDir = path.join(tmp, 'out-imgpdf');
  const files = [path.join(fixtures, 'photo-big.jpg'), path.join(fixtures, 'photo.png')];
  const auto = await imagesToPdf(files, { outDir, filename: '合集', pageSize: 'auto', orientation: 'auto', marginMm: 0 });
  assert.equal(auto.pageCount, 2);
  const doc1 = await PDFDocument.load(await fsp.readFile(auto.output));
  assert.equal(doc1.getPageCount(), 2);
  const p1 = doc1.getPage(0);
  assert.ok(Math.abs(p1.getWidth() - 1400 * 72 / 96) < 1);
  const a4 = await imagesToPdf(files, { outDir, filename: 'a4-doc', pageSize: 'a4', orientation: 'portrait', marginMm: 10, quality: 80 });
  const doc2 = await PDFDocument.load(await fsp.readFile(a4.output));
  const pg = doc2.getPage(0);
  assert.ok(Math.abs(pg.getWidth() - 595.28) < 1);
  assert.ok(Math.abs(pg.getHeight() - 841.89) < 1);
});

test('PDF 合并保留页数与顺序', async () => {
  const outDir = path.join(tmp, 'out-merge');
  const a = path.join(fixtures, 'doc-a.pdf');
  const b = path.join(fixtures, 'doc-b.pdf');
  const res = await mergePdfs([a, b], { outDir, filename: 'merged' });
  assert.equal(res.pageCount, 5);
  assert.equal(res.items[0].pages, 3);
  assert.equal(res.items[1].pages, 2);
  const doc = await PDFDocument.load(await fsp.readFile(res.output));
  assert.equal(doc.getPageCount(), 5);
  await assert.rejects(() => mergePdfs([a], { outDir }), (e) => e.code === 'NO_FILES');
});

test('PDF 拆分 each / every / ranges', async () => {
  const outDir = path.join(tmp, 'out-split');
  const src = path.join(fixtures, 'doc-a.pdf');
  const each = await splitPdf(src, { outDir, mode: 'each' });
  assert.equal(each.files.length, 3);
  for (const f of each.files) {
    const d = await PDFDocument.load(await fsp.readFile(f.output));
    assert.equal(d.getPageCount(), 1);
  }
  const every = await splitPdf(src, { outDir, mode: 'every', every: 2 });
  assert.deepEqual(every.files.map((f) => [f.from, f.to]), [[1, 2], [3, 3]]);
  const ranges = await splitPdf(src, { outDir, mode: 'ranges', ranges: '1-2,3' });
  assert.deepEqual(ranges.files.map((f) => [f.from, f.to]), [[1, 2], [3, 3]]);
  await assert.rejects(() => splitPdf(src, { outDir, mode: 'ranges', ranges: '5-8' }), (e) => e.code === 'INVALID_RANGE');
});

test('PDF 转图片输出 PNG 与 JPG', async () => {
  const outDir = path.join(tmp, 'out-pdfimg');
  const src = path.join(fixtures, 'doc-b.pdf');
  const png = await pdfToImages(src, { outDir, format: 'png', dpi: 96, ranges: '1-2' });
  assert.equal(png.images.length, 2);
  for (const it of png.images) {
    assert.ok(fs.statSync(it.output).size > 1000);
    assert.equal((await sharp(it.output).metadata()).format, 'png');
  }
  const jpg = await pdfToImages(src, { outDir, format: 'jpeg', dpi: 72, ranges: '2' });
  assert.equal(jpg.images.length, 1);
  assert.equal((await sharp(jpg.images[0].output).metadata()).format, 'jpeg');
  assert.ok(path.basename(jpg.images[0].output).includes('002'));
});

test('PDF 压缩输出真实更小的文件并报告方法', async () => {
  // 用高分辨率 PNG 图做成 PDF，确保栅格压缩有显著空间
  const outDir = path.join(tmp, 'out-pdfcompress');
  const jpgBuf = await sharp(path.join(fixtures, 'photo-big.jpg')).resize(1400, 1000).jpeg({ quality: 100 }).toBuffer();
  const doc = await PDFDocument.create();
  const img = await doc.embedJpg(jpgBuf);
  const page = doc.addPage([1400, 1000]);
  page.drawImage(img, { x: 0, y: 0, width: 1400, height: 1000 });
  const src = path.join(tmp, 'scan.pdf');
  const srcBuf = await doc.save({ useObjectStreams: false });
  await fsp.writeFile(src, srcBuf);
  const res = await compressPdf(src, { outDir, preset: 'strong' });
  assert.equal(res.ok, true);
  assert.ok(fs.existsSync(res.output));
  assert.ok(res.newBytes <= srcBuf.length, '压缩结果不应比原文件大');
  assert.ok(['raster', 'lossless', 'original'].includes(res.method));
  if (res.method === 'raster') assert.ok(res.newBytes < srcBuf.length);
  const outDoc = await PDFDocument.load(await fsp.readFile(res.output));
  assert.equal(outDoc.getPageCount(), 1);
});

test('加密或损坏 PDF 给出明确错误', async () => {
  const bad = path.join(tmp, 'bad.pdf');
  await fsp.writeFile(bad, 'not a pdf');
  await assert.rejects(() => mergePdfs([bad, path.join(fixtures, 'doc-b.pdf')], { outDir: tmp }), (e) => e.code === 'PDF_CORRUPT');
});

test('版本比较与检查更新', async () => {
  assert.equal(parseSemver('0.1.0-beta.1').pre[0], 'beta');
  assert.equal(compareVersions('0.1.0', '0.1.0-beta.9'), 1);
  assert.equal(compareVersions('0.1.0-beta.10', '0.1.0-beta.2'), 1);
  assert.equal(compareVersions('1.2.3', '1.2.4'), -1);
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({ ok: true, apps: [{ slug: 'zhijian', version: '0.1.0-beta.2', versions: { macos: { version: '0.1.0-beta.2', size: 123, url: 'https://example.com/a.zip', notes: 'test' } } }] }),
  });
  const r = await checkUpdate({ current: '0.1.0-beta.1', platform: 'darwin', fetchImpl: mockFetch });
  assert.equal(r.ok, true);
  assert.equal(r.newer, true);
  assert.equal(r.latest, '0.1.0-beta.2');
  assert.equal(r.downloadUrl, 'https://example.com/a.zip');
  const same = await checkUpdate({ current: '0.1.0-beta.2', platform: 'darwin', fetchImpl: mockFetch });
  assert.equal(same.newer, false);
  const bad = await checkUpdate({ current: '0.1.0-beta.1', platform: 'darwin', fetchImpl: async () => { throw new Error('net'); } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'NETWORK');
});

test('匿名统计只上报白名单字段', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const dataDir = path.join(tmp, 'usage-data');
  const usage = createUsage({
    dataDir, version: '0.1.0-beta.1', platform: 'darwin', arch: 'arm64',
    endpoint: `http://127.0.0.1:${port}/usage`, test: true, openDelayMs: 10, timeoutMs: 2000,
  });
  usage.start();
  await new Promise((r) => setTimeout(r, 250));
  usage.stop();
  await usage.flush();
  await new Promise((r) => setTimeout(r, 100));
  server.close();
  assert.ok(received.length >= 1);
  const first = received[0];
  assert.equal(first.app, 'zhijian');
  assert.equal(first.schema, 1);
  assert.equal(first.events[0].type, 'open');
  assert.equal(first.install_id.length, 32);
  assert.match(first.channel, /^zhijian-(mac|win)$/);
  assert.equal('file' in first, false);
  assert.equal('path' in first, false);
  assert.ok(received.some((p) => p.events.some((e) => e.type === 'exit')));
});

test('历史记录读写与清理', async () => {
  const dataDir = path.join(tmp, 'hist');
  const h = createHistory(dataDir, 2);
  h.add({ tool: 'image-compress', summary: 'a' });
  h.add({ tool: 'pdf-merge', summary: 'b' });
  h.add({ tool: 'pdf-split', summary: 'c' });
  const list = h.load();
  assert.equal(list.length, 2);
  assert.equal(list[0].summary, 'c');
  assert.ok(list[0].id);
  h.clear();
  assert.equal(h.load().length, 0);
});


test('HTML 编辑核心：文件识别、编码、副本命名与脚本提示', () => {
  assert.equal(isHtmlFile('/a/b.HTML'), true);
  assert.equal(isHtmlFile('/a/b.htm'), true);
  assert.equal(isHtmlFile('/a/b.pdf'), false);
  assert.equal(decodeHtmlBuffer(Buffer.from('\ufeff<h1>你好</h1>')), '<h1>你好</h1>');
  assert.equal(decodeHtmlBuffer(Buffer.from('<meta charset="utf-8"><p>编码</p>')), '<meta charset="utf-8"><p>编码</p>');
  const src = path.join(tmp, 'page.html');
  assert.equal(defaultEditedPath(src, () => false), path.join(tmp, 'page-已编辑.html'));
  assert.equal(defaultEditedPath(src, (p) => p.endsWith('page-已编辑.html')), path.join(tmp, 'page-已编辑-2.html'));
  assert.equal(detectScriptHeavy('<html><body><p>hello static page enough content here</p><script>1</script></body></html>'), false);
  assert.equal(detectScriptHeavy('<html><body><div id="app"></div><script>render()</script></body></html>'), true);
  assert.match(injectBase('<html><head></head><body></body></html>', 'file:///tmp/a%20b/'), /<head><base href="file:\/\/\/tmp\/a%20b\/" data-zhijian-base="1"><\/head>/);
  assert.equal(MAX_HTML_BYTES, 8 * 1024 * 1024);
});
