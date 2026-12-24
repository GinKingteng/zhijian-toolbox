import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  getOfficeSource, officeExecutableIn, downloadVerified, installOfficeComponent, runCommand, OFFICE_VERSION,
} from '../src/core/component-install.mjs';

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
async function withServer(routes, fn) {
  const srv = http.createServer((req, res) => {
    const r = routes[req.url];
    if (!r) { res.writeHead(404); res.end('not found'); return; }
    if (r.partial) { // 慢速分块发送，用于取消测试
      res.writeHead(200, { 'content-length': r.body.length });
      let i = 0;
      const timer = setInterval(() => {
        if (i >= r.body.length) { clearInterval(timer); res.end(); return; }
        res.write(r.body.subarray(i, i + 1024)); i += 1024;
      }, 20);
      req.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(r.status || 200, { 'content-length': r.body.length });
    res.end(r.body);
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try { return await fn(base); } finally { await new Promise((ok) => srv.close(ok)); }
}

test('Office 组件来源：当前平台有官方地址与 SHA-256，未知平台返回 null', () => {
  const mac = getOfficeSource('darwin', 'arm64');
  assert.ok(mac && mac.urls[0].includes(`/${OFFICE_VERSION}/`));
  assert.match(mac.sha256, /^[0-9a-f]{64}$/);
  const win = getOfficeSource('win32', 'x64');
  assert.match(win.sha256, /^[0-9a-f]{64}$/);
  assert.ok(win.file.endsWith('.msi'));
  assert.equal(getOfficeSource('linux', 'x64'), null);
  assert.equal(getOfficeSource('darwin', 'mips'), null);
});

test('已安装组件的路径约定（mac / win）', () => {
  assert.equal(officeExecutableIn('/data/components', 'darwin'), path.join('/data/components', 'LibreOffice.app', 'Contents', 'MacOS', 'soffice'));
  assert.equal(officeExecutableIn('', 'darwin'), '');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-cpath-'));
  try {
    const exe = path.join(d, 'LibreOffice', 'program', 'soffice.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, 'x');
    assert.equal(officeExecutableIn(d, 'win32'), exe);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('downloadVerified：校验通过、进度回调、不留 .part；校验失败删除文件', async () => {
  const body = Buffer.alloc(200 * 1024, 7);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-dl-'));
  try {
    await withServer({
      '/ok.bin': { body },
      '/bad.bin': { body: Buffer.concat([body, Buffer.from([1])]) },
      '/small.bin': { body: body.subarray(0, 100) },
    }, async (base) => {
      const dest = path.join(dir, 'ok.bin');
      const seen = [];
      const r = await downloadVerified([`${base}/404.bin`, `${base}/ok.bin`], dest, {
        sha256: sha(body), size: body.length, onProgress: (e) => seen.push(e.stage),
      });
      assert.equal(r.size, body.length);
      assert.ok(fs.existsSync(dest));
      assert.ok(!fs.existsSync(dest + '.part'));
      assert.ok(seen.includes('verify'));
      // 校验值不对
      const bad = path.join(dir, 'bad.bin');
      await assert.rejects(() => downloadVerified(`${base}/bad.bin`, bad, { sha256: sha(body), size: body.length }), (e) => e.code === 'COMPONENT_DOWNLOAD_CORRUPT');
      assert.ok(!fs.existsSync(bad) && !fs.existsSync(bad + '.part'));
      // 大小不对
      const small = path.join(dir, 'small.bin');
      await assert.rejects(() => downloadVerified(`${base}/small.bin`, small, { sha256: sha(body), size: body.length }), (e) => e.code === 'COMPONENT_DOWNLOAD_CORRUPT');
      assert.ok(!fs.existsSync(small + '.part'));
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('downloadVerified：提前取消不会落盘', async () => {
  const body = Buffer.alloc(2 * 1024 * 1024, 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-dlc-'));
  try {
    await withServer({ '/slow.bin': { body, partial: true } }, async (base) => {
      const ac = new AbortController();
      const dest = path.join(dir, 'slow.bin');
      setTimeout(() => ac.abort(), 120);
      await assert.rejects(() => downloadVerified(`${base}/slow.bin`, dest, { sha256: sha(body), size: body.length, signal: ac.signal }), (e) => e.code === 'COMPONENT_INSTALL_CANCELLED');
      assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + '.part'));
      // 已取消的信号直接失败
      await assert.rejects(() => downloadVerified(`${base}/slow.bin`, dest, { signal: ac.signal }), (e) => e.code === 'COMPONENT_INSTALL_CANCELLED');
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runCommand：成功/非零退出码带错误信息', async () => {
  const ok = await runCommand(process.execPath, ['-e', 'console.log("hi")'], { timeoutMs: 15000 });
  assert.match(ok.stdout, /hi/);
  await assert.rejects(() => runCommand(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(3)'], { timeoutMs: 15000 }), (e) => e.code === 'COMPONENT_INSTALL_FAILED' && /boom/.test(e.message));
});

test('installOfficeComponent：不支持平台直接报错；已装好则直接返回不下载', async () => {
  await assert.rejects(() => installOfficeComponent({ root: '/tmp/x', platform: 'linux', arch: 'x64' }), (e) => e.code === 'COMPONENT_UNSUPPORTED');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zj-comp-'));
  try {
    const exe = path.join(root, 'LibreOffice.app', 'Contents', 'MacOS', 'soffice');
    fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, '#!/bin/sh\n');
    const r = await installOfficeComponent({ root, platform: 'darwin', arch: 'arm64' });
    assert.equal(r.id, 'C2');
    assert.equal(r.path, exe);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
