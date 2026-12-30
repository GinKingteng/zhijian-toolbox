// 指间轻转 · P23 PDF 坐标套打（无表单框 PDF 按位置套打 / 邮件合并）+ 坐标网格辅助（pdf-stamp-batch）
// 依赖：@cantoo/pdf-lib、@pdf-lib/fontkit、exceljs、files.mjs。
//
// 场景：学校/单位只给排版好的 PDF（0 个 AcroForm 字段），没有能点进去的框。本模块按 mm 坐标把数据表的值
//       直接画进页面内容流（可搜索、非图片），每行数据生成一份 PDF；另提供 10mm/50mm 坐标网格帮助用户量坐标。
//
// 导出：
//   - stampPdfBatch(templateFile, dataFile, opts)：action='stamp'（默认）逐行套打；opts.action='grid' 时等价于 stampGrid。
//     也支持 2 参写法 stampPdfBatch(templateFile, { action:'grid', outDir })，由 main 按 action 统一调用。
//   - stampGrid(templateFile, opts)：输出 <outDir>/<模板基名>-坐标网格.pdf。
//
// layout（JSON 文本或对象）：{"fields":[{"column":"姓名","page":1,"x":20,"y":30,"size":14,"align":"left","maxWidth":30}]}
//   - x/y 单位 mm，原点为页面左上角；x 为文字锚点（left=左边界、center=水平中心、right=右边界），
//     y 为文字基线距页面顶部的距离；size 单位 pt（默认 12）；align 默认 left；page 从 1 起（默认 1）。
//   - maxWidth（mm，可选）：文字超出时缩小字号至放下，最小 6pt；仍超出时按 6pt 绘制并在该字段注明。
//
// 行为：
//   - 列不存在 → warnings + 该字段跳过；某行没有任何可画字段（列全缺或值全空）→ 该行失败 STAMP_NO_FIELDS。
//   - 空值 → 该字段不画（保持模板原样），记入 items[].skipped 与报告。
//   - 坐标越界 → 该行失败 STAMP_OUT_OF_PAGE，不留不完整 PDF，报告写明；全部行失败 → 写报告后抛首个错误。
//   - 字体：内嵌可显示中文的字体（参考 pdf-extra.mjs 的 NotoSansSC/系统候选，@pdf-lib/fontkit）；
//     缺字（U+20BB7 等）→ 该行失败 FONT_GLYPH_MISSING，不留不完整 PDF（与批量表单一致，不静默）。
//   - 输出目录 <outDir>/<模板基名>-套打/（uniqueDir）；文件名用 nameColumn（{列名} 多列模板 / 单列名；留空自动找
//     文件名/name/filename 列，否则 行N）。
//   - 输出 套打报告.txt：模板、数据表、匹配/缺失的列、每行结果、跳过的空字段、所用字体。
//   - 模板文件只读，绝不改写。加密模板通过 opts.password 打开；输出为已解密 PDF（与 pdf-extra 其它工具一致）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import fontkit from '@pdf-lib/fontkit';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, extOf, isPdf, safeName, uniqueDir, uniquePath } from './files.mjs';
import { decodeTextBuffer, detectInputDelimiter, parseDelimitedRows } from './table-tools.mjs';

const require = createRequire(import.meta.url);
// 注意：与 pdf-extra.mjs 一致必须用 CJS 构建的 @cantoo/pdf-lib（ESM 构建的 PNG 解码在 Electron/Node 下会报错）。
const pdfLib = require('@cantoo/pdf-lib');
const { PDFDocument, StandardFonts, rgb } = pdfLib;

const MM_TO_PT = 72 / 25.4;
const DATA_EXTS = new Set(['.csv', '.xlsx']);
const MIN_FONT_SIZE = 6;
const DEFAULT_FONT_SIZE = 12;
const MAX_FONT_SIZE = 400;
const DEFAULT_ALIGN = 'left';
const ALIGNS = ['left', 'center', 'right'];
// 文字相对基线的估算高度（中文正文按 0.8 上升 / 0.2 下降，只用于越界判断的余量）。
const ASCENT_RATIO = 0.8;
const BOUNDS_EPS = 0.75; // pt，边界容差

function msgOf(err) {
  return String((err && err.message) || err || '');
}

/* ------------------------------------------------------------------ */
/* 进度 / 取消                                                         */
/* ------------------------------------------------------------------ */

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

function emitProgress(opts, current, total, file, stage) {
  if (opts && typeof opts.onProgress === 'function') {
    try {
      opts.onProgress({ current, total, file, stage });
    } catch {
      /* 进度回调异常不影响主流程 */
    }
  }
}

