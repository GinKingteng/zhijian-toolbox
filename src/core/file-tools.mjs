// 指间轻转 · 文件整理新工具核心：文件校验 F02（verifyFiles）与文本整理 F03（tidyTexts）
//
// 统一约定（与 media-extra.mjs 一致）：
//   - 导出函数签名均为 async (files, opts) => { ok: true, items, ... }；opts.outDir 必填
//   - 单项失败记入 items[].ok=false（带 code / error），全部失败时抛 UserError
//   - 不覆盖原文件：输出走 uniquePath 并避开输入路径（-2 / -3 后缀）
//   - opts.onProgress({ current, total, file, stage })、opts.signal / opts.isCancelled() 取消
//   - 面向用户的文案为中文，错误码通过 UserError(code, message) 携带
//
// 文本编码识别（file-tools 与 table-tools 各有一份独立实现，避免两个新模块互相 import）：
//   BOM 优先（UTF-8 / UTF-16LE / UTF-16BE）→ 严格 UTF-8 → 无 BOM 的 UTF-16LE 启发式 → GB18030
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { UserError, errorCodeOf } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, safeName, uniquePath } from './files.mjs';

/** 文本类工具的单文件上限（超过直接报错，不整读进内存）。 */
export const MAX_TEXT_FILE_BYTES = 50 * 1024 * 1024;
/** 文件校验分块大小（流式，大文件不整读）。 */
const HASH_CHUNK = 1024 * 1024;
/** 算法 → 十六进制哈希长度。 */
export const CHECKSUM_HEX_LEN = { sha256: 64, sha1: 40, md5: 32 };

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

/** 与 media-extra 的 availablePath 同一规则：磁盘上不存在，且不在 blocked（输入文件/本次已分配）里。 */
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
        // 进度回调的异常不应影响主流程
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
 * 文本编码探测（与 table-tools 各一份，规则一致）：
 *   1. BOM：EF BB BF → utf-8；FF FE → utf-16le；FE FF → utf-16be（BOM 读入后剥离）
 *   2. 无 BOM：TextDecoder('utf-8', { fatal: true }) 严格解码，成功即 utf-8
 *   3. 偶数长度且「奇数位为 NUL、偶数位几乎没有 NUL」的字节形态 → 无 BOM 的 utf-16le
 *   4. 严格 GB18030 解码，成功即 gb18030；仍失败则非严格 GB18030 并标记 lossy（含替换符）
 */
function decodeTextBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8', bom: 'utf-8', lossy: false };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le', bom: 'utf-16le', lossy: false };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf-16be', bom: 'utf-16be', lossy: false };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text, encoding: 'utf-8', bom: null, lossy: false };
  } catch {
    /* 不是合法 UTF-8，继续探测 */
  }
  // 无 BOM 的 UTF-16LE 常见于 Windows 导出的文本：ASCII 字符的高字节是 0x00。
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
      return { text: new TextDecoder('utf-16le').decode(buf), encoding: 'utf-16le', bom: null, lossy: false };
    }
  }
  try {
    const text = new TextDecoder('gb18030', { fatal: true }).decode(buf);
    return { text, encoding: 'gb18030', bom: null, lossy: false };
  } catch {
    /* 严格 GB18030 也失败：最后按非严格 GB18030 兜底 */
  }
  const text = new TextDecoder('gb18030').decode(buf);
  return { text, encoding: 'gb18030', bom: null, lossy: text.includes('\uFFFD') };
}

function formatDateTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// F02 文件校验（verifyFiles）
// ---------------------------------------------------------------------------

/**
 * 解析期望值文本：
 *   - 每行一个：<hex 哈希>  或  <hex 哈希> <空格> <文件名>（GNU 校验文件格式，文件名可含空格）
 *   - 空行与 # 开头的行忽略
 *   - 十六进制长度必须等于当前算法的长度（sha256=64 / sha1=40 / md5=32），否则该行被忽略并计入 ignored
 * 返回 { entries:[{hash,name}], bare:[entries 无文件名], ignored:[原始行] }
 */
