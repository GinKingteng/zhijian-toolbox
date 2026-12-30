// 指间轻转 · 跨表合并/对账/脱敏 O10（mergeTables）
//
// 统一约定（与 table-tools.mjs 一致）：
//   - mergeTables(files, opts) → { ok: true, action, output, outputs, totalRows, columns, files, inputs, warnings, notes, ... }
//   - opts.outDir 必填；opts.onProgress({ current, total, file, stage })、opts.signal（取消 → CANCELLED）
//   - 不覆盖输入文件、不覆盖已存在的输出：输出走 uniquePath（重名加 -2 / -3）
//   - 输入只支持 .xlsx / .csv / .tsv，每份只读第一张工作表（工作簿有多张工作表时 warnings 明确说明只读了第一张）；输入全部按字符串读入（保留 0301、长号码）；
//     写回时纯数字或金额（¥/￥ 前缀、千分位逗号）恢复为数值（无前导零、≤9 位有效数字），前导零（0301）、长号码、手机号等保持文本
//   - xlsx 合并单元格按 Excel 语义：只有合并区域左上角主单元格带值，其余被合并单元格读成空（不复制主值），并在 warnings 说明
//   - skipRows（0–1000，默认 0）：仅对 xlsx 输入生效，跳过工作表开头 N 个物理行后再取表头/数据；CSV/TSV 输入保持旧行为（不跳行），skipRows>0 且有 CSV/TSV 输入时在 warnings 说明
//   - 表头去首尾空格；空表头自动命名「列N」；同表内重复列名改名为 名称_2 / 名称_3 …（都写入 warnings）
//   - 空行（整行所有单元格去空白后为空）不当作数据；首行非空行是表头
//
// action：
//   append（默认）：多表纵向拼接，按列名对齐，列序 = 首表列顺序 + 后续表新出现的列；空单元格留空；
//                   输出 <首表基名>-拼接.xlsx。
//   join：第一表为主表，其余表按 keyColumn 匹配（键字符串 trim；附表重复键取首个并 warning）；
//         valueColumns（逗号分隔，空=附表除键外全部）追加到主表右侧，冲突列名加 _2 / _3；
//         未匹配的主表行保留、附表列为空；输出 <首表基名>-合并.xlsx + <首表基名>-合并报告.txt
//         （匹配/未匹配/重复键/缺列）。
//   diff：前两份表按 keyColumn 对账；valueColumns（空=两表除键外同名全部）；
//         值比较：两边都能解析为有限数字时按 Number 是否相等比较（如 1000.00 与 1000.0、¥120.50 与 120.5 视为一致；兼容 ¥/￥ 前缀与千分位逗号；不做浮点容差），否则按 trim 后字符串比较；
//         重复键不丢行：按 key 分组，组内按出现顺序逐行配对（第 i 行主表 ↔ 第 i 行附表）；配上的按列比较（不一致进「不一致」）；
//         主表/附表多出来的行分别写入「仅在主表」/「仅在附表」（表头沿用该表原列，值照写）；
//         输出 <首表基名>-对账差异.xlsx（sheets：仅在主表 / 仅在附表 / 不一致[key、列、主表值、附表值]）
//         + <首表基名>-对账差异报告.txt（各 sheet 行数、被比对列、重复键处理规则、一致/配对计数等）。
//   mask：对每份输入表输出 <原名>-脱敏.xlsx（原文件不动）；maskColumns（必填）去首尾空格精确匹配表头；
//         仅大小写不同且唯一的列名自动匹配并 warning；
//         一张表里请求的列一个都命不中（找不到 / 数据表 0 数据行 / 命中的都是空表头列）→ 该表不输出
//         -脱敏.xlsx，文件项 ok:false + code MASK_COLUMNS_NOT_FOUND；全部表都如此 → 先写报告再抛该错误；
//         部分列找不到仍允许输出，但 warnings / 报告会显式写明「未脱敏的列被跳过」，并在顶层与文件项
//         返回 missingColumns / unmaskedColumns（缺失列的原数据仍在输出中，未脱敏）；
//         maskMode=auto 逐格识别：11 位手机号→前 3 后 4；18 位身份证→前 6 后 4；邮箱→首字符+***@域名；
//         列名含 姓名/名字/name→首字+*；列名含 地址/住址/address→前 6 个字符+***；其他/无法识别→***；
//         maskMode=bankcard 强制（仅 13–19 位数字，去空格/连字符后判断，前 4 后 4；其余 ***）；
//         auto 银行卡识别：列名含 卡号/银行/账号/account/card 且值 13–19 位数字（可含空格/连字符）→ 前4后4；
//         无列名关键词但值 16–19 位纯数字 → 前4后4（10–15 位编号不命中）；
//         非 auto 模式按指定规则强制（不符合规则形状的值一律 ***，不泄露）；空单元格保持空；
//         另写 脱敏报告.txt 说明每列用了什么规则。
//   outputName：append/join/diff 的输出文件名（可带 .xlsx，自动补）；mask 固定逐份 <原名>-脱敏.xlsx，不使用它。
//
// 错误码：KEY_COLUMN_REQUIRED / KEY_COLUMN_NOT_FOUND / NEED_TWO_TABLES / NO_MASK_COLUMNS /
//         MASK_COLUMNS_NOT_FOUND / CSV_UNTERMINATED_QUOTE / DATA_ENCODING_UNSUPPORTED /
//         INVALID_ACTION / INVALID_MASK_MODE / INVALID_SKIP_ROWS；其余复用 NO_FILES、OUT_DIR_REQUIRED、OUT_DIR_ERROR、
//         FILE_NOT_FOUND、NOT_A_FILE、UNSUPPORTED_FILE、FILE_TOO_LARGE、EMPTY_FILE、EMPTY_WORKBOOK、
//         TABLE_READ_FAILED、TABLE_WRITE_FAILED、FILE_ACCESS、CANCELLED、NAME_CONFLICT。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import { assertFile, baseOf, ensureDir, extOf, safeName, uniquePath } from './files.mjs';
// 编码探测 / 分隔符探测 / CSV 解析统一来自 table-tools 的导出（与 pdf-forms-batch、pdf-stamp、image-extras 共用）。
import { decodeTextBuffer, detectInputDelimiter, parseDelimited } from './table-tools.mjs';

export const MAX_TABLE_MERGE_FILE_BYTES = 50 * 1024 * 1024;

const TABLE_EXTS = new Set(['.xlsx', '.csv', '.tsv']);
const ACTIONS = ['append', 'join', 'diff', 'mask'];
const MASK_MODES = ['auto', 'phone', 'name', 'address', 'email', 'idcard', 'bankcard', 'full'];
const MAX_LISTED_KEYS = 200;

// ---------------------------------------------------------------------------
// 基础小工具（编码识别 / CSV 解析 / exceljs 取值等沿用 table-tools 的规则）
// ---------------------------------------------------------------------------

