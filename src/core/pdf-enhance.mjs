// 指间轻转 · S4 PDF 增强核心
//
// 本模块导出（S4）：
//   probePdfPages(file, opts)            逐页可读性探测（IPC `pdf-repair-pages` 用）
//   repairPdfEnhanced(file, opts)        修复增强：mode=repair 保留全部页重建 / keepReadable 只保留可读页
//   applyPdfPlan(files, opts)            PDF 页面可视化整理（顺序/旋转/删除/合并/splits 切分）
//   renderPdfThumbs(files, opts)         逐页缩略图 dataUrl（IPC `pdf-thumbs` 用，单文件返回 {ok,total,pages}）
//   writeOutlinesCompat(pdfDoc, entries) 书签接口兼容层：优先用 S1 的 `pdf-bookmarks.mjs`，未就绪时等价兜底
//   readOutlineCompat(file, opts)        同上（读大纲）
//
// 说明：
// - 压缩增强（targetSize / keepTextLayer / 无需压缩）直接在 `pdf-tools.mjs` 的 compressPdf 中实现（不在此重复）。
// - 不改 `pdf-extra.mjs`；`repairPdfEnhanced` 由 lead 在 electron/main.mjs 中替换 `repairPdf` 的派发。
// - 密码只使用当次 opts.password，不写入任何文件/返回值/日志。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { UserError } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, isPdf, safeName, uniquePath,
} from './files.mjs';

const require = createRequire(import.meta.url);
// 与 pdf-extra 一致：用 CJS 构建的 @cantoo/pdf-lib（支持 password 解密；ESM 构建的 PNG 解码在 Electron 下有问题）。
const pdfLib = require('@cantoo/pdf-lib');
const {
  PDFDocument, PDFName, PDFNumber, PDFDict, PDFHexString, PDFNull, degrees,
} = pdfLib;

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

let standardFontDataUrl = '';
try {
  const pkgFile = fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'));
  standardFontDataUrl = path.join(path.dirname(pkgFile), 'standard_fonts') + path.sep;
} catch {
  standardFontDataUrl = '';
}

const MAX_THUMB_PAGES = 300;
const THUMB_WIDTH = 160;

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

function msgOf(err) {
  return String((err && err.message) || err || '');
}

function checkCancelled(opts = {}) {
  if (opts.signal && opts.signal.aborted) throw new UserError('CANCELLED', '已取消');
  if (typeof opts.isCancelled === 'function' && opts.isCancelled()) throw new UserError('CANCELLED', '已取消');
}

