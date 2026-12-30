// 指间轻转 · 输入展开、批量上限与通用参数归一（从 electron/main.mjs 抽出，便于单元测试）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, isImage, isPdf, naturalCompare } from './files.mjs';
import { UserError } from './errors.mjs';

export const MAX_FILES = 1000;
export const MAX_DEPTH = 6;
export const OUTPUT_FOLDERS = { zh: '指间轻转输出', en: 'Zhijian Qingzhuan Output' };
const SKIP_DIRS = new Set(['node_modules', OUTPUT_FOLDERS.zh, OUTPUT_FOLDERS.en, '纸间输出', 'Zhijian Output']);

/** 可选取消：opts.signal（AbortSignal）或 opts.isCancelled()。复用既有 CANCELLED 码（渲染层已有本地化）。 */
function checkCancelled(opts) {
  if (!opts) return;
  let cancelled = false;
  if (opts.signal && opts.signal.aborted) cancelled = true;
  else if (typeof opts.isCancelled === 'function') {
    try { cancelled = Boolean(opts.isCancelled()); } catch { cancelled = false; }
  }
  if (cancelled) throw new UserError('CANCELLED', '已取消');
}

/** stat 失败 → 用户可懂的错误：不存在仍是 FILE_NOT_FOUND；无权限/路径过长等访问类用已有 FILE_ACCESS 码。 */
function statInputOrThrow(p) {
  return fsp.stat(p).catch((err) => {
    const code = err && err.code;
    const name = path.basename(String(p));
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new UserError('FILE_NOT_FOUND', `文件不存在：${name}`);
    if (code === 'EACCES' || code === 'EPERM') throw new UserError('FILE_ACCESS', `没有权限访问：${name}（${code}）`);
    if (code === 'ENAMETOOLONG') throw new UserError('FILE_ACCESS', `路径过长，无法访问：${name}`);
    throw new UserError('FILE_ACCESS', `无法访问：${name}（${code || (err && err.message) || '未知错误'}）`);
  });
}

/**
 * 递归收集文件夹里符合条件的文件（按名称自然排序，跳过隐藏项、node_modules 与输出文件夹）。
 * 不静默截断：超过 maxFiles 时 truncated=true，由调用方报 TOO_MANY_FILES。
 * 可选 opts.signal / opts.isCancelled 取消（抛 CANCELLED）；用户直接选中的顶层目录无权限读取时抛 FILE_ACCESS。
 */
export async function scanDir(dir, wantImages, wantPdfs, opts = {}) {
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : MAX_FILES;
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : MAX_DEPTH;
  const officeExts = Array.isArray(opts.officeExts) ? opts.officeExts.map((x) => String(x).toLowerCase()) : [];
  const wantAll = opts.wantAll === true;
  const out = [];
  let truncated = false;

  async function walk(d, depth) {
    checkCancelled(opts);
    if (truncated || depth > maxDepth) return;
    let entries;
    try {
      entries = await fsp.readdir(d, { withFileTypes: true });
    } catch (err) {
      const code = err && err.code;
      // 顶层（用户明确选中的目录）无权限不能静默当成空目录；子目录无权限仍跳过，不拖垮整批。
      if (depth === 0 && (code === 'EACCES' || code === 'EPERM')) {
        throw new UserError('FILE_ACCESS', `没有权限读取文件夹：${path.basename(d)}（${code}）`);
      }
      return;
    }
    entries.sort((a, b) => naturalCompare(a.name, b.name));
    for (const ent of entries) {
      checkCancelled(opts);
      if (ent.name.startsWith('.')) continue;
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        await walk(p, depth + 1);
        if (truncated) return;
      } else if (ent.isFile()) {
        if (wantAll || (wantImages && isImage(p)) || (wantPdfs && isPdf(p)) || (officeExts.length && officeExts.includes(path.extname(p).toLowerCase()))) {
          if (out.length >= maxFiles) { truncated = true; return; }
          out.push(p);
        }
      }
    }
  }

  await walk(dir, 0);
  return { files: out, truncated };
}

export async function expandInputs(files, wantImages, wantPdfs, opts = {}) {
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : MAX_FILES;
  const officeExts = Array.isArray(opts.officeExts) ? opts.officeExts.map((x) => String(x).toLowerCase()) : [];
  const wantOffice = officeExts.length > 0;
  const wantAll = opts.wantAll === true;
  const list = Array.isArray(files) ? files.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (!list.length) throw new UserError('NO_FILES', '请先选择或拖入文件');
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const raw of list) {
    checkCancelled(opts);
    const p = path.resolve(raw);
    const st = await statInputOrThrow(p);
    if (st.isDirectory()) {
      const { files: found, truncated } = await scanDir(p, wantImages, wantPdfs, {
        maxFiles, officeExts, wantAll, signal: opts.signal, isCancelled: opts.isCancelled, maxDepth: opts.maxDepth,
      });
      if (truncated) throw new UserError('TOO_MANY_FILES', `一次最多处理 ${maxFiles} 个文件，请分批`);
      for (const f of found) add(f);
    } else if (st.isFile()) {
      const ok = wantAll || (wantImages && isImage(p)) || (wantPdfs && isPdf(p)) || (wantOffice && officeExts.includes(path.extname(p).toLowerCase()));
      if (!ok) {
        const hint = wantAll ? '支持任意文件' : wantImages ? '仅支持常见图片' : wantOffice ? `仅支持 ${officeExts.join(' / ')}` : '仅支持 PDF';
        throw new UserError('UNSUPPORTED_FILE', `不支持的文件：${path.basename(p)}（${hint}）`);
      }
      add(p);
    }
  }
  if (!out.length) throw new UserError('NO_FILES', '这些文件夹里没有找到符合条件的文件');
  if (out.length > maxFiles) throw new UserError('TOO_MANY_FILES', `一次最多处理 ${maxFiles} 个文件，请分批`);
  return out;
}

/** 输出目录：用户指定的优先；否则放在第一个源文件同级的「指间轻转输出」/「Zhijian Qingzhuan Output」。 */
export function baseOutDir(options, files, lang) {
  const chosen = options && typeof options.outDir === 'string' ? options.outDir.trim() : '';
  if (chosen) return ensureDir(chosen);
  const first = files[0];
  const folder = lang === 'en-US' ? OUTPUT_FOLDERS.en : OUTPUT_FOLDERS.zh;
  return ensureDir(path.join(path.dirname(first), folder));
}

/** 数值参数归一：空串/空值/非数字回落到默认值，再夹到 [min, max]。 */
export function numOr(v, def, min, max) {
  if (v === '' || v === null || v === undefined) return def;
  if (typeof v === 'string' && !v.trim()) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}
