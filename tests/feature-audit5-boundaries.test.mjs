// 指间轻转 1.2.2 · 审计 5：通用兼容性与资源边界统一
// 覆盖：safeName/uniquePath 文件名边界（Windows 保留名、控制字符、末尾点空格、UTF-8 字节截断保留扩展名、-2/-3 冲突）、
//       zipPack 内存占用提示（纯函数阈值上下 + zipPack warnings 接入）、zipUnpack 大小/比例上限不回归、
//       inputs 取消（signal/isCancelled）、无权限/过长路径明确错误（已有 FILE_ACCESS 码，不新增错误码）。
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test --test-timeout=120000 tests/feature-audit5-boundaries.test.mjs
// 只使用 os.tmpdir 下的临时目录，测试结束清理；不写任何正式数据/历史。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import { safeName, uniquePath, assertFile } from '../src/core/files.mjs';
import { expandInputs, scanDir } from '../src/core/inputs.mjs';
import {
  zipPack, zipUnpack, zipPackMemoryWarning,
  ZIP_PACK_MEMORY_WARN_BYTES, UNZIP_MAX_TOTAL_BYTES, UNZIP_MAX_RATIO,
} from '../src/core/file-more.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-audit5-boundaries-'));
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
async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}
// 无权限用例只在 POSIX 非 root 下有效（Windows 的 chmod 语义不同，root 可无视权限位）。
const CAN_TEST_PERM = process.platform !== 'win32'
  && (typeof process.getuid !== 'function' || process.getuid() !== 0);

// ---------------------------------------------------------------------------
// 1. 文件名 / 路径边界
// ---------------------------------------------------------------------------
test('safeName：Windows 保留设备名（大小写、带扩展名、设备名后跟空格/点）全部加前缀，正常名不变', () => {
  const devices = ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM9', 'LPT1', 'LPT9'];
  for (const dev of devices) {
    for (const variant of [dev, dev.toLowerCase(), `${dev}.txt`, `${dev}.tar.gz`, `${dev} .txt`]) {
      const s = safeName(variant);
      assert.ok(s.startsWith('_'), `${variant} 应变安全，实际 ${s}`);
      assert.ok(
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[ .]|$)/i.test(s),
        `${variant} 处理后仍命中保留名：${s}`,
      );
    }
  }
  // 只是前缀相同不是保留名
  assert.equal(safeName('console'), 'console');
  assert.equal(safeName('nullable.txt'), 'nullable.txt');
  assert.equal(safeName('com0.txt'), 'com0.txt');
  // 正常名字（中文、空格、中间点、多扩展名、emoji）不被破坏
  assert.equal(safeName('正常 文件名（中文）'), '正常 文件名（中文）');
  assert.equal(safeName('a.tar.gz'), 'a.tar.gz');
  assert.equal(safeName('a..b.txt'), 'a..b.txt');
  assert.equal(safeName('报告.最终.v2.xlsx'), '报告.最终.v2.xlsx');
  assert.equal(safeName('😀 表情 名字.jpg'), '😀 表情 名字.jpg');
});

test('safeName：去掉末尾的点和空格，控制字符（含 \\t、DEL、C1）清成安全字符', () => {
  assert.equal(safeName('报告 . . '), '报告');
  assert.equal(safeName('report.txt.  '), 'report.txt');
  assert.equal(safeName('name with space.txt'), 'name with space.txt');
  assert.equal(safeName('a\tb'), 'a_b');
  assert.equal(safeName('a\x7fb'), 'a_b');
  assert.equal(safeName('a\u0085b'), 'a_b');
  assert.equal(safeName('a\x00b\nc'), 'a_b_c');
  // 旧行为保持：空/只剩点/全非法 → fallback
  assert.equal(safeName('...'), 'file');
  assert.equal(safeName(''), 'file');
  assert.equal(safeName('', '未命名'), '未命名');
});

