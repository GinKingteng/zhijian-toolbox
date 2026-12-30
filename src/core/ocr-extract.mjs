// 指间轻转 · OCR 字段抽取与汇总（R04）
//
// 流程：对每个输入（图片 / PDF）先用现有 OCR（ocr-tools.recognizeFiles，输出 txt 到临时目录）
// 拿到识别文本 → 按中英文标签用正则启发式抽取字段 → 汇总成一个 Excel（一行一文件）。
// 本模块不修改 ocr-tools；OCR 组件缺失等错误原样透传（UserError.code 不变）。
//
// 抽取规则：
// - 订单号 / 运单号：标签后 6 位以上连续字母数字；
// - 金额（口径固定：金额=优先价税合计（含税））：优先「价税合计」标签；其次「合计/总计」；
//   再次「合计金额/金额/Total 等」标签；最后是无标签的 ¥/￥ 金额。同档按出现顺序取第一个；
//   价税合计（小写）、价税合计（大写）…（小写）¥… 均可识别；支持千分位与 1–2 位小数，输出去掉千分位逗号与币种符号；
// - 税额 / 价税合计：独立字段；税额取「税额 / 增值税税额 / Tax」等标签后的金额，价税合计取「价税合计 / 含税合计 / Grand Total」等；
// - 发票号码：发票号码 / Invoice No 等标签后 8–20 位纯数字，或 8–30 位带字母的发票号（如 INV-2026-00123）；
// - 开票日期：开票日期 / Invoice Date 等标签后的日期（YYYY-MM-DD / YYYY/M/D / YYYY.M.D / YYYY年M月D日 / 8 位紧凑 YYYYMMDD），
//   校验为真实日期后统一输出 YYYY-MM-DD；
// - 销售方 / 购买方：标签后 2–40 个字符，遇到空白或标点结束；支持「销售方：」「销售方名称：」「销售方信息 名称：」「销方：」、
//   英文 Seller/Buyer；「信息」「名称」等字段名不会当公司名，匹配失败留空；
// - OCR 字间空格：「发 票 号 码」这类中文标签按字间可空白匹配；
// - 每个类型一个值：多个不同候选按上述优先级/出现顺序取第一个，并在 item.warnings 与汇总表“说明”工作表注明；
// - 抽不到留空，并在 item.warnings 与“说明”工作表写明「未抽到（请核对）」。结果为启发式，请核对。
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import { ensureDir, uniquePath } from './files.mjs';
import { recognizeFiles } from './ocr-tools.mjs';

export const FIELD_TYPES = ['订单号', '运单号', '金额', '税额', '价税合计', '发票号码', '开票日期', '销售方', '购买方'];
const DEFAULT_TYPES = ['订单号', '运单号', '金额'];
const HEURISTIC_NOTE = '启发式，请核对';
const AMOUNT_NOTE = '金额=优先价税合计（含税）';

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

const CJK_LABEL_CHAR_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/**
 * 标签正则：英文标签加词边界（不被其它英文单词包含）；中文标签允许 OCR 产生的字间空白
 *（「发 票 号 码」也能识别）；长标签优先（「销售方信息」先于「销售方」）。
 */
function buildLabelRegex(labels) {
  const ordered = [...new Set(labels)].sort((a, b) => b.length - a.length);
  const parts = ordered.map((label) => {
    const pre = /^[A-Za-z]/.test(label) ? '(?<![A-Za-z])' : '';
    const post = /[A-Za-z]$/.test(label) ? '(?![A-Za-z])' : '';
    if (CJK_LABEL_CHAR_RE.test(label)) {
      const chars = [...label];
      let body = '';
      for (let i = 0; i < chars.length; i += 1) {
        if (i > 0 && CJK_LABEL_CHAR_RE.test(chars[i]) && CJK_LABEL_CHAR_RE.test(chars[i - 1])) body += '[ \\t]*';
        body += escapeRegExp(chars[i]);
      }
      // 「不含税合计」「不含税金额」不是含税口径：「不」后的标签不算。
      return pre + '(?<![不])' + body + post;
    }
    return pre + escapeRegExp(label) + post;
  });
  return new RegExp(parts.join('|'), 'gi');
}

