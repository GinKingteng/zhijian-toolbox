// 指间轻转 · Office 扩展工具（O04 Office 转 PDF / O05 旧版 Office 转换 / O06 演示文稿整理 / Office 内嵌媒体重压缩）
//
// - O04 / O05 依赖本机 LibreOffice（无头模式），找不到时抛 UserError('COMPONENT_MISSING')；每次转换使用独立的
//   临时 profile（-env:UserInstallation=...），避免并发或残留进程导致的配置锁。
// - O06 直接改 PPTX 包内 ppt/presentation.xml 的 <p:sldIdLst>：复制整包（media、版式、主题、备注全部保留），
//   只重排/截取幻灯片列表；未选中的幻灯片文件仍留在包内但不在列表中，不会显示、不会播放。
//   merge（多文件合并）未实现，明确抛 UserError('NOT_SUPPORTED')。
// - compressOfficeMedia 仅重压缩 OOXML 包内 media 图片（jpg/png/webp），其余条目原样保留，生成后复验 ZIP 完整性。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import sharp from 'sharp';
import { UserError } from './errors.mjs';
import { compressOffice } from './doc-tools.mjs';
import {
  assertFiles, baseOf, ensureDir, parseRanges, safeName, uniquePath,
} from './files.mjs';

const execFileAsync = promisify(execFile);

export const OFFICE_EXTS = ['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt'];
const OFFICE_EXT_SET = new Set(OFFICE_EXTS);
const LIBREOFFICE_MISSING_MESSAGE = '这个功能需要先安装「Office 转换组件」，装好后才能把 Office 转成 PDF。';

// ---------------------------------------------------------------------------
// LibreOffice 探测
// ---------------------------------------------------------------------------

/**
 * 查找可用的 LibreOffice 可执行文件。
 * 顺序：环境变量 ZHIJIAN_LIBREOFFICE → 各平台常见安装位置 → PATH 中的 soffice / libreoffice。
 * 返回可执行文件路径（字符串）或 null（同步函数）。
 */
export function detectLibreOffice() {
  const candidates = [];
  if (process.env.ZHIJIAN_LIBREOFFICE) candidates.push(process.env.ZHIJIAN_LIBREOFFICE);

  if (process.platform === 'darwin') {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
    candidates.push(path.join(os.homedir(), 'Applications/LibreOffice.app/Contents/MacOS/soffice'));
  } else if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (!base) continue;
      candidates.push(path.join(base, 'LibreOffice', 'program', 'soffice.exe'));
      candidates.push(path.join(base, 'LibreOffice', 'program', 'soffice.com'));
    }
  } else {
    candidates.push('/usr/bin/libreoffice', '/usr/bin/soffice', '/usr/local/bin/soffice', '/usr/local/bin/libreoffice', '/snap/bin/libreoffice');
  }

  const pathVar = process.env.PATH || process.env.Path || '';
  const exeNames = process.platform === 'win32' ? ['soffice.exe', 'soffice.com'] : ['soffice', 'libreoffice'];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of exeNames) candidates.push(path.join(dir, name));
  }

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* 继续找 */ }
  }
  return null;
}

function requireLibreOffice() {
  const bin = detectLibreOffice();
  if (!bin) throw new UserError('COMPONENT_MISSING', LIBREOFFICE_MISSING_MESSAGE);
  return bin;
}

async function runSoffice(bin, args, timeoutMs) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
    });
    return { stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new UserError('COMPONENT_MISSING', LIBREOFFICE_MISSING_MESSAGE);
    if (err && (err.killed || err.signal)) {
      throw new UserError('CONVERT_TIMEOUT', '转换超时，请稍后重试或减少文件数量');
    }
    const stderr = String((err && err.stderr) || '').trim();
    const detail = stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
    throw new UserError('CONVERT_FAILED', `没能完成转换${detail ? '：' + detail.slice(0, 300) : ''}`);
  }
}

/**
 * 用 LibreOffice 无头模式转换单个文件：独立临时 profile + 独立输出目录，成功后移入 outDir（uniquePath）。
 */
