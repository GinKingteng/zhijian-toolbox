// 指间轻转 · PDF 书签（提取 / 编辑 / 大纲读写）
//
// 导出：
// - readPdfOutline(file, opts)  用 pdfjs getOutline() 递归解析书签 → [{title,page,level}]（page/level 从 1 起）
// - extractBookmarks(file, opts) 输出 <原名>-书签.json（[{title,page,level}]）或 .txt（缩进层级 + 页码）
// - writeBookmarks(file, opts)  把 JSON/数组书签写回 PDF（pdf-lib 低层手写 /Outlines）
// - writeOutlines(pdfDoc, entries) / outlineEntries(pdfDoc)  给 merge/split 等核心模块复用的同步辅助
//
// 约定：
// - 密码只放在 opts.password 当次使用；未提供密码打开加密 PDF → ENCRYPTED_PDF，密码错 → BAD_PASSWORD。
//   传 password: '' 可以打开“空用户密码 / 仅所有者限制”的 PDF（与 pdf-extra 一致）。
// - readPdfOutline 无可解析页码的条目记为 page: 0，并把警告写入 opts.warnings 数组（code: OUTLINE_PAGE_UNKNOWN）。
// - 书签条目 page 从 1 起、level 从 1 起；输入非法/层级跳跃/页码越界 → INVALID_BOOKMARKS。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfLibEsm from 'pdf-lib';
import { UserError } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, isPdf, uniquePath } from './files.mjs';

const require = createRequire(import.meta.url);
// 用 CJS 构建的 @cantoo/pdf-lib：支持 load({password})；与 pdf-extra 一致。
const pdfLibCjs = require('@cantoo/pdf-lib');

const PDFJS_DIR = path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
const STANDARD_FONT_DATA_URL = path.join(PDFJS_DIR, 'standard_fonts') + path.sep;
pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

const OUTLINE_SUFFIX = '书签';

function msgOf(err) {
  return String((err && err.message) || err || '');
}

function isEncryptedError(err, msg = msgOf(err)) {
  return Boolean(err && (err.name === 'EncryptedPDFError' || /encrypted|encryption/i.test(msg)));
}

