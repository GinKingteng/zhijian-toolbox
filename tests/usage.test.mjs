// 匿名使用统计 v2（schema 2）：生命周期、持久化、逐事件回执、429/退避、旧服务端兼容、开关。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsage, USAGE_SCHEMA } from '../src/core/usage.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-usage-'));
test.after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} });
let seq = 0;
const fresh = () => { const d = path.join(ROOT, `d${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 3000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return true;
    await sleep(10);
  }
  throw new Error('waitFor timeout: ' + label);
}
const SUPPORTED = ['launch', 'active_start', 'heartbeat', 'active_end', 'exit', 'action'];
const acceptAll = (payload) => ({
  status: 200,
  body: { ok: true, schema: 2, results: (payload.events || []).map((e) => ({ eid: e.eid, status: 'accepted' })), supported_events: SUPPORTED },
});

async function withServer(respond) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(body); } catch {}
      const idx = requests.length;
      requests.push(payload);
      const spec = respond ? respond(payload, idx) : undefined;
      if (spec && spec.hang) return; // 不回包，模拟挂起
      const out = spec || acceptAll(payload);
      res.writeHead(out.status || 200, { 'Content-Type': 'application/json', ...(out.headers || {}) });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/qingtengfang/api/usage.php`;
  return {
    url, requests,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  };
}

function allEvents(requests) {
  return requests.filter(Boolean).flatMap((p) => p.events || []);
}

test('v2 生命周期：launch → active_start → heartbeat(单调累计) → active_end(hidden) → action → exit', async () => {
  const dataDir = fresh();
  const queueFile = path.join(dataDir, 'usage', 'queue.json');
  let queueFilePresentAtSend = false;
  const srv = await withServer((payload, idx) => {
    // 先入队保存，后发送：请求到达时磁盘队列里已经有本批事件
    try {
      const disk = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      const diskIds = new Set((disk.events || []).map((e) => e.eid));
      if ((payload.events || []).every((e) => diskIds.has(e.eid))) queueFilePresentAtSend = true;
    } catch {}
    return acceptAll(payload);
  });
  let mono = 100000;
  let wall = 1700000000000;
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', locale: 'zh-CN',
    endpoint: srv.url, test: true, flushDelayMs: 5, heartbeatMs: 60, timeoutMs: 2000,
    monotonicNow: () => mono, nowMs: () => wall, uptimeSec: () => 321,
  });
  usage.start();
  usage.start(); // 二次 start 不重复入队 launch
  const installId = usage.getInstallId();
  assert.match(installId, /^[a-f0-9]{32}$/);
  assert.equal(usage.activeStart('foreground'), true);
  assert.equal(usage.activeStart('visible'), false); // 已有活跃区间
  await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'active_start'), 3000, 'active_start sent');

  // 墙钟回拨 1 小时不影响活跃时长（单调时钟）
  wall -= 3600 * 1000;
  mono = 100000 + 45000;
  await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'heartbeat' && e.seq === 1), 3000, 'hb1');
  mono = 100000 + 90000;
  await waitFor(() => allEvents(srv.requests).some((e) => e.type === 'heartbeat' && e.seq === 2), 3000, 'hb2');
  mono = 100000 + 95000;
  assert.equal(usage.activeEnd('hidden'), true);
  assert.equal(usage.activeEnd('hidden'), false); // 已结束

  // action 白名单与 props 清洗：路径类内容被丢弃
  assert.equal(usage.action('delete_everything', { ok: true }), null);
  const act = usage.action('run_tool', { tool: 'pdf-merge', ok: true, file: '/Users/me/secret.pdf', content: 'secret file body', weird: 'a b c' });
  assert.ok(act);
  assert.ok(usage.action('save_result', { tool: 'html-edit', ok: true }));
  assert.ok(usage.activeStart('foreground'));
  await usage.shutdown({ reason: 'quit', timeoutMs: 2000 });
  await sleep(80);

  const events = allEvents(srv.requests);
  const types = events.map((e) => e.type);
  assert.ok(queueFilePresentAtSend, '发送前事件已落盘');
  assert.ok(types.includes('launch'));
  assert.ok(!types.includes('open'), '不再发送 v1 open');
  assert.equal(events.filter((e) => e.type === 'launch').length, 1, '每次启动只发一次 launch');
  assert.equal(events.filter((e) => e.type === 'exit').length, 1, 'exit 只发一次');
  const as = events.find((e) => e.type === 'active_start');
  assert.equal(as.reason, 'foreground');
  assert.equal(as.aid.length, 16);
  const hbs = events.filter((e) => e.type === 'heartbeat');
  assert.ok(hbs.length >= 2);
  assert.equal(hbs[0].seq, 1);
  assert.equal(hbs[0].active_s, 45);
  assert.equal(hbs[1].seq, 2);
  assert.equal(hbs[1].active_s, 90);
  assert.equal(hbs[1].aid, as.aid);
  const ae = events.filter((e) => e.type === 'active_end');
  assert.equal(ae[0].reason, 'hidden');
  assert.equal(ae[0].active_s, 95);
  // 隐藏只结束活跃，不产生 exit：exit 发生在最后一次 active（shutdown）之后，且 active_end(quit) + exit 存在
  const quitEnd = ae.find((e) => e.reason === 'quit');
  assert.ok(quitEnd, '退出前结束活跃区间');
  const exit = events.find((e) => e.type === 'exit');
  assert.equal(exit.uptime_s, 321);
  assert.equal(exit.duration_s, 321);
  assert.equal(exit.reason, 'quit');
  assert.equal(exit.version, '1.1.0');
  const actEv = events.find((e) => e.type === 'action' && e.action === 'run_tool');
  assert.deepEqual(actEv.props, { tool: 'pdf-merge', ok: true });
  const saveEv = events.find((e) => e.type === 'action' && e.action === 'save_result');
  assert.ok(saveEv);
  assert.equal('duration_s' in as, false);

  // 请求公共字段
  const payload = srv.requests[0];
  assert.equal(USAGE_SCHEMA, 2);
  assert.equal(payload.schema, 2);
  assert.equal(payload.app, 'zhijian');
  assert.equal(payload.version, '1.1.0');
  assert.equal(payload.platform, 'macos');
  assert.equal(payload.arch, 'arm64');
  assert.equal(payload.locale, 'zh-CN');
  assert.equal(payload.channel, 'zhijian-mac');
  assert.equal(typeof payload.tz_offset, 'number');
  assert.match(payload.install_id, /^[a-f0-9]{32}$/);
  for (const e of events) {
    assert.match(e.eid, /^[a-f0-9]{32}$/);
    assert.match(e.session, /^[a-f0-9]{16}$/);
    assert.ok(Number.isInteger(e.t) && e.t > 1600000000);
  }
  const allIds = events.map((e) => e.eid);
  assert.equal(new Set(allIds).size, allIds.length, 'eid 互不重复');
  // 任何事件都不含文件名/路径/正文
  const raw = JSON.stringify(srv.requests);
  assert.ok(!raw.includes('/Users/me'), '不含路径');
  assert.ok(!raw.includes('secret file body'), '不含文件内容');
  assert.ok(!raw.includes('secret.pdf'), '不含文件名');
  assert.equal(usage.getQueueLength(), 0);
  await srv.close();
});