async function convertWithLibreOffice(bin, input, { convertTo, outDir, expectedExt, timeoutMs, progress }) {
  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-lo-out-'));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-lo-profile-'));
  try {
    const args = [
      `-env:UserInstallation=${pathToFileURL(profile).href}`,
      '--headless', '--norestore', '--nolockcheck', '--nodefault', '--nofirststartwizard',
      '--convert-to', convertTo,
      '--outdir', tmpOut,
      input,
    ];
    await runSoffice(bin, args, timeoutMs);

    const base = baseOf(input);
    let produced = path.join(tmpOut, `${base}.${expectedExt}`);
    if (!fs.existsSync(produced)) {
      // LibreOffice 偶尔会调整输出扩展名大小写；在同目录里找对应扩展名的产物。
      const entries = await fsp.readdir(tmpOut).catch(() => []);
      const hit = entries.find((n) => path.extname(n).toLowerCase() === `.${expectedExt.toLowerCase()}`);
      if (hit) produced = path.join(tmpOut, hit);
    }
    if (!fs.existsSync(produced)) {
      throw new UserError('CONVERT_FAILED', `转换没有生成输出文件：${path.basename(input)}`);
    }
    const out = uniquePath(outDir, safeName(base || 'output', 'output'), `.${expectedExt}`);
    try {
      await fsp.rename(produced, out);
    } catch (err) {
      if (err && err.code === 'EXDEV') await fsp.copyFile(produced, out);
      else throw err;
    }
    const size = (await fsp.stat(out)).size;
    if (progress) progress({ output: out, size });
    return { output: out, size };
  } finally {
    await fsp.rm(tmpOut, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 导出：O04 Office 转 PDF
// ---------------------------------------------------------------------------

/**
 * O04：docx/doc/xlsx/xls/pptx/ppt → PDF（LibreOffice 无头转换）。
 * opts: { outDir, timeoutMs?, onProgress? }
 * 返回 { ok:true, items:[{input, output, ok, size} | {input, ok:false, code, error}], okCount, folder }
 * 未安装 LibreOffice 时直接抛 UserError('COMPONENT_MISSING')。
 */
export async function officeToPdf(files, opts = {}) {
  await assertFiles(
    files,
    (f) => OFFICE_EXT_SET.has(path.extname(f).toLowerCase()),
    'Office 转 PDF 只能处理 Word / Excel / PowerPoint 文件（docx / doc / xlsx / xls / pptx / ppt）',
  );
  const bin = requireLibreOffice();
  const outDir = ensureDir(String(opts.outDir || ''));
  const timeoutMs = Math.min(600000, Math.max(10000, Number(opts.timeoutMs) || 180000));
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: 'office-to-pdf' });
    try {
      const r = await convertWithLibreOffice(bin, file, {
        convertTo: 'pdf', outDir, expectedExt: 'pdf', timeoutMs,
      });
      items.push({ input: file, output: r.output, ok: true, size: r.size });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('CONVERT_FAILED', String((err && err.message) || err));
      items.push({ input: file, ok: false, code: u.code || 'CONVERT_FAILED', error: u.message || String(err) });
    }
  }
  const okCount = items.filter((x) => x.ok).length;
  return { ok: true, items, okCount, folder: outDir };
}

// ---------------------------------------------------------------------------
// 导出：O05 旧版 Office 转换（doc/xls/ppt → 现代格式或 PDF）
// ---------------------------------------------------------------------------

const LEGACY_TARGET_FILTERS = {
  docx: 'docx:MS Word 2007 XML',
  xlsx: 'xlsx:Calc MS Excel 2007 XML',
  pptx: 'pptx:Impress MS PowerPoint 2007 XML',
  pdf: 'pdf',
};

const LEGACY_SAME_TARGET = {
  '.doc': 'docx', '.docx': 'docx',
  '.xls': 'xlsx', '.xlsx': 'xlsx',
  '.ppt': 'pptx', '.pptx': 'pptx',
};

/**
 * 解析旧版 Office 转换的目标格式：显式 docx/xlsx/pptx/pdf 原样返回；
 * 'same'（目录默认「同类型新版格式」）/空 按源文件扩展名选择同类型新版格式（.doc→docx、.xls→xlsx、.ppt→pptx）。
 * 不认识的目标/扩展名返回 ''。
 */
export function legacyTargetFor(file, target) {
  const t = String(target || 'same').toLowerCase();
  if (LEGACY_TARGET_FILTERS[t]) return t;
  if (t !== 'same' && t !== 'new') return '';
  return LEGACY_SAME_TARGET[path.extname(String(file || '')).toLowerCase()] || '';
}

