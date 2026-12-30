// 指间轻转 · 表格转换 O07（convertTables）：Excel（.xlsx）↔ CSV / TSV
//
// 统一约定（与 media-extra.mjs 一致）：
//   - convertTables(files, opts) → { ok: true, items, outputs, summary, ... }；opts.outDir 必填
//   - 单项失败记入 items[].ok=false（带 code / error），全部失败时抛 UserError
//   - 不覆盖原文件：输出走 uniquePath 并避开输入路径（-2 / -3 后缀）
//   - opts.onProgress({ current, total, file, stage })、opts.signal / opts.isCancelled() 取消
//
// 规则（也写进 tool-catalog 的 zh/en 描述）：
//   - to=csv（默认）/ tsv / xlsx。xlsx → csv/tsv；csv/tsv → xlsx；csv ↔ tsv 只换分隔符
//   - 输入编码自动识别：BOM（UTF-8 / UTF-16LE / UTF-16BE）→ 严格 UTF-8 → 无 BOM UTF-16LE 启发式 → GB18030
//   - 输出统一 UTF-8；CSV 行尾 CRLF、TSV 行尾 LF；CSV 可带 BOM（bom 开关），TSV 不带 BOM
//   - 分隔符：TSV 输出固定制表符；CSV 输出用 sep（comma / tab / semicolon）；输入 CSV/TSV 的分隔符自动探测
//   - Excel 读取用 exceljs：公式单元格取结果值（无缓存结果时留空并在 warnings 说明）；日期转 YYYY-MM-DD[ HH:mm:ss]
//   - 合并单元格按 Excel 语义：只有合并区域左上角主单元格带值，其余被合并单元格读成空（不把主值复制展开），并在 warnings 说明
//   - 空工作簿 / 空文件给出明确提示；多工作表 → 每表一个文件 <原名>-<表名>.csv|tsv
//   - 公式注入防护（safe 默认 true，仅作用于导出到 CSV/TSV 的文本单元格）：
//       文本以 = + - @ 或制表符/回车开头时前置单引号 '（纯数字如 -5、+3 除外，保持原样）
//     xlsx 输出不做破坏性改写：字符串 '=SUM(A1)' 不会成为公式；但 CSV/TSV 的纯数字文本会恢复为数值：
//       仅当「无前导零（0301 不行；0/0.5 可以）、无千分位、非科学计数、整数+小数 ≤15 位有效数字」时写 number；
//       前导零、长号码（身份证/电话）、带空格/逗号/单位的一律保持文本（numFmt '@'），空串保持空。
//     新选项：skipRows（0–1000，默认 0；跳过输入前 N 行，CSV/TSV 与 xlsx 输入均生效，xlsx 跳过工作表开头 N 个物理行）；
//       textColumns（逗号分隔的列名或 1 起列号，强制这些列保持文本，仅 CSV/TSV→xlsx 的 xlsx 输出生效）。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { UserError, errorCodeOf } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, extOf, safeName, uniquePath } from './files.mjs';

export const MAX_TABLE_FILE_BYTES = 50 * 1024 * 1024;

const TABLE_EXTS = new Set(['.xlsx', '.csv', '.tsv']);
const SEPARATORS = { comma: ',', tab: '\t', semicolon: ';' };

// ---------------------------------------------------------------------------
// 基础小工具
// ---------------------------------------------------------------------------

