// 指间轻转 · 文档转换与 Office 无损压缩核心
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { Document, Packer, Paragraph, TextRun, ImageRun, PageBreak } from 'docx';
import { UserError } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, isPdf, safeName, uniquePath } from './files.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

let standardFontDataUrl = '';
try {
  const pkgFile = fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'));
  standardFontDataUrl = path.join(path.dirname(pkgFile), 'standard_fonts') + path.sep;
} catch { standardFontDataUrl = ''; }

async function openPdfjs(file) {
  const bytes = await fsp.readFile(file);
  let task;
  try {
    task = pdfjsLib.getDocument({
      data: new Uint8Array(bytes), standardFontDataUrl, useWorkerFetch: false,
      isEvalSupported: false, useSystemFonts: true, disableFontFace: false, verbosity: 0,
    });
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch {}
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/password|encrypt/i.test(msg)) throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，暂不支持处理');
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

function isCJKCh(ch) { return /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch || ''); }
function joinLines(a, b) {
  if (!a) return b;
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) return a.slice(0, -1) + b;
  const last = a.slice(-1); const first = b.slice(0, 1);
  if (isCJKCh(last) || isCJKCh(first)) return a + b;
  if (/[，。；：、！？）》】”’]/.test(first)) return a + b;
  return a + ' ' + b;
}
function joinSegs(segs) {
  let text = ''; let prevRight = null;
  for (const s of segs) {
    const t = String(s.text || '').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    if (text && prevRight !== null) {
      const gap = s.x - prevRight;
      if (gap > Math.max(1.5, s.h * 0.22)) {
        const last = text.slice(-1);
        const first = t.slice(0, 1);
        if (!(isCJKCh(last) || isCJKCh(first) || /^[，。；：、！？）》】”’]/.test(first))) text += ' ';
      }
    }
    text += t;
    prevRight = Math.max(prevRight ?? -Infinity, s.x + (s.width || 0));
  }
  return text.replace(/\s+/g, ' ').trim();
}

function pageLines(textContent) {
  const items = [];
  for (const it of (textContent.items || [])) {
    if (!it || typeof it.str !== 'string' || !it.str.trim()) continue;
    const tr = it.transform || [1, 0, 0, 1, 0, 0];
    const x = Number(tr[4]) || 0; const y = Number(tr[5]) || 0;
    const h = Math.hypot(Number(tr[2]) || 0, Number(tr[3]) || 0) || 12;
    items.push({ text: it.str, x, y, h, width: Number(it.width) || 0 });
  }
  items.sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for (const it of items) {
    const tol = Math.max(2, it.h * 0.42);
    let line = lines[lines.length - 1];
    if (line && Math.abs(line.y - it.y) <= tol) line.items.push(it);
    else { line = { y: it.y, items: [it] }; lines.push(line); }
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = joinSegs(l.items);
    l.h = Math.max(...l.items.map((i) => i.h)) || 12;
  }
  return lines.filter((l) => l.text);
}

function linesToParagraphs(lines, body) {
  const out = [];
  let para = ''; let last = null;
  const flush = () => {
    if (!para) return;
    out.push(new Paragraph({ children: [new TextRun({ text: para, size: Math.round(Math.min(body, 14) * 2) })], spacing: { after: 120 } }));
    para = ''; last = null;
  };
  for (const line of lines) {
    const text = line.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (line.h >= body * 1.35 && text.length <= 120) {
      flush();
      const size = Math.round(Math.min(line.h, 28) * 2);
      out.push(new Paragraph({ children: [new TextRun({ text, bold: true, size })], spacing: { before: 160, after: 80 } }));
      continue;
    }
    const bullet = text.match(/^[•·▪◦●○\-–—*]\s+(.+)$/);
    if (bullet) {
      flush();
      out.push(new Paragraph({ text: bullet[1], bullet: { level: 0 }, spacing: { after: 60 } }));
      continue;
    }
    const prev = last;
    const gap = prev ? prev.y - line.y : 0;
    const same = para && prev && gap > 0 && gap <= Math.max(body * 1.75, line.h * 1.6) && Math.abs(line.h - prev.h) <= 2.5;
    if (same) para = joinLines(para, text);
    else { flush(); para = text; }
    last = line;
  }
  flush();
  return out;
}