/**
 * O05：旧版 Office（.doc/.xls/.ppt，也接受已为现代格式的文件）转换为 docx / xlsx / pptx / pdf。
 * opts: { outDir, target: 'same'|'docx'|'xlsx'|'pptx'|'pdf'（缺省 same = 同类型新版格式）, timeoutMs?, onProgress? }
 * 返回 { ok:true, items:[{input, output, ok, target(实际目标), size} | 失败项], okCount, folder, target(请求值) }
 */
export async function legacyOfficeConvert(files, opts = {}) {
  const requested = String(opts.target || 'same').toLowerCase();
  if (requested !== 'same' && requested !== 'new' && !LEGACY_TARGET_FILTERS[requested]) {
    throw new UserError('INVALID_TARGET', `不支持的目标格式：${opts.target}（可选 same / docx / xlsx / pptx / pdf）`);
  }
  await assertFiles(
    files,
    (f) => OFFICE_EXT_SET.has(path.extname(f).toLowerCase()),
    'Office 转换只能处理 Word / Excel / PowerPoint 文件（docx / doc / xlsx / xls / pptx / ppt）',
  );
  const bin = requireLibreOffice();
  const outDir = ensureDir(String(opts.outDir || ''));
  const timeoutMs = Math.min(600000, Math.max(10000, Number(opts.timeoutMs) || 180000));
  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: 'office-convert' });
    try {
      const target = legacyTargetFor(file, requested);
      if (!target) {
        throw new UserError('INVALID_TARGET', `无法根据文件类型确定新版格式：${path.basename(file)}`);
      }
      const r = await convertWithLibreOffice(bin, file, {
        convertTo: LEGACY_TARGET_FILTERS[target], outDir, expectedExt: target, timeoutMs,
      });
      items.push({ input: file, output: r.output, ok: true, target, size: r.size });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('CONVERT_FAILED', String((err && err.message) || err));
      items.push({ input: file, ok: false, code: u.code || 'CONVERT_FAILED', error: u.message || String(err) });
    }
  }
  const okCount = items.filter((x) => x.ok).length;
  return { ok: true, items, okCount, folder: outDir, target: requested };
}

// ---------------------------------------------------------------------------
// O06 演示文稿整理（split / extract / reorder）
// ---------------------------------------------------------------------------

const PPTX_PRESENTATION = 'ppt/presentation.xml';
const PPTX_RELS = 'ppt/_rels/presentation.xml.rels';

function parseTagAttributes(tag) {
  const attrs = {};
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(tag))) attrs[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return attrs;
}

/** 解析 presentation.xml 的 <p:sldIdLst>，返回条目与替换所需的位置信息。 */
function parsePptxSlideList(xml) {
  const listRe = /<p:sldIdLst\b[^>]*>([\s\S]*?)<\/p:sldIdLst>/;
  const listMatch = listRe.exec(xml);
  if (!listMatch) throw new UserError('PPTX_CORRUPT', '演示文稿缺少幻灯片列表（p:sldIdLst），无法整理');
  const entries = [];
  const entryRe = /<p:sldId\b[^>]*\/?>/g;
  let m;
  while ((m = entryRe.exec(listMatch[1]))) {
    const attrs = parseTagAttributes(m[0]);
    if (!attrs.id || !attrs['r:id']) throw new UserError('PPTX_CORRUPT', '幻灯片列表条目缺少 id 或 r:id，无法整理');
    entries.push({ id: attrs.id, rId: attrs['r:id'], raw: m[0] });
  }
  return {
    entries,
    replace(selected) {
      const openTag = listMatch[0].slice(0, listMatch[0].indexOf('>') + 1);
      const closeTag = '</p:sldIdLst>';
      const rebuilt = `${openTag}\n    ${selected.map((e) => e.raw).join('\n    ')}\n  ${closeTag}`;
      return xml.slice(0, listMatch.index) + rebuilt + xml.slice(listMatch.index + listMatch[0].length);
    },
  };
}