/* ------------------------------------------------------------------ */
/* 数据表读取（与 pdf-forms-batch.mjs 同一套规则：第一张表、第一条非空行作表头）  */
/* ------------------------------------------------------------------ */

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatDateValue(d) {
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const h = d.getHours();
  const m = d.getMinutes();
  const s = d.getSeconds();
  if (h === 0 && m === 0 && s === 0) return date;
  return `${date} ${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}

/** exceljs 单元格值 → 文本（richText 连接、公式取缓存结果、超链接取显示文本、日期转 YYYY-MM-DD[ HH:mm:ss]）。 */
function cellToText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : formatDateValue(value);
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map((t) => (t && t.text !== undefined && t.text !== null ? String(t.text) : '')).join('');
    if ('formula' in value || 'sharedFormula' in value) return cellToText(value.result);
    if ('error' in value) return String(value.error);
    if ('hyperlink' in value) return value.text !== undefined && value.text !== null ? cellToText(value.text) : String(value.hyperlink || '');
    if ('text' in value) return cellToText(value.text);
  }
  return '';
}

/** 列名/字段名规范化：去空白（含全角空格）与下划线、小写。 */
function normName(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[\s_]+/g, '').toLowerCase();
}

/**
 * 读取数据表（.csv / .xlsx），返回 { columns:[{index,name}], rows:[{rowNumber, values:[]}], emptyHeaderCols:[列号] }。
 * 第一条非空行作表头；全空行跳过；数据行 values 统一为去首尾空白的字符串。
 */
async function readDataTable(dataFile) {
  const ext = extOf(dataFile);
  if (!DATA_EXTS.has(ext)) {
    throw new UserError('DATA_UNSUPPORTED', `套打的数据表只支持 .csv / .xlsx 文件：${path.basename(String(dataFile || ''))}`);
  }
  try {
    const st = await fsp.stat(dataFile);
    if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${dataFile}`);
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('FILE_NOT_FOUND', `找不到文件：${dataFile}`);
  }
  const rawRows = [];
  let maxCols = 0;
  if (ext === '.csv') {
    // CSV：读 Buffer → 编码探测（BOM → 严格 UTF-8 → UTF-16LE/BE → GB18030）→ 共用分隔文本解析器。
    // 解码出现 U+FFFD/无效字节直接报 DATA_ENCODING_UNSUPPORTED；引号未闭合报 CSV_UNTERMINATED_QUOTE。
    // 绝不把乱码套打进 PDF 或拼进文件名。
    let buf;
    try {
      buf = await fsp.readFile(dataFile);
    } catch (err) {
      throw new UserError('DATA_FILE_INVALID', `无法读取数据表「${path.basename(dataFile)}」：${msgOf(err)}`);
    }
    const decoded = decodeTextBuffer(buf);
    const delimiter = detectInputDelimiter(decoded.text, ext);
    for (const record of parseDelimitedRows(decoded.text, delimiter)) {
      // CSV 单元格全部按字符串处理（避免身份证号/长数字被转成 number 丢精度，也避免全空格被当成 0）。
      const values = record.cells.map((v) => cellToText(v).trim());
      if (!values.some((v) => v !== '')) continue; // 全空行跳过（rowNumber 仍为表内物理行号）
      maxCols = Math.max(maxCols, values.length);
      rawRows.push({ rowNumber: record.rowNumber, values });
    }
  } else {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.readFile(dataFile);
    } catch (err) {
      throw new UserError('DATA_FILE_INVALID', `无法读取数据表「${path.basename(dataFile)}」：${msgOf(err)}`);
    }
    const ws = wb.worksheets && wb.worksheets[0];
    if (!ws) throw new UserError('DATA_EMPTY', '数据表里没有任何工作表');
    ws.eachRow((row, rowNumber) => {
      const count = Math.max(Number(row.cellCount) || 0, Array.isArray(row.values) ? row.values.length - 1 : 0);
      const values = [];
      for (let c = 1; c <= count; c += 1) values.push(cellToText(row.getCell(c).value).trim());
      if (!values.some((v) => v !== '')) return; // 全空行跳过
      maxCols = Math.max(maxCols, values.length);
      rawRows.push({ rowNumber, values });
    });
  }
  if (!rawRows.length) throw new UserError('DATA_EMPTY', '数据表是空的');

  const header = rawRows[0];
  const headers = [];
  for (let c = 0; c < maxCols; c += 1) headers.push(header.values[c] === undefined ? '' : header.values[c]);
  const columns = [];
  const emptyHeaderCols = [];
  for (let i = 0; i < headers.length; i += 1) {
    if (headers[i]) {
      columns.push({ index: i, name: headers[i] });
    } else if (rawRows.slice(1).some((r) => (r.values[i] ?? '') !== '')) {
      emptyHeaderCols.push(i + 1); // 该列有数据但没有表头
    }
  }
  if (!columns.length) throw new UserError('DATA_EMPTY', '数据表第一行没有表头（列名）');

  const rows = rawRows.slice(1).map((r) => {
    const values = [];
    for (let i = 0; i < headers.length; i += 1) values.push(r.values[i] === undefined ? '' : r.values[i]);
    return { rowNumber: r.rowNumber, values };
  });
  if (!rows.length) throw new UserError('NO_DATA_ROWS', '数据表只有表头，没有可套打的数据行');

  return { columns, rows, emptyHeaderCols };
}

/* ------------------------------------------------------------------ */
/* 字体候选与嵌入（复制自 pdf-extra.mjs 的同一套逻辑，避免改动该文件）           */
/* ------------------------------------------------------------------ */

