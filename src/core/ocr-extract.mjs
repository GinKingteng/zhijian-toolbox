// 指间轻转 · OCR 字段抽取与汇总（R04）
//
// 流程：对每个输入（图片 / PDF）先用现有 OCR（ocr-tools.recognizeFiles，输出 txt 到临时目录）
// 拿到识别文本 → 按中英文标签用正则启发式抽取字段 → 汇总成一个 Excel（一行一文件）。
// 本模块不修改 ocr-tools；OCR 组件缺失等错误原样透传（UserError.code 不变）。
//
// 抽取规则：
// - 订单号 / 运单号：标签后 6 位以上连续字母数字；
// - 金额：合计金额 / 价税合计 / 金额 / Total 等标签后（可带 ¥、￥、$、RMB、CNY、人民币）
//   的金额，或文本中任意 ¥/￥ 后的金额；支持千分位与 1–2 位小数，输出去掉千分位逗号与币种符号；
// - 发票号码：发票号码 / Invoice No 等标签后 8–20 位数字；
// - 开票日期：开票日期 / Invoice Date 等标签后的日期（YYYY-MM-DD / YYYY/M/D / YYYY.M.D / YYYY年M月D日），
//   校验为真实日期后统一输出 YYYY-MM-DD；
// - 销售方 / 购买方：标签后 2–40 个字符，遇到空白或标点结束；
// - 每个类型一个值：多个不同候选取文本中最先出现的那个，并在 item.warnings 与汇总表“说明”工作表注明；
// - 抽不到留空。结果为启发式，请核对。
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import { ensureDir, uniquePath } from './files.mjs';
import { recognizeFiles } from './ocr-tools.mjs';

export const FIELD_TYPES = ['订单号', '运单号', '金额', '发票号码', '开票日期', '销售方', '购买方'];
const DEFAULT_TYPES = ['订单号', '运单号', '金额'];
const HEURISTIC_NOTE = '启发式，请核对';

// ---------------------------------------------------------------------------
// 类型解析
// ---------------------------------------------------------------------------

function resolveTypes(input) {
  let raw;
  if (Array.isArray(input)) raw = input;
  else if (typeof input === 'string') raw = input.split(/[,，、;；\s]+/);
  else raw = [];
  const out = [];
  for (const item of raw) {
    const s = String(item ?? '').trim();
    if (!s) continue;
    if (!FIELD_TYPES.includes(s)) {
      throw new UserError('INVALID_TYPES', `不支持的抽取字段：${s}（支持：${FIELD_TYPES.join('、')}）`);
    }
    if (!out.includes(s)) out.push(s);
  }
  return out.length ? out : DEFAULT_TYPES.slice();
}

// ---------------------------------------------------------------------------
// 字段规则
// ---------------------------------------------------------------------------

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 标签正则：英文标签加词边界（不被其它英文单词包含），中文标签按原样匹配；长标签优先。 */
function buildLabelRegex(labels) {
  const ordered = [...new Set(labels)].sort((a, b) => b.length - a.length);
  const parts = ordered.map((label) => {
    const esc = escapeRegExp(label);
    const pre = /^[A-Za-z]/.test(label) ? '(?<![A-Za-z])' : '';
    const post = /[A-Za-z]$/.test(label) ? '(?![A-Za-z])' : '';
    return pre + esc + post;
  });
  return new RegExp(parts.join('|'), 'gi');
}

