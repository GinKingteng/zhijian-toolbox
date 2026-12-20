// 纸间 · 匿名统计的离线/错误恢复测试（只连本机临时端口，不访问真实站点）
// 运行：node --test tests/qa-usage.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { createUsage } from '../src/core/usage.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-qa-usage-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;
const freshData = () => { seq += 1; const d = path.join(tmpRoot, `data-${seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 1500) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return true; await sleep(10); }
  return false;
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
async function startServer(port, handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', resolve); });
  return srv;
}
const stopServer = (srv) => new Promise((resolve) => srv.close(() => resolve()));
function makeUsage(dataDir, endpoint, extra = {}) {
  return createUsage({
    dataDir, endpoint, openDelayMs: 1, timeoutMs: 400, version: '0.1.0-beta.2', platform: 'darwin', arch: 'arm64', locale: 'zh-CN', ...extra,
  });
}

test('离线启动：事件留在队列、不消耗当天配额；恢复网络后可立即补报', async () => {
  const port = await freePort();
  const endpoint = `http://127.0.0.1:${port}/usage`;
  const dataDir = freshData();
  const u = makeUsage(dataDir, endpoint);
  u.start();
  assert.equal(await waitFor(() => u.getQueueLength() === 1), true, '离线时 open 事件应进入队列');
  await sleep(200); // 给失败的 fetch 留出结算时间
  assert.equal(u.getQueueLength(), 1, '连接被拒绝后事件不能丢');
  const dailyFile = path.join(dataDir, 'usage', 'daily.json');
  const dailyAfterOffline = fs.existsSync(dailyFile) ? JSON.parse(fs.readFileSync(dailyFile, 'utf8')) : null;
  assert.ok(!dailyAfterOffline || dailyAfterOffline.count === 0, `离线失败不应消耗当天配额，实际 ${JSON.stringify(dailyAfterOffline)}`);

  // 网络恢复：同一端口起一个假服务器
  const requests = [];
  const srv = await startServer(port, (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ url: req.url, method: req.method, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  try {
    await u.flush();
    assert.equal(requests.length, 1);
    assert.equal(u.getQueueLength(), 0);
    assert.equal(JSON.parse(fs.readFileSync(dailyFile, 'utf8')).count, 1, '真正送达才算一次配额');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/usage');
    const body = JSON.parse(requests[0].body);
    assert.equal(body.schema, 1);
    assert.equal(body.app, 'zhijian');
    assert.equal(body.version, '0.1.0-beta.2');
    assert.equal(body.platform, 'macos');
    assert.equal(body.locale, 'zh-CN');
    assert.match(body.install_id, /^[a-f0-9]{32}$/);
    assert.equal(body.events.length, 1);
    assert.equal(body.events[0].type, 'open');
    assert.equal('duration_s' in body.events[0], false);
    // 只含白名单字段：不含任何文件名/路径信息
    for (const forbidden of ['fileName', 'filename', 'filePath', 'file_path', 'path', 'dataDir', '.pdf', '.jpg', tmpRoot]) {
      assert.equal(requests[0].body.includes(forbidden), false, `上报内容不应包含 ${forbidden}`);
    }
    const allowedTop = ['schema', 'app', 'install_id', 'version', 'platform', 'arch', 'os_version', 'locale', 'channel', 'tz_offset', 'events'];
    assert.deepEqual(Object.keys(body).sort(), [...allowedTop].sort());
    const allowedEvent = ['eid', 'type', 't', 'version', 'session'];
    for (const ev of body.events) assert.deepEqual(Object.keys(ev).sort(), [...allowedEvent].sort());

    // 退出：stop 只入队，flush 后送达 exit + duration_s
    u.stop();
    assert.equal(u.getQueueLength(), 1);
    await u.flush();
    assert.equal(requests.length, 2);
    assert.equal(u.getQueueLength(), 0);
    assert.equal(JSON.parse(fs.readFileSync(dailyFile, 'utf8')).count, 2);
    const exitBody = JSON.parse(requests[1].body);
    assert.equal(exitBody.events.length, 1);
    assert.equal(exitBody.events[0].type, 'exit');
    assert.equal(typeof exitBody.events[0].duration_s, 'number');
    assert.ok(exitBody.events[0].duration_s >= 0 && exitBody.events[0].duration_s <= 86400);
    assert.deepEqual(Object.keys(exitBody.events[0]).sort(), [...allowedEvent, 'duration_s'].sort());
  } finally {
    await stopServer(srv);
  }
});

test('并发 flush 同一时刻只发一批（open/flush/quit 不重复上报）', async () => {
  const port = await freePort();
  const dataDir = freshData();
  const requests = [];
  const srv = await startServer(port, (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push(body);
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }, 120);
    });
  });
  const u = makeUsage(dataDir, `http://127.0.0.1:${port}/usage`);
  try {
    u.start();
    assert.equal(await waitFor(() => requests.length === 1 && u.getQueueLength() === 0), true);
    await sleep(160); // 等第一次请求彻底完成
    requests.length = 0;
    u.stop();
    await Promise.all([u.flush(), u.flush(), u.flush()]);
    assert.equal(requests.length, 1, '并发调用三次 flush 只能发出一个请求');
    assert.equal(JSON.parse(requests[0]).events[0].type, 'exit');
    assert.equal(u.getQueueLength(), 0);
  } finally {
    await stopServer(srv);
  }
});