const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CJK_FONTS = [
  ...(process.resourcesPath ? [path.join(process.resourcesPath, 'resources', 'fonts', 'NotoSansSC-Regular.otf')] : []),
  path.resolve(HERE_DIR, '../../resources/fonts/NotoSansSC-Regular.otf'),
];
const CJK_FONT_CANDIDATES = [
  ...BUNDLED_CJK_FONTS,
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/Library/Fonts/Arial Unicode.ttf',
  // macOS 的 PingFang/STHeiti/Songti 在多数系统上是 TTC 集合（pdf-lib 无法嵌入，见下方 ttcf 过滤，会自动跳过）。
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
      // `this.font.createSubset is not a function` 失败。先看文件头 ttcf，直接跳过。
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

/** 文本里某个字体缺失的字符（按出现顺序去重；空白控制字符不参与检查）。 */
function missingGlyphsForText(parsed, text) {
  const missing = [];
  for (const ch of String(text == null ? '' : text)) {
    const cp = ch.codePointAt(0);
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x20) continue;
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

/**
 * 给文档嵌入一个能显示全部 text 字符的中文字体。成功返回 { font, path }。
 * 逐候选检查字形覆盖（hasGlyphForCodePoint），跳过缺字或无法嵌入（TTC 等）的候选；
 * 全都缺字 → 抛 UserError('FONT_GLYPH_MISSING') 并列出缺失字符；没有任何可用字体 → FONT_MISSING。
 * 绝不返回一个会印成方框的字体。
 */
async function embedUnicodeFont(doc, text) {
  const candidates = await getCjkFontFiles();
  if (!candidates.length) {
    throw new UserError('FONT_MISSING', '没有找到可嵌入的中文字体（NotoSansSC / 系统字体），无法套打文字');
  }
  const requireText = text === undefined || text === null ? '' : String(text);
  const missingCases = [];
  for (const p of candidates) {
    const probe = await probeCjkFont(p);
    if (!probe) continue;
    if (requireText !== '') {
      const missing = missingGlyphsForText(probe.parsed, requireText);
      if (missing.length) {
        missingCases.push({ path: p, missing });
        continue;
      }
    }
    try {
      doc.registerFontkit(fontkit);
      const font = await doc.embedFont(probe.bytes, { subset: true });
      return { font, path: p };
    } catch {
      /* 该字体无法嵌入（例如部分 TTC），尝试下一个 */
    }
  }
  if (missingCases.length) {
    const missing = [...new Set(missingCases.flatMap((c) => c.missing))];
    const tried = missingCases.map((c) => path.basename(c.path));
    throw new UserError(
      'FONT_GLYPH_MISSING',
      `没有可嵌入的字体能完整显示该文本，缺失字符：${missing.join(' ')}（已尝试：${tried.join('、')}）`,
      { missing, tried: missingCases.map((c) => c.path) },
    );
  }
  throw new UserError('FONT_MISSING', '候选字体都无法嵌入到 PDF，无法套打文字');
}

/* ------------------------------------------------------------------ */
/* PDF 加载（密码支持，与 pdf-extra.mjs 一致）                          */
/* ------------------------------------------------------------------ */

function pdfLoadOptions(password) {
  const loadOpts = { updateMetadata: false };
  if (typeof password === 'string') loadOpts.password = password;
  return loadOpts;
}

async function loadPdfDoc(bytes, password, label) {
  let doc;
  try {
    doc = await PDFDocument.load(bytes, pdfLoadOptions(password));
  } catch (err) {
    const msg = msgOf(err);
    if (/Password incorrect|incorrect password/i.test(msg)) {
      throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
    }
    if (/NEEDS PASSWORD/i.test(msg)) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    if ((err && err.name === 'EncryptedPDFError') || /is encrypted|EncryptedPDFError|encrypted document/i.test(msg)) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码或加密保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${label || '模板'}`);
  }
  if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
  return doc;
}

/**
 * 模板页带 /Rotate（非 0）时，坐标套打/网格按未旋转 MediaBox 计算会错位、文字横躺；
 * 直接拒绝并提示用户先把页面旋转归零（不在旋转页上按未旋转坐标画错）。
 */
function assertNoRotatedPages(doc) {
  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i += 1) {
    const raw = pages[i].getRotation ? pages[i].getRotation().angle : 0;
    const normalized = ((Number(raw) % 360) + 360) % 360;
    if (normalized !== 0) {
      throw new UserError('STAMP_ROTATED_PAGE', `模板第 ${i + 1} 页带旋转（${normalized}°），坐标套打/网格暂不支持旋转页；请先用「页面整理」把页面旋转归零或导出新模板后再试。`);
    }
  }
}

/* ------------------------------------------------------------------ */
/* layout 解析与列匹配                                                  */
/* ------------------------------------------------------------------ */

/**
 * 解析并校验 layout（JSON 文本或对象）。返回 { fields:[{column,page,x,y,size,align,maxWidth?}] }。
 * 坐标单位 mm、原点左上角；page 从 1 起且不超过模板页数。非法 → INVALID_LAYOUT。
 */
function parseLayout(raw, pageCount) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    throw new UserError('INVALID_LAYOUT', '缺少套打坐标 layout：请提供 JSON，如 {"fields":[{"column":"姓名","page":1,"x":20,"y":30,"size":14,"align":"left"}]}');
  }
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new UserError('INVALID_LAYOUT', `layout 不是合法的 JSON：${msgOf(err)}`);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new UserError('INVALID_LAYOUT', 'layout 必须是 {"fields":[...]} 结构的对象');
  }
  if (!Array.isArray(obj.fields) || obj.fields.length === 0) {
    throw new UserError('INVALID_LAYOUT', 'layout.fields 必须是非空数组（至少一个字段）');
  }
  const fields = obj.fields.map((f, i) => {
    const at = `fields[${i}]`;
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new UserError('INVALID_LAYOUT', `${at} 必须是对象`);
    const column = String(f.column === undefined || f.column === null ? '' : f.column).trim();
    if (!column) throw new UserError('INVALID_LAYOUT', `${at}.column 必填（数据表中的列名）`);
    const num = (v, name, opt = {}) => {
      if (v === undefined || v === null || v === '') {
        if (opt.required) throw new UserError('INVALID_LAYOUT', `${at}.${name} 必填`);
        return opt.def;
      }
      const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
      if (typeof v === 'boolean' || !Number.isFinite(n)) {
        throw new UserError('INVALID_LAYOUT', `${at}.${name} 必须是数字（收到 ${JSON.stringify(v)}）`);
      }
      if (opt.min !== undefined && n < opt.min) throw new UserError('INVALID_LAYOUT', `${at}.${name} 不能小于 ${opt.min}（收到 ${n}）`);
      if (opt.max !== undefined && n > opt.max) throw new UserError('INVALID_LAYOUT', `${at}.${name} 不能大于 ${opt.max}（收到 ${n}）`);
      return n;
    };
    const x = num(f.x, 'x', { required: true, min: 0 });
    const y = num(f.y, 'y', { required: true, min: 0 });
    const size = num(f.size, 'size', { def: DEFAULT_FONT_SIZE, min: 0.01, max: MAX_FONT_SIZE });
    const alignRaw = f.align === undefined || f.align === null || String(f.align).trim() === '' ? DEFAULT_ALIGN : String(f.align).trim().toLowerCase();
    if (!ALIGNS.includes(alignRaw)) {
      throw new UserError('INVALID_LAYOUT', `${at}.align 只能是 left / center / right（收到 ${JSON.stringify(f.align)}）`);
    }
    const pageRaw = f.page === undefined || f.page === null || f.page === '' ? 1 : typeof f.page === 'string' ? Number(f.page.trim()) : Number(f.page);
    if (!Number.isInteger(pageRaw)) {
      throw new UserError('INVALID_LAYOUT', `${at}.page 必须是整数页码（从 1 起，收到 ${JSON.stringify(f.page)}）`);
    }
    if (pageRaw < 1 || pageRaw > pageCount) {
      throw new UserError('INVALID_LAYOUT', `${at}.page=${pageRaw} 超出模板页数（共 ${pageCount} 页）`);
    }
    const field = { column, page: pageRaw, x, y, size, align: alignRaw };
    if (f.maxWidth !== undefined && f.maxWidth !== null && f.maxWidth !== '') {
      field.maxWidth = num(f.maxWidth, 'maxWidth', { min: 0.01 });
    }
    return field;
  });
  return { fields };
}

/** 按列名找数据表列：先精确、再宽松（忽略大小写/空格/下划线）。 */
function findColumnByName(columns, want) {
  const name = String(want === undefined || want === null ? '' : want).trim();
  if (!name) return null;
  const exact = columns.find((c) => c.name === name);
  if (exact) return exact;
  const key = normName(name);
  return key ? columns.find((c) => normName(c.name) === key) || null : null;
}

/** layout 字段 ↔ 数据表列：返回带 columnIndex/dataColumn 的字段副本、匹配/缺失列与 warnings。 */
function matchLayoutColumns(layoutFields, table) {
  const matchedColumns = [];
  const missingColumns = [];
  const warnings = [];
  const fields = layoutFields.map((f) => {
    const col = findColumnByName(table.columns, f.column);
    if (!col) {
      if (!missingColumns.includes(f.column)) missingColumns.push(f.column);
      warnings.push(`layout 中的列「${f.column}」在数据表中不存在，该字段跳过`);
      return { ...f, columnIndex: -1, dataColumn: null, columnMissing: true };
    }
    if (col.name !== f.column) warnings.push(`layout 中的列「${f.column}」按宽松匹配使用数据表列「${col.name}」`);
    if (!matchedColumns.includes(col.name)) matchedColumns.push(col.name);
    return { ...f, columnIndex: col.index, dataColumn: col.name, columnMissing: false };
  });
  return { fields, matchedColumns, missingColumns, warnings };
}

/* ------------------------------------------------------------------ */
/* 文件名（nameColumn）解析：与 pdf-forms-batch.mjs 同一套规则               */
/* ------------------------------------------------------------------ */

function resolveNameSpec(columns, nameColumnOpt) {
  const warnings = [];
  const findColumn = (raw) => findColumnByName(columns, raw);
  const opt = String(nameColumnOpt || '').trim();
  if (opt && /\{[^{}]+\}/.test(opt)) {
    const parts = [];
    const missingCols = [];
    const looseCols = [];
    const re = /\{([^{}]+)\}/g;
    let last = 0;
    let m;
    while ((m = re.exec(opt))) {
      if (m.index > last) parts.push({ literal: opt.slice(last, m.index) });
      const want = String(m[1]).trim();
      const col = findColumn(want);
      if (col) {
        parts.push({ column: col });
        if (col.name !== want) looseCols.push({ want, got: col.name });
      } else {
        parts.push({ missing: want });
        if (!missingCols.includes(want)) missingCols.push(want);
      }
      last = re.lastIndex;
    }
    if (last < opt.length) parts.push({ literal: opt.slice(last) });
    const notes = [`模板「${opt}」`];
    if (looseCols.length) notes.push(`宽松匹配列：${looseCols.map((u) => `指定「${u.want}」→ 列「${u.got}」`).join('、')}`);
    if (missingCols.length) notes.push(`缺列（该位置留空）：${missingCols.join('、')}`);
    const note = `${notes.join('；')}（为空或未命中时用 行N）`;
    if (missingCols.length) warnings.push(`nameColumn 模板中的列「${missingCols.join('」「')}」在数据表中不存在，该位置用空`);
    for (const u of looseCols) warnings.push(`nameColumn 模板中的列「${u.want}」按宽松匹配使用列「${u.got}」`);
    return { nameSpec: { mode: 'template', parts }, nameColumnNote: note, warnings };
  }
  if (opt) {
    const col = findColumn(opt);
    if (col) {
      if (col.name !== opt) warnings.push(`nameColumn 指定的列「${opt}」按宽松匹配使用列「${col.name}」`);
      return { nameSpec: { mode: 'single', col }, nameColumnNote: `列「${col.name}」（为空或未命中时用 行N）`, warnings };
    }
    warnings.push(`nameColumn 指定的列「${opt}」在数据表中不存在，文件名使用 行N`);
    return { nameSpec: { mode: 'none' }, nameColumnNote: `列「${opt}」在数据表中不存在（文件名使用 行N）`, warnings };
  }
  // 留空：自动找 文件名 / name / filename 列（先精确、再宽松；只在这三个名字里找）。
  const autoNames = ['文件名', 'name', 'filename'];
  let found = null;
  let autoLoose = false;
  for (const n of autoNames) {
    const c = columns.find((x) => x.name === n);
    if (c) { found = c; break; }
  }
  if (!found) {
    for (const n of autoNames) {
      const c = findColumn(n);
      if (c) { found = c; autoLoose = true; break; }
    }
  }
  if (found) {
    if (autoLoose) warnings.push(`nameColumn 未指定，按宽松匹配自动使用列「${found.name}」作为文件名`);
    return {
      nameSpec: { mode: 'single', col: found },
      nameColumnNote: `自动使用列「${found.name}」${autoLoose ? '（宽松匹配）' : ''}（为空或未命中时用 行N）`,
      warnings,
    };
  }
  return { nameSpec: { mode: 'none' }, nameColumnNote: '未指定（未找到 文件名/name/filename 列；文件名使用 行N）', warnings };
}

function buildRowName(nameSpec, row, columns, values) {
  const cellText = (col) => String(values[col.index] === undefined ? '' : values[col.index]).trim();
  let rowName = '';
  if (nameSpec.mode === 'single') rowName = cellText(nameSpec.col);
  else if (nameSpec.mode === 'template') {
    let built = '';
    for (const p of nameSpec.parts) {
      if (p.literal !== undefined) built += p.literal;
      else if (p.column) built += cellText(p.column);
      // missing：该位置用空
    }
    rowName = built.trim();
  }
  return safeName(rowName, `行${row.rowNumber}`);
}

/* ------------------------------------------------------------------ */
/* 单字段排版计划（字号 / maxWidth 缩放 / 对齐 / 越界）                     */
/* ------------------------------------------------------------------ */

// 单元格文本：换行/制表/连续空白收成单个空格（套打是单行文字）。
function cleanValue(v) {
  return String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim();
}

/**
 * 计算一个字段的最终字号、宽与绘制位置（pt），并判断是否整块落在页面内。
 * 返回 { size, width, drawX, baselineY, inPage, note }。
 */
function planTextField(font, field, value, pageW, pageH) {
  let size = field.size;
  let note = '';
  const maxW = field.maxWidth === undefined ? null : field.maxWidth * MM_TO_PT;
  if (maxW) {
    const widthAtSize = font.widthOfTextAtSize(value, size);
    if (widthAtSize > maxW) {
      const scaled = (size * maxW) / widthAtSize;
      if (scaled < MIN_FONT_SIZE) {
        size = MIN_FONT_SIZE;
        note = `已缩至最小 ${MIN_FONT_SIZE}pt，仍超出 maxWidth`;
      } else {
        size = Math.round(scaled * 100) / 100;
        note = `按 maxWidth 缩小到 ${size}pt`;
      }
    }
  }
  const width = font.widthOfTextAtSize(value, size);
  const xAnchor = field.x * MM_TO_PT;
  let drawX = xAnchor;
  if (field.align === 'center') drawX -= width / 2;
  else if (field.align === 'right') drawX -= width;
  const baselineY = pageH - field.y * MM_TO_PT;
  const textTop = baselineY + size * ASCENT_RATIO;
  const inPage = drawX >= -BOUNDS_EPS
    && drawX + width <= pageW + BOUNDS_EPS
    && baselineY >= -BOUNDS_EPS
    && textTop <= pageH + BOUNDS_EPS;
  return { size, width, drawX, baselineY, inPage, note };
}

/* ------------------------------------------------------------------ */
/* 套打报告                                                             */
/* ------------------------------------------------------------------ */

function buildReport(info) {
  const {
    templateFile, dataFile, folder, total, filled, failed, fields, nameColumnNote,
    emptyHeaderCols, matchedColumns, missingColumns, items, warnings, fontsUsed,
  } = info;
  const lines = [];
  lines.push('指间轻转 · PDF 坐标套打报告');
  lines.push('');
  lines.push(`模板：${templateFile}`);
  lines.push(`数据表：${dataFile}`);
  lines.push(`输出目录：${folder}`);
  lines.push(`数据行数：${total}    成功：${filled}    失败：${failed}`);
  lines.push('坐标单位：mm（原点为页面左上角；x 为文字锚点，y 为文字基线距页面顶部的距离）');
  lines.push(`文件名命名列：${nameColumnNote}`);
  lines.push(`所用字体：${fontsUsed.length ? [...new Set(fontsUsed.map((p) => path.basename(p)))].join('、') : '（无成功嵌入字体）'}`);
  lines.push('');
  lines.push(`【套打布局】（${fields.length} 个字段）`);
  for (let i = 0; i < fields.length; i += 1) {
    const f = fields[i];
    lines.push(
      `  - fields[${i}] 列「${f.column}」→ 第 ${f.page} 页 x=${f.x}mm y=${f.y}mm 字号 ${f.size}pt 对齐 ${f.align}`
      + `${f.maxWidth !== undefined ? ` 最大宽 ${f.maxWidth}mm` : ''}`,
    );
  }
  lines.push('');
  lines.push('【列匹配】');
  lines.push(`匹配到的列（${matchedColumns.length}）：`);
  if (!matchedColumns.length) lines.push('  （无）');
  for (const c of matchedColumns) lines.push(`  - 列「${c}」`);
  lines.push(`缺失的列（${missingColumns.length}，对应字段跳过）：`);
  if (!missingColumns.length) lines.push('  （无）');
  for (const c of missingColumns) lines.push(`  - 列「${c}」`);
  lines.push(`数据表没有表头的列（已忽略）：${emptyHeaderCols.length ? emptyHeaderCols.join('、') : '无'}`);
  if (warnings && warnings.length) {
    lines.push('');
    lines.push('【注意事项】');
    for (const w of warnings) lines.push(`  - ${w}`);
  }
  lines.push('');
  lines.push('【逐行结果】');
  for (const it of items) {
    if (it.ok) {
      lines.push(`第 ${it.row} 行 → ${it.output ? path.basename(it.output) : `${it.name}.pdf`}：成功（套打 ${it.drawnFields.length} 个字段，跳过 ${(it.skipped || []).length} 个）`);
      for (const d of it.drawnFields) {
        lines.push(`    - 套打：列「${d.column}」→ 第 ${d.page} 页 (x=${d.x}mm, y=${d.y}mm) ${d.size}pt ${d.align}：${d.value}${d.note ? `（${d.note}）` : ''}`);
      }
      for (const s of it.skipped || []) lines.push(`    - 跳过：列「${s.column}」：${s.reason}`);
    } else {
      lines.push(`第 ${it.row} 行 → ${it.name}.pdf：失败（${it.code}）：${it.error}`);
      for (const s of it.skipped || []) lines.push(`    - 跳过：列「${s.column}」：${s.reason}`);
    }
  }
  lines.push('');
  lines.push('说明：');
  lines.push('  - layout 为 JSON 文本：{"fields":[{"column":"姓名","page":1,"x":20,"y":30,"size":14,"align":"left","maxWidth":30}]}。');
  lines.push('  - x/y 单位 mm，原点为页面左上角；x 是文字锚点（left=左边界、center=水平中心、right=右边界），y 是文字基线距页面顶部的距离；size 单位 pt（默认 12）；align 默认 left。');
  lines.push(`  - maxWidth（mm，可选）：文字超出时缩小字号至放下，最小 ${MIN_FONT_SIZE}pt；仍超出时按 ${MIN_FONT_SIZE}pt 绘制并在该字段注明。`);
  lines.push('  - 空值不绘制（保持模板原样），并列在上面的跳过记录中。');
  lines.push('  - 列不存在 → warning 并跳过该字段；该行没有任何可画字段（列全缺或值全空）→ 该行失败 STAMP_NO_FIELDS。');
  lines.push('  - 坐标越界 → 该行失败 STAMP_OUT_OF_PAGE，不留不完整 PDF。');
  lines.push('  - 字体不覆盖要画的字符（生僻字等）→ 该行失败 FONT_GLYPH_MISSING，不留不完整 PDF。');
  lines.push('  - 文字直接写入页面内容流（可搜索、非图片）；模板原内容与页数不变。');
  lines.push('');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* 套打主流程                                                           */
/* ------------------------------------------------------------------ */

/**
 * PDF 坐标套打（无表单框模板按位置套打）。
 *
 * @param {string} templateFile 模板 PDF（可以是无 AcroForm 字段的排版稿）
 * @param {string} dataFile 数据表（.csv / .xlsx；第一张表、第一条非空行作表头）
 * @param {object} [opts] { outDir（必填）, action（'stamp' 默认 | 'grid'）, layout, nameColumn, password, signal, isCancelled, onProgress }
 *   action='grid' 时不需要 dataFile，直接转调 stampGrid(templateFile, opts)。
 * @returns {Promise<{
 *   ok: true, action: 'stamp', folder: string, files: string[], outputs: string[], items: object[],
 *   filled: number, failed: number, report: string, layout: {fields: object[]}, warnings: string[],
 *   template: string, dataFile: string, total: number, matchedColumns: string[], missingColumns: string[], fonts: string[]
 * }>}
 * items[] 形状：{ row, name, ok, output?, code?, error?, drawnFields:[{column,value,page,x,y,size,align,width,note?}], skipped:[{column,page,kind,reason}] }
 * 全部数据行失败 → 先写套打报告，再抛首个错误（UserError，带 code）。
 */
export async function stampPdfBatch(templateFile, dataFile, opts) {
  // 允许 stampPdfBatch(templateFile, opts)（第二参为对象）：action='grid' 时无需数据表。
  let data = dataFile;
  let options = opts;
  if (dataFile && typeof dataFile === 'object') {
    options = dataFile;
    data = undefined;
  }
  options = options && typeof options === 'object' ? options : {};

  const action = options.action === undefined || options.action === null || options.action === '' ? 'stamp' : String(options.action).toLowerCase();
  if (action === 'grid') return stampGrid(templateFile, options);
  if (action !== 'stamp') throw new UserError('INVALID_ACTION', `不支持的套打方式：${options.action}（可选 stamp / grid）`);

  const outDir = String((options && options.outDir) || '');
  if (!outDir) throw new UserError('INVALID_INPUT', '缺少输出目录 outDir');
  if (!templateFile) throw new UserError('NO_FILES', '请先选择模板 PDF');
  if (!data) throw new UserError('NO_FILES', '请先选择数据表（.csv / .xlsx）');

  await assertFiles([templateFile], isPdf, 'PDF 坐标套打的模板必须是 .pdf 文件');
  const templateBytes = await fsp.readFile(templateFile);
  const templateDoc = await loadPdfDoc(templateBytes, options.password, path.basename(templateFile));
  assertNoRotatedPages(templateDoc); // 旋转页坐标不可靠：明确拒绝，不按未旋转坐标画错
  const pageCount = templateDoc.getPageCount();

  const parsed = parseLayout(options.layout, pageCount);
  const table = await readDataTable(data);
  const shape = matchLayoutColumns(parsed.fields, table);
  const fields = shape.fields;
  const nameInfo = resolveNameSpec(table.columns, options.nameColumn);

  const warnings = [
    ...nameInfo.warnings,
    ...shape.warnings,
    ...table.emptyHeaderCols.map((n) => `数据表第 ${n} 列没有表头，已忽略`),
  ];

  ensureDir(outDir);
  const templateBase = safeName(baseOf(templateFile), 'document');
  const folder = uniqueDir(outDir, `${templateBase}-套打`);
  const rowTotal = table.rows.length;
  const fontsUsed = [];
  const items = [];
  let firstError = null;

  for (let i = 0; i < table.rows.length; i += 1) {
    checkCancelled(options);
    emitProgress(options, i + 1, rowTotal, templateFile, 'pdf-stamp-batch');
    const row = table.rows[i];
    const baseName = buildRowName(nameInfo.nameSpec, row, table.columns, row.values);

    // 先决定这一行要画哪些字段（空值/缺列跳过）
    const candidates = [];
    const skipped = [];
    for (const f of fields) {
      if (f.columnMissing) {
        skipped.push({ column: f.column, page: f.page, kind: 'missingColumn', reason: `数据表中缺少列「${f.column}」，跳过该字段` });
        continue;
      }
      const value = cleanValue(row.values[f.columnIndex]);
      if (!value) {
        skipped.push({ column: f.column, page: f.page, x: f.x, y: f.y, kind: 'empty', reason: '空值，不绘制（保持模板原样）' });
        continue;
      }
      candidates.push({ field: f, value });
    }

    if (!candidates.length) {
      const err = new UserError('STAMP_NO_FIELDS', `第 ${row.rowNumber} 行没有可套打的字段（layout 的列不在数据表中，或该行对应值为空）`);
      if (!firstError) firstError = err;
      items.push({ row: row.rowNumber, name: baseName, ok: false, code: err.code, error: err.message, drawnFields: [], skipped });
      continue;
    }

    let target = null;
    try {
      const doc = await loadPdfDoc(templateBytes, options.password, path.basename(templateFile));
      const combined = candidates.map((c) => c.value).join(' ');
      let fontInfo;
      try {
        fontInfo = await embedUnicodeFont(doc, combined);
      } catch (err) {
        if (err instanceof UserError && err.code === 'FONT_GLYPH_MISSING') {
          const cols = [...new Set(candidates.map((c) => c.field.column))].join('、');
          throw new UserError('FONT_GLYPH_MISSING', `第 ${row.rowNumber} 行列「${cols}」有内容无法正确显示：${err.message}`, { ...(err.detail || {}), row: row.rowNumber, columns: [...new Set(candidates.map((c) => c.field.column))] });
        }
        throw err;
      }
      fontsUsed.push(fontInfo.path);

      // 先为全部字段算排版并校验越界；任一字段越界 → 整行失败
      const plans = [];
      for (const { field, value } of candidates) {
        const page = doc.getPage(field.page - 1);
        const { width: pageW, height: pageH } = page.getSize();
        const plan = planTextField(fontInfo.font, field, value, pageW, pageH);
        if (!plan.inPage) {
          const widthMm = (plan.width / MM_TO_PT).toFixed(1);
          const err = new UserError('STAMP_OUT_OF_PAGE', `第 ${row.rowNumber} 行字段「${field.column}」超出页面范围（第 ${field.page} 页，x=${field.x}mm，y=${field.y}mm，字号 ${plan.size}pt，文字宽 ${widthMm}mm，对齐 ${field.align}）`, { row: row.rowNumber, column: field.column, page: field.page, x: field.x, y: field.y, size: plan.size, width: plan.width, align: field.align });
          throw err;
        }
        plans.push({ page, field, value, plan });
      }

      // 全部检查通过后才真正落笔
      const drawnFields = [];
      for (const { page, field, value, plan } of plans) {
        page.drawText(value, {
          x: plan.drawX,
          y: plan.baselineY,
          size: plan.size,
          font: fontInfo.font,
          color: rgb(0, 0, 0),
        });
        const drawn = {
          column: field.column,
          value,
          page: field.page,
          x: field.x,
          y: field.y,
          size: plan.size,
          align: field.align,
          width: Math.round(plan.width * 100) / 100,
        };
        if (plan.note) drawn.note = plan.note;
        drawnFields.push(drawn);
      }

      const outBytes = await doc.save();
      target = uniquePath(folder, baseName, '.pdf');
      await fsp.writeFile(target, outBytes);
      items.push({ row: row.rowNumber, name: baseName, ok: true, output: target, drawnFields, skipped });
    } catch (err) {
      if (target) {
        await fsp.rm(target, { force: true }).catch(() => {});
        target = null;
      }
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      const code = err instanceof UserError ? (err.code || 'STAMP_FAILED') : 'STAMP_FAILED';
      const message = err && err.message ? String(err.message) : String(err || '套打失败');
      const first = err instanceof UserError
        ? err
        : new UserError('STAMP_FAILED', `第 ${row.rowNumber} 行套打失败：${message}`);
      if (!firstError) firstError = first;
      const item = { row: row.rowNumber, name: baseName, ok: false, code, error: message, drawnFields: [], skipped };
      if (err && err.detail !== undefined) item.detail = err.detail;
      items.push(item);
    }
  }

  const okItems = items.filter((it) => it.ok);
  const filled = okItems.length;
  const failed = items.length - okItems.length;
  const files = okItems.map((it) => it.output);
  const reportPath = path.join(folder, '套打报告.txt');
  const report = buildReport({
    templateFile,
    dataFile: data,
    folder,
    total: rowTotal,
    filled,
    failed,
    fields,
    nameColumnNote: nameInfo.nameColumnNote,
    emptyHeaderCols: table.emptyHeaderCols,
    matchedColumns: shape.matchedColumns,
    missingColumns: shape.missingColumns,
    items,
    warnings,
    fontsUsed,
  });
  await fsp.writeFile(reportPath, report, 'utf8');

  if (filled === 0) {
    // 全部行失败：报告已写，抛首个错误（带行号/字段的 UserError 优先）。
    throw firstError || new UserError('STAMP_FAILED', '所有数据行都套打失败');
  }

  return {
    ok: true,
    action: 'stamp',
    folder,
    files,
    outputs: [...files, reportPath],
    items,
    filled,
    failed,
    report: reportPath,
    layout: { fields: parsed.fields },
    warnings,
    template: templateFile,
    dataFile: data,
    total: rowTotal,
    matchedColumns: shape.matchedColumns,
    missingColumns: shape.missingColumns,
    fonts: [...new Set(fontsUsed.map((p) => path.basename(p)))],
  };
}

/* ------------------------------------------------------------------ */
/* 坐标网格（stampGrid）                                                */
/* ------------------------------------------------------------------ */

/**
 * 给模板 PDF 每页叠加坐标网格：10mm 细网格、50mm 粗网格，顶部/左侧标 0/50/100…mm 坐标数字。
 * 颜色浅/半透明，不遮正文；页面尺寸与页数不变；模板文件只读。
 *
 * @param {string} templateFile 模板 PDF
 * @param {object} [opts] { outDir（必填）, password, signal, isCancelled, onProgress }
 * @returns {Promise<{ ok: true, action: 'grid', output: string, outputs: string[], pageCount: number, template: string }>}
 */
export async function stampGrid(templateFile, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const outDir = String(options.outDir || '');
  if (!outDir) throw new UserError('INVALID_INPUT', '缺少输出目录 outDir');
  if (!templateFile) throw new UserError('NO_FILES', '请先选择模板 PDF');
  await assertFiles([templateFile], isPdf, '坐标网格的模板必须是 .pdf 文件');

  ensureDir(outDir);
  const bytes = await fsp.readFile(templateFile);
  const doc = await loadPdfDoc(bytes, options.password, path.basename(templateFile));
  assertNoRotatedPages(doc); // 网格同样拒绝旋转页（坐标标注与视觉方向不一致）
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const pageCount = doc.getPageCount();
  const FINE_COLOR = rgb(0.55, 0.72, 0.95);
  const COARSE_COLOR = rgb(0.18, 0.42, 0.85);
  const LABEL_COLOR = rgb(0.08, 0.28, 0.72);
  const LABEL_SIZE = 7;
  const LABEL_GAP = 8.5; // 文字基线到网格线的距离（pt），让数字贴在网格线下方/右侧，不压线

  for (let i = 0; i < pageCount; i += 1) {
    checkCancelled(options);
    emitProgress(options, i + 1, pageCount, templateFile, 'pdf-stamp-grid');
    const page = doc.getPage(i);
    const { width, height } = page.getSize();
    const wMm = width / MM_TO_PT;
    const hMm = height / MM_TO_PT;

    // 细网格：每 10mm 一条（50mm 的线交给粗网格画，避免重复加深）
    for (let m = 10; m < wMm - 0.05; m += 10) {
      if (m % 50 === 0) continue;
      const x = m * MM_TO_PT;
      page.drawLine({ start: { x, y: 0 }, end: { x, y: height }, thickness: 0.25, color: FINE_COLOR, opacity: 0.3 });
    }
    for (let m = 10; m < hMm - 0.05; m += 10) {
      if (m % 50 === 0) continue;
      const y = height - m * MM_TO_PT;
      page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: 0.25, color: FINE_COLOR, opacity: 0.3 });
    }
    // 粗网格：每 50mm 一条（含 0 与页面边缘）
    for (let m = 0; m <= wMm + 0.05; m += 50) {
      const x = Math.min(m * MM_TO_PT, width);
      page.drawLine({ start: { x, y: 0 }, end: { x, y: height }, thickness: 0.6, color: COARSE_COLOR, opacity: 0.55 });
    }
    for (let m = 0; m <= hMm + 0.05; m += 50) {
      const y = Math.max(height - m * MM_TO_PT, 0);
      page.drawLine({ start: { x: 0, y }, end: { x: width, y }, thickness: 0.6, color: COARSE_COLOR, opacity: 0.55 });
    }
    // 顶部坐标数字：0/50/100…（x 方向）
    for (let m = 0; m <= wMm + 0.05; m += 50) {
      const label = String(m);
      const lw = helv.widthOfTextAtSize(label, LABEL_SIZE);
      let lx = m === 0 ? 12 : m * MM_TO_PT + 2;
      if (lx + lw > width - 1) lx = Math.max(1, width - lw - 1);
      page.drawText(label, {
        x: lx,
        y: height - LABEL_SIZE - 1.5,
        size: LABEL_SIZE,
        font: helv,
        color: LABEL_COLOR,
        opacity: 0.9,
      });
    }
    // 左侧坐标数字：0/50/100…（y 方向，每个数字贴在对应横线下方）
    for (let m = 0; m <= hMm + 0.05; m += 50) {
      const ly = height - m * MM_TO_PT - LABEL_GAP;
      if (ly < 1) continue;
      page.drawText(String(m), {
        x: 2,
        y: ly,
        size: LABEL_SIZE,
        font: helv,
        color: LABEL_COLOR,
        opacity: 0.9,
      });
    }
  }

  const out = uniquePath(outDir, `${safeName(baseOf(templateFile), 'document')}-坐标网格`, '.pdf');
  const outBytes = await doc.save();
  await fsp.writeFile(out, outBytes);
  return { ok: true, action: 'grid', output: out, outputs: [out], pageCount, template: templateFile };
}

export default { stampPdfBatch, stampGrid };