test('safeName：超长中文/emoji 按 UTF-8 字节截断（≤150），保留扩展名、不切多字节字符', () => {
  // 中文 + .pdf
  const zh = safeName('长'.repeat(100) + '.pdf');
  assert.ok(zh.endsWith('.pdf'), `扩展名应保留，实际 ${zh}`);
  assert.ok(/^长+\.pdf$/.test(zh), '不应出现替换字符或乱码');
  assert.ok(Buffer.byteLength(zh, 'utf8') <= 150, `字节数应 ≤150，实际 ${Buffer.byteLength(zh, 'utf8')}`);
  assert.ok(Buffer.byteLength(zh.slice(0, -'.pdf'.length), 'utf8') <= 146, '主体 ≤ 150-4 字节');

  // 多扩展名：保留最后一个扩展名 .gz
  const multi = safeName('资'.repeat(100) + '.tar.gz');
  assert.ok(multi.endsWith('.gz'), `多扩展名保留最后扩展名，实际 ${multi}`);
  assert.ok(Buffer.byteLength(multi, 'utf8') <= 150);

  // emoji（4 字节一个）不能被劈开
  const emoji = safeName('😀'.repeat(100) + '.jpg');
  assert.ok(emoji.endsWith('.jpg'));
  assert.ok(/^😀+\.jpg$/u.test(emoji), `emoji 不能截断在字符中间，实际 ${emoji}`);
  assert.ok(Buffer.byteLength(emoji, 'utf8') <= 150);

  // 超长“扩展名”（>16 字节）不单独保留，整体截断到 150 字节
  const longTail = safeName('a'.repeat(130) + '.' + 'b'.repeat(30));
  assert.ok(Buffer.byteLength(longTail, 'utf8') <= 150);
  assert.ok(longTail.startsWith('a'.repeat(130)), '主体不应被砍掉');
});

test('uniquePath：超长文件名冲突仍用 -2/-3，不与截断冲突、可实际创建、不覆盖已有文件', () => {
  const out = tmp('unique-long');
  const base = '长'.repeat(200);
  const p1 = uniquePath(out, base, '.pdf');
  const b1 = path.basename(p1);
  assert.ok(b1.endsWith('.pdf'));
  assert.ok(Buffer.byteLength(b1, 'utf8') <= 150 + 4, '主体 ≤150 字节 + .pdf');
  fs.writeFileSync(p1, 'first');

  const p2 = uniquePath(out, base, '.pdf');
  const b2 = path.basename(p2);
  assert.equal(b2, b1.replace(/\.pdf$/, '-2.pdf'), '冲突后缀 -2 加在主体后、扩展名前');
  assert.ok(Buffer.byteLength(b2, 'utf8') <= 150 + 4 + 2, '加 -2 后仍远低于 255 字节');
  fs.writeFileSync(p2, 'second');

  const p3 = uniquePath(out, base, '.pdf');
  assert.equal(path.basename(p3), b1.replace(/\.pdf$/, '-3.pdf'));
  assert.equal(fs.readFileSync(p1, 'utf8'), 'first', '已有文件不被覆盖');
  assert.equal(fs.readFileSync(p2, 'utf8'), 'second', '-2 文件不被覆盖');

  // 正常名字回归：中间点、多扩展名、emoji 正常
  assert.equal(path.basename(uniquePath(out, '报告.最终', '.pdf')), '报告.最终.pdf');
  assert.equal(path.basename(uniquePath(out, 'a..b', '.txt')), 'a..b.txt');
  assert.equal(path.basename(uniquePath(out, '😀 文件', '.md')), '😀 文件.md');
});