/** 用 @cantoo/pdf-lib 打开 PDF（支持 password）：未给密码的加密 PDF → ENCRYPTED_PDF；密码错 → BAD_PASSWORD。 */
async function loadPdfLib(file, password) {
  const bytes = await fsp.readFile(file);
  const loadOpts = { updateMetadata: false };
  if (typeof password === 'string') loadOpts.password = password;
  let doc;
  try {
    doc = await PDFDocument.load(bytes, loadOpts);
  } catch (err) {
    const msg = msgOf(err);
    if (/Password incorrect|incorrect password/i.test(msg)) {
      throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
    }
    if (/NEEDS PASSWORD/i.test(msg)) {
      if (typeof password === 'string') throw new UserError('BAD_PASSWORD', 'PDF 需要打开密码，请检查后重试');
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    if (/encrypt/i.test(msg) || (err && err.name === 'EncryptedPDFError')) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码或加密保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
  return { doc, bytes };
}

/** 用 pdfjs 打开（调用方需先用 loadPdfLib 做过密码/加密判定，pdfjs 会用空密码打开空用户密码文档）。 */
async function openPdfjs(file, password) {
  const bytes = await fsp.readFile(file);
  const params = {
    data: new Uint8Array(bytes),
    standardFontDataUrl,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  };
  if (typeof password === 'string') params.password = password;
  let task;
  try {
    task = pdfjsLib.getDocument(params);
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch {}
    if (err instanceof UserError) throw err;
    const msg = msgOf(err);
    if (err && err.name === 'PasswordException' || /password/i.test(msg)) {
      if (typeof password === 'string') throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

async function destroyPdf(pdf, task) {
  try { if (pdf && typeof pdf.destroy === 'function') await pdf.destroy(); } catch {}
  try { if (task && typeof task.destroy === 'function') await task.destroy(); } catch {}
}

/* ------------------------------------------------------------------ */
/* 书签接口兼容层：优先 S1 的 pdf-bookmarks.mjs，未就绪时等价兜底        */
/* ------------------------------------------------------------------ */

async function loadBookmarkModule() {
  let mod;
  try {
    mod = await import('./pdf-bookmarks.mjs');
  } catch (err) {
    const code = err && err.code;
    const msg = msgOf(err);
    if (code === 'ERR_MODULE_NOT_FOUND' && /pdf-bookmarks/.test(msg)) return null;
    throw err;
  }
  if (mod && typeof mod.writeOutlines === 'function' && typeof mod.readPdfOutline === 'function') return mod;
  return null;
}

function normalizeOutlineEntries(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const page = Number(e.page);
    const level = Number(e.level);
    out.push({
      title: String(e.title ?? ''),
      page: Number.isFinite(page) && page > 0 ? Math.floor(page) : 0,
      level: Number.isFinite(level) && level > 0 ? Math.floor(level) : 1,
    });
  }
  return out;
}

/**
 * 写书签：优先调用 S1 `pdf-bookmarks.mjs` 的 `writeOutlines(pdfDoc, entries)`（同步，内部有严格校验），
 * 模块未落盘时用等价的最小兜底（构建 /Outlines 树，可被 pdfjs getOutline 读回）。
 * entries: [{title, page, level}]，page/level 从 1 起；空数组 = 清除大纲。
 */
export async function writeOutlinesCompat(pdfDoc, entries) {
  const list = Array.isArray(entries) ? entries : [];
  const mod = await loadBookmarkModule();
  if (mod) {
    const result = mod.writeOutlines(pdfDoc, list);
    return result instanceof Promise ? await result : result;
  }
  return writeOutlinesFallback(pdfDoc, list);
}

/** 读书签：优先 S1 `readPdfOutline(file, {password})`；模块未就绪时用 pdfjs getOutline 兜底。 */
export async function readOutlineCompat(file, opts = {}) {
  const mod = await loadBookmarkModule();
  if (mod) {
    const list = await mod.readPdfOutline(file, { password: opts.password, warnings: opts.warnings });
    return normalizeOutlineEntries(list);
  }
  // 兜底前先做密码/加密判定（pdfjs 会空密码打开空用户密码的 PDF）
  await loadPdfLib(file, opts.password);
  return readOutlineFallback(file, opts.password);
}

function writeOutlinesFallback(pdfDoc, entries) {
  const context = pdfDoc.context;
  const catalog = pdfDoc.catalog;
  const list = entries.filter((e) => e && typeof e === 'object');
  if (!list.length) {
    catalog.delete(PDFName.of('Outlines'));
    return [];
  }
  // 扁平 entries → 树
  const roots = [];
  const stack = [{ level: 0, node: { children: roots } }];
  for (const e of list) {
    const level = Math.max(1, Math.floor(Number(e.level) || 1));
    while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
    const node = { title: String(e.title ?? ''), page: Number(e.page) || 0, children: [] };
    stack[stack.length - 1].node.children.push(node);
    stack.push({ level, node });
  }
  const rootRef = context.nextRef();
  const build = (nodes, parentRef) => {
    const refs = nodes.map(() => context.nextRef());
    let total = nodes.length;
    nodes.forEach((node, i) => {
      const d = PDFDict.withContext(context);
      d.set(PDFName.of('Title'), PDFHexString.fromText(node.title));
      d.set(PDFName.of('Parent'), parentRef);
      if (i > 0) d.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < nodes.length - 1) d.set(PDFName.of('Next'), refs[i + 1]);
      const pageNo = node.page;
      if (pageNo >= 1 && pageNo <= pdfDoc.getPageCount()) {
        const pageRef = pdfDoc.getPage(pageNo - 1).ref;
        d.set(PDFName.of('Dest'), context.obj([pageRef, PDFName.of('XYZ'), PDFNull, PDFNull, PDFNull]));
      }
      const child = build(node.children, refs[i]);
      if (child.first) {
        d.set(PDFName.of('First'), child.first);
        d.set(PDFName.of('Last'), child.last);
      }
      if (child.count > 0) d.set(PDFName.of('Count'), PDFNumber.of(child.count));
      total += child.count;
      context.assign(refs[i], d);
    });
    return { first: refs[0] || null, last: refs[refs.length - 1] || null, count: total };
  };
  const top = build(roots, rootRef);
  const root = PDFDict.withContext(context);
  root.set(PDFName.of('Type'), PDFName.of('Outlines'));
  root.set(PDFName.of('First'), top.first);
  root.set(PDFName.of('Last'), top.last);
  root.set(PDFName.of('Count'), PDFNumber.of(top.count));
  context.assign(rootRef, root);
  catalog.set(PDFName.of('Outlines'), rootRef);
  return list.map((e) => ({ title: String(e.title ?? ''), page: Number(e.page) || 0, level: Math.max(1, Math.floor(Number(e.level) || 1)) }));
}

async function readOutlineFallback(file, password) {
  const { pdf, task } = await openPdfjs(file, password);
  const entries = [];
  try {
    const outline = await pdf.getOutline();
    const walk = async (items, level) => {
      for (const it of items || []) {
        let page = 0;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest.length) {
            const first = dest[0];
            if (typeof first === 'number') page = first + 1;
            else if (first && typeof first === 'object') page = (await pdf.getPageIndex(first)) + 1;
          }
        } catch { page = 0; }
        entries.push({ title: String(it.title || ''), page, level });
        if (it.items && it.items.length) await walk(it.items, level + 1);
      }
    };
    await walk(outline, 1);
    return entries;
  } finally {
    await destroyPdf(pdf, task);
  }
}

/* ------------------------------------------------------------------ */
/* 逐页可读性探测（IPC pdf-repair-pages）                              */
/* ------------------------------------------------------------------ */

/**
 * probePdfPages(file, {password, onProgress, signal/isCancelled})
 * 返回 { ok:true, file, total, pages:[{page(1 起), readable, reason}] }；不写任何文件。
 */
export async function probePdfPages(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 修复只能处理 .pdf 文件');
  checkCancelled(opts);
  // 密码/加密先由 pdf-lib 判定（pdfjs 会用空密码悄悄打开空用户密码的文档）；
  // pdf-lib 判定为损坏时不阻挡——损坏的 PDF 仍可交给 pdfjs 逐页探测。
  try {
    await loadPdfLib(file, opts.password);
  } catch (err) {
    if (!(err instanceof UserError) || !['PDF_CORRUPT', 'PDF_EMPTY'].includes(err.code)) throw err;
  }
  const { pdf, task } = await openPdfjs(file, opts.password);
  const total = pdf.numPages;
  const pages = [];
  try {
    for (let pn = 1; pn <= total; pn += 1) {
      checkCancelled(opts);
      if (opts.onProgress) opts.onProgress({ current: pn, total, file: `p${pn}`, stage: 'pdf-probe-pages' });
      let readable = true;
      let reason = '';
      try {
        const page = await pdf.getPage(pn);
        await page.getTextContent();
        await page.getOperatorList();
      } catch (err) {
        readable = false;
        reason = `页面解析失败：${msgOf(err).slice(0, 160)}`;
      }
      pages.push({ page: pn, readable, reason });
    }
  } finally {
    await destroyPdf(pdf, task);
  }
  return { ok: true, file, total, pages };
}

/* ------------------------------------------------------------------ */
/* 修复增强                                                            */
/* ------------------------------------------------------------------ */

/** pdf-lib 打不开时：用 pdfjs 把可读页栅格化重建为 PDF（文字层丢失，调用方写入 warnings）。 */
async function rebuildFromReadablePages(file, opts, pageNumbers) {
  const { pdf, task } = await openPdfjs(file, opts.password);
  try {
    const outDoc = await PDFDocument.create();
    outDoc.setProducer('Zhijian Qingzhuan (指间轻转)');
    outDoc.setCreator('Zhijian Qingzhuan (指间轻转)');
    for (const pn of pageNumbers) {
      checkCancelled(opts);
      const page = await pdf.getPage(pn);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 150 / 72 });
      const canvas = createCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
      const jpeg = canvas.toBuffer('image/jpeg', 82);
      const img = await outDoc.embedJpg(jpeg);
      const outPage = outDoc.addPage([base.width, base.height]);
      outPage.drawImage(img, { x: 0, y: 0, width: base.width, height: base.height });
    }
    return Buffer.from(await outDoc.save({ useObjectStreams: false }));
  } finally {
    await destroyPdf(pdf, task);
  }
}

