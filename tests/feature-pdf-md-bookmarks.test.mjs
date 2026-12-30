// 指间轻转 · 核心迭代 S1 测试：PDF→Markdown（P19）与 PDF 书签（P20）
// 运行（node 不在 PATH）："$DSH_NODE_EXECUTABLE" --test tests/feature-pdf-md-bookmarks.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts, PDFName, PDFString } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { UserError } from '../src/core/errors.mjs';
import { pdfToMarkdown } from '../src/core/pdf-markdown.mjs';
import {
  extractBookmarks, writeBookmarks, readPdfOutline, writeOutlines, outlineEntries,
} from '../src/core/pdf-bookmarks.mjs';
import { makeEncryptedPdf } from './helpers.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-s1-'));
test.after(async () => {
  await fsp.rm(TMP, { recursive: true, force: true });
});

let seq = 0;
async function outDir(name) {
  seq += 1;
  const d = path.join(TMP, `${String(seq).padStart(2, '0')}-${name}`);
  await fsp.mkdir(d, { recursive: true });
  return d;
}
function p(name) {
  return path.join(TMP, name);
}

async function rejectsCode(promise, code, messageRe) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof UserError, `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    if (messageRe) assert.match(err.message, messageRe, `错误提示不符：${err.message}`);
    return true;
  });
}

async function withOcrBin(bin, fn) {
  const prev = process.env.ZHIJIAN_OCR_BIN;
  process.env.ZHIJIAN_OCR_BIN = bin;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ZHIJIAN_OCR_BIN;
    else process.env.ZHIJIAN_OCR_BIN = prev;
  }
}

/** 用 pdfjs 自己的 getOutline() 独立读回大纲（不经过待测模块）。 */
async function pdfjsOutlineInfo(file) {
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(await fsp.readFile(file)),
    standardFontDataUrl: path.join(path.dirname(new URL(import.meta.resolve('pdfjs-dist/package.json')).pathname), 'standard_fonts') + path.sep,
    verbosity: 0,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
  });
  const pdf = await task.promise;
  try {
    const outline = await pdf.getOutline();
    if (!outline) return [];
    const out = [];
    const walk = async (items, level) => {
      for (const it of items || []) {
        let page = 0;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest.length > 0) {
            if (typeof dest[0] === 'number') page = dest[0] + 1;
            else page = (await pdf.getPageIndex(dest[0])) + 1;
          }
        } catch {
          page = 0;
        }
        out.push({ title: String(it.title || '').replace(/\s+/g, ' ').trim(), page, level });
        if (Array.isArray(it.items) && it.items.length) await walk(it.items, level + 1);
      }
    };
    await walk(outline, 1);
    return out;
  } finally {
    await pdf.destroy();
  }
}

/* ------------------------------ 测试夹具 ------------------------------ */

/** 2 页：不同字号标题 + 普通段落（折行）+ 列表 + 3 列管道表。 */
async function makeMarkdownPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([595, 842]);
  p1.drawText('Project Overview', { x: 50, y: 790, size: 24, font });
  p1.drawText('Details', { x: 50, y: 745, size: 16, font });
  p1.drawText('This is the first line of a paragraph that', { x: 50, y: 710, size: 12, font });
  p1.drawText('continues on the second line.', { x: 50, y: 696, size: 12, font });
  p1.drawText('Second paragraph stays separate.', { x: 50, y: 660, size: 12, font });
  p1.drawText('• First bullet item', { x: 50, y: 620, size: 12, font });
  p1.drawText('- Second bullet item', { x: 50, y: 604, size: 12, font });
  p1.drawText('1. Numbered item one', { x: 50, y: 588, size: 12, font });
  p1.drawText('2. Numbered item two', { x: 50, y: 572, size: 12, font });
  const xs = [50, 200, 350];
  const rows = [
    ['Name', 'Count', 'Note'],
    ['Alpha', '1', 'First'],
    ['Beta', '2', 'Second'],
  ];
  rows.forEach((row, r) => {
    row.forEach((cell, c) => p1.drawText(cell, { x: xs[c], y: 520 - r * 22, size: 12, font }));
  });
  p1.drawText('After the table comes this closing line.', { x: 50, y: 440, size: 12, font });

  const p2 = doc.addPage([595, 842]);
  p2.drawText('Chapter Two', { x: 50, y: 790, size: 24, font });
  p2.drawText('Final notes on page two.', { x: 50, y: 750, size: 12, font });
  const bytes = await doc.save();
  await fsp.writeFile(file, bytes);
  return bytes;
}

async function makeBlankPdf(file, pages = 2) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([595, 842]);
  await fsp.writeFile(file, await doc.save());
  return file;
}

async function makeBookmarkBasePdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i += 1) {
    const page = doc.addPage([420, 595]);
    page.drawText(`Page ${i}`, { x: 40, y: 520, size: 18, font });
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}


// 与 helpers.mjs 的 makeEncryptedPdf 同算法，但对象密钥按 PDF 规范截取 min(n+5,16)=10 字节，
// 因此内容流能被 pdfjs 真正解密并提取文字（helpers.mjs 的夹具 16 字节密钥只能通过 O/U 校验，文本无法提取）。
function makeEncryptedTextPdf({ pages = 2 } = {}) {
  const PAD = Buffer.from([
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
  ]);
  const rc4 = (key, data) => {
    const S = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) S[i] = i;
    let j = 0;
    for (let i = 0; i < 256; i += 1) {
      j = (j + S[i] + key[i % key.length]) & 255;
      [S[i], S[j]] = [S[j], S[i]];
    }
    const out = Buffer.alloc(data.length);
    let i = 0;
    j = 0;
    for (let k = 0; k < data.length; k += 1) {
      i = (i + 1) & 255;
      j = (j + S[i]) & 255;
      [S[i], S[j]] = [S[j], S[i]];
      out[k] = data[k] ^ S[(S[i] + S[j]) & 255];
    }
    return out;
  };
  const md5 = (buf) => crypto.createHash('md5').update(buf).digest();
  const padPw = (pw) => {
    const b = Buffer.from(pw, 'latin1');
    return b.length >= 32 ? b.subarray(0, 32) : Buffer.concat([b, PAD.subarray(0, 32 - b.length)]);
  };
  const userPw = '';
  const ownerPw = 'zhijian-fixture-owner';
  const fileId = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
  const P = -4;
  const O = rc4(md5(padPw(ownerPw)).subarray(0, 5), padPw(userPw));
  const pBuf = Buffer.alloc(4);
  pBuf.writeInt32LE(P, 0);
  const key = md5(Buffer.concat([padPw(userPw), O, pBuf, fileId])).subarray(0, 5);
  const U = rc4(key, PAD);
  const objKey = (n) => {
    const b = Buffer.alloc(5);
    b.writeUIntLE(n, 0, 3);
    b.writeUInt16LE(0, 3);
    return md5(Buffer.concat([key, b])).subarray(0, 10);
  };
  const pageIds = [];
  const objects = [null, null, null, null, null];
  let nextPage = 3;
  let nextContent = 7;
  for (let p = 0; p < pages; p += 1) {
    const pageNo = nextPage;
    const contentNo = nextContent;
    nextPage += 1;
    nextContent += 1;
    pageIds.push(pageNo);
    objects[pageNo - 1] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contentNo} 0 R >>`;
    const streamText = `BT /F1 24 Tf 40 100 Td (Encrypted page ${p + 1}) Tj ET`;
    const enc = rc4(objKey(contentNo), Buffer.from(streamText, 'latin1'));
    objects[contentNo - 1] = Buffer.concat([
      Buffer.from(`<< /Length ${enc.length} >>\nstream\n`, 'latin1'),
      enc,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((n) => `${n} 0 R`).join(' ')}] /Count ${pages} >>`;
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[5] = `<< /Filter /Standard /V 1 /R 2 /O <${O.toString('hex')}> /U <${U.toString('hex')}> /P ${P} >>`;
  let out = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const offsets = [0];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    const body = Buffer.isBuffer(o) ? o : Buffer.from(o, 'latin1');
    out = Buffer.concat([out, Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
  });
  const xref = out.length;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) tail += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Encrypt 6 0 R /ID [<${fileId.toString('hex')}> <${fileId.toString('hex')}>] >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.concat([out, Buffer.from(tail, 'latin1')]);
}

const BOOKMARKS = [
  { title: 'Chapter 1', page: 1, level: 1 },
  { title: 'Section 1.1', page: 2, level: 2 },
  { title: 'Section 1.2', page: 2, level: 2 },
  { title: 'Chapter 2', page: 3, level: 1 },
];

/* ===========================================================================
 * 1. PDF→Markdown
 * =========================================================================== */

test('pdfToMarkdown：标题/段落/列表/管道表 + 分页注释，输出存在且原文件不变', async () => {
  const file = p('sample-md.pdf');
  await makeMarkdownPdf(file);
  const before = await fsp.readFile(file);
  const d = await outDir('md-basic');

  const r = await pdfToMarkdown(file, { outDir: d });
  assert.equal(r.ok, true);
  assert.equal(r.output, r.outputs[0]);
  assert.equal(r.items[0].output, r.output);
  assert.equal(r.items[0].ok, true);
  assert.equal(path.basename(r.output), 'sample-md.md');
  assert.ok(await fsp.stat(r.output).then((s) => s.isFile()));

  const md = await fsp.readFile(r.output, 'utf8');
  // 标题（不同字号 → # / ##）
  assert.ok(md.includes('# Project Overview'), `缺一级标题：\n${md}`);
  assert.ok(md.includes('## Details'), `缺二级标题：\n${md}`);
  assert.ok(md.includes('# Chapter Two'), `第 2 页一级标题：\n${md}`);
  // 段落：折行合并成一段，下一段独立
  assert.ok(md.includes('This is the first line of a paragraph that continues on the second line.'), `折行未合并：\n${md}`);
  assert.ok(md.includes('Second paragraph stays separate.'), `段落丢失：\n${md}`);
  assert.ok(md.includes('After the table comes this closing line.'), `表格后的段落丢失：\n${md}`);
  // 列表
  assert.ok(md.includes('- First bullet item'), `• 列表未转换：\n${md}`);
  assert.ok(md.includes('- Second bullet item'), `- 列表未转换：\n${md}`);
  assert.ok(md.includes('1. Numbered item one'), `有序列表 1：\n${md}`);
  assert.ok(md.includes('2. Numbered item two'), `有序列表 2：\n${md}`);
  // 管道表
  assert.ok(md.includes('| Name | Count | Note |'), `表头行不对：\n${md}`);
  assert.ok(md.includes('| --- | --- | --- |'), `表格分隔行不对：\n${md}`);
  assert.ok(md.includes('| Alpha | 1 | First |'), `表格数据行不对：\n${md}`);
  assert.ok(md.includes('| Beta | 2 | Second |'), `表格数据行不对：\n${md}`);
  // 分页注释
  assert.ok(md.includes('<!-- page 1 -->'), `缺第 1 页注释：\n${md}`);
  assert.ok(md.includes('<!-- page 2 -->'), `缺第 2 页注释：\n${md}`);

  // 原文件字节不变
  const after = await fsp.readFile(file);
  assert.ok(before.equals(after), '原 PDF 不应被修改');
  assert.notEqual(r.output, file);
});

test('pdfToMarkdown：mergeParagraphs=false 保留逐行（不合并折行）', async () => {
  const file = p('sample-md-plain.pdf');
  await makeMarkdownPdf(file);
  const d = await outDir('md-plain');
  const r = await pdfToMarkdown(file, { outDir: d, mergeParagraphs: false });
  const md = await fsp.readFile(r.output, 'utf8');
  assert.ok(md.includes('This is the first line of a paragraph that'), `首行丢失：\n${md}`);
  assert.ok(md.includes('continues on the second line.'), `次行丢失：\n${md}`);
  assert.ok(!md.includes('paragraph that continues'), `mergeParagraphs=false 不应合并：\n${md}`);
  // 标题/表格不受影响
  assert.ok(md.includes('# Project Overview'));
  assert.ok(md.includes('| Alpha | 1 | First |'));
});

test('pdfToMarkdown：无文字层 → NO_TEXT_LAYER（中文提示）；加密 PDF 密码校验', async () => {
  const blank = await makeBlankPdf(p('blank-md.pdf'), 2);
  const d = await outDir('md-empty');
  await rejectsCode(pdfToMarkdown(blank, { outDir: d }), 'NO_TEXT_LAYER', /[\u4e00-\u9fff]/);
  await rejectsCode(pdfToMarkdown(blank, { outDir: d, mergeParagraphs: false }), 'NO_TEXT_LAYER');

  // 加密 PDF（空用户密码）：无密码 → ENCRYPTED_PDF；错密码 → BAD_PASSWORD；password:'' 可处理
  const enc = p('encrypted-md.pdf');
  await fsp.writeFile(enc, makeEncryptedTextPdf({ pages: 2 }));
  await rejectsCode(pdfToMarkdown(enc, { outDir: d }), 'ENCRYPTED_PDF');
  await rejectsCode(pdfToMarkdown(enc, { outDir: d, password: 'wrong-pass' }), 'BAD_PASSWORD');
  const ok = await pdfToMarkdown(enc, { outDir: d, password: '' });
  const md = await fsp.readFile(ok.output, 'utf8');
  assert.ok(md.includes('Encrypted page 1'), `加密 PDF 第 1 页文字缺失：\n${md}`);
  assert.ok(md.includes('Encrypted page 2'), `加密 PDF 第 2 页文字缺失：\n${md}`);
});

test('pdfToMarkdown：ocrScanned 对无文字层页走 OCR（mock 助手成功）', async () => {
  const blank = await makeBlankPdf(p('blank-ocr.pdf'), 2);
  const bin = p('mock-ocr-md.mjs');
  const script = [
    "const img = process.argv[2] || '';",
    "const m = /page-(\\d+)/.exec(img) || [];",
    "const page = m[1] ? String(Number(m[1])) : '1';",
    "const text = 'OCR PAGE ' + page + ' BODY';",
    "process.stdout.write(JSON.stringify({ lines: [{ text, confidence: 0.9, x: 0.05, y: 0.2, w: 0.8, h: 0.1 }] }));",
  ].join('\n');
  await fsp.writeFile(bin, script, 'utf8');
  const d = await outDir('md-ocr-ok');
  const r = await withOcrBin(bin, () => pdfToMarkdown(blank, { outDir: d, ocrScanned: true }));
  assert.equal(r.ok, true);
  const md = await fsp.readFile(r.output, 'utf8');
  assert.ok(md.includes('OCR PAGE 1 BODY'), `第 1 页 OCR 文本缺失：\n${md}`);
  assert.ok(md.includes('OCR PAGE 2 BODY'), `第 2 页 OCR 文本缺失：\n${md}`);
  assert.ok(md.includes('<!-- page 2 -->'), `OCR 页也应有分页注释：\n${md}`);
  assert.ok(r.warnings.some((w) => w.code === 'OCR_PAGE_USED' && w.page === 1), '应记录 OCR 页警告');
});

test('pdfToMarkdown：ocrScanned 时 OCR 失败/不可用 → 明确报错不静默', async () => {
  const blank = await makeBlankPdf(p('blank-ocr-fail.pdf'), 1);
  const d = await outDir('md-ocr-fail');

  // 1) OCR 助手运行失败 → OCR_FAILED
  const failBin = p('fail-ocr-md.mjs');
  await fsp.writeFile(failBin, 'process.exit(3);\n', 'utf8');
  await withOcrBin(failBin, async () => {
    await rejectsCode(pdfToMarkdown(blank, { outDir: d, ocrScanned: true }), 'OCR_FAILED', /[\u4e00-\u9fff]/);
  });

  // 2) macOS：OCR 助手不存在 → COMPONENT_MISSING（明确提示 OCR 组件不可用）
  if (process.platform === 'darwin') {
    await withOcrBin(p('no-such-ocr-bin'), async () => {
      await rejectsCode(pdfToMarkdown(blank, { outDir: d, ocrScanned: true }), 'COMPONENT_MISSING', /OCR/);
    });
  }
});

/* ===========================================================================
 * 2. PDF 书签
 * =========================================================================== */

test('readPdfOutline：无书签返回 []', async () => {
  const file = await makeBookmarkBasePdf(p('bookmark-none.pdf'));
  const entries = await readPdfOutline(file);
  assert.deepEqual(entries, []);
  // 加密 PDF 密码处理
  const enc = p('encrypted-outline.pdf');
  await fsp.writeFile(enc, makeEncryptedPdf({ pages: 2 }));
  await rejectsCode(readPdfOutline(enc), 'ENCRYPTED_PDF');
  await rejectsCode(readPdfOutline(enc, { password: 'wrong-pass' }), 'BAD_PASSWORD');
  assert.deepEqual(await readPdfOutline(enc, { password: '' }), []);
});

test('writeOutlines/outlineEntries：树形书签写入 pdf-lib 文档，pdfjs 读回层级与页码一致', async () => {
  const file = p('bookmark-tree.pdf');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i += 1) {
    const page = doc.addPage([420, 595]);
    page.drawText(`Page ${i}`, { x: 40, y: 520, size: 18, font });
  }
  const ret = writeOutlines(doc, BOOKMARKS);
  assert.deepEqual(ret, BOOKMARKS, 'writeOutlines 应返回规范化条目数组');
  assert.ok(!(ret instanceof Promise), 'writeOutlines 应为同步函数');
  await fsp.writeFile(file, await doc.save());

  // pdfjs 原生 getOutline 独立读回
  assert.deepEqual(await pdfjsOutlineInfo(file), BOOKMARKS);
  // 本模块 readPdfOutline 读回
  assert.deepEqual(await readPdfOutline(file), BOOKMARKS);
  // outlineEntries 在 pdf-lib 文档上读回
  const loaded = await PDFDocument.load(await fsp.readFile(file));
  assert.deepEqual(outlineEntries(loaded), BOOKMARKS);
  // 无大纲文档 → []
  const plainDoc = await PDFDocument.create();
  plainDoc.addPage();
  assert.deepEqual(outlineEntries(plainDoc), []);

  // 中文标题（PDFHexString UTF-16BE）往返
  const cnDoc = await PDFDocument.create();
  cnDoc.addPage([200, 200]);
  cnDoc.addPage([200, 200]);
  const cn = [
    { title: '前言', page: 1, level: 1 },
    { title: '第一章 起步', page: 2, level: 2 },
  ];
  writeOutlines(cnDoc, cn);
  const cnFile = p('bookmark-cn.pdf');
  await fsp.writeFile(cnFile, await cnDoc.save());
  assert.deepEqual(await readPdfOutline(cnFile), cn);
  assert.deepEqual(await pdfjsOutlineInfo(cnFile), cn);
});

test('extractBookmarks：JSON/TXT 层级与页码正确，输出命名与内容符合约定', async () => {
  const file = p('bookmark-extract.pdf');
  const doc = await PDFDocument.create();
  for (let i = 1; i <= 3; i += 1) doc.addPage([300, 200]);
  writeOutlines(doc, BOOKMARKS);
  await fsp.writeFile(file, await doc.save());
  const d = await outDir('bookmark-extract');

  const json = await extractBookmarks(file, { outDir: d, format: 'json' });
  assert.equal(json.ok, true);
  assert.equal(path.basename(json.output), 'bookmark-extract-书签.json');
  assert.equal(json.count, 4);
  assert.deepEqual(JSON.parse(await fsp.readFile(json.output, 'utf8')), BOOKMARKS);
  assert.deepEqual(json.bookmarks, BOOKMARKS);
  assert.equal(json.items[0].output, json.output);

  const txt = await extractBookmarks(file, { outDir: d, format: 'txt' });
  assert.equal(path.basename(txt.output), 'bookmark-extract-书签.txt');
  const lines = (await fsp.readFile(txt.output, 'utf8')).split('\n').filter(Boolean);
  assert.deepEqual(lines, [
    'Chapter 1\t1',
    '  Section 1.1\t2',
    '  Section 1.2\t2',
    'Chapter 2\t3',
  ]);

  // 默认格式 json
  const def = await extractBookmarks(file, { outDir: d });
  assert.equal(path.extname(def.output), '.json');

  // 无书签 → NO_BOOKMARKS
  const none = await makeBookmarkBasePdf(p('bookmark-extract-none.pdf'));
  await rejectsCode(extractBookmarks(none, { outDir: d }), 'NO_BOOKMARKS', /[\u4e00-\u9fff]/);
});

test('writeBookmarks：JSON 字符串编辑往返 + pdfjs getOutline 一致；数组输入与覆盖旧大纲', async () => {
  const base = await makeBookmarkBasePdf(p('bookmark-write-base.pdf'));
  const baseBytes = await fsp.readFile(base);
  const d = await outDir('bookmark-write');

  const r = await writeBookmarks(base, { outDir: d, bookmarks: JSON.stringify(BOOKMARKS) });
  assert.equal(r.ok, true);
  assert.equal(r.count, 4);
  assert.equal(path.basename(r.output), 'bookmark-write-base-书签.pdf');
  assert.ok(baseBytes.equals(await fsp.readFile(base)), '原文件不应被修改');
  assert.deepEqual(await readPdfOutline(r.output), BOOKMARKS);
  assert.deepEqual(await pdfjsOutlineInfo(r.output), BOOKMARKS);

  // 数组输入 + 覆盖已有大纲
  const next = [
    { title: 'Only One', page: 2, level: 1 },
    { title: 'Child', page: 3, level: 2 },
  ];
  const r2 = await writeBookmarks(r.output, { outDir: d, bookmarks: next });
  assert.equal(r2.count, 2);
  assert.deepEqual(await pdfjsOutlineInfo(r2.output), next);
  const loaded = await PDFDocument.load(await fsp.readFile(r2.output));
  assert.deepEqual(outlineEntries(loaded), next);
});

test('writeBookmarks：空数组 → 输出无书签 PDF 并给出 NO_BOOKMARKS 警告；非法输入 INVALID_BOOKMARKS', async () => {
  const base = await makeBookmarkBasePdf(p('bookmark-empty.pdf'));
  const d = await outDir('bookmark-invalid');
  // 先写一份有书签的
  const withBm = await writeBookmarks(base, { outDir: d, bookmarks: BOOKMARKS });
  assert.equal((await pdfjsOutlineInfo(withBm.output)).length, 4);

  const cleared = await writeBookmarks(withBm.output, { outDir: d, bookmarks: '[]' });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.count, 0);
  assert.ok(cleared.warnings.some((w) => w.code === 'NO_BOOKMARKS'), '清空书签应有 NO_BOOKMARKS 警告');
  assert.deepEqual(await readPdfOutline(cleared.output), []);
  assert.equal(await pdfjsOutlineInfo(cleared.output).then((x) => x.length), 0);

  const bad = [
    '{not json',
    '"just-a-string"',
    JSON.stringify([{ title: 'A', page: 1, level: 2 }]),                       // 首条不是 1 级
    JSON.stringify([{ title: 'A', page: 1, level: 1 }, { title: 'B', page: 1, level: 3 }]), // 层级跳跃
    JSON.stringify([{ title: 'A', page: 4, level: 1 }]),                       // 页码越界（3 页）
    JSON.stringify([{ title: 'A', page: 0, level: 1 }]),                       // 页码从 1 起
    JSON.stringify([{ title: '', page: 1, level: 1 }]),                        // 空标题
    JSON.stringify([{ title: 'A', page: 1 }]),                                 // 缺 level
  ];
  for (const bookmarks of bad) {
    await rejectsCode(writeBookmarks(base, { outDir: d, bookmarks }), 'INVALID_BOOKMARKS', /[\u4e00-\u9fff]/);
  }
  await rejectsCode(writeBookmarks(base, { outDir: d }), 'INVALID_BOOKMARKS');
});

test('readPdfOutline/outlineEntries：命名 dest 解析；损坏 dest 页码记 0 并警告', async () => {
  // 1) 命名 dest（catalog /Dests + outline Dest 为字符串）
  const namedFile = p('bookmark-named.pdf');
  {
    const doc = await PDFDocument.create();
    doc.addPage([300, 200]);
    doc.addPage([300, 200]);
    const ctx = doc.context;
    const pageRef = doc.getPage(1).ref;
    const dests = ctx.obj({});
    dests.set(PDFName.of('chap'), ctx.obj([pageRef, PDFName.of('XYZ'), null, null, null]));
    doc.catalog.set(PDFName.of('Dests'), dests);
    const itemRef = ctx.nextRef();
    const rootRef = ctx.nextRef();
    ctx.assign(itemRef, ctx.obj({
      Title: PDFString.of('Named Dest'),
      Parent: rootRef,
      Dest: PDFString.of('chap'),
    }));
    ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: itemRef, Last: itemRef, Count: 1 }));
    doc.catalog.set(PDFName.of('Outlines'), rootRef);
    await fsp.writeFile(namedFile, await doc.save());
  }
  assert.deepEqual(await readPdfOutline(namedFile), [{ title: 'Named Dest', page: 2, level: 1 }]);
  assert.deepEqual(outlineEntries(await PDFDocument.load(await fsp.readFile(namedFile))), [{ title: 'Named Dest', page: 2, level: 1 }]);

  // 2) 取不到页码的 dest（命名 dest 不存在）→ page=0 + 警告
  const brokenFile = p('bookmark-broken.pdf');
  {
    const doc = await PDFDocument.create();
    doc.addPage([300, 200]);
    const ctx = doc.context;
    const itemRef = ctx.nextRef();
    const rootRef = ctx.nextRef();
    ctx.assign(itemRef, ctx.obj({
      Title: PDFString.of('Broken Dest'),
      Parent: rootRef,
      Dest: PDFString.of('missing-dest'),
    }));
    ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: itemRef, Last: itemRef, Count: 1 }));
    doc.catalog.set(PDFName.of('Outlines'), rootRef);
    await fsp.writeFile(brokenFile, await doc.save());
  }
  const warnings = [];
  const entries = await readPdfOutline(brokenFile, { warnings });
  assert.deepEqual(entries, [{ title: 'Broken Dest', page: 0, level: 1 }]);
  assert.ok(warnings.some((w) => w.code === 'OUTLINE_PAGE_UNKNOWN'), `应产生 OUTLINE_PAGE_UNKNOWN 警告：${JSON.stringify(warnings)}`);
  assert.ok(warnings.every((w) => typeof w === 'object' && typeof w.code === 'string'));
});

test('writeBookmarks：加密 PDF 密码透传（password:"" 成功，无密码 ENCRYPTED_PDF）', async () => {
  const enc = p('encrypted-bookmark-write.pdf');
  await fsp.writeFile(enc, makeEncryptedPdf({ pages: 2 }));
  const d = await outDir('bookmark-encrypted');
  const bm = [{ title: 'Enc Chapter', page: 2, level: 1 }];
  await rejectsCode(writeBookmarks(enc, { outDir: d, bookmarks: bm }), 'ENCRYPTED_PDF');
  const r = await writeBookmarks(enc, { outDir: d, password: '', bookmarks: bm });
  assert.equal(r.ok, true);
  assert.deepEqual(await readPdfOutline(r.output), bm);
  assert.equal((await PDFDocument.load(await fsp.readFile(r.output))).getPageCount(), 2);
});
