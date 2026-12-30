// 指间轻转 · PDF 体检 P18（inspectPdfs / inspectPdf）
//
// 只读体检：不修改原文件；报告写到 outDir 下的 <原名>.report.md|txt|json（重名追加 -2 / -3）。
// 依赖：@cantoo/pdf-lib（页数/尺寸/元数据/字体资源）与 pdfjs-dist（文字量/绘制指令/图片/书签/表单/链接注释）。
//
// 判定口径（报告里也会写明，避免给出虚假安心）：
//   - 加密：文件带 /Encrypt（pdf-lib 无密码能打开也只说明不需要打开密码）；能否打开 = 能否用未给密码读到页面结构。
//     没有密码打不开时不猜测页数等数据：相应字段为 null，只给文件信息与「加密、需要打开密码」。
//   - 空白页（保守）：该页去空白后文字字符数 = 0，且没有任何图片绘制指令，且没有任何路径/填充/描边/着色类绘制指令；
//     图像型空白页：只有图片（无文字/矢量/注释）、低分辨率渲染缩略图近乎全白（非白像素占比 < 0.5%）也计入空白页。
//     只对候选页做低分辨率像素渲染；有背景色块等绘制内容/有内容图片页不算空白。
//   - 字体：遍历各页 /Resources /Font（每页直接引用的字体；Form XObject 内嵌的字体可能未统计）。
//     Type0 沿 /DescendantFonts 查子字体的 /FontDescriptor；看 /FontFile、/FontFile2、/FontFile3 是否存在。
//     Type3 视为「已内嵌（字形过程在文件内）」。未嵌入且属于标准 14 字体（Helvetica/Times/Courier/Symbol/ZapfDingbats）
//     单独计为「通用基础字体（未嵌入）」，不计入 notEmbedded（需关注）；拿不到信息时计为「无法判定」，不瞎报。
//   - 图片：按每页绘制指令计数（paintImageXObject / paintInlineImageXObject 等），同一图片多次绘制会多次计数；
//     遮罩、Form XObject 内的图片可能未统计 → 只作近似参考。
//   - 书签：pdfjs getOutline() 递归计数，层级从 1 开始。
//   - 表单字段：pdfjs getFieldObjects() 的字段键数量（拿不到时用 pdf-lib getForm()，再不行为 null）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import { UserError, errorCodeOf } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, formatBytes, isPdf, uniquePath } from './files.mjs';

const require = createRequire(import.meta.url);
// 与 pdf-extra.mjs 同一原因：用 CJS 构建的 @cantoo/pdf-lib（ESM 构建的 PNG 解码在 Electron ESM 下会报 UPNG.decode）。
const pdfLib = require('@cantoo/pdf-lib');
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFNull } = pdfLib;

const PDFJS_DIR = path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
const STANDARD_FONT_DATA_URL = path.join(PDFJS_DIR, 'standard_fonts') + path.sep;
pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

const OPS = pdfjsLib.OPS || {};
const DRAW_OP_NAMES = [
  'constructPath', 'stroke', 'closeStroke', 'fill', 'eoFill', 'fillStroke', 'eoFillStroke',
  'closeFillStroke', 'closeEOFillStroke', 'strokeFill', 'shadingFill', 'rectangle',
  'paintImageMaskXObject', 'paintImageMaskXObjectGroup', 'paintImageMaskXObjectRepeat',
  'paintImageXObject', 'paintImageXObjectGroup', 'paintImageXObjectRepeat',
  'paintInlineImageXObject', 'paintInlineImageXObjectGroup', 'paintSolidColorImageMask',
];
const DRAW_OPS = new Set(DRAW_OP_NAMES.map((n) => OPS[n]).filter((v) => typeof v === 'number'));
const IMAGE_OPS = new Set(['paintImageXObject', 'paintImageXObjectRepeat', 'paintInlineImageXObject', 'paintInlineImageXObjectGroup']
  .map((n) => OPS[n]).filter((v) => typeof v === 'number'));
// 图像遮罩绘制指令：也是“图片”类绘制，不算矢量内容
const IMAGE_MASK_OPS = new Set(['paintImageMaskXObject', 'paintImageMaskXObjectGroup', 'paintImageMaskXObjectRepeat', 'paintSolidColorImageMask']
  .map((n) => OPS[n]).filter((v) => typeof v === 'number'));

// 图像型空白页：只对“无文字/无矢量/无注释、只有图片”的候选页做低分辨率渲染，非白像素占比低于阈值即判空白
const BLANK_RENDER_MAX_DIM = 200;
const BLANK_RENDER_NONWHITE_RATIO = 0.005;

const STANDARD_14 = new Set([
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Symbol', 'ZapfDingbats',
]);

// 常用纸张（mm，纵向短边 × 长边）
const PAPER_SIZES = [
  { name: 'A3', w: 297, h: 420 },
  { name: 'A4', w: 210, h: 297 },
  { name: 'A5', w: 148, h: 210 },
  { name: 'A6', w: 105, h: 148 },
  { name: 'B5', w: 176, h: 250 },
  { name: 'Letter', w: 215.9, h: 279.4 },
  { name: 'Legal', w: 215.9, h: 355.6 },
  { name: 'Tabloid', w: 279.4, h: 431.8 },
];

