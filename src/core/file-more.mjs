// 指间轻转 · 文件增强工具核心（2026-12-30 核心迭代 S2）
//   F04 zip-tool         zipPack(paths, opts) / zipUnpack(files, opts)
//   F05 file-duplicates  findDuplicates(files, opts)
//   F07 file-organize    organizeFiles(files, opts)
//
// 统一约定（与 file-tools.mjs / media-extra.mjs 一致）：
//   - 导出函数均为 async；opts.outDir 必填（findDuplicates 的 move 模式与 dryRun 例外见各函数注释）
//   - 单项失败记入 items[].ok=false（带 code / error）；全部失败时抛首个 UserError
//   - 不覆盖原文件；不删除用户文件（仅跨卷复制校验成功后 unlink 源文件，属“移动”）
//   - opts.onProgress({current,total,file,stage})、opts.signal?.aborted / opts.isCancelled()
//   - UI 英文文案由主进程按错误码本地化，这里的 message 为中文兜底
//
// ZIP 实现说明（jszip 3.10.2，零新增依赖）：
//   - 先自解析 EOCD + 中央目录，得到每个条目的原始文件名字节与通用标志位：
//       bit 11 = 1 → UTF-8 名称；bit 11 = 0 → 用 TextDecoder('gbk') 解码（中文 Windows 压缩软件的常见做法）。
//     通过 JSZip.loadAsync 的 decodeFileName 钩子把同一份解码结果交给 jszip，避免 jszip 一律按 UTF-8 解出乱码。
//   - 限制（如实声明）：
//       1) bit 11 = 0 的名称一律按 GBK 解码：纯 ASCII 名称不受影响；使用 CP437/DOS 西文编码的非 ASCII 名称
//          可能被错误解码（结果里出现 U+FFFD 时会在 warnings 中明确提示“可能乱码”）。
//          未解析 Info-ZIP Unicode Path extra field (0x7075)；带 bit 11 标记且合法的 UTF-8 名称正常处理。
//       2) 不支持分卷（.z01/.partN/多卷标志）、ZIP64、命令行加密 ZIP（AES/传统 ZipCrypto 条目一律 ZIP_ENCRYPTED）、
//          deflate64/PPMd 等非 store/deflate 压缩方法（ZIP_UNSUPPORTED）。
//       3) 压缩包内同名路径（不区分大小写）、文件/目录同名、父子路径冲突一律 ZIP_UNSUPPORTED，避免在
//          大小写不敏感的文件系统上相互覆盖。
//       4) zlib 解压后不保留条目时间戳与外部属性（仅保留相对路径与内容）；符号链接条目按普通文件处理，
//          不还原符号链接（内容为链接目标字符串）。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { UserError, errorCodeOf } from './errors.mjs';
import { baseOf, ensureDir, extOf, safeName, uniqueDir, uniquePath } from './files.mjs';

/** 解压后总大小上限：1 GB。可用 opts.maxTotalBytes 覆盖（测试或高级用法）。 */
export const UNZIP_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** 可疑压缩比上限：未压缩 / 压缩 > 100 倍（且未压缩总量 > 10 MB）视为压缩炸弹。可用 opts.maxRatio 覆盖。 */
export const UNZIP_MAX_RATIO = 100;
/** 压缩比检查的未压缩总量门槛：小于 10 MB 的高压缩比（文本/空白文件）属正常，不判炸弹。 */
const UNZIP_RATIO_MIN_BYTES = 10 * 1024 * 1024;
/** 流式 SHA-256 的分块大小。 */
const HASH_CHUNK = 1024 * 1024;
const UTF8_DECODER = new TextDecoder('utf-8');
const GBK_DECODER = new TextDecoder('gbk');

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

function pickEnum(value, allowed, def, code, label) {
  if (value === undefined || value === null || String(value).trim() === '') return def;
  const v = String(value).trim().toLowerCase();
  if (allowed.includes(v)) return v;
  throw new UserError(code, `${label}不支持：${value}（可选：${allowed.join(' / ')}）`);
}

/** 校验并返回输出目录；create=false 时只校验不创建（用于 dryRun / unpack 先校验后落盘）。 */
function requireOutDir(opts, { create = true } = {}) {
  const dir = opts && typeof opts.outDir === 'string' ? opts.outDir.trim() : '';
  if (!dir) throw new UserError('OUT_DIR_REQUIRED', '请先选择输出目录');
  if (create) {
    try {
      ensureDir(dir);
    } catch (err) {
      throw new UserError('OUT_DIR_ERROR', `无法创建输出目录：${path.basename(dir)}（${(err && err.code) || (err && err.message)}）`);
    }
  }
  return dir;
}

/** 目标目录内找一个不冲突的文件名（不覆盖磁盘已有文件与本次已预留目标）。 */
function availablePath(dir, base, ext, blocked = new Set()) {
  const cleanBase = safeName(base, 'output');
  const cleanExt = ext.startsWith('.') ? ext : '.' + ext;
  let candidate = path.join(dir, cleanBase + cleanExt);
  let i = 2;
  while (fs.existsSync(candidate) || blocked.has(path.resolve(candidate))) {
    candidate = path.join(dir, `${cleanBase}-${i}${cleanExt}`);
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的输出文件名');
  }
  return candidate;
}

/** 在目录内找一个不冲突的完整文件名（保留原文件名，冲突时在扩展名前加 -2/-3…）。 */
function availableTarget(dir, filename, reserved) {
  const ext = path.extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  const cleanStem = safeName(stem, 'file');
  let candidate = path.join(dir, cleanStem + ext);
  let i = 2;
  while (fs.existsSync(candidate) || reserved.has(path.resolve(candidate))) {
    candidate = path.join(dir, `${cleanStem}-${i}${ext}`);
    i += 1;
    if (i > 100000) throw new UserError('NAME_CONFLICT', '找不到可用的输出文件名');
  }
  reserved.add(path.resolve(candidate));
  return candidate;
}