// 标签与内容之间：空白、冒号/等号/井号、点号、"No."、"编号/号码" 等可选分隔。
const SEP_RE = /^[ \t]*(?:(?:[.．:：=#]|No\.?|编号|号码)[ \t]*)*/i;

const DATE_RE = /^((?:19|20)\d{2})\s*(?:[-/.]\s*|年\s*)(\d{1,2})\s*(?:[-/.]\s*|月\s*)(\d{1,2})(?:\s*日)?/;

const FIELD_DEFS = {
  订单号: {
    labels: [
      '订单编号', '订单号码', '订单号', '订单ID',
      'Order Number', 'Order No', 'Order ID', 'Order',
    ],
    kind: 'code',
  },
  运单号: {
    labels: [
      '运单编号', '运单号码', '运单号', '快递单号', '物流单号',
      'Tracking Number', 'Tracking No', 'Waybill No', 'Waybill Number', 'Waybill',
      'Tracking', 'AWB No', 'AWB',
    ],
    kind: 'code',
  },
  金额: {
    labels: [
      '价税合计', '合计金额', '应付金额', '实付金额', '订单金额', '总金额', '金额合计', '小计金额',
      'Total Amount', 'Grand Total', 'Amount', 'Total',
      '合计', '总计', '实付', '应付', '金额', '小计',
    ],
    kind: 'amount',
  },
  发票号码: {
    labels: [
      '发票号码', '发票号', 'Invoice Number', 'Invoice No', 'Invoice', '发票编号',
    ],
    kind: 'invoiceNo',
  },
  开票日期: {
    labels: [
      '开票日期', '发票日期', '开票时间', 'Date of Issue', 'Invoice Date', 'Issue Date', 'Billing Date', 'Date',
    ],
    kind: 'date',
  },
  销售方: {
    labels: [
      '销售方名称', '销方名称', '销售单位', '销售方', '销方', '卖方', '开票方',
      'Seller Name', 'Sold By', 'Seller', 'Vendor', 'Issuer',
    ],
    kind: 'name',
  },
  购买方: {
    labels: [
      '购买方名称', '购方名称', '购买单位', '购买方', '购方', '买方', '购货单位',
      'Buyer Name', 'Bill To', 'Buyer', 'Purchaser', 'Customer',
    ],
    kind: 'name',
  },
};

for (const def of Object.values(FIELD_DEFS)) {
  def.labelRe = buildLabelRegex(def.labels);
}

const CODE_RE = /^[A-Za-z0-9]{6,}/;
const INVOICE_NO_RE = /^(\d{8,20})(?!\d)/;
const AMOUNT_RE = /^(?:(?:[¥￥$]|RMB|CNY|USD|人民币)\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/i;
const NAME_RE = /^([^\s:：,，。;；|]{2,40})/;
const CURRENCY_AMOUNT_RE = /[¥￥]\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/g;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function normalizeDate(y, m, d) {
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return '';
  if (month < 1 || month > 12 || day < 1) return '';
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > daysInMonth) return '';
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

/** 按字段规则读取标签后的值；返回 { value, index, match } 或 null。 */
function readValueAfter(after, kind) {
  if (kind === 'code') {
    const m = CODE_RE.exec(after);
    return m ? { value: m[0], consumed: m[0].length } : null;
  }
  if (kind === 'invoiceNo') {
    const m = INVOICE_NO_RE.exec(after);
    return m ? { value: m[1], consumed: m[0].length } : null;
  }
  if (kind === 'amount') {
    const m = AMOUNT_RE.exec(after);
    if (!m) return null;
    const value = `${m[1].replace(/,/g, '')}${m[2] !== undefined ? '.' + m[2] : ''}`;
    if (!/\d/.test(value)) return null;
    return { value, consumed: m[0].length };
  }
  if (kind === 'date') {
    const m = DATE_RE.exec(after);
    if (!m) return null;
    const value = normalizeDate(m[1], m[2], m[3]);
    if (!value) return null;
    return { value, consumed: m[0].length };
  }
  if (kind === 'name') {
    const m = NAME_RE.exec(after);
    return m ? { value: m[1].trim(), consumed: m[0].length } : null;
  }
  return null;
}

/** 找出某类型在文本中的全部候选（按出现位置排序，值去重保序）。 */
function findCandidates(text, type) {
  const def = FIELD_DEFS[type];
  const found = [];
  const labelRe = new RegExp(def.labelRe.source, def.labelRe.flags);
  let m;
  while ((m = labelRe.exec(text))) {
    const rest = text.slice(m.index + m[0].length).replace(SEP_RE, '');
    const got = readValueAfter(rest, def.kind);
    if (got && got.value) found.push({ value: got.value, index: m.index });
    // 避免空匹配死循环；标签本身非空，安全推进。
    if (labelRe.lastIndex <= m.index) labelRe.lastIndex = m.index + m[0].length;
  }
  if (def.kind === 'amount') {
    const curRe = new RegExp(CURRENCY_AMOUNT_RE.source, CURRENCY_AMOUNT_RE.flags);
    let cm;
    while ((cm = curRe.exec(text))) {
      const value = `${cm[1].replace(/,/g, '')}${cm[2] !== undefined ? '.' + cm[2] : ''}`;
      if (/\d/.test(value)) found.push({ value, index: cm.index });
      if (curRe.lastIndex <= cm.index) curRe.lastIndex = cm.index + cm[0].length;
    }
  }
  found.sort((a, b) => a.index - b.index);
  const values = [];
  for (const c of found) if (!values.includes(c.value)) values.push(c.value);
  return values;
}

function analyzeText(text, types) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const fields = {};
  const candidates = {};
  const warnings = [];
  for (const type of types) {
    const values = findCandidates(src, type);
    candidates[type] = values;
    fields[type] = values[0] || '';
    if (values.length > 1) {
      warnings.push(`${type}：发现 ${values.length} 个候选，已取第一个（${values[0]}）；其余候选：${values.slice(1).join('、')}`);
    }
  }
  return { fields, candidates, warnings };
}

/**
 * 纯函数：从一段文本中按类型抽取字段。
 * @param {string} text OCR / 任意文本
 * @param {string|string[]} [types] 逗号分隔或数组；默认 订单号,运单号,金额；未知类型抛 INVALID_TYPES
 * @returns {Record<string,string>} 每个请求类型一个值，抽不到为空串
 */
export function extractFieldsFromText(text, types) {
  const list = resolveTypes(types);
  return analyzeText(text, list).fields;
}

// ---------------------------------------------------------------------------
// Excel 汇总
// ---------------------------------------------------------------------------

function displayWidth(s) {
  let n = 0;
  for (const ch of String(s ?? '')) n += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1;
  return n;
}

function writeCellText(ws, row, col, value) {
  const cell = ws.getCell(row, col);
  cell.value = String(value ?? '');
  cell.numFmt = '@';
  cell.alignment = { vertical: 'top', wrapText: false };
}

async function writeSummary(outDir, types, rows, multiNotes) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Zhijian Qingzhuan (指间轻转)';
  workbook.created = new Date();

  const ws = workbook.addWorksheet('字段抽取');
  const header = ['文件名', ...types];
  ws.addRow(header);
  for (let c = 1; c <= header.length; c += 1) {
    const cell = ws.getCell(1, c);
    cell.font = { bold: true };
    cell.alignment = { vertical: 'top' };
  }
  rows.forEach((row, idx) => {
    const r = idx + 2;
    writeCellText(ws, r, 1, path.basename(String(row.input || '')));
    types.forEach((type, ci) => writeCellText(ws, r, ci + 2, row.fields[type] ?? ''));
  });
  for (let c = 1; c <= header.length; c += 1) {
    let longest = displayWidth(header[c - 1]);
    for (const row of rows) {
      const v = c === 1 ? path.basename(String(row.input || '')) : (row.fields[types[c - 2]] ?? '');
      longest = Math.max(longest, displayWidth(v));
    }
    ws.getColumn(c).width = Math.min(60, Math.max(8, longest + 2));
  }
  ws.views = [{ state: 'frozen', ySplit: 1 }];

  // 说明工作表：启发式提示（固定）+ 多候选与其它说明
  const noteWs = workbook.addWorksheet('说明');
  noteWs.addRow(['说明']);
  noteWs.getCell(1, 1).font = { bold: true };
  noteWs.addRow([HEURISTIC_NOTE]);
  noteWs.addRow(['按中英文标签规则抽取（启发式）；同一字段有多个候选时取第一个，抽不到留空。']);
  if (multiNotes.length) {
    noteWs.addRow([]);
    noteWs.addRow(['文件名', '字段', '说明']);
    for (let c = 1; c <= 3; c += 1) noteWs.getCell(5, c).font = { bold: true };
    for (const n of multiNotes) noteWs.addRow([path.basename(String(n.input || '')), n.type, n.note]);
  }
  noteWs.getColumn(1).width = 30;
  noteWs.getColumn(2).width = 12;
  noteWs.getColumn(3).width = 90;

  const output = uniquePath(outDir, '字段抽取汇总', '.xlsx');
  const buf = await workbook.xlsx.writeBuffer();
  await fsp.writeFile(output, Buffer.from(buf));
  return output;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * R04 字段抽取：OCR 图片/PDF → 按类型抽取 → 汇总 `字段抽取汇总.xlsx`（一行一文件）。
 * opts: { outDir, types, languages, pages, password, onProgress }
 * 返回 { ok, output, outputs:[output], items:[{ input, ok, fields, warnings?, code?, error? }],
 *        failed, notes:['启发式，请核对', ...], types, total, okCount, folder }
 * 全失败抛第一个失败项的错误（UserError，保留 code/message）；OCR 组件缺失/输入非法等错误原样透传。
 */
export async function extractFields(files, opts = {}) {
  const types = resolveTypes(opts.types);
  if (!Array.isArray(files) || files.length === 0) {
    throw new UserError('NO_FILES', '请先选择文件');
  }
  const first = String(files[0] || '');
  const outDir = ensureDir(String(opts.outDir || '').trim() || (first ? path.dirname(first) : os.tmpdir()));
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-ocr-extract-'));
  try {
    const ocrOutDir = ensureDir(path.join(tmpDir, 'ocr'));
    const ocrOpts = { outDir: ocrOutDir, format: 'txt' };
    if (opts.languages !== undefined) ocrOpts.languages = opts.languages;
    if (opts.pages !== undefined) ocrOpts.pages = opts.pages;
    if (opts.password !== undefined) ocrOpts.password = opts.password;
    if (typeof opts.onProgress === 'function') ocrOpts.onProgress = opts.onProgress;

    // OCR 组件缺失 / 输入非法等：recognizeFiles 抛出的 UserError 原样透传。
    const recognized = await recognizeFiles(files, ocrOpts);

    const items = [];
    const rows = [];
    const multiNotes = [];
    let failed = 0;
    let firstError = null;

    for (const r of recognized.items) {
      if (!r.ok) {
        failed += 1;
        const code = r.code || 'OCR_FAILED';
        const message = r.error || '文字识别失败';
        if (!firstError) firstError = new UserError(code, message);
        const fields = Object.fromEntries(types.map((t) => [t, '']));
        items.push({ input: r.input, ok: false, code, error: message, fields });
        rows.push({ input: r.input, fields });
        continue;
      }
      let text = '';
      try {
        text = await fsp.readFile(r.output, 'utf8');
      } catch {
        text = typeof r.text === 'string' ? r.text : '';
      }
      const analysis = analyzeText(text, types);
      const item = { input: r.input, ok: true, fields: analysis.fields };
      if (analysis.warnings.length) item.warnings = analysis.warnings;
      items.push(item);
      rows.push({ input: r.input, fields: analysis.fields });
      for (const type of types) {
        if ((analysis.candidates[type] || []).length > 1) {
          const note = analysis.warnings.find((w) => w.startsWith(`${type}：`)) || '';
          multiNotes.push({ input: r.input, type, note });
        }
      }
    }

    // 全部失败：抛首个错误（不产出汇总表）。
    if (failed > 0 && failed === items.length) {
      throw firstError || new UserError('OCR_FAILED', '所有文件文字识别都失败了');
    }

    const output = await writeSummary(outDir, types, rows, multiNotes);
    const notes = [HEURISTIC_NOTE];
    if (multiNotes.length) {
      notes.push(`共 ${multiNotes.length} 处字段存在多个候选，已取第一个，详见“说明”工作表`);
    }
    return {
      ok: true,
      output,
      outputs: [output],
      items,
      failed,
      notes,
      types,
      total: files.length,
      okCount: files.length - failed,
      folder: outDir,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