/**
 * repairPdfEnhanced(file, {outDir, mode:'repair'|'keepReadable', password, onProgress, signal/isCancelled})
 * - repair（默认）：尽量保留全部页重建（输出 <原名>-修复.pdf）。
 * - keepReadable：只保留 probe 判定可读的页（输出 <原名>-可读页.pdf）。
 * 返回 { ok, output, size, originalBytes, pageCount, kept, total, mode, pages, keptPages, skippedPages, warnings, items, outputs }。
 * 没有任何可读页 → UserError('PDF_CORRUPT')。输入带打开密码时输出副本不加密（warnings 有 DECRYPTED_OUTPUT）。
 */
export async function repairPdfEnhanced(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 修复只能处理 .pdf 文件');
  checkCancelled(opts);
  const outDir = ensureDir(String(opts.outDir || ''));
  const mode = opts.mode === 'keepReadable' ? 'keepReadable' : 'repair';
  const probe = await probePdfPages(file, opts);
  const total = probe.total;
  const pages = probe.pages;
  const readablePages = pages.filter((p) => p.readable).map((p) => p.page);
  const skippedPages = pages.filter((p) => !p.readable).map((p) => p.page);
  if (readablePages.length === 0) {
    throw new UserError('PDF_CORRUPT', `无法修复这个 PDF：${path.basename(file)}（没有任何可读页）`);
  }
  const warnings = [];
  if (typeof opts.password === 'string' && opts.password.length > 0) {
    warnings.push({ code: 'DECRYPTED_OUTPUT', message: '输入文件带打开密码，修复后的副本未加密' });
  }
  const originalBytes = (await fsp.stat(file)).size;
  const base = safeName(baseOf(file), 'document');
  let outBytes;
  let keptPages;
  try {
    const { doc } = await loadPdfLib(file, opts.password);
    const keep = mode === 'keepReadable' ? readablePages : doc.getPageIndices().map((i) => i + 1);
    const outDoc = await PDFDocument.create();
    outDoc.setProducer('Zhijian Qingzhuan (指间轻转)');
    outDoc.setCreator('Zhijian Qingzhuan (指间轻转)');
    const copied = await outDoc.copyPages(doc, keep.map((n) => n - 1));
    copied.forEach((p) => outDoc.addPage(p));
    outBytes = Buffer.from(await outDoc.save({ useObjectStreams: false }));
    keptPages = keep;
  } catch (err) {
    if (err instanceof UserError && ['ENCRYPTED_PDF', 'BAD_PASSWORD', 'PDF_EMPTY'].includes(err.code)) throw err;
    // pdf-lib 加载失败：逐页栅格化可读页重建（文字层丢失，明确给 warnings）
    warnings.push({ code: 'REBUILD_FROM_PAGES', message: '常规解析失败，已按可读页逐页重建（文字层可能丢失）' });
    outBytes = await rebuildFromReadablePages(file, opts, readablePages);
    keptPages = readablePages;
  }
  const suffix = mode === 'keepReadable' ? '-可读页' : '-修复';
  const out = uniquePath(outDir, `${base}${suffix}`, '.pdf');
  await fsp.writeFile(out, outBytes);
  return {
    ok: true,
    output: out,
    outputs: [out],
    size: outBytes.length,
    originalBytes,
    pageCount: keptPages.length,
    kept: keptPages.length,
    total,
    mode,
    pages,
    keptPages,
    skippedPages,
    warnings,
    items: [{ input: file, output: out, ok: true, pages: keptPages.length, skippedPages }],
  };
}

