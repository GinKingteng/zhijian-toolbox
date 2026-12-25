// 构建 Windows x64 安装程序，并封装成「解压后只有一个 setup.exe」的下载 zip。
// 用法：node scripts/build-win.mjs （在任何平台都可调用 electron-builder；CI 上在 Windows 原生产出）
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const dist = path.join(root, 'dist');
const setupName = `zhijian-${pkg.version}-win-x64-setup.exe`;
const zipName = `zhijian-${pkg.version}-win-x64.zip`;
const setupPath = path.join(dist, setupName);
const zipPath = path.join(dist, zipName);
fs.mkdirSync(dist, { recursive: true });
for (const p of [setupPath, zipPath, path.join(dist, `${setupName}.blockmap`)]) fs.rmSync(p, { force: true });

const builder = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const r = spawnSync(process.execPath, [builder, '--win', 'nsis', '--x64', '--publish', 'never'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '', CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
});
if (r.status !== 0) process.exit(r.status || 1);
if (!fs.existsSync(setupPath)) {
  const found = fs.readdirSync(dist).find((n) => /-setup\.exe$/i.test(n) && n.includes(pkg.version));
  console.error(`找不到安装程序 ${setupName}` + (found ? `（实际：${found}）` : ''));
  process.exit(1);
}
packSingleToZip(setupPath, zipPath, setupName);
const bytes = fs.readFileSync(zipPath);
console.log('built', setupPath, fs.statSync(setupPath).size);
console.log('zipped', zipPath, bytes.length);

// 只使用 STORE（不二次压缩）把单个文件放进 zip 根目录：NSIS 安装程序本身已压缩，再压收益极小。
function packSingleToZip(src, dest, entryName) {
  // DOS 时间/日期（固定为当前本地时间）
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((Math.floor(now.getSeconds() / 2)) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  const size = fs.statSync(src).size;
  if (size > 0xfffffffe) throw new Error('文件超过 4GB，需要 ZIP64');
  const nameBuf = Buffer.from(entryName, 'utf8');
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  const fd = fs.openSync(src, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      for (let i = 0; i < n; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
  } finally { fs.closeSync(fd); }
  crc = (crc ^ 0xffffffff) >>> 0;

  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
  lh.writeUInt16LE(0, 8); lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
  lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(size, 18); lh.writeUInt32LE(size, 22);
  lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
  const outFd = fs.openSync(dest, 'w');
  try {
    fs.writeSync(outFd, lh); fs.writeSync(outFd, nameBuf);
    const rfd = fs.openSync(src, 'r');
    const rbuf = Buffer.allocUnsafe(1024 * 1024);
    let off = 0;
    try {
      let n;
      while ((n = fs.readSync(rfd, rbuf, 0, rbuf.length, null)) > 0) {
        fs.writeSync(outFd, rbuf, 0, n);
        off += n;
      }
    } finally { fs.closeSync(rfd); }
    if (off !== size) throw new Error(`读取字节数不符：${off} != ${size}`);
    const cdOffset = 30 + nameBuf.length + size;
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10); cd.writeUInt16LE(dosTime, 12); cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(size, 20); cd.writeUInt32LE(size, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt16LE(0, 30); cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34); cd.writeUInt16LE(0, 36); cd.writeUInt32LE(0, 38); cd.writeUInt32LE(0, 42);
    fs.writeSync(outFd, cd); fs.writeSync(outFd, nameBuf);
    const cdSize = 46 + nameBuf.length;
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
    eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(cdOffset, 16); eocd.writeUInt16LE(0, 20);
    fs.writeSync(outFd, eocd);
  } finally { fs.closeSync(outFd); }
}
