// 指间轻转 · P21 PDF 表单 CSV/Excel 批量填写（fillPdfBatch）
// 依赖：exceljs（数据表 .csv / .xlsx）、pdf-extra.mjs（listPdfFormFields / fillPdfForm）、files.mjs。
//
// 流程：表头行 → 列名；每行数据生成一份填写好的 PDF（值按列名与模板字段名匹配）。
// 匹配：先精确（字段名 === 列名），matchLoose 时再去空格/下划线/大小写匹配（先精确后宽松）；
//       一个列宽松命中多个字段、或两个列命中同一字段 → 记 ambiguous，不填；
//       未匹配的表头列 → unmatched；模板中可填写但未匹配到列的字段 → missing（保持模板原值）。
// 类型映射：checkbox 接受 true/false/1/0/yes/no/是/否/✓/x 等；dropdown/radio/optionlist 按选项文本匹配
//           （下拉/列表多选可用逗号、分号或竖线分隔多值）；找不到选项或值无法识别 → 不填该字段并记入报告。
// 多复选框组：模板里多个 checkbox 字段名去掉结尾 yes/no/是/否/true/false/y/n/1/0 后基名相同、且同时含是/否两侧
//           （如 背调_yes/背调_no、beidiao-yes/beidiao-no、是否同意背调-是/-否）时视为一组：
//           表头列名与基名匹配（精确 / 宽松 / 列名以基名结尾），值 是/yes/true/1/同意/√/x → 选是侧，
//           否/no/false/0/不同意/空 → 选否侧；选中侧 true、其余 false；无法识别 → 全部不勾并记入报告。
//           单 checkbox 字段（或组不成立时的带后缀字段）保持旧行为：列名匹配字段名、值真假。
// 空单元格：跳过（保持模板原值）。
// 输出：<outDir>/<模板基名>-批量填写/（uniqueDir，不覆盖已有目录）；文件名用 nameColumn（支持 {列名} 多列模板，
//       如 {工号}_{姓名}_入职登记表；无花括号按单列名；留空自动找 文件名/name/filename 列），为空/缺列/未命中用 行N
//       （N 为数据表里的实际行号，表头为第一条非空行）；带花括号的模板缺列时该位置留空并进 warnings。
//       字段匹配报告.txt 逐行记录。
// 行级失败不中断其它行；全部行失败 → 写报告后抛首个错误。
// 模板文件只读，绝不改写；每行填充经 pdf-extra.fillPdfForm（flatten 透传）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import { assertFile, assertFiles, baseOf, ensureDir, extOf, isPdf, safeName, uniqueDir, uniquePath } from './files.mjs';
import { listPdfFormFields, fillPdfForm } from './pdf-extra.mjs';
import { decodeTextBuffer, detectInputDelimiter, parseDelimitedRows } from './table-tools.mjs';

const DATA_EXTS = new Set(['.csv', '.xlsx']);
const FILLABLE_TYPES = new Set(['text', 'checkbox', 'dropdown', 'radio', 'optionlist']);
// 复选框真值/假值（小写比较）；fillPdfForm 自身只认部分真值，这里先归一为 boolean 再传。
const TRUE_TOKENS = new Set(['true', '1', 'yes', 'y', 'on', '是', '对', '✓', '√', 'x', 'checked', '✔']);
const FALSE_TOKENS = new Set(['false', '0', 'no', 'n', 'off', '否', '✗', '×', '✘', 'unchecked']);
const MULTI_SPLIT = /[,，;；|]/;

function msgOf(err) {
  return String((err && err.message) || err || '');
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

/** 字段名/列名规范化：去空白（含全角空格）与下划线、小写。 */
function normName(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[\s_]+/g, '').toLowerCase();
}

/**
 * 读取数据表（.csv / .xlsx），返回 { columns:[{index,name}], rows:[{rowNumber, values:[]}], emptyHeaderCols:[列号], headerRowNumber }。
 * 第一条非空行作表头；全空行跳过；数据行 values 统一为去首尾空白的字符串。
 */
