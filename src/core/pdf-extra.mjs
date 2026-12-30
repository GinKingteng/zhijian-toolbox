// 指间轻转 · 扩展 PDF 工具核心（P02–P17）
// 依赖：pdfjs-dist / @napi-rs/canvas / @cantoo/pdf-lib / @pdf-lib/fontkit / exceljs / pptxgenjs
//
// 说明：
// - 所有导出函数都是 async (file, opts)，file 为单个 PDF 路径，opts 为扁平对象（outDir + 各自参数 + onProgress）。
// - 加密 PDF：opts.password 为源文件打开密码；未提供密码时抛 UserError('ENCRYPTED_PDF')，密码错误抛 'BAD_PASSWORD'。
//   （password 传空字符串时：无用户密码、仅受所有者限制的 PDF 可以打开；需要用户密码的仍会抛 ENCRYPTED_PDF。）
// - encryptPdf 的 userPassword / ownerPassword 是「输出文件」的密码，password 才是源文件密码。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import fontkit from '@pdf-lib/fontkit';
import ExcelJS from 'exceljs';
import PptxGenJS from 'pptxgenjs';
import { UserError } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, isPdf, parseRanges, safeName, uniqueDir, uniquePath } from './files.mjs';

const require = createRequire(import.meta.url);
// 注意：必须用 CJS 构建的 @cantoo/pdf-lib。其 ESM 构建的 PNG 解码依赖 UPNG，在 Electron/Node 的 ESM 下会报
// `TypeError: UPNG.decode is not a function`，CJS 构建正常。
const pdfLib = require('@cantoo/pdf-lib');
const {
  PDFDocument,
  StandardFonts,
  rgb,
  degrees,
  PDFTextField,
  PDFCheckBox,
  PDFDropdown,
  PDFRadioGroup,
  PDFOptionList,
  PDFButton,
  PDFSignature,
  PDFName,
  PDFNull,
  PDFHexString,
  PDFString,
} = pdfLib;

const PDFJS_DIR = path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')));
const STANDARD_FONT_DATA_URL = path.join(PDFJS_DIR, 'standard_fonts') + path.sep;
pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

// 可在 macOS / Windows / Linux 上显示中文的候选字体（按优先级）。找不到任何候选时中文绘制抛 FONT_MISSING。
const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CJK_FONTS = [
  ...(process.resourcesPath ? [path.join(process.resourcesPath, 'resources', 'fonts', 'NotoSansSC-Regular.otf')] : []),
  path.resolve(HERE_DIR, '../../resources/fonts/NotoSansSC-Regular.otf'),
];
const CJK_FONT_CANDIDATES = [
  ...BUNDLED_CJK_FONTS,
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/Library/Fonts/Arial Unicode.ttf',
  // macOS 的 PingFang/STHeiti/Songti 在多数系统上是 TTC 集合（pdf-lib 无法嵌入，见 getCjkFontFiles 的 ttcf 过滤，会自动跳过）；
  // 旧版系统上若是单独 ttf/otf 则可作为候选起作用。
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Supplemental/PingFang.ttc',
  '/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/STHeiti Medium.ttc',
  '/System/Library/Fonts/STHeiti Light.ttc',
  '/System/Library/Fonts/Supplemental/Songti.ttc',
  '/System/Library/Fonts/Hiragino Sans GB.ttc',
  'C:/Windows/Fonts/msyh.ttf',
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/msyhbd.ttc',
  'C:/Windows/Fonts/simsun.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/simkai.ttf',
  'C:/Windows/Fonts/Deng.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/truetype/arphic/uming.ttc',
  '/usr/share/fonts/truetype/arphic/ukai.ttc',
];

let cjkFontFileCache = null;
async function getCjkFontFiles() {
  if (cjkFontFileCache) return cjkFontFileCache;
  const found = [];
  for (const p of CJK_FONT_CANDIDATES) {
    try {
      const st = await fsp.stat(p);
      if (!st.isFile() || st.size <= 1000) continue;
      // @pdf-lib/fontkit 对 TrueType Collection 返回集合，pdf-lib 的 embedFont 会因
      // `this.font.createSubset is not a function` 失败。先看文件头 ttcf，直接跳过（不读整个大文件）。
      const fh = await fsp.open(p, 'r');
      let isCollection = false;
      try {
        const head = Buffer.alloc(4);
        const { bytesRead } = await fh.read(head, 0, 4, 0);
        isCollection = bytesRead >= 4 && head[0] === 0x74 && head[1] === 0x74 && head[2] === 0x63 && head[3] === 0x66;
      } finally {
        await fh.close();
      }
      if (!isCollection) found.push(p);
    } catch {
      /* 不存在，继续下一个 */
    }
  }
  cjkFontFileCache = found;
  return found;
}

// 候选字体解析结果缓存：{ bytes, parsed(fontkit font) }；解析失败为 null。
// 覆盖检查（hasGlyphForCodePoint）与真正嵌入（embedFont）共用同一份字体文件。
const fontProbeCache = new Map();
function probeCjkFont(p) {
  if (!fontProbeCache.has(p)) {
    fontProbeCache.set(
      p,
      (async () => {
        try {
          const bytes = await fsp.readFile(p);
          const parsed = fontkit.create(bytes);
          if (!parsed || Array.isArray(parsed.fonts) || typeof parsed.hasGlyphForCodePoint !== 'function') return null;
          return { bytes, parsed };
        } catch {
          return null;
        }
      })(),
    );
  }
  return fontProbeCache.get(p);
}

/** 文本里某个字体缺失的字符（按出现顺序去重；控制字符不参与绘制，跳过）。 */
function missingGlyphsForText(parsed, text) {
  const missing = [];
  for (const ch of String(text == null ? '' : text)) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) continue;
    let has = false;
    try {
      has = parsed.hasGlyphForCodePoint(cp);
    } catch {
      has = false;
    }
    if (!has && !missing.includes(ch)) missing.push(ch);
  }
  return missing;
}

// 同一文档（如 fillPdfForm 的多个字段）复用已嵌入的字体对象，避免重复嵌入子集。
const docFontCache = new WeakMap();
function embeddedFontsOf(doc) {
  let m = docFontCache.get(doc);
  if (!m) {
    m = new Map();
    docFontCache.set(doc, m);
  }
  return m;
}

/**
 * 给文档嵌入一个能显示非 WinAnsi 字符（中文等）的字体。成功返回 { font, path }，找不到返回 null。
 * - text 省略：保持旧行为，嵌入第一个可嵌入的候选字体（水印/批注等调用点）。
 * - text 给出：要求嵌入的字体覆盖 text 的全部字符；逐候选检查字形覆盖（fontkit hasGlyphForCodePoint），
 *   跳过缺字或无法嵌入（如 TTC）的候选；全都不覆盖时抛 UserError('FONT_GLYPH_MISSING') 并列出缺失字符，
 *   绝不返回一个会印成方框的字体。
 */
export async function embedUnicodeFont(doc, text) {
  const candidates = await getCjkFontFiles();
  if (!candidates.length) return null;
  let registered = false;
  const requireText = text === undefined || text === null ? null : String(text);
  const missingCases = [];
  for (const p of candidates) {
    const probe = await probeCjkFont(p);
    if (!probe) continue;
    if (requireText !== null) {
      const missing = missingGlyphsForText(probe.parsed, requireText);
      if (missing.length) {
        missingCases.push({ path: p, missing });
        continue;
      }
    }
    try {
      if (!registered) {
        doc.registerFontkit(fontkit);
        registered = true;
      }
      const cached = embeddedFontsOf(doc).get(p);
      if (cached) return { font: cached, path: p };
      const font = await doc.embedFont(probe.bytes, { subset: true });
      embeddedFontsOf(doc).set(p, font);
      return { font, path: p };
    } catch {
      /* 该字体无法嵌入（例如部分 TTC），尝试下一个 */
    }
  }
  if (requireText !== null && missingCases.length) {
    // 有可嵌入的候选字体，但没有一个能完整覆盖文本：列出所有候选都缺的字符（去重）。
    const missing = [...new Set(missingCases.flatMap((c) => c.missing))];
    const tried = missingCases.map((c) => path.basename(c.path));
    throw new UserError(
      'FONT_GLYPH_MISSING',
      `没有可嵌入的字体能完整显示该文本，缺失字符：${missing.join(' ')}（已尝试：${tried.join('、')}）`,
      { missing, tried: missingCases.map((c) => c.path) },
    );
  }
  return null;
}

// WinAnsi 字符集之外的字符（中文、全角、Emoji 等）需要嵌入字体。
const WINANSI_EXTRA = new Set([
  0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x017d,
  0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x017e,
  0x0178,
]);
export function needsUnicodeFont(text) {
  const s = String(text == null ? '' : text);
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) continue;
    if (cp >= 0x20 && cp <= 0x7e) continue;
    if (cp >= 0xa0 && cp <= 0xff) continue;
    if (WINANSI_EXTRA.has(cp)) continue;
    return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

function msgOf(err) {
  return String((err && err.message) || err || '');
}

function outDirOf(opts) {
  const dir = String((opts && opts.outDir) || '');
  if (!dir) throw new UserError('INVALID_INPUT', '缺少输出目录 outDir');
  return ensureDir(dir);
}

function fileBase(file) {
  return safeName(baseOf(file), 'document');
}

/** 取消检查：支持 opts.signal（AbortSignal）或 opts.isCancelled()。取消时抛 UserError('CANCELLED')。 */
function checkCancelled(opts) {
  let cancelled = false;
  if (opts) {
    if (opts.signal && opts.signal.aborted) cancelled = true;
    else if (typeof opts.isCancelled === 'function') {
      try {
        cancelled = Boolean(opts.isCancelled());
      } catch {
        cancelled = false;
      }
    }
  }
  if (cancelled) throw new UserError('CANCELLED', '已取消');
}

function isEncryptedError(err, msg = msgOf(err)) {
  return (err && err.name === 'EncryptedPDFError') || /is encrypted|EncryptedPDFError|encrypted document/i.test(msg);
}
function isPasswordError(msg) {
  return /NEEDS PASSWORD|Password incorrect|incorrect password|invalid password/i.test(String(msg));
}

function clampNumber(v, min, max, def) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
function clamp01(v, def = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(1, Math.max(0, n));
}
function toNumberOr(v, def) {
  if (v === null || v === undefined || v === '') return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function clampDpi(v, def = 150) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return def;
  return Math.min(400, Math.max(72, Math.round(n)));
}

const NAMED_COLORS = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  orange: '#ffa500',
  gray: '#808080',
  grey: '#808080',
  purple: '#800080',
  pink: '#ffc0cb',
  cyan: '#00ffff',
  navy: '#000080',
  brown: '#8b4513',
};

/** 把颜色（#rgb/#rrggbb/rgb()/命名色/[r,g,b]/pdf-lib rgb 对象）转成 pdf-lib 颜色。 */
function parseColor(input, fallback = '#000000') {
  const build = (parts) => {
    const out = parts.slice(0, 3).map((x) => clamp01(x, 0));
    return rgb(out[0], out[1], out[2]);
  };
  const fromString = (s) => {
    const raw = String(s).trim().toLowerCase();
    const hex = NAMED_COLORS[raw] || raw;
    const h = hex.startsWith('#') ? hex.slice(1) : hex;
    if (/^[0-9a-f]{3}$/.test(h)) {
      return build([parseInt(h[0] + h[0], 16) / 255, parseInt(h[1] + h[1], 16) / 255, parseInt(h[2] + h[2], 16) / 255]);
    }
    if (/^[0-9a-f]{6}$/.test(h)) {
      return build([parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]);
    }
    const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(raw);
    if (m) {
      const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
      const scale = parts.some((x) => x > 1) ? 255 : 1;
      return build(parts.map((x) => x / scale));
    }
    return null;
  };
  let value = input;
  if (value === undefined || value === null || value === '') value = fallback;
  if (typeof value === 'string') {
    const c = fromString(value) || fromString(fallback) || rgb(0, 0, 0);
    return c;
  }
  if (Array.isArray(value) && value.length >= 3) {
    const parts = value.slice(0, 3).map(Number);
    const scale = parts.some((x) => x > 1) ? 255 : 1;
    return build(parts.map((x) => x / scale));
  }
  if (typeof value === 'object' && value) {
    const parts = [Number(value.r ?? 0), Number(value.g ?? 0), Number(value.b ?? 0)];
    const scale = parts.some((x) => x > 1) ? 255 : 1;
    return build(parts.map((x) => x / scale));
  }
  return fromString(fallback) || rgb(0, 0, 0);
}

