// 指间轻转 · 证件照排版 I13（makeIdPhotos）
// 规则（写进 tool-catalog 描述）：
//   - 规格：1inch 一寸 25×35mm；big1inch 大一寸 33×48mm；2inch 二寸 35×49mm；small2inch 小二寸 35×45mm；custom 自定义像素（宽x高）
//   - 单张像素 = round(物理 mm / 25.4 × DPI)；dpi 150–600，默认 300（custom 规格下 DPI 只写入元数据）
//   - fit=cover（默认）：先按 EXIF 摆正，再居中裁剪填满（不保证人脸合规）；fit=contain：完整保留、空白补齐
//   - cropAnchor=center（默认）/top：cover 裁剪时 top 保留图片顶部；autoOrient=宽>高 的源图先顺时针转 90° 成竖图再裁剪
//   - mirror=水平翻转（单张与排版用图都先翻转再裁剪）
//   - dedupe=按内容 SHA-256 去重：相同内容只处理第一张，其余跳过并列在 notes（不计 failed）
//   - roster=名单文本（textarea，每行「匹配文本,工号,姓名」；空行与 # 注释忽略）：
//     只做精确认定：匹配文本与原文件名（含扩展名）或去扩展名后的文件名完全相等才算命中（先去掉首尾空格，区分大小写），
//     不做子串/模糊包含匹配；同一匹配文本在名单里出现多行时，按输入顺序逐行消费（第 1 张用第 1 行、第 2 张用第 2 行…），
//     行用完后的剩余同名文件按未匹配处理（沿用原名，并在 notes 写明「名单中该匹配文本的行已用完」）；
//     匹配到 → 单张输出 <工号>_<姓名><扩展名>（清理非法字符），item.roster.matchType='exact'；
//     未精确匹配 → 沿用原名，并在 notes 逐项写清「未精确匹配，沿用原名」（不静默配对）；
//     同一匹配文本多行但只有一个文件 → 取第一行并在 notes 提示；同一人的多张照片输出同名时按现有防覆盖逻辑追加 -2/-3
//   - pad=white（默认，仅 contain 生效）→ 白底 JPEG；pad=transparent（仅 contain 生效）→ 输出 PNG（带透明通道）
//   - layout=single（默认）只出单张；photo6 → 6 寸相纸 4×6in（1200×1800 @300dpi）；photo5 → 5 寸 3.5×5in（1050×1500 @300dpi）
//     相纸四周留边与照片间隔各 3mm（300dpi 下 35px），证件照按所选 DPI 的像素尺寸等比放入，行列自动铺满，居中排布
//   - 不做换底、抠图、美颜
// 输出：单张 <原名>-证件照.jpg（roster 匹配时为 <工号>_<姓名>.jpg；透明留白时为 .png）；排版 <名>-排版.jpg（重名追加 -2 / -3；不覆盖输入）
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { UserError, errorCodeOf } from './errors.mjs';
import { assertFiles, baseOf, ensureDir, isImage, safeName, uniquePath } from './files.mjs';

export const ID_PHOTO_SPECS = {
  '1inch': { mmW: 25, mmH: 35, label: '一寸 25×35mm' },
  big1inch: { mmW: 33, mmH: 48, label: '大一寸 33×48mm' },
  '2inch': { mmW: 35, mmH: 49, label: '二寸 35×49mm' },
  small2inch: { mmW: 35, mmH: 45, label: '小二寸 35×45mm' },
};

export const ID_PHOTO_PAPERS = {
  photo6: { width: 1200, height: 1800, label: '6 寸相纸（4×6 英寸）' },
  photo5: { width: 1050, height: 1500, label: '5 寸相纸（3.5×5 英寸）' },
};

/** 相纸排版固定 300 DPI；留边与间隔 3mm。 */
export const PAPER_DPI = 300;
export const PAPER_MARGIN_MM = 3;
export const PAPER_GAP_MM = 3;
const JPEG_QUALITY = 95;
const MAX_CUSTOM_PX = 10000;

