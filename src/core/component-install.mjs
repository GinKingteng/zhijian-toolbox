// 指间轻转 · 可选组件下载与安装（C2 = LibreOffice，无需管理员权限）
//
// - 仅从 LibreOffice 官方下载地址取包，并在本地核对官方 SHA-256；校验不通过绝不执行。
// - macOS：下载 DMG → hdiutil 挂载 → ditto 拷贝 LibreOffice.app 到用户数据目录/components → 卸载并清理；
//   同时清理隔离属性，避免首次无头启动被系统拦截。
// - Windows：下载 MSI → msiexec /a 管理安装解包到临时目录 → 找到 program/soffice(.exe|.com) 所在目录 →
//   整棵复制到用户数据目录/components/LibreOffice。
// - 支持取消（AbortSignal），取消/失败都会清理半成品，不污染已有可用组件。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UserError } from './errors.mjs';

export const OFFICE_VERSION = '26.8.4';

const MAC_BASE = `https://download.documentfoundation.org/libreoffice/stable/${OFFICE_VERSION}/mac`;
const WIN_BASE = `https://download.documentfoundation.org/libreoffice/stable/${OFFICE_VERSION}/win/x86_64`;
const ARCHIVE_MAC = (a) => `https://download.documentfoundation.org/libreoffice/archive/${OFFICE_VERSION}/mac/${a}`;
const ARCHIVE_WIN = `https://download.documentfoundation.org/libreoffice/archive/${OFFICE_VERSION}/win/x86_64`;

export const OFFICE_SOURCES = {
  darwin: {
    arm64: {
      file: `LibreOffice_${OFFICE_VERSION}_MacOS_aarch64.dmg`,
      urls: [`${MAC_BASE}/aarch64/LibreOffice_${OFFICE_VERSION}_MacOS_aarch64.dmg`, `${ARCHIVE_MAC('aarch64')}/LibreOffice_${OFFICE_VERSION}_MacOS_aarch64.dmg`],
      sha256: 'f12ba7fd6704a3c18b0db57aeccdb6b2e7f5dd324226450866ac2c5ceaf0c5ae',
      size: 300784028,
    },
    x64: {
      file: `LibreOffice_${OFFICE_VERSION}_MacOS_x86-64.dmg`,
      urls: [`${MAC_BASE}/x86_64/LibreOffice_${OFFICE_VERSION}_MacOS_x86-64.dmg`, `${ARCHIVE_MAC('x86_64')}/LibreOffice_${OFFICE_VERSION}_MacOS_x86-64.dmg`],
      sha256: 'c0600e14f6bc3187b4edeacb770ddbfd6d63ed9f5b8ce27581e9b02e139ce946',
      size: 0,
    },
  },
  win32: {
    x64: {
      file: `LibreOffice_${OFFICE_VERSION}_Win_x86-64.msi`,
      urls: [`${WIN_BASE}/LibreOffice_${OFFICE_VERSION}_Win_x86-64.msi`, `${ARCHIVE_WIN}/LibreOffice_${OFFICE_VERSION}_Win_x86-64.msi`],
      sha256: 'ee44cbdb322e78eb730ccc4f6a3363443f71918b8ac7970dd3297a44da4588db',
      size: 376360960,
    },
    ia32: null,
  },
};

/** 返回当前平台/架构的官方来源；不支持时返回 null。 */
export function getOfficeSource(platform = process.platform, arch = process.arch) {
  const byArch = OFFICE_SOURCES[platform] || {};
  return byArch[arch] || null;
}

/** 已安装组件在用户数据目录下的可执行文件路径（仅按约定位置，不探测系统里的 LibreOffice）。 */
export function officeExecutableIn(root, platform = process.platform) {
  if (!root) return '';
  if (platform === 'darwin') return path.join(root, 'LibreOffice.app', 'Contents', 'MacOS', 'soffice');
  if (platform === 'win32') {
    const a = path.join(root, 'LibreOffice', 'program', 'soffice.exe');
    const b = path.join(root, 'LibreOffice', 'program', 'soffice.com');
    try { if (fs.statSync(a).isFile()) return a; } catch {}
    try { if (fs.statSync(b).isFile()) return b; } catch {}
  }
  return '';
}