async function readDataTable(dataFile) {
  const ext = extOf(dataFile);
  if (!DATA_EXTS.has(ext)) {
    throw new UserError('DATA_UNSUPPORTED', `批量填写的数据表只支持 .csv / .xlsx 文件：${path.basename(String(dataFile || ''))}`);
  }
  await assertFile(dataFile);
  const rawRows = [];
  let maxCols = 0;
  if (ext === '.csv') {
    // CSV：读 Buffer → 编码探测（BOM → 严格 UTF-8 → UTF-16LE/BE → GB18030）→ 共用分隔文本解析器。
    // 解码出现 U+FFFD/无效字节直接报 DATA_ENCODING_UNSUPPORTED；引号未闭合报 CSV_UNTERMINATED_QUOTE。
    // 绝不把乱码填进 PDF 字段或拼进文件名。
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
  if (!rows.length) throw new UserError('NO_DATA_ROWS', '数据表只有表头，没有可填写的数据行');

  return { columns, rows, emptyHeaderCols, headerRowNumber: header.rowNumber };
}

// 复选框组：字段名结尾的「是/否」侧后缀（可带 _ - 空格分隔），去掉后缀后的基名决定是否同组。
const CHECKBOX_SIDE_RE = /^(.*?)[\s_-]*(yes|no|true|false|是|否|y|n|1|0)$/i;
const YES_SIDES = new Set(['yes', 'true', '是', 'y', '1']);

/** 字段名 → { base(去后缀基名), key(规范化基名), side('yes'|'no') }；无侧后缀返回 null。 */
function checkboxSideOfName(name) {
  const m = CHECKBOX_SIDE_RE.exec(String(name || ''));
  if (!m) return null;
  const base = String(m[1] || '').replace(/[\s_-]+$/, '');
  const key = normName(base);
  if (!base || !key) return null;
  return { base, key, side: YES_SIDES.has(m[2].toLowerCase()) ? 'yes' : 'no' };
}

/**
 * 找出多复选框组：同基名、至少 2 个字段、且同时存在是侧与否侧字段。
 * 单字段 / 只有一侧字段的「组」不成立，保持旧单字段行为。
 */
function buildCheckboxGroups(fillable) {
  const byKey = new Map();
  for (const f of fillable) {
    if (f.type !== 'checkbox') continue;
    const s = checkboxSideOfName(f.name);
    if (!s) continue;
    if (!byKey.has(s.key)) byKey.set(s.key, { base: s.base, key: s.key, members: [] });
    byKey.get(s.key).members.push({ field: f, side: s.side });
  }
  const groups = [];
  for (const g of byKey.values()) {
    if (g.members.length < 2) continue;
    const yesFields = g.members.filter((x) => x.side === 'yes').map((x) => x.field.name);
    const noFields = g.members.filter((x) => x.side === 'no').map((x) => x.field.name);
    if (!yesFields.length || !noFields.length) continue;
    groups.push({ base: g.base, key: g.key, fields: g.members.map((x) => x.field.name), yesFields, noFields });
  }
  return groups;
}

/**
 * 列 ↔ 字段匹配。
 * 阶段一（旧规则）：列名精确 / 宽松（忽略大小写空格下划线）匹配单个 fillable 字段（含组成员字段，
 *   所以列名精确写「背调_是」等组内字段名时仍按单字段旧行为处理）。
 * 阶段二：仍未匹配的列尝试匹配多复选框组基名——精确 / 宽松 / 表头列名以基名结尾（如「是否同意背调」↔「背调」组）。
 * 返回 { fillable, unfillable, matched:[{column,field,loose,columnIndex}(组项另带 group/fields/yesFields/noFields/matchType)],
 *        unmatched:[列名], missing:[字段名], ambiguous:[{column,candidates,reason}], groups }。
 */
function matchColumns(columns, fields, matchLoose) {
  const fillable = fields.filter((f) => FILLABLE_TYPES.has(f.type) && !f.readOnly);
  const fillableSet = new Set(fillable);
  const unfillable = fields.filter((f) => !fillableSet.has(f));
  const groups = buildCheckboxGroups(fillable);
  const matched = [];
  const unmatched = [];
  const ambiguous = [];
  const usedBy = new Map(); // fieldName -> columnName
  const pending = [];

  // 阶段一：列 ↔ 单个字段（与原实现一致）
  for (const col of columns) {
    const exact = fillable.filter((f) => f.name === col.name);
    let cands = exact;
    let loose = false;
    if (!cands.length && matchLoose) {
      const key = normName(col.name);
      if (key) {
        cands = fillable.filter((f) => normName(f.name) === key);
        loose = true;
      }
    }
    if (!cands.length) {
      pending.push(col);
      continue;
    }
    if (cands.length > 1) {
      ambiguous.push({ column: col.name, candidates: cands.map((f) => f.name), reason: '表头宽松匹配命中多个字段' });
      continue;
    }
    const field = cands[0];
    if (usedBy.has(field.name)) {
      ambiguous.push({
        column: col.name,
        candidates: [field.name],
        reason: `字段「${field.name}」已被列「${usedBy.get(field.name)}」匹配`,
      });
      continue;
    }
    usedBy.set(field.name, col.name);
    matched.push({ column: col.name, field: field.name, loose, columnIndex: col.index });
  }

  // 阶段二：未匹配列 ↔ 多复选框组
  const matchedGroupByKey = new Map(); // group key -> column name
  for (const col of pending) {
    if (!groups.length) {
      unmatched.push(col.name);
      continue;
    }
    const cn = normName(col.name);
    let cands = groups.filter((g) => g.base === col.name);
    let matchType = 'exact';
    if (!cands.length && matchLoose && cn) {
      cands = groups.filter((g) => g.key === cn);
      if (cands.length) matchType = 'loose';
    }
    if (!cands.length && matchLoose && cn.length >= 2) {
      const bySuffix = groups.filter((g) => g.key.length >= 2 && cn.length > g.key.length && cn.endsWith(g.key));
      if (bySuffix.length === 1) {
        cands = bySuffix;
        matchType = 'contains';
      } else if (bySuffix.length > 1) {
        ambiguous.push({
          column: col.name,
          candidates: bySuffix.map((g) => g.fields.join('、')),
          reason: '表头列名以多个复选框组基名结尾',
        });
        continue;
      }
    }
    if (!cands.length) {
      unmatched.push(col.name);
      continue;
    }
    if (cands.length > 1) {
      ambiguous.push({
        column: col.name,
        candidates: cands.map((g) => g.fields.join('、')),
        reason: '表头同时匹配多个复选框组',
      });
      continue;
    }
    const g = cands[0];
    if (matchedGroupByKey.has(g.key)) {
      ambiguous.push({
        column: col.name,
        candidates: g.fields.slice(),
        reason: `复选框组「${g.base}」已被列「${matchedGroupByKey.get(g.key)}」匹配`,
      });
      continue;
    }
    const usedMember = g.fields.find((fn) => usedBy.has(fn));
    if (usedMember) {
      ambiguous.push({
        column: col.name,
        candidates: g.fields.slice(),
        reason: `字段「${usedMember}」已被列「${usedBy.get(usedMember)}」匹配`,
      });
      continue;
    }
    matchedGroupByKey.set(g.key, col.name);
    for (const fn of g.fields) usedBy.set(fn, col.name);
    matched.push({
      column: col.name,
      field: g.base,
      loose: matchType !== 'exact',
      columnIndex: col.index,
      group: true,
      matchType,
      fields: g.fields.slice(),
      yesFields: g.yesFields.slice(),
      noFields: g.noFields.slice(),
    });
  }

  const missing = fillable.filter((f) => !usedBy.has(f.name)).map((f) => f.name);
  return { fillable, unfillable, matched, unmatched, missing, ambiguous, groups };
}

function mapCheckboxValue(raw) {
  const key = String(raw).trim().toLowerCase();
  if (TRUE_TOKENS.has(key)) return { ok: true, value: true };
  if (FALSE_TOKENS.has(key)) return { ok: true, value: false };
  return { ok: false, reason: `勾选值无法识别：${raw}（可填 true/false/1/0/yes/no/是/否/✓/x 等）` };
}

// 多复选框组的值映射：在单字段真/假值之外接受「同意/不同意」；空值按否侧处理。
const GROUP_TRUE_TOKENS = new Set([...TRUE_TOKENS, '同意']);
const GROUP_FALSE_TOKENS = new Set([...FALSE_TOKENS, '不同意']);

/** 组列的值 → { ok:true, side:'yes'|'no' } 或 { ok:false, reason }（无法识别 → 全部不勾）。 */
function mapCheckboxGroupValue(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (text === '') return { ok: true, side: 'no' };
  const key = text.toLowerCase();
  if (GROUP_TRUE_TOKENS.has(key)) return { ok: true, side: 'yes' };
  if (GROUP_FALSE_TOKENS.has(key)) return { ok: true, side: 'no' };
  return { ok: false, reason: `复选框组勾选值无法识别：${raw}（可填 是/否/true/false/1/0/同意/不同意/√/x；空视为否）` };
}

function mapOptionField(field, raw) {
  const value = String(raw).trim();
  const options = Array.isArray(field.options) ? field.options.map((o) => String(o)) : [];
  const find = (one) => {
    const exact = options.find((o) => o === one);
    if (exact !== undefined) return { value: exact };
    const low = one.toLowerCase();
    const ci = options.filter((o) => o.toLowerCase() === low);
    if (ci.length === 1) return { value: ci[0] };
    if (!ci.length) return { error: `选项不存在：${one}（可选：${options.join('、') || '无'}）` };
    return { error: `选项有多个候选：${ci.join('、')}` };
  };

  if (field.type === 'radio') {
    const r = find(value);
    return r.error ? { ok: false, reason: r.error } : { ok: true, value: r.value };
  }

  const multiAllowed = Boolean(field.multiSelect);
  // 整值优先（选项文本本身可能含逗号等分隔符）
  const whole = find(value);
  if (!whole.error) {
    return { ok: true, value: multiAllowed ? [whole.value] : whole.value };
  }
  const parts = value.split(MULTI_SPLIT).map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1) {
    if (!multiAllowed) return { ok: false, reason: `该字段只能选择一个选项（收到 ${parts.length} 个值：${parts.join('、')}）` };
    const picked = [];
    for (const p of parts) {
      const r = find(p);
      if (r.error) return { ok: false, reason: r.error };
      picked.push(r.value);
    }
    return { ok: true, value: picked };
  }
  return { ok: false, reason: whole.error };
}