// 标签与内容之间：空白、冒号/等号/井号、点号、"No."、"编号/号码"，以及数电票的「（小写）/（大写）/（含税）」等注解。
const SEP_RE = /^[ \t]*(?:(?:[.．:：=#]|No\.?|编号|号码|[(（]\s*(?:小写|大写|含税|不含税)\s*[)）])[ \t]*)*/i;

// 日期：YYYY-MM-DD / YYYY/M/D / YYYY.M.D / YYYY年M月D日，以及 8 位紧凑 YYYYMMDD（RE-17）。
const DATE_RE = /^(?:((?:19|20)\d{2})\s*(?:[-/.]\s*|年\s*)(\d{1,2})\s*(?:[-/.]\s*|月\s*)(\d{1,2})(?:\s*日)?|((?:19|20)\d{2})(\d{2})(\d{2})(?!\d))/;

// 金额口径（从高到低）：
// 1 档 = 价税合计（含税）；2 档 = 合计/总计；3 档 = 合计金额/金额 等；无标签 ¥/￥ 金额为 4 档（见 findCandidates）。
const AMOUNT_LABEL_RANKS = [
  ['价税合计', '价税总计', '含税合计', '含税金额', 'Grand Total'],
  ['合计', '总计'],
  [
    '合计金额', '应付金额', '实付金额', '订单金额', '总金额', '金额合计', '小计金额',
    'Total Amount', 'Amount', 'Total', '实付', '应付', '金额', '小计',
  ],
];

function labelKey(s) {
  return String(s ?? '').replace(/\s+/g, '').toLowerCase();
}

const AMOUNT_RANK = new Map();
AMOUNT_LABEL_RANKS.forEach((labels, i) => {
  for (const label of labels) AMOUNT_RANK.set(labelKey(label), i + 1);
});
const AMOUNT_LABELS = AMOUNT_LABEL_RANKS.flat();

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
    labels: AMOUNT_LABELS,
    kind: 'amount',
    currencyFallback: true,
    rankOf: (label) => AMOUNT_RANK.get(labelKey(label)) ?? 9,
  },
  税额: {
    labels: ['税额合计', '合计税额', '增值税税额', '税额', 'Tax Amount', 'Tax'],
    kind: 'amount',
  },
  价税合计: {
    labels: ['价税合计', '价税总计', '含税合计', '含税金额', 'Grand Total'],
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
      '销售方信息', '销售方名称', '销方信息', '销方名称', '销售单位', '销售方', '销方', '卖方', '开票方',
      'Seller Name', 'Sold By', 'Seller', 'Vendor', 'Issuer',
    ],
    kind: 'name',
  },
  购买方: {
    labels: [
      '购买方信息', '购买方名称', '购方信息', '购方名称', '购买单位', '购买方', '购方', '买方', '购货单位',
      'Buyer Name', 'Bill To', 'Buyer', 'Purchaser', 'Customer',
    ],
    kind: 'name',
  },
};

for (const def of Object.values(FIELD_DEFS)) {
  def.labelRe = buildLabelRegex(def.labels);
}

const CODE_RE = /^[A-Za-z0-9]{6,}/;
// 发票号候选：8–30 位字母数字/连字符；纯数字仍限定 8–20 位（见 isInvoiceNo），带字母的号（RE-17）须含数字。
const INVOICE_NO_RE = /^([A-Za-z0-9][A-Za-z0-9-]{6,29})(?![A-Za-z0-9-])/;
const AMOUNT_RE = /^(?:(?:[¥￥$]|RMB|CNY|USD|人民币)\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/i;
const NAME_RE = /^([^\s:：,，。;；|]{2,40})/;
// 英文公司名允许多词（Acme Corp Ltd）；遇中文/冒号/换行停，不吞下一个字段。
const NAME_LATIN_RE = /^([A-Za-z0-9][A-Za-z0-9&.'()/+\-]*(?:[ \t]+[A-Za-z0-9&.'()/+\-]+)*)/;
// 字段名/占位词，不得当公司名（RE-07：「销售方信息 名称：…」曾抽出「信息」）。
const NAME_BLACKLIST = new Set([
  '信息', '名称', '税号', '纳税人识别号', '统一社会信用代码', '地址', '电话', '开户行', '开户行及账号', '账号',
  '销售方', '购买方', '销方', '购方', '卖方', '买方', '开票方', '销售方信息', '购买方信息',
]);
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

/** 发票号合法性：纯数字 8–20 位；带字母的号须同时含字母与数字（长度下限由 INVOICE_NO_RE 保证）。 */
function isInvoiceNo(value) {
  if (/^\d+$/.test(value)) return value.length >= 8 && value.length <= 20;
  return /[A-Za-z]/.test(value) && /\d/.test(value);
}