function pickEnum(value, allowed, def, code, label) {
  if (value === undefined || value === null || String(value).trim() === '') return def;
  const v = String(value).trim().toLowerCase();
  if (allowed.includes(v)) return v;
  throw new UserError(code, `${label}不支持：${value}（可选：${allowed.join(' / ')}）`);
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
 * exceljs 单元格值 → 文本（规则同 table-tools）：
 * 字符串/数字/布尔转文本；Date → YYYY-MM-DD[ HH:mm:ss]；richText 连接；hyperlink 取显示文本；
 * formula 取缓存结果（无结果留空并计数）；error 取错误文本。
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

/** 逗号（中英文）分隔的字符串 → 去空、去重、保序的数组。 */
function parseList(value) {
  const text = String(value === undefined || value === null ? '' : value);
  const out = [];
  const seen = new Set();
  for (const part of text.split(/[,，]/)) {
    const t = part.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/** outputName：去掉 .xlsx 后缀并 safeName；为空返回 ''（由调用方用默认基名）。 */
function outputStemOf(opts) {
  const raw = typeof opts.outputName === 'string' ? opts.outputName.trim() : '';
  if (!raw) return '';
  const stripped = raw.replace(/\.xlsx$/i, '').trim();
  if (!stripped) return '';
  return safeName(stripped, 'output');
}

/** skipRows 选项：0–1000 的整数（接受数字或纯数字字符串），默认 0；非法抛 INVALID_SKIP_ROWS（与 table-tools 同一规则）。 */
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

// ---------------------------------------------------------------------------
// 读取：每份输入表只读第一张表，全部转成字符串；表头规范化
// ---------------------------------------------------------------------------

/** 表头规范化：trim、空表头自动命名「列N」（索引记入 autoNamed）、同表重复列名改名。 */
function normalizeHeaders(cells, width, name, warnings, autoNamed) {
  const out = [];
  const used = new Set();
  for (let i = 0; i < width; i += 1) {
    let h = String(cells[i] === undefined || cells[i] === null ? '' : cells[i]).trim();
    if (!h) {
      h = `列${i + 1}`;
      if (autoNamed) autoNamed.add(i);
      warnings.push(`${name}：表头第 ${i + 1} 列为空，已命名为「${h}」`);
    }
    let unique = h;
    let n = 2;
    while (used.has(unique)) {
      unique = `${h}_${n}`;
      n += 1;
    }
    if (unique !== h) warnings.push(`${name}：表头「${h}」重复，第 ${i + 1} 列已改名为「${unique}」`);
    used.add(unique);
    out.push(unique);
  }
  return out;
}

async function readTable(file, opts, warnings, skipRows = 0) {
  const name = path.basename(file);
  const ext = extOf(file);
  const st = await assertFile(file);
  if (!TABLE_EXTS.has(ext)) throw new UserError('UNSUPPORTED_FILE', `跨表处理只支持 .xlsx / .csv / .tsv 文件：${name}`);
  if (st.size > MAX_TABLE_MERGE_FILE_BYTES) {
    throw new UserError('FILE_TOO_LARGE', `${name} 超过 50 MB，超出跨表处理的单文件上限（50 MB）`);
  }
  checkCancelled(opts);
  let rawRows = [];
  let sheetName = '';
  let encoding = null;
  const autoNamedHeaderCols = new Set();

  if (ext === '.xlsx') {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.readFile(file);
    } catch (err) {
      throw new UserError('TABLE_READ_FAILED', `无法读取 Excel 工作簿：${name}（${(err && err.message) || err}）`);
    }
    const sheets = wb.worksheets || [];
    if (sheets.length === 0) throw new UserError('EMPTY_WORKBOOK', `这个工作簿里没有工作表：${name}`);
    // 只读第一张工作表
    const ws = sheets[0];
    if (sheets.length > 1) {
      warnings.push(`${name} 有多张工作表，只读取了第一张「${ws.name || 'Sheet1'}」`);
    }
    sheetName = ws.name || '';
    const colCount = Math.max(1, Number(ws.columnCount) || 0);
    const rowCount = Number(ws.rowCount) || 0;
    const stats = { noResultFormulas: 0 };
    let mergedCells = 0;
    // skipRows：仅 xlsx 输入生效，跳过工作表开头 N 个物理行（空行也计入）后再取表头/数据。
    for (let r = 1 + skipRows; r <= rowCount; r += 1) {
      if ((r & 511) === 1) checkCancelled(opts);
      const row = ws.getRow(r);
      const vals = [];
      for (let c = 1; c <= colCount; c += 1) {
        const cell = row.getCell(c);
        // 合并单元格：只有左上角主单元格带值；被合并的从属单元格读成空（exceljs 对从属格返回主值）。
        if (cell.isMerged && cell.master && cell.master !== cell) {
          mergedCells += 1;
          vals.push('');
        } else {
          vals.push(cellValueToText(cell.value, stats));
        }
      }
      if (vals.every((v) => String(v).trim() === '')) continue;
      rawRows.push(vals);
    }
    if (rawRows.length === 0) throw new UserError('EMPTY_WORKBOOK', `第一个工作表里没有数据：${name}`);
    if (stats.noResultFormulas > 0) {
      warnings.push(`${name} 有 ${stats.noResultFormulas} 个公式单元格没有缓存结果，已留空（请在 Excel 中重算后另存再处理）`);
    }
    if (mergedCells > 0) {
      warnings.push(`${name} 检测到合并单元格：已按 Excel 语义只在左上角主单元格保留值，${mergedCells} 个被合并单元格读成空（不复制主值）`);
    }
  } else {
    // CSV/TSV 保持旧行为：skipRows 不生效（仅 xlsx 输入支持）；传入时明确提示，不静默忽略。
    if (skipRows > 0) {
      warnings.push(`${name}：skipRows 仅对 xlsx 输入生效，CSV/TSV 输入保持旧行为（未跳过前 ${skipRows} 行）`);
    }
    let buf;
    try {
      buf = await fsp.readFile(file);
    } catch (err) {
      if (err && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'EBUSY'].includes(err.code)) {
        throw new UserError('FILE_ACCESS', `无法读取文件：${name}（${err.code}）`);
      }
      throw err;
    }
    const decoded = decodeTextBuffer(buf);
    encoding = decoded.encoding;
    const delimiter = detectInputDelimiter(decoded.text, ext);
    rawRows = parseDelimited(decoded.text, delimiter)
      .filter((r) => r.some((c) => String(c).trim() !== ''));
    if (rawRows.length === 0) throw new UserError('EMPTY_FILE', `${name} 是空文件，没有可用的内容`);
  }

  // 尾部所有行都为空的列（常见于在 Excel 里只设过格式的空列）不参与输出，避免出现无意义的「列N」
  let width = Math.max(1, ...rawRows.map((r) => r.length));
  while (width > 1 && rawRows.every((r) => String(r[width - 1] === undefined || r[width - 1] === null ? '' : r[width - 1]).trim() === '')) {
    width -= 1;
  }
  const padded = rawRows.map((r) => (
    r.length < width ? [...r, ...Array(width - r.length).fill('')] : r.slice(0, width)
  ));
  const headers = normalizeHeaders(padded[0], width, name, warnings, autoNamedHeaderCols);
  const rows = padded.slice(1).map((r) => r.map((v) => String(v)));
  // 合并分组表头（两行表头）：第一行有被合并的空格（自动命名为 列N），下一行又全是文字 → 疑似第二行表头，明确提示。
  if (autoNamedHeaderCols.size > 0 && rows.length > 0) {
    const first = rows[0].map((v) => String(v).trim());
    const nonEmpty = first.filter((v) => v !== '');
    const looksHeader = nonEmpty.length >= Math.max(2, Math.ceil(width / 2))
      && nonEmpty.every((v) => !/^[+-]?[\d,.]+$/.test(v));
    if (looksHeader) {
      warnings.push(`${name}：表头有空列（合并表头常见），下一行疑似第二行表头、目前按数据行读入；请先把两行表头合并为一行（或核对列名与首行数据）再处理`);
    }
  }
  return { input: file, name, ext, encoding, sheetName, headers, rows, autoNamedHeaderCols };
}

async function loadTables(fileList, opts, warnings, skipRows = 0) {
  const report = makeProgress(opts);
  const tables = [];
  for (let i = 0; i < fileList.length; i += 1) {
    checkCancelled(opts);
    const input = fileList[i];
    report({ current: i + 1, total: fileList.length, file: input, stage: 'table-merge' });
    tables.push(await readTable(input, opts, warnings, skipRows));
  }
  return tables;
}

// ---------------------------------------------------------------------------
// 写出：不写公式；数字恢复为数值（95、88.5 可求和/平均），保护前导零、长号码与手机号为文本
// ---------------------------------------------------------------------------

const NUMERIC_TEXT_RE = /^-?(0|[1-9]\d*)(\.\d+)?$/;
const GROUPED_NUMBER_RE = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/;
/** 金额文本归一化：去 ¥/￥ 前缀（其后可带空格）与千分位逗号（仅合法分组）；不是金额格式时原样返回。 */
function numericCandidateOf(raw) {
  let t = raw.replace(/^([+-]?)\s*[¥￥]\s*/, '$1');
  if (GROUPED_NUMBER_RE.test(t)) t = t.replace(/,/g, '');
  return t;
}
/**
 * 纯数字 / 金额（¥/￥ 前缀、千分位逗号）且有效数字 ≤9 位 → number（可直接求和，原样格式不保留）；
 * 前导零（0301）、10 位及以上编号、11 位手机号、长号码、—、带单位等保持文本（原样返回）。
 */
function cellValueOf(raw) {
  if (raw === undefined || raw === null) return '';
  const s = String(raw);
  if (!s) return s;
  const t = numericCandidateOf(s);
  if (NUMERIC_TEXT_RE.test(t)) {
    const digits = t.replace(/^-/, '').replace('.', '').replace(/^0+/, '');
    if (digits.length <= 9) {
      const n = Number(t);
      if (Number.isFinite(n)) return n;
    }
  }
  return s;
}

function writeSheet(wb, name, headers, rows, { numeric = false } = {}) {
  const ws = wb.addWorksheet(sheetNameOf(name, 'Sheet1'));
  for (let ci = 0; ci < headers.length; ci += 1) {
    const cell = ws.getRow(1).getCell(ci + 1);
    cell.value = String(headers[ci]);
    cell.numFmt = '@';
  }
  ws.getRow(1).commit();
  for (let ri = 0; ri < rows.length; ri += 1) {
    const row = ws.getRow(ri + 2);
    for (let ci = 0; ci < headers.length; ci += 1) {
      const raw = rows[ri] && rows[ri][ci] !== undefined && rows[ri][ci] !== null ? rows[ri][ci] : '';
      const cell = row.getCell(ci + 1);
      const v = numeric ? cellValueOf(raw) : String(raw);
      cell.value = v;
      if (typeof v === 'string' && v !== '') cell.numFmt = '@';
    }
    row.commit();
  }
  return ws;
}

async function saveWorkbook(wb, outPath, label) {
  try {
    await wb.xlsx.writeFile(outPath);
  } catch (err) {
    throw new UserError('TABLE_WRITE_FAILED', `写入 Excel 失败：${label}（${(err && err.message) || err}）`);
  }
}

function formatKeyList(keys, limit = MAX_LISTED_KEYS) {
  const shown = keys.slice(0, limit).map((k) => (k === '' ? '（空）' : k));
  const tail = keys.length > limit ? ` …（共 ${keys.length} 个，仅列前 ${limit} 个）` : '';
  return shown.join('、') + tail;
}

function formatDupKeys(dupCount, limit = 10) {
  const entries = [...dupCount.entries()];
  const shown = entries.slice(0, limit).map(([k, c]) => `${k === '' ? '（空）' : k}×${c}`);
  return shown.join('、') + (entries.length > limit ? ` …（共 ${entries.length} 个键）` : '');
}

/** 按 key 建索引：重复键取首行并记录重复次数（返回 { map, dupCount, dupRows }）。 */
function buildKeyMap(table, keyIdx) {
  const map = new Map();
  const dupCount = new Map();
  let dupRows = 0;
  for (let ri = 0; ri < table.rows.length; ri += 1) {
    const key = String(table.rows[ri][keyIdx] === undefined ? '' : table.rows[ri][keyIdx]).trim();
    if (map.has(key)) {
      dupRows += 1;
      dupCount.set(key, (dupCount.get(key) || 1) + 1);
    } else {
      map.set(key, table.rows[ri]);
    }
  }
  return { map, dupCount, dupRows };
}

/** 按 key 分组（保留每个键的出现顺序与组内行顺序；重复键不再只留首行）。返回 { groups: Map<key, row[]>, dupCount, dupRows }。 */
function groupRowsByKey(table, keyIdx) {
  const groups = new Map();
  const dupCount = new Map();
  let dupRows = 0;
  for (let ri = 0; ri < table.rows.length; ri += 1) {
    const key = String(table.rows[ri][keyIdx] === undefined ? '' : table.rows[ri][keyIdx]).trim();
    if (groups.has(key)) {
      dupRows += 1;
      dupCount.set(key, (dupCount.get(key) || 1) + 1);
      groups.get(key).push(table.rows[ri]);
    } else {
      groups.set(key, [table.rows[ri]]);
    }
  }
  return { groups, dupCount, dupRows };
}

/**
 * 严格解析有限数字：去首尾空格、¥/￥ 前缀（后可带空格）与千分位逗号后为合法数字则返回 Number；
 * 空串、非法千分位（如 1,2）、带单位等一律返回 null（绝不让空串变成 0）。
 */
function finiteNumberOf(s) {
  let t = String(s === undefined || s === null ? '' : s).trim();
  if (t === '') return null;
  t = t.replace(/^([+-]?)\s*[¥￥]\s*/, '$1');
  if (t === '') return null;
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/** 是否像带前导零的编号（如 0301、0101、007）：这类值必须按字符串比较，不能把 0301 与 301 当成同一个数。 */
function isLeadingZeroCode(trimmed) {
  let t = String(trimmed || '').trim();
  if (t === '') return false;
  t = t.replace(/^([+-]?)\s*[¥￥]\s*/, '$1');
  if (/^[+-]?0\d/.test(t)) return true;
  if (/^[+-]?\d{1,3}(?:,\d{3})+/.test(t)) t = t.replace(/,/g, '');
  return /^[+-]?0\d/.test(t);
}

/** diff 的值等价：两边都能解析为有限数字且 Number 相等 → 一致（1000.00 == 1000.0、¥120.50 == 120.5、￥1,234.56 == 1,234.56）；带前导零的编号（0301 vs 301）按字符串比较；否则按 trim 后字符串比较。 */
function valuesEquivalent(a, b) {
  const ta = String(a === undefined || a === null ? '' : a).trim();
  const tb = String(b === undefined || b === null ? '' : b).trim();
  if (isLeadingZeroCode(ta) || isLeadingZeroCode(tb)) return ta === tb;
  const na = finiteNumberOf(ta);
  const nb = finiteNumberOf(tb);
  if (na !== null && nb !== null) return na === nb;
  return ta === tb;
}

// ---------------------------------------------------------------------------
// append
// ---------------------------------------------------------------------------

/**
 * 列名仅大小写不同（如 Name / name）时给出警告：不自动合并（保持各自列），提示用户统一列名。
 * 表头已在 normalizeHeaders 里 trim 过，首尾空白不同的同名列已合为同一列，不会触发这里。
 */
function warnCaseVariantColumns(tables, warnings) {
  const byLower = new Map();
  for (const t of tables) {
    for (const h of t.headers) {
      const key = String(h).toLowerCase();
      if (!byLower.has(key)) byLower.set(key, new Set());
      byLower.get(key).add(String(h));
    }
  }
  const groups = [];
  for (const names of byLower.values()) {
    if (names.size > 1) groups.push([...names]);
  }
  if (groups.length) {
    const shown = groups.map((g) => g.map((n) => `「${n}」`).join(' / ')).join('；');
    warnings.push(`列名仅大小写不同：${shown}；未自动合并（按各自列分别写入），请统一列名后再处理`);
  }
}

async function doAppend(tables, opts, ctx) {
  const { outDir, blocked, warnings, notes } = ctx;
  const first = tables[0];
  warnCaseVariantColumns(tables, warnings);
  const headers = [...first.headers];
  const used = new Set(headers);
  for (const t of tables.slice(1)) {
    for (const h of t.headers) {
      if (!used.has(h)) {
        used.add(h);
        headers.push(h);
      }
    }
  }
  const rows = [];
  for (const t of tables) {
    const idx = new Map(t.headers.map((h, i) => [h, i]));
    for (let ri = 0; ri < t.rows.length; ri += 1) {
      if ((ri & 511) === 0) checkCancelled(opts);
      const src = t.rows[ri];
      rows.push(headers.map((h) => {
        const i = idx.get(h);
        if (i === undefined) return '';
        const v = src[i];
        return v === undefined || v === null ? '' : v;
      }));
    }
  }
  const stem = outputStemOf(opts);
  const base = stem || `${baseOf(first.input)}-拼接`;
  const outPath = availablePath(outDir, base, '.xlsx', blocked);
  const wb = new ExcelJS.Workbook();
  wb.creator = '指间轻转';
  writeSheet(wb, 'Sheet1', headers, rows, { numeric: true });
  await saveWorkbook(wb, outPath, first.name);
  blocked.add(path.resolve(outPath));

  notes.push(`已把 ${tables.length} 张表纵向拼接：按列名对齐，列顺序为首表列顺序 + 后续表新出现的列；空单元格留空。`);
  notes.push(`输出 ${rows.length} 行 × ${headers.length} 列；数字恢复为数值（无前导零、非科学计数、≤9 位有效数字，可直接求和；带 ¥/￥ 前缀或千分位逗号的金额按数值恢复、不保留原格式），前导零（如 0301）、长号码、手机号、带字母/单位的文本保持文本（numFmt @）；不写公式。`);
  return {
    ok: true,
    action: 'append',
    output: outPath,
    outputs: [outPath],
    totalRows: rows.length,
    columns: headers,
    files: tables.map((t) => ({ input: t.input, rows: t.rows.length, columns: [...t.headers] })),
    inputs: tables.map((t) => t.input),
    warnings,
    notes,
  };
}

// ---------------------------------------------------------------------------
// join
// ---------------------------------------------------------------------------

async function doJoin(tables, opts, ctx) {
  const { outDir, blocked, warnings, notes, keyColumn } = ctx;
  const main = tables[0];
  const attached = tables.slice(1);
  const mainKeyIdx = main.headers.indexOf(keyColumn);
  if (mainKeyIdx < 0) throw new UserError('KEY_COLUMN_NOT_FOUND', `主表「${main.name}」里找不到关键列「${keyColumn}」`);
  for (const t of attached) {
    if (t.headers.indexOf(keyColumn) < 0) throw new UserError('KEY_COLUMN_NOT_FOUND', `附表「${t.name}」里找不到关键列「${keyColumn}」`);
  }
  warnCaseVariantColumns(tables, warnings);

  const requested = parseList(opts.valueColumns);
  const outHeaders = [...main.headers];
  const used = new Set(outHeaders);
  const mainKeySet = new Set(main.rows.map((r) => String(r[mainKeyIdx] === undefined ? '' : r[mainKeyIdx]).trim()));

  const plans = attached.map((t) => {
    const keyIdx = t.headers.indexOf(keyColumn);
    const wanted = requested.length ? requested : t.headers.filter((h) => h !== keyColumn);
    const added = [];
    const missingColumns = [];
    for (const col of wanted) {
      const sourceIdx = t.headers.indexOf(col);
      if (sourceIdx < 0) {
        missingColumns.push(col);
        continue;
      }
      let outName = col;
      let n = 2;
      while (used.has(outName)) {
        outName = `${col}_${n}`;
        n += 1;
      }
      used.add(outName);
      outHeaders.push(outName);
      added.push({ outName, sourceName: col, sourceIdx });
    }
    if (missingColumns.length) warnings.push(`附表「${t.name}」缺少列：${missingColumns.join('、')}，已跳过`);
    const { map, dupCount, dupRows } = buildKeyMap(t, keyIdx);
    if (dupRows > 0) {
      warnings.push(`附表「${t.name}」有 ${dupRows} 行重复键（取每个键的首行）：${formatDupKeys(dupCount)}`);
    }
    const unmatchedKeys = [...map.keys()].filter((k) => !mainKeySet.has(k));
    return { table: t, keyIdx, map, dupCount, dupRows, added, missingColumns, unmatchedKeys, matchedRows: 0 };
  });

  // 主表每一行都保留；按主表行顺序匹配，每个附表把带入列追加到右侧
  const outRows = main.rows.map((r) => [...r]);
  let matched = 0;
  let unmatched = 0;
  const unmatchedMainKeys = [];
  for (let ri = 0; ri < main.rows.length; ri += 1) {
    if ((ri & 511) === 0) checkCancelled(opts);
    const key = String(main.rows[ri][mainKeyIdx] === undefined ? '' : main.rows[ri][mainKeyIdx]).trim();
    let anyMatch = false;
    for (const p of plans) {
      const hit = p.map.get(key);
      if (hit) {
        anyMatch = true;
        p.matchedRows += 1;
        for (const a of p.added) outRows[ri].push(hit[a.sourceIdx] === undefined || hit[a.sourceIdx] === null ? '' : hit[a.sourceIdx]);
      } else {
        for (let k = 0; k < p.added.length; k += 1) outRows[ri].push('');
      }
    }
    if (anyMatch) matched += 1;
    else {
      unmatched += 1;
      unmatchedMainKeys.push(key === '' ? '（空）' : key);
    }
  }

  const duplicateKeys = plans.reduce((n, p) => n + p.dupRows, 0);
  const unmatchedAttached = plans.reduce((n, p) => n + p.unmatchedKeys.length, 0);
  const missingColumns = plans.flatMap((p) => p.missingColumns);

  const stem = outputStemOf(opts);
  const outBase = stem || `${baseOf(main.input)}-合并`;
  const reportStem = stem || baseOf(main.input);
  const outPath = availablePath(outDir, outBase, '.xlsx', blocked);
  const wb = new ExcelJS.Workbook();
  wb.creator = '指间轻转';
  writeSheet(wb, 'Sheet1', outHeaders, outRows, { numeric: true });
  await saveWorkbook(wb, outPath, main.name);
  blocked.add(path.resolve(outPath));

  // 合并报告 txt
  const lines = [];
  lines.push('指间轻转 · 跨表合并报告');
  lines.push('');
  lines.push('操作：按关键列合并（join）');
  lines.push(`主表：${main.name}（数据 ${main.rows.length} 行）`);
  for (const p of plans) lines.push(`附表：${p.table.name}（数据 ${p.table.rows.length} 行）`);
  lines.push(`关键列：${keyColumn}（按字符串去除首尾空白后匹配）`);
  lines.push('');
  lines.push(`主表行数：${main.rows.length}`);
  lines.push(`匹配的行数：${matched}`);
  lines.push(`未匹配的主表行数：${unmatched}`);
  if (unmatchedMainKeys.length) lines.push(`未匹配的主表键：${formatKeyList(unmatchedMainKeys)}`);
  lines.push('');
  lines.push(`重复键：${duplicateKeys} 行（同一个键取首个，其余行忽略）`);
  if (duplicateKeys === 0) lines.push('  无');
  for (const p of plans) {
    if (p.dupRows > 0) lines.push(`  ${p.table.name}：${p.dupRows} 行 —— ${formatDupKeys(p.dupCount)}`);
  }
  lines.push('');
  lines.push(`未匹配的附表键：${unmatchedAttached} 个（未进入主表结果）`);
  if (unmatchedAttached === 0) lines.push('  无');
  for (const p of plans) {
    if (p.unmatchedKeys.length) lines.push(`  ${p.table.name}：${formatKeyList(p.unmatchedKeys)}`);
  }
  lines.push('');
  lines.push('缺列：');
  if (missingColumns.length === 0) lines.push('  无');
  for (const p of plans) {
    if (p.missingColumns.length) lines.push(`  ${p.table.name}：${p.missingColumns.join('、')}（在附表中找不到，已跳过）`);
  }
  lines.push('');
  lines.push(`输出列（${outHeaders.length}）：${outHeaders.join('、')}`);
  for (const p of plans) {
    const parts = p.added.map((a) => (a.outName === a.sourceName ? a.sourceName : `${a.sourceName}（列名冲突，改名为 ${a.outName}）`));
    lines.push(`  ${p.table.name} 带入的列：${parts.length ? parts.join('、') : '无'}`);
  }
  lines.push('');
  lines.push('说明：');
  lines.push('- 主表每一行都保留；未匹配到附表的行，附表带来的列为空。');
  lines.push('- 键按字符串 trim 后匹配；值中的纯数字或金额（带 ¥/￥ 前缀或千分位逗号，不保留原格式）恢复为数值（无前导零、非科学计数、≤9 位有效数字），前导零（如 0301）、长号码、手机号等保持文本。');
  lines.push('- 附表中同一个键出现多次时只取第一行，其余行忽略（见上方「重复键」）。');
  if (warnings.length) {
    lines.push('');
    lines.push('警告：');
    for (const w of warnings) lines.push(`- ${w}`);
  }
  const reportPath = availablePath(outDir, `${reportStem}-合并报告`, '.txt', blocked);
  await fsp.writeFile(reportPath, lines.join('\n') + '\n', 'utf8');
  blocked.add(path.resolve(reportPath));

  notes.push(`按关键列「${keyColumn}」合并：匹配 ${matched} 行、未匹配 ${unmatched} 行；输出 ${outRows.length} 行 × ${outHeaders.length} 列；数字恢复为数值（无前导零、非科学计数、≤9 位有效数字；带 ¥/￥ 前缀或千分位逗号的金额按数值恢复），前导零、长号码、手机号等保持文本；不写公式。`);
  return {
    ok: true,
    action: 'join',
    output: outPath,
    outputs: [outPath, reportPath],
    report: reportPath,
    totalRows: outRows.length,
    columns: outHeaders,
    matched,
    unmatched,
    duplicateKeys,
    unmatchedAttached,
    missingColumns,
    files: [
      { input: main.input, role: 'main', rows: main.rows.length },
      ...plans.map((p) => ({
        input: p.table.input,
        role: 'attach',
        rows: p.table.rows.length,
        matched: p.matchedRows,
        unmatched: p.unmatchedKeys.length,
        duplicateKeys: p.dupRows,
        missingColumns: [...p.missingColumns],
        columnsAdded: p.added.map((a) => a.outName),
      })),
    ],
    inputs: tables.map((t) => t.input),
    warnings,
    notes,
  };
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

async function doDiff(tables, opts, ctx) {
  const { outDir, blocked, warnings, notes, keyColumn } = ctx;
  const main = tables[0];
  const other = tables[1];
  const mainKeyIdx = main.headers.indexOf(keyColumn);
  if (mainKeyIdx < 0) throw new UserError('KEY_COLUMN_NOT_FOUND', `主表「${main.name}」里找不到关键列「${keyColumn}」`);
  const otherKeyIdx = other.headers.indexOf(keyColumn);
  if (otherKeyIdx < 0) throw new UserError('KEY_COLUMN_NOT_FOUND', `附表「${other.name}」里找不到关键列「${keyColumn}」`);

  const mainInfo = groupRowsByKey(main, mainKeyIdx);
  const otherInfo = groupRowsByKey(other, otherKeyIdx);
  if (mainInfo.dupRows > 0) {
    warnings.push(`主表「${main.name}」有 ${mainInfo.dupRows} 行重复键（同键按出现顺序配对，配不上的多余行进「仅在主表/仅在附表」，不丢行）：${formatDupKeys(mainInfo.dupCount)}`);
  }
  if (otherInfo.dupRows > 0) {
    warnings.push(`附表「${other.name}」有 ${otherInfo.dupRows} 行重复键（同键按出现顺序配对，配不上的多余行进「仅在主表/仅在附表」，不丢行）：${formatDupKeys(otherInfo.dupCount)}`);
  }

  const requested = parseList(opts.valueColumns);
  const compared = [];
  const missingColumns = [];
  if (requested.length) {
    for (const col of requested) {
      if (col === keyColumn) {
        warnings.push(`比对列里的「${col}」是关键列，不参与比对，已跳过`);
        continue;
      }
      const a = main.headers.indexOf(col);
      const b = other.headers.indexOf(col);
      if (a < 0 || b < 0) {
        missingColumns.push(col);
        warnings.push(`比对列「${col}」在${a < 0 ? '主表' : '附表'}里找不到，已跳过`);
        continue;
      }
      compared.push({ col, a, b });
    }
  } else {
    for (let i = 0; i < main.headers.length; i += 1) {
      const h = main.headers[i];
      if (h === keyColumn) continue;
      const b = other.headers.indexOf(h);
      if (b < 0) continue;
      compared.push({ col: h, a: i, b });
    }
  }
  if (compared.length === 0) {
    warnings.push('没有可比较的列（两表除关键列外没有同名列或指定列），仅比对键的存在性');
  }

  const onlyMainRows = [];
  const onlyOtherRows = [];
  const mismatchRows = [];
  const mismatchKeys = new Set();
  let same = 0;
  let paired = 0;
  let i = 0;
  // 第一遍（按主表键出现顺序）：同键组内第 i 行 ↔ 第 i 行配对；主表多余行进「仅在主表」。
  for (const [key, mainRows] of mainInfo.groups) {
    i += 1;
    if ((i & 511) === 0) checkCancelled(opts);
    const otherRows = otherInfo.groups.get(key) || [];
    const n = Math.min(mainRows.length, otherRows.length);
    for (let k = 0; k < n; k += 1) {
      paired += 1;
      let bad = false;
      for (const c of compared) {
        const mv = String(mainRows[k][c.a] === undefined || mainRows[k][c.a] === null ? '' : mainRows[k][c.a]).trim();
        const ov = String(otherRows[k][c.b] === undefined || otherRows[k][c.b] === null ? '' : otherRows[k][c.b]).trim();
        if (!valuesEquivalent(mv, ov)) {
          mismatchRows.push([key, c.col, mv, ov]);
          bad = true;
        }
      }
      if (bad) mismatchKeys.add(key);
      else same += 1;
    }
    for (let k = n; k < mainRows.length; k += 1) onlyMainRows.push(mainRows[k]);
  }
  // 第二遍（按附表键出现顺序）：附表在配对上多出来的行（含附表独有键的全部行）进「仅在附表」。
  for (const [key, otherRows] of otherInfo.groups) {
    const mainCount = mainInfo.groups.has(key) ? mainInfo.groups.get(key).length : 0;
    for (let k = mainCount; k < otherRows.length; k += 1) onlyOtherRows.push(otherRows[k]);
  }
  let common = 0;
  let onlyMainKeys = 0;
  let onlyOtherKeys = 0;
  for (const key of mainInfo.groups.keys()) {
    if (otherInfo.groups.has(key)) common += 1;
    else onlyMainKeys += 1;
  }
  for (const key of otherInfo.groups.keys()) {
    if (!mainInfo.groups.has(key)) onlyOtherKeys += 1;
  }

  const stem = outputStemOf(opts);
  const outBase = stem || `${baseOf(main.input)}-对账差异`;
  const reportStem = stem || baseOf(main.input);
  const outPath = availablePath(outDir, outBase, '.xlsx', blocked);
  const wb = new ExcelJS.Workbook();
  wb.creator = '指间轻转';
  writeSheet(wb, '仅在主表', main.headers, onlyMainRows);
  writeSheet(wb, '仅在附表', other.headers, onlyOtherRows);
  writeSheet(wb, '不一致', [keyColumn, '列', '主表值', '附表值'], mismatchRows);
  await saveWorkbook(wb, outPath, main.name);
  blocked.add(path.resolve(outPath));

  const union = mainInfo.groups.size + onlyOtherKeys;

  const lines = [];
  lines.push('指间轻转 · 对账差异报告');
  lines.push('');
  lines.push('操作：按关键列对账（diff）');
  lines.push(`主表：${main.name}（数据 ${main.rows.length} 行）`);
  lines.push(`附表：${other.name}（数据 ${other.rows.length} 行）`);
  lines.push(`关键列：${keyColumn}（按字符串去除首尾空白后比较）`);
  lines.push(`被比对列（${compared.length}）：${compared.length ? compared.map((c) => c.col).join('、') : '无'}`);
  if (missingColumns.length) lines.push(`缺列（已跳过）：${missingColumns.join('、')}`);
  lines.push('');
  lines.push('工作表行数（不含表头）：');
  lines.push(`  仅在主表：${onlyMainRows.length}`);
  lines.push(`  仅在附表：${onlyOtherRows.length}`);
  lines.push(`  不一致：${mismatchRows.length}`);
  lines.push('');
  lines.push(`汇总：主表 ${main.rows.length} 行（${mainInfo.groups.size} 个键）、附表 ${other.rows.length} 行（${otherInfo.groups.size} 个键）；`);
  lines.push(`  键并集 ${union} 个、共同键 ${common} 个；配对 ${paired} 行（一致 ${same} 行、不一致 ${mismatchRows.length} 个单元格 / ${mismatchKeys.size} 个键）；`);
  lines.push(`  仅在主表 ${onlyMainRows.length} 行、仅在附表 ${onlyOtherRows.length} 行。`);
  lines.push('  一致的行不在差异表中列出。');
  lines.push('');
  lines.push('重复键处理规则：同键按出现顺序配对（第 i 行主表 ↔ 第 i 行附表）；配不上的多余行进「仅在主表」/「仅在附表」；所有行都保留，不丢行。');
  lines.push(`  主表：${mainInfo.dupRows} 行重复键${mainInfo.dupRows ? ` —— ${formatDupKeys(mainInfo.dupCount)}` : ''}`);
  lines.push(`  附表：${otherInfo.dupRows} 行重复键${otherInfo.dupRows ? ` —— ${formatDupKeys(otherInfo.dupCount)}` : ''}`);
  lines.push('');
  lines.push('说明：');
  lines.push('- 只在主表 / 只在附表的键，以及重复键配不上的多余行，列出该表的整行（保留原列）。');
  lines.push('- 「不一致」工作表列为：关键列、列、主表值、附表值；每个值不一致的单元格一行。');
  lines.push('- 值比较规则：两边都能解析为有限数字时按数值是否相等比较（如 "1000.00" 与 "1000.0" 视为一致；去除首尾空格、¥/￥ 前缀与千分位逗号后再解析；不做浮点容差）；否则按去除首尾空白后的字符串比较。');
  lines.push('- 保留 0301、长号码等文本；未参与比较的列不检查。');
  if (warnings.length) {
    lines.push('');
    lines.push('警告：');
    for (const w of warnings) lines.push(`- ${w}`);
  }
  const reportPath = availablePath(outDir, `${reportStem}-对账差异报告`, '.txt', blocked);
  await fsp.writeFile(reportPath, lines.join('\n') + '\n', 'utf8');
  blocked.add(path.resolve(reportPath));

  const sheets = [
    { sheet: '仅在主表', rows: onlyMainRows.length },
    { sheet: '仅在附表', rows: onlyOtherRows.length },
    { sheet: '不一致', rows: mismatchRows.length },
  ];
  notes.push(`对账差异：仅在主表 ${onlyMainRows.length} 行、仅在附表 ${onlyOtherRows.length} 行、不一致 ${mismatchRows.length} 个单元格（${mismatchKeys.size} 个键）、一致 ${same} 行（配对 ${paired} 行）。`);
  notes.push(`重复键处理：同键按出现顺序配对，配不上的多余行进「仅在主表/仅在附表」，不丢行（主表重复键 ${mainInfo.dupRows} 行、附表 ${otherInfo.dupRows} 行）。`);
  notes.push('值比较：两边都能解析为有限数字时按数值是否相等比较（如 1000.00 与 1000.0 一致；兼容 ¥/￥ 前缀与千分位逗号）；否则按 trim 后字符串比较；不做浮点容差。');
  return {
    ok: true,
    action: 'diff',
    output: outPath,
    outputs: [outPath, reportPath],
    report: reportPath,
    totalRows: union,
    columns: compared.map((c) => c.col),
    sheets,
    keys: {
      main: main.rows.length,
      other: other.rows.length,
      mainKeys: mainInfo.groups.size,
      otherKeys: otherInfo.groups.size,
      union,
      common,
      onlyMain: onlyMainRows.length,
      onlyOther: onlyOtherRows.length,
      onlyMainKeys,
      onlyOtherKeys,
      mismatch: mismatchKeys.size,
      mismatchRows: mismatchRows.length,
      same,
      paired,
      dupMain: mainInfo.dupRows,
      dupOther: otherInfo.dupRows,
    },
    files: [
      { input: main.input, role: 'main', rows: main.rows.length, duplicateKeys: mainInfo.dupRows },
      { input: other.input, role: 'attach', rows: other.rows.length, duplicateKeys: otherInfo.dupRows },
    ],
    inputs: [main.input, other.input],
    warnings,
    notes,
  };
}

// ---------------------------------------------------------------------------
// mask
// ---------------------------------------------------------------------------

const RULE_LABELS = {
  phone: '手机号（前 3 后 4）',
  idcard: '身份证（前 6 后 4）',
  bankcard: '银行卡号（前 4 后 4）',
  email: '邮箱（首字符+***@域名）',
  name: '姓名（首字+*）',
  address: '地址（前 6 个字符+***）',
  full: '全部 ***',
};

const BANKCARD_COLUMN_RE = /卡号|银行|账号|account|card/i;

/** 银行卡号：去掉空格/连字符后为 13–19 位纯数字才返回数字串，否则 null。 */
function bankcardDigits(s) {
  const d = String(s).replace(/[\s-]/g, '');
  return /^\d{13,19}$/.test(d) ? d : null;
}

/**
 * auto 模式的逐格规则识别（先看手机号/身份证列名，再看银行卡，最后看列名语义）。
 * 银行卡：① 列名含 卡号/银行/账号/account/card 且值 13–19 位数字（可含空格/连字符）；② 无关键词但值 16–19 位纯数字。
 * 10–15 位编号（订单号等）不命中银行卡（避免误伤）；空串等不会到这里。
 */
function detectAutoRule(s, column) {
  if (/^1[3-9]\d{9}$/.test(s)) return 'phone';
  const col = String(column || '').toLowerCase();
  if (/身份证|idcard/.test(col) && /^\d{17}[\dXx]$/.test(s)) return 'idcard';
  if (BANKCARD_COLUMN_RE.test(col) && bankcardDigits(s)) return 'bankcard';
  if (/^\d{16,19}$/.test(s)) return 'bankcard';
  if (/^\d{17}[\dXx]$/.test(s)) return 'idcard';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return 'email';
  if (/姓名|名字/.test(col) || col.includes('name')) return 'name';
  if (/地址|住址/.test(col) || col.includes('address')) return 'address';
  return 'full';
}

/** 按指定规则脱敏一个已 trim 的非空字符串；形状不符合该规则时一律 ***（不泄露）。 */
function applyMaskRule(s, rule) {
  const chars = Array.from(s);
  switch (rule) {
    case 'phone':
      if (/^1[3-9]\d{9}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(7);
      return '***';
    case 'idcard':
      if (/^\d{17}[\dXx]$/.test(s)) return s.slice(0, 6) + '********' + s.slice(-4);
      return '***';
    case 'bankcard': {
      const d = bankcardDigits(s);
      if (d) return d.slice(0, 4) + '****' + d.slice(-4);
      return '***';
    }
    case 'email': {
      const at = s.lastIndexOf('@');
      if (at > 0 && at < s.length - 1) return chars[0] + '***@' + s.slice(at + 1);
      return '***';
    }
    case 'name':
      if (chars.length === 0) return '';
      if (chars.length === 1) return '*';
      return chars[0] + '*';
    case 'address':
      return chars.slice(0, 6).join('') + '***';
    case 'full':
    default:
      return '***';
  }
}

/** 对一张表按 maskColumns 脱敏：返回新 headers/rows、每列规则统计、未命中/未脱敏的列。 */
function maskTable(table, maskColumns, mode, warnings) {
  const headers = [...table.headers];
  const rows = table.rows.map((r) => [...r]);
  const maskedColumns = [];
  const missingColumns = [];
  const autoNamed = table.autoNamedHeaderCols instanceof Set ? table.autoNamedHeaderCols : new Set();
  const hasRows = rows.length > 0;
  for (const col of maskColumns) {
    // 表头已在 normalizeHeaders 里 trim：这里就是「去首尾空格精确匹配」。
    let idx = table.headers.indexOf(col);
    let matchedName = col;
    if (idx < 0) {
      // 仅大小写不同且唯一 → 按该列脱敏并 warning；匹配到多列 → 无法确定，按找不到处理（未脱敏）。
      const lower = String(col).toLowerCase();
      const cands = [];
      for (let i = 0; i < table.headers.length; i += 1) {
        if (String(table.headers[i]).toLowerCase() === lower) cands.push(i);
      }
      if (cands.length === 1) {
        idx = cands[0];
        matchedName = table.headers[idx];
        warnings.push(`${table.name}：maskColumns 列「${col}」与表头「${matchedName}」仅大小写不同，已按唯一匹配的列「${matchedName}」脱敏`);
      } else if (cands.length > 1) {
        missingColumns.push(col);
        warnings.push(`${table.name}：maskColumns 列「${col}」按大小写不敏感匹配到多列（${cands.map((i) => `「${table.headers[i]}」`).join('、')}），无法确定是哪一列，已跳过（该列未脱敏，数据保持原样）`);
        continue;
      }
    }
    if (idx < 0) {
      missingColumns.push(col);
      warnings.push(`${table.name}：maskColumns 指定的列「${col}」在表头里找不到，已跳过（该列未脱敏，数据保持原样）`);
      continue;
    }
    if (autoNamed.has(idx)) {
      // 表头原本为空，只是自动命名为「列N」：不算真实列名，不能当作有效脱敏列。
      missingColumns.push(col);
      warnings.push(`${table.name}：maskColumns 指定的列「${col}」命中的是空表头列（第 ${idx + 1} 列，自动命名「${table.headers[idx]}」），已跳过（该列未脱敏，数据保持原样）`);
      continue;
    }
    if (!hasRows) {
      // 只有表头没有数据行：没有可脱敏的数据（调用方会判该文件不输出「-脱敏.xlsx」）。
      warnings.push(`${table.name}：数据表没有数据行，列「${col}」没有可脱敏的数据`);
      continue;
    }
    // 重复同名列（normalizeHeaders 会改名为「手机号_2」「手机号_3」…）：一并脱敏，不能只脱第一列（RE-19）。
    const targets = [{ idx, name: matchedName }];
    for (let j = 0; j < table.headers.length; j += 1) {
      if (j === idx) continue;
      if (new RegExp(`^${String(matchedName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_\\d+$`).test(String(table.headers[j]))) {
        targets.push({ idx: j, name: table.headers[j] });
      }
    }
    if (targets.length > 1) {
      warnings.push(`${table.name}：列「${matchedName}」有重复同名列（${targets.slice(1).map((t) => `「${t.name}」`).join('、')}），已一并脱敏`);
    }
    for (const target of targets) {
      const rules = {};
      let masked = 0;
      for (let ri = 0; ri < rows.length; ri += 1) {
        const raw = rows[ri][target.idx] === undefined || rows[ri][target.idx] === null ? '' : String(rows[ri][target.idx]);
        const trimmed = raw.trim();
        if (trimmed === '') continue; // 空单元格保持原样
        const rule = mode === 'auto' ? detectAutoRule(trimmed, matchedName) : mode;
        rules[rule] = (rules[rule] || 0) + 1;
        masked += 1;
        rows[ri][target.idx] = applyMaskRule(trimmed, rule);
      }
      if (masked === 0) warnings.push(`${table.name}：列「${target.name}」没有非空值可脱敏（输出中该列保持原样）`);
      maskedColumns.push({ column: target.name, requested: col, mode, rules, masked });
    }
  }
  const maskedRequested = new Set(maskedColumns.map((m) => m.requested));
  const unmaskedColumns = maskColumns.filter((col) => !maskedRequested.has(col));
  return { headers, rows, maskedColumns, missingColumns, unmaskedColumns };
}

function buildMaskReport(filesInfo, maskMode, outDir) {
  const lines = [];
  lines.push('指间轻转 · 脱敏报告');
  lines.push('');
  lines.push(`脱敏方式：${maskMode === 'auto' ? 'auto（逐格自动识别）' : `${maskMode}（强制）`}`);
  lines.push(`输出目录：${outDir}`);
  lines.push(`输入表格：${filesInfo.length} 份`);
  for (const f of filesInfo) {
    lines.push('');
    lines.push(`■ ${f.input}`);
    if (f.ok === false) {
      lines.push(`  未输出脱敏文件（${f.code}）：${f.error}`);
      lines.push(`  数据 ${f.rows} 行；请求的列在本表中一个都命不中，未生成任何 -脱敏.xlsx（未脱敏数据不会以「脱敏」文件名交付）`);
      if (f.missingColumns.length) lines.push(`  未找到的列：${f.missingColumns.map((c) => `「${c}」`).join('、')}（已跳过）`);
      if (f.unmaskedColumns.length) lines.push(`  未脱敏的列（已跳过；未输出文件）：${f.unmaskedColumns.map((c) => `「${c}」`).join('、')}`);
      continue;
    }
    lines.push(`  输出：${f.output}（工作表：${f.sheet}；数据 ${f.rows} 行）`);
    if (f.maskedColumns.length === 0) lines.push('  列规则：无（没有选中可脱敏的列）');
    for (const info of f.maskedColumns) {
      const parts = Object.entries(info.rules).map(([rule, count]) => `${RULE_LABELS[rule] || rule} ${count} 行`).join('、');
      const modeText = info.mode === 'auto' ? 'auto（逐格识别）' : `强制 ${info.mode}`;
      lines.push(`  列「${info.column}」：${modeText} → ${parts || '无数据'}（共脱敏 ${info.masked} 行）`);
    }
    if (f.missingColumns.length) lines.push(`  未找到的列：${f.missingColumns.map((c) => `「${c}」`).join('、')}（已跳过；这些列未脱敏，输出中保持原样）`);
    if (f.unmaskedColumns.length) lines.push(`  未脱敏的列（已跳过，输出中保持原样）：${f.unmaskedColumns.map((c) => `「${c}」`).join('、')}`);
  }
  lines.push('');
  lines.push('说明：');
  lines.push('- 每一份输入表单独输出为 <原名>-脱敏.xlsx；原文件不改动、不覆盖，重名自动追加 -2/-3。');
  lines.push('- maskColumns 去首尾空格精确匹配表头；仅大小写不同且唯一的列名自动匹配并 warning。');
  lines.push('- 一张表里请求的列一个都命不中（找不到 / 数据表 0 数据行 / 命中的都是空表头列）→ 该表不输出 -脱敏.xlsx，文件项标记 MASK_COLUMNS_NOT_FOUND；全部文件都如此时先写本报告再抛错。');
  lines.push('- 部分列找不到时仍输出，但未脱敏的列会被跳过并在此与 warnings 中列明；这些列的数据在输出中保持原样（未脱敏）。');
  lines.push('- auto 逐格判断：11 位手机号留前 3 后 4；18 位身份证留前 6 后 4；邮箱留首字符+***@域名；');
  lines.push('  银行卡：列名含 卡号/银行/账号/account/card 且值 13–19 位数字（可含空格/连字符），或无列名关键词但值 16–19 位纯数字 → 留前 4 后 4（如 6222****1234）；10–15 位编号不按银行卡；');
  lines.push('  列名含 姓名/名字/name 留首字+*（两字及以上；单字只留 *）；列名含 地址/住址/address 留前 6 个字符+***；');
  lines.push('  其他/无法识别一律 ***。');
  lines.push('- 非 auto 模式（phone/name/address/email/idcard/bankcard/full）：选中列按指定规则强制脱敏；不符合该规则形状的值一律 ***（不泄露）。');
  lines.push('  强制 bankcard：去掉空格/连字符后为 13–19 位纯数字 → 留前 4 后 4；其余一律 ***。');
  lines.push('- 空单元格保持不变；未选中的列保持原样。');
  return lines.join('\n') + '\n';
}

async function doMask(tables, opts, ctx) {
  const { outDir, blocked, warnings, notes, maskColumns, maskMode } = ctx;
  const filesInfo = [];
  const outputs = [];
  const allColumns = [];
  const seenCols = new Set();
  const addUnique = (arr, v) => {
    if (!arr.includes(v)) arr.push(v);
  };
  const missingAll = [];
  const unmaskedAll = [];
  const failedInfos = [];
  for (let i = 0; i < tables.length; i += 1) {
    checkCancelled(opts);
    const t = tables[i];
    const res = maskTable(t, maskColumns, maskMode, warnings);
    for (const c of res.missingColumns) addUnique(missingAll, c);
    for (const c of res.unmaskedColumns) addUnique(unmaskedAll, c);
    const sheetName = t.ext === '.xlsx' ? sheetNameOf(t.sheetName || 'Sheet1', 'Sheet1') : 'Sheet1';
    if (res.maskedColumns.length === 0 || res.missingColumns.length > 0) {
      // 请求的列有任何一个未命中（或一个都用不上）→ 绝不输出名为「-脱敏.xlsx」却带未脱敏列的文件（R4C-04 / RE-02）。
      const missing = res.missingColumns.length ? `找不到：${res.missingColumns.join('、')}` : '';
      const why = res.rows.length === 0 ? '数据表没有数据行' : (!missing ? '请求的列均未命中有效表头（找不到 / 空表头 / 大小写匹配不唯一）' : '');
      const error = `${t.name}：maskColumns 指定的列在本表中未全部命中（请求：${maskColumns.join('、')}${missing ? `；${missing}` : ''}${why ? `；${why}` : ''}），未输出脱敏文件（避免未脱敏的列以「脱敏」文件名交付）`;
      warnings.push(`${t.name}：未输出脱敏文件（MASK_COLUMNS_NOT_FOUND）—— ${error}`);
      const info = {
        input: t.input,
        ok: false,
        code: 'MASK_COLUMNS_NOT_FOUND',
        error,
        rows: res.rows.length,
        sheet: sheetName,
        columns: res.headers,
        maskedColumns: [],
        missingColumns: res.missingColumns,
        unmaskedColumns: res.unmaskedColumns,
      };
      filesInfo.push(info);
      failedInfos.push(info);
      continue;
    }
    const wb = new ExcelJS.Workbook();
    wb.creator = '指间轻转';
    writeSheet(wb, sheetName, res.headers, res.rows);
    const outPath = availablePath(outDir, `${baseOf(t.input)}-脱敏`, '.xlsx', blocked);
    await saveWorkbook(wb, outPath, t.name);
    blocked.add(path.resolve(outPath));
    outputs.push(outPath);
    for (const h of res.headers) {
      if (!seenCols.has(h)) {
        seenCols.add(h);
        allColumns.push(h);
      }
    }
    filesInfo.push({
      input: t.input,
      ok: true,
      output: outPath,
      rows: res.rows.length,
      sheet: sheetName,
      columns: res.headers,
      maskedColumns: res.maskedColumns,
      missingColumns: res.missingColumns,
      unmaskedColumns: res.unmaskedColumns,
    });
  }

  if (unmaskedAll.length) {
    warnings.push(`以下列未脱敏（maskColumns 指定的列在部分表中找不到、为空表头或没有数据行，已跳过；这些列的数据在输出中保持原样）：${unmaskedAll.join('、')}`);
  }
  if (failedInfos.length) {
    warnings.push(`有 ${failedInfos.length} 个文件未输出脱敏文件（共 ${filesInfo.length} 个）：${failedInfos.map((f) => `${path.basename(f.input)}（${f.code}）`).join('、')}；详见脱敏报告`);
  }

  const reportPath = availablePath(outDir, '脱敏报告', '.txt', blocked);
  await fsp.writeFile(reportPath, buildMaskReport(filesInfo, maskMode, outDir), 'utf8');
  blocked.add(path.resolve(reportPath));
  outputs.push(reportPath);

  if (failedInfos.length === filesInfo.length) {
    // 全部文件都没有可脱敏的列：报告已写，抛 MASK_COLUMNS_NOT_FOUND（与其它动作「先写报告再抛」一致）。
    const first = failedInfos[0];
    throw new UserError('MASK_COLUMNS_NOT_FOUND', first.error);
  }

  if (outputStemOf(opts)) {
    notes.push('mask 按输入表逐份输出 <原名>-脱敏.xlsx，outputName 未使用。');
  }
  const okCount = filesInfo.length - failedInfos.length;
  notes.push(failedInfos.length
    ? `已脱敏 ${okCount} 张表；${failedInfos.length} 张表未输出脱敏文件（见 warnings 与脱敏报告）；每份输入表单独输出，原文件未改动；规则见脱敏报告.txt。`
    : `已脱敏 ${okCount} 张表；每份输入表单独输出，原文件未改动；规则见脱敏报告.txt。`);
  return {
    ok: true,
    action: 'mask',
    output: outputs[0],
    outputs,
    report: reportPath,
    totalRows: filesInfo.reduce((n, f) => n + (f.rows || 0), 0),
    columns: allColumns,
    files: filesInfo,
    inputs: tables.map((t) => t.input),
    failed: failedInfos.length,
    missingColumns: missingAll,
    unmaskedColumns: unmaskedAll,
    warnings,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 主函数：mergeTables
// ---------------------------------------------------------------------------

/**
 * O10 跨表合并/对账/脱敏。按 action 分派：append（默认）/ join / diff / mask。
 * 返回 ok:true 与各 action 的结果字段；错误抛 UserError（带 code）。
 */
export async function mergeTables(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const outDir = requireOutDir(opts);
  const action = pickEnum(opts.action, ACTIONS, 'append', 'INVALID_ACTION', '操作');
  const maskMode = pickEnum(opts.maskMode, MASK_MODES, 'auto', 'INVALID_MASK_MODE', '脱敏方式');
  const skipRows = parseSkipRows(opts.skipRows);
  checkCancelled(opts);

  // 输入文件先统一校验（存在、类型、大小），再按 action 处理
  for (const f of files) {
    const st = await assertFile(f);
    const name = path.basename(f);
    if (!TABLE_EXTS.has(extOf(f))) {
      throw new UserError('UNSUPPORTED_FILE', `跨表处理只支持 .xlsx / .csv / .tsv 文件：${name}`);
    }
    if (st.size > MAX_TABLE_MERGE_FILE_BYTES) {
      throw new UserError('FILE_TOO_LARGE', `${name} 超过 50 MB，超出跨表处理的单文件上限（50 MB）`);
    }
  }

  const keyColumn = typeof opts.keyColumn === 'string' ? opts.keyColumn.trim() : '';
  const maskColumns = parseList(opts.maskColumns);
  if (action === 'join' || action === 'diff') {
    if (!keyColumn) throw new UserError('KEY_COLUMN_REQUIRED', '请填写关键列（join / diff 必填，如 学号、运单号）');
    if (files.length < 2) throw new UserError('NEED_TWO_TABLES', '这一步至少需要两份表格（主表 + 附表）；请再添加一份');
  }
  if (action === 'mask' && maskColumns.length === 0) {
    throw new UserError('NO_MASK_COLUMNS', '请填写要脱敏的列（逗号分隔，如 姓名,电话,地址）');
  }

  const warnings = [];
  const notes = [];
  const blocked = new Set(files.map((f) => path.resolve(f)));
  const ctx = { outDir, blocked, warnings, notes, keyColumn, maskColumns, maskMode };
  if (skipRows > 0) notes.push(`已对 xlsx 输入跳过前 ${skipRows} 行（skipRows）后再取表头/数据；CSV/TSV 输入保持旧行为（不跳行）。`);

  if (action === 'diff') {
    if (files.length > 2) {
      warnings.push(`diff 只比较前两份表，其余 ${files.length - 2} 份已忽略：${files.slice(2).map((f) => path.basename(f)).join('、')}`);
    }
    const tables = await loadTables(files.slice(0, 2), opts, warnings, skipRows);
    return doDiff(tables, opts, ctx);
  }

  const tables = await loadTables(files, opts, warnings, skipRows);
  if (action === 'append') return doAppend(tables, opts, ctx);
  if (action === 'join') return doJoin(tables, opts, ctx);
  return doMask(tables, opts, ctx);
}