function parseExpectedHashes(raw, hexLen) {
  const entries = [];
  const ignored = [];
  const text = typeof raw === 'string' ? raw : raw === undefined || raw === null ? '' : String(raw);
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-fA-F]+)(?:[ \t]+(?:\*)?(.+?))?$/.exec(line);
    if (!m || m[1].length !== hexLen) {
      ignored.push(line);
      continue;
    }
    entries.push({ hash: m[1].toLowerCase(), name: m[2] ? m[2].trim() : '' });
  }
  return { entries, bare: entries.filter((e) => !e.name), ignored };
}

/** 文件名校验键：去掉目录（兼容 / 与 \）、转小写。 */
function nameKey(name) {
  const s = String(name || '').replace(/\\/g, '/');
  const base = s.split('/').filter(Boolean).pop() || s;
  return base.toLowerCase();
}

/**
 * F02 文件校验：分块流式计算每个文件的 SHA-256 / SHA-1 / MD5，并按期望值比对。
 *
 * 期望值规则（写进目录描述与报告说明）：
 *   - 单文件：可只填一个哈希（对该文件比对）；也可写「哈希 文件名」。
 *   - 多文件：请写「哈希 文件名」，按文件名（不区分大小写、忽略目录）匹配对应输入文件；
 *     只写哈希的行在多文件时不参与比对（并在 warnings 里提示）。
 *   - 每个文件的状态：matched（与任一期望值一致）/ mismatched（有期望值但都不一致）/ unchecked（未提供期望值或未匹配到）。
 *   - 期望值行里的哈希长度必须等于当前算法长度，长度不符的行被忽略。
 * 报告：report 开关（默认 true）时在 outDir 写「校验报告.txt」（重名追加 -2/-3），报告中的匹配状态为 matched / mismatched / unchecked。
 */