const RULES_TEXT = [
  '加密：文件带加密字典即视为加密；无密码能打开只说明不需要打开密码。没有密码打不开时不猜测页数等内容。',
  '空白页（保守判定）：去空白后文字字符数为 0、没有注释/表单控件（阅读器会画出控件，但不在页面内容流里），且满足任一情况：没有任何图片绘制指令、也没有路径/填充/描边/着色类绘制指令；或页面只有图片（无可提取文字/矢量），低分辨率渲染缩略图近乎全白（非白像素占比 < 0.5%，图像型空白页，如扫描空白页）。只对候选页做像素渲染；有内容图片页、有背景色块等绘制内容的页不算空白。',
  '字体：遍历各页「资源 /Font」直接引用的字体；Type0 沿 DescendantFonts 查子字体；看 FontDescriptor 的 FontFile / FontFile2 / FontFile3。Type3 视为已内嵌（字形过程在文件内）。未嵌入的标准 14 字体单独计为「通用基础字体」，不计入需关注的 notEmbedded；拿不到信息时记为「无法判定」。Form XObject 内嵌字体可能未统计。',
  '图片：按每页图片绘制指令次数统计（同一图片多次绘制会多次计数；遮罩、Form XObject 内的图片可能未统计），只作近似参考。',
  '文字量：按文本层 item 的 str 去空白后的字符数统计；扫描件没有文字层，文字量为 0。',
  '书签：递归 getOutline() 计数，层级从 1 开始。表单字段：getFieldObjects() 的字段名数量（拿不到时退回 pdf-lib 的表单字段数，再拿不到为 null）。链接注释：注释类型为 /Link 的数量。',
];

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function msgOf(err) {
  return String((err && err.message) || err || '');
}

function requireOutDir(opts) {
  const dir = typeof opts.outDir === 'string' ? opts.outDir.trim() : '';
  if (!dir) throw new UserError('OUT_DIR_REQUIRED', '请先选择输出目录');
  try {
    ensureDir(dir);
  } catch (err) {
    throw new UserError('OUT_DIR_ERROR', `无法创建输出目录：${dir}（${(err && err.code) || (err && err.message)}）`);
  }
  return dir;
}

function availablePath(dir, base, ext, blocked = new Set()) {
  let candidate = uniquePath(dir, base, ext);
  if (!blocked.has(path.resolve(candidate))) return candidate;
  let i = 2;
  const cleanExt = ext.startsWith('.') ? ext : '.' + ext;
  const cleanBase = String(base || 'output').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 120) || 'output';
  do {
    candidate = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的输出文件名');
  } while (fs.existsSync(candidate) || blocked.has(path.resolve(candidate)));
  return candidate;
}

function checkCancelled(opts) {
  let cancelled = false;
  if (opts && opts.signal && opts.signal.aborted) cancelled = true;
  else if (opts && typeof opts.isCancelled === 'function') {
    try {
      cancelled = Boolean(opts.isCancelled());
    } catch {
      cancelled = false;
    }
  }
  if (cancelled) throw new UserError('CANCELLED', '已取消');
}

function makeProgress(opts) {
  return (info) => {
    if (opts && typeof opts.onProgress === 'function') {
      try {
        opts.onProgress(info);
      } catch {
        // ignore
      }
    }
  };
}

function pickReportFormat(value, code = 'INVALID_REPORT_FORMAT') {
  if (value === undefined || value === null || String(value).trim() === '') return 'md';
  const v = String(value).trim().toLowerCase();
  if (['md', 'markdown'].includes(v)) return 'md';
  if (v === 'txt' || v === 'text') return 'txt';
  if (v === 'json') return 'json';
  throw new UserError(code, `报告格式不支持：${value}（可选：md / txt / json）`);
}

function safeCall(fn) {
  try {
    const v = fn();
    return v === undefined || v === null ? undefined : v;
  } catch {
    return undefined;
  }
}

function safeLookup(dict, key) {
  if (!dict || typeof dict.lookup !== 'function') return undefined;
  try {
    return dict.lookup(PDFName.of(key));
  } catch {
    return undefined;
  }
}

