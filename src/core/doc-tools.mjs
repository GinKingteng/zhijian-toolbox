// 指间轻转 · 文档转换与 Office 无损压缩核心
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import {
  Document, Packer, Paragraph, TextRun, ImageRun, PageBreak,
  Table, TableRow, TableCell, WidthType, BorderStyle,
} from 'docx';
import { UserError } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, isPdf, safeName, uniquePath } from './files.mjs';
import { layoutLinesWithTables, ocrImageToResult } from './ocr-tools.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

let standardFontDataUrl = '';
try {
  const pkgFile = fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'));
  standardFontDataUrl = path.join(path.dirname(pkgFile), 'standard_fonts') + path.sep;
} catch { standardFontDataUrl = ''; }

async function openPdfjs(file, password) {
  const bytes = await fsp.readFile(file);
  const params = {
    data: new Uint8Array(bytes), standardFontDataUrl, useWorkerFetch: false,
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0,
  };
  const provided = typeof password === 'string' && password.length > 0;
  if (provided) params.password = password;
  let task;
  try {
    task = pdfjsLib.getDocument(params);
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch {}
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    const code = err && err.code;
    if ((err && err.name === 'PasswordException') || code === 1 || code === 2 || /password|encrypt/i.test(msg)) {
      if (code === 2 || /incorrect password|invalid password/i.test(msg)) {
        throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      }
      if (provided) throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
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

// ---------------------------------------------------------------------------
// editable 模式增强：内嵌图片提取、简单表格 → Word 表格、扫描页 OCR 回填
// ---------------------------------------------------------------------------

function waitForPdfObject(page, id, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    try {
      if (page.objs && typeof page.objs.has === 'function' && page.objs.has(id)) {
        try {
          const v = page.objs.get(id);
          clearTimeout(timer);
          if (v) return finish(v);
        } catch { /* 继续走回调 */ }
      }
      if (page.objs && typeof page.objs.get === 'function') {
        try {
          const maybe = page.objs.get(id, (obj) => {
            clearTimeout(timer);
            finish(obj || null);
          });
          if (maybe) {
            clearTimeout(timer);
            finish(maybe);
          }
        } catch {
          clearTimeout(timer);
          finish(null);
        }
      } else {
        clearTimeout(timer);
        finish(null);
      }
    } catch {
      clearTimeout(timer);
      finish(null);
    }
  });
}

function imageObjToPng(obj) {
  const { width, height, kind } = obj || {};
  const w = Number(width);
  const h = Number(height);
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) throw new Error('图片对象缺少有效尺寸');
  if (w * h > 40_000_000) throw new Error('图片尺寸过大');
  let data = obj.data;
  if (!data && obj.bitmap) {
    const canvas = createCanvas(w, h);
    canvas.getContext('2d').drawImage(obj.bitmap, 0, 0);
    return { png: canvas.toBuffer('image/png'), width: w, height: h };
  }
  if (!data || typeof data.length !== 'number') throw new Error('图片对象缺少像素数据');
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  const imgData = ctx.createImageData(w, h);
  const out = imgData.data;
  if (kind === 3) {
    // RGBA_32BPP
    const n = Math.min(out.length, data.length);
    for (let i = 0; i < n; i += 1) out[i] = data[i];
  } else if (kind === 2) {
    // RGB_24BPP
    const n = w * h;
    for (let i = 0, j = 0; i < n; i += 1, j += 3) {
      out[i * 4] = data[j];
      out[i * 4 + 1] = data[j + 1];
      out[i * 4 + 2] = data[j + 2];
      out[i * 4 + 3] = 255;
    }
  } else if (kind === 1) {
    // GRAYSCALE_1BPP：1=白，0=黑
    const rowBytes = (w + 7) >> 3;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const bit = (data[y * rowBytes + (x >> 3)] >> (7 - (x & 7))) & 1;
        const v = bit ? 255 : 0;
        const o = (y * w + x) * 4;
        out[o] = v;
        out[o + 1] = v;
        out[o + 2] = v;
        out[o + 3] = 255;
      }
    }
  } else {
    throw new Error(`不支持的图片像素格式 kind=${kind}`);
  }
  ctx.putImageData(imgData, 0, 0);
  return { png: canvas.toBuffer('image/png'), width: w, height: h };
}