/** 金额读取：标签后可直接跟币种/数字；数电票「（大写）壹佰…（小写）¥113.00」则取（小写）后的数字。 */
function amountValueOf(after) {
  let m = AMOUNT_RE.exec(after);
  if (!m) {
    // 「（小写）」兜底只在标签同一行内找：不能跨到下一行去抓「价税合计（小写）¥…」，
    // 否则表头里的「税额」标签会把价税合计当成税额（RE-08）。
    const nl = after.indexOf('\n');
    const head = nl >= 0 ? after.slice(0, nl) : after;
    const low = /[（(]\s*小写\s*[)）]\s*/.exec(head);
    if (low && low.index <= 40) m = AMOUNT_RE.exec(head.slice(low.index + low[0].length));
  }
  if (!m) return null;
  const value = `${m[1].replace(/,/g, '')}${m[2] !== undefined ? '.' + m[2] : ''}`;
  if (!/\d/.test(value)) return null;
  return { value, consumed: m[0].length };
}

/** 按字段规则读取标签后的值；返回 { value, consumed } 或 null。 */
function readValueAfter(after, kind) {
  if (kind === 'code') {
    const m = CODE_RE.exec(after);
    return m ? { value: m[0], consumed: m[0].length } : null;
  }
  if (kind === 'invoiceNo') {
    const m = INVOICE_NO_RE.exec(after);
    if (!m || !isInvoiceNo(m[1])) return null;
    return { value: m[1], consumed: m[0].length };
  }
  if (kind === 'amount') {
    return amountValueOf(after);
  }
  if (kind === 'date') {
    const m = DATE_RE.exec(after);
    if (!m) return null;
    const value = m[1] !== undefined
      ? normalizeDate(m[1], m[2], m[3])
      : normalizeDate(m[4], m[5], m[6]);
    if (!value) return null;
    return { value, consumed: m[0].length };
  }
  if (kind === 'name') {
    // 「销售方信息 名称：XXX」「销售方信息\n名称：XXX」：标签后的「名称：」是字段名，不是公司名。
    const s = after.replace(/^[ \t]*\n?[ \t]*(?:名称|Name)[ \t]*[:：][ \t]*/i, '');
    const re = /^[A-Za-z]/.test(s) ? NAME_LATIN_RE : NAME_RE;
    const m = re.exec(s);
    if (!m) return null;
    const value = m[1].trim();
    if (value.length < 2 || NAME_BLACKLIST.has(value)) return null;
    return { value, consumed: m[0].length };
  }
  return null;
}

/** 找出某类型在文本中的全部候选（金额先按口径优先级、同档按出现位置；其它类型按出现位置；值去重保序）。 */
function findCandidates(text, type) {
  const def = FIELD_DEFS[type];
  const found = [];
  const labelRe = new RegExp(def.labelRe.source, def.labelRe.flags);
  let m;
  while ((m = labelRe.exec(text))) {
    const rest = text.slice(m.index + m[0].length).replace(SEP_RE, '');
    const got = readValueAfter(rest, def.kind);
    if (got && got.value) {
      const rank = def.rankOf ? def.rankOf(m[0]) : 0;
      found.push({ value: got.value, index: m.index, rank });
    }
    // 避免空匹配死循环；标签本身非空，安全推进。
    if (labelRe.lastIndex <= m.index) labelRe.lastIndex = m.index + m[0].length;
  }
  if (def.currencyFallback) {
    const curRe = new RegExp(CURRENCY_AMOUNT_RE.source, CURRENCY_AMOUNT_RE.flags);
    let cm;
    while ((cm = curRe.exec(text))) {
      const value = `${cm[1].replace(/,/g, '')}${cm[2] !== undefined ? '.' + cm[2] : ''}`;
      if (/\d/.test(value)) found.push({ value, index: cm.index, rank: 4 });
      if (curRe.lastIndex <= cm.index) curRe.lastIndex = cm.index + cm[0].length;
    }
  }
  found.sort((a, b) => (a.rank - b.rank) || (a.index - b.index));
  const values = [];
  for (const c of found) if (!values.includes(c.value)) values.push(c.value);
  return values;
}

