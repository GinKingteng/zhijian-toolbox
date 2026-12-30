// 2026-12-30 核心迭代测试：S2 — ZIP 工具（zip-tool）、重复文件（file-duplicates）、规则归类（file-organize）
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test tests/feature-file-more.test.mjs
// 只使用 os.tmpdir 下的临时目录，测试结束清理；不写任何正式数据/历史。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import {
  zipPack, zipUnpack, findDuplicates, organizeFiles,
  UNZIP_MAX_TOTAL_BYTES, UNZIP_MAX_RATIO,
} from '../src/core/file-more.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-feature-file-more-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function tmp(name) {
  seq += 1;
  const d = path.join(ROOT, `${String(seq).padStart(2, '0')}-${name}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 自写最小 ZIP 构造器（store / deflate）：用来构造 jszip 自己不让写的恶意条目
// （../、绝对路径、盘符、NUL、加密标志、分卷标志、伪造大小、GBK 原始文件名字节）。
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/**
 * entries: [{ nameBytes?, name?, data?, flags?（默认 0x800=UTF-8 标记）, deflate?,
 *             declaredCompressedSize?, declaredUncompressedSize? }]
 * opts: { diskNumber?, cdStartDisk?, totalEntriesOverride? }
 */
function makeZipRaw(entries, opts = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = e.nameBytes || Buffer.from(String(e.name), 'utf8');
    const flags = e.flags !== undefined ? e.flags : 0x800;
    const data = e.data || Buffer.alloc(0);
    const method = e.deflate ? 8 : 0;
    const compressed = e.deflate ? zlib.deflateRawSync(data) : data;
    const crc = crc32(data);
    const declaredCompressed = e.declaredCompressedSize ?? compressed.length;
    const declaredUncompressed = e.declaredUncompressedSize ?? data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(declaredCompressed, 18);
    lh.writeUInt32LE(declaredUncompressed, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lh, nameBuf, compressed);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(declaredCompressed, 20);
    ch.writeUInt32LE(declaredUncompressed, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centralParts.push(ch, nameBuf);
    offset += 30 + nameBuf.length + compressed.length;
  }
  const cd = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.diskNumber ?? 0, 4);
  eocd.writeUInt16LE(opts.cdStartDisk ?? 0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(opts.totalEntriesOverride ?? entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cd, eocd]);
}

// ===========================================================================
// ZIP 打包
// ===========================================================================
test('zipPack：目录递归保留相对路径（目录名作根），跳过隐藏项与输出目录/输出 zip 本身', async () => {
  const base = tmp('pack');
  const src = path.join(base, '资料');
  const outDir = path.join(src, 'out'); // 输出目录位于输入目录内部 → 必须被排除
  const readme = write(path.join(src, 'readme.txt'), 'readme-内容');
  const inner = write(path.join(src, 'sub', 'inner.txt'), 'inner');
  const bin = write(path.join(src, 'sub', 'deep', 'data.bin'), Buffer.from([0, 1, 2, 255, 254]));
  const dotSub = write(path.join(src, 'a..b.txt'), 'dots-not-parent');
  write(path.join(src, '.hidden.txt'), 'hidden');
  write(path.join(src, '.hiddendir', 'secret.txt'), 'secret');
  fs.mkdirSync(path.join(src, 'empty'), { recursive: true });
  write(path.join(outDir, 'old.txt'), 'old-output-content');

  const r = await zipPack([src], { outDir });
  assert.equal(r.ok, true);
  assert.equal(path.basename(r.output), '压缩包.zip');
  assert.equal(r.size, fs.statSync(r.output).size);
  assert.ok(Array.isArray(r.entries));
  assert.ok(r.entries.includes('资料/readme.txt'), '目录本身作根名');
  assert.ok(r.entries.includes('资料/sub/inner.txt'));
  assert.ok(r.entries.includes('资料/sub/deep/data.bin'));
  assert.ok(r.entries.includes('资料/a..b.txt'), '名字含 .. 子串但不是路径段，不能误杀');
  // 排除规则
  assert.ok(!r.entries.some((e) => e.includes('.hidden')), '隐藏文件/目录不进 entries');
  assert.ok(!r.entries.some((e) => e.startsWith('资料/out/')), '输出目录不进 entries');
  const z = await JSZip.loadAsync(fs.readFileSync(r.output));
  assert.equal(await z.file('资料/readme.txt').async('string'), 'readme-内容');
  assert.deepEqual(await z.file('资料/sub/deep/data.bin').async('nodebuffer'), fs.readFileSync(bin));
  assert.equal(z.file('资料/.hidden.txt'), null);
  assert.equal(z.file('资料/.hiddendir/secret.txt'), null);
  assert.equal(z.file('资料/out/old.txt'), null);
  assert.equal(z.file('资料/out/压缩包.zip'), null);
  assert.ok(z.files['资料/empty/'] && z.files['资料/empty/'].dir, '空目录以目录条目保留');
  // 原文件与旧输出目录内容不变
  assert.equal(fs.readFileSync(readme, 'utf8'), 'readme-内容');
  assert.equal(fs.readFileSync(inner, 'utf8'), 'inner');
  assert.equal(fs.readFileSync(dotSub, 'utf8'), 'dots-not-parent');
  assert.equal(fs.readFileSync(path.join(outDir, 'old.txt'), 'utf8'), 'old-output-content');

  // 第二次打包：输出 zip 已存在 → 新名 压缩包-2.zip；不得把旧/新输出 zip 打进包
  const r2 = await zipPack([src], { outDir });
  assert.equal(path.basename(r2.output), '压缩包-2.zip');
  assert.ok(!r2.entries.some((e) => e.startsWith('资料/out/')), '输出目录（含旧 zip）不进 entries');
  assert.deepEqual([...r2.entries].sort(), [...r.entries].sort());
  const z2 = await JSZip.loadAsync(fs.readFileSync(r2.output));
  assert.equal(z2.file('资料/out/压缩包.zip'), null);
  assert.equal(z2.file('资料/out/压缩包-2.zip'), null);
});

test('zipPack：文件输入以 basename 入包；filename 自定义；NO_FILES / OUT_DIR_REQUIRED / FILE_NOT_FOUND', async () => {
  const base = tmp('pack-files');
  const outDir = path.join(base, 'out');
  const a = write(path.join(base, 'a.txt'), 'AAA');
  const b = write(path.join(base, 'b.txt'), 'BBB');
  const r = await zipPack([a, b], { outDir, filename: '自定义' });
  assert.equal(path.basename(r.output), '自定义.zip');
  assert.deepEqual([...r.entries].sort(), ['a.txt', 'b.txt']);
  const z = await JSZip.loadAsync(fs.readFileSync(r.output));
  assert.equal(await z.file('a.txt').async('string'), 'AAA');
  assert.equal(await z.file('b.txt').async('string'), 'BBB');
  assert.equal(r.entries.length, 2);
  // 用户输入 filename 带 .zip 后缀：不出现 .zip.zip
  const r2 = await zipPack([a], { outDir, filename: '带后缀.zip' });
  assert.equal(path.basename(r2.output), '带后缀.zip');
  // 错误
  await rejectsCode(zipPack([], { outDir }), 'NO_FILES');
  await rejectsCode(zipPack([a], {}), 'OUT_DIR_REQUIRED');
  await rejectsCode(zipPack([path.join(base, 'nope.txt')], { outDir }), 'FILE_NOT_FOUND');
});

test('zipPack / zipUnpack：目录打包后往返解压内容一致；解压到唯一目录；原文件字节不变', async () => {
  const base = tmp('roundtrip');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const files = {
    '根/子/文件.txt': Buffer.from('往返内容-中文\nsecond line\n'),
    '根/空.txt': Buffer.alloc(0),
    '根/sub/data.bin': crypto.randomBytes(4097),
    '根/a..b.txt': Buffer.from('dots'),
  };
  for (const [rel, buf] of Object.entries(files)) write(path.join(src, rel), buf);
  const before = Object.fromEntries(Object.entries(files).map(([rel]) => [rel, fs.readFileSync(path.join(src, rel))]));

  const packed = await zipPack([src], { outDir, filename: '往返' });
  assert.equal(path.basename(packed.output), '往返.zip');
  const r = await zipUnpack([packed.output], { outDir });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 1);
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.input, packed.output);
  assert.equal(path.basename(it.output), '往返');
  assert.equal(it.count, packed.entries.length);
  assert.deepEqual(r.outputs, [it.output]);
  for (const [rel, buf] of Object.entries(files)) {
    // 目录本身作根名：输入目录 src → zip 内为 src/...
    const out = path.join(it.output, 'src', rel);
    assert.ok(fs.existsSync(out), `解压出 ${rel}`);
    assert.deepEqual(fs.readFileSync(out), buf, `内容一致 ${rel}`);
    assert.deepEqual(fs.readFileSync(path.join(src, rel)), before[rel], `源文件未改 ${rel}`);
  }
  // 再次解压同名 → 唯一目录 往返-2
  const r2 = await zipUnpack([packed.output], { outDir });
  assert.equal(path.basename(r2.items[0].output), '往返-2');
  assert.equal(fs.readFileSync(path.join(r2.items[0].output, 'src', '根/子/文件.txt'), 'utf8'), '往返内容-中文\nsecond line\n');
  // 空 zip 也能解出空目录
  const emptyZip = path.join(base, 'empty.zip');
  fs.writeFileSync(emptyZip, makeZipRaw([]));
  const r3 = await zipUnpack([emptyZip], { outDir });
  assert.equal(r3.items[0].ok, true);
  assert.equal(r3.items[0].count, 0);
  assert.ok(fs.statSync(r3.items[0].output).isDirectory());
});

// ===========================================================================
// ZIP 安全 / 错误码
// ===========================================================================
test('zipUnpack：ZIP_SLIP 拒绝且一个文件都不写（.. / 绝对路径 / 盘符 / NUL / 反斜杠穿越）', async () => {
  const base = tmp('slip');
  const outDir = path.join(base, 'out');
  const evilNames = [
    '../evil.txt',
    'sub/../../evil.txt',
    'a/..',
    '/abs.txt',
    'C:/win.txt',
    'C:relative.txt',
    '..\\evil-back.txt',
    'a\\..\\evil-back2.txt',
    'nul\0.txt',
  ];
  for (let i = 0; i < evilNames.length; i += 1) {
    const zipPath = path.join(base, `evil-${i}.zip`);
    fs.writeFileSync(zipPath, makeZipRaw([
      { nameBytes: Buffer.from(evilNames[i], 'utf8'), flags: 0x800, data: Buffer.from('evil') },
    ]));
    const target = path.join(outDir, `case-${i}`);
    await rejectsCode(zipUnpack([zipPath], { outDir: target }), 'ZIP_SLIP');
    assert.ok(!fs.existsSync(target) || fs.readdirSync(target).length === 0, `ZIP_SLIP 后目标下无任何文件（${evilNames[i]}）`);
    // 目标外不能出现文件
    assert.ok(!fs.existsSync(path.join(base, 'evil.txt')));
    assert.ok(!fs.existsSync(path.join(target, 'evil.txt')));
  }
  // 一个包里既有正常条目也有恶意条目：整个 zip 拒绝，正常条目也不落盘
  const mixed = path.join(base, 'mixed.zip');
  fs.writeFileSync(mixed, makeZipRaw([
    { name: 'ok.txt', data: Buffer.from('ok') },
    { name: '../evil.txt', data: Buffer.from('evil') },
  ]));
  const mixedOut = path.join(base, 'mixed-out');
  await rejectsCode(zipUnpack([mixed], { outDir: mixedOut }), 'ZIP_SLIP');
  assert.ok(!fs.existsSync(mixedOut) || fs.readdirSync(mixedOut).length === 0);
  // 多 zip：好的照常解压，坏的在 items 里 ok:false + ZIP_SLIP，不写坏 zip 的任何条目
  const good = path.join(base, 'good.zip');
  fs.writeFileSync(good, makeZipRaw([{ name: 'good.txt', data: Buffer.from('good') }]));
  const multiOut = path.join(base, 'multi-out');
  const r = await zipUnpack([good, mixed], { outDir: multiOut });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[1].ok, false);
  assert.equal(r.items[1].code, 'ZIP_SLIP');
  assert.equal(fs.readdirSync(multiOut).length, 1, '只有好 zip 的输出目录');
  assert.equal(fs.readFileSync(path.join(r.items[0].output, 'good.txt'), 'utf8'), 'good');
  assert.ok(!fs.existsSync(path.join(multiOut, 'ok.txt')));
});

test('zipUnpack：ZIP_ENCRYPTED / ZIP_BOMB（声明超限、可疑压缩比、实测超限、可配置上限）/ ZIP_UNSUPPORTED（分卷、非 ZIP、ZIP64）', async () => {
  const base = tmp('bomb');
  assert.equal(UNZIP_MAX_TOTAL_BYTES, 1024 * 1024 * 1024);
  assert.equal(UNZIP_MAX_RATIO, 100);

  // 加密：通用标志 bit0
  const enc = path.join(base, 'enc.zip');
  fs.writeFileSync(enc, makeZipRaw([{ name: 'secret.txt', data: Buffer.from('secret'), flags: 0x1 }]));
  const encOut = path.join(base, 'enc-out');
  await rejectsCode(zipUnpack([enc], { outDir: encOut }), 'ZIP_ENCRYPTED');
  assert.ok(!fs.existsSync(encOut) || fs.readdirSync(encOut).length === 0, '加密 zip 不写任何文件');

  // 声明解压后总大小超 1GB 上限
  const huge = path.join(base, 'huge.zip');
  fs.writeFileSync(huge, makeZipRaw([{ name: 'huge.bin', data: Buffer.alloc(16), declaredUncompressedSize: UNZIP_MAX_TOTAL_BYTES + 1 }]));
  const hugeOut = path.join(base, 'huge-out');
  await rejectsCode(zipUnpack([huge], { outDir: hugeOut }), 'ZIP_BOMB');
  assert.ok(!fs.existsSync(hugeOut) || fs.readdirSync(hugeOut).length === 0);

  // 可疑压缩比：100MB 未压缩 / 64B 压缩 > 100 倍
  const ratioZip = path.join(base, 'ratio.zip');
  fs.writeFileSync(ratioZip, makeZipRaw([{
    name: 'ratio.bin', data: Buffer.alloc(64),
    declaredUncompressedSize: 100 * 1024 * 1024, declaredCompressedSize: 64,
  }]));
  await rejectsCode(zipUnpack([ratioZip], { outDir: path.join(base, 'ratio-out') }), 'ZIP_BOMB');

  // 伪造中央目录（声明 1B，实际 deflate 展开 2MB）：实测累计超 maxTotalBytes → ZIP_BOMB，不写文件
  const liar = path.join(base, 'liar.zip');
  fs.writeFileSync(liar, makeZipRaw([{
    name: 'liar.bin', data: Buffer.alloc(2 * 1024 * 1024), deflate: true, declaredUncompressedSize: 1,
  }]));
  const liarOut = path.join(base, 'liar-out');
  await rejectsCode(zipUnpack([liar], { outDir: liarOut, maxTotalBytes: 1024 * 1024 }), 'ZIP_BOMB');
  assert.ok(!fs.existsSync(liarOut) || fs.readdirSync(liarOut).length === 0, '实测超限不写任何文件');

  // maxTotalBytes 可配置（测试用）：普通小 zip 在 2B 上限下也拒绝
  const small = path.join(base, 'small.zip');
  fs.writeFileSync(small, makeZipRaw([{ name: 'a.txt', data: Buffer.from('hello') }]));
  await rejectsCode(zipUnpack([small], { outDir: path.join(base, 'small-out'), maxTotalBytes: 2 }), 'ZIP_BOMB');

  // 分卷：后缀 .z01 / .part1.zip → ZIP_UNSUPPORTED
  const z01 = path.join(base, 'split.z01');
  fs.writeFileSync(z01, fs.readFileSync(small));
  await rejectsCode(zipUnpack([z01], { outDir: path.join(base, 'z01-out') }), 'ZIP_UNSUPPORTED');
  const part = path.join(base, 'split.part1.zip');
  fs.writeFileSync(part, fs.readFileSync(small));
  await rejectsCode(zipUnpack([part], { outDir: path.join(base, 'part-out') }), 'ZIP_UNSUPPORTED');
  // 分卷标志（EOCD 的 disk number 非 0）→ ZIP_UNSUPPORTED
  const multiDisk = path.join(base, 'multidisk.zip');
  fs.writeFileSync(multiDisk, makeZipRaw([{ name: 'a.txt', data: Buffer.from('hello') }], { diskNumber: 1 }));
  await rejectsCode(zipUnpack([multiDisk], { outDir: path.join(base, 'md-out') }), 'ZIP_UNSUPPORTED');
  // 无法解析（不是 ZIP）→ ZIP_UNSUPPORTED
  const notZip = path.join(base, 'notzip.zip');
  fs.writeFileSync(notZip, 'this is not a zip file');
  await rejectsCode(zipUnpack([notZip], { outDir: path.join(base, 'nz-out') }), 'ZIP_UNSUPPORTED');
  // EOCD 被截断 → ZIP_UNSUPPORTED
  const cut = path.join(base, 'cut.zip');
  fs.writeFileSync(cut, fs.readFileSync(small).subarray(0, 10));
  await rejectsCode(zipUnpack([cut], { outDir: path.join(base, 'cut-out') }), 'ZIP_UNSUPPORTED');
  // ZIP64 条目数标记 → 本实现明确不支持 → ZIP_UNSUPPORTED
  const z64 = path.join(base, 'z64.zip');
  fs.writeFileSync(z64, makeZipRaw([{ name: 'a.txt', data: Buffer.from('hello') }], { totalEntriesOverride: 0xffff }));
  await rejectsCode(zipUnpack([z64], { outDir: path.join(base, 'z64-out') }), 'ZIP_UNSUPPORTED');
});

test('zipUnpack：GBK 文件名（bit11=0）用 GBK 解码；UTF-8（bit11=1）名正常；无效字节给 warnings', async () => {
  const base = tmp('gbk');
  // 验证运行时 GBK 解码可用（零依赖）
  const gbk = 'd6d0cec42e747874'; // 中文.txt
  const gbkPath = 'b2e2cad42fd6d0cec42e747874'; // 测试/中文.txt
  assert.equal(new TextDecoder('gbk').decode(Buffer.from(gbk, 'hex')), '中文.txt');
  assert.equal(new TextDecoder('gbk').decode(Buffer.from(gbkPath, 'hex')), '测试/中文.txt');

  const zipPath = path.join(base, 'gbk.zip');
  fs.writeFileSync(zipPath, makeZipRaw([
    { nameBytes: Buffer.from(gbkPath, 'hex'), flags: 0, data: Buffer.from('内容A') },
    { nameBytes: Buffer.from(gbk, 'hex'), flags: 0, data: Buffer.from('内容B') },
    { name: 'utf8-中文.txt', flags: 0x800, data: Buffer.from('内容C') },
    { name: 'ascii-no-flag.txt', flags: 0, data: Buffer.from('内容D') },
  ]));
  const outDir = path.join(base, 'out');
  const r = await zipUnpack([zipPath], { outDir });
  assert.equal(r.items[0].ok, true);
  const entries = r.items[0].entries;
  assert.ok(entries.includes('测试/中文.txt'), `GBK 路径名正确解码：${entries.join(' | ')}`);
  assert.ok(entries.includes('中文.txt'));
  assert.ok(entries.includes('utf8-中文.txt'));
  assert.ok(entries.includes('ascii-no-flag.txt'));
  const out = r.items[0].output;
  assert.equal(fs.readFileSync(path.join(out, '测试', '中文.txt'), 'utf8'), '内容A');
  assert.equal(fs.readFileSync(path.join(out, '中文.txt'), 'utf8'), '内容B');
  assert.equal(fs.readFileSync(path.join(out, 'utf8-中文.txt'), 'utf8'), '内容C');
  assert.equal(fs.readFileSync(path.join(out, 'ascii-no-flag.txt'), 'utf8'), '内容D');
  // 正常 GBK 名解码成功，没有乱码警告
  assert.ok(!(r.warnings || []).some((w) => w.includes('乱码')), '正常 GBK 不应报乱码');
  // GBK 路径穿越也用解码后的名字校验：d6d0../ 不是合法路径，构造一个含 ../ 的 GBK 名也应 ZIP_SLIP
  const evilGbk = Buffer.concat([Buffer.from(gbk, 'hex'), Buffer.from('/../../evil.txt', 'ascii')]);
  const evilZip = path.join(base, 'evil-gbk.zip');
  fs.writeFileSync(evilZip, makeZipRaw([{ nameBytes: evilGbk, flags: 0, data: Buffer.from('evil') }]));
  await rejectsCode(zipUnpack([evilZip], { outDir: path.join(base, 'evil-out') }), 'ZIP_SLIP');

  // 无效 GBK 字节：解码出现替换符 → 不臆造，写一条警告说明名称可能乱码
  const bad = path.join(base, 'badname.zip');
  fs.writeFileSync(bad, makeZipRaw([{ nameBytes: Buffer.from([0x61, 0xff, 0x62, 0x2e, 0x74, 0x78, 0x74]), flags: 0, data: Buffer.from('x') }]));
  const rb = await zipUnpack([bad], { outDir: path.join(base, 'bad-out') });
  assert.equal(rb.items[0].ok, true);
  assert.ok(rb.items[0].entries[0].includes('\uFFFD'), '无法解码的字节按替换符呈现');
  assert.ok((rb.warnings || []).some((w) => w.includes('乱码') && w.includes('非 UTF-8')), '无效 GBK 名应有明确警告');
});

test('zipUnpack / zipPack：参数与取消', async () => {
  const base = tmp('args');
  const zipPath = path.join(base, 'a.zip');
  fs.writeFileSync(zipPath, makeZipRaw([{ name: 'a.txt', data: Buffer.from('a') }]));
  await rejectsCode(zipUnpack([], { outDir: path.join(base, 'o') }), 'NO_FILES');
  await rejectsCode(zipUnpack([zipPath], {}), 'OUT_DIR_REQUIRED');
  await rejectsCode(zipUnpack([zipPath], { outDir: path.join(base, 'o'), isCancelled: () => true }), 'CANCELLED');
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(zipUnpack([zipPath], { outDir: path.join(base, 'o'), signal: ac.signal }), 'CANCELLED');
  const src = write(path.join(base, 'f.txt'), 'f');
  await rejectsCode(zipPack([src], { outDir: path.join(base, 'o'), signal: ac.signal }), 'CANCELLED');
  // onProgress 至少能收到一次
  const events = [];
  await zipUnpack([zipPath], { outDir: path.join(base, 'o2'), onProgress: (e) => events.push(e) });
  assert.ok(events.length >= 1);
  assert.ok(events.some((e) => e.stage === 'zip-unpack' && e.total === 1));
});

// ===========================================================================
// 重复文件
// ===========================================================================
test('findDuplicates：先按大小分组，再流式 SHA-256；只报内容相同；report 不移动任何文件', async () => {
  const base = tmp('dup-report');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const a = write(path.join(src, 'a.bin'), 'AAAA');
  const b = write(path.join(src, 'b.bin'), 'AAAA');
  const c = write(path.join(src, 'c.bin'), 'BBBB'); // 同大小、内容不同 → 不误报
  const d = write(path.join(src, 'd.txt'), 'different-size');
  const hashes = [];
  const r = await findDuplicates([a, b, c, d], { outDir, action: 'report', onProgress: (e) => hashes.push(e) });
  assert.equal(r.ok, true);
  assert.equal(r.groups.length, 1);
  const g = r.groups[0];
  assert.equal(g.size, 4);
  assert.equal(g.hash, sha256('AAAA'));
  assert.equal(g.keep, a);
  assert.deepEqual(g.files, [a, b]);
  assert.equal(g.duplicateCount, 1);
  // items：a 保留、b 重复、c 无重复组、d 大小唯一不算重复
  const byInput = Object.fromEntries(r.items.map((it) => [it.input, it]));
  assert.equal(byInput[a].ok, true);
  assert.equal(byInput[a].keep, true);
  assert.equal(byInput[a].hash, sha256('AAAA'));
  assert.equal(byInput[b].ok, true);
  assert.equal(byInput[b].keep, false);
  assert.equal(byInput[b].duplicateOf, a);
  assert.equal(byInput[c].group, null, '同大小不同内容不构成重复组');
  assert.equal(byInput[c].hash, sha256('BBBB'));
  assert.equal(byInput[d].hash, null, '大小唯一的文件不需要计算哈希');
  // 报告文件
  assert.equal(path.basename(r.report), '重复文件报告.txt');
  assert.ok(fs.existsSync(r.report));
  assert.deepEqual(r.outputs, [r.report]);
  assert.deepEqual(r.moved, []);
  const text = fs.readFileSync(r.report, 'utf8');
  assert.ok(text.includes(String(g.hash)), '报告含 SHA-256');
  assert.ok(text.includes(a) && text.includes(b), '报告含组内路径');
  assert.ok(text.includes('保留'), '报告含建议保留');
  assert.ok(text.includes('4'), '报告含大小');
  assert.ok(text.includes('SHA-256'));
  // report 模式不动任何文件、不改内容
  for (const f of [a, b, c, d]) assert.ok(fs.existsSync(f));
  assert.equal(fs.readFileSync(b, 'utf8'), 'AAAA');
  // 第二次报告不覆盖：重复文件报告-2.txt
  const r2 = await findDuplicates([a, b], { outDir });
  assert.equal(path.basename(r2.report), '重复文件报告-2.txt');
  assert.ok(fs.existsSync(r.report));
  // 无重复：groups 空，报告说明没有发现
  const r3 = await findDuplicates([a, c, d], { outDir });
  assert.deepEqual(r3.groups, []);
  assert.ok(fs.readFileSync(r3.report, 'utf8').includes('没有发现重复文件'));
  // 取消
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(findDuplicates([a, b], { outDir, signal: ac.signal }), 'CANCELLED');
});

test('findDuplicates：move 把每组除保留件外移到 moveDir，同名冲突加序号不覆盖，只移动不删除；MOVE_DIR_REQUIRED', async () => {
  const base = tmp('dup-move');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const moveDir = path.join(base, 'moved');
  const a = write(path.join(src, 'a.bin'), 'SAME');
  const b = write(path.join(src, 'b.bin'), 'SAME');
  const c = write(path.join(src, 'c.bin'), 'SAME');
  const other = write(path.join(src, 'other.txt'), 'XYZ');
  write(path.join(moveDir, 'b.bin'), 'existing-keep'); // 预置同名文件 → 首个要移的 b 应落 b-2.bin

  const r = await findDuplicates([a, b, c, other], { outDir, action: 'move', moveDir });
  assert.equal(r.ok, true);
  assert.equal(r.groups.length, 1);
  assert.equal(r.groups[0].files.length, 3);
  assert.equal(r.moved.length, 2);
  assert.equal(r.movedCount, 2);
  // 保留件仍在原位
  assert.ok(fs.existsSync(a));
  assert.equal(fs.readFileSync(a, 'utf8'), 'SAME');
  assert.ok(fs.existsSync(other));
  // 被移走的源已不在原位
  assert.ok(!fs.existsSync(b));
  assert.ok(!fs.existsSync(c));
  // 目标存在且内容一致；预置同名文件没被覆盖
  assert.equal(fs.readFileSync(path.join(moveDir, 'b.bin'), 'utf8'), 'existing-keep');
  assert.equal(fs.readFileSync(path.join(moveDir, 'b-2.bin'), 'utf8'), 'SAME');
  assert.equal(fs.readFileSync(path.join(moveDir, 'c.bin'), 'utf8'), 'SAME');
  const byFrom = Object.fromEntries(r.moved.map((m) => [m.from, m.to]));
  assert.equal(byFrom[b], path.join(moveDir, 'b-2.bin'));
  assert.equal(byFrom[c], path.join(moveDir, 'c.bin'));
  const byInput = Object.fromEntries(r.items.map((it) => [it.input, it]));
  assert.equal(byInput[b].output, path.join(moveDir, 'b-2.bin'));
  assert.equal(byInput[b].moved, true);
  assert.equal(byInput[a].moved, undefined);
  assert.equal(byInput[a].keep, true);
  // 报告仍可读，包含移动后的去向与哈希
  assert.ok(r.report && fs.existsSync(r.report));
  const text = fs.readFileSync(r.report, 'utf8');
  assert.ok(text.includes(r.groups[0].hash));
  // outputs 包含报告和移动目标
  assert.ok(r.outputs.includes(r.report));
  assert.ok(r.outputs.includes(byFrom[b]) && r.outputs.includes(byFrom[c]));
  // move 必填 moveDir
  await rejectsCode(findDuplicates([a], { outDir, action: 'move' }), 'MOVE_DIR_REQUIRED');
  await rejectsCode(findDuplicates([a], { outDir, action: 'move', moveDir: '   ' }), 'MOVE_DIR_REQUIRED');
  // 非法 action
  await rejectsCode(findDuplicates([a], { outDir, action: 'bogus' }), 'INVALID_ACTION');
});

test('findDuplicates：缺失文件记入 items（部分失败不抛、全部失败抛首个）；空输入 / OUT_DIR_REQUIRED', async () => {
  const base = tmp('dup-fail');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const a = write(path.join(src, 'a.bin'), 'AAAA');
  const b = write(path.join(src, 'b.bin'), 'AAAA');
  const missing = path.join(src, 'missing.bin');
  const r = await findDuplicates([a, b, missing], { outDir });
  assert.equal(r.ok, true);
  assert.equal(r.groups.length, 1);
  const m = r.items.find((it) => it.input === missing);
  assert.equal(m.ok, false);
  assert.equal(m.code, 'FILE_NOT_FOUND');
  assert.ok(r.warnings && r.warnings.some((w) => w.includes('失败')));
  await rejectsCode(findDuplicates([missing], { outDir }), 'FILE_NOT_FOUND');
  await rejectsCode(findDuplicates([], { outDir }), 'NO_FILES');
  await rejectsCode(findDuplicates([a], {}), 'OUT_DIR_REQUIRED');
});

// ===========================================================================
// 规则归类
// ===========================================================================
test('organizeFiles：dryRun 默认只返回计划，不动文件、不创建目录；ext 分类（扩展名小写 / 无扩展名）', async () => {
  const base = tmp('org-dry');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'not-yet-out');
  const a = write(path.join(src, 'a.TXT'), 'A');
  const b = write(path.join(src, 'b.png'), 'B');
  const noext = write(path.join(src, 'README'), 'C');
  const d = write(path.join(src, 'deep', 'd.docx'), 'D');
  const m1 = new Date(2025, 2, 15, 12, 0, 0); // 2025-03-15 本地
  const m2 = new Date(2026, 0, 2, 9, 30, 0); // 2026-01-02 本地
  fs.utimesSync(d, m1, m1);
  const e = write(path.join(src, 'e.docx'), 'E');
  fs.utimesSync(e, m2, m2);

  const r = await organizeFiles([a, b, noext, d, e], { outDir });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true);
  assert.equal(r.layout, 'ext');
  assert.equal(r.plan.length, 5);
  const planByFrom = Object.fromEntries(r.plan.map((p) => [p.from, p]));
  assert.deepEqual(planByFrom[a], { from: a, to: path.join(outDir, 'txt', 'a.TXT'), category: 'txt' });
  assert.deepEqual(planByFrom[b], { from: b, to: path.join(outDir, 'png', 'b.png'), category: 'png' });
  assert.deepEqual(planByFrom[noext], { from: noext, to: path.join(outDir, '无扩展名', 'README'), category: '无扩展名' });
  assert.deepEqual(planByFrom[d], { from: d, to: path.join(outDir, 'docx', 'd.docx'), category: 'docx' });
  // dryRun 不动文件、不建输出目录
  for (const f of [a, b, noext, d, e]) assert.ok(fs.existsSync(f));
  assert.ok(!fs.existsSync(outDir), 'dryRun 不得创建输出目录');
  assert.deepEqual(r.outputs, []);
  assert.ok(r.items.every((it) => it.ok === true));
  assert.equal(r.items.find((it) => it.input === a).output, planByFrom[a].to);

  // date dryRun：按 mtime <outDir>/<YYYY>/<YYYY-MM>/
  const r2 = await organizeFiles([d, e], { outDir, layout: 'date' });
  assert.equal(r2.dryRun, true);
  assert.equal(r2.layout, 'date');
  const byFrom2 = Object.fromEntries(r2.plan.map((p) => [p.from, p]));
  assert.deepEqual(byFrom2[d], {
    from: d, to: path.join(outDir, '2025', '2025-03', 'd.docx'), category: '2025/2025-03',
  });
  assert.deepEqual(byFrom2[e], {
    from: e, to: path.join(outDir, '2026', '2026-01', 'e.docx'), category: '2026/2026-01',
  });
  assert.ok(!fs.existsSync(outDir), 'date dryRun 也不得创建输出目录');
});

test('organizeFiles：ext 实际移动（dryRun=false），重名加序号不覆盖，源消失、内容不变；重复运行继续加序号', async () => {
  const base = tmp('org-ext');
  const outDir = path.join(base, 'out');
  const one = write(path.join(base, 'd1', 'note.txt'), 'first');
  const two = write(path.join(base, 'd2', 'note.txt'), 'second');
  const noext = write(path.join(base, 'd1', 'NoExt'), 'x');

  const r = await organizeFiles([one, two, noext], { outDir, layout: 'ext', dryRun: false });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, false);
  assert.equal(r.failed, 0);
  const p = Object.fromEntries(r.plan.map((x) => [x.from, x]));
  assert.equal(p[one].to, path.join(outDir, 'txt', 'note.txt'));
  assert.equal(p[two].to, path.join(outDir, 'txt', 'note-2.txt'));
  assert.equal(p[noext].to, path.join(outDir, '无扩展名', 'NoExt'));
  assert.equal(fs.readFileSync(p[one].to, 'utf8'), 'first');
  assert.equal(fs.readFileSync(p[two].to, 'utf8'), 'second');
  assert.equal(fs.readFileSync(p[noext].to, 'utf8'), 'x');
  for (const f of [one, two, noext]) assert.ok(!fs.existsSync(f), `源文件已移走 ${f}`);
  assert.equal(r.outputs.length, 3);
  assert.ok(r.outputs.includes(p[one].to) && r.outputs.includes(p[two].to) && r.outputs.includes(p[noext].to));
  assert.ok(r.items.every((it) => it.ok === true && fs.existsSync(it.output)));
  // 再次运行：磁盘已有 note.txt / note-2.txt → note-3.txt，不覆盖
  const three = write(path.join(base, 'd3', 'note.txt'), 'third');
  const r2 = await organizeFiles([three], { outDir, layout: 'ext', dryRun: false });
  assert.equal(r2.plan[0].to, path.join(outDir, 'txt', 'note-3.txt'));
  assert.equal(fs.readFileSync(path.join(outDir, 'txt', 'note.txt'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(path.join(outDir, 'txt', 'note-2.txt'), 'utf8'), 'second');
  assert.equal(fs.readFileSync(r2.plan[0].to, 'utf8'), 'third');
});

test('organizeFiles：date 实际移动按 mtime 落点；非法 layout / 缺参数；部分失败记 items 不整体抛错', async () => {
  const base = tmp('org-date');
  const outDir = path.join(base, 'out');
  const f1 = write(path.join(base, 'src', 'one.txt'), 'one');
  const f2 = write(path.join(base, 'src', 'two.txt'), 'two');
  const t1 = new Date(2024, 10, 30, 23, 30, 0); // 2024-11-30 本地
  const t2 = new Date(2026, 0, 1, 0, 10, 0); // 2026-01-01 本地
  fs.utimesSync(f1, t1, t1);
  fs.utimesSync(f2, t2, t2);
  const r = await organizeFiles([f1, f2], { outDir, layout: 'date', dryRun: false });
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan.map((p) => p.to).sort(), [
    path.join(outDir, '2024', '2024-11', 'one.txt'),
    path.join(outDir, '2026', '2026-01', 'two.txt'),
  ].sort());
  assert.equal(fs.readFileSync(path.join(outDir, '2024', '2024-11', 'one.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(outDir, '2026', '2026-01', 'two.txt'), 'utf8'), 'two');
  assert.ok(!fs.existsSync(f1) && !fs.existsSync(f2));

  // 参数/枚举校验
  const f3 = write(path.join(base, 'src', 'three.txt'), 'three');
  await rejectsCode(organizeFiles([f3], { outDir, layout: 'bogus', dryRun: false }), 'INVALID_LAYOUT');
  await rejectsCode(organizeFiles([f3], { outDir: '', dryRun: false }), 'OUT_DIR_REQUIRED');
  await rejectsCode(organizeFiles([], { outDir }), 'NO_FILES');
  await rejectsCode(organizeFiles([f3], { outDir, dryRun: false, isCancelled: () => true }), 'CANCELLED');

  // 部分失败：缺失文件记 items ok:false + code，其余正常移动；不整体抛错
  const good = write(path.join(base, 'src', 'good.txt'), 'good');
  const missing = path.join(base, 'src', 'missing.txt');
  const out2 = path.join(base, 'out2');
  const r2 = await organizeFiles([good, missing], { outDir: out2, layout: 'ext', dryRun: false });
  assert.equal(r2.ok, true);
  assert.equal(r2.failed, 1);
  const m = r2.items.find((it) => it.input === missing);
  assert.equal(m.ok, false);
  assert.equal(m.code, 'FILE_NOT_FOUND');
  const g = r2.items.find((it) => it.input === good);
  assert.equal(g.ok, true);
  assert.equal(fs.readFileSync(path.join(out2, 'txt', 'good.txt'), 'utf8'), 'good');
  assert.ok(r2.warnings && r2.warnings.some((w) => w.includes('失败')));
  // 全部失败：按 S2 规格仍不整体抛错，items 标记 ok:false（输入为空/参数非法才抛）
  const r3 = await organizeFiles([missing], { outDir: out2, dryRun: false });
  assert.equal(r3.ok, true);
  assert.equal(r3.failed, 1);
  assert.equal(r3.items.length, 1);
  assert.equal(r3.items[0].ok, false);
  assert.equal(r3.items[0].code, 'FILE_NOT_FOUND');
  assert.deepEqual(r3.outputs, []);
});

test('organizeFiles：跨卷（rename EXDEV）回退 copyFile + 校验后删源；校验失败保留源并清理副本', async () => {
  const base = tmp('org-xdev');
  const outDir = path.join(base, 'out');
  const f = write(path.join(base, 'src', 'copy.txt'), 'cross-volume-payload');
  const origRename = fsp.rename;
  const origCopyFile = fsp.copyFile;
  try {
    // 模拟跨卷：rename 一律 EXDEV
    fsp.rename = async () => {
      const err = new Error('EXDEV: cross-device link not permitted');
      err.code = 'EXDEV';
      throw err;
    };
    const r = await organizeFiles([f], { outDir, layout: 'ext', dryRun: false });
    assert.equal(r.ok, true);
    const to = path.join(outDir, 'txt', 'copy.txt');
    assert.equal(fs.readFileSync(to, 'utf8'), 'cross-volume-payload');
    assert.ok(!fs.existsSync(f), '校验通过后源被移走（unlink）');
    const it = r.items.find((x) => x.input === f);
    assert.equal(it.ok, true);
    assert.equal(it.fallback, 'copy');
    assert.equal(it.output, to);

    // 校验失败：copyFile 写入错误内容 → 大小/哈希不符 → item ok:false，源保留，副本被清理
    const f2 = write(path.join(base, 'src2', 'copy2.txt'), 'real-payload');
    const out2 = path.join(base, 'out2');
    fsp.copyFile = async (src, dst) => {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, 'corrupted!');
    };
    const r2 = await organizeFiles([f2], { outDir: out2, layout: 'ext', dryRun: false });
    assert.equal(r2.ok, true);
    const it2 = r2.items.find((x) => x.input === f2);
    assert.equal(it2.ok, false);
    assert.ok(it2.code, '失败项带错误码');
    assert.ok(fs.existsSync(f2), '校验失败必须保留源文件');
    assert.ok(!fs.existsSync(path.join(out2, 'txt', 'copy2.txt')), '校验失败的副本必须清理，不留坏文件');
  } finally {
    fsp.rename = origRename;
    fsp.copyFile = origCopyFile;
  }
});