// ---------------------------------------------------------------------------
// 2. ZIP 资源边界
// ---------------------------------------------------------------------------
test('zipPackMemoryWarning（纯函数）：阈值上下、文案含输入总量与条目数', () => {
  assert.equal(ZIP_PACK_MEMORY_WARN_BYTES, 256 * 1024 * 1024, '默认阈值 256 MB');
  // 阈值下（-1 字节）不提示
  assert.equal(zipPackMemoryWarning(ZIP_PACK_MEMORY_WARN_BYTES - 1, 100), '');
  assert.equal(zipPackMemoryWarning(0, 0), '');
  assert.equal(zipPackMemoryWarning(Number.NaN, 3), '');
  assert.equal(zipPackMemoryWarning(-1, 3), '');
  // 正好达到阈值即提示（>=），文案含总量、条目数、内存提示
  const at = zipPackMemoryWarning(ZIP_PACK_MEMORY_WARN_BYTES, 100);
  assert.ok(at.includes('ZIP 打包在内存中完成'), at);
  assert.ok(at.includes('输入合计约 256.0 MB'), at);
  assert.ok(at.includes('100 个文件'), at);
  assert.ok(at.includes('可能占用大量内存'), at);
  // 阈值上（+1 字节）仍提示
  const above = zipPackMemoryWarning(ZIP_PACK_MEMORY_WARN_BYTES + 1, 5);
  assert.ok(above.includes('输入合计约 256.0 MB'));
  assert.ok(above.includes('5 个文件'));
  // 超过 1GB 用 GB 文案，仍保留输入总量
  const gb = zipPackMemoryWarning(2 * 1024 * 1024 * 1024, 1);
  assert.ok(gb.includes('输入合计约 2.00 GB'), gb);
  // 自定义阈值（测试用小阈值）
  assert.equal(zipPackMemoryWarning(1023, 1, 1024), '');
  const custom = zipPackMemoryWarning(1024, 2, 1024);
  assert.ok(custom.includes('输入合计约 1.0 KB') && custom.includes('2 个文件'), custom);
});

test('zipPack：达到内存提示阈值时 warnings 明示输入总量（不拒绝任务，包仍可解）', async () => {
  const base = tmp('zip-mem');
  const outDir = path.join(base, 'out');
  const a = write(path.join(base, 'a.txt'), '12345678'); // 8 B
  const b = write(path.join(base, 'b.txt'), 'abcdefgh'); // 8 B

  // 默认 256MB 阈值：小输入没有内存提示
  const normal = await zipPack([a, b], { outDir, filename: 'normal' });
  assert.equal(normal.ok, true);
  assert.ok(!(normal.warnings || []).some((w) => w.includes('内存中完成')), '小输入不应出现内存提示');

  // 用 opts.memoryWarnBytes 覆盖成 10 字节（避免测试造 256MB）：输入合计 16 字节 → 必须提示
  const r = await zipPack([a, b], { outDir, filename: 'warn', memoryWarnBytes: 10 });
  assert.equal(r.ok, true, '提示不是拒绝：任务照常成功');
  assert.ok(fs.existsSync(r.output), '输出 zip 已写出');
  const w = (r.warnings || []).find((x) => x.includes('内存中完成'));
  assert.ok(w, `应出现内存提示，实际 warnings=${JSON.stringify(r.warnings)}`);
  assert.ok(w.includes('输入合计约 16 B'), w);
  assert.ok(w.includes('2 个文件'), w);
  assert.ok(w.includes('可能占用大量内存'), w);
  const z = await JSZip.loadAsync(fs.readFileSync(r.output));
  assert.equal(await z.file('a.txt').async('string'), '12345678');
  assert.equal(await z.file('b.txt').async('string'), 'abcdefgh');

  // 阈值恰等于输入（8 B）→ 提示；阈值 9 B（高于输入）→ 不提示
  const at = await zipPack([a], { outDir, filename: 'at', memoryWarnBytes: 8 });
  assert.ok((at.warnings || []).some((x) => x.includes('输入合计约 8 B')), JSON.stringify(at.warnings));
  const below = await zipPack([a], { outDir, filename: 'below', memoryWarnBytes: 9 });
  assert.ok(!(below.warnings || []).some((x) => x.includes('内存中完成')));
});

test('zipUnpack：解压总大小上限与压缩比上限仍拒绝（ZIP_BOMB，不写文件）', async () => {
  assert.equal(UNZIP_MAX_TOTAL_BYTES, 1024 * 1024 * 1024);
  assert.equal(UNZIP_MAX_RATIO, 100);
  const base = tmp('zip-limits');
  const out = path.join(base, 'out');

  // 1) 解压总大小：5 字节输入、maxTotalBytes 覆盖为 4 → 预检直接 ZIP_BOMB
  const small = new JSZip();
  small.file('hello.txt', 'hello');
  const smallZip = write(path.join(base, 'small.zip'), await small.generateAsync({ type: 'nodebuffer', compression: 'STORE' }));
  await rejectsCode(zipUnpack([smallZip], { outDir: out, maxTotalBytes: 4 }), 'ZIP_BOMB');
  assert.ok(!fs.existsSync(out) || fs.readdirSync(out).length === 0, '拒绝时不写任何文件');

  // 2) 压缩比：11MB 零字节 deflate 后远小于 1%，未压缩总量 > 10MB 门槛、比例 > 100 倍 → ZIP_BOMB
  const big = new JSZip();
  big.file('zeros.bin', Buffer.alloc(11 * 1024 * 1024));
  const bigBuf = await big.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  assert.ok(bigBuf.length < (11 * 1024 * 1024) / 100, '夹具压缩后应明显小于 1%');
  const bigZip = write(path.join(base, 'big.zip'), bigBuf);
  await rejectsCode(zipUnpack([bigZip], { outDir: out }), 'ZIP_BOMB');
  assert.ok(!fs.existsSync(out) || fs.readdirSync(out).length === 0, '拒绝时不写任何文件');
});