async function extractPageImages(page) {
  const images = [];
  let failed = 0;
  try {
    const ops = await page.getOperatorList();
    const fn = ops.fnArray || [];
    const args = ops.argsArray || [];
    const OPS = pdfjsLib.OPS;
    const jobs = [];
    const seen = new Set();
    for (let i = 0; i < fn.length; i += 1) {
      const op = fn[i];
      const a = args[i] || [];
      if (op === OPS.paintImageXObject || op === OPS.paintImageXObjectRepeat) {
        const id = a[0];
        if (typeof id !== 'string' || seen.has(id)) continue;
        seen.add(id);
        jobs.push({ source: 'xobject', id });
      } else if (op === OPS.paintInlineImageXObject) {
        jobs.push({ source: 'inline', obj: a[0] });
      }
    }
    for (const job of jobs) {
      try {
        let obj = job.obj;
        if (job.source === 'xobject') obj = await waitForPdfObject(page, job.id, 5000);
        if (!obj) { failed += 1; continue; }
        const { png, width, height } = imageObjToPng(obj);
        images.push({ png, width, height });
      } catch { failed += 1; /* 单张提取失败，调用方按数量汇报 */ }
    }
  } catch { /* operator list 失败则视为无内嵌图 */ }
  return { images, failed };
}

function imageParagraphFromPng(png, widthPx, heightPx) {
  return new Paragraph({
    children: [new ImageRun({
      type: 'png', data: png,
      transformation: { width: Math.max(1, Math.round(widthPx)), height: Math.max(1, Math.round(heightPx)) },
    })],
  });
}

function wholePageImageParagraph(png, baseVp) {
  const wPx = Math.min(600, Math.max(120, Math.round(baseVp.width * 96 / 72)));
  const hPx = Math.round(wPx * (baseVp.height / Math.max(1, baseVp.width)));
  return imageParagraphFromPng(png, wPx, Math.min(800, hPx));
}

function embeddedImageParagraph(img, baseVp) {
  const maxW = Math.max(120, baseVp.width * 96 / 72);
  const wPx = Math.min(img.width, maxW, 900);
  const hPx = Math.max(1, Math.round(wPx * img.height / Math.max(1, img.width)));
  return imageParagraphFromPng(img.png, wPx, hPx);
}

function wordTableFromMatrix(matrix, spans) {
  const cols = matrix.reduce((m, r) => Math.max(m, r.length), 0);
  const spanAt = new Map((spans || []).map((s) => [`${s.row}:${s.col}`, s.span]));
  const border = { style: BorderStyle.SINGLE, size: 4, color: '808080' };
  const rows = matrix.map((cells, ri) => {
    const rowCells = [];
    for (let ci = 0; ci < cols; ci += 1) {
      const span = spanAt.get(`${ri}:${ci}`) || 1;
      const text = String(cells[ci] ?? '');
      rowCells.push(new TableCell({
        ...(span > 1 ? { columnSpan: span } : {}),
        children: [new Paragraph({ children: [new TextRun({ text, size: 22 })] })],
      }));
      ci += span - 1;
    }
    return new TableRow({ children: rowCells });
  });
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: border, bottom: border, left: border, right: border,
      insideHorizontal: border, insideVertical: border,
    },
    rows,
  });
}

/** 行 → Word 元素：连续的多列表格行生成 Word 表格，其余行生成段落。 */
function docxChildrenFromLines(lines) {
  const { rows, body, blocks } = layoutLinesWithTables(lines || []);
  const children = [];
  let normal = [];
  let tables = 0;
  const flush = () => {
    if (!normal.length) return;
    const paras = linesToParagraphs(normal, body || 12);
    for (const para of paras) children.push(para);
    normal = [];
  };
  const blockAt = new Map(blocks.map((b) => [b.start, b]));
  for (let i = 0; i < rows.length; i += 1) {
    const block = blockAt.get(i);
    if (block) {
      flush();
      children.push(wordTableFromMatrix(block.matrix, block.spans));
      tables += 1;
      i = block.end - 1;
      continue;
    }
    normal.push(rows[i]);
  }
  flush();
  const chars = rows.map((r) => r.text).join('').replace(/\s+/g, '').length;
  return { children, tables, chars };
}