/** 单元格文本 → fillPdfForm 接受的值：text 字符串；checkbox boolean；dropdown/radio/optionlist 选项文本（多选为数组）。 */
function mapFieldValue(field, raw) {
  const value = String(raw).trim();
  if (field.type === 'checkbox') return mapCheckboxValue(value);
  if (field.type === 'text') return { ok: true, value };
  if (field.type === 'dropdown' || field.type === 'radio' || field.type === 'optionlist') return mapOptionField(field, value);
  return { ok: false, reason: `不支持的字段类型：${field.type}` };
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

function emitProgress(opts, current, total, file, stage) {
  if (opts && typeof opts.onProgress === 'function') {
    try {
      opts.onProgress({ current, total, file, stage });
    } catch {
      /* 进度回调异常不影响主流程 */
    }
  }
}

function buildReport(info) {
  const {
    templateFile, dataFile, total, filled, failed, shape, nameColumnNote, emptyHeaderCols, items, warnings,
  } = info;
  const lines = [];
  lines.push('指间轻转 · PDF 表单批量填写 · 字段匹配报告');
  lines.push('');
  lines.push(`模板：${templateFile}`);
  lines.push(`数据表：${dataFile}`);
  lines.push(`数据行数：${total}    成功：${filled}    失败：${failed}`);
  lines.push('');
  lines.push('【列与字段匹配】');
  lines.push(`已匹配的列（${shape.matched.length}）：`);
  if (!shape.matched.length) lines.push('  （无）');
  for (const m of shape.matched) {
    if (m.group) {
      const how = m.matchType === 'exact'
        ? '精确匹配复选框组基名'
        : m.matchType === 'contains'
          ? '表头列名以复选框组基名结尾'
          : '宽松匹配：忽略大小写/空格/下划线';
      lines.push(`  - 列「${m.column}」→ 复选框组「${m.field}」（字段：${m.fields.join('、')}；${how}）`);
    } else {
      lines.push(`  - 列「${m.column}」→ 字段「${m.field}」（${m.loose ? '宽松匹配：忽略大小写/空格/下划线' : '精确匹配'}）`);
    }
  }
  lines.push(`未匹配的表头列（${shape.unmatched.length}，未填写）：`);
  if (!shape.unmatched.length) lines.push('  （无）');
  for (const c of shape.unmatched) lines.push(`  - 列「${c}」`);
  lines.push(`有歧义的列（${shape.ambiguous.length}，未填写）：`);
  if (!shape.ambiguous.length) lines.push('  （无）');
  for (const a of shape.ambiguous) {
    lines.push(`  - 列「${a.column}」→ 候选字段：${a.candidates.join('、')}（${a.reason}）`);
  }
  lines.push(`模板中未匹配到列的字段（${shape.missing.length}，保持模板原值）：`);
  if (!shape.missing.length) lines.push('  （无）');
  for (const f of shape.missing) lines.push(`  - 字段「${f}」`);
  lines.push(`不可填写 / 只读的字段（${shape.unfillable.length}，保持模板原值）：`);
  if (!shape.unfillable.length) lines.push('  （无）');
  for (const f of shape.unfillable) lines.push(`  - 字段「${f.name}」（${f.type}${f.readOnly ? '，只读' : ''}）`);
  lines.push(`数据表没有表头的列（已忽略）：${emptyHeaderCols.length ? emptyHeaderCols.join('、') : '无'}`);
  lines.push(`文件名命名列：${nameColumnNote}`);
  lines.push('');
  lines.push('说明：');
  lines.push('  - 空单元格跳过，保持模板原值。');
  lines.push('  - 复选框接受 true/false/1/0/yes/no/是/否/✓/x 等；无法识别的值不填并记录在下面。');
  lines.push('  - 多复选框组（字段名去掉结尾 yes/no/是/否/true/false/y/n/1/0 后基名相同、且同时含是/否两侧）：表头列名与基名匹配（精确 / 忽略大小写空格下划线 / 列名以基名结尾）；值是/yes/true/1/同意/√/x → 选是侧，否/no/false/0/不同意/空 → 选否侧，选中侧字段 true、其余 false；无法识别 → 全部不勾并记录在下面。');
  lines.push('  - 下拉 / 单选 / 列表按选项文本匹配（忽略大小写）；找不到选项不填并记录在下面；下拉 / 列表的多选可用逗号、分号或竖线分隔多个值。');
  lines.push('  - 宽松匹配只用于列名与字段名：忽略大小写、空格、下划线。');
  if (warnings && warnings.length) {
    lines.push('');
    lines.push('【注意事项】');
    for (const w of warnings) lines.push(`  - ${w}`);
  }
  lines.push('');
  lines.push('【逐行结果】');
  for (const it of items) {
    const fileName = it.output ? path.basename(it.output) : `${it.name}.pdf`;
    if (it.ok) {
      lines.push(`第 ${it.row} 行 → ${fileName}：成功（填写 ${it.filledCount} 个字段，跳过 ${it.skipped.length} 个）`);
      for (const s of it.skipped) {
        lines.push(`    - 跳过：列「${s.column}」→ 字段「${s.field}」：${s.reason}`);
      }
      for (const w of it.fieldFailures || []) {
        lines.push(`    - 字段填写失败：${w.field}（${w.code}）：${w.error}`);
      }
    } else {
      lines.push(`第 ${it.row} 行 → ${fileName}：失败（${it.code}）：${it.error}`);
      for (const s of it.skipped || []) {
        lines.push(`    - 跳过：列「${s.column}」→ 字段「${s.field}」：${s.reason}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * PDF 表单批量填写。
 *
 * @param {string} templateFile 模板 PDF（含 AcroForm 表单字段）
 * @param {string} dataFile 数据表（.csv / .xlsx；第一条非空行为表头）
 * @param {object} [opts] { outDir（必填）, nameColumn, flatten, matchLoose（默认 true）, password, signal, isCancelled, onProgress }
 *   nameColumn：可为单列名，也可为多列模板（{列名} 占位符，如 {工号}_{姓名}_入职登记表）；
 *   模板缺列时该位置留空并写入 warnings，整名为空回退 行N；留空时自动找 文件名/name/filename 列，找不到用 行N。
 * @returns {Promise<{
 *   ok: true, folder: string, files: string[], outputs: string[], items: object[],
 *   filled: number, failed: number, report: string,
 *   match: { matched: object[], unmatched: string[], missing: string[], ambiguous: object[] },
 *   （match.matched 中多复选框组项另带 group:true、matchType:'exact'|'loose'|'contains'、
 *     fields/yesFields/noFields；items[].skipped 中组无法识别的项带 group:true）
 *   template: string, dataFile: string, total: number, warnings: string[]
 * }>}
 */
export async function fillPdfBatch(templateFile, dataFile, opts = {}) {
  const outDir = String((opts && opts.outDir) || '');
  if (!outDir) throw new UserError('INVALID_INPUT', '缺少输出目录 outDir');
  if (!templateFile) throw new UserError('NO_FILES', '请先选择模板 PDF');

  await assertFiles([templateFile], isPdf, '批量填写的模板必须是 .pdf 文件');
  const table = await readDataTable(dataFile);

  let listed;
  try {
    listed = await listPdfFormFields(templateFile, { password: opts.password });
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('FORM_FIELDS_FAILED', `读取模板表单字段失败：${msgOf(err)}`);
  }
  if (listed && listed.ok === false) {
    const e = listed.error || {};
    throw new UserError(String(e.code || 'FORM_FIELDS_FAILED'), String(e.message || '读取模板表单字段失败'));
  }
  const fields = listed && Array.isArray(listed.fields) ? listed.fields : [];
  if (!fields.length) throw new UserError('NO_FIELDS', '模板 PDF 没有可填写的表单字段');

  const matchLoose = opts.matchLoose !== false;
  const shape = matchColumns(table.columns, fields, matchLoose);
  if (!shape.fillable.length) {
    throw new UserError('NO_FIELDS', '模板 PDF 没有可填写的表单字段（字段只读或类型不支持）');
  }

  ensureDir(outDir);
  const templateBase = safeName(baseOf(templateFile), 'document');
  const folder = uniqueDir(outDir, `${templateBase}-批量填写`);
  const rowTotal = table.rows.length;

  // nameColumn：{列名} 多列模板 / 单列名（无花括号）；留空自动找 文件名/name/filename 列；找不到用 行N。
  const findColumn = (raw) => {
    const name = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!name) return null;
    const exact = table.columns.find((c) => c.name === name);
    if (exact) return exact;
    const key = normName(name);
    return key ? table.columns.find((c) => normName(c.name) === key) || null : null;
  };
  const nameColumnOpt = String(opts.nameColumn || '').trim();
  const nameWarnings = [];
  let nameSpec = { mode: 'none' };
  let nameColumnNote = '未指定（未找到 文件名/name/filename 列；文件名使用 行N）';
  if (nameColumnOpt && /\{[^{}]+\}/.test(nameColumnOpt)) {
    const parts = [];
    const missingCols = [];
    const looseCols = [];
    const re = /\{([^{}]+)\}/g;
    let last = 0;
    let m;
    while ((m = re.exec(nameColumnOpt))) {
      if (m.index > last) parts.push({ literal: nameColumnOpt.slice(last, m.index) });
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
    if (last < nameColumnOpt.length) parts.push({ literal: nameColumnOpt.slice(last) });
    nameSpec = { mode: 'template', parts };
    const notes = [`模板「${nameColumnOpt}」`];
    if (looseCols.length) notes.push(`宽松匹配列：${looseCols.map((u) => `指定「${u.want}」→ 列「${u.got}」`).join('、')}`);
    if (missingCols.length) notes.push(`缺列（该位置留空）：${missingCols.join('、')}`);
    nameColumnNote = `${notes.join('；')}（为空或未命中时用 行N）`;
    if (missingCols.length) nameWarnings.push(`nameColumn 模板中的列「${missingCols.join('」「')}」在数据表中不存在，该位置用空`);
    for (const u of looseCols) nameWarnings.push(`nameColumn 模板中的列「${u.want}」按宽松匹配使用列「${u.got}」`);
  } else if (nameColumnOpt) {
    const col = findColumn(nameColumnOpt);
    if (col) {
      nameSpec = { mode: 'single', col };
      nameColumnNote = `列「${col.name}」（为空或未命中时用 行N）`;
      if (col.name !== nameColumnOpt) nameWarnings.push(`nameColumn 指定的列「${nameColumnOpt}」按宽松匹配使用列「${col.name}」`);
    } else {
      nameColumnNote = `列「${nameColumnOpt}」在数据表中不存在（文件名使用 行N）`;
      nameWarnings.push(`nameColumn 指定的列「${nameColumnOpt}」在数据表中不存在，文件名使用 行N`);
    }
  } else {
    // 留空：自动找 文件名 / name / filename 列（先精确、再宽松；只在这三个名字里找，不把 fullName 等当名字列）。
    const autoNames = ['文件名', 'name', 'filename'];
    let found = null;
    for (const n of autoNames) {
      const c = table.columns.find((x) => x.name === n);
      if (c) { found = c; break; }
    }
    let autoLoose = false;
    if (!found) {
      for (const n of autoNames) {
        const c = findColumn(n);
        if (c) { found = c; autoLoose = true; break; }
      }
    }
    if (found) {
      nameSpec = { mode: 'single', col: found };
      nameColumnNote = `自动使用列「${found.name}」${autoLoose ? '（宽松匹配）' : ''}（为空或未命中时用 行N）`;
      if (autoLoose) nameWarnings.push(`nameColumn 未指定，按宽松匹配自动使用列「${found.name}」作为文件名`);
    }
  }

  const warnings = [...nameWarnings];
  for (const col of shape.unmatched) warnings.push(`列「${col}」未匹配到模板字段，未填写`);
  for (const a of shape.ambiguous) warnings.push(`列「${a.column}」无法确定对应字段（候选：${a.candidates.join('、')}；${a.reason}），未填写`);
  for (const f of shape.missing) warnings.push(`模板字段「${f}」没有对应列，保持模板原值`);
  for (const f of shape.unfillable) warnings.push(`模板字段「${f.name}」（${f.type}${f.readOnly ? '，只读' : ''}）不可填写，已跳过`);
  for (const n of table.emptyHeaderCols) warnings.push(`数据表第 ${n} 列没有表头，已忽略`);

  const fieldByName = new Map(shape.fillable.map((f) => [f.name, f]));
  const items = [];
  let firstError = null;
  const tmpDir = await fsp.mkdtemp(path.join(folder, '.fill-'));

  try {
    for (let i = 0; i < table.rows.length; i += 1) {
      checkCancelled(opts);
      emitProgress(opts, i + 1, rowTotal, templateFile, 'pdf-fill-batch');
      const row = table.rows[i];
      const cellText = (col) => String(row.values[col.index] === undefined ? '' : row.values[col.index]).trim();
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
      const baseName = safeName(rowName, `行${row.rowNumber}`);

      const rowFields = {};
      const skipped = [];
      for (const m of shape.matched) {
        const raw = String(row.values[m.columnIndex] === undefined ? '' : row.values[m.columnIndex]).trim();
        if (m.group) {
          const mappedGroup = mapCheckboxGroupValue(raw);
          if (mappedGroup.ok) {
            const pickYes = mappedGroup.side === 'yes';
            for (const fn of m.yesFields) rowFields[fn] = pickYes;
            for (const fn of m.noFields) rowFields[fn] = !pickYes;
          } else {
            // 无法识别：组内全部不勾（即使模板原本已勾选）并记入报告
            for (const fn of m.fields) rowFields[fn] = false;
            skipped.push({ column: m.column, field: m.fields.join('、'), value: raw, reason: mappedGroup.reason, group: true });
          }
          continue;
        }
        const meta = fieldByName.get(m.field);
        if (raw === '') {
          skipped.push({ column: m.column, field: m.field, reason: '空值，保持模板原值' });
          continue;
        }
        const mapped = mapFieldValue(meta, raw);
        if (mapped.ok) rowFields[m.field] = mapped.value;
        else skipped.push({ column: m.column, field: m.field, value: raw, reason: mapped.reason });
      }

      if (Object.keys(rowFields).length === 0) {
        const err = new UserError('NO_FIELDS', `第 ${row.rowNumber} 行没有可填写的有效值`);
        if (!firstError) firstError = err;
        items.push({ row: row.rowNumber, name: baseName, ok: false, code: 'NO_FIELDS', error: err.message, skipped });
        continue;
      }

      try {
        const r = await fillPdfForm(templateFile, {
          outDir: tmpDir,
          fields: rowFields,
          flatten: Boolean(opts.flatten),
          password: opts.password,
        });
        const target = uniquePath(folder, baseName, '.pdf');
        const fieldFailures = (Array.isArray(r.items) ? r.items : [])
          .filter((it) => it && it.ok === false)
          .map((it) => ({ field: it.field, code: it.code, error: it.error }));
        if (fieldFailures.length > 0) {
          // 有字段没填上（例如生僻字缺字）时，这份 PDF 是不完整的：不落盘、不计成功、计入失败，
          // 避免“1/38 姓名空白但顶部报成功 38 失败 0”。
          await fsp.rm(r.output, { force: true }).catch(() => {});
          const first = fieldFailures[0];
          const err = new UserError(first.code || 'FILL_FAILED', `第 ${row.rowNumber} 行有字段填写失败：${first.field}（${first.error || first.code}）`);
          if (!firstError) firstError = err;
          items.push({ row: row.rowNumber, name: baseName, ok: false, code: first.code || 'FILL_FAILED', error: err.message, skipped, fieldFailures });
        } else {
          await fsp.rename(r.output, target);
          items.push({
            row: row.rowNumber,
            name: baseName,
            ok: true,
            output: target,
            filledCount: Number(r.filledCount) || 0,
            flattened: Boolean(r.flattened),
            skipped,
            fieldFailures,
          });
        }
      } catch (err) {
        if (err instanceof UserError && err.code === 'CANCELLED') throw err;
        const code = err instanceof UserError ? (err.code || 'FILL_FAILED') : 'FILL_FAILED';
        const message = err && err.message ? String(err.message) : String(err || '填写失败');
        // 全部行失败时重新抛出的「首个错误」统一为 UserError（原生异常包一层并带上行号）。
        const first = err instanceof UserError ? err : new UserError('FILL_FAILED', `第 ${row.rowNumber} 行填写失败：${message}`);
        if (!firstError) firstError = first;
        items.push({ row: row.rowNumber, name: baseName, ok: false, code, error: message, skipped });
      }
    }
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const okItems = items.filter((it) => it.ok);
  const failedCount = items.length - okItems.length;
  const files = okItems.map((it) => it.output);
  const reportPath = path.join(folder, '字段匹配报告.txt');
  const report = buildReport({
    templateFile,
    dataFile,
    total: rowTotal,
    filled: okItems.length,
    failed: failedCount,
    shape,
    nameColumnNote,
    emptyHeaderCols: table.emptyHeaderCols,
    items,
    warnings,
  });
  await fsp.writeFile(reportPath, report, 'utf8');

  if (okItems.length === 0) {
    // 全部行失败：报告已写入输出目录，抛出首个错误（带行号的 UserError 优先）。
    throw firstError || new UserError('FILL_FAILED', '所有数据行都填写失败');
  }

  return {
    ok: true,
    folder,
    files,
    outputs: [...files, reportPath],
    items,
    filled: okItems.length,
    failed: failedCount,
    report: reportPath,
    match: {
      matched: shape.matched,
      unmatched: shape.unmatched,
      missing: shape.missing,
      ambiguous: shape.ambiguous,
    },
    template: templateFile,
    dataFile,
    total: rowTotal,
    warnings,
  };
}

export default { fillPdfBatch };