function formatDateTime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function formatSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 原始异常 → 面向用户的 UserError（保留 UserError 原码；ENOENT → FILE_NOT_FOUND，其余文件访问类 → FILE_ACCESS）。 */
function asUserError(err, fallbackCode, label) {
  if (err instanceof UserError) return err;
  const code = err && err.code;
  const msg = (err && err.message) || String(err);
  if (code === 'ENOENT') return new UserError('FILE_NOT_FOUND', `找不到文件：${label || msg}`);
  if (code && ['EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'EIO', 'EBUSY', 'ENOSPC', 'EEXIST', 'EXDEV'].includes(code)) {
    return new UserError('FILE_ACCESS', `无法访问${label ? `：${label}` : ''}（${code}）`);
  }
  return new UserError(fallbackCode || 'UNKNOWN', msg);
}

async function hashFileStream(file, opts) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: HASH_CHUNK })) {
    checkCancelled(opts);
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/** 跨卷移动回退：copyFile（EXCL，不覆盖）→ 大小 + SHA-256 校验 → unlink 源；任何失败清理副本并保留源。 */
async function copyVerifyUnlink(src, dest, opts) {
  let created = false;
  try {
    await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    created = true;
    const s1 = await fsp.stat(src);
    const s2 = await fsp.stat(dest);
    if (s1.size !== s2.size) throw new UserError('MOVE_VERIFY_FAILED', `复制校验失败（大小不一致），已保留源文件：${path.basename(src)}`);
    const h1 = await hashFileStream(src, opts);
    const h2 = await hashFileStream(dest, opts);
    if (h1 !== h2) throw new UserError('MOVE_VERIFY_FAILED', `复制校验失败（内容不一致），已保留源文件：${path.basename(src)}`);
    checkCancelled(opts);
    await fsp.unlink(src);
  } catch (err) {
    if (created) {
      try {
        await fsp.unlink(dest);
      } catch {
        // 副本清理失败不掩盖原始错误；源文件仍在
      }
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// ZIP 中央目录解析（取得原始文件名字节 / 通用标志位 / 大小 / 加密 / 分卷标志）
// ---------------------------------------------------------------------------

function findEndOfCentralDirectory(buf) {
  if (buf.length < 22) return -1;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= min; i -= 1) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    // 只接受注释长度与文件尾完全吻合的 EOCD（避免把注释里的签名误当 EOCD）
    if (i + 22 + commentLen === buf.length) return i;
  }
  return -1;
}

/**
 * 解析中央目录。返回 { entries:[{rawNameKey, decodedName, isDirectory, flags, method,
 * compressedSize, uncompressedSize, localHeaderOffset, lossy}] }。
 * 任何不是“普通单卷、非 ZIP64、结构完整”的 ZIP 都抛 ZIP_UNSUPPORTED。
 */
function parseZipDirectory(buf, label) {
  const unsupported = (msg) => new UserError('ZIP_UNSUPPORTED', `${msg}：${label}`);
  const eocd = findEndOfCentralDirectory(buf);
  if (eocd < 0) throw unsupported('无法解析压缩包（可能不是 ZIP、已损坏或为分卷压缩包）');
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const cdStartDisk = buf.readUInt16LE(eocd + 6);
  const entriesOnDisk = buf.readUInt16LE(eocd + 8);
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw unsupported('不支持 ZIP64 压缩包');
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw unsupported('不支持分卷压缩包');
  }
  if (cdOffset + cdSize > eocd || cdOffset > buf.length) {
    throw unsupported('压缩包目录损坏或格式不受支持');
  }
  const entries = [];
  let off = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
      throw unsupported('压缩包中央目录损坏');
    }
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const compressedSize = buf.readUInt32LE(off + 20);
    const uncompressedSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localHeaderOffset = buf.readUInt32LE(off + 42);
    if (nameLen === 0 || off + 46 + nameLen > buf.length) throw unsupported('压缩包条目名损坏');
    const nameBytes = buf.subarray(off + 46, off + 46 + nameLen);
    const rawNameKey = nameBytes.toString('latin1');
    const isUtf8 = (flags & 0x800) !== 0;
    const decodedName = isUtf8 ? UTF8_DECODER.decode(nameBytes) : GBK_DECODER.decode(nameBytes);
    const lastByte = nameBytes[nameBytes.length - 1];
    const isDirectory = lastByte === 0x2f || lastByte === 0x5c;
    entries.push({
      rawNameKey, decodedName, isDirectory, flags, method, compressedSize, uncompressedSize,
      localHeaderOffset, lossy: decodedName.includes('\uFFFD'),
    });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return { entries };
}

/** 交给 jszip 的文件名解码：优先用中央目录阶段已经按 bit 11 决定好的名字；注释等其它字节走 UTF-8→GBK 兜底。 */
function decodeZipName(bytes, nameMap) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const key = b.toString('latin1');
  if (nameMap.has(key)) return nameMap.get(key);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return GBK_DECODER.decode(b);
  }
}

/**
 * 校验并规范化 ZIP 条目名（POSIX 相对路径）。任何可能逃出目标根的名字都抛 ZIP_SLIP，
 * 且调用方必须在本函数对全部条目通过之前不写任何文件。
 *   拒绝：NUL、绝对路径（/ 或 \ 开头）、盘符（C:）、任何一段恰好为 ..、空文件名的非目录条目。
 *   允许：a/./b、a//b（规范化为 a/b）、名字里作为普通字符的 .. 子串（如 a..b.txt）。
 */