function cancelledError() {
  return new UserError('COMPONENT_INSTALL_CANCELLED', '已取消安装');
}
function checkAbort(signal) {
  if (signal && signal.aborted) throw cancelledError();
}

/** 运行系统命令；支持取消与超时，失败时带上最后两行 stderr 方便定位。 */
export function runCommand(cmd, args, { signal, timeoutMs = 15 * 60 * 1000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(cancelledError());
    let child;
    try { child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (err) { return reject(new UserError('COMPONENT_INSTALL_FAILED', `安装组件失败：${String(err && err.message || err).slice(0, 200)}`)); }
    let out = ''; let err = ''; let killedByUs = false;
    const append = (which, chunk) => {
      const s = chunk.toString('utf8');
      if (which === 'out') { out = (out + s).slice(-maxBuffer); } else { err = (err + s).slice(-maxBuffer); }
    };
    child.stdout.on('data', (c) => append('out', c));
    child.stderr.on('data', (c) => append('err', c));
    const timer = setTimeout(() => { killedByUs = true; try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    const onAbort = () => { killedByUs = true; try { child.kill('SIGKILL'); } catch {} };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort);
      reject(new UserError('COMPONENT_INSTALL_FAILED', `安装组件失败：${String(e && e.message || e).slice(0, 200)}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort);
      if (signal && signal.aborted) return reject(cancelledError());
      if (killedByUs) return reject(new UserError('COMPONENT_INSTALL_FAILED', '安装组件超时，请稍后重试'));
      if (code === 0) return resolve({ stdout: out, stderr: err });
      const detail = err.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(-2).join(' | ');
      reject(new UserError('COMPONENT_INSTALL_FAILED', `安装组件失败${detail ? '：' + detail.slice(0, 300) : `（退出码 ${code}）`}`));
    });
  });
}

/**
 * 下载文件到 dest（先写 .part），边下边算 SHA-256；校验失败/取消/网络错误都会删除 .part。
 * urls 为候选地址，按顺序尝试；HTTP 4xx/5xx 才会换下一个地址，取消或校验失败不会重试。
 */
export async function downloadVerified(urls, dest, { sha256, size = 0, onProgress, signal, fetchImpl = fetch } = {}) {
  const list = Array.isArray(urls) ? urls.filter(Boolean) : [urls].filter(Boolean);
  if (!list.length) throw new UserError('COMPONENT_SOURCE_MISSING', '当前系统暂不支持自动安装这个组件');
  let res = null; let lastErr = null;
  for (const url of list) {
    checkAbort(signal);
    try {
      const r = await fetchImpl(url, { redirect: 'follow', signal, headers: { 'User-Agent': `ZhijianQingzhuan/${OFFICE_VERSION}` } });
      if (!r || !r.ok) { lastErr = new Error(`HTTP ${r ? r.status : '?'}`); try { if (r && r.body && r.body.cancel) await r.body.cancel(); } catch {} continue; }
      res = r; break;
    } catch (err) {
      if (signal && signal.aborted) throw cancelledError();
      lastErr = err;
    }
  }
  if (!res) {
    if (signal && signal.aborted) throw cancelledError();
    throw new UserError('COMPONENT_DOWNLOAD_FAILED', `下载组件失败，请检查网络后重试${lastErr ? `（${String(lastErr.message || lastErr).slice(0, 120)}）` : ''}`);
  }
  const total = Number(res.headers && res.headers.get ? res.headers.get('content-length') : 0) || size || 0;
  const part = `${dest}.part`;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rm(part, { force: true }).catch(() => {});
  let received = 0; let lastEmit = 0;
  const hash = crypto.createHash('sha256');
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      received += chunk.length; hash.update(chunk);
      const now = Date.now();
      if (now - lastEmit > 180 && typeof onProgress === 'function') {
        lastEmit = now;
        try { onProgress({ stage: 'download', received, total, percent: total > 0 ? Math.min(88, Math.floor((received / total) * 88)) : 0 }); } catch {}
      }
      cb(null, chunk);
    },
  });
  let stream;
  try {
    stream = res.body && typeof res.body.getReader === 'function' && typeof Readable.fromWeb === 'function'
      ? Readable.fromWeb(res.body)
      : Readable.from(res.body);
    await pipeline(stream, meter, fs.createWriteStream(part), { signal });
  } catch (err) {
    await fsp.rm(part, { force: true }).catch(() => {});
    if (signal && signal.aborted) throw cancelledError();
    throw new UserError('COMPONENT_DOWNLOAD_FAILED', `下载组件失败：${String(err && err.message || err).slice(0, 200)}`);
  }
  try {
    if (size > 0 && received !== size) throw new UserError('COMPONENT_DOWNLOAD_CORRUPT', '下载的文件大小不对，请重试');
    const got = hash.digest('hex');
    if (sha256 && got !== String(sha256).toLowerCase()) throw new UserError('COMPONENT_DOWNLOAD_CORRUPT', '下载的文件没有通过校验，请重试');
    if (typeof onProgress === 'function') { try { onProgress({ stage: 'verify', received, total: received, percent: 90 }); } catch {} }
    await fsp.rm(dest, { force: true }).catch(() => {});
    await fsp.rename(part, dest);
    return { path: dest, size: received };
  } catch (err) {
    await fsp.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

async function replaceDir(src, dest) {
  const parent = path.dirname(dest);
  const base = path.basename(dest);
  const old = path.join(parent, `.${base}.old-${process.pid}-${Date.now()}`);
  let hadOld = false;
  try {
    await fsp.lstat(dest);
    await fsp.rename(dest, old); hadOld = true;
  } catch { /* 之前没有旧目录 */ }
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if (hadOld) { try { await fsp.rename(old, dest); } catch {} }
    throw err;
  }
  if (hadOld) await fsp.rm(old, { recursive: true, force: true }).catch(() => {});
}

async function installMac(src, { root, workDir, signal, onProgress, runCommandImpl = runCommand }) {
  checkAbort(signal);
  const dmg = path.join(workDir, src.file);
  await downloadVerified(src.urls, dmg, { sha256: src.sha256, size: src.size, onProgress, signal });
  checkAbort(signal);
  if (typeof onProgress === 'function') { try { onProgress({ stage: 'install', percent: 92 }); } catch {} }
  const mount = path.join(workDir, 'mnt');
  await fsp.mkdir(mount, { recursive: true });
  let attached = false;
  try {
    await runCommandImpl('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount, dmg], { signal });
    attached = true;
    const appSrc = path.join(mount, 'LibreOffice.app');
    const exe = path.join(appSrc, 'Contents', 'MacOS', 'soffice');
    try { await fsp.access(exe); } catch { throw new UserError('COMPONENT_INSTALL_FAILED', '安装包内容不完整，请重试'); }
    await fsp.mkdir(root, { recursive: true });
    const stageParent = await fsp.mkdtemp(path.join(root, '.stage-'));
    const staged = path.join(stageParent, 'LibreOffice.app');
    try {
      await runCommandImpl('ditto', [appSrc, staged], { signal });
      checkAbort(signal);
      // 清掉下载隔离属性：防止首次无头启动被 Gatekeeper 拦截。
      try { await runCommandImpl('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', staged], { signal, timeoutMs: 120000 }); } catch (err) { if (signal && signal.aborted) throw err; }
      await replaceDir(staged, path.join(root, 'LibreOffice.app'));
    } finally {
      await fsp.rm(stageParent, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    if (attached) { try { await runCommandImpl('hdiutil', ['detach', '-quiet', mount], { timeoutMs: 60000 }); } catch {} }
  }
}

async function findOfficeExe(dir, depth = 0) {
  if (depth > 6) return '';
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return ''; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory() && ent.name.toLowerCase() === 'program') {
      for (const nm of ['soffice.exe', 'soffice.com']) {
        const p = path.join(full, nm);
        try { const st = await fsp.stat(p); if (st.isFile()) return p; } catch {}
      }
    }
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const hit = await findOfficeExe(path.join(dir, ent.name), depth + 1);
    if (hit) return hit;
  }
  return '';
}

async function installWin(src, { root, workDir, signal, onProgress, runCommandImpl = runCommand }) {
  checkAbort(signal);
  const msi = path.join(workDir, src.file);
  await downloadVerified(src.urls, msi, { sha256: src.sha256, size: src.size, onProgress, signal });
  checkAbort(signal);
  if (typeof onProgress === 'function') { try { onProgress({ stage: 'install', percent: 92 }); } catch {} }
  const extract = path.join(workDir, 'extract');
  await fsp.mkdir(extract, { recursive: true });
  await runCommandImpl('msiexec.exe', ['/a', msi, '/qn', '/norestart', `/TARGETDIR=${extract}`], { signal, timeoutMs: 20 * 60 * 1000 });
  checkAbort(signal);
  const exe = await findOfficeExe(extract);
  if (!exe) throw new UserError('COMPONENT_INSTALL_FAILED', '安装包内容不完整，请重试');
  const officeRoot = path.dirname(path.dirname(exe));
  // program 的上一级就是 LibreOffice 根目录；检查 root/program 结构后再复制。
  const srcRoot = path.basename(officeRoot).toLowerCase() === 'program' ? path.dirname(officeRoot) : officeRoot;
  await fsp.mkdir(root, { recursive: true });
  const stageParent = await fsp.mkdtemp(path.join(root, '.stage-'));
  const staged = path.join(stageParent, 'LibreOffice');
  try {
    await fsp.cp(srcRoot, staged, { recursive: true, force: true });
    checkAbort(signal);
    await replaceDir(staged, path.join(root, 'LibreOffice'));
  } finally {
    await fsp.rm(stageParent, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 下载并安装 C2（Office 转换组件）。成功返回 { id:'C2', path, version }。
 * root：用户数据目录下的 components 目录；onProgress({stage,received,total,percent})。
 */
export async function installOfficeComponent({
  root, platform = process.platform, arch = process.arch, onProgress, signal, tmpRoot = os.tmpdir(),
  fetchImpl = fetch, runCommandImpl = runCommand,
} = {}) {
  if (platform !== 'darwin' && platform !== 'win32') throw new UserError('COMPONENT_UNSUPPORTED', '当前系统暂不支持自动安装这个组件');
  const src = getOfficeSource(platform, arch);
  if (!src) throw new UserError('COMPONENT_UNSUPPORTED', '当前机型暂不支持自动安装这个组件');
  if (!root) throw new UserError('COMPONENT_INSTALL_FAILED', '安装位置无效');
  // 先看是不是已经装好了，避免重复下载几百 MB。
  const existing = officeExecutableIn(root, platform);
  if (existing) {
    try { if (fs.statSync(existing).isFile()) return { id: 'C2', path: existing, version: OFFICE_VERSION }; } catch {}
  }
  checkAbort(signal);
  // 磁盘空间：至少留出安装包 3 倍空间 + 600 MB 余量。
  try {
    const need = Math.round((src.size || 400 * 1024 * 1024) * 3 + 600 * 1024 * 1024);
    const st = await fsp.statfs(root && fs.existsSync(root) ? root : path.dirname(root || tmpRoot));
    const free = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(free) && free > 0 && free < need) {
      throw new UserError('COMPONENT_DISK_SPACE', `磁盘空间不足：安装这个组件至少还需要 ${Math.ceil(need / 1024 / 1024 / 1024)} GB 可用空间`);
    }
  } catch (err) { if (err instanceof UserError) throw err; /* statfs 不可用不阻塞 */ }
  if (typeof onProgress === 'function') { try { onProgress({ stage: 'prepare', percent: 0 }); } catch {} }
  const workDir = await fsp.mkdtemp(path.join(tmpRoot, 'zj-comp-'));
  try {
    const opts = { root, workDir, signal, onProgress };
    if (platform === 'darwin') await installMac(src, { ...opts, runCommandImpl });
    else await installWin(src, { ...opts, runCommandImpl });
    checkAbort(signal);
    const exe = officeExecutableIn(root, platform);
    if (!exe) throw new UserError('COMPONENT_INSTALL_FAILED', '安装后没有找到转换程序，请重试');
    try { await fsp.access(exe); } catch { throw new UserError('COMPONENT_INSTALL_FAILED', '安装后没有找到转换程序，请重试'); }
    if (typeof onProgress === 'function') { try { onProgress({ stage: 'done', percent: 100 }); } catch {} }
    return { id: 'C2', path: exe, version: OFFICE_VERSION };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