// ---------------------------------------------------------------------------
// 3. 通用输入边界
// ---------------------------------------------------------------------------
test('expandInputs / scanDir：取消（signal / isCancelled）抛 CANCELLED，未取消时正常', async () => {
  const dir = tmp('cancel');
  const f = write(path.join(dir, 'a.png'), 'x');
  const ac = new AbortController();
  ac.abort();
  await rejectsCode(expandInputs([f], true, false, { signal: ac.signal }), 'CANCELLED');
  await rejectsCode(expandInputs([dir], true, false, { isCancelled: () => true }), 'CANCELLED');
  await rejectsCode(scanDir(dir, true, false, { signal: ac.signal }), 'CANCELLED');
  await rejectsCode(scanDir(dir, true, false, { isCancelled: () => true }), 'CANCELLED');
  // 未取消时正常返回、去重行为不变
  const live = new AbortController();
  assert.deepEqual(
    await expandInputs([f, f], true, false, { signal: live.signal, isCancelled: () => false }),
    [path.resolve(f)],
  );
});

test('expandInputs / scanDir：顶层无权限目录抛 FILE_ACCESS（不静默当空目录）；过长路径明确报错', async () => {
  const dir = tmp('perm');
  const tooLong = path.join(dir, 'a'.repeat(300) + '.png');
  const err = await expandInputs([tooLong], true, false).catch((e) => e);
  assert.ok(err instanceof Error, '过长路径必须抛错，不能返回空列表');
  assert.ok(
    err.code === 'FILE_ACCESS' || err.code === 'FILE_NOT_FOUND',
    `过长路径应给明确错误码，实际 ${err.code}（${err.message}）`,
  );

  if (CAN_TEST_PERM) {
    // 用户直接选中的顶层目录无读权限：明确 FILE_ACCESS，而不是“没有找到符合条件的文件”
    const locked = tmp('locked');
    fs.chmodSync(locked, 0o000);
    try {
      await rejectsCode(expandInputs([locked], true, false), 'FILE_ACCESS');
      await rejectsCode(scanDir(locked, true, false), 'FILE_ACCESS');
    } finally {
      fs.chmodSync(locked, 0o755);
    }
    // 父目录不可进入：stat 本身 EACCES → FILE_ACCESS（不误报成文件不存在）
    const parent = tmp('locked-parent');
    const child = write(path.join(parent, 'sub', 'x.txt'), 'x');
    const sub = path.join(parent, 'sub');
    fs.chmodSync(sub, 0o000);
    try {
      await rejectsCode(assertFile(child), 'FILE_ACCESS');
      await rejectsCode(expandInputs([child], false, false, { wantAll: true }), 'FILE_ACCESS');
    } finally {
      fs.chmodSync(sub, 0o755);
    }
  }
});
test('复核修复：Windows 控制台设备名 CONIN$ / CONOUT$ 同样安全处理', () => {
  for (const name of ['CONIN$', 'conin$.txt', 'CONOUT$', 'CONOUT$.tar.gz', 'CONIN$ .txt']) {
    const got = safeName(name);
    assert.ok(got.startsWith('_'), `${name} 应以 _ 前缀避开 Windows 保留设备名，实际：${got}`);
  }
  assert.equal(safeName('console.txt'), 'console.txt');
  assert.equal(safeName('conin.txt'), 'conin.txt');
});