function parsePresentationRels(relsXml) {
  const map = new Map();
  const re = /<Relationship\b[^>]*\/?>/g;
  let m;
  while ((m = re.exec(relsXml))) {
    const attrs = parseTagAttributes(m[0]);
    if (attrs.Id && attrs.Target) map.set(attrs.Id, attrs.Target);
  }
  return map;
}

async function loadPptxForOrganize(file) {
  const bytes = await fsp.readFile(file);
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  } catch {
    throw new UserError('OFFICE_CORRUPT', `无法读取 .pptx 文件（文件损坏、被加密或不是有效的 PowerPoint 文档）：${path.basename(file)}`);
  }
  const presFile = zip.file(PPTX_PRESENTATION);
  const relsFile = zip.file(PPTX_RELS);
  if (!presFile || !relsFile) {
    throw new UserError('OFFICE_CORRUPT', `这不是有效的 .pptx 文件：${path.basename(file)}`);
  }
  const xml = await presFile.async('string');
  const relsXml = await relsFile.async('string');
  const slideList = parsePptxSlideList(xml);
  const relMap = parsePresentationRels(relsXml);
  for (const entry of slideList.entries) {
    if (!relMap.has(entry.rId)) {
      throw new UserError('PPTX_CORRUPT', `演示文稿的关系文件缺少幻灯片引用 ${entry.rId}，无法整理：${path.basename(file)}`);
    }
  }
  return { bytes, xml, slideList, relMap, entries: slideList.entries };
}

/** 复制整包、只替换 ppt/presentation.xml 的幻灯片列表；生成后重新解压校验。 */
async function writeOrganizedPptx(loaded, selectedEntries, outDir, baseName) {
  const newXml = loaded.slideList.replace(selectedEntries);
  const zip = await JSZip.loadAsync(loaded.bytes, { checkCRC32: true });
  zip.file(PPTX_PRESENTATION, newXml);
  const outBytes = await zip.generateAsync({
    type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 }, platform: 'DOS',
  });

  // 校验：ZIP 可重新读取、文件条目与原包一致、幻灯片列表顺序正确。
  let check;
  try {
    check = await JSZip.loadAsync(outBytes, { checkCRC32: true });
  } catch {
    throw new UserError('PPTX_VERIFY_FAILED', '生成演示文稿后 ZIP 完整性校验未通过');
  }
  const namesBefore = Object.keys(zip.files).sort();
  const namesAfter = Object.keys(check.files).sort();
  if (namesBefore.length !== namesAfter.length || namesBefore.some((n, i) => n !== namesAfter[i])) {
    throw new UserError('PPTX_VERIFY_FAILED', '生成演示文稿的包内条目与原稿不一致');
  }
  const checkXml = await check.file(PPTX_PRESENTATION).async('string');
  const checkEntries = parsePptxSlideList(checkXml).entries;
  const expectedRIds = selectedEntries.map((e) => e.rId);
  if (checkEntries.length !== expectedRIds.length || checkEntries.some((e, i) => e.rId !== expectedRIds[i])) {
    throw new UserError('PPTX_VERIFY_FAILED', '生成演示文稿的幻灯片列表与预期不一致');
  }
  const out = uniquePath(outDir, baseName, '.pptx');
  await fsp.writeFile(out, outBytes);
  return { output: out, size: outBytes.length };
}

function flattenRangeInput(input) {
  if (Array.isArray(input)) {
    return input.map((item) => {
      if (Array.isArray(item)) return `${item[0]}-${item[1]}`;
      return String(item);
    }).join(',');
  }
  return String(input ?? '');
}

function expandOrderSpec(input, total) {
  let tokens = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') tokens.push(...item.split(/[,，;；\s]+/));
      else tokens.push(String(item));
    }
  } else {
    tokens = String(input ?? '').split(/[,，;；\s]+/);
  }
  tokens = tokens.filter(Boolean);
  if (!tokens.length) return [];
  const out = [];
  for (const tok of tokens) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(tok);
    if (!m) throw new UserError('INVALID_RANGE', `页码范围格式不对：${tok}`);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > total) {
      throw new UserError('INVALID_RANGE', `页码范围超出幻灯片总数（共 ${total} 张）：${tok}`);
    }
    for (let p = a; p <= b; p += 1) out.push(p);
  }
  return out;
}

function assertSlideNumbersUnique(nums, code, message) {
  if (new Set(nums).size !== nums.length) throw new UserError(code, message);
}