function toBool(value, def) {
  if (value === undefined || value === null || value === '') return def;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return Boolean(value);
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
  const cleanBase = safeName(base, 'output');
  const cleanExt = ext.startsWith('.') ? ext : '.' + ext;
  let i = 2;
  do {
    candidate = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的输出文件名');
  } while (fs.existsSync(candidate) || blocked.has(path.resolve(candidate)));
  return candidate;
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

function checkCancelled(opts) {
  if (!opts) return;
  let cancelled = false;
  if (opts.signal && opts.signal.aborted) cancelled = true;
  else if (typeof opts.isCancelled === 'function') {
    try {
      cancelled = Boolean(opts.isCancelled());
    } catch {
      cancelled = false;
    }
  }
  if (cancelled) throw new UserError('CANCELLED', '已取消');
}

function pickEnum(value, allowed, def, code, label) {
  if (value === undefined || value === null || String(value).trim() === '') return def;
  const v = String(value).trim().toLowerCase();
  if (allowed.includes(v)) return v;
  throw new UserError(code, `${label}不支持：${value}（可选：${allowed.join(' / ')}）`);
}

/**
 * 文本编码探测（BOM → 严格 UTF-8 → 无 BOM UTF-16LE 零字节启发式 → 严格 GB18030）。
 * 导出给 pdf-forms-batch / pdf-stamp / image-extras 共用，避免各写一份再分叉。
 * 全部编码都解不出来时抛 DATA_ENCODING_UNSUPPORTED —— 绝不返回带 U+FFFD 的乱码文本让调用方当成功处理。
 */
export function decodeTextBuffer(buf) {
  const unsupported = () => new UserError('DATA_ENCODING_UNSUPPORTED', '无法识别数据表的文字编码（支持 UTF-8 / UTF-16LE / UTF-16BE / GB18030）：文件字节不是有效的上述编码；请用 Excel 或记事本另存为「CSV UTF-8」后重试');
  if (!buf || typeof buf.length !== 'number') throw unsupported();
  /** 严格解码；失败或解出替换字符 U+FFFD 时返回 null。 */
  const tryDecode = (bytes, encoding) => {
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
      return text.includes('\uFFFD') ? null : text;
    } catch {
      return null;
    }
  };
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const text = tryDecode(buf.subarray(3), 'utf-8');
    if (text === null) throw unsupported();
    return { text, encoding: 'utf-8', bom: 'utf-8' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const text = tryDecode(buf.subarray(2), 'utf-16le');
    if (text === null) throw unsupported();
    return { text, encoding: 'utf-16le', bom: 'utf-16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const text = tryDecode(buf.subarray(2), 'utf-16be');
    if (text === null) throw unsupported();
    return { text, encoding: 'utf-16be', bom: 'utf-16be' };
  }
  const utf8 = tryDecode(buf, 'utf-8');
  if (utf8 !== null) return { text: utf8, encoding: 'utf-8', bom: null };
  const sample = Math.min(buf.length, 4096);
  if (buf.length % 2 === 0 && sample >= 8) {
    let zeroEven = 0;
    let zeroOdd = 0;
    for (let i = 0; i < sample; i += 1) {
      if (buf[i] === 0) {
        if (i % 2 === 0) zeroEven += 1;
        else zeroOdd += 1;
      }
    }
    if (zeroOdd > sample * 0.1 && zeroEven < sample * 0.05) {
      const u16 = tryDecode(buf, 'utf-16le');
      if (u16 !== null) return { text: u16, encoding: 'utf-16le', bom: null };
    }
  }
  const gb = tryDecode(buf, 'gb18030');
  if (gb !== null) return { text: gb, encoding: 'gb18030', bom: null };
  throw unsupported();
}

// ---------------------------------------------------------------------------
// 分隔文本解析 / 写出
// ---------------------------------------------------------------------------

/** 探测输入分隔符：.tsv 固定制表符；.csv 看第一个非空行（去掉引号内内容）中 , ; \t 出现次数，取最大，全 0 用逗号。 */
export function detectInputDelimiter(text, ext) {
  if (ext === '.tsv') return '\t';
  let inQuotes = false;
  let line = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') inQuotes = !inQuotes;
    if (!inQuotes && (ch === '\r' || ch === '\n')) {
      if (line.trim() !== '') break;
      line = '';
      continue;
    }
    if (!inQuotes) line += ch;
  }
  let comma = 0;
  let semi = 0;
  let tab = 0;
  for (const ch of line) {
    if (ch === ',') comma += 1;
    else if (ch === ';') semi += 1;
    else if (ch === '\t') tab += 1;
  }
  const best = Math.max(comma, semi, tab);
  if (best === 0) return ',';
  if (tab === best && tab > comma && tab > semi) return '\t';
  if (semi === best && semi > comma) return ';';
  return ',';
}

/**
 * CSV/TSV 状态机解析（带物理行号）：
 *   - 字段开头的双引号进入引号模式；引号内 "" 转义为一个双引号；引号内允许分隔符与换行
 *   - 换行支持 CRLF / LF / CR；记录不裁减（空行也保留），由调用方决定是否跳过
 *   - 每条记录返回 { rowNumber, cells }：rowNumber 为该记录起始的物理行号（1 起，含表头与空行）
 *   - EOF 时仍处于引号内 → 抛 UserError CSV_UNTERMINATED_QUOTE（带开启引号的行号），绝不静默吞行
 */
