// 指间轻转 · P21 PDF 表单 CSV/Excel 批量填写（fillPdfBatch）
// 依赖：exceljs（数据表 .csv / .xlsx）、pdf-extra.mjs（listPdfFormFields / fillPdfForm）、files.mjs。
//
// 流程：表头行 → 列名；每行数据生成一份填写好的 PDF（值按列名与模板字段名匹配）。
// 匹配：先精确（字段名 === 列名），matchLoose 时再去空格/下划线/大小写匹配（先精确后宽松）；
//       一个列宽松命中多个字段、或两个列命中同一字段 → 记 ambiguous，不填；
//       未匹配的表头列 → unmatched；模板中可填写但未匹配到列的字段 → missing（保持模板原值）。
// 类型映射：checkbox 接受 true/false/1/0/yes/no/是/否/✓/x 等；dropdown/radio/optionlist 按选项文本匹配
//           （下拉/列表多选可用逗号、分号或竖线分隔多值）；找不到选项或值无法识别 → 不填该字段并记入报告。
// 空单元格：跳过（保持模板原值）。
// 输出：<outDir>/<模板基名>-批量填写/（uniqueDir，不覆盖已有目录）；文件名用 nameColumn 列值，为空/未命中用 行N
//       （N 为数据表里的实际行号，表头为第一条非空行）。字段匹配报告.txt 逐行记录。
// 行级失败不中断其它行；全部行失败 → 写报告后抛首个错误。
// 模板文件只读，绝不改写；每行填充经 pdf-extra.fillPdfForm（flatten 透传）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import { assertFile, assertFiles, baseOf, ensureDir, extOf, isPdf, safeName, uniqueDir, uniquePath } from './files.mjs';
import { listPdfFormFields, fillPdfForm } from './pdf-extra.mjs';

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
  const wb = new ExcelJS.Workbook();
  try {
    if (ext === '.csv') {
      // CSV 全部按字符串读入（避免身份证号/长数字被转成 number 丢精度，也避免全空格单元格被 Number(' ') 变成 0）。
      await wb.csv.readFile(dataFile, {
        map: (datum) => (datum === '' || /^\s*$/.test(String(datum)) ? '' : String(datum)),
      });
    } else {
      await wb.xlsx.readFile(dataFile);
    }
  } catch (err) {
    throw new UserError('DATA_FILE_INVALID', `无法读取数据表「${path.basename(dataFile)}」：${msgOf(err)}`);
  }
  const ws = wb.worksheets && wb.worksheets[0];
  if (!ws) throw new UserError('DATA_EMPTY', '数据表里没有任何工作表');

  const rawRows = [];
  let maxCols = 0;
  ws.eachRow((row, rowNumber) => {
    const count = Math.max(Number(row.cellCount) || 0, Array.isArray(row.values) ? row.values.length - 1 : 0);
    const values = [];
    for (let c = 1; c <= count; c += 1) values.push(cellToText(row.getCell(c).value).trim());
    if (!values.some((v) => v !== '')) return; // 全空行跳过
    maxCols = Math.max(maxCols, values.length);
    rawRows.push({ rowNumber, values });
  });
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

/**
 * 列 ↔ 字段匹配。
 * 返回 { fillable, unfillable, matched:[{column,field,loose,columnIndex}], unmatched:[列名], missing:[字段名], ambiguous:[{column,candidates,reason}] }。
 */
function matchColumns(columns, fields, matchLoose) {
  const fillable = fields.filter((f) => FILLABLE_TYPES.has(f.type) && !f.readOnly);
  const fillableSet = new Set(fillable);
  const unfillable = fields.filter((f) => !fillableSet.has(f));
  const matched = [];
  const unmatched = [];
  const ambiguous = [];
  const usedBy = new Map(); // fieldName -> columnName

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
      unmatched.push(col.name);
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

  const missing = fillable.filter((f) => !usedBy.has(f.name)).map((f) => f.name);
  return { fillable, unfillable, matched, unmatched, missing, ambiguous };
}