function pickEnum(value, allowed, def, code, label) {
  if (value === undefined || value === null || String(value).trim() === '') return def;
  const v = String(value).trim().toLowerCase();
  if (allowed.includes(v)) return v;
  throw new UserError(code, `${label}不支持：${value}（可选：${allowed.join(' / ')}）`);
}

/** 宽容的布尔读取：undefined/null/'' 取默认；'true'/'1'/'yes'/'on' 为真，'false'/'0'/'no'/'off' 为假。 */
function optionBool(value, def = false) {
  if (value === undefined || value === null || value === '') return def;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return def;
}

/**
 * 解析证件照名单（textarea）：每行「匹配文本,工号,姓名」（中英文逗号均可）。
 * 空行与 # 开头的注释行忽略；列数不是 3 或任一列为空 → INVALID_ROSTER（行号按原文 1 起）。
 */
function parseRoster(raw) {
  const text = Array.isArray(raw) ? raw.join('\n') : (raw === undefined || raw === null ? '' : String(raw));
  const entries = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/[,，]/).map((s) => s.trim());
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new UserError('INVALID_ROSTER', `名单第 ${i + 1} 行格式不对：${line}（每行应为「匹配文本,工号,姓名」，三列都不能为空）`);
    }
    entries.push({ match: parts[0], id: parts[1], name: parts[2] });
  }
  return entries;
}

/**
 * 名单匹配（仅精确认定 + 逐行消费）：匹配文本（去首尾空格）=== 原文件名（含扩展名）或去扩展名后的文件名，
 * 完全相等（区分大小写），不做子串/模糊包含匹配。
 * 同一文件精确命中多行（典型：同一匹配文本在名单里出现多行，分别属不同工号/房号）时，
 * 取其中「尚未使用」（不在 used 集合里）的第一条；整组行都用完 → entry=null（由调用方按未匹配处理并写明「行已用完」）。
 * 返回 { entry, exactCount, matches }；exactCount 为精确命中行数，matches 为精确命中行的匹配文本（去重）；
 * 无精确命中时 entry=null、matches=[]。
 */
function matchRosterEntry(entries, input, used = new Set()) {
  const file = path.basename(input).trim();
  const base = baseOf(input).trim();
  const exact = entries.filter((e) => e.match.trim() === file || e.match.trim() === base);
  if (exact.length === 0) return { entry: null, exactCount: 0, matches: [] };
  const matches = [...new Set(exact.map((e) => e.match.trim()))];
  const free = exact.find((e) => !used.has(e));
  return { entry: free || null, exactCount: exact.length, matches };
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
  const candidate = uniquePath(dir, base, ext);
  if (blocked.has(path.resolve(candidate))) {
    // 极端情况：输出名撞上输入文件 → 追加 -2/-3
    const cleanExt = ext.startsWith('.') ? ext : '.' + ext;
    const cleanBase = String(base).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 150) || 'output';
    let i = 2;
    let c = candidate;
    do {
      c = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
      i += 1;
      if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的输出文件名');
    } while (fs.existsSync(c) || blocked.has(path.resolve(c)));
    return c;
  }
  return candidate;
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

function parseCustomSize(raw) {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  const m = /^(\d+(?:\.\d+)?)\s*[xX×*]\s*(\d+(?:\.\d+)?)$/.exec(s);
  if (!m) {
    throw new UserError('INVALID_CUSTOM_SIZE', `自定义尺寸格式不对：${s || '（空）'}（请填写「宽x高」，如 600x800）`);
  }
  const width = Math.round(Number(m[1]));
  const height = Math.round(Number(m[2]));
  if (!(width >= 1 && height >= 1)) throw new UserError('INVALID_CUSTOM_SIZE', '自定义尺寸的宽和高都必须大于 0');
  if (width > MAX_CUSTOM_PX || height > MAX_CUSTOM_PX) {
    throw new UserError('INVALID_SIZE', `自定义像素尺寸不能超过 ${MAX_CUSTOM_PX}×${MAX_CUSTOM_PX}`);
  }
  return { width, height };
}