/* ------------------------------------------------------------------ */
/* 可视化整理 applyPdfPlan                                             */
/* ------------------------------------------------------------------ */

/** 书签标题去掉导出/OCR 流程追加的 `-searchable` / `-ocr` 后缀（只用于书签标题，不改文件名）。 */
function stripBookmarkSuffix(title) {
  const raw = String(title || '').replace(/\s+/g, ' ').trim();
  const cleaned = raw.replace(/(?:-searchable|-ocr)+$/i, '').trim();
  return cleaned || raw;
}

/**
 * 把源文档的平铺书签裁剪到 pageMap 覆盖的页，并重映射到输出页。
 * - pageMap: Map<源页码, 输出页码>；不在其中的书签（页面被删除）丢弃。
 * - 层级按「最近保留祖先」重建：祖先不在输出里时，子书签升为当前最高层。
 */
function remapOutlineForPlan(entries, pageMap) {
  const list = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && pageMap && pageMap.has(Number(e.page)))
    .map((e) => ({
      title: String(e.title || '').replace(/\s+/g, ' ').trim(),
      page: pageMap.get(Number(e.page)),
      level: Math.max(1, Math.floor(Number(e.level) || 1)),
    }))
    .filter((e) => e.title !== '');
  const out = [];
  const stack = [];
  for (const e of list) {
    while (stack.length && stack[stack.length - 1].srcLevel >= e.level) stack.pop();
    const level = stack.length ? stack[stack.length - 1].level + 1 : 1;
    stack.push({ srcLevel: e.level, level });
    out.push({ title: e.title, page: e.page, level });
  }
  return out;
}