function normalizeZipEntryName(name, isDirectory) {
  const raw = String(name);
  const slip = (why) => new UserError('ZIP_SLIP', `压缩包包含非法条目路径（${why}），已拒绝整个压缩包：${JSON.stringify(raw)}`);
  if (raw.includes('\0')) throw slip('NUL 字符');
  if (/^[A-Za-z]:/.test(raw)) throw slip('盘符');
  const replaced = raw.replace(/\\/g, '/');
  if (replaced.startsWith('/')) throw slip('绝对路径');
  const parts = replaced.split('/');
  for (const part of parts) {
    if (part === '..') throw slip('.. 路径段');
  }
  const clean = parts.filter((p) => p !== '' && p !== '.').join('/');
  if (clean === '') {
    if (isDirectory) return '';
    throw slip('空文件名');
  }
  return clean;
}

/** 压缩包内路径冲突检查（不区分大小写：大小写不敏感文件系统上会相互覆盖）。 */
function assertNoPathConflict(planned, label) {
  const conflict = (msg) => new UserError('ZIP_UNSUPPORTED', `${msg}：${label}`);
  const files = new Map(); // lower path -> item
  const dirs = new Set();
  for (const p of planned) {
    const key = p.clean.toLowerCase();
    if (p.isDir) {
      if (files.has(key)) throw conflict(`压缩包内文件与目录同名（${p.clean}）`);
      dirs.add(key);
    } else {
      if (files.has(key) || dirs.has(key)) throw conflict(`压缩包内存在重复或冲突的条目路径（${p.clean}）`);
      files.set(key, p);
    }
  }
  for (const key of files.keys()) {
    const parts = key.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      if (files.has(parts.slice(0, i).join('/'))) {
        throw conflict(`压缩包内文件路径与目录路径冲突（${files.get(key).clean}）`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// F04 zip-tool
// ---------------------------------------------------------------------------

/**
 * 打包：paths 可为文件或目录。目录递归、保留相对路径（目录本身作根名）；
 * 跳过隐藏文件/目录（遍历目录时 . 开头项；显式选中的隐藏文件不跳过）、输出目录（仅当它是输入目录的子目录时）
 * 与输出 zip 本身；符号链接不跟随、跳过并记 warning。输出 uniquePath(outDir, filename||'压缩包', '.zip')。
 * 返回 { ok, output, entries（文件条目相对路径数组）, size, warnings?, notes? }。
 */
export async function zipPack(paths, opts = {}) {
  checkCancelled(opts);
  if (!Array.isArray(paths) || paths.length === 0) throw new UserError('NO_FILES', '请先选择要打包的文件或文件夹');
  const outDir = requireOutDir(opts);
  const progress = makeProgress(opts);
  const warnings = [];

  const inputs = [];
  for (const p of paths) {
    if (typeof p !== 'string' || !p.trim()) throw new UserError('FILE_NOT_FOUND', `找不到文件或文件夹：${p}`);
    let st;
    try {
      st = await fsp.stat(p);
    } catch {
      throw new UserError('FILE_NOT_FOUND', `找不到文件或文件夹：${path.basename(String(p))}`);
    }
    inputs.push({ path: path.resolve(p), stat: st });
  }

  const outDirResolved = path.resolve(outDir);
  const rawFilename = String(opts.filename ?? '').trim();
  const baseName = rawFilename.replace(/\.zip$/i, '') || '压缩包';
  const output = uniquePath(outDir, baseName, '.zip');
  const outputResolved = path.resolve(output);

  const zip = new JSZip();
  const entries = [];
  const usedEntryNames = new Set();
  const usedRootNames = new Set();
  const collected = []; // { abs, entryName }

  function uniqueEntryName(name) {
    if (!usedEntryNames.has(name)) {
      usedEntryNames.add(name);
      return name;
    }
    const ext = path.posix.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let i = 2;
    let candidate;
    do {
      candidate = `${stem}-${i}${ext}`;
      i += 1;
    } while (usedEntryNames.has(candidate));
    usedEntryNames.add(candidate);
    return candidate;
  }

  function uniqueRootName(base) {
    let name = base || 'folder';
    let i = 2;
    const origin = name;
    while (usedRootNames.has(name)) {
      name = `${origin}-${i}`;
      i += 1;
    }
    usedRootNames.add(name);
    return name;
  }

  async function walkDir(dirAbs, relEntry, skipOutDir) {
    checkCancelled(opts);
    zip.folder(relEntry); // 保留目录结构（含空目录）
    let dirents;
    try {
      dirents = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch (err) {
      warnings.push(`无法读取目录：${path.basename(dirAbs)}（${(err && err.code) || (err && err.message)}）`);
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      if (d.name.startsWith('.')) continue; // 隐藏文件/目录
      const abs = path.join(dirAbs, d.name);
      const absRes = path.resolve(abs);
      if (absRes === outputResolved) continue; // 输出 zip 本身
      if (skipOutDir && (absRes === skipOutDir || absRes.startsWith(skipOutDir + path.sep))) continue; // 输出目录
      if (d.isSymbolicLink()) {
        warnings.push(`已跳过符号链接：${path.relative(path.dirname(dirAbs), abs) || abs}`);
        continue;
      }
      if (d.isDirectory()) {
        await walkDir(abs, `${relEntry}/${d.name}`, skipOutDir);
      } else if (d.isFile()) {
        collected.push({ abs, entryName: `${relEntry}/${d.name}` });
      }
    }
  }

  for (const input of inputs) {
    checkCancelled(opts);
    if (input.stat.isDirectory()) {
      const rootRes = input.path;
      // 输出目录只有位于本输入目录内部（真子目录）时才整棵跳过；outDir 等于输入目录本身时不跳过
      const skipOutDir = outDirResolved !== rootRes && outDirResolved.startsWith(rootRes + path.sep)
        ? outDirResolved
        : null;
      const rootEntry = uniqueRootName(path.basename(rootRes));
      await walkDir(rootRes, rootEntry, skipOutDir);
    } else if (input.stat.isFile()) {
      if (input.path === outputResolved) continue;
      collected.push({ abs: input.path, entryName: path.basename(input.path) });
    } else {
      warnings.push(`已跳过非普通文件或目录：${path.basename(input.path)}`);
    }
  }

  for (let i = 0; i < collected.length; i += 1) {
    checkCancelled(opts);
    const item = collected[i];
    let data;
    try {
      data = await fsp.readFile(item.abs);
    } catch (err) {
      warnings.push(`无法读取文件，已跳过：${path.basename(item.abs)}（${(err && err.code) || (err && err.message)}）`);
      continue;
    }
    const entryName = uniqueEntryName(item.entryName);
    zip.file(entryName, data);
    entries.push(entryName);
    progress({ current: i + 1, total: collected.length, file: item.abs, stage: 'zip-pack' });
  }

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  try {
    await fsp.writeFile(output, buf);
  } catch (err) {
    throw new UserError('OUT_DIR_ERROR', `无法写入压缩包：${(err && err.code) || (err && err.message)}`);
  }
  const result = {
    ok: true, output, entries, size: buf.length,
    notes: [`已打包 ${entries.length} 个文件（${formatSize(buf.length)}）`],
  };
  if (warnings.length) result.warnings = warnings;
  return result;
}

/** 解压单个 zip 到唯一目录；全部校验（加密/路径/冲突/炸弹预检）通过并全部解压出内容之后才创建目录写文件。 */
async function unpackOne(input, outDir, opts, warnings) {
  const baseName = path.basename(String(input || ''));
  const progress = makeProgress(opts);
  checkCancelled(opts);
  if (/(\.z\d{2}|\.part\d+(\.zip)?|\.zip\.\d{3}|\.7z\.\d{3})$/i.test(baseName)) {
    throw new UserError('ZIP_UNSUPPORTED', `不支持分卷压缩包：${baseName}`);
  }
  let st;
  try {
    st = await fsp.stat(input);
  } catch {
    throw new UserError('FILE_NOT_FOUND', `找不到压缩包：${baseName}`);
  }
  if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${baseName}`);
  const buf = await fsp.readFile(input);
  const dir = parseZipDirectory(buf, baseName);
  checkCancelled(opts);

  // 加密（通用标志 bit0 传统加密 / bit6 强加密）：在任何解压、任何写文件之前拒绝
  const encEntry = dir.entries.find((e) => (e.flags & 0x1) || (e.flags & 0x40));
  if (encEntry) {
    throw new UserError('ZIP_ENCRYPTED', `压缩包包含加密条目，本工具不支持加密压缩包：${baseName}`);
  }
  // 压缩方法只支持 store(0) 与 deflate(8)
  const badMethod = dir.entries.find((e) => !e.isDirectory && e.method !== 0 && e.method !== 8);
  if (badMethod) {
    throw new UserError('ZIP_UNSUPPORTED', `压缩包使用了不支持的压缩方法（method=${badMethod.method}）：${baseName}`);
  }
  // 先全量校验条目路径：全部通过前不写任何文件
  const planned = [];
  for (const e of dir.entries) {
    const clean = normalizeZipEntryName(e.decodedName, e.isDirectory);
    if (clean === '') continue; // 根目录条目
    planned.push({ ...e, clean, isDir: e.isDirectory });
  }
  // 同名/大小写冲突、文件与目录冲突
  assertNoPathConflict(planned, baseName);

  // 压缩炸弹预检（中央目录声明的大小）
  const maxTotal = Number.isFinite(Number(opts.maxTotalBytes)) && Number(opts.maxTotalBytes) > 0
    ? Number(opts.maxTotalBytes)
    : UNZIP_MAX_TOTAL_BYTES;
  const maxRatio = Number.isFinite(Number(opts.maxRatio)) && Number(opts.maxRatio) > 0
    ? Number(opts.maxRatio)
    : UNZIP_MAX_RATIO;
  let totalUncompressed = 0;
  let totalCompressed = 0;
  for (const p of planned) {
    if (p.isDir) continue;
    totalUncompressed += p.uncompressedSize || 0;
    totalCompressed += p.compressedSize || 0;
  }
  const bomb = (msg) => new UserError('ZIP_BOMB', `${msg}，疑似压缩炸弹，已拒绝：${baseName}`);
  if (totalUncompressed > maxTotal) {
    throw bomb(`解压后总大小（声明 ${formatSize(totalUncompressed)}）超过上限 ${formatSize(maxTotal)}`);
  }
  if (totalUncompressed > UNZIP_RATIO_MIN_BYTES && totalCompressed === 0) {
    throw bomb(`压缩包声明解压后 ${formatSize(totalUncompressed)} 但压缩大小为 0，压缩比异常`);
  }
  if (totalUncompressed > UNZIP_RATIO_MIN_BYTES && totalCompressed > 0 && totalUncompressed / totalCompressed > maxRatio) {
    throw bomb(`压缩比约 ${Math.round(totalUncompressed / totalCompressed)} 倍，超过阈值 ${maxRatio} 倍`);
  }

  // 用中央目录确定的名字解码结果加载 jszip（bit 11 = 0 的 GBK 名不再被 jszip 当 UTF-8 解成乱码）
  const nameMap = new Map();
  for (const e of dir.entries) nameMap.set(e.rawNameKey, e.decodedName);
  const lossyNames = [...new Set(planned.filter((p) => p.lossy).map((p) => p.decodedName))];
  if (lossyNames.length > 0) {
    const sample = lossyNames.slice(0, 5).join('、') + (lossyNames.length > 5 ? ' 等' : '');
    warnings.push(`有 ${lossyNames.length} 个非 UTF-8 文件名解码时出现无法识别的字节，名称可能乱码（${sample}）`);
  }
  let zip;
  try {
    zip = await JSZip.loadAsync(buf, { decodeFileName: (bytes) => decodeZipName(bytes, nameMap) });
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/encrypted|password/i.test(msg)) {
      throw new UserError('ZIP_ENCRYPTED', `压缩包包含加密条目，本工具不支持加密压缩包：${baseName}`);
    }
    throw new UserError('ZIP_UNSUPPORTED', `无法解析压缩包（可能已损坏或格式不受支持）：${baseName}（${msg}）`);
  }

  // 先把全部文件条目解压到内存（同时按实际字节数二次校验，防中央目录伪造大小），仍不写任何文件
  const extracted = [];
  let actualTotal = 0;
  let fileCount = 0;
  for (const p of planned) {
    checkCancelled(opts);
    if (p.isDir) {
      extracted.push({ clean: p.clean, isDir: true });
      continue;
    }
    if (p.clean.split('/').some((seg) => seg === '__proto__' || seg === 'constructor' || seg === 'prototype')) {
      throw new UserError('ZIP_UNSUPPORTED', `压缩包条目使用了保留名称，暂不支持：${p.clean}`);
    }
    const entry = Object.prototype.hasOwnProperty.call(zip.files, p.decodedName) ? zip.files[p.decodedName] : null;
    if (!entry) throw new UserError('ZIP_UNSUPPORTED', `无法在压缩包中定位条目：${p.clean}`);
    if (entry.dir) {
      extracted.push({ clean: p.clean, isDir: true });
      continue;
    }
    let data;
    try {
      data = await entry.async('nodebuffer');
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/encrypted|password/i.test(msg)) {
        throw new UserError('ZIP_ENCRYPTED', `压缩包包含加密条目，本工具不支持加密压缩包：${baseName}`);
      }
      if (/uncompressed data size mismatch|size mismatch/i.test(msg)) {
        // jszip 按中央目录声明大小边解边校验：声明与真实解压结果不一致 → 疑似压缩炸弹（声明造假）
        throw new UserError('ZIP_BOMB', `条目解压后的大小与压缩包声明不一致，疑似压缩炸弹，已拒绝：${baseName}`);
      }
      throw new UserError('ZIP_UNSUPPORTED', `解压条目失败：${p.clean}（${msg}）`);
    }
    actualTotal += data.length;
    if (actualTotal > maxTotal) {
      throw bomb(`解压后实际总大小超过上限 ${formatSize(maxTotal)}`);
    }
    if (actualTotal > UNZIP_RATIO_MIN_BYTES && totalCompressed > 0 && actualTotal / totalCompressed > maxRatio) {
      throw bomb(`实际压缩比约 ${Math.round(actualTotal / totalCompressed)} 倍，超过阈值 ${maxRatio} 倍`);
    }
    extracted.push({ clean: p.clean, isDir: false, data });
    fileCount += 1;
  }

  // 全部校验与解压通过 → 才创建目标目录并写文件
  let targetDir = null;
  try {
    ensureDir(outDir);
    targetDir = uniqueDir(outDir, baseOf(baseName) || '解压');
    const rootResolved = path.resolve(targetDir);
    const names = [];
    for (const item of extracted) {
      checkCancelled(opts);
      const dest = path.resolve(rootResolved, ...item.clean.split('/'));
      if (dest !== rootResolved && !dest.startsWith(rootResolved + path.sep)) {
        // 双保险：正常不会到这里（normalizeZipEntryName 已拦截）
        throw new UserError('ZIP_SLIP', `压缩包条目逃出目标目录：${JSON.stringify(item.clean)}`);
      }
      if (item.isDir) {
        await fsp.mkdir(dest, { recursive: true });
        continue;
      }
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, item.data, { flag: 'wx' });
      names.push(item.clean);
      progress({ current: names.length, total: fileCount, file: input, stage: 'zip-unpack' });
    }
    return { targetDir, names, totalBytes: actualTotal };
  } catch (err) {
    if (targetDir) {
      try {
        await fsp.rm(targetDir, { recursive: true, force: true });
      } catch {
        // 清理失败不改写原始错误
      }
    }
    throw err;
  }
}

/**
 * 解压：每个 zip 解到 uniqueDir(outDir, zip 基名)。返回 { ok, items, outputs, failed?, warnings? }；
 * items[i] = { input, ok, output(目录), entries(相对路径数组), count, size } 或 { input, ok:false, code, error }。
 * 单个 zip 的路径校验 / 炸弹预检 / 加密检测都在创建目录、写文件之前完成：失败时该 zip 一个文件都不写。
 * 多 zip 时单个失败记入 items 并继续，全部失败才抛首个错误。
 */
export async function zipUnpack(files, opts = {}) {
  checkCancelled(opts);
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择压缩包');
  const outDir = requireOutDir(opts, { create: false });
  const progress = makeProgress(opts);
  const items = [];
  const outputs = [];
  const warnings = [];
  let firstError = null;

  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    progress({ current: i + 1, total: files.length, file: input, stage: 'zip-unpack' });
    try {
      const res = await unpackOne(input, outDir, opts, warnings);
      items.push({
        input, ok: true, output: res.targetDir, entries: res.names,
        count: res.names.length, size: res.totalBytes,
      });
      outputs.push(res.targetDir);
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      const ue = asUserError(err, 'ZIP_UNSUPPORTED', path.basename(String(input || '')));
      items.push({ input, ok: false, code: ue.code, error: ue.message });
      if (!firstError) firstError = ue;
      warnings.push(`${path.basename(String(input || ''))} 解压失败（${ue.code}）：${ue.message}`);
    }
  }

  const okItems = items.filter((it) => it.ok);
  if (okItems.length === 0) {
    throw firstError || new UserError('NO_FILES', '没有可解压的压缩包');
  }
  const failed = items.filter((it) => !it.ok).length;
  const result = { ok: true, items, outputs };
  if (failed > 0) result.failed = failed;
  if (warnings.length > 0) result.warnings = warnings;
  return result;
}

// ---------------------------------------------------------------------------
// F05 file-duplicates
// ---------------------------------------------------------------------------

/**
 * 重复文件查找。
 *   action='report'（默认）：只写 <outDir>/重复文件报告.txt（不移动任何文件）
 *   action='move'：把每组除第一个（保留件）外的文件移到 moveDir（同名冲突加 -2/-3…，不覆盖、不删除）；
 *                  move 必填 moveDir（缺 → MOVE_DIR_REQUIRED）；outDir 给了就同样写报告。
 * 先按 size 分组，只有同大小 >= 2 的文件才流式 SHA-256（不整读进内存）。
 * 返回 { ok, action, groups:[{size,hash,keep,files,duplicateCount,duplicates}], report(路径|null),
 *        outputs（报告 + 移动目标）, moved:[{from,to}], movedCount, items, failed?, warnings? }。
 */
export async function findDuplicates(files, opts = {}) {
  checkCancelled(opts);
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const action = pickEnum(opts.action, ['report', 'move'], 'report', 'INVALID_ACTION', '处理方式');
  let moveDir = '';
  if (action === 'move') {
    moveDir = typeof opts.moveDir === 'string' ? opts.moveDir.trim() : '';
    if (!moveDir) throw new UserError('MOVE_DIR_REQUIRED', '移动重复文件前请先选择目标文件夹');
  }
  let outDir = '';
  if (action === 'report') outDir = requireOutDir(opts);
  else if (opts && typeof opts.outDir === 'string' && opts.outDir.trim()) outDir = requireOutDir(opts);
  const progress = makeProgress(opts);
  const warnings = [];
  const items = [];

  // 1) stat 每个输入文件
  const fileInfos = [];
  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    const name = path.basename(String(input));
    progress({ current: i + 1, total: files.length, file: input, stage: 'duplicate-stat' });
    try {
      const st = await fsp.stat(input);
      if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${name}`);
      const info = { input, name, ok: true, size: st.size, hash: null, group: null, keep: false };
      fileInfos.push(info);
      items.push(info);
    } catch (err) {
      const ue = asUserError(err, 'UNKNOWN', name);
      items.push({ input, name, ok: false, code: ue.code, error: ue.message });
    }
  }
  if (fileInfos.length === 0) {
    const first = items[0] || {};
    throw new UserError(first.code || 'UNKNOWN', first.error || '没有可处理的文件');
  }

  // 2) 按大小分组；同大小组内流式 SHA-256 再按哈希分组
  const bySize = new Map();
  for (const info of fileInfos) {
    if (!bySize.has(info.size)) bySize.set(info.size, []);
    bySize.get(info.size).push(info);
  }
  const groups = [];
  for (const [size, infos] of bySize) {
    if (infos.length < 2) continue;
    const byHash = new Map();
    for (const info of infos) {
      checkCancelled(opts);
      progress({ current: 1, total: infos.length, file: info.input, stage: 'duplicate-hash' });
      try {
        const hash = await hashFileStream(info.input, opts);
        info.hash = hash;
        if (!byHash.has(hash)) byHash.set(hash, []);
        byHash.get(hash).push(info);
      } catch (err) {
        if (err instanceof UserError && err.code === 'CANCELLED') throw err;
        const ue = asUserError(err, 'UNKNOWN', info.name);
        info.ok = false;
        info.code = ue.code;
        info.error = ue.message;
      }
    }
    for (const [hash, same] of byHash) {
      if (same.length < 2) continue;
      const groupIndex = groups.length;
      for (let k = 0; k < same.length; k += 1) {
        same[k].group = groupIndex;
        same[k].keep = k === 0;
        if (k > 0) same[k].duplicateOf = same[0].input;
      }
      groups.push({
        size, hash, keep: same[0].input,
        files: same.map((x) => x.input),
        duplicates: same.slice(1).map((x) => x.input),
        duplicateCount: same.length - 1,
        members: same, // 内部引用（用于 move 与报告），输出前去掉
      });
    }
  }

  // 3) move：每组除第一个外移到 moveDir（只移动，不删除）
  const moved = [];
  const outputs = [];
  if (action === 'move') {
    try {
      ensureDir(moveDir);
    } catch (err) {
      throw new UserError('MOVE_DIR_ERROR', `无法创建移动目标文件夹：${path.basename(moveDir)}（${(err && err.code) || (err && err.message)}）`);
    }
    const reservedTargets = new Set();
    for (const g of groups) {
      for (let k = 1; k < g.members.length; k += 1) {
        checkCancelled(opts);
        const info = g.members[k];
        let to;
        try {
          to = availableTarget(moveDir, path.basename(info.input), reservedTargets);
          await fsp.rename(info.input, to);
        } catch (err) {
          if (err && err.code === 'EXDEV' && to) {
            try {
              await copyVerifyUnlink(info.input, to, opts);
            } catch (err2) {
              const ue2 = asUserError(err2, 'UNKNOWN', info.name);
              info.ok = false;
              info.code = ue2.code;
              info.error = ue2.message;
              warnings.push(`移动失败：${info.name}（${ue2.message}）`);
              continue;
            }
          } else {
            const ue = asUserError(err, 'UNKNOWN', info.name);
            info.ok = false;
            info.code = ue.code;
            info.error = ue.message;
            warnings.push(`移动失败：${info.name}（${ue.message}）`);
            continue;
          }
        }
        info.output = to;
        info.moved = true;
        moved.push({ from: info.input, to });
        outputs.push(to);
        progress({ current: moved.length, total: moved.length, file: info.input, stage: 'duplicate-move' });
      }
    }
  }

  // 4) 报告（outDir 给了就写；report 模式 outDir 必填）
  let reportPath = null;
  if (outDir) {
    const blocked = new Set(files.map((f) => path.resolve(String(f))));
    for (const m of moved) blocked.add(path.resolve(m.to));
    reportPath = availablePath(outDir, '重复文件报告', '.txt', blocked);
    outputs.unshift(reportPath);
    const lines = [];
    lines.push('指间轻转 · 重复文件报告');
    lines.push(`生成时间：${formatDateTime(new Date())}`);
    lines.push(`处理方式：${action === 'move' ? 'move（移动重复文件，保留每组第一个）' : 'report（仅报告，不移动任何文件）'}`);
    lines.push(`输入文件数：${files.length}（读取成功 ${fileInfos.length}，失败 ${items.filter((it) => !it.ok).length}）`);
    lines.push(`重复组数：${groups.length}，重复文件数：${groups.reduce((n, g) => n + g.duplicateCount, 0)}`);
    lines.push('哈希算法：SHA-256（先按文件大小分组，仅对同大小文件流式计算）');
    lines.push('');
    if (groups.length === 0) {
      lines.push('没有发现重复文件（内容完全相同的文件）。');
    } else {
      groups.forEach((g, idx) => {
        lines.push(`第 ${idx + 1} 组：大小 ${g.size} 字节（${formatSize(g.size)}），SHA-256 ${g.hash}`);
        lines.push(`  建议保留：${g.keep}`);
        for (const m of g.members) {
          const tag = m === g.members[0] ? '保留' : '重复';
          let txt = `  [${tag}] ${m.input}`;
          if (m.moved && m.output) txt += ` → 已移动至 ${m.output}`;
          if (!m.ok && m.error) txt += `（失败：${m.error}）`;
          lines.push(txt);
        }
        lines.push('');
      });
    }
    lines.push('说明：');
    lines.push('- 只有大小相同且 SHA-256 完全一致的文件才算重复；大小唯一的文件不做哈希。');
    lines.push('- 报告只按内容判断，不判断文件名/修改时间；保留建议为每组第一个输入文件，可自行调整。');
    lines.push('- move 只移动每组除第一个外的文件，不删除任何文件；目标重名时自动加 -2/-3 等序号，不覆盖。');
    if (warnings.length > 0) {
      lines.push('');
      lines.push('警告：');
      for (const w of warnings) lines.push(`- ${w}`);
    }
    await fsp.writeFile(reportPath, lines.join('\n') + '\n', 'utf8');
  }

  // 清理内部引用后返回
  for (const g of groups) delete g.members;
  const failed = items.filter((it) => !it.ok).length;
  if (failed > 0) warnings.push(`有 ${failed} 个文件处理失败：${items.filter((it) => !it.ok).map((it) => `${it.name}（${it.error}）`).join('；')}`);
  const result = {
    ok: true, action, groups, report: reportPath, outputs,
    moved, movedCount: moved.length, items, failed,
  };
  if (warnings.length > 0) result.warnings = warnings;
  result.notes = [`重复组 ${groups.length} 个、重复文件 ${groups.reduce((n, g) => n + g.duplicateCount, 0)} 个`
    + (reportPath ? `；报告：${path.basename(reportPath)}` : '')
    + (action === 'move' ? `；已移动 ${moved.length} 个` : '')];
  return result;
}

// ---------------------------------------------------------------------------
// F07 file-organize
// ---------------------------------------------------------------------------

/**
 * 解析自定义归类规则（2026-12-30 G5）。
 *   rules 为字符串，每行 `目标文件夹: 关键词1, 关键词2, *.扩展名`；中英文冒号/逗号均可，空行忽略。
 *   目标文件夹经 safeName 清洗；关键词统一转小写，匹配时不区分大小写。
 *   非法规则（缺冒号 / 空目标文件夹 / 没有关键词；或一条规则都没有）抛 UserError('INVALID_RULES')。
 */
function parseOrganizeRules(rules) {
  const text = typeof rules === 'string' ? rules : (rules === undefined || rules === null ? '' : String(rules));
  const parsed = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue; // 空行忽略
    const lineNo = i + 1;
    const m = line.match(/^([^:：]*)[:：](.*)$/);
    if (!m) {
      throw new UserError('INVALID_RULES', `第 ${lineNo} 行规则缺少冒号（每行格式：目标文件夹: 关键词1, 关键词2, *.扩展名）：${line}`);
    }
    const rawFolder = m[1].trim();
    if (!rawFolder) {
      throw new UserError('INVALID_RULES', `第 ${lineNo} 行规则缺少目标文件夹：${line}`);
    }
    const folder = safeName(rawFolder, '未分类');
    const keywords = [];
    for (const part of m[2].split(/[,，]/)) {
      const kw = part.trim();
      if (kw) keywords.push(kw.toLowerCase());
    }
    if (keywords.length === 0) {
      throw new UserError('INVALID_RULES', `第 ${lineNo} 行规则没有匹配项（冒号后需填写关键词或 *.扩展名）：${line}`);
    }
    parsed.push({ folder, keywords });
  }
  if (parsed.length === 0) {
    throw new UserError('INVALID_RULES', '请至少填写一条归类规则（每行格式：目标文件夹: 关键词1, 关键词2, *.扩展名）');
  }
  return parsed;
}

/** 用一条规则匹配文件基本名（含扩展名），不区分大小写；`*.ext` 按扩展名，其余按子串。 */
function matchOrganizeRule(rule, baseName) {
  const lowerName = baseName.toLowerCase();
  for (const kw of rule.keywords) {
    if (/^\*\.[^*?]+$/.test(kw)) {
      if (lowerName.endsWith(kw.slice(1))) return true; // `*.docx` → 以 .docx 结尾
    } else if (lowerName.includes(kw)) {
      return true;
    }
  }
  return false;
}

/**
 * 规则归类。
 *   layout='ext'（默认）：<outDir>/<扩展名小写 | 无扩展名>/<文件名>
 *   layout='date'：按 mtime（本地时间）<outDir>/<YYYY>/<YYYY-MM>/<文件名>
 *   layout='custom'：按 opts.rules 自定义规则归类（见 parseOrganizeRules）；匹配对象为文件基本名（含扩展名），
 *     不区分大小写；从上到下第一条命中归入对应文件夹（文件夹名经 safeName 清洗，同名文件夹合并）；
 *     都不命中 → <outDir>/未分类/<文件名>。layout 为 ext/date 时忽略 rules。
 *   dryRun 默认 true：只返回计划（dryRun:true, plan:[{from,to,category}]），不动文件、不创建目录；
 *   dryRun=false 才创建目录并移动。重名在扩展名前加 -2/-3…，不覆盖任何已有文件。
 *   同一卷 rename；rename 抛 EXDEV 时回退 copyFile（EXCL）+ 大小/SHA-256 校验 + unlink 源；
 *   校验失败清理副本并保留源，item ok:false。
 *   单项失败记入 items[].ok=false（不整体抛错）；全部失败才抛首个错误（与 core 其它工具一致）。
 *   非法自定义规则抛 UserError('INVALID_RULES')（不创建任何目录）。
 * 返回 { ok, dryRun, layout, plan, items, outputs, failed, warnings? }。
 */
export async function organizeFiles(files, opts = {}) {
  checkCancelled(opts);
  if (!Array.isArray(files) || files.length === 0) throw new UserError('NO_FILES', '请先选择文件');
  const layout = pickEnum(opts.layout, ['ext', 'date', 'custom'], 'ext', 'INVALID_LAYOUT', '归类方式');
  // ext/date 时忽略 rules（即使规则内容非法也不校验）
  const customRules = layout === 'custom' ? parseOrganizeRules(opts.rules) : null;
  const dryRun = toBool(opts.dryRun, true);
  const outDir = requireOutDir(opts, { create: !dryRun });
  const progress = makeProgress(opts);
  const warnings = [];
  const items = [];
  const plan = [];
  const outputs = [];
  const reserved = new Set();

  // 1) stat 输入
  const infos = [];
  for (let i = 0; i < files.length; i += 1) {
    checkCancelled(opts);
    const input = files[i];
    const name = path.basename(String(input));
    try {
      const st = await fsp.stat(input);
      if (!st.isFile()) throw new UserError('NOT_A_FILE', `不是文件：${name}`);
      infos.push({ input, st });
    } catch (err) {
      const ue = asUserError(err, 'UNKNOWN', name);
      items.push({ input, ok: false, code: ue.code, error: ue.message });
    }
  }
  // 全部 stat 失败也按 S2 规格走返回：items 里逐个标记 ok:false，不整体抛错

  // 2) 计算计划（按输入顺序；重名加序号，不覆盖磁盘已有文件与本次已预留目标）
  const planned = [];
  for (const info of infos) {
    const input = info.input;
    let category;
    if (layout === 'custom') {
      category = '未分类';
      const baseName = path.basename(String(input));
      for (const rule of customRules) {
        if (matchOrganizeRule(rule, baseName)) {
          category = rule.folder;
          break; // 从上到下第一条命中
        }
      }
    } else if (layout === 'date') {
      const d = new Date(info.st.mtimeMs ?? info.st.mtime);
      const yyyy = String(d.getFullYear());
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      category = `${yyyy}/${yyyy}-${mm}`;
    } else {
      const ext = extOf(input); // 小写，含点
      category = ext ? ext.slice(1) : '无扩展名';
    }
    const dir = path.join(outDir, ...category.split('/'));
    const to = availableTarget(dir, path.basename(input), reserved);
    planned.push({ info, input, category, to });
    plan.push({ from: input, to, category });
  }

  // 3) dryRun：只返回计划
  if (dryRun) {
    for (let i = 0; i < planned.length; i += 1) {
      const p = planned[i];
      items.push({ input: p.input, ok: true, output: p.to, category: p.category });
      progress({ current: i + 1, total: planned.length, file: p.input, stage: 'organize-plan' });
    }
    const failed = items.filter((it) => !it.ok).length;
    if (failed > 0) {
      warnings.push(`有 ${failed} 个文件无法归类：${items.filter((it) => !it.ok).map((it) => `${path.basename(String(it.input))}（${it.error}）`).join('；')}`);
    }
    const result = {
      ok: true, dryRun: true, layout, plan, items, outputs: [], failed,
      notes: [`共 ${plan.length} 个文件待归类（预览，未移动任何文件）` + (failed > 0 ? `，${failed} 个输入无法归类` : '')],
    };
    if (warnings.length > 0) result.warnings = warnings;
    return result;
  }

  // 4) 实际移动
  for (let i = 0; i < planned.length; i += 1) {
    checkCancelled(opts);
    const p = planned[i];
    try {
      await fsp.mkdir(path.dirname(p.to), { recursive: true });
      let fallback = null;
      try {
        await fsp.rename(p.input, p.to);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          fallback = 'copy';
          await copyVerifyUnlink(p.input, p.to, opts);
        } else {
          throw err;
        }
      }
      const item = { input: p.input, ok: true, output: p.to, category: p.category };
      if (fallback) item.fallback = fallback;
      items.push(item);
      outputs.push(p.to);
      progress({ current: i + 1, total: planned.length, file: p.input, stage: 'organize-move' });
    } catch (err) {
      if (err instanceof UserError && err.code === 'CANCELLED') throw err;
      const ue = asUserError(err, 'UNKNOWN', path.basename(String(p.input)));
      items.push({ input: p.input, ok: false, code: ue.code, error: ue.message });
      warnings.push(`${path.basename(String(p.input))} 归类失败（${ue.code}）：${ue.message}`);
    }
  }

  const failed = items.filter((it) => !it.ok).length;
  // 按 S2 规格：有失败项时 items 标记 ok:false，不整体抛错（全部失败也不抛；输入为空/参数非法仍抛）
  if (failed > 0) {
    warnings.push(`有 ${failed} 个文件归类失败：${items.filter((it) => !it.ok).map((it) => `${path.basename(String(it.input))}（${it.error}）`).join('；')}`);
  }
  const result = {
    ok: true, dryRun: false, layout, plan, items, outputs, failed,
    notes: [`已归类 ${outputs.length} 个文件` + (failed > 0 ? `，失败 ${failed} 个` : '')],
  };
  if (warnings.length > 0) result.warnings = warnings;
  return result;
}