export function parseDelimitedRows(text, delimiter) {
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let quoteStartLine = 0;
  let i = 0;
  let lineNo = 1;
  let rowStartLine = 1;
  const pushRow = () => {
    row.push(field);
    field = '';
    records.push({ rowNumber: rowStartLine, cells: row });
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && text[i + 1] === '\n') {
          field += '\r\n';
          i += 2;
        } else {
          field += ch;
          i += 1;
        }
        lineNo += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
      quoteStartLine = lineNo;
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 2;
      else i += 1;
      pushRow();
      lineNo += 1;
      rowStartLine = lineNo;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (inQuotes) {
    throw new UserError('CSV_UNTERMINATED_QUOTE', `第 ${quoteStartLine} 行的引号未闭合（CSV 格式错误）：请检查该行的双引号是否成对（字段内的双引号需写成两个 ""）`);
  }
  if (field !== '' || row.length > 0) pushRow();
  return records;
}

/**
 * CSV/TSV 状态机解析：
 *   - 字段开头的双引号进入引号模式；引号内 "" 转义为一个双引号；引号内允许分隔符与换行
 *   - 换行支持 CRLF / LF / CR；末尾空行（全部字段为空）裁掉
 *   - EOF 时引号未闭合 → 抛 UserError CSV_UNTERMINATED_QUOTE（带行号）
 *   - 返回 string[][]（每行长度不强制一致）
 */
export function parseDelimited(text, delimiter) {
  const rows = parseDelimitedRows(text, delimiter).map((r) => r.cells);
  while (rows.length > 0 && rows[rows.length - 1].every((c) => c === '')) rows.pop();
  return rows;
}

/** 纯数字文本（如 -5、+3、1.5e3）：公式注入防护下保持原样，不加单引号。 */
function isPlainNumberText(s) {
  return /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(String(s).trim());
}

/**
 * CSV/TSV → XLSX 的数字恢复：纯数字串且可被 Excel 精确表示时返回 number，否则返回 null（调用方保持文本）。
 * 规则：无前导零（0301/00 不行；0/0.5 可以）、无千分位、非科学计数、无首尾空格、整数+小数 ≤15 位有效数字。
 * 带单位（95分）、破折号（—）、长号码（>15 位有效数字）一律保持文本。
 */
function numericValueOf(text) {
  const raw = String(text);
  if (raw === '' || raw !== raw.trim()) return null; // 空 / 带首尾空格 → 保持文本
  if (/^[+-]?0\d/.test(raw)) return null; // 前导零编号（0301、00、00.5）先排除，避免千分位/货币处理后误转数值
  // 支持 ¥/￥ 前缀与合法千分位金额（¥1,286,450.30、1,234.56、¥ 88），与跨表 append/join 口径一致；不保留原格式。
  let s = raw;
  const cur = /^([+-]?)\s*[¥￥]\s*/.exec(s);
  if (cur) s = cur[1] + s.slice(cur[0].length);
  if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/.test(s)) return null; // 排除科学计数、单位、破折号、非法千分位等
  const neg = /^[+-]/.test(s) ? s[0] : '';
  const body = s.replace(/^[+-]/, '').replace(/,/g, '');
  const [intPartRaw, fracPart = ''] = body.split('.');
  const intPart = intPartRaw === '' ? '0' : intPartRaw;
  if (intPart.length > 1 && intPart.startsWith('0')) return null; // 前导零（0301、00、00.5）保持文本
  const sigDigits = (intPart + fracPart).replace(/^0+/, ''); // 有效数字：去掉整数/小数开头连续的 0
  if (sigDigits.length > 15) return null; // 超过 Excel 的 15 位有效数字精度 → 保持文本（身份证/电话等）
  const n = Number(neg + (body.startsWith('.') ? `0${body}` : body));
  return Number.isFinite(n) ? n : null;
}