function parsePlanInput(plan) {
  if (plan === undefined || plan === null) return null;
  if (typeof plan === 'string') {
    if (!plan.trim()) return null;
    try {
      plan = JSON.parse(plan);
    } catch {
      throw new UserError('INVALID_PLAN', '整理计划不是合法的 JSON');
    }
  }
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new UserError('INVALID_PLAN', '整理计划格式不正确（应为 {pages:[...], splits:[...]}）');
  }
  return plan;
}

/**
 * applyPdfPlan(files, {outDir, plan, password, filename, onProgress, signal/isCancelled})
 * plan 可为对象或 JSON 字符串：{"pages":[{"source":0,"page":1,"rotate":0}],"splits":[2,5]}
 *   source 0 起、page 1 起、rotate ∈ {0,90,180,270}（叠加到该页原有旋转上）；
 *   splits 为切分点输出页序号（1 起，在输出第 N 页后切分）；不传 plan 时按输入文件顺序整本输出。
 * 输出：无 splits → 单份 `<filename 或 首个输入基名-整理>.pdf`；有 splits → `<基名>-1.pdf`、`<基名>-2.pdf` …
 * 返回 { ok, outputs:[...], output(单份时=路径，多份=null), files:[{output,from,to,pages,size,input}], items:[...], pageCount, totalPages, sourceCount, splits, plan }。
 */