test('先入队持久化：发送失败后队列保留，新实例补发（原 t/eid 不变、install_id 不变）', async () => {
  const dataDir = fresh();
  // 一个确定关闭的端口
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const deadPort = probe.address().port;
  await new Promise((r) => probe.close(r));
  const wall = 1700000500000;
  const a = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: `http://127.0.0.1:${deadPort}/usage`,
    test: true, flushDelayMs: 5, heartbeatMs: 60000, timeoutMs: 500, backoffBaseMs: 30, backoffMaxMs: 60,
    nowMs: () => wall, monotonicNow: () => 0, uptimeSec: () => 42,
  });
  a.start();
  a.activeStart('foreground');
  a.action('run_tool', { tool: 'image-compress', ok: true });
  a.activeEnd('window_closed');
  const idA = a.getInstallId();
  await a.shutdown({ reason: 'quit', timeoutMs: 400 });
  await sleep(120);
  const queueFile = path.join(dataDir, 'usage', 'queue.json');
  const disk = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  const diskTypes = disk.events.map((e) => e.type);
  for (const ty of ['launch', 'active_start', 'action', 'active_end', 'exit']) assert.ok(diskTypes.includes(ty), `队列含 ${ty}`);
  const originalT = Object.fromEntries(disk.events.map((e) => [e.type, e.t]));
  const originalEid = Object.fromEntries(disk.events.map((e) => [e.type, e.eid]));

  // 新实例（模拟下次启动）：离线队列被加载并补发
  const srv = await withServer();
  const b = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 5, heartbeatMs: 60000, timeoutMs: 2000, nowMs: () => wall + 60000, monotonicNow: () => 0,
  });
  assert.equal(b.getInstallId(), idA, '同一安装 install_id 不变');
  assert.ok(b.getQueueLength() >= 5);
  await b.flush();
  await sleep(50);
  const events = allEvents(srv.requests);
  for (const ty of ['launch', 'active_start', 'action', 'active_end', 'exit']) {
    const e = events.find((x) => x.type === ty);
    assert.ok(e, `补发 ${ty}`);
    assert.equal(e.eid, originalEid[ty], `${ty} eid 不变`);
    assert.equal(e.t, originalT[ty], `${ty} 原时间戳不变（冻结 schema）`);
  }
  assert.equal(events.find((x) => x.type === 'exit').duration_s, 42);
  assert.equal(b.getQueueLength(), 0);
  assert.equal(JSON.parse(fs.readFileSync(queueFile, 'utf8')).events.length, 0);
  await srv.close();
});