function mapCheckboxValue(raw) {
  const key = String(raw).trim().toLowerCase();
  if (TRUE_TOKENS.has(key)) return { ok: true, value: true };
  if (FALSE_TOKENS.has(key)) return { ok: true, value: false };
  return { ok: false, reason: `勾选值无法识别：${raw}（可填 true/false/1/0/yes/no/是/否/✓/x 等）` };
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
    lines.push(`  - 列「${m.column}」→ 字段「${m.field}」（${m.loose ? '宽松匹配：忽略大小写/空格/下划线' : '精确匹配'}）`);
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
 * @returns {Promise<{
 *   ok: true, folder: string, files: string[], outputs: string[], items: object[],
 *   filled: number, failed: number, report: string,
 *   match: { matched: object[], unmatched: string[], missing: string[], ambiguous: object[] },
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

  // nameColumn：先精确后宽松找列；找不到不报错，文件名退回 行N（写进报告与 warnings）。
  const nameColumn = String(opts.nameColumn || '').trim();
  let nameCol = null;
  let nameColumnNote = '未指定（文件名使用 行N）';
  if (nameColumn) {
    nameCol = table.columns.find((c) => c.name === nameColumn) || null;
    if (!nameCol) {
      const key = normName(nameColumn);
      nameCol = key ? table.columns.find((c) => normName(c.name) === key) || null : null;
    }
    nameColumnNote = nameCol ? `列「${nameCol.name}」（为空或未命中时用 行N）` : `列「${nameColumn}」在数据表中不存在（文件名使用 行N）`;
  }

  const warnings = [];
  if (nameColumn && nameCol && nameCol.name !== nameColumn) {
    warnings.push(`nameColumn 指定的列「${nameColumn}」按宽松匹配使用列「${nameCol.name}」`);
  }
  for (const col of shape.unmatched) warnings.push(`列「${col}」未匹配到模板字段，未填写`);
  for (const a of shape.ambiguous) warnings.push(`列「${a.column}」无法确定对应字段（候选：${a.candidates.join('、')}；${a.reason}），未填写`);
  for (const f of shape.missing) warnings.push(`模板字段「${f}」没有对应列，保持模板原值`);
  for (const f of shape.unfillable) warnings.push(`模板字段「${f.name}」（${f.type}${f.readOnly ? '，只读' : ''}）不可填写，已跳过`);
  for (const n of table.emptyHeaderCols) warnings.push(`数据表第 ${n} 列没有表头，已忽略`);
  if (nameColumn && !nameCol) warnings.push(`nameColumn 指定的列「${nameColumn}」在数据表中不存在，文件名使用 行N`);

  const fieldByName = new Map(shape.fillable.map((f) => [f.name, f]));
  const items = [];
  let firstError = null;
  const tmpDir = await fsp.mkdtemp(path.join(folder, '.fill-'));

  try {
    for (let i = 0; i < table.rows.length; i += 1) {
      checkCancelled(opts);
      emitProgress(opts, i + 1, rowTotal, templateFile, 'pdf-fill-batch');
      const row = table.rows[i];
      const rowName = nameCol ? String(row.values[nameCol.index] === undefined ? '' : row.values[nameCol.index]).trim() : '';
      const baseName = safeName(rowName, `行${row.rowNumber}`);

      const rowFields = {};
      const skipped = [];
      for (const m of shape.matched) {
        const meta = fieldByName.get(m.field);
        const raw = String(row.values[m.columnIndex] === undefined ? '' : row.values[m.columnIndex]).trim();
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
        await fsp.rename(r.output, target);
        const fieldFailures = (Array.isArray(r.items) ? r.items : [])
          .filter((it) => it && it.ok === false)
          .map((it) => ({ field: it.field, code: it.code, error: it.error }));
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