function nameOf(v) {
  if (v === undefined || v === null) return '';
  try {
    if (typeof v.asString === 'function') {
      const s = v.asString();
      return typeof s === 'string' ? s.replace(/^\//, '') : '';
    }
  } catch {
    /* ignore */
  }
  return '';
}

// ---------------------------------------------------------------------------
// PDF 打开（加密/密码）
// ---------------------------------------------------------------------------

async function openWithPdfLib(bytes, password, fileName) {
  const tryLoad = async (pw) => {
    const o = { updateMetadata: false };
    if (typeof pw === 'string') o.password = pw;
    return PDFDocument.load(bytes, o);
  };
  try {
    const doc = await tryLoad(undefined);
    return { doc, encrypted: doc.isEncrypted === true, readable: true, reason: null };
  } catch (err1) {
    const m1 = msgOf(err1);
    if (!/(encrypt|password)/i.test(m1)) {
      throw new UserError('PDF_CORRUPT', `无法读取 PDF：${fileName}`);
    }
    // 加密文档：先用所给密码；再试空密码（仅所有者限制 / 空用户密码的文档可用空密码打开）
    const candidates = [];
    if (typeof password === 'string' && password.length > 0) candidates.push(password);
    candidates.push('');
    for (const pw of candidates) {
      try {
        const doc = await tryLoad(pw);
        const usedEmpty = pw === '';
        return { doc, encrypted: true, readable: true, reason: usedEmpty ? 'empty-password' : null };
      } catch (err2) {
        const m2 = msgOf(err2);
        if (/(encrypt|password)/i.test(m2)) continue;
        throw new UserError('PDF_CORRUPT', `无法读取 PDF：${fileName}`);
      }
    }
    const hadPassword = typeof password === 'string' && password.length > 0;
    return { doc: null, encrypted: true, readable: false, reason: hadPassword ? 'bad-password' : 'needs-password' };
  }
}

async function openWithPdfjs(bytes, password) {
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
    try {
      await task.destroy();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

async function closePdfjs(task) {
  try {
    if (task && typeof task.destroy === 'function') await task.destroy();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 元数据 / 页面尺寸 / 字体
// ---------------------------------------------------------------------------

function readMetadata(doc) {
  const out = {};
  const put = (key, val) => {
    if (val === undefined || val === null) return;
    const s = val instanceof Date ? val.toISOString() : String(val);
    if (s.trim() !== '') out[key] = s;
  };
  put('title', safeCall(() => doc.getTitle()));
  put('author', safeCall(() => doc.getAuthor()));
  put('subject', safeCall(() => doc.getSubject()));
  put('keywords', safeCall(() => doc.getKeywords()));
  put('creator', safeCall(() => doc.getCreator()));
  put('producer', safeCall(() => doc.getProducer()));
  put('creationDate', safeCall(() => doc.getCreationDate()));
  put('modificationDate', safeCall(() => doc.getModificationDate()));
  return out;
}

/** PDF 日期串（D:YYYYMMDDHHmmSS…）转可读文本；不是该格式就原样返回。 */
function pdfDateToText(v) {
  const s = String(v || '').trim();
  const m = /^D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(s);
  if (!m) return s;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', sec = '00'] = m;
  return `${y}-${mo}-${d} ${h}:${mi}:${sec}${/Z$/.test(s) ? ' UTC' : ''}`;
}

/** 用 pdfjs 的 info 补齐 pdf-lib 读不到的元数据（加密文档解密后 pdf-lib 可能拿不到 Info 字符串）。 */
function mergeMetadataInfo(meta, info) {
  if (!info || typeof info !== 'object') return;
  const map = {
    title: info.Title, author: info.Author, subject: info.Subject, keywords: info.Keywords,
    creator: info.Creator, producer: info.Producer,
    creationDate: info.CreationDate, modificationDate: info.ModDate,
  };
  for (const [k, raw] of Object.entries(map)) {
    if (meta[k] !== undefined && String(meta[k]).trim() !== '') continue;
    if (raw === undefined || raw === null) continue;
    const val = k === 'creationDate' || k === 'modificationDate' ? pdfDateToText(raw) : String(raw);
    if (val.trim() !== '') meta[k] = val;
  }
}

function paperSpecOf(widthMm, heightMm) {
  const a = Math.min(widthMm, heightMm);
  const b = Math.max(widthMm, heightMm);
  for (const p of PAPER_SIZES) {
    if (Math.abs(a - p.w) <= 1.5 && Math.abs(b - p.h) <= 1.5) {
      return p.name + (widthMm > heightMm ? ' 横向' : ' 纵向');
    }
  }
  return '自定义';
}

function readPageSizes(doc) {
  const pages = [];
  let count = 0;
  try {
    count = doc.getPageCount();
  } catch {
    count = 0;
  }
  for (let i = 0; i < count; i += 1) {
    let widthPt = 0;
    let heightPt = 0;
    let rotation = 0;
    try {
      const page = doc.getPage(i);
      const size = page.getSize();
      widthPt = Number(size.width) || 0;
      heightPt = Number(size.height) || 0;
      rotation = ((Number(page.getRotation().angle) || 0) % 360 + 360) % 360;
    } catch {
      /* 单页读取失败：保留 0 */
    }
    let w = widthPt;
    let h = heightPt;
    if (rotation === 90 || rotation === 270) [w, h] = [h, w];
    const widthMm = round2((w * 25.4) / 72);
    const heightMm = round2((h * 25.4) / 72);
    pages.push({ page: i + 1, widthPt: round2(w), heightPt: round2(h), widthMm, heightMm, rotation, paper: paperSpecOf(widthMm, heightMm) });
  }
  return pages;
}

function buildSizeDistribution(pageSizes) {
  const dist = new Map();
  for (const p of pageSizes) {
    const key = `${p.widthMm.toFixed(1)}x${p.heightMm.toFixed(1)}`;
    if (!dist.has(key)) {
      dist.set(key, { key, widthPt: p.widthPt, heightPt: p.heightPt, widthMm: p.widthMm, heightMm: p.heightMm, widthIn: round2(p.widthMm / 25.4), heightIn: round2(p.heightMm / 25.4), paper: p.paper, count: 0, pages: [] });
    }
    const d = dist.get(key);
    d.count += 1;
    d.pages.push(p.page);
  }
  return [...dist.values()];
}

/** 收集字体（每页资源 /Font，按字体对象引用去重）。返回 { total, embedded, notEmbedded, standard, unknown, list }。 */
async function collectFonts(doc) {
  let pages = [];
  try {
    pages = doc.getPages();
  } catch {
    pages = [];
  }
  const context = doc.context;
  const seen = new Map();
  let order = 0;
  const recordOf = (font, key) => {
    const subtype = nameOf(safeLookup(font, 'Subtype')) || 'Unknown';
    const baseRaw = nameOf(safeLookup(font, 'BaseFont'));
    const baseFont = baseRaw || '(未命名)';
    const stripped = baseRaw.replace(/^[A-Z]{6}\+/, '');
    let embedded = null;
    let note = '';
    try {
      if (subtype === 'Type3') {
        embedded = true;
        note = 'Type3（字形过程在文件内）';
      } else {
        let descFont = font;
        if (subtype === 'Type0') {
          const arr = safeLookup(font, 'DescendantFonts');
          if (arr instanceof PDFArray && arr.size() > 0) {
            const first = context.lookup(arr.get(0));
            if (first instanceof PDFDict) descFont = first;
          }
        }
        const descriptor = safeLookup(descFont, 'FontDescriptor');
        if (descriptor instanceof PDFDict) {
          const has = ['FontFile', 'FontFile2', 'FontFile3'].some((k) => {
            const v = safeLookup(descriptor, k);
            return v !== undefined && v !== null && v !== PDFNull;
          });
          embedded = has;
        } else if (subtype === 'Type0') {
          // Type0 缺 DescendantFonts/FontDescriptor：无法判定
          embedded = null;
        } else {
          // 简单字体没有 FontDescriptor：标准 14 字体或未嵌入（依赖系统/阅读器）→ 未嵌入
          embedded = false;
        }
      }
    } catch {
      embedded = null;
    }
    const standard = STANDARD_14.has(stripped);
    if (embedded === null) note = note || '无法判定';
    else if (embedded === false && standard) note = '未嵌入（通用基础字体，阅读器内置）';
    else if (embedded === false) note = '未嵌入（依赖阅读器/系统字体）';
    else if (embedded === true && !note) note = '已嵌入';
    return { baseFont: stripped || baseFont, subtype, embedded, standard, note, _key: key };
  };
  for (const page of pages) {
    let resources;
    try {
      resources = page.node.Resources();
    } catch {
      resources = undefined;
    }
    if (!resources) continue;
    const fontDict = safeLookup(resources, 'Font');
    if (!(fontDict instanceof PDFDict)) continue;
    let entries = [];
    try {
      entries = fontDict.entries();
    } catch {
      entries = [];
    }
    for (const [, value] of entries) {
      let ref = '';
      try {
        if (value && typeof value.toString === 'function') ref = value.toString();
      } catch {
        ref = '';
      }
      const key = ref || `direct-${order++}`;
      if (seen.has(key)) continue;
      let font;
      try {
        font = context.lookup(value);
      } catch {
        font = null;
      }
      if (!(font instanceof PDFDict)) {
        seen.set(key, { baseFont: '(无法解析)', subtype: 'Unknown', embedded: null, standard: false, note: '无法判定', _key: key });
        continue;
      }
      seen.set(key, recordOf(font, key));
    }
  }
  const list = [...seen.values()].map(({ _key, ...rest }) => rest);
  const total = list.length;
  const embedded = list.filter((f) => f.embedded === true).length;
  const standard = list.filter((f) => f.embedded === false && f.standard).length;
  const notEmbedded = list.filter((f) => f.embedded === false && !f.standard).length;
  const unknown = list.filter((f) => f.embedded === null).length;
  return { total, embedded, notEmbedded, standard, unknown, list };
}

// ---------------------------------------------------------------------------
// pdfjs 逐页分析
// ---------------------------------------------------------------------------

function countOutline(items) {
  let count = 0;
  let depth = 0;
  const walk = (arr, d) => {
    for (const it of Array.isArray(arr) ? arr : []) {
      count += 1;
      if (d > depth) depth = d;
      if (it && Array.isArray(it.items) && it.items.length) walk(it.items, d + 1);
    }
  };
  walk(items, 1);
  return { count, depth };
}

/** 低分辨率渲染页面并判断是否近乎全白：非白像素占比 < BLANK_RENDER_NONWHITE_RATIO。渲染失败返回 false（保守）。 */
async function renderIsNearlyWhite(page) {
  try {
    const base = page.getViewport({ scale: 1 });
    const maxDim = Math.max(base.width || 1, base.height || 1);
    const scale = Math.min(1, BLANK_RENDER_MAX_DIM / maxDim);
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    await page.render({ canvasContext: ctx, viewport, background: '#ffffff' }).promise;
    const data = ctx.getImageData(0, 0, width, height).data;
    const total = width * height;
    if (total <= 0) return false;
    let nonWhite = 0;
    for (let i = 0; i < data.length; i += 4) {
      // 低分辨率抗锯齿/轻微噪声按白处理；明显偏色/变暗的像素算非白
      if (data[i] < 245 || data[i + 1] < 245 || data[i + 2] < 245) nonWhite += 1;
    }
    return nonWhite / total < BLANK_RENDER_NONWHITE_RATIO;
  } catch {
    return false;
  }
}

async function analyzeWithPdfjs(pdf, opts) {
  const pageDetails = [];
  let totalImages = 0;
  let totalLinks = 0;
  let blankPages = [];
  const numPages = Number(pdf.numPages) || 0;
  for (let i = 1; i <= numPages; i += 1) {
    checkCancelled(opts);
    if (opts && typeof opts.onProgress === 'function') {
      try {
        opts.onProgress({ current: i, total: numPages, page: i, pageTotal: numPages, stage: 'pdf-inspect' });
      } catch {
        /* ignore */
      }
    }
    const page = await pdf.getPage(i);
    let textChars = 0;
    let textRaw = 0;
    try {
      const tc = await page.getTextContent();
      for (const it of tc.items || []) {
        if (it && typeof it.str === 'string') {
          textRaw += it.str.length;
          textChars += it.str.replace(/\s+/g, '').length;
        }
      }
    } catch {
      /* 文本层读取失败：按 0 计 */
    }
    let images = 0;
    let hasDrawing = false;
    let hasVector = false;
    try {
      const ops = await page.getOperatorList();
      for (const fn of ops.fnArray || []) {
        if (IMAGE_OPS.has(fn)) images += 1;
        if (DRAW_OPS.has(fn)) {
          hasDrawing = true;
          // 路径/填充/描边/着色等矢量内容（图像绘制与图像遮罩不算矢量）
          if (!IMAGE_OPS.has(fn) && !IMAGE_MASK_OPS.has(fn)) hasVector = true;
        }
      }
    } catch {
      /* 绘制指令读取失败：保持默认 */
    }
    let links = 0;
    let annCount = 0;
    try {
      const annots = await page.getAnnotations();
      annCount = (annots || []).length;
      links = (annots || []).filter((a) => a && a.subtype === 'Link').length;
    } catch {
      /* ignore */
    }
    // 有注释/表单控件的页（阅读器会画出控件，但不在页面内容流里）不算空白页
    let blank = textChars === 0 && images === 0 && !hasDrawing && annCount === 0;
    if (!blank && textChars === 0 && images > 0 && !hasVector && annCount === 0) {
      // 图像型空白页：只有图片（无文字/矢量/注释），低分辨率渲染近白才算（只对候选页渲染）
      blank = await renderIsNearlyWhite(page);
    }
    pageDetails.push({ page: i, textChars, textRaw, images, hasDrawing, links, blank });
    totalImages += images;
    totalLinks += links;
    if (blank) blankPages.push(i);
  }
  let bookmarks = { count: 0, depth: 0 };
  try {
    const outline = await pdf.getOutline();
    if (Array.isArray(outline)) bookmarks = countOutline(outline);
  } catch {
    bookmarks = null;
  }
  let formFields = 0;
  try {
    const fields = await pdf.getFieldObjects();
    formFields = fields && typeof fields === 'object' ? Object.keys(fields).length : 0;
  } catch {
    formFields = null;
  }
  let info = null;
  try {
    const md = await pdf.getMetadata();
    info = md && md.info ? md.info : null;
  } catch {
    info = null;
  }
  return { pageDetails, totalImages, totalLinks, blankPages, bookmarks, formFields, numPages, info };
}

// ---------------------------------------------------------------------------
// 报告（md / txt / json）
// ---------------------------------------------------------------------------

function boolText(v) {
  if (v === true) return '是';
  if (v === false) return '否';
  return '无法判定';
}

function statusLines(report) {
  const r = report;
  const lines = [];
  lines.push(['加密', boolText(r.encrypted) + (r.encrypted ? (r.readable ? (r.passwordRequired ? '（空密码可打开）' : '（已用所给密码打开）') : '（无法打开）') : '')]);
  lines.push(['能否打开（读取结构）', r.readable ? '能' : '不能']);
  if (!r.readable) {
    lines.push(['原因', r.reason === 'bad-password' ? '密码不正确或不是打开密码' : (r.reason === 'needs-password' ? '需要打开密码（未提供）' : '未知原因')]);
  }
  lines.push(['页数', r.pages === null ? '无法判定' : String(r.pages)]);
  lines.push(['尺寸一致性', r.mixedSizes === null ? '无法判定' : (r.mixedSizes ? '混合尺寸（存在多种页面尺寸）' : '一致')]);
  lines.push(['书签', r.bookmarks === null ? '无法判定' : `${r.bookmarks} 个（层级 ${r.bookmarkDepth ?? 0}）`]);
  lines.push(['表单字段', r.formFields === null ? '无法判定' : String(r.formFields)]);
  lines.push(['图片（按绘制指令计）', r.images === null ? '无法判定' : String(r.images)]);
  lines.push(['链接注释', r.links === null ? '无法判定' : String(r.links)]);
  lines.push(['空白页', r.blankPages === null ? '无法判定' : (r.blankPages.length ? `第 ${r.blankPages.join('、')} 页（共 ${r.blankPages.length} 页）` : '无')]);
  if (r.fonts) {
    lines.push(['字体', r.fonts.total === null ? '无法判定'
      : `共 ${r.fonts.total} 个：已嵌入 ${r.fonts.embedded}，未嵌入（需关注）${r.fonts.notEmbedded}，未嵌入的通用基础字体 ${r.fonts.standard}，无法判定 ${r.fonts.unknown}`]);
  }
  return lines;
}

function renderMarkdown(report) {
  const out = [];
  out.push('# PDF 体检报告');
  out.push('');
  out.push('## 文件信息');
  out.push(`- 文件名：${report.file.name}`);
  out.push(`- 大小：${report.file.sizeText}（${report.file.size} 字节）`);
  if (report.file.pdfVersion) out.push(`- PDF 版本：${report.file.pdfVersion}`);
  out.push('');
  out.push('## 检查结果');
  for (const [k, v] of statusLines(report)) out.push(`- ${k}：${v}`);
  if (report.readable) {
    if (report.metadata && Object.keys(report.metadata).length) {
      out.push('');
      out.push('## 元数据');
      const label = { title: '标题', author: '作者', subject: '主题', keywords: '关键词', creator: '创建器', producer: '生成器', creationDate: '创建时间', modificationDate: '修改时间' };
      for (const [k, v] of Object.entries(report.metadata)) out.push(`- ${label[k] || k}：${v}`);
    }
    if (Array.isArray(report.pageDetails) && report.pageDetails.length) {
      out.push('');
      out.push('## 页面尺寸分布');
      out.push('');
      out.push('| 尺寸（mm） | 规格 | 页数 | 页码 |');
      out.push('| --- | --- | --- | --- |');
      for (const d of report.sizeDistribution || []) {
        out.push(`| ${d.widthMm} × ${d.heightMm} | ${d.paper} | ${d.count} | ${d.pages.join(', ')} |`);
      }
      if (report.mixedSizes) out.push('', '> 注意：存在多种页面尺寸（混合尺寸），打印/印刷前请核对。');
      out.push('');
      out.push('## 每页明细');
      out.push('');
      out.push('| 页码 | 尺寸（pt） | 尺寸（mm） | 规格 | 文字字符 | 图片 | 绘制内容 | 链接 | 空白页 |');
      out.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
      const sizeByPage = new Map((report.pageSizes || []).map((p) => [p.page, p]));
      for (const d of report.pageDetails) {
        const sz = sizeByPage.get(d.page) || {};
        out.push(`| ${d.page} | ${sz.widthPt ?? ''} × ${sz.heightPt ?? ''} | ${sz.widthMm ?? ''} × ${sz.heightMm ?? ''} | ${sz.paper || ''} | ${d.textChars} | ${d.images} | ${d.hasDrawing ? '有' : '无'} | ${d.links} | ${d.blank ? '是' : '否'} |`);
      }
    }
    if (report.fonts && Array.isArray(report.fonts.list)) {
      out.push('');
      out.push('## 字体');
      if (report.fonts.list.length === 0) out.push('未在页面资源里发现字体（可能是纯图片/扫描件，或字体信息无法获取）。');
      else {
        out.push('');
        out.push('| 字体 | 类型 | 是否嵌入 | 说明 |');
        out.push('| --- | --- | --- | --- |');
        for (const f of report.fonts.list) {
          out.push(`| ${f.baseFont} | ${f.subtype} | ${f.embedded === true ? '已嵌入' : f.embedded === false ? '未嵌入' : '无法判定'} | ${f.note || ''} |`);
        }
      }
    }
  }
  out.push('');
  out.push('## 判定口径');
  for (const r of RULES_TEXT) out.push(`- ${r}`);
  out.push('');
  out.push('> 本报告只读体检、不修改原文件；不能替代印厂/机构的正式预检。字体与图片的判定是尽力而为，规则见上。');
  out.push('');
  return out.join('\n');
}

function renderText(report) {
  const out = [];
  out.push('指间轻转 · PDF 体检报告');
  out.push('');
  out.push('[文件信息]');
  out.push(`文件名：${report.file.name}`);
  out.push(`大小：${report.file.sizeText}（${report.file.size} 字节）`);
  if (report.file.pdfVersion) out.push(`PDF 版本：${report.file.pdfVersion}`);
  out.push('');
  out.push('[检查结果]');
  for (const [k, v] of statusLines(report)) out.push(`${k}：${v}`);
  if (report.readable && report.metadata && Object.keys(report.metadata).length) {
    out.push('');
    out.push('[元数据]');
    const label = { title: '标题', author: '作者', subject: '主题', keywords: '关键词', creator: '创建器', producer: '生成器', creationDate: '创建时间', modificationDate: '修改时间' };
    for (const [k, v] of Object.entries(report.metadata)) out.push(`${label[k] || k}：${v}`);
  }
  if (report.readable && Array.isArray(report.sizeDistribution)) {
    out.push('');
    out.push('[页面尺寸分布]');
    for (const d of report.sizeDistribution) out.push(`${d.widthMm} × ${d.heightMm} mm（${d.paper}）：${d.count} 页，页码 ${d.pages.join(', ')}`);
    if (report.mixedSizes) out.push('注意：存在多种页面尺寸（混合尺寸）。');
    out.push('');
    out.push('[每页明细]');
    const sizeByPage = new Map((report.pageSizes || []).map((p) => [p.page, p]));
    out.push('页码\t尺寸pt\t尺寸mm\t规格\t文字字符\t图片\t绘制内容\t链接\t空白页');
    for (const d of report.pageDetails || []) {
      const sz = sizeByPage.get(d.page) || {};
      out.push(`${d.page}\t${sz.widthPt ?? ''}x${sz.heightPt ?? ''}\t${sz.widthMm ?? ''}x${sz.heightMm ?? ''}\t${sz.paper || ''}\t${d.textChars}\t${d.images}\t${d.hasDrawing ? '有' : '无'}\t${d.links}\t${d.blank ? '是' : '否'}`);
    }
  }
  if (report.readable && report.fonts && Array.isArray(report.fonts.list)) {
    out.push('');
    out.push('[字体]');
    if (report.fonts.list.length === 0) out.push('未在页面资源里发现字体（可能是纯图片/扫描件，或字体信息无法获取）。');
    else {
      out.push('字体\t类型\t是否嵌入\t说明');
      for (const f of report.fonts.list) out.push(`${f.baseFont}\t${f.subtype}\t${f.embedded === true ? '已嵌入' : f.embedded === false ? '未嵌入' : '无法判定'}\t${f.note || ''}`);
    }
  }
  out.push('');
  out.push('[判定口径]');
  for (const r of RULES_TEXT) out.push(`- ${r}`);
  out.push('');
  out.push('本报告只读体检、不修改原文件；不能替代印厂/机构的正式预检。');
  out.push('');
  return out.join('\n');
}

function renderJson(report) {
  return JSON.stringify(report, null, 2) + '\n';
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function inspectOne(file, opts) {
  const format = pickReportFormat(opts.report);
  const outDir = requireOutDir(opts);
  const fileName = path.basename(file);
  const st = await fsp.stat(file);
  const bytes = await fsp.readFile(file);
  checkCancelled(opts);
  const verMatch = /^%PDF-(\d+\.\d+)/.exec(bytes.subarray(0, 1024).toString('latin1'));
  const report = {
    file: { name: fileName, size: st.size, sizeText: formatBytes(st.size), pdfVersion: verMatch ? verMatch[1] : null },
    pages: null,
    encrypted: false,
    readable: false,
    passwordRequired: false,
    reason: null,
    pageSizes: [],
    sizeDistribution: [],
    mixedSizes: null,
    metadata: {},
    bookmarks: null,
    bookmarkDepth: null,
    formFields: null,
    images: null,
    links: null,
    blankPages: null,
    pageDetails: [],
    fonts: { total: null, embedded: null, notEmbedded: null, standard: null, unknown: null, list: [] },
  };
  const warnings = [];

  const loaded = await openWithPdfLib(bytes, opts.password, fileName);
  report.encrypted = loaded.encrypted;
  report.readable = loaded.readable;
  report.reason = loaded.reason;
  report.passwordRequired = loaded.reason === 'needs-password' || loaded.reason === 'bad-password' || loaded.reason === 'empty-password';

  let doc = loaded.doc;
  let pageCount = null;

  if (loaded.readable && doc) {
    const pageSizes = readPageSizes(doc);
    pageCount = pageSizes.length;
    report.pages = pageCount;
    report.pageSizes = pageSizes;
    report.sizeDistribution = buildSizeDistribution(pageSizes);
    report.mixedSizes = report.sizeDistribution.length > 1 ? true : report.sizeDistribution.length === 1 ? false : null;
    report.metadata = readMetadata(doc);

    // 字体（pdf-lib 资源遍历）
    try {
      report.fonts = await collectFonts(doc);
    } catch {
      report.fonts = { total: null, embedded: null, notEmbedded: null, standard: null, unknown: null, list: [] };
      warnings.push(`${fileName}：字体信息读取失败，已标记为无法判定`);
    }

    // pdfjs：文字量 / 绘制指令 / 图片 / 空白页 / 书签 / 表单 / 链接
    let pdfjsResult = null;
    let pdfjsTask = null;
    try {
      const { pdf, task } = await openWithPdfjs(bytes, opts.password);
      pdfjsTask = task;
      pdfjsResult = await analyzeWithPdfjs(pdf, opts);
    } catch (err) {
      warnings.push(`${fileName}：逐页分析（文字/图片/空白页/书签/表单）失败，相关项标记为无法判定`);
      pdfjsResult = null;
    } finally {
      await closePdfjs(pdfjsTask);
    }

    if (pdfjsResult) {
      if (typeof pdfjsResult.numPages === 'number' && pdfjsResult.numPages > 0 && pdfjsResult.numPages !== pageCount) {
        // pdfjs 与 pdf-lib 页数不一致：以 pdf-lib 页数为准，页面明细以较少者对齐
        warnings.push(`${fileName}：页数解析不一致（pdf-lib ${pageCount}，pdfjs ${pdfjsResult.numPages}），以 ${pageCount} 为准`);
      }
      report.bookmarks = pdfjsResult.bookmarks ? pdfjsResult.bookmarks.count : null;
      report.bookmarkDepth = pdfjsResult.bookmarks ? pdfjsResult.bookmarks.depth : null;
      report.formFields = pdfjsResult.formFields;
      report.images = pdfjsResult.totalImages;
      report.links = pdfjsResult.totalLinks;
      report.blankPages = pdfjsResult.blankPages;
      report.pageDetails = pdfjsResult.pageDetails.slice(0, pageCount || pdfjsResult.pageDetails.length);
      mergeMetadataInfo(report.metadata, pdfjsResult.info);
    }
    if (report.formFields === null) {
      try {
        report.formFields = doc.getForm().getFields().length;
      } catch {
        report.formFields = null;
      }
    }
  } else if (opts.password && loaded.reason === 'bad-password') {
    // 密码不正确：不输出密码本身，只在报告里写原因
  }

  const summary = {
    pages: report.pages,
    encrypted: report.encrypted,
    readable: report.readable,
    passwordRequired: report.passwordRequired,
    bookmarks: report.bookmarks,
    bookmarkDepth: report.bookmarkDepth,
    formFields: report.formFields,
    images: report.images,
    links: report.links,
    blankPages: report.blankPages,
    mixedSizes: report.mixedSizes,
    pageSizes: report.sizeDistribution,
    fonts: { total: report.fonts.total, notEmbedded: report.fonts.notEmbedded, embedded: report.fonts.embedded, standard: report.fonts.standard, unknown: report.fonts.unknown },
    metadata: report.metadata,
    reason: report.reason,
  };

  const body = format === 'json' ? renderJson({ ...report, summary, rules: RULES_TEXT }) : format === 'txt' ? renderText(report) : renderMarkdown(report);
  const out = availablePath(outDir, `${baseOf(file)}.report`, '.' + format, new Set([path.resolve(file)]));
  await fsp.writeFile(out, body, 'utf8');

  const statusText = !report.readable
    ? `加密=${boolText(report.encrypted)}，无法打开（${report.reason === 'bad-password' ? '密码不正确' : '需要打开密码'}）`
    : `页数 ${report.pages}，加密=${boolText(report.encrypted)}，书签 ${report.bookmarks ?? '未知'}，表单字段 ${report.formFields ?? '未知'}，图片 ${report.images ?? '未知'}，空白页 ${Array.isArray(report.blankPages) ? report.blankPages.length : '未知'}，字体 ${report.fonts.total ?? '未知'}（需关注未嵌入 ${report.fonts.notEmbedded ?? '未知'}）`;
  const note = `PDF 体检：${fileName}——${statusText}；报告：${path.basename(out)}`;
  const result = { ok: true, output: out, format, summary, report, note };
  if (warnings.length) result.warnings = warnings;
  return result;
}

/** 单文件体检（导出给测试/单独使用）：返回 { ok, output, format, summary, report }。 */
export async function inspectPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 体检只能处理 .pdf 文件');
  return inspectOne(file, opts);
}

/**
 * P18 PDF 体检（批量）：对每个 PDF 生成 <原名>.report.<md|txt|json>，只读不改原文件。
 * 加密且无正确密码时不抛错：报告中说明加密且无法打开、相关项为 null。
 * 返回 { ok, items:[{ input, ok, output?, format?, summary?, report? }], outputs, failed, notes?, warnings? }
 */
export async function inspectPdfs(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  requireOutDir(opts);
  await assertFiles(files, isPdf, 'PDF 体检只能处理 .pdf 文件');
  pickReportFormat(opts.report);
  const report = makeProgress(opts);
  const items = [];
  const warnings = [];
  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    report({ current: i + 1, total: files.length, file: input, stage: 'pdf-inspect' });
    try {
      const r = await inspectOne(input, opts);
      items.push({ input, ok: true, output: r.output, format: r.format, summary: r.summary, report: r.report });
      if (r.warnings) warnings.push(...r.warnings);
      if (r.note) warnings.push(r.note);
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      const code = errorCodeOf(err, 'UNKNOWN');
      items.push({ input, ok: false, code, error: (err && err.message) || String(err) });
    }
  }
  const okItems = items.filter((it) => it.ok);
  if (okItems.length === 0) {
    const first = items[0] || {};
    throw new UserError(first.code || 'UNKNOWN', first.error || 'PDF 体检失败');
  }
  const failedItems = items.filter((it) => !it.ok);
  if (failedItems.length > 0) warnings.push(`有 ${failedItems.length} 个文件体检失败：${failedItems.map((f) => `${path.basename(f.input)}（${f.error}）`).join('；')}`);
  const outputs = okItems.map((it) => it.output);
  const result = { ok: true, items, outputs, failed: failedItems.length };
  if (warnings.length) result.warnings = warnings;
  return result;
}
