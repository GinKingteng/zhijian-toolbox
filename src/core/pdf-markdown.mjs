// 指间轻转 · PDF→Markdown（P19）
//
// 导出：pdfToMarkdown(file, opts)
// opts: { outDir, ocrScanned (默认 false), mergeParagraphs (默认 true), password, onProgress, signal, isCancelled }
//
// 能力与边界（尽力而为的版式启发式）：
// - 文字型 PDF：pdfjs getTextContent → 按 y 聚类成行、按 x 间隙分列；
//   正文字号取加权众数，更大的字号按大小排序依次映射为 # / ## / ### 标题；
// - 普通行按行距与行尾标点合并段落（mergeParagraphs=false 时保留逐行）；
// - 识别 `• - *` 与 `1.`/`1)`/`1、` 列表；
// - 连续多行且各列 x 对齐（≥2 列）→ 管道表（首行作表头，输出 Markdown 表格）；
// - 每页开头写一条 HTML 注释 `<!-- page N -->` 作为分页注释；
// - ocrScanned=true：对无文字层的页调用 ocr-tools 的 recognizeFiles 取文本再拼入；
//   OCR 不可用/失败时抛明确错误（COMPONENT_MISSING / OCR_FAILED 等），不静默；
// - 全文件没有任何文字层（OCR 关闭）→ NO_TEXT_LAYER（中文提示先 OCR）；
// - 输出 <原名>.md（uniquePath），不修改原文件。
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { UserError } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, isPdf, uniquePath } from './files.mjs';

const require = createRequire(import.meta.url);
// 用 CJS 构建的 @cantoo/pdf-lib：支持 load({password})；与 pdf-extra 一致。
const pdfLibCjs = require('@cantoo/pdf-lib');

const PDFJS_DIR = path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
const STANDARD_FONT_DATA_URL = path.join(PDFJS_DIR, 'standard_fonts') + path.sep;
pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const NO_SPACE_BEFORE = /^[，。；：、！？）》】”’]/;
const SENTENCE_END_RE = /[。！？!?；;]$/;
const BULLET_RE = /^\s*[•·▪◦●○*\-–—]\s+(.+)$/;
const ORDERED_RE = /^\s*(\d{1,3})[.)、]\s+(.+)$/;

function msgOf(err) {
  return String((err && err.message) || err || '');
}

function checkCancelled(opts) {
  if (opts && (opts.signal?.aborted || (typeof opts.isCancelled === 'function' && opts.isCancelled()))) {
    throw new UserError('CANCELLED', '已取消');
  }
}