/** skipRows 选项：0–1000 的整数（接受数字或纯数字字符串），默认 0；非法抛 INVALID_SKIP_ROWS。 */
function parseSkipRows(value) {
  if (value === undefined || value === null || value === '') return 0;
  const label = '跳过行数 skipRows 必须是 0–1000 的整数';
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value <= 1000) return value;
    throw new UserError('INVALID_SKIP_ROWS', `${label}：${value}`);
  }
  const s = String(value).trim();
  if (s === '') return 0;
  if (!/^\d+$/.test(s)) throw new UserError('INVALID_SKIP_ROWS', `${label}：${value}`);
  const n = Number(s);
  if (!Number.isInteger(n) || n < 0 || n > 1000) throw new UserError('INVALID_SKIP_ROWS', `${label}：${value}`);
  return n;
}

/** textColumns 选项：逗号分隔（中英文逗号均可）的列名或 1 起列号；返回 [{kind:'index'|'name'|'invalid', ...}]。 */
function parseTextColumns(raw) {
  const list = [];
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return list;
  for (const part of text.split(/[,，]/)) {
    const token = part.trim();
    if (!token) continue;
    if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n >= 1) list.push({ kind: 'index', value: n, raw: token });
      else list.push({ kind: 'invalid', raw: token });
    } else {
      list.push({ kind: 'name', value: token, raw: token });
    }
  }
  return list;
}

/**
 * 公式注入防护：文本以 = + - @ 或制表符/回车开头、且不是纯数字时前置单引号。
 * 只用于导出到 CSV/TSV 的文本单元格。
 */
function protectFormula(text, safe) {
  let s = String(text === undefined || text === null ? '' : text);
  if (!safe || s === '') return s;
  if (/^[=+\-@\t\r]/.test(s) && !isPlainNumberText(s)) s = "'" + s;
  return s;
}

/** 单行写 CSV/TSV：按需加引号（含分隔符、双引号、换行时），双引号内部的 " 双写。 */
function joinDelimitedRow(cells, delimiter, safe) {
  return cells.map((raw) => {
    const s = protectFormula(raw, safe);
    if (s.includes('"') || s.includes(delimiter) || s.includes('\n') || s.includes('\r')) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }).join(delimiter);
}

// ---------------------------------------------------------------------------
// Excel 值转文本
// ---------------------------------------------------------------------------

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

/**
 * exceljs 单元格值 → 文本。stats.noResultFormulas 记录「公式没有缓存结果、已留空」的单元格数。
 *   - 字符串 / 数字 / 布尔原样转文本；Date 转本地时间 YYYY-MM-DD[ HH:mm:ss]
 *   - richText 连接各段 text；hyperlink 取显示文本；error 取错误文本
 *   - formula / sharedFormula 取 result（结果可能是任意类型，递归）；无 result → 留空并计数
 */
function cellValueToText(value, stats) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : formatDateValue(value);
  if (typeof value === 'object') {
    if (Array.isArray(value.richText)) return value.richText.map((t) => (t && t.text !== undefined ? String(t.text) : '')).join('');
    if ('formula' in value || 'sharedFormula' in value) {
      const r = value.result;
      if (r === null || r === undefined) {
        if (stats) stats.noResultFormulas = (stats.noResultFormulas || 0) + 1;
        return '';
      }
      return cellValueToText(r, stats);
    }
    if ('error' in value) return String(value.error);
    if ('hyperlink' in value) return value.text !== undefined && value.text !== null ? cellValueToText(value.text, stats) : String(value.hyperlink || '');
    if ('text' in value) return cellValueToText(value.text, stats);
  }
  return '';
}

/** Excel 工作表名：去掉 Excel 不允许的字符、首尾单引号，最长 31 字符；为空用 fallback。 */
function sheetNameOf(name, fallback = 'Sheet1') {
  let s = String(name || '')
    .replace(/[\[\]:*?/\\]/g, '_')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/^'+|'+$/g, '')
    .trim();
  if (!s) s = fallback;
  if (s.length > 31) s = s.slice(0, 31).replace(/^'+|'+$/g, '');
  return s || fallback;
}

// ---------------------------------------------------------------------------
// 主函数：convertTables
// ---------------------------------------------------------------------------

/**
 * O07 表格转换。
 * 返回 { ok, items:[{ input, ok, outputs?:[..], encoding?, rows?, cols?, sheets?, note? }], summary:[{ output, sheet, rows, cols }], outputs:[...], failed, warnings?, notes? }
 */