export async function applyPdfPlan(files, opts = {}) {
  if (typeof files === 'string') files = [files];
  if (!Array.isArray(files)) files = files === undefined || files === null ? [] : [files];
  await assertFiles(files, isPdf, 'PDF 整理只能处理 .pdf 文件');
  checkCancelled(opts);
  const outDir = ensureDir(String(opts.outDir || ''));
  const plan = parsePlanInput(opts.plan);

  const sources = [];
  const warnings = [];
  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const { doc } = await loadPdfLib(files[i], opts.password);
    // 源书签（无书签源为空数组，不影响输出）
    let outline = [];
    try {
      outline = await readOutlineCompat(files[i], { password: opts.password });
    } catch (err) {
      outline = [];
      warnings.push({ code: 'BOOKMARKS_UNREADABLE', file: files[i], message: `${path.basename(files[i])} 的源书签读取失败（${(err && err.message) || err}），页面整理结果未保留该书签` });
    }
    sources.push({ doc, pageCount: doc.getPageCount(), file: files[i], outline });
  }

  // 页面清单：plan.pages 为空/缺省 → 按输入文件顺序全部页原样输出
  let pageItems;
  if (plan && plan.pages !== undefined && plan.pages !== null) {
    if (!Array.isArray(plan.pages)) throw new UserError('INVALID_PLAN', '整理计划的 pages 必须是数组');
    if (plan.pages.length === 0) throw new UserError('INVALID_PLAN', '整理计划没有任何页面');
    pageItems = plan.pages.map((p, idx) => {
      if (!p || typeof p !== 'object' || Array.isArray(p)) {
        throw new UserError('INVALID_PLAN', `整理计划第 ${idx + 1} 项格式不正确`);
      }
      const source = Number(p.source);
      const page = Number(p.page);
      const rotate = p.rotate === undefined || p.rotate === null || p.rotate === '' ? 0 : Number(p.rotate);
      if (!Number.isInteger(source) || source < 0 || source >= sources.length) {
        throw new UserError('INVALID_PLAN', `整理计划第 ${idx + 1} 项的 source 超出范围`);
      }
      if (!Number.isInteger(page) || page < 1 || page > sources[source].pageCount) {
        throw new UserError('INVALID_PLAN', `整理计划第 ${idx + 1} 项的页码超出范围（source ${source} 共 ${sources[source].pageCount} 页）`);
      }
      if (![0, 90, 180, 270].includes(rotate)) {
        throw new UserError('INVALID_PLAN', `整理计划第 ${idx + 1} 项的旋转角度只能是 0/90/180/270`);
      }
      return { source, page, rotate };
    });
  } else {
    pageItems = [];
    for (let s = 0; s < sources.length; s += 1) {
      for (let pn = 1; pn <= sources[s].pageCount; pn += 1) pageItems.push({ source: s, page: pn, rotate: 0 });
    }
  }

  const totalPages = pageItems.length;
  let splits = [];
  if (plan && plan.splits !== undefined && plan.splits !== null) {
    if (!Array.isArray(plan.splits)) throw new UserError('INVALID_PLAN', '整理计划的 splits 必须是页码数组');
    const set = new Set();
    for (const raw of plan.splits) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n >= totalPages) {
        throw new UserError('INVALID_PLAN', `切分点 ${raw} 超出范围（应为输出第 1 到第 ${totalPages - 1} 页之间）`);
      }
      set.add(n);
    }
    splits = Array.from(set).sort((a, b) => a - b);
  }

  // 按 splits 把输出页序号 1..totalPages 分段
  const segments = [];
  let segStart = 1;
  for (const s of splits) {
    segments.push([segStart, s]);
    segStart = s + 1;
  }
  segments.push([segStart, totalPages]);

  const baseBase = safeName(
    String(opts.filename || '').replace(/\.pdf$/i, '') || `${baseOf(files[0])}-整理`,
    '整理',
  );

  const outputs = [];
  const outFiles = [];
  let done = 0;
  for (let si = 0; si < segments.length; si += 1) {
    checkCancelled(opts);
    const [fromPage, toPage] = segments[si];
    const outDoc = await PDFDocument.create();
    outDoc.setProducer('Zhijian Qingzhuan (指间轻转)');
    outDoc.setCreator('Zhijian Qingzhuan (指间轻转)');
    const name = segments.length > 1 ? `${baseBase}-${si + 1}` : baseBase;
    outDoc.setTitle(name);
    for (let p = fromPage; p <= toPage; p += 1) {
      checkCancelled(opts);
      const item = pageItems[p - 1];
      const srcDoc = sources[item.source].doc;
      // 复制该源页（同页可在 plan 中重复出现/插入：每次单独复制）
      const [copied] = await outDoc.copyPages(srcDoc, [item.page - 1]);
      const existing = copied.getRotation().angle || 0;
      copied.setRotation(degrees((existing + item.rotate) % 360));
      outDoc.addPage(copied);
      done += 1;
      if (opts.onProgress) opts.onProgress({ current: done, total: totalPages, file: `p${p}`, stage: 'pdf-plan' });
    }
    // 输出保留源书签：本输出内 源页→输出页 映射（同页重复用首次出现；删除页/未出现的页书签丢弃）
    const maps = new Map(); // sourceIndex -> Map<源页码, 本输出内页码>
    const firstOut = new Map(); // sourceIndex -> 该源在本输出内首次出现的页码
    for (let p = fromPage; p <= toPage; p += 1) {
      const item = pageItems[p - 1];
      const outPage = p - fromPage + 1;
      let m = maps.get(item.source);
      if (!m) { m = new Map(); maps.set(item.source, m); }
      if (!m.has(item.page)) m.set(item.page, outPage);
      if (!firstOut.has(item.source)) firstOut.set(item.source, outPage);
    }
    const planBookmarks = [];
    const usedSources = Array.from(firstOut.keys());
    if (usedSources.length === 1) {
      // 单一来源输出：直接保留源书签（保持原层级，不额外加文件名顶层）
      const si = usedSources[0];
      planBookmarks.push(...remapOutlineForPlan(sources[si].outline, maps.get(si)));
    } else if (usedSources.length > 1) {
      // 多源输出：顶层为源文件名（去 -searchable/-ocr 后缀），子书签为源书签（层级 +1）
      const order = usedSources.slice().sort((x, y) => firstOut.get(x) - firstOut.get(y));
      for (const si of order) {
        const src = sources[si];
        if (!src.outline || src.outline.length === 0) continue;
        const kept = remapOutlineForPlan(src.outline, maps.get(si));
        if (!kept.length) continue;
        planBookmarks.push({
          title: stripBookmarkSuffix(safeName(baseOf(src.file), `文档${si + 1}`)),
          page: firstOut.get(si),
          level: 1,
        });
        for (const e of kept) planBookmarks.push({ title: e.title, page: e.page, level: e.level + 1 });
      }
    }
    if (planBookmarks.length > 0) await writeOutlinesCompat(outDoc, planBookmarks);
    const bytes = Buffer.from(await outDoc.save({ useObjectStreams: true }));
    const out = uniquePath(outDir, name, '.pdf');
    await fsp.writeFile(out, bytes);
    outputs.push(out);
    outFiles.push({
      output: out,
      input: files[0],
      from: fromPage,
      to: toPage,
      pages: toPage - fromPage + 1,
      size: bytes.length,
      bookmarks: planBookmarks.length,
      ok: true,
    });
  }

  return {
    ok: true,
    outputs,
    output: outputs.length === 1 ? outputs[0] : null,
    files: outFiles,
    items: outFiles.map((f) => ({ ...f })),
    pageCount: totalPages,
    totalPages,
    sourceCount: files.length,
    splits,
    ...(warnings.length ? { warnings } : {}),
    plan: { pages: pageItems, splits },
  };
}