/**
 * PDF → Word（.docx）。
 * mode=layout（默认）：逐页高清渲染为图片，按原 PDF 页面尺寸零边距放入 Word，
 *   完整保留表格、段落、标题、图片、分栏和图表版式；页面文字不可编辑，不做 OCR。
 * mode=editable：提取文字重建段落与标题，文字可编辑；复杂版式（表格、分栏、图片）可能丢失。
 */
export async function pdfToWord(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转 Word 只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const base = safeName(baseOf(file), 'document');
  const mode = opts.mode === 'editable' ? 'editable' : 'layout';
  const { pdf, task } = await openPdfjs(file);
  const warnings = [];
  const children = [];
  const sections = [];
  let imagePages = 0; let textPages = 0;
  try {
    const total = pdf.numPages;
    for (let p = 1; p <= total; p += 1) {
      if (opts.onProgress) opts.onProgress({ current: p, total, stage: 'pdf-to-word', file: path.basename(file) });
      const page = await pdf.getPage(p);
      const baseVp = page.getViewport({ scale: 1 });
      if (mode === 'layout') {
        // 200 DPI 渲染，最高边长 3600px；文字/表格/图片版式整体保留。
        const maxDim = Math.max(baseVp.width, baseVp.height);
        const scale = Math.min(200 / 72, 3600 / Math.max(1, maxDim));
        const vp = page.getViewport({ scale });
        const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
        const png = canvas.toBuffer('image/png');
        // PDF 点 → Word twips(1pt=20) / 图片像素(96dpi: 1pt=4/3px)；留 1pt 安全边距防溢出空白页
        const wpt = baseVp.width; const hpt = baseVp.height;
        const imgW = Math.max(1, wpt - 1) * 96 / 72;
        const imgH = Math.max(1, hpt - 1) * 96 / 72;
        sections.push({
          properties: {
            page: {
              size: { width: Math.round(wpt * 20), height: Math.round(hpt * 20) },
              margin: { top: 0, right: 0, bottom: 0, left: 0, header: 0, footer: 0, gutter: 0 },
            },
          },
          children: [new Paragraph({
            alignment: 'center',
            spacing: { before: 0, after: 0, line: 240, lineRule: 'auto' },
            children: [new ImageRun({ type: 'png', data: png, transformation: { width: Math.round(imgW * 100) / 100, height: Math.round(imgH * 100) / 100 } })],
          })],
        });
        imagePages += 1;
        continue;
      }
      const tc = await page.getTextContent();
      const lines = pageLines(tc);
      if (p > 1) children.push(new Paragraph({ children: [new PageBreak()] }));
      if (!lines.length) {
        imagePages += 1;
        let scale = 1.5;
        if (Math.max(baseVp.width, baseVp.height) * scale > 2200) scale = 2200 / Math.max(baseVp.width, baseVp.height);
        const vp = page.getViewport({ scale });
        const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
        const png = canvas.toBuffer('image/png');
        const wPx = Math.min(600, Math.max(120, Math.round(baseVp.width * 96 / 72)));
        const hPx = Math.round(wPx * (baseVp.height / baseVp.width));
        children.push(new Paragraph({ children: [new ImageRun({ type: 'png', data: png, transformation: { width: wPx, height: Math.min(800, hPx) } })] }));
        warnings.push({ code: 'IMAGE_ONLY_PAGE', page: p });
        continue;
      }
      textPages += 1;
      const fonts = lines.map((l) => l.h).sort((a, b) => a - b);
      const body = fonts[Math.floor(fonts.length / 2)] || 12;
      const paras = linesToParagraphs(lines, body, baseVp.width);
      for (const para of paras) children.push(para);
      try {
        const ops = await page.getOperatorList();
        const imgOps = ops.fnArray.filter((fn) => fn === pdfjsLib.OPS.paintImageXObject || fn === pdfjsLib.OPS.paintJpegXObject || fn === pdfjsLib.OPS.paintInlineImageXObject).length;
        if (imgOps > 0 && lines.length) warnings.push({ code: 'IMAGES_SKIPPED', page: p, count: imgOps });
      } catch {}
    }
    let doc;
    if (mode === 'layout') {
      doc = new Document({ sections: sections.length ? sections : [{}] });
    } else {
      doc = new Document({ sections: [{ children: children.length ? children : [new Paragraph({ text: '' })] }] });
    }
    const buf = await Packer.toBuffer(doc);
    const out = uniquePath(outDir, base, '.docx');
    await fsp.writeFile(out, buf);
    return {
      ok: true, output: out, pages: total, mode,
      textPages: mode === 'layout' ? 0 : textPages,
      imagePages: mode === 'layout' ? total : imagePages,
      size: buf.length, warnings, outputType: 'docx',
    };
  } finally {
    try { await pdf.close(); } catch {}
    try { await task.destroy(); } catch {}
  }
}