test('逐事件回执：accepted/duplicate 删除，rejected 记录日志并删除；缺失回执的保留重试', async () => {
  const srv = await withServer((payload, idx) => {
    const evs = payload.events;
    if (idx === 0) {
      return {
        status: 200,
        body: {
          ok: true, schema: 2,
          results: [
            { eid: evs[0].eid, status: 'accepted' },
            { eid: evs[1].eid, status: 'duplicate' },
            { eid: evs[2].eid, status: 'rejected', reason: 'bad_event' },
          ],
          supported_events: SUPPORTED,
        },
      };
    }
    return acceptAll(payload);
  });
  const logs = [];
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, log: (m) => logs.push(m), heartbeatMs: 60000,
  });
  usage.start();
  usage.activeStart('open');
  usage.activeEnd('other');
  assert.equal(usage.getQueueLength(), 3);
  await usage.flush(); // 一批 3 条，全部有回执
  await sleep(30);
  assert.equal(srv.requests.length, 1);
  assert.equal(usage.getQueueLength(), 0);
  const types = srv.requests[0].events.map((e) => e.type);
  assert.deepEqual(types, ['launch', 'active_start', 'active_end']);
  assert.ok(logs.some((m) => m.includes('rejected') && m.includes('bad_event')), 'rejected 记录日志');
  assert.equal(logs.some((m) => m.includes('network failed')), false);
  await usage.shutdown({ timeoutMs: 200 });
  await srv.close();
});

test('回执缺失：已确认的删除、缺失的保留并退避重试，不丢事件', async () => {
  let mode = 'miss';
  const srv = await withServer((payload, idx) => {
    const evs = payload.events;
    if (mode === 'miss') {
      // 第一轮只确认第一条，其余缺回执；之后轮次不回执
      return {
        status: 200,
        body: { ok: true, schema: 2, results: idx === 0 ? [{ eid: evs[0].eid, status: 'accepted' }] : [], supported_events: SUPPORTED },
      };
    }
    return acceptAll(payload);
  });
  const dataDir = fresh();
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, backoffBaseMs: 80, backoffMaxMs: 160, heartbeatMs: 60000,
  });
  usage.start();
  try {
    usage.activeStart('foreground');
    usage.activeEnd('hidden');
    assert.equal(usage.getQueueLength(), 3);
    await usage.flush();
    await sleep(20);
    // 第一轮确认 launch；第二轮（剩下 2 条）无回执 → 退避
    assert.equal(srv.requests.length, 2);
    assert.equal(usage.getQueueLength(), 2);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'queue.json'), 'utf8'));
    assert.deepEqual(disk.events.map((e) => e.type).sort(), ['active_end', 'active_start']);
    mode = 'ok';
    await waitFor(() => usage.getQueueLength() === 0, 6000, 'backoff retry delivered');
    assert.equal(srv.requests.length, 3);
    await usage.shutdown({ timeoutMs: 300 });
    await srv.close();
  } finally {
    try { await usage.shutdown({ timeoutMs: 200 }); } catch {}
    try { await srv.close(); } catch {}
  }
});

test('429 Retry-After：等待指定秒数后自动重试，期间不重复请求', async () => {
  const srv = await withServer((payload, idx) => {
    if (idx === 0) return { status: 429, headers: { 'Retry-After': '0.25' }, body: { ok: false } };
    return acceptAll(payload);
  });
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, heartbeatMs: 60000,
  });
  usage.start();
  try {
    const t0 = Date.now();
    await usage.flush();
    assert.equal(srv.requests.length, 1);
    assert.equal(usage.getQueueLength(), 1, '429 不删事件');
    await sleep(60);
    assert.equal(srv.requests.length, 1, 'Retry-After 期间未立即重试');
    await waitFor(() => usage.getQueueLength() === 0, 6000, 'retry after Retry-After');
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 200, `等待了 Retry-After（实际 ${elapsed}ms）`);
    assert.equal(srv.requests.length, 2);
    await usage.shutdown({ timeoutMs: 200 });
    await srv.close();
  } finally {
    try { await usage.shutdown({ timeoutMs: 200 }); } catch {}
    try { await srv.close(); } catch {}
  }
});