/** 把 OCR 的归一化行（原点左下）换算成 PDF 页 pt 坐标的文本行（供 layoutLinesWithTables）。 */
function ocrLinesToPdfLines(ocrLines, pageW, pageH) {
  const out = [];
  for (const l of (ocrLines || [])) {
    const text = String((l && l.text) || '').replace(/\r/g, '').trim();
    if (!text) continue;
    out.push({
      text,
      x: Math.max(0, (Number(l.x) || 0) * pageW),
      y: Math.max(0, (Number(l.y) || 0) * pageH),
      w: Math.max(1, (Number(l.w) || 0.02) * pageW),
      h: Math.max(1, (Number(l.h) || 0.02) * pageH),
    });
  }
  return out;
}

async function renderPdfPagePng(page, baseVp, maxDim = 2200) {
  let scale = 1.5;
  const biggest = Math.max(baseVp.width, baseVp.height);
  if (biggest * scale > maxDim) scale = maxDim / Math.max(1, biggest);
  const vp = page.getViewport({ scale });
  const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
  return canvas.toBuffer('image/png');
}

/**
 * PDF → Word（.docx）。
 * mode=layout（默认）：逐页高清渲染为图片，按原 PDF 页面尺寸零边距放入 Word，
 *   完整保留表格、段落、标题、图片、分栏和图表版式；页面文字不可编辑，不做 OCR。
 * mode=editable：有文字层的页重建可编辑文字（标题/段落 + 简单表格 → Word 表格）并嵌入页内图片；
 *   无文字层的扫描页走系统 OCR 回填文字（kind=ocr），OCR 不可用时降级为图片页并记 note；
 *   返回 pageDetails/items 逐页说明 {page, kind, chars, images, tables}（pages 仍是总页数）。
 */