const OFFICE_KINDS = {
  docx: { part: 'word/document.xml', label: 'Word' },
  pptx: { part: 'ppt/presentation.xml', label: 'PPT' },
  xlsx: { part: 'xl/workbook.xml', label: 'Excel' },
};

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

async function verifyZipEntriesEqual(a, b) {
  const namesA = Object.keys(a.files).sort();
  const namesB = Object.keys(b.files).sort();
  if (namesA.length !== namesB.length) return false;
  for (let i = 0; i < namesA.length; i += 1) {
    if (namesA[i] !== namesB[i]) return false;
    const ea = a.files[namesA[i]]; const eb = b.files[namesB[i]];
    if (ea.dir !== eb.dir) return false;
    if (ea.dir) continue;
    const ba = await ea.async('nodebuffer'); const bb = await eb.async('nodebuffer');
    if (sha256(ba) !== sha256(bb)) return false;
  }
  return true;
}

/**
 * Word / PPT / Excel 无损压缩：只重新打包 OOXML 容器（deflate 级别 9），
 * 不修改任何内部条目内容；若重新打包后反而变大，则输出原文件副本。
 * 每个条目解压后做 SHA-256 校验，确保无损。
 */
export async function compressOffice(files, opts = {}) {
  const kind = OFFICE_KINDS[opts.kind] ? opts.kind : 'docx';
  const info = OFFICE_KINDS[kind];
  const exts = ['.' + kind];
  await assertFiles(files, (f) => exts.includes(path.extname(f).toLowerCase()), `${info.label} 无损压缩只能处理 .${kind} 文件`);
  const outDir = ensureDir(String(opts.outDir || ''));
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, stage: kind + '-compress', file: path.basename(file) });
    let beforeBytes = 0;
    try {
      const bytes = await fsp.readFile(file);
      beforeBytes = bytes.length;
      // OOXML 是 zip；先解析并确认文件类型
      let zip;
      try { zip = await JSZip.loadAsync(bytes, { checkCRC32: true }); }
      catch { throw new UserError('OFFICE_CORRUPT', `无法读取 .${kind} 文件（文件损坏、被加密或不是有效的 Office 文档）：${path.basename(file)}`); }
      if (!zip.file(info.part)) throw new UserError('OFFICE_CORRUPT', `这不是有效的 .${kind} 文件：${path.basename(file)}`);
      const outBytes = await zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 },
        platform: 'DOS', streamFiles: false,
      });
      const check = await JSZip.loadAsync(outBytes, { checkCRC32: true });
      const same = await verifyZipEntriesEqual(zip, check);
      if (!same) throw new UserError('OFFICE_VERIFY_FAILED', `无损校验未通过：${path.basename(file)}`);
      const improved = outBytes.length < bytes.length;
      const finalBytes = improved ? outBytes : bytes;
      const out = uniquePath(outDir, safeName(baseOf(file) + '-compressed', 'file'), '.' + kind);
      await fsp.writeFile(out, finalBytes);
      items.push({
        input: file, ok: true, output: out, originalBytes: beforeBytes, newBytes: finalBytes.length,
        savedBytes: Math.max(0, beforeBytes - finalBytes.length),
        note: improved ? undefined : 'officeAlreadyTight',
      });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('OFFICE_CORRUPT', String((err && err.message) || err));
      items.push({ input: file, ok: false, code: u.code || 'OFFICE_CORRUPT', error: u.message || String(err), originalBytes: beforeBytes });
    }
  }
  const okCount = items.filter((x) => x.ok).length;
  return { ok: true, items, okCount, folder: outDir };
}