test('5xx 退避重试（无 Retry-After）：推迟重试并最终送达', async () => {
  const srv = await withServer((payload, idx) => {
    if (idx < 2) return { status: 503, body: { ok: false } };
    return acceptAll(payload);
  });
  const usage = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, backoffBaseMs: 60, backoffMaxMs: 120, heartbeatMs: 60000,
  });
  usage.start();
  try {
    await usage.flush();
    assert.equal(usage.getQueueLength(), 1);
    await sleep(30);
    assert.equal(srv.requests.length, 1, '退避期间不立即重发');
    await waitFor(() => usage.getQueueLength() === 0, 6000, 'backoff succeeds');
    assert.equal(srv.requests.length, 3);
    await usage.shutdown({ timeoutMs: 200 });
    await srv.close();
  } finally {
    try { await usage.shutdown({ timeoutMs: 200 }); } catch {}
    try { await srv.close(); } catch {}
  }
});

test('旧服务端兼容：无 results 时整批删除；404 静默停发不报错；supported_events 剔除不支持类型', async () => {
  // 1) 旧服务端 200 + {ok:true,received:N}（无 results / supported_events）
  const legacy = await withServer(() => ({ status: 200, body: { ok: true, received: 1 } }));
  const logs = [];
  const u1 = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: legacy.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, log: (m) => logs.push(m),
  });
  u1.start();
  u1.activeStart('foreground');
  u1.activeEnd('hidden');
  await u1.flush();
  assert.equal(legacy.requests.length, 1);
  assert.equal(u1.getQueueLength(), 0, '旧服务端整批视为已收');
  assert.equal(logs.some((m) => /fail|error/i.test(m)), false);
  await u1.shutdown({ timeoutMs: 200 });
  // shutdown 又发一次（exit），旧服务端仍 ok
  assert.ok(legacy.requests.length >= 2);
  assert.equal(u1.getQueueLength(), 0);
  await legacy.close();

  // 2) 404：静默停发
  const nf = await withServer(() => ({ status: 404, body: 'not found' }));
  const logs404 = [];
  const u2 = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: nf.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, log: (m) => logs404.push(m),
  });
  u2.start();
  await u2.flush();
  assert.equal(nf.requests.length, 1);
  await u2.flush();
  u2.action('run_tool', { tool: 'pdf-merge', ok: true });
  await sleep(40);
  assert.equal(nf.requests.length, 1, '404 后不再发请求');
  assert.ok(logs404.some((m) => m.includes('404')), '记录了静默停用');
  await u2.shutdown({ timeoutMs: 100 });
  assert.equal(nf.requests.length, 1);
  await nf.close();

  // 3) supported_events 不含 heartbeat：不支持的入队时即跳过，且存量被丢弃
  let supported = ['launch', 'active_start', 'active_end', 'exit', 'action'];
  const lim = await withServer((payload) => ({ status: 200, body: { ok: true, schema: 2, results: (payload.events || []).map((e) => ({ eid: e.eid, status: 'accepted' })), supported_events: supported } }));
  const u3 = createUsage({
    dataDir: fresh(), version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: lim.url,
    test: true, flushDelayMs: 5, timeoutMs: 2000, heartbeatMs: 20, monotonicNow: () => Date.now(),
  });
  u3.start();
  u3.activeStart('foreground');
  await waitFor(() => u3.getQueueLength() === 0, 2000, 'initial accepted');
  await sleep(60); // 心跳周期已过，但服务端不支持 heartbeat
  const sentTypes = allEvents(lim.requests).map((e) => e.type);
  assert.ok(sentTypes.includes('launch'));
  assert.ok(!sentTypes.includes('heartbeat'), '不支持的类型不再入队发送');
  u3.activeEnd('hidden');
  await waitFor(() => u3.getQueueLength() === 0, 2000, 'active_end accepted');
  await u3.shutdown({ timeoutMs: 200 });
  await lim.close();
});