test('响应分类：4xx（非 429）丢弃该批、429/5xx 保留重试、200 清理队列', async () => {
  const port = await freePort();
  let status = 200;
  let hits = 0;
  const srv = await startServer(port, (req, res) => {
    req.resume();
    req.on('end', () => {
      hits += 1;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  const endpoint = `http://127.0.0.1:${port}/usage`;
  try {
    // 400：重试无意义 → 丢弃，不保留
    status = 400;
    let dataDir = freshData();
    let u = makeUsage(dataDir, endpoint);
    u.start();
    await waitFor(() => hits === 1);
    await sleep(50);
    assert.equal(u.getQueueLength(), 0, '400 后队列应被丢弃');
    u.stop(); await u.flush();
    assert.equal(u.getQueueLength(), 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'daily.json'), 'utf8')).count, 2);

    // 500：保留重试
    status = 500;
    dataDir = freshData();
    u = makeUsage(dataDir, endpoint);
    u.start();
    await waitFor(() => hits === 3);
    await sleep(50);
    assert.equal(u.getQueueLength(), 1, '5xx 后 open 事件应保留');
    // 429：同样保留
    status = 429;
    await u.flush();
    assert.equal(u.getQueueLength(), 1, '429 后应保留');
    u.stop();
    await u.flush();
    assert.equal(u.getQueueLength(), 2, 'exit 也保留');
    // 恢复 200 → 整批清理
    status = 200;
    await u.flush();
    assert.equal(u.getQueueLength(), 0, '200 后队列应清空');
  } finally {
    await stopServer(srv);
  }
});

test('当天已达上报上限（20 次）后不再发请求，事件继续排队；跨天重置', async () => {
  const port = await freePort();
  let hits = 0;
  const srv = await startServer(port, (req, res) => { req.resume(); req.on('end', () => { hits += 1; res.writeHead(200); res.end('{}'); }); });
  try {
    let dataDir = freshData();
    fs.mkdirSync(path.join(dataDir, 'usage'), { recursive: true });
    const today = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(dataDir, 'usage', 'daily.json'), JSON.stringify({ date: today, count: 20 }));
    let u = makeUsage(dataDir, `http://127.0.0.1:${port}/usage`);
    u.start();
    assert.equal(await waitFor(() => u.getQueueLength() === 1), true);
    await sleep(80);
    assert.equal(hits, 0, '达到上限后不应发请求');
    await u.flush();
    assert.equal(hits, 0);
    assert.equal(u.getQueueLength(), 1);
    u.stop();

    // 昨天的计数不限制今天
    dataDir = freshData();
    fs.mkdirSync(path.join(dataDir, 'usage'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'usage', 'daily.json'), JSON.stringify({ date: '2000-01-01', count: 20 }));
    u = makeUsage(dataDir, `http://127.0.0.1:${port}/usage`);
    u.start();
    assert.equal(await waitFor(() => hits === 1), true, '跨天后应重新允许上报');
    await sleep(50);
    assert.equal(u.getQueueLength(), 0);
    const d = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'daily.json'), 'utf8'));
    assert.equal(d.date, today);
    assert.equal(d.count, 1);
  } finally {
    await stopServer(srv);
  }
});

test('禁用统计：不生成队列、不发任何请求；停止后再 flush 也是空操作', async () => {
  const port = await freePort();
  let hits = 0;
  const srv = await startServer(port, (req, res) => { hits += 1; req.resume(); res.end('{}'); });
  try {
    const dataDir = freshData();
    const u = makeUsage(dataDir, `http://127.0.0.1:${port}/usage`, { disabled: true });
    u.start();
    await sleep(30);
    u.stop();
    await u.flush();
    await sleep(30);
    assert.equal(hits, 0);
    assert.equal(u.getQueueLength(), 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'usage', 'queue.json')), false);
  } finally {
    await stopServer(srv);
  }
});

test('损坏的队列/每日计数文件不会阻塞启动与上报', async () => {
  const port = await freePort();
  const bodies = [];
  const srv = await startServer(port, (req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => { bodies.push(JSON.parse(b)); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); });
  });
  try {
    const dataDir = freshData();
    fs.mkdirSync(path.join(dataDir, 'usage'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'usage', 'queue.json'), '{broken');
    fs.writeFileSync(path.join(dataDir, 'usage', 'daily.json'), 'not json');
    fs.writeFileSync(path.join(dataDir, 'usage', 'install-id.json'), '{"install_id":"zzz"}'); // 非法 id → 重新生成
    const u = makeUsage(dataDir, `http://127.0.0.1:${port}/usage`);
    u.start();
    assert.equal(await waitFor(() => bodies.length === 1), true);
    await sleep(50);
    assert.equal(bodies[0].events.length, 1);
    assert.equal(bodies[0].events[0].type, 'open');
    assert.match(bodies[0].install_id, /^[a-f0-9]{32}$/);
    assert.equal(u.getQueueLength(), 0);
    u.stop();
  } finally {
    await stopServer(srv);
  }
});