function pageNumbers(spec, total) {
  if (Array.isArray(spec)) spec = spec.join(',');
  const ranges = parseRanges(spec, total);
  const out = [];
  const seen = new Set();
  for (const [a, b] of ranges) {
    for (let p = a; p <= b; p++) {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
  }
  if (!out.length) throw new UserError('INVALID_RANGE', '没有选择任何页面');
  return out;
}

/* ------------------------------------------------------------------ */
/* pdf-lib 加载（含加密/密码处理）                                     */
/* ------------------------------------------------------------------ */

async function loadPdfLib(file, password, options = {}) {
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
      if (options.passwordErrorCode === 'BAD_PASSWORD') {
        throw new UserError('BAD_PASSWORD', 'PDF 需要打开密码，请检查密码后重试');
      }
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
    try {
      await task.destroy();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

async function destroyTask(task) {
  try {
    if (task && typeof task.destroy === 'function') await task.destroy();
  } catch {
    /* ignore */
  }
}

/* ------------------------------------------------------------------ */
/* 文本版式分析（pdfjs textContent → 行）                              */
/* ------------------------------------------------------------------ */

const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const NO_SPACE_AFTER = new Set(['，', '。', '；', '：', '、', '！', '？', '）', '》', '】', '”', '’']);

function pageLines(textContent) {
  const items = [];
  for (const raw of (textContent && textContent.items) || []) {
    const str = typeof raw.str === 'string' ? raw.str : '';
    if (!str.trim()) continue;
    const tr = Array.isArray(raw.transform) ? raw.transform : [1, 0, 0, 1, 0, 0];
    const h = Math.hypot(Number(tr[2]) || 0, Number(tr[3]) || 0) || 12;
    items.push({ text: str, x: Number(tr[4]) || 0, y: Number(tr[5]) || 0, h, width: Number(raw.width) || 0 });
  }
  items.sort((a, b) => b.y - a.y || a.x - b.x);
  const lines = [];
  for (const it of items) {
    let line = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 6; i--) {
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
    l.text = joinSegs(l.items);
  }
  lines.sort((a, b) => b.y - a.y);
  return lines;
}

function needsGapSpace(prevText, nextText, gap, h) {
  if (gap <= Math.max(1.5, h * 0.22)) return false;
  const a = prevText[prevText.length - 1] || '';
  const b = nextText[0] || '';
  if (CJK_RE.test(a) || CJK_RE.test(b)) return false;
  if (NO_SPACE_AFTER.has(b)) return false;
  return true;
}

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
    if (needsGapSpace(out, it.text, gap, it.h)) out += ' ';
    out += it.text;
    prev = it;
  }
  return out;
}

/** 把一行内的文本项按列间距拆成单元格。 */
function lineCells(line) {
  const cells = [];
  let cur = null;
  for (const it of line.items) {
    const h = it.h || line.h || 12;
    if (!cur) {
      cur = { x: it.x, right: it.x + (it.width || 0), h, text: it.text };
      cells.push(cur);
      continue;
    }
    const gap = it.x - cur.right;
    if (gap > Math.max(2.5, h * 1.2)) {
      cur = { x: it.x, right: it.x + (it.width || 0), h, text: it.text };
      cells.push(cur);
    } else {
      if (needsGapSpace(cur.text, it.text, gap, h)) cur.text += ' ';
      cur.text += it.text;
      cur.right = Math.max(cur.right, it.x + (it.width || 0));
    }
  }
  return cells.filter((c) => c.text.trim() !== '');
}

function displayWidth(text) {
  let n = 0;
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    n += cp > 0x2e7f ? 2 : 1;
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* 视觉坐标（页面旋转感知）辅助                                        */
/* ------------------------------------------------------------------ */

function pageRotationDeg(page) {
  let a = 0;
  try {
    const r = page.getRotation();
    a = Number(r && r.angle) || 0;
  } catch {
    a = 0;
  }
  return ((Math.round(a / 90) * 90) % 360 + 360) % 360;
}

function visualSize(page) {
  const s = page.getSize();
  const rot = pageRotationDeg(page);
  if (rot === 90 || rot === 270) return { width: s.height, height: s.width, rot, pageWidth: s.width, pageHeight: s.height };
  return { width: s.width, height: s.height, rot, pageWidth: s.width, pageHeight: s.height };
}

/** 视觉坐标（左下原点、y 向上，已按页面 /Rotate 摆正）→ PDF 用户空间坐标。 */
function visualToUser(page, vx, vy) {
  const s = page.getSize();
  const rot = pageRotationDeg(page);
  if (rot === 90) return { x: s.width - vy, y: vx };
  if (rot === 180) return { x: s.width - vx, y: s.height - vy };
  if (rot === 270) return { x: vy, y: s.height - vx };
  return { x: vx, y: vy };
}

/**
 * 计算文本框（未旋转时 [0,w]x[0,h]，锚点为旋转基线原点）的锚点视觉坐标，
 * 使绕锚点逆时针旋转 angle 后文本框中心落在 (cx, cy)。
 */
function rotatedBoxAnchor(cx, cy, w, h, angleDeg) {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { x: cx - (cos * (w / 2) - sin * (h / 2)), y: cy - (sin * (w / 2) + cos * (h / 2)) };
}

function textBoxHeight(font, size) {
  try {
    return font.heightAtSize(size);
  } catch {
    return size * 1.2;
  }
}

function drawVisualText(page, { text, font, size, color, opacity, anchorVx, anchorVy, angle }) {
  const u = visualToUser(page, anchorVx, anchorVy);
  const drawOpts = { x: u.x, y: u.y, size, font, color, opacity };
  if (angle) drawOpts.rotate = degrees(pageRotationDeg(page) + angle);
  page.drawText(text, drawOpts);
}

function drawCenteredVisualText(page, { text, font, size, color, opacity, cx, cy, angle }) {
  const tw = font.widthOfTextAtSize(text, size);
  const th = textBoxHeight(font, size);
  const anchor = rotatedBoxAnchor(cx, cy, tw, th, angle || 0);
  drawVisualText(page, { text, font, size, color, opacity, anchorVx: anchor.x, anchorVy: anchor.y, angle: angle || 0 });
}

function drawVisualImage(page, image, { anchorVx, anchorVy, width, height, angle, opacity }) {
  const u = visualToUser(page, anchorVx, anchorVy);
  const drawOpts = { x: u.x, y: u.y, width, height, opacity };
  if (angle) drawOpts.rotate = degrees(pageRotationDeg(page) + angle);
  page.drawImage(image, drawOpts);
}

function gridPosition(pos, fallback = 'center') {
  const key = String(pos || fallback).toLowerCase().replace(/[\s_]+/g, '-');
  const table = {
    center: 'center-center',
    'middle-center': 'center-center',
    bottom: 'bottom-center',
    top: 'top-center',
    left: 'center-left',
    right: 'center-right',
    'bottom-center': 'bottom-center',
    'bottom-right': 'bottom-right',
    'bottom-left': 'bottom-left',
    'top-center': 'top-center',
    'top-right': 'top-right',
    'top-left': 'top-left',
    'center-left': 'center-left',
    'center-right': 'center-right',
    'left-center': 'center-left',
    'right-center': 'center-right',
  };
  const norm = table[key] || table[String(fallback || 'center').toLowerCase()] || 'center-center';
  const [v, h] = norm.split('-');
  return { v, h };
}

/** 以 (cx,cy) 为中心、旋转 angle 度，在整页平铺的网格中心列表（逻辑坐标，y 向上）。 */
function tileCenters(vs, boxW, boxH, angleDeg, gapX, gapY, maxCount = 400) {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const hw = (Math.abs(cos) * boxW + Math.abs(sin) * boxH) / 2;
  const hh = (Math.abs(sin) * boxW + Math.abs(cos) * boxH) / 2;
  const diag = Math.hypot(vs.width, vs.height);
  let stepX = Math.max(boxW + gapX, 1);
  let stepY = Math.max(boxH + gapY, 1);
  let centers = [];
  for (let iter = 0; iter < 40; iter++) {
    const nU = Math.ceil(diag / stepX) + 1;
    const nV = Math.ceil(diag / stepY) + 1;
    if ((2 * nU + 1) * (2 * nV + 1) <= maxCount) {
      const cx0 = vs.width / 2;
      const cy0 = vs.height / 2;
      for (let j = -nV; j <= nV; j++) {
        for (let i = -nU; i <= nU; i++) {
          const x = cx0 + i * stepX * cos - j * stepY * sin;
          const y = cy0 + i * stepX * sin + j * stepY * cos;
          if (x < -hw || x > vs.width + hw || y < -hh || y > vs.height + hh) continue;
          centers.push({ cx: x, cy: y });
        }
      }
      break;
    }
    stepX *= 1.18;
    stepY *= 1.18;
  }
  return centers;
}

function wrapText(font, text, size, maxWidth) {
  const out = [];
  for (const para of String(text).split(/\r?\n/)) {
    if (para === '') {
      out.push('');
      continue;
    }
    let line = '';
    for (const ch of para) {
      const candidate = line + ch;
      let w = 0;
      try {
        w = font.widthOfTextAtSize(candidate, size);
      } catch {
        w = displayWidth(candidate) * size * 0.6;
      }
      if (line && w > maxWidth) {
        out.push(line);
        line = ch;
      } else {
        line = candidate;
      }
    }
    out.push(line);
  }
  return out;
}

function sniffImageKind(bytes) {
  if (bytes && bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  return null;
}

async function embedImageBytes(doc, bytes, label = '图片') {
  const kind = sniffImageKind(bytes);
  try {
    if (kind === 'png') return await doc.embedPng(bytes);
    if (kind === 'jpg') return await doc.embedJpg(bytes);
  } catch (err) {
    throw new UserError('INVALID_INPUT', `${label}无法解析：${msgOf(err)}`);
  }
  try {
    const img = await loadImage(bytes);
    const canvas = createCanvas(img.width, img.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return await doc.embedPng(canvas.toBuffer('image/png'));
  } catch {
    throw new UserError('INVALID_INPUT', `${label}无法识别（支持 PNG/JPG）`);
  }
}

/* ------------------------------------------------------------------ */
/* 1. P02 PDF 转 Excel                                                 */
/* ------------------------------------------------------------------ */

function buildExcelSheet(ws, lines, mode) {
  if (!lines.length) {
    ws.getCell('A1').value = '（本页没有可提取的文字，可能是扫描件）';
    ws.getColumn(1).width = 40;
    return 0;
  }
  if (mode === 'text') {
    let maxLen = 0;
    let chars = 0;
    for (const line of lines) {
      ws.addRow([line.text]);
      maxLen = Math.max(maxLen, displayWidth(line.text));
      chars += line.text.length;
    }
    ws.getColumn(1).width = Math.min(110, Math.max(12, maxLen + 2));
    ws.eachRow((row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        cell.alignment = { vertical: 'top', wrapText: true };
      });
    });
    return chars;
  }

  const rows = [];
  let chars = 0;
  for (const line of lines) {
    chars += line.text.length;
    const cells = lineCells(line);
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) {
    ws.getCell('A1').value = '（本页没有可提取的文字，可能是扫描件）';
    ws.getColumn(1).width = 40;
    return chars;
  }
  // 列起点聚类：把 x 接近的单元格视为同一列
  const allCells = rows.flat();
  const heights = allCells.map((c) => c.h || 12).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 12;
  const tol = Math.max(6, Math.min(28, medianH * 1.4));
  const xs = allCells.map((c) => c.x).sort((a, b) => a - b);
  const colStarts = [];
  for (const x of xs) {
    if (!colStarts.length || x - colStarts[colStarts.length - 1] > tol) colStarts.push(x);
  }
  const colCount = colStarts.length;
  const colIndex = (x) => {
    let idx = 0;
    for (let i = 0; i < colStarts.length; i++) {
      if (x >= colStarts[i] - tol / 2) idx = i;
      else break;
    }
    return idx;
  };
  const grid = rows.map((cells) => {
    const arr = new Array(colCount).fill('');
    for (const c of cells) {
      const ci = colIndex(c.x);
      arr[ci] = arr[ci] ? arr[ci] + ' ' + c.text : c.text;
    }
    return arr;
  });
  const widths = new Array(colCount).fill(8);
  for (const arr of grid) {
    ws.addRow(arr);
    arr.forEach((v, ci) => {
      widths[ci] = Math.max(widths[ci], Math.min(80, displayWidth(v) + 2));
    });
  }
  for (let ci = 0; ci < colCount; ci++) ws.getColumn(ci + 1).width = Math.min(84, widths[ci]);
  const thin = { style: 'thin', color: { argb: 'FFBFBFBF' } };
  ws.eachRow((row, rowNumber) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      cell.alignment = { vertical: 'top', wrapText: true };
      if (mode === 'table') {
        cell.border = { top: thin, left: thin, bottom: thin, right: thin };
        if (rowNumber === 1) cell.font = { bold: true };
      }
    });
  });
  return chars;
}