test('设置开关：关闭即停采集、清空队列并删除 install_id；重开生成新 install_id 且不发送关闭期间的任何请求', async () => {
  const srv = await withServer();
  const dataDir = fresh();
  const queueFile = path.join(dataDir, 'usage', 'queue.json');
  const installFile = path.join(dataDir, 'usage', 'install-id.json');
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 2000, heartbeatMs: 30, monotonicNow: () => Date.now(),
  });
  usage.start();
  usage.activeStart('foreground');
  const oldId = usage.getInstallId();
  assert.ok(usage.getQueueLength() >= 2);
  assert.ok(fs.existsSync(queueFile));

  assert.equal(usage.setEnabled(false), false);
  assert.equal(usage.isEnabled(), false);
  assert.equal(usage.getQueueLength(), 0);
  assert.equal(fs.existsSync(queueFile), false, '关闭后清空队列文件');
  assert.equal(fs.existsSync(installFile), false, '关闭后删除 install_id');
  assert.equal(usage.getInstallId(), '');
  assert.equal(usage.activeStart('foreground'), false);
  assert.equal(usage.action('run_tool', { tool: 'pdf-merge', ok: true }), null);
  await usage.flush();
  await usage.shutdown({ timeoutMs: 100 });
  await sleep(120); // 超过心跳周期，确认关闭后没有新请求
  assert.equal(srv.requests.length, 0, '后端关闭期间客户端不发任何统计请求');

  const before = Date.now();
  assert.equal(usage.setEnabled(true), true);
  assert.ok(usage.getQueueLength() >= 1, '重开后重新入队 launch');
  const newId = usage.getInstallId();
  assert.match(newId, /^[a-f0-9]{32}$/);
  assert.notEqual(newId, oldId, '重新开启生成新的 install_id');
  await usage.flush();
  await sleep(40);
  assert.equal(srv.requests.length, 1);
  assert.equal(srv.requests[0].install_id, newId);
  assert.equal(srv.requests[0].events[0].type, 'launch', '重开后重新发 launch');
  assert.ok(srv.requests[0].events[0].t >= Math.floor(before / 1000) - 1);
  // 关闭后的重开不再复用旧队列/旧 id
  assert.equal(usage.getQueueLength(), 0);
  await srv.close();
});

test('环境变量 ZHIJIAN_USAGE_DISABLED=1：完全不采集、不发请求、不写文件', async () => {
  const srv = await withServer();
  const dataDir = fresh();
  const prev = process.env.ZHIJIAN_USAGE_DISABLED;
  process.env.ZHIJIAN_USAGE_DISABLED = '1';
  try {
    const usage = createUsage({
      dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
      test: true, flushDelayMs: 5, timeoutMs: 500, heartbeatMs: 30, monotonicNow: () => Date.now(),
    });
    assert.equal(usage.isEnabled(), false);
    assert.equal(usage.start(), false);
    assert.equal(usage.activeStart('foreground'), false);
    assert.equal(usage.action('run_tool', { tool: 'pdf-merge', ok: true }), null);
    assert.equal(usage.setEnabled(true), false, '被环境变量强制关闭，无法在运行时开启');
    await usage.flush();
    await usage.shutdown({ timeoutMs: 100 });
    await sleep(60);
    assert.equal(srv.requests.length, 0);
    assert.equal(fs.existsSync(path.join(dataDir, 'usage')), false, '不写任何统计文件');
  } finally {
    if (prev === undefined) delete process.env.ZHIJIAN_USAGE_DISABLED; else process.env.ZHIJIAN_USAGE_DISABLED = prev;
  }
  await srv.close();
});

test('退出尽量 flush：服务端挂起时 shutdown 限时返回，不阻塞退出过长；未确认事件留在磁盘', async () => {
  const srv = await withServer(() => ({ hang: true }));
  const dataDir = fresh();
  const usage = createUsage({
    dataDir, version: '1.1.0', platform: 'darwin', arch: 'arm64', endpoint: srv.url,
    test: true, flushDelayMs: 100000, timeoutMs: 5000, heartbeatMs: 60000,
  });
  usage.start();
  usage.activeStart('foreground');
  usage.activeEnd('hidden');
  const t0 = Date.now();
  await usage.shutdown({ reason: 'quit', timeoutMs: 120 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 80, `shutdown 等待了 flush（实际 ${elapsed}ms）`);
  assert.ok(elapsed < 1500, `shutdown 限时返回，不卡死（实际 ${elapsed}ms）`);
  const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'usage', 'queue.json'), 'utf8'));
  assert.ok(disk.events.some((e) => e.type === 'exit'), 'exit 已先入队保存');
  await srv.close();
});