/* ------------------------------------------------------------------ */
/* 缩略图 renderPdfThumbs（IPC pdf-thumbs）                            */
/* ------------------------------------------------------------------ */

async function renderThumbsForOne(file, opts, thumbWidth, maxPages) {
  // 先验证密码/加密（pdfjs 会空密码打开空用户密码文档）
  await loadPdfLib(file, opts.password);
  const { pdf, task } = await openPdfjs(file, opts.password);
  try {
    const total = pdf.numPages;
    if (total > maxPages) {
      throw new UserError('TOO_MANY_PAGES', `页数过多（${total} 页），最多支持 ${maxPages} 页`);
    }
    const pages = [];
    for (let pn = 1; pn <= total; pn += 1) {
      checkCancelled(opts);
      if (opts.onProgress) opts.onProgress({ current: pn, total, file: path.basename(file), stage: 'pdf-thumbs' });
      const page = await pdf.getPage(pn);
      const base = page.getViewport({ scale: 1 });
      const scale = thumbWidth / Math.max(1, base.width);
      const viewport = page.getViewport({ scale });
      const cw = Math.max(1, Math.round(viewport.width));
      const ch = Math.max(1, Math.round(viewport.height));
      const canvas = createCanvas(cw, ch);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, cw, ch);
      await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
      const buf = canvas.toBuffer('image/jpeg', 72);
      pages.push({
        index: pn,
        width: cw,
        height: ch,
        dataUrl: `data:image/jpeg;base64,${Buffer.from(buf).toString('base64')}`,
      });
    }
    return { file, input: file, total, pages };
  } finally {
    await destroyPdf(pdf, task);
  }
}

/**
 * renderPdfThumbs(files, {password, width=160, maxPages=300, onProgress, signal/isCancelled})
 * files 可为路径字符串或数组：
 * - 单文件：返回 { ok:true, file, input, total, pages:[{index(1 起), width, height, dataUrl}] }
 * - 多文件：返回 { ok:true, files:[{file, input, total, pages}], total(页数合计) }
 * 缩略图 JPEG dataUrl，宽度约 160px（opts.width 可覆盖）；超过 300 页（opts.maxPages）抛 TOO_MANY_PAGES。
 */
export async function renderPdfThumbs(files, opts = {}) {
  const list = typeof files === 'string' ? [files] : Array.isArray(files) ? files.slice() : (files ? [files] : []);
  await assertFiles(list, isPdf, 'PDF 缩略图只能处理 .pdf 文件');
  checkCancelled(opts);
  const thumbWidth = Math.max(40, Math.min(400, Math.round(Number(opts.width) || THUMB_WIDTH)));
  const maxPages = Math.max(1, Math.min(2000, Math.round(Number(opts.maxPages) || MAX_THUMB_PAGES)));
  if (list.length === 1) {
    const r = await renderThumbsForOne(list[0], opts, thumbWidth, maxPages);
    return { ok: true, ...r };
  }
  const results = [];
  for (const f of list) {
    checkCancelled(opts);
    results.push(await renderThumbsForOne(f, opts, thumbWidth, maxPages));
  }
  return { ok: true, files: results, total: results.reduce((s, r) => s + r.total, 0) };
}