/**
 * 把一张图按规格渲染成证件照 buffer（EXIF 摆正 → autoOrient 横转竖 → mirror 翻转 →
 * cover 裁剪（cropAnchor=center/top）/ contain 留白 → 写 DPI 元数据）。
 */
async function renderIdPhoto(input, { targetW, targetH, fit, transparent, dpi, mirror = false, autoOrient = false, cropAnchor = 'center' }) {
  let p = sharp(input, { failOn: 'none' }).rotate();
  let rotated = false;
  if (autoOrient) {
    const meta = await sharp(input, { failOn: 'none' }).metadata();
    const orientation = Number(meta.orientation) || 1;
    const swapped = orientation >= 5 && orientation <= 8;
    const ow = swapped ? meta.height : meta.width;
    const oh = swapped ? meta.width : meta.height;
    // 宽 > 高（EXIF 摆正后的尺寸）→ 顺时针转 90° 成竖图；.rotate().rotate(90) 叠加在 EXIF 摆正之后
    if (ow > oh) {
      p = p.rotate(90);
      rotated = true;
    }
  }
  if (mirror) p = p.flop();
  if (fit === 'cover') {
    p = p.resize(targetW, targetH, { fit: 'cover', position: cropAnchor === 'top' ? 'top' : 'centre' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true });
  } else if (transparent) {
    p = p.resize(targetW, targetH, { fit: 'contain', position: 'centre', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png({ compressionLevel: 9 });
  } else {
    p = p.resize(targetW, targetH, { fit: 'contain', position: 'centre', background: '#ffffff' })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true });
  }
  // 写入输出 DPI 元数据的 density（JPEG JFIF / PNG pHYs）
  p = p.withMetadata({ density: dpi });
  const { data, info } = await p.toBuffer({ resolveWithObject: true });
  return { data, info, rotated };
}

/** 计算相纸上证照网格（居中、留边与间隔各 3mm）；放不下时抛 PHOTO_TOO_LARGE。 */
function paperGrid(targetW, targetH, layoutKey) {
  const paper = ID_PHOTO_PAPERS[layoutKey];
  const margin = Math.round((PAPER_MARGIN_MM * PAPER_DPI) / 25.4);
  const gap = Math.round((PAPER_GAP_MM * PAPER_DPI) / 25.4);
  const usableW = paper.width - 2 * margin;
  const usableH = paper.height - 2 * margin;
  if (targetW > usableW || targetH > usableH) {
    throw new UserError('PHOTO_TOO_LARGE', `证件照 ${targetW}×${targetH} 像素放不下 ${paper.label} 的版心（${usableW}×${usableH} 像素，四周留边 ${PAPER_MARGIN_MM}mm）；请降低 DPI 或换用较小的规格`);
  }
  const cols = Math.floor((usableW + gap) / (targetW + gap));
  const rows = Math.floor((usableH + gap) / (targetH + gap));
  if (cols < 1 || rows < 1) {
    throw new UserError('PHOTO_TOO_LARGE', `证件照 ${targetW}×${targetH} 像素放不下 ${paper.label} 的版心（${usableW}×${usableH} 像素）；请降低 DPI 或换用较小的规格`);
  }
  const capacity = cols * rows;
  const totalW = cols * targetW + (cols - 1) * gap;
  const totalH = rows * targetH + (rows - 1) * gap;
  const startX = Math.round((paper.width - totalW) / 2);
  const startY = Math.round((paper.height - totalH) / 2);
  return { paper, margin, gap, cols, rows, capacity, startX, startY };
}

/**
 * 把一组（可能不同的）证件照按行列顺序合成一张相纸；超出 maxPhotos 的位置留空（白底）。
 * maxPhotos 缺省 = 网格容量（整版排满）。
 */