/**
 * O06 演示文稿整理。
 * opts: { outDir, mode: 'split'|'extract'|'reorder',
 *         split:   ranges?（如 '1-2,4'；缺省每页单独一份）
 *         extract: pages?（如 [3,1] 或 '3,1'；缺省全部）
 *         reorder: order（如 [3,1,2]，必须是 1..N 的完整排列）
 *         onProgress? }
 * 返回 { ok:true, mode, items:[{input, output, ok, slides:[1基页码], size}], outputs, slideCount }
 * mode 'merge' 或未知取值抛 UserError('NOT_SUPPORTED')。
 */
export async function organizePresentation(file, opts = {}) {
  await assertFiles([file], (f) => path.extname(f).toLowerCase() === '.pptx', '演示文稿整理只能处理 .pptx 文件');
  const mode = String(opts.mode || 'split').toLowerCase();
  if (mode === 'merge') {
    throw new UserError('NOT_SUPPORTED', '演示文稿合并（merge）暂不支持：当前版本仅支持拆分（split）、提取（extract）与重排（reorder）');
  }
  if (!['split', 'extract', 'reorder'].includes(mode)) {
    throw new UserError('NOT_SUPPORTED', `不支持的演示文稿整理方式：${opts.mode}（支持 split / extract / reorder）`);
  }
  const outDir = ensureDir(String(opts.outDir || ''));
  const loaded = await loadPptxForOrganize(file);
  const total = loaded.entries.length;
  if (total === 0) throw new UserError('PPTX_CORRUPT', `演示文稿里没有幻灯片，无法整理：${path.basename(file)}`);
  const base = safeName(baseOf(file), 'presentation');

  let plan = []; // {baseName, pages:[1基]}
  if (mode === 'split') {
    const hasRanges = Array.isArray(opts.ranges) ? opts.ranges.length > 0 : Boolean(String(opts.ranges ?? '').trim());
    let groups;
    if (!hasRanges) {
      groups = Array.from({ length: total }, (_, i) => [i + 1, i + 1]);
    } else {
      groups = parseRanges(flattenRangeInput(opts.ranges), total);
    }
    plan = groups.map(([a, b]) => ({
      baseName: a === b ? `${base}-slide-${a}` : `${base}-slides-${a}-${b}`,
      pages: Array.from({ length: b - a + 1 }, (_, i) => a + i),
    }));
  } else if (mode === 'extract') {
    const spec = opts.pages ?? opts.ranges ?? '';
    let pages = expandOrderSpec(spec, total);
    if (!pages.length) pages = Array.from({ length: total }, (_, i) => i + 1);
    assertSlideNumbersUnique(pages, 'NOT_SUPPORTED', '提取页码中存在重复幻灯片，暂不支持同一张幻灯片重复提取');
    plan = [{ baseName: `${base}-extract`, pages }];
  } else {
    let order = expandOrderSpec(opts.order, total);
    if (order.length !== total) {
      throw new UserError('INVALID_ORDER', `重排顺序必须是 1 到 ${total} 的全部幻灯片，不能遗漏或重复（当前给出 ${order.length} 项）`);
    }
    assertSlideNumbersUnique(order, 'INVALID_ORDER', `重排顺序必须是 1 到 ${total} 的全部幻灯片，不能重复`);
    plan = [{ baseName: `${base}-reordered`, pages: order }];
  }

  const items = [];
  const outputs = [];
  for (let i = 0; i < plan.length; i += 1) {
    const step = plan[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: plan.length, file: path.basename(file), stage: 'pptx-organize' });
    const selected = step.pages.map((num) => loaded.entries[num - 1]);
    try {
      const r = await writeOrganizedPptx(loaded, selected, outDir, step.baseName);
      outputs.push(r.output);
      items.push({ input: file, output: r.output, ok: true, slides: step.pages, size: r.size });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('PPTX_VERIFY_FAILED', String((err && err.message) || err));
      items.push({ input: file, ok: false, code: u.code || 'PPTX_VERIFY_FAILED', error: u.message || String(err), slides: step.pages });
    }
  }
  return { ok: true, mode, items, outputs, slideCount: total, folder: outDir };
}

// ---------------------------------------------------------------------------
// Office 内嵌媒体重压缩（docx / pptx / xlsx 的 media 图片）
// ---------------------------------------------------------------------------