/** 加载 pdf-lib 文档（支持 password）；抛 ENCRYPTED_PDF / BAD_PASSWORD / PDF_CORRUPT / PDF_EMPTY。 */
async function loadPdfLib(file, password) {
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
    if (isEncryptedError(err, msg)) {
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

async function destroyPdfjs(pdf, task) {
  try { if (pdf && typeof pdf.destroy === 'function') await pdf.destroy(); } catch { /* ignore */ }
  try { if (task && typeof task.destroy === 'function') await task.destroy(); } catch { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* 读取（pdfjs getOutline）                                            */
/* ------------------------------------------------------------------ */

/**
 * 读取 PDF 大纲（树形展开为平铺数组）。
 * @param {string} file
 * @param {{password?: string, warnings?: Array<object>, onWarning?: (w: object) => void}} [opts]
 * @returns {Promise<Array<{title: string, page: number, level: number}>>}
 */
export async function readPdfOutline(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 书签只能处理 .pdf 文件');
  // 先用 pdf-lib 校验密码/加密状态，保证与其它 PDF 工具的错误码一致（pdfjs 会静默尝试空密码）。
  await loadPdfLib(file, opts.password);
  const warnings = Array.isArray(opts.warnings) ? opts.warnings : null;
  const warn = (item) => {
    if (warnings) warnings.push(item);
    try { if (typeof opts.onWarning === 'function') opts.onWarning(item); } catch { /* ignore */ }
  };
  let opened;
  try {
    opened = await openPdfjs(file, opts.password);
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  const { pdf, task } = opened;
  try {
    const outline = await pdf.getOutline();
    if (!outline || !Array.isArray(outline) || outline.length === 0) return [];
    const numPages = pdf.numPages;
    const entries = [];
    const walk = async (items, level) => {
      for (const item of items || []) {
        let page = 0;
        try {
          let dest = item && item.dest;
          if (typeof dest === 'string') dest = await pdf.getDestination(dest);
          if (Array.isArray(dest) && dest.length > 0) {
            const first = dest[0];
            if (typeof first === 'number') {
              page = Math.trunc(first) + 1;
            } else if (first && typeof pdf.getPageIndex === 'function') {
              page = (await pdf.getPageIndex(first)) + 1;
            }
          }
        } catch {
          page = 0;
        }
        if (!Number.isInteger(page) || page < 1 || page > numPages) page = 0;
        const title = String((item && item.title) || '').replace(/\s+/g, ' ').trim();
        entries.push({ title, page, level });
        if (page === 0) {
          warn({
            code: 'OUTLINE_PAGE_UNKNOWN',
            title,
            level,
            message: `书签「${title}」的页码无法解析，已记为 0`,
          });
        }
        if (item && Array.isArray(item.items) && item.items.length > 0) {
          await walk(item.items, level + 1);
        }
      }
    };
    await walk(outline, 1);
    return entries;
  } finally {
    await destroyPdfjs(pdf, task);
  }
}

/* ------------------------------------------------------------------ */
/* 编辑输入解析 / 校验                                                 */
/* ------------------------------------------------------------------ */

function parseBookmarksInput(input) {
  let raw = input;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) {
      throw new UserError('INVALID_BOOKMARKS', '书签内容为空：请提供 JSON 数组 [{title,page,level}]');
    }
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new UserError('INVALID_BOOKMARKS', `书签 JSON 格式不正确：${msgOf(err)}`);
    }
  }
  if (raw === undefined || raw === null) {
    throw new UserError('INVALID_BOOKMARKS', '缺少书签数据：请提供 JSON 数组 [{title,page,level}]');
  }
  if (!Array.isArray(raw)) {
    throw new UserError('INVALID_BOOKMARKS', '书签数据必须是数组 [{title,page,level}]');
  }
  return raw;
}

/** 校验书签条目（page 1..pageCount，level 从 1 起且不跳跃），返回规范化数组。 */
function validateEntries(entries, pageCount) {
  const out = [];
  let prevLevel = 0;
  entries.forEach((raw, i) => {
    const idx = i + 1;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new UserError('INVALID_BOOKMARKS', `第 ${idx} 个书签格式不正确，应为 {title,page,level}`);
    }
    const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim() : '';
    if (!title) throw new UserError('INVALID_BOOKMARKS', `第 ${idx} 个书签缺少标题（title）`);
    const page = Number(raw.page);
    if (!Number.isInteger(page) || page < 1 || page > pageCount) {
      throw new UserError('INVALID_BOOKMARKS', `第 ${idx} 个书签页码越界：${raw.page}（共 ${pageCount} 页，页码从 1 起）`);
    }
    const level = Number(raw.level);
    if (!Number.isInteger(level) || level < 1) {
      throw new UserError('INVALID_BOOKMARKS', `第 ${idx} 个书签层级不合法：${raw.level}（层级从 1 起）`);
    }
    if (idx === 1 && level !== 1) {
      throw new UserError('INVALID_BOOKMARKS', `第 ${idx} 个书签层级必须是 1（顶级）`);
    }
    if (level > prevLevel + 1) {
      throw new UserError('INVALID_BOOKMARKS', `第 ${idx} 个书签层级跳跃：${prevLevel} → ${level}（一次最多下探一级）`);
    }
    prevLevel = level;
    out.push({ title, page, level });
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* 写大纲（pdf-lib 低层手写 /Outlines）                                */
/* ------------------------------------------------------------------ */

/** 根据传入的 PDFDocument 选择同一构建的 PDF 对象构造函数（兼容 pdf-lib ESM 与 @cantoo/pdf-lib CJS）。 */
function libForDoc(pdfDoc) {
  try {
    if (typeof pdfLibCjs.PDFDocument === 'function' && pdfDoc instanceof pdfLibCjs.PDFDocument) return pdfLibCjs;
    if (typeof pdfLibEsm.PDFDocument === 'function' && pdfDoc instanceof pdfLibEsm.PDFDocument) return pdfLibEsm;
  } catch { /* ignore */ }
  return pdfLibCjs;
}

/**
 * 把平铺书签条目写成 PDF 大纲，并挂到 Catalog./Outlines。
 * 同步函数；覆盖已有大纲；空数组 = 移除大纲。
 * @param {import('pdf-lib').PDFDocument} pdfDoc
 * @param {Array<{title:string,page:number,level:number}>|string} entries
 * @returns {Array<{title:string,page:number,level:number}>} 规范化后的条目
 */
export function writeOutlines(pdfDoc, entries = []) {
  if (!pdfDoc || typeof pdfDoc.getPages !== 'function' || typeof pdfDoc.getPageCount !== 'function'
    || !pdfDoc.context || !pdfDoc.catalog) {
    throw new UserError('INVALID_BOOKMARKS', 'writeOutlines 需要 pdf-lib 的 PDFDocument');
  }
  const lib = libForDoc(pdfDoc);
  const { PDFName, PDFHexString, PDFNull, PDFNumber } = lib;
  const pageCount = pdfDoc.getPageCount();
  const raw = Array.isArray(entries) ? entries : parseBookmarksInput(entries);
  const list = validateEntries(raw, pageCount);

  // 先移除旧大纲（空数组时相当于清空书签）
  pdfDoc.catalog.delete(PDFName.of('Outlines'));
  if (list.length === 0) return [];

  const ctx = pdfDoc.context;
  const pages = pdfDoc.getPages();
  // 1) 把平铺列表按 level 还原成树
  const root = { children: [] };
  const stack = [root];
  for (const entry of list) {
    const node = { title: entry.title, page: entry.page, level: entry.level, children: [] };
    stack[entry.level - 1].children.push(node);
    stack.length = entry.level;
    stack.push(node);
  }
  // 2) 为每个节点与根预分配 ref
  const assignRefs = (node) => {
    node.ref = ctx.nextRef();
    node.children.forEach(assignRefs);
  };
  root.children.forEach(assignRefs);
  const rootRef = ctx.nextRef();
  const descCount = (node) => node.children.reduce((sum, c) => sum + 1 + descCount(c), 0);
  // 3) 自底向上/按父子顺序写对象
  const buildChildren = (nodes, parentRef) => {
    const refs = nodes.map((n) => n.ref);
    nodes.forEach((node, i) => {
      const pageRef = pages[node.page - 1].ref;
      const dest = ctx.obj([pageRef, PDFName.of('XYZ'), PDFNull, PDFNull, PDFNull]);
      const dict = ctx.obj({
        Title: PDFHexString.fromText(node.title),
        Parent: parentRef,
        Dest: dest,
        ...(i > 0 ? { Prev: refs[i - 1] } : {}),
        ...(i < refs.length - 1 ? { Next: refs[i + 1] } : {}),
      });
      if (node.children.length > 0) {
        const firstRef = buildChildren(node.children, node.ref);
        dict.set(PDFName.of('First'), firstRef);
        dict.set(PDFName.of('Last'), node.children[node.children.length - 1].ref);
        dict.set(PDFName.of('Count'), PDFNumber.of(descCount(node)));
      }
      ctx.assign(node.ref, dict);
    });
    return refs[0];
  };
  const firstRef = buildChildren(root.children, rootRef);
  const rootDict = ctx.obj({
    Type: 'Outlines',
    First: firstRef,
    Last: root.children[root.children.length - 1].ref,
    Count: list.length,
  });
  ctx.assign(rootRef, rootDict);
  pdfDoc.catalog.set(PDFName.of('Outlines'), rootRef);
  return list.map((e) => ({ ...e }));
}

/* ------------------------------------------------------------------ */
/* 读大纲（pdf-lib 低层，供合并/拆分等复用）                           */
/* ------------------------------------------------------------------ */

/* 跨 pdf-lib 构建用鸭子类型判断（不依赖 instanceof）。 */
function isRefLike(o) {
  return Boolean(o && typeof o === 'object' && typeof o.objectNumber === 'number' && typeof o.tag === 'string');
}
function isNumberLike(o) {
  return Boolean(o && typeof o === 'object' && typeof o.asNumber === 'function');
}
function isArrayLike(o) {
  return Boolean(o && typeof o === 'object' && typeof o.get === 'function' && typeof o.asArray === 'function');
}
function isDictLike(o) {
  return Boolean(o && typeof o === 'object' && typeof o.get === 'function' && typeof o.lookup === 'function'
    && typeof o.set === 'function' && typeof o.keys === 'function');
}
function decodeTextLike(o) {
  if (typeof o === 'string') return o;
  if (o && typeof o.decodeText === 'function') {
    try { return o.decodeText(); } catch { /* ignore */ }
  }
  if (o && typeof o.toString === 'function') return String(o);
  return '';
}

/** 收集文档里的命名目标（catalog /Dests 与 /Names /Dests 名字树）。 */
function collectNamedDests(pdfDoc) {
  const ctx = pdfDoc.context;
  const map = new Map();
  const lookup = (v) => {
    try { return ctx.lookup(v); } catch { return v; }
  };
  const keyOf = (dict, name) => dict.keys().find((k) => decodeTextLike(k) === name);
  const add = (name, value) => {
    if (typeof name !== 'string' || !name || map.has(name)) return;
    let v = lookup(value);
    if (isDictLike(v)) {
      const dk = keyOf(v, 'D');
      if (dk) v = lookup(v.get(dk));
    }
    if (isArrayLike(v)) map.set(name, v);
  };
  const catalog = pdfDoc.catalog;
  const destsKey = keyOf(catalog, 'Dests');
  if (destsKey) {
    const dests = lookup(catalog.get(destsKey));
    if (isDictLike(dests)) {
      for (const key of dests.keys()) add(decodeTextLike(key), dests.get(key));
    }
  }
  const namesKey = keyOf(catalog, 'Names');
  if (namesKey) {
    const names = lookup(catalog.get(namesKey));
    if (isDictLike(names)) {
      const dtKey = keyOf(names, 'Dests');
      if (dtKey) {
        const walkTree = (node, depth = 0) => {
          if (depth > 64) return;
          const dict = lookup(node);
          if (!isDictLike(dict)) return;
          const arrKey = keyOf(dict, 'Names');
          if (arrKey) {
            const arr = lookup(dict.get(arrKey));
            if (isArrayLike(arr)) {
              const items = arr.asArray();
              for (let i = 0; i + 1 < items.length; i += 2) {
                add(decodeTextLike(lookup(items[i])), items[i + 1]);
              }
            }
          }
          const kidsKey = keyOf(dict, 'Kids');
          if (kidsKey) {
            const kids = lookup(dict.get(kidsKey));
            if (isArrayLike(kids)) {
              for (const kid of kids.asArray()) walkTree(kid, depth + 1);
            }
          }
        };
        walkTree(names.get(dtKey));
      }
    }
  }
  return map;
}

/**
 * 读取 pdf-lib 文档里的现有大纲（同步）。
 * 解析不出页码的条目 page 为 0。
 * @param {import('pdf-lib').PDFDocument} pdfDoc
 * @returns {Array<{title:string,page:number,level:number}>}
 */
export function outlineEntries(pdfDoc) {
  if (!pdfDoc || !pdfDoc.context || !pdfDoc.catalog) return [];
  const ctx = pdfDoc.context;
  const lookup = (v) => {
    try { return ctx.lookup(v); } catch { return v; }
  };
  const pageNoByTag = new Map();
  const pages = typeof pdfDoc.getPages === 'function' ? pdfDoc.getPages() : [];
  pages.forEach((page, i) => {
    if (page && page.ref && page.ref.tag) pageNoByTag.set(page.ref.tag, i + 1);
  });
  const namedDests = collectNamedDests(pdfDoc);
  const pageOfDestArray = (arr) => {
    const first = arr.get(0);
    if (isRefLike(first)) return pageNoByTag.get(first.tag) || 0;
    if (isNumberLike(first)) {
      const n = Math.trunc(first.asNumber()) + 1;
      return n >= 1 && n <= pages.length ? n : 0;
    }
    return 0;
  };
  const resolveDestPage = (destVal) => {
    if (destVal === undefined || destVal === null) return 0;
    let d = lookup(destVal);
    if (isDictLike(d)) {
      const dKey = d.keys().find((k) => decodeTextLike(k) === 'D');
      if (dKey) d = lookup(d.get(dKey));
    }
    if (isArrayLike(d)) return pageOfDestArray(d);
    // 命名目标（Name / String）
    if (d && typeof d === 'object') {
      const name = decodeTextLike(d);
      if (name && namedDests.has(name)) return pageOfDestArray(namedDests.get(name));
    }
    return 0;
  };

  const catalogOutlinesKey = pdfDoc.catalog.keys().find((k) => decodeTextLike(k) === 'Outlines');
  if (!catalogOutlinesKey) return [];
  const rootDict = lookup(pdfDoc.catalog.get(catalogOutlinesKey));
  if (!isDictLike(rootDict)) return [];
  const out = [];
  const guard = { count: 0 };
  const walk = (firstValue, level) => {
    let cur = firstValue;
    while (cur !== undefined && cur !== null) {
      guard.count += 1;
      if (guard.count > 100000) break;
      const dict = lookup(cur);
      if (!isDictLike(dict)) break;
      const getKey = (name) => {
        const k = dict.keys().find((key) => decodeTextLike(key) === name);
        return k ? dict.get(k) : undefined;
      };
      let title = '';
      const titleVal = getKey('Title');
      if (titleVal !== undefined) {
        const resolved = lookup(titleVal);
        title = decodeTextLike(resolved !== undefined ? resolved : titleVal).replace(/\s+/g, ' ').trim();
      }
      let destVal = getKey('Dest');
      if (destVal === undefined) {
        const action = lookup(getKey('A'));
        if (isDictLike(action)) {
          const getActionKey = (name) => {
            const k = action.keys().find((key) => decodeTextLike(key) === name);
            return k ? action.get(k) : undefined;
          };
          const s = lookup(getActionKey('S'));
          if (s && decodeTextLike(s) === 'GoTo') destVal = getActionKey('D');
        }
      }
      out.push({ title, page: resolveDestPage(destVal), level });
      const firstChild = getKey('First');
      if (firstChild !== undefined && firstChild !== null) walk(firstChild, level + 1);
      cur = getKey('Next');
    }
  };
  const firstKey = rootDict.keys().find((k) => decodeTextLike(k) === 'First');
  if (firstKey) walk(rootDict.get(firstKey), 1);
  return out;
}

/* ------------------------------------------------------------------ */
/* 导出：提取 / 写入                                                    */
/* ------------------------------------------------------------------ */

/**
 * 提取书签并写出文件：
 * - format='json'（默认）→ <原名>-书签.json，内容 [{title,page,level}]
 * - format='txt' → <原名>-书签.txt，内容为「缩进层级 + Tab + 页码」
 * 无书签时抛 NO_BOOKMARKS。
 */
export async function extractBookmarks(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 书签只能处理 .pdf 文件');
  const rawFormat = opts.format === undefined || opts.format === null || opts.format === ''
    ? 'json'
    : String(opts.format).trim().toLowerCase();
  if (rawFormat !== 'json' && rawFormat !== 'txt') {
    throw new UserError('INVALID_FORMAT', `不支持的书签输出格式：${opts.format}（可选：json / txt）`);
  }
  const outDir = ensureDir(String(opts.outDir || ''));
  const warnings = [];
  const bookmarks = await readPdfOutline(file, {
    password: opts.password,
    warnings,
    onWarning: opts.onWarning,
  });
  if (bookmarks.length === 0) {
    throw new UserError('NO_BOOKMARKS', '这个 PDF 没有书签，无法提取');
  }
  const out = uniquePath(outDir, `${baseOf(file)}-${OUTLINE_SUFFIX}`, `.${rawFormat}`);
  const body = rawFormat === 'json'
    ? JSON.stringify(bookmarks, null, 2) + '\n'
    : bookmarks.map((e) => `${'  '.repeat(Math.max(0, e.level - 1))}${e.title}\t${e.page}`).join('\n') + '\n';
  await fsp.writeFile(out, body, 'utf8');
  return {
    ok: true,
    output: out,
    outputs: [out],
    format: rawFormat,
    count: bookmarks.length,
    bookmarks,
    items: [{ input: file, output: out, ok: true, format: rawFormat, count: bookmarks.length }],
    warnings,
    size: Buffer.byteLength(body, 'utf8'),
  };
}

/**
 * 把书签写回 PDF（覆盖原有大纲）。
 * opts.bookmarks 为 JSON 字符串或数组 [{title,page,level}]；空数组 = 清空书签（输出无书签 PDF，并给出 NO_BOOKMARKS 警告）。
 * 输入非法/层级跳跃/页码越界 → INVALID_BOOKMARKS。
 */
export async function writeBookmarks(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 书签只能处理 .pdf 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const { doc } = await loadPdfLib(file, opts.password);
  const raw = parseBookmarksInput(opts.bookmarks);
  const entries = validateEntries(raw, doc.getPageCount());
  writeOutlines(doc, entries);
  const out = uniquePath(outDir, `${baseOf(file)}-${OUTLINE_SUFFIX}`, '.pdf');
  const bytes = await doc.save({ useObjectStreams: true });
  await fsp.writeFile(out, bytes);
  const warnings = [];
  if (entries.length === 0) {
    warnings.push({ code: 'NO_BOOKMARKS', message: '没有提供书签条目，已输出不含书签的 PDF' });
  }
  return {
    ok: true,
    output: out,
    outputs: [out],
    count: entries.length,
    bookmarks: entries,
    items: [{ input: file, output: out, ok: true, count: entries.length }],
    warnings,
    size: bytes.length,
  };
}