/** 税额兜底推断：标签缺失/表头标签后无值时，从「合计行」或「明细行」推断（发票常见版式）。 */
function taxFallback(text) {
  const lines = String(text || '').split('\n');
  const moneyTokens = (line) => {
    const out = [];
    const re = /(?:[¥￥]\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/g;
    let m;
    while ((m = re.exec(line))) {
      const head = line.slice(0, m.index);
      // 跳过税率百分比（13%）与发票号等超长数字
      if (/\d$/.test(head) || /^\s*%/.test(line.slice(re.lastIndex))) continue;
      if (!m[2] && m[1].replace(/,/g, '').length > 9) continue;
      out.push(`${m[2] !== undefined ? `${m[1].replace(/,/g, '')}.${m[2]}` : m[1].replace(/,/g, '')}`);
    }
    return out;
  };
  // A) 合计/总计行：至少两个金额 → 最后一个为税额（如「合 计 ¥300.00 ¥39.00」）
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const ln = lines[i];
    if (/价税合计/.test(ln)) continue;
    if (!/(合\s*计|总\s*计)/.test(ln)) continue;
    const toks = moneyTokens(ln);
    if (toks.length >= 2) return toks[toks.length - 1];
  }
  // B) 明细表：表头同时含「金额 / 税率(征收率) / 税额」，数据行取百分比之前的最后一个数（税额列在最后）
  for (let i = 0; i < lines.length; i += 1) {
    const head = lines[i];
    if (!(/税额/.test(head) && /金额/.test(head) && /(税率|征收率)/.test(head))) continue;
    let got = '';
    for (let j = i + 1; j < lines.length; j += 1) {
      const ln = lines[j];
      if (/(价税合计|（小写）|\(小写\)|^\s*合\s*计|^\s*总\s*计)/.test(ln)) break;
      const pct = [...ln.matchAll(/(\d+(?:\.\d+)?)\s*%/g)];
      if (!pct.length) continue;
      const pctIdx = pct[pct.length - 1].index + pct[pct.length - 1][0].length;
      const nums = [...ln.matchAll(/(?:[¥￥]\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/g)]
        .filter((m) => m.index < pct[pct.length - 1].index || (m.index >= pctIdx))
        .map((m) => `${m[2] !== undefined ? `${m[1].replace(/,/g, '')}.${m[2]}` : m[1].replace(/,/g, '')}`);
      if (nums.length >= 2) got = nums[nums.length - 1];
    }
    if (got) return got;
  }
  return '';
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
    if (!fields[type] && type === '税额') {
      const fb = taxFallback(src);
      if (fb) {
        fields[type] = fb;
        candidates[type] = [fb];
        warnings.push(`税额：按合计/明细行推断为 ${fb}，请核对与价税合计是否一致`);
      }
    }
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

  // 说明工作表：启发式提示（固定）+ 金额口径 + 空值含义 + 多候选/未抽到说明
  const noteWs = workbook.addWorksheet('说明');
  noteWs.addRow(['说明']);
  noteWs.getCell(1, 1).font = { bold: true };
  noteWs.addRow([HEURISTIC_NOTE]);
  noteWs.addRow(['按中英文标签规则抽取（启发式）；同一字段有多个候选时按口径优先级/出现顺序取第一个，抽不到留空。']);
  noteWs.addRow([`金额口径：${AMOUNT_NOTE}；其次取合计/合计金额/金额/¥ 金额（同一优先级按出现顺序取第一个）；若只有明细行金额，取第一个匹配。`]);
  noteWs.addRow(['空值=未抽到该字段（OCR 文本无对应标签或内容为空），请核对原图。']);
  if (multiNotes.length) {
    noteWs.addRow([]);
    noteWs.addRow(['文件名', '字段', '说明']);
    const headerRow = noteWs.rowCount;
    for (let c = 1; c <= 3; c += 1) noteWs.getCell(headerRow, c).font = { bold: true };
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
    const fieldNotes = [];
    let multiCount = 0;
    let missingCount = 0;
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
      const warnings = [...analysis.warnings];
      for (const type of types) {
        if (!analysis.fields[type]) warnings.push(`${type}：未抽到（请核对）`);
      }
      const item = { input: r.input, ok: true, fields: analysis.fields };
      if (warnings.length) item.warnings = warnings;
      items.push(item);
      rows.push({ input: r.input, fields: analysis.fields });
      for (const type of types) {
        if ((analysis.candidates[type] || []).length > 1) {
          multiCount += 1;
          const note = analysis.warnings.find((w) => w.startsWith(`${type}：`)) || '';
          fieldNotes.push({ input: r.input, type, note });
        }
        if (!analysis.fields[type]) {
          missingCount += 1;
          fieldNotes.push({ input: r.input, type, note: '未抽到（请核对）' });
        }
      }
    }

    // 全部失败：抛首个错误（不产出汇总表）。
    if (failed > 0 && failed === items.length) {
      throw firstError || new UserError('OCR_FAILED', '所有文件文字识别都失败了');
    }

    const output = await writeSummary(outDir, types, rows, fieldNotes);
    const notes = [HEURISTIC_NOTE];
    if (types.includes('金额')) notes.push(AMOUNT_NOTE);
    if (multiCount) {
      notes.push(`共 ${multiCount} 处字段存在多个候选，已取第一个，详见“说明”工作表`);
    }
    if (missingCount) {
      notes.push(`共 ${missingCount} 处字段未抽到（已留空，请核对），详见“说明”工作表`);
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