const MEDIA_PRESETS = {
  light: { maxDim: 2560, quality: 85 },
  balanced: { maxDim: 1920, quality: 75 },
  small: { maxDim: 1600, quality: 65 },
  strong: { maxDim: 1280, quality: 55 },
};

const OFFICE_MEDIA = {
  docx: { part: 'word/document.xml', prefix: 'word/media/', label: 'Word' },
  pptx: { part: 'ppt/presentation.xml', prefix: 'ppt/media/', label: 'PPT' },
  xlsx: { part: 'xl/workbook.xml', prefix: 'xl/media/', label: 'Excel' },
};

async function recompressMediaImage(buf, ext, { maxDim, quality }) {
  if (!['jpg', 'jpeg', 'png', 'webp'].includes(ext)) throw new Error('unsupported media type');
  const meta = await sharp(buf, { failOn: 'none' }).metadata();
  if (!meta.width || !meta.height) throw new Error('no dimensions');
  if ((meta.pages && meta.pages > 1) || meta.format === 'gif') throw new Error('animated image skipped');
  let p = sharp(buf, { failOn: 'none' }).rotate();
  const w = meta.width;
  const h = meta.height;
  // 带 EXIF 方向 5-8 时宽高交换，用 sharp 自动摆正后的尺寸判断；统一用 inside 限制长边。
  p = p.resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true });
  if (ext === 'jpg' || ext === 'jpeg') {
    p = p.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true });
  } else if (ext === 'png') {
    p = p.png({ compressionLevel: 9, palette: quality < 80, quality, effort: 7 });
  } else {
    p = p.webp({ quality, effort: 4 });
  }
  return p.toBuffer();
}

/**
 * 压缩 docx / pptx / xlsx 包内 word|ppt|xl/media 下的 jpg/png/webp 图片（sharp 重编码/缩小长边），
 * 只在结果更小时替换；其余条目（XML、关系、字体等）原样保留。生成后复验 ZIP 与条目列表。
 * opts: { outDir, kind: 'docx'|'pptx'|'xlsx', preset?: 'light'|'balanced'|'small'|'strong', quality?, maxDim?, onProgress? }
 * 返回 { ok:true, items:[{input, output, ok, originalBytes, newBytes, savedBytes, imagesReplaced, imagesSkipped, imagesTotal, ...}], okCount, folder, kind, preset }
 */