export async function verifyFiles(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const outDir = requireOutDir(opts);
  await assertFiles(files);

  const rawAlgo = opts.algo === undefined || opts.algo === null || String(opts.algo).trim() === ''
    ? 'sha256'
    : String(opts.algo).trim().toLowerCase().replace(/[-_\s]/g, '');
  if (!CHECKSUM_HEX_LEN[rawAlgo]) {
    throw new UserError('INVALID_ALGO', `不支持的校验算法：${opts.algo}（可选：sha256 / sha1 / md5）`);
  }
  const algo = rawAlgo;
  const hexLen = CHECKSUM_HEX_LEN[algo];
  const algoLabel = algo.toUpperCase();
  const parsed = parseExpectedHashes(opts.expected, hexLen);

  const byName = new Map();
  for (const e of parsed.entries) {
    if (!e.name) continue;
    const k = nameKey(e.name);
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(e);
  }

  const warnings = [];
  const report = makeProgress(opts);
  const items = [];
  let matched = 0;
  let mismatched = 0;
  let unchecked = 0;

  if (files.length > 1 && parsed.bare.length > 0) {
    warnings.push('期望值里只写哈希的行在多文件时不参与比对；多文件请写成「哈希 文件名」（空格分隔）。');
  }
  if (parsed.ignored.length > 0) {
    warnings.push(`有 ${parsed.ignored.length} 行期望值不符合 ${algoLabel} 的格式（需要 ${hexLen} 位十六进制，或「哈希 文件名」），已忽略。`);
  }

  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    const name = path.basename(input);
    report({ current: i + 1, total: files.length, file: input, stage: 'file-checksum' });
    try {
      const st = await fsp.stat(input);
      if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${name}`);
      const hash = crypto.createHash(algo);
      for await (const chunk of fs.createReadStream(input, { highWaterMark: HASH_CHUNK })) {
        checkCancelled(opts);
        hash.update(chunk);
      }
      const digest = hash.digest('hex');
      checkCancelled(opts);
      const matches = byName.get(nameKey(name)) || [];
      let status = 'unchecked';
      let expected = null;
      if (matches.length > 0) {
        expected = matches.map((e) => e.hash);
        status = matches.some((e) => e.hash === digest) ? 'matched' : 'mismatched';
      } else if (files.length === 1 && parsed.bare.length > 0) {
        expected = parsed.bare.map((e) => e.hash);
        status = expected.includes(digest) ? 'matched' : 'mismatched';
      }
      if (status === 'matched') matched += 1;
      else if (status === 'mismatched') mismatched += 1;
      else unchecked += 1;
      const item = { input, name, ok: true, size: st.size, algo, hash: digest, status };
      if (expected) item.expected = expected;
      items.push(item);
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      let e = err;
      if (!(e instanceof UserError)) {
        if (e && e.code && ['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'EBUSY', 'EMFILE'].includes(e.code)) {
          e = new UserError('FILE_ACCESS', `无法读取文件：${name}（${e.code}）`);
        }
      }
      items.push({ input, name, ok: false, code: errorCodeOf(e, 'UNKNOWN'), error: (e && e.message) || String(e) });
    }
  }

  const okItems = items.filter((it) => it.ok);
  if (okItems.length === 0) {
    const first = items[0] || {};
    throw new UserError(first.code || 'UNKNOWN', first.error || '没有可校验的文件');
  }
  const failedItems = items.filter((it) => !it.ok);
  if (failedItems.length > 0) {
    warnings.push(`有 ${failedItems.length} 个文件读取失败：${failedItems.map((f) => `${f.name}（${f.error}）`).join('；')}`);
  }

  // 期望值里带文件名但输入里没有的条目
  const inputNames = new Set(files.map((f) => nameKey(path.basename(f))));
  const unmatchedNamed = [];
  for (const k of byName.keys()) if (!inputNames.has(k)) unmatchedNamed.push(k);
  if (unmatchedNamed.length > 0) {
    const sample = unmatchedNamed.slice(0, 5).join('、') + (unmatchedNamed.length > 5 ? ' 等' : '');
    warnings.push(`期望值中有 ${unmatchedNamed.length} 条文件名没有对应的输入文件（${sample}），这些期望值未使用。`);
  }

  // 汇总报告（制表符分隔，便于粘贴到表格）；报告内不出现任何密码类内容
  const lines = [];
  lines.push('指间轻转 · 文件校验报告');
  lines.push(`生成时间：${formatDateTime(new Date())}`);
  lines.push(`算法：${algoLabel}`);
  lines.push(`文件数：${files.length}（成功 ${okItems.length}，失败 ${failedItems.length}）`);
  lines.push(`匹配统计：matched（一致）${matched}，mismatched（不一致）${mismatched}，unchecked（未比对）${unchecked}`);
  if (parsed.ignored.length > 0) lines.push(`期望值忽略行数：${parsed.ignored.length}`);
  lines.push('');
  lines.push('文件名\t来源路径\t算法\t哈希\t匹配状态\t期望值\t大小（字节）');
  for (const it of items) {
    if (!it.ok) {
      lines.push([it.name, it.input, algoLabel, '', 'failed', '', ''].join('\t'));
    } else {
      lines.push([it.name, it.input, algoLabel, it.hash, it.status, (it.expected || []).join(' '), String(it.size)].join('\t'));
    }
  }
  lines.push('');
  lines.push('说明：');
  lines.push('- matched = 与期望值一致；mismatched = 与期望值不一致；unchecked = 未提供期望值或未匹配到期望值。');
  lines.push('- 期望值每行一个：单文件可只填一个哈希；多文件请写「哈希 文件名」（空格分隔，按文件名匹配、不区分大小写、忽略目录）。');
  lines.push('- 期望值里的哈希长度必须与当前算法一致（SHA-256=64 位、SHA-1=40 位、MD5=32 位），长度不符的行会被忽略。');
  lines.push('- 哈希一致只能说明内容与期望值相同，不能证明来源可信；MD5 / SHA-1 仅用于兼容旧校验值，安全性不足，敏感用途请用 SHA-256。');
  const reportText = lines.join('\n') + '\n';

  let output = '';
  if (toBool(opts.report, true)) {
    const blocked = new Set(files.map((f) => path.resolve(f)));
    output = availablePath(outDir, '校验报告', '.txt', blocked);
    await fsp.writeFile(output, reportText, 'utf8');
  }

  const result = {
    ok: true, algo, items, matched, mismatched, unchecked, ignored: parsed.ignored.length,
    notes: [`算法 ${algoLabel}：${okItems.length} 个文件；matched ${matched}，mismatched ${mismatched}，unchecked ${unchecked}。`
      + (output ? ` 校验报告：${path.basename(output)}` : '')],
  };
  if (output) result.output = output;
  if (warnings.length) result.warnings = warnings;
  return result;
}

// ---------------------------------------------------------------------------
// F03 文本整理（tidyTexts）
// ---------------------------------------------------------------------------

/** 换行风格探测：有 \r\n 用 \r\n，否则有 \r 用 \r，否则 \n。 */
function detectEol(text) {
  if (text.includes('\r\n')) return '\r\n';
  if (text.includes('\r')) return '\r';
  return '\n';
}

/** 单行大小写处理：lower / upper / title（title 按空白分词，每词首字符大写、其余小写）。 */
function applyTidyCase(line, mode) {
  if (mode === 'lower') return line.toLowerCase();
  if (mode === 'upper') return line.toUpperCase();
  return line.replace(/\S+/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

/**
 * 行排序：
 *   - asc / desc：按 Intl.Collator('zh-CN') 字符串排序
 *   - num：取行首数字（可带符号/小数/科学计数法）按数值升序；非数字行排在最后并保持原有相对顺序
 */
function sortTidyLines(lines, mode) {
  if (mode === 'asc' || mode === 'desc') {
    const collator = new Intl.Collator('zh-CN', { numeric: false, sensitivity: 'variant' });
    const sign = mode === 'desc' ? -1 : 1;
    return [...lines].sort((a, b) => sign * collator.compare(a, b));
  }
  const numbered = [];
  const others = [];
  for (const l of lines) {
    const m = /^\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(l);
    const v = m ? Number(m[1]) : NaN;
    if (m && Number.isFinite(v)) numbered.push({ line: l, v, idx: numbered.length + others.length });
    else others.push(l);
  }
  numbered.sort((a, b) => (a.v - b.v) || (a.idx - b.idx));
  return [...numbered.map((x) => x.line), ...others];
}

/** 统计口径：chars = 不含换行的字符数（按 Unicode 码点计）；cjk = 常用汉字区；words = 英文单词（ASCII 字母，可含内部 ' 或 -）。 */
function computeTidyStats(lines, extra = {}) {
  const body = lines.join('');
  const chars = Array.from(body).length;
  const charsNoSpace = Array.from(body.replace(/\s+/g, '')).length;
  const cjk = (body.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu) || []).length;
  const words = (body.match(/[A-Za-z]+(?:['\u2019-][A-Za-z]+)*/g) || []).length;
  return {
    lines: lines.length, chars, charsNoSpace, words, cjk,
    uniqueLines: new Set(lines).size,
    originalLines: extra.originalLines ?? lines.length,
    removedEmpty: extra.removedEmpty ?? 0,
    duplicatesRemoved: extra.duplicatesRemoved ?? 0,
  };
}

// ---- Markdown 表格识别与写入 ----

/** 把一行 | a | b | 拆成单元格；支持 \| 转义；首尾管道可省略最后一个。 */
function splitMdRow(line) {
  let s = String(line).trim();
  if (!s.startsWith('|')) return null;
  s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** 分隔行：每个单元格形如 :?-{3,}:?（至少 3 个短横线）；空单元格不算。 */
function isMdSeparator(cells) {
  return Array.isArray(cells) && cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(String(c).trim()));
}

/** 对齐列：:---: → center；---: → right；:--- → left；--- → 常规（不设）。 */
function mdAlignOf(cell) {
  const c = String(cell).trim();
  const left = c.startsWith(':');
  const right = c.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return undefined;
}

/**
 * 识别 Markdown 表格块：连续的以 | 开头的行，且第二行是 --- 对齐行；表头是第一行，后面为数据行。
 * 多张表各算一张；非表格文本忽略。缺列按空单元格补齐，多列照写（列数以最宽行为准）。
 */
function parseMarkdownTables(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const tables = [];
  let i = 0;
  while (i < lines.length) {
    if (!String(lines[i]).trim().startsWith('|')) {
      i += 1;
      continue;
    }
    let end = i;
    while (end < lines.length && String(lines[end]).trim().startsWith('|')) end += 1;
    const block = lines.slice(i, end).map((l) => splitMdRow(l)).filter((r) => Array.isArray(r));
    if (block.length >= 2 && isMdSeparator(block[1])) {
      tables.push({
        header: block[0] || [],
        aligns: (block[1] || []).map(mdAlignOf),
        rows: block.slice(2),
      });
    }
    i = end;
  }
  return tables;
}

async function writeMarkdownTables(tables, out) {
  const wb = new ExcelJS.Workbook();
  wb.creator = '指间轻转';
  tables.forEach((tbl, idx) => {
    const ws = wb.addWorksheet(`Table${idx + 1}`);
    const all = [tbl.header, ...tbl.rows];
    const colCount = Math.max(1, ...all.map((r) => r.length));
    for (let ri = 0; ri < all.length; ri += 1) {
      const row = ws.getRow(ri + 1);
      for (let ci = 0; ci < colCount; ci += 1) {
        const cell = row.getCell(ci + 1);
        cell.value = ci < all[ri].length ? String(all[ri][ci]) : '';
        cell.numFmt = '@';
        if (ri === 0) cell.font = { bold: true };
        const align = tbl.aligns[ci];
        if (align) cell.alignment = { horizontal: align };
      }
      row.commit();
    }
  });
  await wb.xlsx.writeFile(out);
}

/**
 * F03 文本整理。
 *
 * 文本模式（mdTable 未开启，或开启但没有识别到表格）：
 *   固定顺序：去行首尾空白 → 删空行 → 去重（保留首次）→ 排序 → 大小写 → 换行
 *   - 输入编码自动识别（UTF-8 / UTF-16LE / GB18030）；输出统一 UTF-8，另存 <原名>.tidy.txt
 *   - eol=keep 保留原文件换行风格（\r\n / \r / \n 取首个出现的）；lf / crlf 强制
 *   - bom=true 时在文本输出开头写 UTF-8 BOM
 *   - 原文本以换行结尾时输出也以换行结尾
 * Markdown 表格模式（mdTable=true）：
 *   - 识别连续的 | 行、第二行为 --- 分隔行的表格块，每张表写一个工作表（Table1 / Table2 …）到 <原名>.xlsx
 *   - 识别到表格时不再应用 trim / dropEmpty / dedupe / sort / case / eol / bom 等文本选项
 *   - 没有识别到表格时照常按文本整理输出，并在结果里说明
 */
export async function tidyTexts(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const outDir = requireOutDir(opts);
  await assertFiles(files);

  const trim = toBool(opts.trim, true);
  const dropEmpty = toBool(opts.dropEmpty, true);
  const dedupe = toBool(opts.dedupe, false);
  const sortMode = pickEnum(opts.sort, ['none', 'asc', 'desc', 'num'], 'none', 'INVALID_SORT', '排序方式');
  const caseMode = pickEnum(opts.case, ['none', 'lower', 'upper', 'title'], 'none', 'INVALID_CASE', '大小写方式');
  const eolMode = pickEnum(opts.eol, ['keep', 'lf', 'crlf'], 'keep', 'INVALID_EOL', '换行方式');
  const mdTable = toBool(opts.mdTable, false);
  const bom = toBool(opts.bom, false);
  const statsOn = toBool(opts.stats, true);

  const report = makeProgress(opts);
  const items = [];
  const warnings = [];
  const blocked = new Set(files.map((f) => path.resolve(f)));

  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    const name = path.basename(input);
    report({ current: i + 1, total: files.length, file: input, stage: 'text-tidy' });
    try {
      const st = await fsp.stat(input);
      if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${name}`);
      if (st.size > MAX_TEXT_FILE_BYTES) throw new UserError('FILE_TOO_LARGE', `${name} 超过 50 MB，超出文本整理的单文件上限（50 MB）`);
      const buf = await fsp.readFile(input);
      checkCancelled(opts);
      const decoded = decodeTextBuffer(buf);
      if (decoded.text.length === 0) throw new UserError('EMPTY_FILE', `${name} 是空文件，没有可整理的内容`);

      // 1) Markdown 表格 → xlsx（识别到表格时不再应用文本选项）
      if (mdTable) {
        const tables = parseMarkdownTables(decoded.text);
        if (tables.length > 0) {
          const out = availablePath(outDir, baseOf(input), '.xlsx', blocked);
          await writeMarkdownTables(tables, out);
          blocked.add(path.resolve(out));
          items.push({ input, ok: true, output: out, mode: 'xlsx', tables: tables.length, encoding: decoded.encoding });
          continue;
        }
      }

      // 2) 文本整理
      const detected = detectEol(decoded.text);
      const outEol = eolMode === 'lf' ? '\n' : eolMode === 'crlf' ? '\r\n' : detected;
      const endsWithEol = /(?:\r\n|\r|\n)$/.test(decoded.text);
      let lines = decoded.text.split(/\r\n|\r|\n/);
      if (endsWithEol) lines.pop();
      const originalLines = lines.length;

      if (trim) lines = lines.map((l) => l.trim());
      let removedEmpty = 0;
      if (dropEmpty) {
        const kept = [];
        for (const l of lines) {
          if (l.trim() === '') removedEmpty += 1;
          else kept.push(l);
        }
        lines = kept;
      }
      let duplicatesRemoved = 0;
      if (dedupe) {
        const seen = new Set();
        const kept = [];
        for (const l of lines) {
          if (seen.has(l)) {
            duplicatesRemoved += 1;
            continue;
          }
          seen.add(l);
          kept.push(l);
        }
        lines = kept;
      }
      if (sortMode !== 'none') lines = sortTidyLines(lines, sortMode);
      if (caseMode !== 'none') lines = lines.map((l) => applyTidyCase(l, caseMode));

      const body = lines.join(outEol);
      const textOut = lines.length === 0 ? '' : (endsWithEol ? body + outEol : body);
      const stats = computeTidyStats(lines, { originalLines, removedEmpty, duplicatesRemoved });
      const out = availablePath(outDir, `${baseOf(input)}.tidy`, '.txt', blocked);
      await fsp.writeFile(out, Buffer.from((bom ? '\uFEFF' : '') + textOut, 'utf8'));
      blocked.add(path.resolve(out));
      const item = {
        input, ok: true, output: out, mode: 'txt', encoding: decoded.encoding,
        eol: outEol === '\r\n' ? 'crlf' : outEol === '\r' ? 'cr' : 'lf',
        stats,
      };
      if (mdTable) {
        item.note = '未识别到 Markdown 表格，已按文本整理输出';
        warnings.push(`${name} 未识别到 Markdown 表格，已按文本整理输出`);
      }
      items.push(item);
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
    throw new UserError(first.code || 'UNKNOWN', first.error || '没有可整理的文本');
  }
  const failedItems = items.filter((it) => !it.ok);
  if (failedItems.length > 0) {
    warnings.push(`有 ${failedItems.length} 个文件失败：${failedItems.map((f) => `${path.basename(f.input)}（${f.error}）`).join('；')}`);
  }

  const txtItems = okItems.filter((it) => it.mode === 'txt' && it.stats);
  let stats;
  if (statsOn && txtItems.length > 0) {
    if (txtItems.length === 1) stats = txtItems[0].stats;
    else {
      stats = { files: txtItems.length };
      for (const k of ['lines', 'chars', 'charsNoSpace', 'words', 'cjk', 'uniqueLines', 'originalLines', 'removedEmpty', 'duplicatesRemoved']) {
        stats[k] = txtItems.reduce((n, it) => n + (Number(it.stats[k]) || 0), 0);
      }
    }
  }

  const result = { ok: true, items, failed: failedItems.length };
  if (stats) result.stats = stats;
  if (stats) {
    const notes = [`整理完成：${stats.lines} 行，${stats.chars} 字符（中文 ${stats.cjk} 字、英文 ${stats.words} 词），去重后唯一行 ${stats.uniqueLines} 行（删除空行 ${stats.removedEmpty} 行、删除重复行 ${stats.duplicatesRemoved} 行）`];
    if (mdTable && okItems.some((it) => it.mode === 'xlsx')) notes.push('Markdown 表格已写入 Excel 工作簿（每张表一个工作表）');
    result.notes = notes;
  } else if (mdTable && okItems.some((it) => it.mode === 'xlsx')) {
    result.notes = ['Markdown 表格已写入 Excel 工作簿（每张表一个工作表）'];
  }
  if (warnings.length) result.warnings = warnings;
  return result;
}