async function composeSheet(photoBufs, targetW, targetH, layoutKey, maxPhotos) {
  const grid = paperGrid(targetW, targetH, layoutKey);
  const limit = Math.max(1, Math.min(grid.capacity, Number.isFinite(maxPhotos) && maxPhotos > 0 ? Math.floor(maxPhotos) : grid.capacity));
  const used = photoBufs.slice(0, limit);
  const layers = used.map((buf, i) => {
    const r = Math.floor(i / grid.cols);
    const c = i % grid.cols;
    return {
      input: buf,
      left: grid.startX + c * (targetW + grid.gap),
      top: grid.startY + r * (targetH + grid.gap),
    };
  });
  const { data, info } = await sharp({ create: { width: grid.paper.width, height: grid.paper.height, channels: 3, background: '#ffffff' } })
    .composite(layers)
    .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
    .withMetadata({ density: PAPER_DPI })
    .toBuffer({ resolveWithObject: true });
  return {
    data, info, cols: grid.cols, rows: grid.rows, count: used.length, capacity: grid.capacity,
    margin: grid.margin, gap: grid.gap,
    paperWidth: grid.paper.width, paperHeight: grid.paper.height, paper: layoutKey, paperLabel: grid.paper.label, paperDpi: PAPER_DPI,
  };
}

/** 旧行为（per-file）：把同一张证件照按行列铺满相纸；返回排版图 buffer 与行列/张数。 */
async function composeLayout(photoBuf, targetW, targetH, layoutKey) {
  const grid = paperGrid(targetW, targetH, layoutKey);
  return composeSheet(Array.from({ length: grid.capacity }, () => photoBuf), targetW, targetH, layoutKey);
}

/**
 * I13 证件照排版。
 * 返回 { ok, items:[{ input, ok, output, width, height, dpi, spec, fit, pad, format, layout?:{ output, width, height, cols, rows, count, ... } }], outputs, failed, notes? }
 */