export async function compressOfficeMedia(files, opts = {}) {
  const kind = OFFICE_MEDIA[opts.kind] ? opts.kind : 'docx';
  const info = OFFICE_MEDIA[kind];
  await assertFiles(
    files,
    (f) => path.extname(f).toLowerCase() === `.${kind}`,
    `${info.label} 媒体压缩只能处理 .${kind} 文件`,
  );
  const outDir = ensureDir(String(opts.outDir || ''));
  const presetName = MEDIA_PRESETS[opts.preset] ? opts.preset : 'balanced';
  const preset = MEDIA_PRESETS[presetName];
  const quality = Math.min(100, Math.max(30, Math.round(Number(opts.quality) || preset.quality)));
  const maxDim = Math.min(4096, Math.max(480, Math.round(Number(opts.maxDim) || preset.maxDim)));

  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: `${kind}-media-compress` });
    let beforeBytes = 0;
    try {
      const bytes = await fsp.readFile(file);
      beforeBytes = bytes.length;
      let zip;
      try {
        zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
      } catch {
        throw new UserError('OFFICE_CORRUPT', `无法读取 .${kind} 文件（文件损坏、被加密或不是有效的 Office 文档）：${path.basename(file)}`);
      }
      if (!zip.file(info.part)) throw new UserError('OFFICE_CORRUPT', `这不是有效的 .${kind} 文件：${path.basename(file)}`);

      const mediaNames = Object.keys(zip.files).filter((n) => (
        n.startsWith(info.prefix) && !zip.files[n].dir && /\.(jpe?g|png|webp)$/i.test(n)
      ));
      let replaced = 0;
      let skipped = 0;
      for (const name of mediaNames) {
        try {
          const original = await zip.files[name].async('nodebuffer');
          const ext = path.extname(name).slice(1).toLowerCase();
          const next = await recompressMediaImage(original, ext, { maxDim, quality });
          if (next.length > 0 && next.length < original.length) {
            zip.file(name, next);
            replaced += 1;
          } else {
            skipped += 1;
          }
        } catch {
          skipped += 1;
        }
      }

      const outBytes = await zip.generateAsync({
        type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 }, platform: 'DOS',
      });
      // 校验：重新解压 CRC 通过、条目列表与原包一致、主文档部件存在。
      let check;
      try {
        check = await JSZip.loadAsync(outBytes, { checkCRC32: true });
      } catch {
        throw new UserError('OFFICE_VERIFY_FAILED', `媒体压缩后的 ZIP 完整性校验未通过：${path.basename(file)}`);
      }
      const namesA = Object.keys(zip.files).sort();
      const namesB = Object.keys(check.files).sort();
      if (namesA.length !== namesB.length || namesA.some((n, idx) => n !== namesB[idx])) {
        throw new UserError('OFFICE_VERIFY_FAILED', `媒体压缩后的包内条目与原稿不一致：${path.basename(file)}`);
      }
      if (!check.file(info.part)) throw new UserError('OFFICE_VERIFY_FAILED', `媒体压缩后缺少主文档部件：${path.basename(file)}`);

      const improved = outBytes.length < bytes.length;
      const finalBytes = improved ? outBytes : bytes;
      const out = uniquePath(outDir, safeName(`${baseOf(file)}-media`, 'file'), `.${kind}`);
      await fsp.writeFile(out, finalBytes);
      // 无收益（整体体积未变小）时给出人类可读的原因；note 保留既有 code 供程序判断。
      const noGainReason = improved ? undefined : (mediaNames.length === 0
        ? '包内没有可压缩的内嵌图片（jpg/png/webp）'
        : (replaced === 0
          ? '内嵌图片本身已足够紧凑（或格式不支持），没有可替换的图片'
          : '虽已替换部分图片，但重新打包后整体体积未变小，已输出原文件副本'));
      items.push({
        input: file, ok: true, output: out,
        originalBytes: beforeBytes, newBytes: finalBytes.length,
        savedBytes: Math.max(0, beforeBytes - finalBytes.length),
        imagesReplaced: replaced, imagesSkipped: skipped, imagesTotal: mediaNames.length,
        preset: presetName, quality, maxDim,
        note: improved ? undefined : 'mediaNoGainOrAlreadyTight',
        ...(noGainReason ? { reason: noGainReason } : {}),
      });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('OFFICE_CORRUPT', String((err && err.message) || err));
      items.push({ input: file, ok: false, code: u.code || 'OFFICE_CORRUPT', error: u.message || String(err), originalBytes: beforeBytes });
    }
  }
  const okCount = items.filter((x) => x.ok).length;
  return { ok: true, items, okCount, folder: outDir, kind, preset: presetName };
}

/**
 * O01–O03 Office 压缩统一入口（D9/P0-7）。
 * mode 'repack'（默认）：仅无损重打包（doc-tools.compressOffice，逐条 SHA-256 校验，不变大则输出原文件副本）。
 * mode 'images'：连内嵌图片一起压缩（compressOfficeMedia：重编码/缩小 media 图片，保留 ZIP 复核与
 * 「体积不更大」兜底，输出另存不覆盖源文件）。
 * 返回项沿用 compressOffice / compressOfficeMedia 字段，并在顶层附带 mode。
 * 无收益时 item.note 给出既有 code，item.reason 给人类可读原因。
 */
export async function compressOfficeWithMode(files, opts = {}) {
  const kind = OFFICE_MEDIA[opts.kind] ? opts.kind : 'docx';
  const mode = opts.mode === 'images' ? 'images' : 'repack';
  if (mode === 'images') {
    const r = await compressOfficeMedia(files, { ...opts, kind });
    return { ...r, mode };
  }
  const r = await compressOffice(files, { ...opts, kind });
  const items = (Array.isArray(r.items) ? r.items : []).map((it) => {
    if (!it || !it.ok || it.reason) return it;
    if (it.note === 'officeAlreadyTight') {
      return { ...it, reason: '重新打包后体积没有变小（原文件已是较优压缩），已输出原文件副本' };
    }
    return it;
  });
  return { ...r, items, mode };
}