/** 先用 pdf-lib 校验密码/加密状态与页数（与其它 PDF 工具错误码一致）。 */
async function validatePdf(file, password) {
  const bytes = await fsp.readFile(file);
  const loadOpts = { updateMetadata: false };
  if (typeof password === 'string') loadOpts.password = password;
  let doc;
  try {
    doc = await pdfLibCjs.PDFDocument.load(bytes, loadOpts);
  } catch (err) {
    if (err instanceof UserError) throw err;
    const msg = msgOf(err);
    if (/Password incorrect|incorrect password/i.test(msg)) {
      throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
    }
    if (/NEEDS PASSWORD/i.test(msg)) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    if (err && (err.name === 'EncryptedPDFError' || /encrypted|encryption/i.test(msg))) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码或加密保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
  return { doc, bytes };
}

async function openPdfjs(file, password) {
  const bytes = await fsp.readFile(file);
  const params = {
    data: new Uint8Array(bytes),
    standardFontDataUrl: STANDARD_FONT_DATA_URL,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  };
  if (typeof password === 'string' && password.length > 0) params.password = password;
  const task = pdfjsLib.getDocument(params);
  try {
    const pdf = await task.promise;
    return { pdf, task };
  } catch (err) {
    try { await task.destroy(); } catch { /* ignore */ }
    if (err instanceof UserError) throw err;
    const msg = msgOf(err);
    if (err && err.name === 'PasswordException') {
      if (err.code === 2 || /incorrect/i.test(msg)) {
        throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      }
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    if (/password|encrypt/i.test(msg)) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码或加密保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

/* ------------------------------------------------------------------ */
/* 版式分析：textContent → 行 / 单元格                                  */
/* ------------------------------------------------------------------ */

function joinSegs(items) {
  let out = '';
  let prev = null;
  for (const it of items) {
    if (!prev) {
      out = it.text;
      prev = it;
      continue;
    }
    const gap = it.x - (prev.x + (prev.width || 0));
    if (gap > Math.max(1.5, it.h * 0.22)) {
      const a = out[out.length - 1] || '';
      const b = it.text[0] || '';
      if (!(CJK_RE.test(a) || CJK_RE.test(b)) && !NO_SPACE_BEFORE.test(b)) out += ' ';
    }
    out += it.text;
    prev = it;
  }
  return out;
}

/** 把一行内的文本项按列间隙分成单元格（仅统计非空白文本项）。 */
function lineCells(line) {
  const cells = [];
  let cur = null;
  for (const it of line.items) {
    const h = it.h || line.h || 12;
    if (!cur) {
      cur = { x: it.x, right: it.x + (it.width || 0), text: it.text };
      cells.push(cur);
      continue;
    }
    const gap = it.x - cur.right;
    if (gap > Math.max(2.5, h * 1.2)) {
      cur = { x: it.x, right: it.x + (it.width || 0), text: it.text };
      cells.push(cur);
    } else {
      if (gap > Math.max(1.5, h * 0.22)) {
        const a = cur.text[cur.text.length - 1] || '';
        const b = it.text[0] || '';
        if (!(CJK_RE.test(a) || CJK_RE.test(b)) && !NO_SPACE_BEFORE.test(b)) cur.text += ' ';
      }
      cur.text += it.text;
      cur.right = Math.max(cur.right, it.x + (it.width || 0));
    }
  }
  return cells
    .map((c) => ({ x: c.x, right: c.right, text: c.text.replace(/\s+/g, ' ').trim() }))
    .filter((c) => c.text !== '');
}

/** pdfjs textContent → 行数组（y 从上到下；空/空白文本项丢弃）。 */
function pageLines(textContent) {
  const items = [];
  for (const raw of (textContent && textContent.items) || []) {
    const str = typeof raw.str === 'string' ? raw.str : '';
    if (!str.trim()) continue;
    const tr = Array.isArray(raw.transform) ? raw.transform : [1, 0, 0, 1, 0, 0];
    const h = Math.hypot(Number(tr[2]) || 0, Number(tr[3]) || 0) || 12;
    items.push({
      text: str,
      x: Number(tr[4]) || 0,
      y: Number(tr[5]) || 0,
      h,
      width: Number(raw.width) || 0,
    });
  }
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of items) {
    let line = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 6; i -= 1) {
      const l = lines[i];
      if (Math.abs(l.y - it.y) <= Math.max(2, it.h * 0.42)) {
        line = l;
        break;
      }
    }
    if (!line) {
      line = { y: it.y, h: it.h, items: [] };
      lines.push(line);
    }
    line.items.push(it);
    line.h = Math.max(line.h, it.h);
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.x = l.items[0].x;
    l.right = Math.max(...l.items.map((it) => it.x + (it.width || 0)));
    l.text = joinSegs(l.items).replace(/\s+/g, ' ').trim();
  }
  lines.sort((a, b) => b.y - a.y);
  for (const l of lines) l.cells = lineCells(l);
  return lines.filter((l) => l.text !== '');
}

/** 正文字号：按字符数加权的众数（四舍五入到 0.5）。 */
function pickBodySize(lines) {
  const weights = new Map();
  for (const l of lines) {
    const key = Math.round(l.h * 2) / 2;
    weights.set(key, (weights.get(key) || 0) + Math.max(1, l.text.length));
  }
  let body = 12;
  let maxWeight = -1;
  for (const [size, weight] of weights) {
    if (weight > maxWeight || (weight === maxWeight && size < body)) {
      maxWeight = weight;
      body = size;
    }
  }
  return body;
}

/** 比正文明显更大的字号（降序、去重）。 */
function pickHeadingSizes(lines, bodySize) {
  const set = new Set();
  for (const l of lines) {
    const key = Math.round(l.h * 2) / 2;
    if (key > bodySize * 1.15) set.add(key);
  }
  return [...set].sort((a, b) => b - a);
}

function headingLevelOf(h, bodySize, headingSizes) {
  if (!(h > bodySize * 1.15) || headingSizes.length === 0) return 0;
  let best = Infinity;
  let idx = 0;
  headingSizes.forEach((size, i) => {
    const d = Math.abs(size - h);
    if (d < best) {
      best = d;
      idx = i;
    }
  });
  return Math.min(3, idx + 1);
}

function endsSentence(text) {
  const t = String(text || '').replace(/["'”’)\]]+$/, '').trim();
  return SENTENCE_END_RE.test(t) || /\.$/.test(t);
}

function joinParagraph(a, b) {
  const left = String(a || '').replace(/\s+$/, '');
  const right = String(b || '').replace(/^\s+/, '');
  if (!left) return right;
  if (!right) return left;
  if (/[A-Za-z]-$/.test(left) && /^[a-z]/.test(right)) return left.slice(0, -1) + right;
  const lc = left[left.length - 1];
  const rc = right[0];
  if (CJK_RE.test(lc) || CJK_RE.test(rc)) return left + right;
  return left + ' ' + right;
}

function matchList(text) {
  const bullet = BULLET_RE.exec(text);
  if (bullet) return { bullet: true, text: bullet[1].trim() };
  const ordered = ORDERED_RE.exec(text);
  if (ordered) return { bullet: false, number: Number(ordered[1]), text: ordered[2].trim() };
  return null;
}

/* ------------------------------------------------------------------ */
/* 一页 → 块（标题/段落/列表/表格）                                     */
/* ------------------------------------------------------------------ */

function classifyPage(lines, { bodySize, headingSizes, mergeParagraphs, opts }) {
  const blocks = [];
  let para = null;
  let paraPrevLine = null;
  const flushPara = () => {
    if (para !== null) {
      blocks.push({ type: 'paragraph', text: para });
      para = null;
    }
    paraPrevLine = null;
  };
  const isHeading = (line) => headingLevelOf(line.h, bodySize, headingSizes) > 0;
  const headingLevel = (line) => headingLevelOf(line.h, bodySize, headingSizes);

  let i = 0;
  while (i < lines.length) {
    checkCancelled(opts);
    const line = lines[i];
    const hLevel = headingLevel(line);

    // 1) 表格：连续多行都 ≥2 个单元格、列数一致且各列左边界对齐
    if (hLevel === 0 && line.cells.length >= 2) {
      const colCount = line.cells.length;
      const baseXs = line.cells.map((c) => c.x);
      const tol = Math.max(18, line.h * 2.5);
      const group = [line];
      let prev = line;
      let j = i + 1;
      while (j < lines.length) {
        const nxt = lines[j];
        if (isHeading(nxt) || nxt.cells.length !== colCount) break;
        const gap = prev.y - nxt.y;
        if (gap > Math.max(line.h, nxt.h) * 6) break;
        const aligned = nxt.cells.every((c, k) => Math.abs(c.x - baseXs[k]) <= tol);
        if (!aligned) break;
        group.push(nxt);
        prev = nxt;
        j += 1;
      }
      if (group.length >= 2) {
        flushPara();
        blocks.push({
          type: 'table',
          rows: group.map((l) => l.cells.map((c) => c.text.replace(/\|/g, '\\|'))),
        });
        i = j;
        continue;
      }
    }

    // 2) 标题
    if (hLevel > 0) {
      flushPara();
      blocks.push({ type: 'heading', level: hLevel, text: line.text.replace(/^#+\s*/, '') });
      i += 1;
      continue;
    }

    // 3) 列表
    const list = matchList(line.text);
    if (list) {
      flushPara();
      if (list.bullet) blocks.push({ type: 'list', ordered: false, text: list.text });
      else blocks.push({ type: 'list', ordered: true, number: list.number, text: list.text });
      i += 1;
      continue;
    }

    // 4) 正文段落
    if (!mergeParagraphs) {
      flushPara();
      blocks.push({ type: 'paragraph', text: line.text });
      i += 1;
      continue;
    }
    const gap = paraPrevLine ? paraPrevLine.y - line.y : Infinity;
    const hMax = Math.max(line.h, paraPrevLine ? paraPrevLine.h : line.h);
    const continues = para !== null && gap <= hMax * 1.6 && !endsSentence(paraPrevLine.text);
    if (continues) {
      para = joinParagraph(para, line.text);
      paraPrevLine = line;
    } else {
      flushPara();
      para = line.text;
      paraPrevLine = line;
    }
    i += 1;
  }
  flushPara();
  return blocks;
}

/* ------------------------------------------------------------------ */
/* OCR 文本 → 块（无字号信息，不做标题/表格推断）                        */
/* ------------------------------------------------------------------ */

function ocrTextToBlocks(text, mergeParagraphs) {
  const blocks = [];
  let para = null;
  const flushPara = () => {
    if (para !== null) {
      blocks.push({ type: 'paragraph', text: para });
      para = null;
    }
  };
  const rawLines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  for (const line of rawLines) {
    const list = matchList(line);
    if (list) {
      flushPara();
      if (list.bullet) blocks.push({ type: 'list', ordered: false, text: list.text });
      else blocks.push({ type: 'list', ordered: true, number: list.number, text: list.text });
      continue;
    }
    if (!mergeParagraphs) {
      flushPara();
      blocks.push({ type: 'paragraph', text: line });
      continue;
    }
    if (para !== null && !endsSentence(para)) para = joinParagraph(para, line);
    else {
      flushPara();
      para = line;
    }
  }
  flushPara();
  return blocks;
}

/* ------------------------------------------------------------------ */
/* 块 → Markdown                                                       */
/* ------------------------------------------------------------------ */

function renderBlocks(blocks) {
  const parts = [];
  let prev = null;
  for (const b of blocks) {
    let text;
    if (b.type === 'heading') {
      text = `${'#'.repeat(Math.max(1, Math.min(3, b.level)))} ${b.text}`;
    } else if (b.type === 'paragraph') {
      text = b.text;
    } else if (b.type === 'list') {
      text = b.ordered ? `${b.number}. ${b.text}` : `- ${b.text}`;
    } else if (b.type === 'table') {
      const rows = b.rows.map((r) => `| ${r.join(' | ')} |`);
      const sep = `| ${b.rows[0].map(() => '---').join(' | ')} |`;
      text = [rows[0], sep, ...rows.slice(1)].join('\n');
    } else {
      continue;
    }
    let sepChars = '\n\n';
    if (prev && prev.type === 'list' && b.type === 'list' && prev.ordered === b.ordered) sepChars = '\n';
    if (parts.length > 0) parts.push(sepChars);
    parts.push(text);
    prev = b;
  }
  return parts.join('');
}

/* ------------------------------------------------------------------ */
/* OCR 单页                                                            */
/* ------------------------------------------------------------------ */

async function ocrPageText(file, pageNo, opts) {
  let recognizeFiles;
  try {
    ({ recognizeFiles } = await import('./ocr-tools.mjs'));
  } catch (err) {
    throw new UserError('OCR_FAILED', `OCR 组件加载失败：${msgOf(err)}`);
  }
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-md-ocr-'));
  try {
    let source = file;
    // ocr-tools 打开 PDF 时不支持密码；带密码（含空字符串）时先解密出一份临时无密码副本再 OCR。
    if (typeof opts.password === 'string') {
      const { doc } = await validatePdf(file, opts.password);
      const plain = await doc.save({ useObjectStreams: true });
      source = path.join(workDir, `source-${path.basename(file)}`);
      await fsp.writeFile(source, plain);
    }
    const res = await recognizeFiles([source], {
      outDir: workDir,
      format: 'txt',
      pages: String(pageNo),
      languages: opts.languages,
      dpi: opts.dpi,
      onProgress: opts.onProgress
        ? (p) => opts.onProgress({ current: p.current ?? 1, total: p.total ?? 1, file: path.basename(file), stage: 'pdf-to-markdown-ocr', page: pageNo })
        : undefined,
    });
    const item = res && Array.isArray(res.items) ? res.items[0] : null;
    if (!item) throw new UserError('OCR_FAILED', `第 ${pageNo} 页 OCR 没有返回结果`);
    if (!item.ok) {
      throw new UserError(item.code || 'OCR_FAILED', item.error || `第 ${pageNo} 页 OCR 识别失败`);
    }
    const text = item.output ? await fsp.readFile(item.output, 'utf8') : '';
    return { text, confidenceAvg: item.confidenceAvg };
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('OCR_FAILED', `第 ${pageNo} 页 OCR 识别失败：${msgOf(err)}`);
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* 导出：pdfToMarkdown                                                 */
/* ------------------------------------------------------------------ */

/**
 * @param {string} file PDF 路径
 * @param {{outDir?: string, ocrScanned?: boolean, mergeParagraphs?: boolean, password?: string,
 *          languages?: string|string[], dpi?: number, onProgress?: Function, signal?: AbortSignal,
 *          isCancelled?: () => boolean, warnings?: Array<object>}} [opts]
 * @returns {Promise<{ok:true, output:string, outputs:string[], pageCount:number, chars:number,
 *          pages:Array<{page:number, chars:number, ocr:boolean}>,
 *          items:Array<{input:string, output:string, ok:true, pageCount:number, pages:number, chars:number}>,
 *          warnings:Array<object>, size:number}>}
 */
export async function pdfToMarkdown(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转 Markdown 只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const ocrScanned = opts.ocrScanned === true;
  const mergeParagraphs = opts.mergeParagraphs !== false;
  const warnings = [];

  // 密码/加密/页数校验（与其它 PDF 工具一致）
  await validatePdf(file, opts.password);

  const base = baseOf(file);
  const opened = await openPdfjs(file, opts.password);
  const { pdf, task } = opened;
  let pageModels;
  let bodySize = 12;
  let headingSizes = [];
  let textLineCount = 0;
  try {
    pageModels = [];
    let totalChars = 0;
    for (let pn = 1; pn <= pdf.numPages; pn += 1) {
      checkCancelled(opts);
      if (typeof opts.onProgress === 'function') {
        opts.onProgress({ current: pn, total: pdf.numPages, file: path.basename(file), stage: 'pdf-to-markdown' });
      }
      const page = await pdf.getPage(pn);
      const tc = await page.getTextContent();
      const lines = pageLines(tc);
      const chars = lines.reduce((sum, l) => sum + l.text.length, 0);
      pageModels.push({ page: pn, lines, chars });
      totalChars += chars;
      textLineCount += lines.length;
      try { page.cleanup(); } catch { /* ignore */ }
    }

    const allLines = pageModels.filter((pm) => pm.chars > 0).flatMap((pm) => pm.lines);
    if (allLines.length > 0) {
      bodySize = pickBodySize(allLines);
      headingSizes = pickHeadingSizes(allLines, bodySize);
    }

    if (totalChars === 0 && !ocrScanned) {
      throw new UserError('NO_TEXT_LAYER', '这个 PDF 没有文字层（可能是扫描件），请先开启 OCR 识别或先做文字识别后再转 Markdown');
    }

    const ocrTexts = new Map();
    const ocrPages = pageModels.filter((pm) => pm.chars === 0).map((pm) => pm.page);
    if (ocrScanned && ocrPages.length > 0) {
      for (const pn of ocrPages) {
        checkCancelled(opts);
        const { text } = await ocrPageText(file, pn, opts);
        if (text && text.trim()) {
          ocrTexts.set(pn, text);
          warnings.push({ code: 'OCR_PAGE_USED', page: pn, message: `第 ${pn} 页没有文字层，已使用 OCR 识别文本` });
        }
      }
      if (totalChars === 0 && ocrTexts.size === 0) {
        throw new UserError('NO_TEXT_LAYER', '这个 PDF 没有可提取的文字（OCR 也未识别到文字），请确认 PDF 内容或先做文字识别');
      }
    }

    const pageSections = [];
    const pageInfo = [];
    for (const pm of pageModels) {
      checkCancelled(opts);
      let blocks;
      let ocr = false;
      if (pm.chars > 0) {
        blocks = classifyPage(pm.lines, { bodySize, headingSizes, mergeParagraphs, opts });
      } else if (ocrTexts.has(pm.page)) {
        blocks = ocrTextToBlocks(ocrTexts.get(pm.page), mergeParagraphs);
        ocr = true;
      } else {
        blocks = [];
        warnings.push({ code: 'NO_TEXT_PAGE', page: pm.page, message: `第 ${pm.page} 页没有可提取的文字（可能是扫描件）` });
      }
      const body = renderBlocks(blocks);
      pageSections.push(`<!-- page ${pm.page} -->${body ? '\n\n' + body : ''}`);
      pageInfo.push({ page: pm.page, chars: body.length, ocr });
    }
    if (Array.isArray(opts.warnings)) opts.warnings.push(...warnings);

    if (textLineCount === 0 && ocrTexts.size === 0) {
      throw new UserError('NO_TEXT_LAYER', '这个 PDF 没有文字层（可能是扫描件），请先开启 OCR 识别或先做文字识别后再转 Markdown');
    }

    const markdown = pageSections.join('\n\n') + '\n';
    const out = uniquePath(outDir, base, '.md');
    await fsp.writeFile(out, markdown, 'utf8');
    const pagesWithContent = pageInfo.filter((p) => p.chars > 0).length;
    return {
      ok: true,
      output: out,
      outputs: [out],
      pageCount: pdf.numPages,
      chars: markdown.length,
      pages: pageInfo,
      items: [{
        input: file, output: out, ok: true,
        pageCount: pdf.numPages, pages: pagesWithContent, chars: markdown.length,
      }],
      warnings,
      size: Buffer.byteLength(markdown, 'utf8'),
    };
  } finally {
    try { if (pdf && typeof pdf.destroy === 'function') await pdf.destroy(); } catch { /* ignore */ }
    try { if (task && typeof task.destroy === 'function') await task.destroy(); } catch { /* ignore */ }
  }
}

export default { pdfToMarkdown };