export async function makeIdPhotos(files, opts = {}) {
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const outDir = requireOutDir(opts);
  await assertFiles(files, isImage, '证件照排版只支持常见图片格式（JPG / PNG / WebP / GIF / TIFF / AVIF）');

  const spec = pickEnum(opts.spec, ['1inch', 'big1inch', '2inch', 'small2inch', 'custom'], '1inch', 'INVALID_SPEC', '证件照规格');
  const fit = pickEnum(opts.fit, ['cover', 'contain'], 'cover', 'INVALID_FIT', '适配方式');
  const padMode = pickEnum(opts.pad, ['white', 'transparent'], 'white', 'INVALID_PAD', '留白颜色');
  const layoutKey = pickEnum(opts.layout, ['single', 'photo6', 'photo5'], 'single', 'INVALID_LAYOUT', '排版');
  const layoutMode = pickEnum(opts.layoutMode, ['per-file', 'group'], 'per-file', 'INVALID_LAYOUT', '排版模式');
  let perSheet = 0;
  if (opts.perSheet !== undefined && opts.perSheet !== null && String(opts.perSheet).trim() !== '') {
    const n = Number(opts.perSheet);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 50) {
      throw new UserError('INVALID_OPTION', `每版张数必须是 0 到 50 的整数（0 表示自动排满）：${opts.perSheet}`);
    }
    perSheet = n;
  }

  let dpi = 300;
  if (opts.dpi !== undefined && opts.dpi !== null && opts.dpi !== '') {
    const n = Number(opts.dpi);
    if (!Number.isFinite(n) || n < 150 || n > 600) throw new UserError('INVALID_DPI', `DPI 必须在 150 到 600 之间：${opts.dpi}`);
    dpi = Math.round(n);
  }
  const cropAnchor = pickEnum(opts.cropAnchor, ['center', 'top'], 'center', 'INVALID_CROP', '裁剪位置');
  const dedupe = optionBool(opts.dedupe, false);
  const mirror = optionBool(opts.mirror, false);
  const autoOrient = optionBool(opts.autoOrient, false);
  const roster = parseRoster(opts.roster);

  let targetW;
  let targetH;
  let specLabel;
  if (spec === 'custom') {
    ({ width: targetW, height: targetH } = parseCustomSize(opts.custom));
    specLabel = `自定义 ${targetW}×${targetH}px`;
  } else {
    const s = ID_PHOTO_SPECS[spec];
    targetW = Math.max(1, Math.round((s.mmW / 25.4) * dpi));
    targetH = Math.max(1, Math.round((s.mmH / 25.4) * dpi));
    specLabel = s.label;
  }
  // 透明留白只在 contain 时有效，且只能输出 PNG；其余情况输出 JPEG
  const transparent = fit === 'contain' && padMode === 'transparent';
  const outExt = transparent ? '.png' : '.jpg';
  const outFormat = transparent ? 'png' : 'jpeg';
  // group 仅对相纸排版（photo6 / photo5）有意义；single 时忽略 group，仍只出单张
  const groupMode = layoutMode === 'group' && layoutKey !== 'single';
  const grid = groupMode ? paperGrid(targetW, targetH, layoutKey) : null;
  const sheetLimit = grid ? (perSheet > 0 ? Math.min(perSheet, grid.capacity) : grid.capacity) : 0;

  const blocked = new Set(files.map((f) => path.resolve(f)));
  const items = [];
  const warnings = [];
  const rendered = [];
  const sheets = [];
  const hashSeen = new Map(); // 内容 SHA-256 → 首次出现的输入（dedupe 用）
  const rosterUsed = new Set();
  const rosterUnmatched = [];
  const rosterRepeated = [];
  const rosterExhausted = []; // 精确命中但该匹配文本的名单行已被前面同名照片逐行用完的输入
  let orientedCount = 0;
  const total = files.length;
  for (let i = 0; i < total; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    const name = path.basename(input);
    if (typeof opts.onProgress === 'function') {
      try {
        opts.onProgress({ current: i + 1, total, file: input, stage: 'image-idphoto' });
      } catch {
        /* ignore */
      }
    }
    try {
      // 内容去重：SHA-256 相同的只处理首次出现的文件，其余跳过（不计 failed）
      if (dedupe) {
        const hash = createHash('sha256').update(await fsp.readFile(input)).digest('hex');
        const firstInput = hashSeen.get(hash);
        if (firstInput !== undefined) {
          items.push({
            input, ok: false, skipped: true, duplicateOf: firstInput, code: 'DUPLICATE',
            error: `内容与 ${path.basename(firstInput)} 相同，已按内容去重跳过`,
          });
          continue;
        }
        hashSeen.set(hash, input);
      }
      const photo = await renderIdPhoto(input, { targetW, targetH, fit, transparent, dpi, mirror, autoOrient, cropAnchor });
      if (photo.rotated) orientedCount += 1;
      // 名单匹配（仅精确认定 + 逐行消费）：只有成功渲染的照片才消费名单行；
      // 同一匹配文本多行 → 第 1 张用第 1 行、第 2 张用第 2 行…；行用完后的剩余同名文件按未匹配处理（沿用原名）
      let displayBase = baseOf(input);
      let rosterHit = null;
      if (roster.length > 0) {
        const m = matchRosterEntry(roster, input, rosterUsed);
        if (m.entry) {
          rosterHit = m.entry;
          rosterUsed.add(m.entry);
          displayBase = safeName(`${m.entry.id}_${m.entry.name}`, 'photo');
          if (m.exactCount > 1 && !rosterRepeated.some((x) => x.match === m.entry.match)) {
            rosterRepeated.push({ match: m.entry.match, count: m.exactCount, id: m.entry.id, name: m.entry.name });
          }
        } else {
          rosterUnmatched.push(input);
          if (m.matches.length > 0) {
            // 精确命中但该匹配文本下的名单行已被前面的同名照片逐行用完 → 记下耗尽说明
            for (const mt of m.matches) rosterExhausted.push({ input, match: mt });
          }
        }
      }
      const singleOut = availablePath(outDir, rosterHit ? displayBase : `${baseOf(input)}-证件照`, outExt, blocked);
      await fsp.writeFile(singleOut, photo.data);
      blocked.add(path.resolve(singleOut));
      const item = {
        input, ok: true, output: singleOut, width: targetW, height: targetH, dpi, spec, fit,
        pad: padMode, format: outFormat, outputBytes: photo.data.length,
      };
      if (rosterHit) item.roster = { id: rosterHit.id, name: rosterHit.name, matchedText: rosterHit.match, matchType: 'exact' };
      if (groupMode) {
        rendered.push({ item, input, data: photo.data, displayBase });
        items.push(item);
      } else if (layoutKey !== 'single') {
        const lay = await composeLayout(photo.data, targetW, targetH, layoutKey);
        const layOut = availablePath(outDir, `${displayBase}-排版`, '.jpg', blocked);
        await fsp.writeFile(layOut, lay.data);
        blocked.add(path.resolve(layOut));
        item.layout = {
          output: layOut, width: lay.paperWidth, height: lay.paperHeight, cols: lay.cols, rows: lay.rows,
          count: lay.count, photos: lay.count, margin: lay.margin, gap: lay.gap,
          paper: lay.paper, paperLabel: lay.paperLabel, dpi: lay.paperDpi, outputBytes: lay.data.length,
        };
        items.push(item);
      } else {
        items.push(item);
      }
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
  const skippedItems = items.filter((it) => it.skipped);
  const failedItems = items.filter((it) => !it.ok && !it.skipped);
  if (okItems.length === 0) {
    const first = failedItems[0] || {};
    throw new UserError(first.code || 'UNKNOWN', first.error || '证件照排版失败');
  }
  if (failedItems.length > 0) {
    warnings.push(`有 ${failedItems.length} 个文件失败：${failedItems.map((f) => `${path.basename(f.input)}（${f.error}）`).join('；')}`);
  }
  // group 模式：按输入顺序把成功渲染的证件照分批合版（每版最多 perSheet / 网格容量张），
  // 输出名为 <首图基名>-排版-01.jpg（uniquePath 防覆盖）。
  if (groupMode && rendered.length) {
    const firstBase = rendered[0].displayBase;
    for (let start = 0; start < rendered.length; start += sheetLimit) {
      checkCancelled(opts);
      const chunk = rendered.slice(start, start + sheetLimit);
      const sheetNo = sheets.length + 1;
      const lay = await composeSheet(chunk.map((x) => x.data), targetW, targetH, layoutKey, sheetLimit);
      const layOut = availablePath(outDir, `${firstBase}-排版-${String(sheetNo).padStart(2, '0')}`, '.jpg', blocked);
      await fsp.writeFile(layOut, lay.data);
      blocked.add(path.resolve(layOut));
      const sheet = {
        sheet: sheetNo, output: layOut, width: lay.paperWidth, height: lay.paperHeight,
        cols: lay.cols, rows: lay.rows, count: lay.count, capacity: lay.capacity,
        photos: chunk.map((x) => x.input),
        margin: lay.margin, gap: lay.gap, paper: lay.paper, paperLabel: lay.paperLabel,
        dpi: lay.paperDpi, outputBytes: lay.data.length,
      };
      sheets.push(sheet);
      chunk.forEach((x) => {
        x.item.sheet = sheetNo;
        x.item.layout = { ...sheet };
      });
    }
  }
  const outputs = [];
  for (const it of okItems) {
    outputs.push(it.output);
    if (!groupMode && it.layout && it.layout.output) outputs.push(it.layout.output);
  }
  if (groupMode) for (const s of sheets) outputs.push(s.output);
  const notes = [`证件照：${specLabel}，${dpi} DPI，单张 ${targetW}×${targetH} 像素（${fit === 'cover' ? (cropAnchor === 'top' ? '保留顶部裁剪填满' : '居中裁剪填满') : (transparent ? '留白透明' : '留白白底')}）`];
  const withLayout = okItems.filter((it) => it.layout);
  if (groupMode && sheets.length) {
    const s0 = sheets[0];
    notes.push(`已排版：${s0.paperLabel} ${s0.width}×${s0.height} 像素（300 DPI），共 ${sheets.length} 版，每版最多 ${sheetLimit} 张（网格 ${s0.cols} 列 × ${s0.rows} 行，各版 ${sheets.map((s) => s.count).join('/')} 张）；相纸留边/间隔 ${PAPER_MARGIN_MM}mm`);
  } else if (withLayout.length) {
    const ly = withLayout[0].layout;
    notes.push(`已排版：${ly.paperLabel} ${ly.width}×${ly.height} 像素（300 DPI），每行 ${ly.cols} 张 × ${ly.rows} 行 = ${ly.count} 张；相纸留边/间隔 ${PAPER_MARGIN_MM}mm`);
  }
  if (fit === 'cover') {
    notes.push(cropAnchor === 'top'
      ? '裁剪按保留顶部进行（cropAnchor=top），不保证人脸合规；本工具不换背景、不抠图、不美颜，请对照办理要求核对'
      : '裁剪按居中覆盖进行，不保证人脸合规；本工具不换背景、不抠图、不美颜，请对照办理要求核对');
  }
  if (mirror) notes.push('已对每张照片做水平翻转（mirror）');
  if (autoOrient) {
    notes.push(orientedCount > 0
      ? `自动转正：${orientedCount} 张宽>高的源图已顺时针转 90° 成竖图（autoOrient）`
      : '自动转正：未发现宽>高的源图（autoOrient）');
  }
  if (skippedItems.length > 0) {
    notes.push(`内容去重：跳过 ${skippedItems.length} 张内容相同的文件（${skippedItems.map((it) => `${path.basename(it.input)} → ${path.basename(it.duplicateOf)}`).join('；')}）`);
  }
  if (roster.length > 0) {
    const matchedCount = okItems.filter((it) => it.roster).length;
    notes.push(`名单匹配：${matchedCount} 张按「工号_姓名」命名；未精确匹配 ${rosterUnmatched.length} 张，沿用原名${rosterUnmatched.length ? `：${rosterUnmatched.map((f) => path.basename(f)).join('、')}` : ''}`);
    for (const r of rosterRepeated) {
      const consumed = roster.filter((e) => rosterUsed.has(e) && e.match.trim() === String(r.match).trim());
      if (consumed.length > 1) {
        notes.push(`名单匹配文本「${r.match}」出现 ${r.count} 次，已按输入顺序逐行匹配 ${consumed.length} 张照片（依次：${consumed.map((e) => `${e.id} / ${e.name}`).join('、')}）；同名输出按 -2/-3 防覆盖`);
      } else {
        // 同一匹配文本多行但只有一个文件 → 仍取第一行并提示（现有行为）
        notes.push(`名单匹配文本「${r.match}」出现 ${r.count} 次，已取第一行（${r.id} / ${r.name}）；同名输出按 -2/-3 防覆盖`);
      }
    }
    if (rosterExhausted.length > 0) {
      const byMatch = new Map();
      for (const x of rosterExhausted) {
        if (!byMatch.has(x.match)) byMatch.set(x.match, []);
        byMatch.get(x.match).push(x.input);
      }
      for (const [mt, inputs] of byMatch) {
        const uniq = [...new Set(inputs)];
        notes.push(`名单中该匹配文本的行已用完（匹配文本「${mt}」的名单行已被前面的同名照片逐行用完）：${uniq.map((f) => path.basename(f)).join('、')}，沿用原名`);
      }
    }
    const unused = roster.filter((e) => !rosterUsed.has(e));
    if (unused.length > 0) {
      notes.push(`名单中未匹配到文件的 ${unused.length} 行：${unused.map((e) => e.match).join('、')}`);
    }
  }
  if (transparent) notes.push('透明留白已输出 PNG（JPEG 不支持透明）');

  const result = { ok: true, items, outputs, failed: failedItems.length, skipped: skippedItems.length, notes };
  if (groupMode) {
    result.layoutMode = layoutMode;
    result.perSheet = sheetLimit;
    result.sheets = sheets;
  }
  if (warnings.length) result.warnings = warnings;
  return result;
}