export async function pdfToWord(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转 Word 只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const base = safeName(baseOf(file), 'document');
  const mode = opts.mode === 'editable' ? 'editable' : 'layout';
  const { pdf, task } = await openPdfjs(file, opts.password);
  const warnings = [];
  const children = [];
  const sections = [];
  const pageDetails = [];
  const notes = [];
  let imagePages = 0; let textPages = 0;
  let ocrPages = 0;
  let ocrState = 'unknown'; // unknown | available | unavailable（组件缺失后不再逐页重试）
  let ocrUnavailableMessage = '';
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
        pageDetails.push({ page: p, kind: 'image', chars: 0, images: 1, tables: 0 });
        imagePages += 1;
        continue;
      }
      const tc = await page.getTextContent();
      const lines = pageLines(tc);
      if (p > 1) children.push(new Paragraph({ children: [new PageBreak()] }));
      if (!lines.length) {
        // 扫描页（无文字层）：先走系统 OCR 回填文字，再保留整页扫描图
        let ocrPage = null;
        let ocrText = '';
        if (ocrState !== 'unavailable') {
          try {
            const ocrRes = await ocrImageToResult(file, {
              pages: String(p), password: opts.password, dpi: 200, languages: opts.languages,
            });
            ocrPage = ocrRes.pages && ocrRes.pages[0] ? ocrRes.pages[0] : null;
            ocrText = ocrPage ? String(ocrPage.text || '') : '';
            ocrState = 'available';
          } catch (err) {
            if (err instanceof UserError && err.code === 'COMPONENT_MISSING') {
              ocrState = 'unavailable';
              ocrUnavailableMessage = String(err.message || '');
            } else {
              warnings.push({
                code: 'OCR_FAILED', page: p,
                message: `第 ${p} 页 OCR 识别失败：${String((err && err.message) || err).slice(0, 200)}`,
              });
            }
          }
        }
        const png = await renderPdfPagePng(page, baseVp);
        if (ocrText.trim() && ocrPage) {
          const ocrLines = ocrLinesToPdfLines(ocrPage.lines, baseVp.width, baseVp.height);
          const built = docxChildrenFromLines(ocrLines);
          for (const c of built.children) children.push(c);
          children.push(wholePageImageParagraph(png, baseVp));
          ocrPages += 1;
          pageDetails.push({ page: p, kind: 'ocr', chars: built.chars, images: 1, tables: built.tables });
          notes.push(`第 ${p} 页：系统 OCR 识别页（回填文字 ${built.chars} 字、表格 ${built.tables} 个，请核对识别结果），保留扫描图片`);
        } else {
          children.push(wholePageImageParagraph(png, baseVp));
          imagePages += 1;
          let reason = 'OCR 识别失败，未回填文字';
          if (ocrState === 'unavailable') {
            reason = '系统 OCR 组件不可用，无法回填文字';
            warnings.push({
              code: 'OCR_UNAVAILABLE', page: p,
              message: `第 ${p} 页没有文字层，系统 OCR 不可用${ocrUnavailableMessage ? '（' + ocrUnavailableMessage.slice(0, 120) + '）' : ''}，已按图片页保留`,
            });
          } else if (ocrPage) {
            reason = 'OCR 未识别出文字';
            warnings.push({
              code: 'OCR_EMPTY', page: p,
              message: `第 ${p} 页没有文字层，OCR 未识别出文字，已按图片页保留`,
            });
          }
          warnings.push({ code: 'IMAGE_ONLY_PAGE', page: p, message: `第 ${p} 页没有可编辑文字，已按图片页保留` });
          pageDetails.push({ page: p, kind: 'image', chars: 0, images: 1, tables: 0 });
          notes.push(`第 ${p} 页：图片页（${reason}），文字不可编辑`);
        }
        continue;
      }
      // 有文字层的页：可编辑文字（标题/段落 + 简单表格）+ 保留内嵌图片
      textPages += 1;
      const built = docxChildrenFromLines(lines);
      for (const c of built.children) children.push(c);
      let images = 0;
      let failed = 0;
      const extracted = await extractPageImages(page);
      const pics = extracted.images;
      failed += extracted.failed;
      for (const pic of pics) {
        try {
          children.push(embeddedImageParagraph(pic, baseVp));
          images += 1;
        } catch {
          failed += 1;
        }
      }
      if (failed > 0) {
        warnings.push({
          code: 'IMAGES_EXTRACT_FAILED', page: p, count: failed,
          message: `第 ${p} 页有 ${failed} 张内嵌图片未能嵌入 Word`,
        });
      }
      pageDetails.push({ page: p, kind: 'editable', chars: built.chars, images, tables: built.tables });
      notes.push(`第 ${p} 页：可编辑文字页，${built.chars} 字，表格 ${built.tables} 个，保留图片 ${images} 张`);
    }
    let doc;
    if (mode === 'layout') {
      doc = new Document({ sections: sections.length ? sections : [{}] });
      notes.push(`共 ${total} 页均按原版式以图片保留（文字不可编辑）`);
    } else {
      doc = new Document({ sections: [{ children: children.length ? children : [new Paragraph({ text: '' })] }] });
      notes.unshift(`共 ${total} 页：可编辑文字页 ${textPages} 页、OCR 识别页 ${ocrPages} 页、图片页 ${imagePages} 页`);
    }
    const buf = await Packer.toBuffer(doc);
    const out = uniquePath(outDir, base, '.docx');
    await fsp.writeFile(out, buf);
    return {
      ok: true, output: out, pages: total, mode,
      textPages: mode === 'layout' ? 0 : textPages,
      imagePages: mode === 'layout' ? total : imagePages,
      ocrPages: mode === 'layout' ? 0 : ocrPages,
      pageDetails, items: pageDetails, notes,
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