export async function pdfToExcel(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转 Excel 只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const rawMode = String(opts.mode || 'layout').toLowerCase();
  const mode = ['layout', 'table', 'text'].includes(rawMode) ? rawMode : 'layout';
  const warnings = [];
  if (rawMode !== mode) warnings.push({ code: 'UNKNOWN_MODE', message: `未知的转换模式 ${rawMode}，已按 layout 处理` });
  await loadPdfLib(file, opts.password);
  let opened;
  try {
    opened = await openPdfjs(file, opts.password);
  } catch (err) {
    throw err instanceof UserError ? err : new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  const { pdf, task } = opened;
  try {
    const total = pdf.numPages;
    const pages = pageNumbers(opts.pages, total);
    const workbook = new ExcelJS.Workbook();
    workbook.creator = '指间轻转';
    workbook.created = new Date();
    let chars = 0;
    for (let i = 0; i < pages.length; i++) {
      checkCancelled(opts);
      const pn = pages[i];
      opts.onProgress?.({ current: i + 1, total: pages.length, label: `解析第 ${pn} 页` });
      const page = await pdf.getPage(pn);
      const tc = await page.getTextContent();
      const lines = pageLines(tc);
      const ws = workbook.addWorksheet(`Page ${pn}`);
      const sheetChars = buildExcelSheet(ws, lines, mode);
      chars += sheetChars;
      if (!sheetChars) warnings.push({ code: 'NO_TEXT_PAGE', page: pn, message: `第 ${pn} 页没有可提取的文字（可能是扫描件）` });
      page.cleanup();
    }
    if (chars === 0) {
      throw new UserError('NO_TEXT', '这个 PDF 没有可提取的文字，可能是扫描件；无法转换为 Excel');
    }
    const out = uniquePath(outDir, fileBase(file), '.xlsx');
    await workbook.xlsx.writeFile(out);
    const size = (await fsp.stat(out)).size;
    return { ok: true, output: out, pageCount: pages.length, pages, mode, size, sheetCount: pages.length, warnings };
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('XLSX_EXPORT_FAILED', `PDF 转 Excel 失败：${msgOf(err)}`);
  } finally {
    await destroyTask(task);
  }
}

/* ------------------------------------------------------------------ */
/* 2. P03 PDF 转 PPT                                                   */
/* ------------------------------------------------------------------ */

export async function pdfToPpt(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 转 PPT 只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const dpi = clampDpi(opts.dpi, 150);
  await loadPdfLib(file, opts.password);
  let opened;
  try {
    opened = await openPdfjs(file, opts.password);
  } catch (err) {
    throw err instanceof UserError ? err : new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  const { pdf, task } = opened;
  try {
    const total = pdf.numPages;
    const pages = pageNumbers(opts.pages, total);
    const warnings = [];
    const pptx = new PptxGenJS();
    pptx.title = baseOf(file);
    pptx.author = '指间轻转';
    pptx.company = '指间轻转';
    pptx.layout = 'LAYOUT_16x9';

    const firstPage = await pdf.getPage(pages[0]);
    const firstVp = firstPage.getViewport({ scale: 1 });
    let slideW = firstVp.width / 72;
    let slideH = firstVp.height / 72;
    // PowerPoint 页面限制：宽高 1–56 英寸（如页面极小/极大，等比缩放版式，页面内容比例不变）
    let factor = 1;
    if (Math.min(slideW, slideH) < 1) factor = 1 / Math.min(slideW, slideH);
    if (Math.max(slideW, slideH) * factor > 56) factor = 56 / Math.max(slideW, slideH);
    if (factor !== 1) {
      slideW *= factor;
      slideH *= factor;
      warnings.push({ code: 'SLIDE_SIZE_ADJUSTED', message: `页面尺寸超出 PPT 常规范围，版式已等比缩放到 ${slideW.toFixed(2)}×${slideH.toFixed(2)} 英寸` });
    }
    const layoutName = 'ZHIJIAN_PDF_PAGE';
    pptx.defineLayout({ name: layoutName, width: slideW, height: slideH });
    pptx.layout = layoutName;

    for (let i = 0; i < pages.length; i++) {
      checkCancelled(opts);
      const pn = pages[i];
      opts.onProgress?.({ current: i + 1, total: pages.length, label: `渲染第 ${pn} 页` });
      const page = await pdf.getPage(pn);
      const vp1 = page.getViewport({ scale: 1 });
      const pwIn = vp1.width / 72;
      const phIn = vp1.height / 72;
      const vp = page.getViewport({ scale: dpi / 72 });
      const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
      const png = canvas.toBuffer('image/png');
      const slide = pptx.addSlide();
      const fit = Math.min(slideW / pwIn, slideH / phIn);
      const w = pwIn * fit;
      const h = phIn * fit;
      if (Math.abs(pwIn - firstVp.width / 72) > 0.5 || Math.abs(phIn - firstVp.height / 72) > 0.5) {
        warnings.push({ code: 'MIXED_PAGE_SIZE', page: pn, message: `第 ${pn} 页尺寸与第一页不同，已等比缩放并居中放置` });
      }
      slide.addImage({ data: `image/png;base64,${png.toString('base64')}`, x: (slideW - w) / 2, y: (slideH - h) / 2, w, h });
      page.cleanup();
    }
    const out = uniquePath(outDir, fileBase(file), '.pptx');
    await pptx.writeFile({ fileName: out });
    const size = (await fsp.stat(out)).size;
    return { ok: true, output: out, pageCount: pages.length, pages, dpi, size, slideWidthIn: slideW, slideHeightIn: slideH, warnings };
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('PPTX_EXPORT_FAILED', `PDF 转 PPT 失败：${msgOf(err)}`);
  } finally {
    await destroyTask(task);
  }
}

/* ------------------------------------------------------------------ */
/* 3. P04 提取文字                                                     */
/* ------------------------------------------------------------------ */

export async function extractPdfText(file, opts = {}) {
  await assertFiles([file], isPdf, '提取 PDF 文字只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  await loadPdfLib(file, opts.password);
  let opened;
  try {
    opened = await openPdfjs(file, opts.password);
  } catch (err) {
    throw err instanceof UserError ? err : new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  const { pdf, task } = opened;
  try {
    const total = pdf.numPages;
    const pages = pageNumbers(opts.pages, total);
    // 目录选项是 merge（「连起来读更顺」，默认 true）；旧调用/测试用 pageBreaks。
    // pageBreaks 显式给出时以其为准；否则 merge:true → 不加页分隔，merge:false/缺省 → 保留页分隔。
    const withMarks = opts.pageBreaks !== undefined
      ? opts.pageBreaks !== false
      : opts.merge !== true;
    const parts = [];
    const warnings = [];
    let chars = 0;
    for (let i = 0; i < pages.length; i++) {
      checkCancelled(opts);
      const pn = pages[i];
      opts.onProgress?.({ current: i + 1, total: pages.length, label: `提取第 ${pn} 页` });
      const page = await pdf.getPage(pn);
      const tc = await page.getTextContent();
      const lines = pageLines(tc);
      const text = lines.map((l) => l.text).join('\n');
      chars += text.length;
      const header = withMarks ? `----- 第 ${pn} 页 -----` : '';
      parts.push([header, text].filter(Boolean).join('\n'));
      if (!text.trim()) warnings.push({ code: 'NO_TEXT_PAGE', page: pn, message: `第 ${pn} 页没有可提取的文字（可能是扫描件）` });
      page.cleanup();
    }
    if (chars === 0) {
      throw new UserError('NO_TEXT', '这个 PDF 没有可提取的文字，可能是扫描件；请尝试先转图片再做文字识别');
    }
    const body = parts.join('\n\n') + '\n';
    const out = uniquePath(outDir, fileBase(file), '.txt');
    await fsp.writeFile(out, body, 'utf8');
    return { ok: true, output: out, pageCount: pages.length, pages, chars, size: Buffer.byteLength(body, 'utf8'), warnings };
  } finally {
    await destroyTask(task);
  }
}

/* ------------------------------------------------------------------ */
/* 4. P05 提取图片                                                     */
/* ------------------------------------------------------------------ */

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
          // objs.get 在未解析时会抛错，进入回调分支重试
          if (v) return finish(v);
        } catch {
          /* 继续走回调 */
        }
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
    for (let i = 0; i < n; i++) out[i] = data[i];
  } else if (kind === 2) {
    // RGB_24BPP
    const n = w * h;
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      out[i * 4] = data[j];
      out[i * 4 + 1] = data[j + 1];
      out[i * 4 + 2] = data[j + 2];
      out[i * 4 + 3] = 255;
    }
  } else if (kind === 1) {
    // GRAYSCALE_1BPP：1=白，0=黑
    const rowBytes = (w + 7) >> 3;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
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

/** 整页渲染为 PNG（按 dpi，长边上限 9000px）。 */
async function renderPdfPageToPng(page, dpi) {
  const vp1 = page.getViewport({ scale: 1 });
  let scale = dpi / 72;
  const maxDim = 9000;
  if (Math.max(vp1.width, vp1.height) * scale > maxDim) scale = maxDim / Math.max(vp1.width, vp1.height);
  const vp = page.getViewport({ scale });
  const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
  return { png: canvas.toBuffer('image/png'), width: canvas.width, height: canvas.height };
}

export async function extractPdfImages(file, opts = {}) {
  await assertFiles([file], isPdf, '提取 PDF 图片只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  await loadPdfLib(file, opts.password);
  let opened;
  try {
    opened = await openPdfjs(file, opts.password);
  } catch (err) {
    throw err instanceof UserError ? err : new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  const { pdf, task } = opened;
  const renderDpi = clampDpi(opts.dpi, 150);
  // 目录开关 pageRenders（整页截图，不提取内嵌图）；兼容旧命名 forcePageRender。
  const pageRenders = opts.pageRenders === true || opts.forcePageRender === true;
  const warnings = [];
  const items = [];
  let embeddedCount = 0;
  let renderedCount = 0;
  let folder = null;
  try {
    const total = pdf.numPages;
    const pages = pageNumbers(opts.pages, total);
    folder = uniqueDir(outDir, `${fileBase(file)}-images`);
    for (let pi = 0; pi < pages.length; pi++) {
      checkCancelled(opts);
      const pn = pages[pi];
      opts.onProgress?.({ current: pi + 1, total: pages.length, label: `提取第 ${pn} 页图片` });
      const page = await pdf.getPage(pn);
      try {
        if (pageRenders) {
          // 整页截图模式：跳过内嵌图收集，每页固定渲染一张整页图（page-N-img-1.png）。
          try {
            const r = await renderPdfPageToPng(page, renderDpi);
            const outPath = path.join(folder, `page-${pn}-img-1.png`);
            await fsp.writeFile(outPath, r.png);
            renderedCount += 1;
            items.push({ ok: true, page: pn, index: 1, output: outPath, width: r.width, height: r.height, size: r.png.length, source: 'page-render' });
          } catch (err) {
            warnings.push({ code: 'PAGE_RENDER_FAILED', page: pn, message: `第 ${pn} 页整页渲染失败：${msgOf(err)}` });
          }
          continue;
        }
        const ops = await page.getOperatorList();
        const fn = ops.fnArray || [];
        const args = ops.argsArray || [];
        const OPS = pdfjsLib.OPS;
        const imageJobs = [];
        const seenIds = new Set();
        for (let i = 0; i < fn.length; i++) {
          const op = fn[i];
          const a = args[i] || [];
          if (op === OPS.paintImageXObject || op === OPS.paintImageXObjectRepeat) {
            const id = a[0];
            if (typeof id !== 'string' || seenIds.has(id)) continue;
            seenIds.add(id);
            imageJobs.push({ source: 'xobject', id });
          } else if (op === OPS.paintInlineImageXObject) {
            imageJobs.push({ source: 'inline', obj: a[0] });
          }
        }
        let saved = 0;
        let index = 0;
        for (const job of imageJobs) {
          index += 1;
          try {
            let obj = job.obj;
            if (job.source === 'xobject') obj = await waitForPdfObject(page, job.id, 5000);
            if (!obj) throw new Error('无法读取内嵌图片对象（可能尚未解析完成）');
            const { png, width, height } = imageObjToPng(obj);
            const outPath = path.join(folder, `page-${pn}-img-${index}.png`);
            await fsp.writeFile(outPath, png);
            saved += 1;
            embeddedCount += 1;
            items.push({ ok: true, page: pn, index, output: outPath, width, height, size: png.length, source: 'embedded' });
          } catch (err) {
            warnings.push({ code: 'EMBEDDED_IMAGE_FAILED', page: pn, index, message: `第 ${pn} 页第 ${index} 张内嵌图片提取失败：${msgOf(err)}` });
          }
        }
        if (saved === 0) {
          // 兜底：按页渲染整页图片（不是内嵌原图，必须在 warnings 里说明）
          try {
            const r = await renderPdfPageToPng(page, renderDpi);
            const outPath = path.join(folder, `page-${pn}-img-1.png`);
            await fsp.writeFile(outPath, r.png);
            renderedCount += 1;
            items.push({ ok: true, page: pn, index: 1, output: outPath, width: r.width, height: r.height, size: r.png.length, source: 'page-render' });
            warnings.push({
              code: 'PAGE_RENDERED_NOT_EMBEDDED',
              page: pn,
              message: `第 ${pn} 页未能提取到内嵌原图，已按整页渲染为图片（page-render，不是内嵌原图）`,
            });
          } catch (err) {
            warnings.push({ code: 'PAGE_RENDER_FAILED', page: pn, message: `第 ${pn} 页整页渲染也失败：${msgOf(err)}` });
          }
        }
      } finally {
        try { page.cleanup(); } catch { /* ignore */ }
      }
    }
    if (!items.length) {
      throw new UserError('NO_IMAGES', '没有从 PDF 中提取到任何图片，整页渲染也失败了');
    }
    return {
      ok: true,
      folder,
      output: folder,
      items,
      embeddedCount,
      renderedCount,
      pageCount: pages.length,
      pages,
      warnings,
    };
  } finally {
    await destroyTask(task);
  }
}

/* ------------------------------------------------------------------ */
/* 5. P08 页面整理                                                     */
/* ------------------------------------------------------------------ */

function parseSequence(spec, total) {
  const rawItems = Array.isArray(spec) ? spec : String(spec).split(/[,，\s;；]+/).filter((s) => s !== '');
  const out = [];
  for (const item of rawItems) {
    if (item === null || item === undefined || item === '') continue;
    const s = typeof item === 'string' ? item.trim() : item;
    if (s === '') continue;
    if (typeof s === 'string' && /^\d+\s*[-~–—]\s*\d+$/.test(s)) {
      const [a, b] = s.split(/[-~–—]/).map((x) => parseInt(x.trim(), 10));
      if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b > total || a > b) {
        throw new UserError('INVALID_RANGE', `页面顺序中的范围无效：${s}（共 ${total} 页）`);
      }
      for (let p = a; p <= b; p++) out.push(p);
    } else if (typeof s === 'string' && !/^\d+$/.test(s)) {
      throw new UserError('INVALID_RANGE', `页面顺序中的项无法识别：${s}`);
    } else {
      const p = Number(s);
      if (!Number.isInteger(p) || p < 1 || p > total) throw new UserError('INVALID_RANGE', `页面顺序超出范围：${s}（共 ${total} 页）`);
      out.push(p);
    }
  }
  if (!out.length) throw new UserError('INVALID_RANGE', '页面顺序为空');
  return out;
}

function normalizeRotations(rotate, total) {
  const list = [];
  if (rotate === undefined || rotate === null || rotate === '') return list;
  // 目录的 rotate 是 number（0/90/180/270）：数字视为旋转全部页面；数组/对象照旧。
  if (typeof rotate === 'number' || (typeof rotate === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(rotate))) {
    const deg = Number(rotate);
    if (!Number.isFinite(deg) || deg === 0) return list;
    for (let page = 1; page <= total; page++) list.push({ page, deg });
    return list;
  }
  if (Array.isArray(rotate)) {
    for (const r of rotate) {
      if (!r || typeof r !== 'object') continue;
      list.push({ page: r.page, deg: r.deg ?? r.rotation ?? r.angle ?? 0 });
    }
  } else if (typeof rotate === 'object') {
    for (const [page, deg] of Object.entries(rotate)) list.push({ page, deg });
  }
  return list;
}

export async function organizePdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 页面整理只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const { doc } = await loadPdfLib(file, opts.password);
  const total = doc.getPageCount();
  const warnings = [];

  const deleted = new Set();
  if (opts.deletePages !== undefined && opts.deletePages !== null && String(opts.deletePages).trim() !== '') {
    const spec = Array.isArray(opts.deletePages) ? opts.deletePages.join(',') : String(opts.deletePages);
    for (const p of pageNumbers(spec, total)) deleted.add(p);
  }
  const remaining = [];
  for (let p = 1; p <= total; p++) if (!deleted.has(p)) remaining.push(p);
  if (!remaining.length) throw new UserError('PDF_EMPTY', '不能删除全部页面，至少保留一页');

  let order;
  const hasOrder = opts.order !== undefined && opts.order !== null && !(Array.isArray(opts.order) && opts.order.length === 0) && String(opts.order).trim() !== '';
  if (hasOrder) {
    const seq = parseSequence(opts.order, total);
    order = seq.filter((p) => !deleted.has(p));
    if (!order.length) throw new UserError('INVALID_RANGE', '指定的页面顺序里没有可保留的页面');
  } else {
    order = remaining;
  }

  const rotMap = new Map();
  for (const r of normalizeRotations(opts.rotate, total)) {
    const pn = Number(r.page);
    const deg = Number(r.deg);
    if (!Number.isInteger(pn) || pn < 1 || pn > total) throw new UserError('INVALID_RANGE', `旋转页码超出范围：${r.page}（共 ${total} 页）`);
    if (!Number.isFinite(deg) || deg % 90 !== 0) throw new UserError('INVALID_ROTATION', `旋转角度必须是 90 的倍数：${r.deg}`);
    rotMap.set(pn, (rotMap.get(pn) || 0) + deg);
  }

  const outDoc = await PDFDocument.create();
  outDoc.setCreator('指间轻转');
  outDoc.setProducer('指间轻转');
  try {
    const title = doc.getTitle();
    if (title) outDoc.setTitle(title);
  } catch {
    /* ignore */
  }
  const copied = await outDoc.copyPages(doc, order.map((p) => p - 1));
  const rotated = [];
  copied.forEach((page, i) => {
    const src = order[i];
    const add = rotMap.get(src) || 0;
    if (add) {
      const cur = pageRotationDeg(page);
      page.setRotation(degrees((((cur + add) % 360) + 360) % 360));
    }
    outDoc.addPage(page);
  });
  for (const [page, deg] of rotMap.entries()) {
    if ((((deg % 360) + 360) % 360) !== 0 && order.includes(page)) rotated.push({ page, deg: (((deg % 360) + 360) % 360) });
  }

  const baseName = String(opts.filename || '').replace(/\.pdf$/i, '').trim();
  const outName = baseName ? safeName(baseName, 'organized') : `${fileBase(file)}-organized`;
  const out = uniquePath(outDir, outName, '.pdf');
  const outBytes = await outDoc.save({ useObjectStreams: true });
  await fsp.writeFile(out, outBytes);
  return {
    ok: true,
    output: out,
    pageCount: outDoc.getPageCount(),
    pages: order,
    size: outBytes.length,
    originalBytes: (await fsp.stat(file)).size,
    deleted: [...deleted],
    rotated,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* 6. P10 加密 PDF                                                     */
/* ------------------------------------------------------------------ */

function sanitizePermissions(p) {
  if (!p || typeof p !== 'object') return undefined;
  const out = {};
  const boolKeys = ['modifying', 'copying', 'annotating', 'fillingForms', 'contentAccessibility', 'documentAssembly'];
  for (const k of boolKeys) if (typeof p[k] === 'boolean') out[k] = p[k];
  if (out.contentAccessibility === undefined && typeof p.documentAccessibility === 'boolean') out.contentAccessibility = p.documentAccessibility;
  if (typeof p.printing === 'boolean') out.printing = p.printing;
  else if (p.printing === 'highResolution' || p.printing === 'lowResolution') out.printing = p.printing;
  return Object.keys(out).length ? out : undefined;
}

// Info 字典的六项元数据（Title/Author/Subject/Keywords/Creator/Producer）。
const PDF_INFO_FIELDS = [
  ['title', 'setTitle', 'getTitle'],
  ['author', 'setAuthor', 'getAuthor'],
  ['subject', 'setSubject', 'getSubject'],
  ['keywords', 'setKeywords', 'getKeywords'],
  ['creator', 'setCreator', 'getCreator'],
  ['producer', 'setProducer', 'getProducer'],
];

function snapshotPdfInfo(doc) {
  const snap = {};
  for (const [key, , getter] of PDF_INFO_FIELDS) {
    try {
      const v = doc[getter]();
      if (v !== undefined && v !== null) {
        snap[key] = key === 'keywords' ? (Array.isArray(v) ? v.slice() : String(v)) : String(v);
      }
    } catch {
      /* 该字段无法读取，不写入快照 */
    }
  }
  return snap;
}

function restorePdfInfo(doc, snap) {
  for (const [key, setter] of PDF_INFO_FIELDS) {
    if (!(key in snap)) continue;
    if (key === 'keywords') {
      // @cantoo/pdf-lib 的 setKeywords 只接受数组；getKeywords() 读回是空格连接的字符串。
      const raw = snap.keywords;
      const arr = Array.isArray(raw) ? raw.map(String) : String(raw).split(/\s+/).filter(Boolean);
      doc.setKeywords(arr);
    } else {
      doc[setter](String(snap[key]));
    }
  }
}

/**
 * @cantoo/pdf-lib 2.4.0 写加密文档时只加密流对象（PDFWriter.encrypt），不加密字符串对象，
 * 而带密码读取时 parser 会对所有对象（含 Info）的字符串按对象号解密 → Info 的 Title/Author 等
 * 在加密后读回为空/乱码（reviewer-2 A4 实测）。这里在 save 前用同一个 security 加密函数、
 * 按 Info 对象的 objectNumber/generation 对 Info 里的字符串逐项加密，使带密码的阅读器能还原原值。
 */
function encryptInfoStringsForWrite(doc) {
  const security = doc.context.security;
  const infoRef = doc.context.trailerInfo && doc.context.trailerInfo.Info;
  if (!security || !infoRef || typeof security.getEncryptFn !== 'function') return;
  let info;
  try {
    info = doc.context.lookup(infoRef);
  } catch {
    return;
  }
  if (!info || typeof info.keys !== 'function' || typeof info.lookup !== 'function') return;
  for (const key of info.keys()) {
    let value;
    try {
      value = info.lookup(key);
    } catch {
      continue;
    }
    if (!(value instanceof PDFHexString) && !(value instanceof PDFString)) continue;
    let plain;
    try {
      plain = typeof value.asBytes === 'function' ? value.asBytes() : PDFHexString.fromText(String(value)).asBytes();
    } catch {
      continue;
    }
    // 每个字符串单独取一次加密函数：AES 模式下每次生成新的随机 IV，避免多个字段复用同一 IV。
    const encryptFn = security.getEncryptFn(infoRef.objectNumber, infoRef.generationNumber);
    const encrypted = encryptFn(plain);
    info.set(key, PDFHexString.fromBytes(encrypted));
  }
}

export async function encryptPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 加密只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const userPassword = typeof opts.userPassword === 'string' ? opts.userPassword : '';
  const ownerPassword = typeof opts.ownerPassword === 'string' ? opts.ownerPassword : '';
  if (!userPassword && !ownerPassword) throw new UserError('PASSWORD_REQUIRED', '请设置用户密码或所有者密码');
  const { doc } = await loadPdfLib(file, opts.password);
  // 加密前捕获六项元数据：doc.encrypt 后重新写回，再手动加密 Info 字符串（见 helper），最后带密码自检读回。
  const infoSnapshot = snapshotPdfInfo(doc);
  const permissions = sanitizePermissions(opts.permissions);
  const encryptOptions = {};
  if (userPassword) encryptOptions.userPassword = userPassword;
  if (ownerPassword) encryptOptions.ownerPassword = ownerPassword;
  if (permissions) encryptOptions.permissions = permissions;
  doc.encrypt(encryptOptions);
  restorePdfInfo(doc, infoSnapshot);
  encryptInfoStringsForWrite(doc);
  const outBytes = await doc.save({ useObjectStreams: false });
  // 自检：用设置的密码必须能打开，且六项元数据读回与加密前一致；有用户密码时不带密码不能打开
  try {
    const check = await PDFDocument.load(outBytes, { updateMetadata: false, password: userPassword || ownerPassword });
    for (const [key, , getter] of PDF_INFO_FIELDS) {
      if (!(key in infoSnapshot)) continue;
      const gotRaw = check[getter]();
      const got = gotRaw === undefined || gotRaw === null ? '' : String(gotRaw);
      if (got !== String(infoSnapshot[key])) {
        throw new Error(`metadata ${key} mismatch`);
      }
    }
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('ENCRYPT_FAILED', '加密后的 PDF 无法用设置的密码打开或元数据校验失败，已终止输出');
  }
  if (userPassword) {
    let openedWithout = false;
    try {
      await PDFDocument.load(outBytes, { updateMetadata: false });
      openedWithout = true;
    } catch {
      openedWithout = false;
    }
    if (openedWithout) throw new UserError('ENCRYPT_FAILED', '加密校验失败：输出文件仍可在无密码时打开');
  }
  const out = uniquePath(outDir, `${fileBase(file)}-encrypted`, '.pdf');
  await fsp.writeFile(out, outBytes);
  return {
    ok: true,
    output: out,
    size: outBytes.length,
    pageCount: doc.getPageCount(),
    encrypted: true,
    hasUserPassword: Boolean(userPassword),
    hasOwnerPassword: Boolean(ownerPassword),
    permissions: permissions || null,
  };
}

/* ------------------------------------------------------------------ */
/* 7. P11 解除密码与限制                                               */
/* ------------------------------------------------------------------ */

export async function removePdfPassword(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 解除密码只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const password = typeof opts.password === 'string' ? opts.password : '';
  const bytes = await fsp.readFile(file);
  // 先判断原文件是否加密（不带 password 加载，被拒绝即说明有加密字典）
  let wasEncrypted = false;
  try {
    await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (err) {
    const m = msgOf(err);
    if (isEncryptedError(err, m) || isPasswordError(m)) wasEncrypted = true;
    else throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  // 用（可为空的）密码打开；空密码失败/密码错误 → BAD_PASSWORD
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false, password });
  } catch (err) {
    const m = msgOf(err);
    if (isPasswordError(m)) throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，或这个 PDF 需要打开密码，请检查后重试');
    if (isEncryptedError(err, m)) throw new UserError('BAD_PASSWORD', '这个 PDF 需要打开密码，请检查后重试');
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
  if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
  // 保存为无加密副本（新文档没有加密字典，权限限制随加密字典一并移除）
  const outBytes = await doc.save({ useObjectStreams: true });
  let verify;
  try {
    verify = await PDFDocument.load(outBytes, { updateMetadata: false });
  } catch {
    throw new UserError('DECRYPT_FAILED', '解除保护后的 PDF 无法重新打开，已终止输出');
  }
  const out = uniquePath(outDir, `${fileBase(file)}-unlocked`, '.pdf');
  await fsp.writeFile(out, outBytes);
  return { ok: true, output: out, size: outBytes.length, pageCount: verify.getPageCount(), wasEncrypted };
}

/* ------------------------------------------------------------------ */
/* 8. P12 加水印                                                       */
/* ------------------------------------------------------------------ */

function normalizeSignatureSpec(opts) {
  const raw = opts.signatureImage ?? opts.signature ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  let spec;
  if (typeof raw === 'string') spec = { path: raw };
  else if (typeof raw === 'object') {
    spec = {
      path: raw.path ?? raw.imagePath ?? raw.file ?? raw.src ?? '',
      page: raw.page,
      x: raw.x,
      y: raw.y,
      w: raw.w ?? raw.width,
      h: raw.h ?? raw.height,
    };
  } else return null;
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');
  return {
    path: String(spec.path || ''),
    page: Math.trunc(toNumberOr(pick(spec.page, opts.signaturePage), 1)),
    x: toNumberOr(pick(spec.x, opts.signatureX), 0.62),
    y: toNumberOr(pick(spec.y, opts.signatureY), 0.78),
    w: toNumberOr(pick(spec.w, opts.signatureW), 0.25),
    h: spec.h !== undefined && spec.h !== null && spec.h !== '' ? toNumberOr(spec.h, null) : pick(opts.signatureH) !== undefined ? toNumberOr(opts.signatureH, null) : null,
  };
}

export async function watermarkPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 加水印只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const { doc } = await loadPdfLib(file, opts.password);
  const total = doc.getPageCount();
  const pages = pageNumbers(opts.pages, total);
  const warnings = [];
  const hasImage = Boolean(opts.imagePath);
  const text = opts.text === undefined || opts.text === null ? (hasImage ? '' : '水印') : String(opts.text).replace(/\r?\n/g, ' ');
  if (!hasImage && !text.trim()) throw new UserError('INVALID_INPUT', '缺少水印内容：请提供 text 或 imagePath');

  // 字体（按需嵌入一次）
  let textFont = null;
  let fontName = null;
  if (text && text.trim()) {
    if (needsUnicodeFont(text)) {
      const r = await embedUnicodeFont(doc);
      if (!r) throw new UserError('FONT_MISSING', '未找到可显示中文的系统字体，无法添加中文水印');
      textFont = r.font;
      fontName = r.path;
    } else {
      textFont = await doc.embedFont(StandardFonts.Helvetica);
      fontName = 'Helvetica';
    }
  }

  // 图片水印（可选）：预先嵌入一次
  let image = null;
  if (hasImage) {
    let bytes;
    try {
      bytes = await fsp.readFile(String(opts.imagePath));
    } catch {
      throw new UserError('FILE_NOT_FOUND', `找不到水印图片：${opts.imagePath}`);
    }
    image = await embedImageBytes(doc, bytes, '水印图片');
  }

  const position = String(opts.position || 'center').toLowerCase();
  const tile = position === 'tile';
  const fontSize = Number.isFinite(Number(opts.fontSize)) && Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 48;
  const opacity = opts.opacity === undefined || opts.opacity === null || opts.opacity === '' ? 0.16 : clamp01(opts.opacity, 0.16);
  const color = parseColor(opts.color, '#808080');
  const defaultAngle = opts.imagePath && !text ? 0 : tile || position === 'center' ? -30 : 0;
  const angle = opts.rotation === undefined || opts.rotation === null || opts.rotation === '' ? defaultAngle : toNumberOr(opts.rotation, defaultAngle);

  for (let i = 0; i < pages.length; i++) {
    checkCancelled(opts);
    const pn = pages[i];
    opts.onProgress?.({ current: i + 1, total: pages.length, label: `给第 ${pn} 页加水印` });
    const page = doc.getPage(pn - 1);
    const vs = visualSize(page);
    const margin = Number.isFinite(Number(opts.margin)) ? Math.max(0, Number(opts.margin)) : Math.min(vs.width, vs.height) * 0.06;
    const { v: vAlign, h: hAlign } = gridPosition(position, 'center');

    if (image) {
      const aspect = image.width / image.height || 1;
      let drawW = Number.isFinite(Number(opts.imageWidth)) && Number(opts.imageWidth) > 0 ? Number(opts.imageWidth) : null;
      let drawH = Number.isFinite(Number(opts.imageHeight)) && Number(opts.imageHeight) > 0 ? Number(opts.imageHeight) : null;
      if (!drawW && !drawH) drawW = vs.width * 0.35;
      if (!drawW) drawW = drawH * aspect;
      if (!drawH) drawH = drawW / aspect;
      const rad = (angle * Math.PI) / 180;
      const hw = (Math.abs(Math.cos(rad)) * drawW + Math.abs(Math.sin(rad)) * drawH) / 2;
      const hh = (Math.abs(Math.sin(rad)) * drawW + Math.abs(Math.cos(rad)) * drawH) / 2;
      if (tile) {
        const centers = tileCenters(vs, drawW, drawH, angle, drawW * 0.4, drawH * 0.6, 150);
        for (const c of centers) {
          const anchor = rotatedBoxAnchor(c.cx, c.cy, drawW, drawH, angle);
          drawVisualImage(page, image, { anchorVx: anchor.x, anchorVy: anchor.y, width: drawW, height: drawH, angle, opacity });
        }
      } else {
        let cx = hAlign === 'left' ? margin + hw : hAlign === 'right' ? vs.width - margin - hw : vs.width / 2;
        let cy = vAlign === 'top' ? vs.height - margin - hh : vAlign === 'bottom' ? margin + hh : vs.height / 2;
        const anchor = rotatedBoxAnchor(cx, cy, drawW, drawH, angle);
        drawVisualImage(page, image, { anchorVx: anchor.x, anchorVy: anchor.y, width: drawW, height: drawH, angle, opacity });
      }
    }

    if (text && text.trim() && textFont) {
      const tw = textFont.widthOfTextAtSize(text, fontSize);
      const th = textBoxHeight(textFont, fontSize);
      if (tile) {
        const centers = tileCenters(vs, tw, th, angle, fontSize * 1.6, fontSize * 2.4, 400);
        for (const c of centers) {
          drawCenteredVisualText(page, { text, font: textFont, size: fontSize, color, opacity, cx: c.cx, cy: c.cy, angle });
        }
      } else {
        const rad = (angle * Math.PI) / 180;
        const hw = (Math.abs(Math.cos(rad)) * tw + Math.abs(Math.sin(rad)) * th) / 2;
        const hh = (Math.abs(Math.sin(rad)) * tw + Math.abs(Math.cos(rad)) * th) / 2;
        let cx = hAlign === 'left' ? margin + hw : hAlign === 'right' ? vs.width - margin - hw : vs.width / 2;
        let cy = vAlign === 'top' ? vs.height - margin - hh : vAlign === 'bottom' ? margin + hh : vs.height / 2;
        if (position === 'center' || position === '') {
          cx = vs.width / 2;
          cy = vs.height / 2;
        }
        drawCenteredVisualText(page, { text, font: textFont, size: fontSize, color, opacity, cx, cy, angle });
      }
    }
  }

  const out = uniquePath(outDir, `${fileBase(file)}-watermarked`, '.pdf');
  const outBytes = await doc.save({ useObjectStreams: true });
  await fsp.writeFile(out, outBytes);
  return { ok: true, output: out, size: outBytes.length, pageCount: pages.length, pages, font: fontName, warnings };
}

/* ------------------------------------------------------------------ */
/* 9. P13 加页码                                                       */
/* ------------------------------------------------------------------ */

export function formatPageLabel(format, n, total) {
  const f = String(format || 'n');
  if (f === 'n') return String(n);
  if (f === 'n/N') return `${n}/${total}`;
  // 目录（tool-catalog.mjs）的样式值：zh → 「第 N 页」，en → 「Page N of M」。
  if (f === 'zh') return `第 ${n} 页`;
  // zhN：第二轮新增「第 N 页 / 共 M 页」（A4/D4 场景），其余格式不变。
  if (f === 'zhN') return `第 ${n} 页 / 共 ${total} 页`;
  if (f === 'en') return `Page ${n} of ${total}`;
  if (f === '第n页') return `第${n}页`;
  if (f.toLowerCase() === 'page n') return `Page ${n}`;
  return f
    .replace(/\{n\}/g, String(n))
    .replace(/\{N\}/g, String(total))
    .replace(/第n页/g, `第${n}页`)
    .replace(/第N页/g, `第${total}页`)
    .replace(/n\/N/g, `${n}/${total}`)
    .replace(/Page n/g, `Page ${n}`);
}

export async function addPageNumbers(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 加页码只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const { doc } = await loadPdfLib(file, opts.password);
  const total = doc.getPageCount();
  const pages = pageNumbers(opts.pages, total);
  const start = Number.isFinite(Number(opts.start)) ? Math.trunc(Number(opts.start)) : 1;
  const format = String(opts.format || 'n');
  const position = String(opts.position || 'bottom-center');
  const margin = Number.isFinite(Number(opts.margin)) ? Math.max(0, Number(opts.margin)) : 24;
  const fontSize = Number.isFinite(Number(opts.fontSize)) && Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 10;
  const color = parseColor(opts.color, '#333333');
  const { v: vAlign, h: hAlign } = gridPosition(position, 'bottom-center');

  // 用实际文案探测是否需要 Unicode 字体（zh 样式含中文，旧 probe 只替换 n/N 会误用 Helvetica）。
  const probe = formatPageLabel(format, 1, 1);
  let font;
  let fontName;
  if (needsUnicodeFont(probe)) {
    // 校验所有实际会出现的页码文案（start 与页码范围会让数字与 probe 不同），缺字即 FONT_GLYPH_MISSING。
    const last = start + pages.length - 1;
    const needText = [
      probe,
      formatPageLabel(format, start, total),
      formatPageLabel(format, last, total),
      formatPageLabel(format, total, total),
    ].join('');
    const r = await embedUnicodeFont(doc, needText);
    if (!r) throw new UserError('FONT_MISSING', `未找到可显示中文的系统字体，无法按「${format}」格式添加页码`);
    font = r.font;
    fontName = r.path;
  } else {
    font = await doc.embedFont(StandardFonts.Helvetica);
    fontName = 'Helvetica';
  }

  const pagesDrawn = [];
  for (let idx = 0; idx < pages.length; idx++) {
    checkCancelled(opts);
    const pn = pages[idx];
    opts.onProgress?.({ current: idx + 1, total: pages.length, label: `给第 ${pn} 页加页码` });
    const page = doc.getPage(pn - 1);
    const vs = visualSize(page);
    const label = formatPageLabel(format, start + idx, total);
    const tw = font.widthOfTextAtSize(label, fontSize);
    const th = textBoxHeight(font, fontSize);
    const cx = hAlign === 'left' ? margin + tw / 2 : hAlign === 'right' ? vs.width - margin - tw / 2 : vs.width / 2;
    const cy = vAlign === 'top' ? vs.height - margin - th / 2 : vAlign === 'bottom' ? margin + th / 2 : vs.height / 2;
    drawCenteredVisualText(page, { text: label, font, size: fontSize, color, opacity: 1, cx, cy, angle: 0 });
    pagesDrawn.push(pn);
  }

  const outBytes = await doc.save({ useObjectStreams: true });
  const out = uniquePath(outDir, `${fileBase(file)}-numbered`, '.pdf');
  await fsp.writeFile(out, outBytes);
  return {
    ok: true,
    output: out,
    size: outBytes.length,
    pageCount: pages.length,
    totalPages: total,
    pagesDrawn,
    fontSize,
    start,
    format,
    font: fontName,
    warnings: [],
  };
}

/* ------------------------------------------------------------------ */
/* 10. P14 编辑文件信息                                                */
/* ------------------------------------------------------------------ */

export async function editPdfMetadata(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 编辑文件信息只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const sourceBytes = await fsp.readFile(file);
  // 加密源探测（不带密码 load）：仅用于在输出未加密时给出明确警告，不改变加载/密码校验流程。
  let sourceEncrypted = false;
  try {
    await PDFDocument.load(sourceBytes, { updateMetadata: false });
  } catch (err) {
    const m = msgOf(err);
    if (isEncryptedError(err, m) || isPasswordError(m)) sourceEncrypted = true;
  }
  const { doc } = await loadPdfLib(file, opts.password);
  const setters = [
    ['title', 'setTitle', 'getTitle'],
    ['author', 'setAuthor', 'getAuthor'],
    ['subject', 'setSubject', 'getSubject'],
    ['keywords', 'setKeywords', 'getKeywords'],
    ['creator', 'setCreator', 'getCreator'],
    ['producer', 'setProducer', 'getProducer'],
  ];
  const clearAll = opts.clearAll === true || opts.clearAll === 1 || opts.clearAll === 'true' || opts.clearAll === '1';
  if (clearAll) {
    // clearAll：先清空六项元数据（含 creator/producer），再写入传入值。
    doc.setTitle('');
    doc.setAuthor('');
    doc.setSubject('');
    doc.setKeywords([]);
    doc.setCreator('');
    doc.setProducer('');
  }
  const applied = {};
  for (const [key, setter] of setters) {
    if (opts[key] === undefined || opts[key] === null) continue;
    let value = opts[key];
    if (key === 'keywords') {
      // @cantoo/pdf-lib 2.4 的 setKeywords 只接受数组（内部用空格连接）；标准 pdf-lib 接受字符串。
      // 这里统一归一化成数组，读回时 getKeywords() 得到空格分隔的字符串。
      const arr = Array.isArray(value)
        ? value.map(String)
        : String(value).split(',').map((s) => s.trim()).filter((s) => s !== '');
      doc.setKeywords(arr);
      applied.keywords = arr.join(' ');
      continue;
    }
    if (Array.isArray(value)) value = value.join(', ');
    value = String(value);
    doc[setter](value);
    applied[key] = value;
  }
  // 编辑元数据时总是同步清除 XMP：删除 Catalog /Metadata 引用及其间接对象，
  // 避免 XMP 里残留旧的 Administrator / 电脑名（A4 场景的 Word 导出同时带 Info 与 XMP）。
  let xmpCleared = false;
  try {
    const metaRef = doc.catalog.get(PDFName.of('Metadata'));
    if (metaRef !== undefined && metaRef !== null) {
      doc.catalog.delete(PDFName.of('Metadata'));
      if (typeof doc.context.delete === 'function' && metaRef && typeof metaRef === 'object' && 'objectNumber' in metaRef) {
        doc.context.delete(metaRef);
      }
      xmpCleared = true;
    }
  } catch {
    /* 删除 XMP 失败时仍完成 Info 写入；xmpCleared 返回 false 供上层判断 */
  }
  const warnings = [];
  if (sourceEncrypted) {
    warnings.push({
      code: 'OUTPUT_NOT_ENCRYPTED',
      message: '源 PDF 受密码或加密保护，本次编辑后的输出未加密；如需继续保护，请对输出重新设置打开密码',
    });
  }
  const outBytes = await doc.save({ useObjectStreams: true, updateMetadata: false });
  const out = uniquePath(outDir, `${fileBase(file)}-metadata`, '.pdf');
  await fsp.writeFile(out, outBytes);
  const metadata = {};
  for (const [key, , getter] of setters) {
    try {
      const v = doc[getter]();
      metadata[key] = v === undefined || v === null ? '' : String(v);
    } catch {
      metadata[key] = '';
    }
  }
  return { ok: true, output: out, size: outBytes.length, metadata, applied, clearAll, xmpCleared, warnings };
}

/* ------------------------------------------------------------------ */
/* 11. P15 修复 PDF                                                    */
/* ------------------------------------------------------------------ */

export async function repairPdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 修复只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const bytes = await fsp.readFile(file);
  const warnings = [];
  let attempts = 0;
  let doc = null;
  const tryLoad = async (extra) => {
    attempts += 1;
    return PDFDocument.load(bytes, { updateMetadata: false, ...extra });
  };
  const password = typeof opts.password === 'string' && opts.password.length ? opts.password : undefined;
  const pw = password !== undefined ? { password } : {};
  try {
    doc = await tryLoad(pw);
  } catch (e1) {
    const m1 = msgOf(e1);
    if (/Password incorrect|incorrect password/i.test(m1)) throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
    if (/NEEDS PASSWORD/i.test(m1) || isEncryptedError(e1, m1)) throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    try {
      doc = await tryLoad({ ...pw, throwOnInvalidObject: false, warnOnInvalidObjects: false });
      warnings.push({ code: 'REPAIR_TOLERANT', message: '常规解析失败，已用容错模式重新解析' });
    } catch (e2) {
      const m2 = msgOf(e2);
      if (/Password incorrect|incorrect password/i.test(m2)) throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      if (/NEEDS PASSWORD/i.test(m2) || isEncryptedError(e2, m2)) throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
      throw new UserError('PDF_CORRUPT', `无法修复这个 PDF：${path.basename(file)}`);
    }
  }
  const pageCount = doc.getPageCount();
  if (pageCount === 0) throw new UserError('PDF_CORRUPT', `无法修复这个 PDF：${path.basename(file)}（没有可用页面）`);
  let outBytes;
  try {
    // 用传统交叉引用表重写，最大化兼容性
    outBytes = await doc.save({ useObjectStreams: false, updateFieldAppearances: false });
  } catch {
    throw new UserError('PDF_CORRUPT', `PDF 重写失败：${path.basename(file)}`);
  }
  let check;
  try {
    check = await PDFDocument.load(outBytes, { updateMetadata: false });
  } catch {
    throw new UserError('PDF_CORRUPT', `修复后的 PDF 校验失败：${path.basename(file)}`);
  }
  if (check.getPageCount() !== pageCount) throw new UserError('PDF_CORRUPT', `修复后的 PDF 页数不一致：${path.basename(file)}`);
  const out = uniquePath(outDir, `${fileBase(file)}-repaired`, '.pdf');
  await fsp.writeFile(out, outBytes);
  if (opts.password) warnings.push({ code: 'DECRYPTED_OUTPUT', message: '输入文件带打开密码，修复后的副本未加密' });
  return {
    ok: true,
    output: out,
    size: outBytes.length,
    pageCount,
    originalBytes: bytes.length,
    attempts,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* 12. 读取 PDF 表单字段                                               */
/* ------------------------------------------------------------------ */

function fieldTypeName(field) {
  if (field instanceof PDFTextField) return 'text';
  if (field instanceof PDFCheckBox) return 'checkbox';
  if (field instanceof PDFDropdown) return 'dropdown';
  if (field instanceof PDFRadioGroup) return 'radio';
  if (field instanceof PDFOptionList) return 'optionlist';
  if (field instanceof PDFButton) return 'button';
  if (field instanceof PDFSignature) return 'signature';
  return 'unknown';
}

// 选项型字段（下拉/单选/列表）校验：值必须是字段已有选项之一，否则报 INVALID_VALUE。
function assertOptionValues(field, name, values) {
  const options = safeCall(() => field.getOptions(), []) || [];
  const allowed = new Set(options.map((o) => String(o)));
  const bad = values.filter((v) => !allowed.has(String(v)));
  if (bad.length) {
    throw new UserError(
      'INVALID_VALUE',
      `字段 ${name} 的选项无效：${bad.join('、')}（可选：${[...allowed].join('、') || '无'}）`,
    );
  }
}

function safeCall(fn, fallback) {
  try {
    const v = fn();
    return v === undefined ? fallback : v;
  } catch {
    return fallback;
  }
}

function hasXfaForm(doc) {
  try {
    const acro = doc.catalog.lookup(PDFName.of('AcroForm'));
    if (!acro || typeof acro.get !== 'function') return false;
    const xfa = acro.get(PDFName.of('XFA'));
    if (!xfa) return false;
    // @cantoo/pdf-lib 导出的 PDFNull 是单例对象而不是类，不能直接 instanceof（会抛错被误吞）。
    if (xfa === PDFNull || (xfa.constructor && xfa.constructor.name === 'PDFNull')) return false;
    return String(xfa) !== 'null';
  } catch {
    return false;
  }
}

export async function listPdfFormFields(file, opts = {}) {
  await assertFiles([file], isPdf, '读取 PDF 表单只能处理 .pdf 文件');
  const { doc } = await loadPdfLib(file, opts.password);
  if (hasXfaForm(doc)) {
    return { ok: false, error: { code: 'XFA_FORM', message: '该 PDF 使用 XFA 动态表单，暂不支持读取字段' } };
  }
  let form;
  try {
    form = doc.getForm();
  } catch {
    return { ok: true, fields: [], count: 0 };
  }
  let rawFields = [];
  try {
    rawFields = form.getFields() || [];
  } catch {
    rawFields = [];
  }
  const fields = [];
  for (const field of rawFields) {
    const type = fieldTypeName(field);
    const name = safeCall(() => field.getName(), '');
    const item = { name, type, value: '' };
    if (type === 'text') {
      item.value = safeCall(() => field.getText() ?? '', '');
    } else if (type === 'checkbox') {
      const checked = safeCall(() => field.isChecked(), false);
      item.checked = Boolean(checked);
      item.value = Boolean(checked);
    } else if (type === 'dropdown' || type === 'radio' || type === 'optionlist') {
      const options = safeCall(() => field.getOptions(), []) || [];
      item.options = options.map((o) => String(o));
      item.multiSelect = type === 'optionlist' ? Boolean(safeCall(() => field.isMultiselect?.(), false)) : type === 'dropdown' ? (item.options.length > 0 && Boolean(safeCall(() => field.isMultiselect?.(), false))) : false;
      const selected = safeCall(() => field.getSelected(), []) || [];
      if (type === 'optionlist') {
        item.value = selected.slice();
        item.selected = selected.slice();
      } else {
        item.value = selected.length ? String(selected[0]) : '';
        item.selected = selected.slice();
      }
    } else if (type === 'button' || type === 'signature') {
      item.value = '';
    }
    item.readOnly = Boolean(safeCall(() => field.isReadOnly(), false));
    fields.push(item);
  }
  return { ok: true, fields, count: fields.length };
}

/** 把 listPdfFormFields 的结果裁剪为综合方案 §3.3 锁定的 form-fields 形状（仅约定字段）。 */
export function toFormFieldsPayload(result) {
  const r = result && typeof result === 'object' ? result : {};
  if (r.ok === false) {
    const e = r.error && typeof r.error === 'object' ? r.error : {};
    return {
      ok: false,
      error: {
        code: String(e.code || 'FORM_FIELDS_FAILED'),
        message: String(e.message || '读取表单字段失败'),
      },
    };
  }
  const fields = [];
  for (const f of Array.isArray(r.fields) ? r.fields : []) {
    if (!f || typeof f !== 'object') continue;
    const item = {
      name: String(f.name ?? ''),
      type: String(f.type || 'unknown'),
      value: f.value === undefined ? '' : f.value,
      readOnly: Boolean(f.readOnly),
    };
    if (Array.isArray(f.options)) item.options = f.options.map((o) => String(o));
    if (f.checked !== undefined) item.checked = Boolean(f.checked);
    fields.push(item);
  }
  return { ok: true, fields, count: fields.length };
}

/**
 * P0-4 form-fields IPC 的只读入口：读字段并归一为锁定形状。
 * 无表单返回 { ok:true, fields:[], count:0 }；加密打不开 / XFA / 读取失败返回
 * { ok:false, error:{ code, message } }，不向 IPC 外层抛错。
 */
export async function readPdfFormFields(file, opts = {}) {
  try {
    const r = await listPdfFormFields(file, { password: opts.password });
    return toFormFieldsPayload(r);
  } catch (err) {
    const code = err instanceof UserError ? err.code : 'FORM_FIELDS_FAILED';
    const message = err && err.message ? String(err.message) : '读取表单字段失败';
    return { ok: false, error: { code: code || 'FORM_FIELDS_FAILED', message } };
  }
}

/* ------------------------------------------------------------------ */
/* 13. P16 填写表单                                                    */
/* ------------------------------------------------------------------ */

function normalizeFieldsInput(input) {
  if (input === undefined || input === null) return {};
  if (typeof input === 'string') {
    const obj = {};
    for (const line of input.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) throw new UserError('INVALID_INPUT', `表单字段格式应为「字段名=值」：${line}`);
      const name = line.slice(0, idx).trim();
      if (!name) throw new UserError('INVALID_INPUT', `表单字段名为空：${line}`);
      obj[name] = line.slice(idx + 1);
    }
    return obj;
  }
  if (Array.isArray(input)) {
    const obj = {};
    for (const item of input) {
      if (item && typeof item === 'object') {
        const name = item.name ?? item.field;
        if (name === undefined || name === null || name === '') throw new UserError('INVALID_INPUT', '字段项缺少 name');
        obj[String(name)] = item.value;
      } else {
        throw new UserError('INVALID_INPUT', 'fields 数组的每一项应为 {name, value}');
      }
    }
    return obj;
  }
  if (typeof input === 'object') return input;
  throw new UserError('INVALID_INPUT', 'fields 必须是对象、数组或「字段名=值」文本');
}

const TRUTHY_VALUES = new Set(['true', '1', 'yes', 'y', 'on', '是', '✓', '√', 'checked']);

export async function fillPdfForm(file, opts = {}) {
  await assertFiles([file], isPdf, '填写 PDF 表单只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const spec = normalizeFieldsInput(opts.fields);
  const entries = Object.entries(spec);
  if (!entries.length) throw new UserError('NO_FIELDS', '没有要填写的表单字段（fields 为空）');
  const { doc } = await loadPdfLib(file, opts.password);
  let form;
  try {
    form = doc.getForm();
  } catch {
    throw new UserError('NO_FIELDS', '这个 PDF 没有可填写的表单');
  }
  let allFields = [];
  try {
    allFields = form.getFields() || [];
  } catch {
    allFields = [];
  }
  if (!allFields.length) throw new UserError('NO_FIELDS', '这个 PDF 没有可填写的表单字段');
  const byName = new Map(allFields.map((f) => [f.getName(), f]));
  const warnings = [];
  const items = [];

  let helv = null;
  const getHelv = async () => {
    if (!helv) helv = await doc.embedFont(StandardFonts.Helvetica);
    return helv;
  };
  // 按文本校验字体字形覆盖并嵌入（字段的全部绘制路径共用）：
  // 有可嵌入且覆盖的候选 → 返回字体；候选都缺字 → 抛 FONT_GLYPH_MISSING（带缺失字符与字段名）；无字体 → FONT_MISSING。
  const ensureUniFor = async (text, fieldName) => {
    let r;
    try {
      r = await embedUnicodeFont(doc, text);
    } catch (err) {
      if (err instanceof UserError && err.code === 'FONT_GLYPH_MISSING') {
        throw new UserError('FONT_GLYPH_MISSING', `字段 ${fieldName} 无法填写：${err.message}`, err.detail);
      }
      throw err;
    }
    if (!r) throw new UserError('FONT_MISSING', `未找到可显示中文的系统字体，无法填写字段 ${fieldName}`);
    return r.font;
  };

  for (const [name, rawValue] of entries) {
    checkCancelled(opts);
    const item = { field: name, type: 'unknown', ok: true };
    items.push(item);
    try {
      let field = byName.get(name) || null;
      if (!field && typeof form.getFieldMaybe === 'function') {
        try {
          field = form.getFieldMaybe(name) || null;
        } catch {
          field = null;
        }
      }
      if (!field) throw new UserError('FIELD_NOT_FOUND', `找不到表单字段：${name}`);
      const type = fieldTypeName(field);
      item.type = type;
      if (safeCall(() => field.isReadOnly(), false)) throw new UserError('FIELD_READONLY', `字段是只读的：${name}`);

      if (field instanceof PDFTextField) {
        const value = rawValue === undefined || rawValue === null ? '' : Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue);
        // setText 只设值；外观在下方 updateAppearances(f) 时用我们选的字体绘制，两处都做覆盖校验（此处先校验，避免先写入缺字值）。
        if (needsUnicodeFont(value)) await ensureUniFor(value, name);
        field.setText(value);
      } else if (field instanceof PDFCheckBox) {
        const on = rawValue === true || rawValue === 1 || TRUTHY_VALUES.has(String(rawValue).trim().toLowerCase());
        if (on) field.check();
        else field.uncheck();
      } else if (field instanceof PDFDropdown) {
        const values = (Array.isArray(rawValue) ? rawValue : rawValue === undefined || rawValue === null || rawValue === '' ? [] : [rawValue]).map(String);
        if (!values.length) throw new UserError('INVALID_VALUE', `下拉字段 ${name} 需要至少一个选项值`);
        assertOptionValues(field, name, values);
        if (values.some((v) => needsUnicodeFont(v))) await ensureUniFor(values.join('\n'), name);
        if (Array.isArray(rawValue) || values.length > 1) field.select(values);
        else field.select(values[0]);
      } else if (field instanceof PDFRadioGroup) {
        const value = Array.isArray(rawValue) ? rawValue[0] : rawValue;
        if (value === undefined || value === null || value === '') throw new UserError('INVALID_VALUE', `单选字段 ${name} 需要一个选项值`);
        const v = String(value);
        assertOptionValues(field, name, [v]);
        if (needsUnicodeFont(v)) await ensureUniFor(v, name);
        field.select(v);
      } else if (field instanceof PDFOptionList) {
        const values = (Array.isArray(rawValue) ? rawValue : rawValue === undefined || rawValue === null || rawValue === '' ? [] : [rawValue]).map(String);
        if (!values.length) throw new UserError('INVALID_VALUE', `列表字段 ${name} 需要至少一个选项值`);
        assertOptionValues(field, name, values);
        if (values.some((v) => needsUnicodeFont(v))) await ensureUniFor(values.join('\n'), name);
        field.select(Array.isArray(rawValue) ? values : values[0]);
      } else if (field instanceof PDFButton) {
        throw new UserError('UNSUPPORTED_FIELD', `按钮字段不支持填写：${name}`);
      } else if (field instanceof PDFSignature) {
        throw new UserError('UNSUPPORTED_FIELD', `签名字段不支持填写：${name}`);
      } else {
        throw new UserError('UNSUPPORTED_FIELD', `不支持的字段类型：${name}（${type}）`);
      }
    } catch (err) {
      item.ok = false;
      item.code = err instanceof UserError ? err.code : 'FIELD_FAILED';
      item.error = msgOf(err);
    }
  }

  // 手动更新字段外观：文本/下拉/列表按内容选择嵌入字体（中文用 CJK 字体），复选框/单选框用 Helvetica。
  // 随后 save({ updateFieldAppearances: false })，避免 pdf-lib 用默认 Helvetica 覆盖中文外观。
  for (const field of allFields) {
    let needs = false;
    try {
      needs = field.needsAppearancesUpdate();
    } catch {
      needs = false;
    }
    if (!needs) continue;
    const fname = safeCall(() => field.getName(), '');
    const item = items.find((i) => i.field === fname);
    // 填写失败的字段（找不到/只读/缺字/非法值）不改写外观，避免旧外观或方框被误当成功结果。
    if (item && !item.ok) continue;
    try {
      const h = await getHelv();
      let f = h;
      if (field instanceof PDFTextField) {
        const txt = safeCall(() => field.getText(), '') || '';
        if (needsUnicodeFont(txt)) {
          f = await ensureUniFor(txt, fname);
        }
        field.updateAppearances(f);
      } else if (field instanceof PDFDropdown || field instanceof PDFOptionList) {
        const sel = (safeCall(() => field.getSelected(), []) || []).join('');
        if (needsUnicodeFont(sel)) {
          f = await ensureUniFor(sel, fname);
        }
        field.defaultUpdateAppearances(f);
      } else if (field instanceof PDFCheckBox || field instanceof PDFRadioGroup) {
        field.defaultUpdateAppearances(h);
      } else {
        if (typeof field.defaultUpdateAppearances === 'function') field.defaultUpdateAppearances(h);
      }
      form.markFieldAsClean(field.ref);
    } catch (err) {
      const code = err instanceof UserError ? err.code : 'APPEARANCE_FAILED';
      if (item) {
        item.ok = false;
        item.code = code;
        item.error = msgOf(err);
      } else {
        warnings.push({ code, field: fname, message: msgOf(err) });
      }
    }
  }

  const okCount = items.filter((i) => i.ok).length;
  if (okCount === 0) {
    const first = items.find((i) => !i.ok) || {};
    throw new UserError(first.code || 'FILL_FAILED', `表单填写失败：${first.error || '没有字段成功填写'}`);
  }

  let flattened = false;
  if (opts.flatten) {
    try {
      form.flatten({ updateFieldAppearances: false });
      flattened = true;
    } catch (err) {
      throw new UserError('FLATTEN_FAILED', `表单展平失败：${msgOf(err)}`);
    }
  }

  const outBytes = await doc.save({ updateFieldAppearances: false, useObjectStreams: true });
  const out = uniquePath(outDir, `${fileBase(file)}-filled`, '.pdf');
  await fsp.writeFile(out, outBytes);
  return {
    ok: true,
    output: out,
    size: outBytes.length,
    items,
    filledCount: okCount,
    failedCount: items.length - okCount,
    flattened,
    warnings,
  };
}

/* ------------------------------------------------------------------ */
/* 14. P17 批注与签名                                                  */
/* ------------------------------------------------------------------ */

function parseNoteLine(line) {
  const parts = String(line).split(',');
  if (parts.length < 4) return { __invalid: true, code: 'INVALID_NOTE', message: `批注格式应为「页,x,y,文字」：${line}` };
  return { page: parts[0].trim(), x: parts[1].trim(), y: parts[2].trim(), text: parts.slice(3).join(',') };
}

function normalizeNotesInput(input) {
  if (input === undefined || input === null || input === '') return [];
  if (typeof input === 'string') {
    const out = [];
    for (const line of input.split(/\r?\n/)) {
      if (!line.trim()) continue;
      out.push(parseNoteLine(line));
    }
    return out;
  }
  if (Array.isArray(input)) {
    return input.map((n) => (typeof n === 'string' ? parseNoteLine(n) : n || {}));
  }
  throw new UserError('INVALID_INPUT', 'notes 必须是数组，或每行「页,x,y,文字」的文本');
}

export async function annotatePdf(file, opts = {}) {
  await assertFiles([file], isPdf, 'PDF 批注与签名只能处理 .pdf 文件');
  const outDir = outDirOf(opts);
  const { doc } = await loadPdfLib(file, opts.password);
  const total = doc.getPageCount();
  const warnings = [];
  const items = [];

  let helv = null;
  const unicodeInfo = { tried: false, font: null, path: null };
  const getHelv = async () => {
    if (!helv) helv = await doc.embedFont(StandardFonts.Helvetica);
    return helv;
  };
  const getUni = async () => {
    if (!unicodeInfo.tried) {
      unicodeInfo.tried = true;
      const r = await embedUnicodeFont(doc);
      unicodeInfo.font = r ? r.font : null;
      unicodeInfo.path = r ? r.path : null;
    }
    return unicodeInfo.font;
  };

  // 高亮：坐标 0-1 归一化，左上原点（按页面视觉方向，旋转页自动换算）
  const highlights = Array.isArray(opts.highlights) ? opts.highlights : [];
  for (let i = 0; i < highlights.length; i++) {
    checkCancelled(opts);
    const h = highlights[i] || {};
    const item = { type: 'highlight', index: i, page: toNumberOr(h.page, 0), ok: true };
    items.push(item);
    try {
      const pn = Math.trunc(Number(h.page));
      if (!Number.isInteger(pn) || pn < 1 || pn > total) throw new UserError('INVALID_RANGE', `高亮 ${i + 1} 的页码超出范围：${h.page}（共 ${total} 页）`);
      const x = clamp01(h.x, NaN);
      const y = clamp01(h.y, NaN);
      const w = clamp01(h.w, NaN);
      const hh = clamp01(h.h, NaN);
      if (![x, y, w, hh].every(Number.isFinite) || x >= 1 || y >= 1 || w <= 0 || hh <= 0) {
        throw new UserError('INVALID_INPUT', `高亮 ${i + 1} 的坐标无效：x,y,w,h 需为 0-1 归一化（左上原点）`);
      }
      const page = doc.getPage(pn - 1);
      const vs = visualSize(page);
      const rw = Math.min(w, 1 - x) * vs.width;
      const rh = Math.min(hh, 1 - y) * vs.height;
      const vx = x * vs.width;
      const vy = vs.height - y * vs.height - rh;
      const u = visualToUser(page, vx, vy);
      const color = parseColor(h.color, '#ffe600');
      const opacity = h.opacity === undefined || h.opacity === null ? 0.35 : clamp01(h.opacity, 0.35);
      page.drawRectangle({ x: u.x, y: u.y, width: rw, height: rh, color, opacity, rotate: degrees(pageRotationDeg(page)) });
    } catch (err) {
      item.ok = false;
      item.code = err instanceof UserError ? err.code : 'HIGHLIGHT_FAILED';
      item.error = msgOf(err);
    }
  }

  // 文本批注：坐标 0-1 归一化，左上原点；x,y 为文字块左上角
  const notes = normalizeNotesInput(opts.notes);
  for (let i = 0; i < notes.length; i++) {
    checkCancelled(opts);
    const n = notes[i] || {};
    const item = { type: 'note', index: i, page: toNumberOr(n.page, 0), ok: true };
    items.push(item);
    try {
      if (n.__invalid) throw new UserError(n.code || 'INVALID_NOTE', n.message || '批注格式无法识别');
      const pn = Math.trunc(Number(n.page));
      if (!Number.isInteger(pn) || pn < 1 || pn > total) throw new UserError('INVALID_RANGE', `批注 ${i + 1} 的页码超出范围：${n.page}（共 ${total} 页）`);
      const nx = clamp01(n.x, NaN);
      const ny = clamp01(n.y, NaN);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) throw new UserError('INVALID_INPUT', `批注 ${i + 1} 的坐标无效：x,y 需为 0-1 归一化（左上原点）`);
      const text = String(n.text === undefined || n.text === null ? '' : n.text).replace(/\r\n/g, '\n');
      if (!text.trim()) throw new UserError('INVALID_INPUT', `批注 ${i + 1} 的文字为空`);
      const fontSize = Number.isFinite(Number(n.fontSize)) && Number(n.fontSize) > 0 ? Number(n.fontSize) : 11;
      let font;
      if (needsUnicodeFont(text)) {
        font = await getUni();
        if (!font) throw new UserError('FONT_MISSING', `未找到可显示中文的系统字体，无法绘制第 ${i + 1} 条批注`);
      } else {
        font = await getHelv();
      }
      const page = doc.getPage(pn - 1);
      const vs = visualSize(page);
      const margin = Math.min(12, vs.width * 0.05);
      const maxWidth = Math.max(40, vs.width - 2 * margin);
      const lines = wrapText(font, text, fontSize, maxWidth);
      const color = parseColor(n.color, '#8a2be2');
      const lineH = fontSize * 1.42;
      const topBaseline = vs.height - ny * vs.height - fontSize;
      for (let li = 0; li < lines.length; li++) {
        const baselineY = topBaseline - li * lineH;
        if (baselineY < 0) {
          warnings.push({ code: 'NOTE_TRUNCATED', page: pn, note: i + 1, message: `第 ${pn} 页第 ${i + 1} 条批注超出页面底部，部分文字未绘制` });
          break;
        }
        drawVisualText(page, { text: lines[li], font, size: fontSize, color, opacity: 1, anchorVx: nx * vs.width, anchorVy: baselineY, angle: 0 });
      }
    } catch (err) {
      item.ok = false;
      item.code = err instanceof UserError ? err.code : 'NOTE_FAILED';
      item.error = msgOf(err);
    }
  }

  // 签名图片
  const sig = normalizeSignatureSpec(opts);
  if (sig) {
    const item = { type: 'signature', index: 0, page: sig.page, ok: true };
    items.push(item);
    try {
      if (!sig.path) throw new UserError('INVALID_INPUT', '缺少签名图片路径 signatureImage');
      if (!Number.isInteger(sig.page) || sig.page < 1 || sig.page > total) throw new UserError('INVALID_RANGE', `签名页码超出范围：${sig.page}（共 ${total} 页）`);
      if (!(sig.x >= 0 && sig.x < 1 && sig.y >= 0 && sig.y < 1)) throw new UserError('INVALID_INPUT', '签名坐标 x,y 需为 0-1 归一化（左上原点）');
      if (!(sig.w > 0 && sig.w <= 1)) throw new UserError('INVALID_INPUT', '签名宽度 w 需为 0-1 的页宽比例');
      let bytes;
      try {
        bytes = await fsp.readFile(sig.path);
      } catch {
        throw new UserError('FILE_NOT_FOUND', `找不到签名图片：${sig.path}`);
      }
      const image = await embedImageBytes(doc, bytes, '签名图片');
      const page = doc.getPage(sig.page - 1);
      const vs = visualSize(page);
      const drawW = sig.w * vs.width;
      const aspect = image.height / image.width || 1;
      let drawH;
      if (sig.h !== null && sig.h !== undefined) {
        if (!(sig.h > 0 && sig.h <= 1)) throw new UserError('INVALID_INPUT', '签名高度 h 需为 0-1 的页高比例');
        drawH = sig.h * vs.height;
      } else {
        drawH = drawW * aspect;
      }
      let nx = sig.x;
      let ny = sig.y;
      if (nx * vs.width + drawW > vs.width) nx = Math.max(0, 1 - drawW / vs.width);
      if (ny * vs.height + drawH > vs.height) ny = Math.max(0, 1 - drawH / vs.height);
      const vx = nx * vs.width;
      const vy = vs.height - ny * vs.height - drawH;
      drawVisualImage(page, image, { anchorVx: vx, anchorVy: vy, width: drawW, height: drawH, angle: 0, opacity: 1 });
    } catch (err) {
      item.ok = false;
      item.code = err instanceof UserError ? err.code : 'SIGNATURE_FAILED';
      item.error = msgOf(err);
    }
  }

  const okCount = items.filter((i) => i.ok).length;
  if (okCount === 0) {
    const first = items.find((i) => !i.ok);
    if (!first) throw new UserError('INVALID_INPUT', '没有可绘制的批注、高亮或签名（highlights / notes / signatureImage 均为空）');
    throw new UserError(first.code || 'ANNOTATE_FAILED', `批注失败：${first.error || ''}`);
  }

  const outBytes = await doc.save({ useObjectStreams: true });
  const out = uniquePath(outDir, `${fileBase(file)}-annotated`, '.pdf');
  await fsp.writeFile(out, outBytes);
  return { ok: true, output: out, size: outBytes.length, pageCount: total, items, warnings };
}

export default {
  pdfToExcel,
  pdfToPpt,
  extractPdfText,
  extractPdfImages,
  organizePdf,
  encryptPdf,
  removePdfPassword,
  watermarkPdf,
  addPageNumbers,
  editPdfMetadata,
  repairPdf,
  listPdfFormFields,
  fillPdfForm,
  annotatePdf,
};