export async function convertTables(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const outDir = requireOutDir(opts);
  await assertFiles(files);

  const to = pickEnum(opts.to, ['csv', 'tsv', 'xlsx'], 'csv', 'INVALID_TARGET', '目标格式');
  const sheetMode = pickEnum(opts.sheet, ['all', 'first'], 'all', 'INVALID_SHEET', '工作表范围');
  const sepKey = pickEnum(opts.sep, ['comma', 'tab', 'semicolon'], 'comma', 'INVALID_SEP', '分隔符');
  const bom = toBool(opts.bom, true);
  const safe = toBool(opts.safe, true);
  const skipRows = parseSkipRows(opts.skipRows);
  const textColSpecs = parseTextColumns(opts.textColumns);
  // 输出分隔符：TSV 固定制表符；CSV 用 sep 选项
  const outDelimiter = to === 'tsv' ? '\t' : SEPARATORS[sepKey];

  const report = makeProgress(opts);
  const items = [];
  const summary = [];
  const warnings = [];
  const blocked = new Set(files.map((f) => path.resolve(f)));

  const emitDelimited = async (rows, outBase, outExt, encoding) => {
    const lines = rows.map((r) => joinDelimitedRow(r, outDelimiter, safe));
    const eol = outExt === '.csv' ? '\r\n' : '\n';
    let text = lines.join(eol);
    if (lines.length > 0) text += eol;
    if (outExt === '.csv' && bom) text = '\uFEFF' + text;
    const out = availablePath(outDir, outBase, outExt, blocked);
    await fsp.writeFile(out, Buffer.from(text, 'utf8'));
    blocked.add(path.resolve(out));
    return out;
  };

  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    const name = path.basename(input);
    const ext = extOf(input);
    report({ current: i + 1, total: files.length, file: input, stage: 'table-convert' });
    try {
      if (!TABLE_EXTS.has(ext)) {
        throw new UserError('UNSUPPORTED_FILE', `表格转换只支持 .xlsx / .csv / .tsv 文件：${name}`);
      }
      const st = await fsp.stat(input);
      if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${name}`);
      if (st.size > MAX_TABLE_FILE_BYTES) {
        throw new UserError('FILE_TOO_LARGE', `${name} 超过 50 MB，超出表格转换的单文件上限（50 MB）`);
      }

      // —— 方向一：xlsx → csv / tsv ——
      if (ext === '.xlsx') {
        if (to === 'xlsx') {
          throw new UserError('SAME_FORMAT', `输入已是 Excel 工作簿（.xlsx）；请把目标格式选为 csv 或 tsv：${name}`);
        }
        const wb = new ExcelJS.Workbook();
        try {
          await wb.xlsx.readFile(input);
        } catch (err) {
          throw new UserError('TABLE_READ_FAILED', `无法读取 Excel 工作簿：${name}（${(err && err.message) || err}）`);
        }
        checkCancelled(opts);
        const sheets = wb.worksheets || [];
        const readSheet = (ws) => {
          const stats = { noResultFormulas: 0, mergedCells: 0 };
          const colCount = Math.max(1, Number(ws.columnCount) || 0);
          const rows = [];
          const rowCount = Number(ws.rowCount) || 0;
          // skipRows：跳过工作表开头 N 个物理行（空行也计入），之后再取表头/数据。
          for (let r = 1 + skipRows; r <= rowCount; r += 1) {
            const row = ws.getRow(r);
            // 整行空（值都是 null / undefined / ''）才裁掉；有公式（哪怕没有缓存结果）的行保留
            const raws = [];
            for (let c = 1; c <= colCount; c += 1) {
              const cell = row.getCell(c);
              // 合并单元格：只有左上角主单元格带值；被合并的从属单元格读成空（exceljs 对从属格返回主值）。
              if (cell.isMerged && cell.master && cell.master !== cell) {
                stats.mergedCells += 1;
                raws.push(null);
              } else {
                raws.push(cell.value);
              }
            }
            if (raws.every((v) => v === null || v === undefined || v === '')) continue;
            rows.push(raws.map((v) => cellValueToText(v, stats)));
          }
          return { rows, stats };
        };
        if (sheets.length === 0) throw new UserError('EMPTY_WORKBOOK', `这个工作簿里没有工作表：${name}`);
        const chosen = sheetMode === 'first' ? [sheets[0]] : sheets;
        const converted = [];
        let totalNoResult = 0;
        let totalMerged = 0;
        for (const ws of chosen) {
          const { rows, stats } = readSheet(ws);
          if (rows.length === 0) continue;
          totalNoResult += stats.noResultFormulas || 0;
          totalMerged += stats.mergedCells || 0;
          converted.push({ ws, rows });
        }
        if (converted.length === 0) {
          throw new UserError('EMPTY_WORKBOOK', sheetMode === 'first'
            ? `第一个工作表里没有可转换的数据：${name}`
            : `这个工作簿里没有可转换的数据（空工作表）：${name}`);
        }
        const multi = converted.length > 1;
        const outExt = to === 'tsv' ? '.tsv' : '.csv';
        const outputs = [];
        const sheetsInfo = [];
        for (const { ws, rows } of converted) {
          checkCancelled(opts);
          const base = multi ? `${baseOf(input)}-${safeName(ws.name || `Sheet${sheetsInfo.length + 1}`, `Sheet${sheetsInfo.length + 1}`)}` : baseOf(input);
          const cols = Math.max(1, ...rows.map((r) => r.length));
          const padded = rows.map((r) => (r.length < cols ? [...r, ...Array(cols - r.length).fill('')] : r));
          const out = await emitDelimited(padded, base, outExt, 'utf-8');
          outputs.push(out);
          summary.push({ output: out, sheet: ws.name || '', rows: rows.length, cols });
          sheetsInfo.push({ sheet: ws.name || '', rows: rows.length, cols, output: out });
        }
        if (chosen.length - converted.length > 0) warnings.push(`${name} 有 ${chosen.length - converted.length} 个空工作表已跳过`);
        if (totalNoResult > 0) warnings.push(`${name} 有 ${totalNoResult} 个公式单元格没有缓存结果，已留空（请在 Excel 中重算后另存再转换）`);
        if (totalMerged > 0) warnings.push(`${name} 检测到合并单元格：已按 Excel 语义只在左上角主单元格保留值，${totalMerged} 个被合并单元格读成空（不复制主值）`);
        items.push({ input, ok: true, outputs, encoding: 'utf-8', rows: sheetsInfo.reduce((n, s) => n + s.rows, 0), cols: Math.max(...sheetsInfo.map((s) => s.cols)), sheets: sheetsInfo });
        continue;
      }

      // —— 方向二：csv / tsv → xlsx 或 csv ↔ tsv ——
      const buf = await fsp.readFile(input);
      checkCancelled(opts);
      const decoded = decodeTextBuffer(buf);
      const inDelimiter = detectInputDelimiter(decoded.text, ext);
      const parsedRows = parseDelimited(decoded.text, inDelimiter);
      if (parsedRows.length === 0) throw new UserError('EMPTY_FILE', `${name} 是空文件，没有可转换的内容`);
      // skipRows：跳过输入前 N 行（含标题/空行；CSV/TSV 输入生效；xlsx 输入在上面的分支按物理行跳过）。
      const rows = skipRows > 0 ? parsedRows.slice(skipRows) : parsedRows;
      if (rows.length === 0) throw new UserError('EMPTY_FILE', `${name} 跳过前 ${skipRows} 行后没有剩余内容`);
      const cols = Math.max(1, ...rows.map((r) => r.length));

      if (to === 'xlsx') {
        const wb = new ExcelJS.Workbook();
        wb.creator = '指间轻转';
        const ws = wb.addWorksheet(sheetNameOf(baseOf(input), 'Sheet1'));
        // textColumns：列名按（跳过行后的）第一行表头精确匹配；列号 1 起；找不到/超界 → warning 后忽略。
        const forcedCols = new Set();
        if (textColSpecs.length) {
          const headerRow = rows[0] || [];
          for (const spec of textColSpecs) {
            if (spec.kind === 'index') {
              if (spec.value >= 1 && spec.value <= cols) forcedCols.add(spec.value - 1);
              else warnings.push(`${name}：textColumns 指定的列号 ${spec.value} 超出列范围（1–${cols}），已忽略`);
            } else if (spec.kind === 'name') {
              const idx = headerRow.findIndex((h) => String(h).trim() === spec.value);
              if (idx >= 0) forcedCols.add(idx);
              else warnings.push(`${name}：textColumns 指定的列「${spec.value}」在表头里找不到，已忽略`);
            } else {
              warnings.push(`${name}：textColumns 里的「${spec.raw}」不是有效的列名或 1 起列号，已忽略`);
            }
          }
        }
        for (let ri = 0; ri < rows.length; ri += 1) {
          checkCancelled(opts);
          const row = ws.getRow(ri + 1);
          for (let ci = 0; ci < cols; ci += 1) {
            const cell = row.getCell(ci + 1);
            const raw = ci < rows[ri].length ? String(rows[ri][ci]) : '';
            // 数字恢复：纯数字或 ¥/￥/千分位金额写成 number（可直接求和）；前导零/长号码/带单位/破折号/带空格保持文本；
            // textColumns 指定的列强制文本。文本一律 numFmt '@'，字符串 '=1+1' 不会成为公式。
            const numeric = forcedCols.has(ci) ? null : numericValueOf(raw);
            if (numeric !== null) {
              cell.value = numeric;
            } else {
              cell.value = raw;
              cell.numFmt = '@';
            }
          }
          row.commit();
        }
        const out = availablePath(outDir, baseOf(input), '.xlsx', blocked);
        try {
          await wb.xlsx.writeFile(out);
        } catch (err) {
          throw new UserError('TABLE_WRITE_FAILED', `写入 Excel 失败：${name}（${(err && err.message) || err}）`);
        }
        blocked.add(path.resolve(out));
        summary.push({ output: out, sheet: sheetNameOf(baseOf(input), 'Sheet1'), rows: rows.length, cols });
        items.push({ input, ok: true, outputs: [out], encoding: decoded.encoding, rows: rows.length, cols, sheets: [{ sheet: sheetNameOf(baseOf(input), 'Sheet1'), rows: rows.length, cols, output: out }] });
        continue;
      }

      // csv ↔ tsv（或同格式重编码）
      const outExt = to === 'tsv' ? '.tsv' : '.csv';
      const padded = rows.map((r) => (r.length < cols ? [...r, ...Array(cols - r.length).fill('')] : r));
      const out = await emitDelimited(padded, baseOf(input), outExt, 'utf-8');
      summary.push({ output: out, sheet: '', rows: rows.length, cols });
      items.push({ input, ok: true, outputs: [out], encoding: decoded.encoding, rows: rows.length, cols });
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      let e = err;
      if (!(e instanceof UserError) && e && e.code && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'EBUSY'].includes(e.code)) {
        e = new UserError('FILE_ACCESS', `无法读取文件：${name}（${e.code}）`);
      }
      items.push({ input, ok: false, code: errorCodeOf(e, 'UNKNOWN'), error: (e && e.message) || String(e) });
    }
  }

  const okItems = items.filter((it) => it.ok);
  if (okItems.length === 0) {
    const first = items[0] || {};
    throw new UserError(first.code || 'UNKNOWN', first.error || '没有可转换的表格');
  }
  const failedItems = items.filter((it) => !it.ok);
  if (failedItems.length > 0) {
    warnings.push(`有 ${failedItems.length} 个文件失败：${failedItems.map((f) => `${path.basename(f.input)}（${f.error}）`).join('；')}`);
  }
  const outputs = summary.map((s) => s.output);
  const notes = [`已转换 ${okItems.length} 个文件，输出 ${outputs.length} 个：`
    + summary.map((s) => `${path.basename(s.output)}（${s.rows} 行 × ${s.cols} 列${s.sheet ? `，工作表 ${s.sheet}` : ''}）`).join('；')];
  if (safe && to !== 'xlsx') notes.push('已开启公式注入防护：导出 CSV/TSV 时，以 = + - @ 或制表符/回车开头的文本前已加单引号（纯数字除外）。');
  if (skipRows > 0) notes.push(`已跳过输入的前 ${skipRows} 行（skipRows；CSV/TSV 与 xlsx 输入均生效）。`);
  if (to === 'xlsx') {
    notes.push('写入 Excel 时纯数字文本（无前导零、无千分位、非科学计数、≤15 位有效数字）按数值保存，可直接求和；前导零（如 0301）、长号码（身份证/电话）、带空格/逗号/单位/破折号的保持文本（numFmt @）；空串保持空；不写入公式。');
    if (textColSpecs.length) notes.push(`textColumns 已生效（强制为文本的列）：${textColSpecs.map((s) => s.raw).join('、')}（找不到/超界的列会被忽略并写入 warnings）。`);
  }

  const result = { ok: true, items, outputs, summary, failed: failedItems.length, notes };
  if (warnings.length) result.warnings = warnings;
  return result;
}
