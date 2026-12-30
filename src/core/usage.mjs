// 指间轻转 · 匿名使用统计 v2（schema 2，见 青藤坊-使用统计v2规范.md）。
// 仅上报白名单字段：生命周期（launch/active_start/heartbeat/active_end/exit）与白名单 action；
// 绝不上传文件名、文件路径或文件内容。设置关闭后立即停止采集、清空队列并重置 install_id。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';


// 跨应用共享的匿名设备 ID（随机 32 位 hex；只用于把同一台电脑上的多个应用归并为一台设备/用户）。
// 不读取任何硬件信息；文件位于用户目录，首次上报时生成，应用开关关闭时不会创建或发送。
function _sharedDeviceId() {
  try {
    const base = process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', 'QingTengFang')
      : process.platform === 'win32'
        ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'QingTengFang')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'QingTengFang');
    const file = path.join(base, 'device-id');
    try {
      const cur = fs.readFileSync(file, 'utf8').trim();
      if (/^[a-f0-9]{32}$/.test(cur)) return cur;
    } catch {}
    fs.mkdirSync(base, { recursive: true });
    const id = randomBytes(16).toString('hex');
    const tmp = file + '.' + process.pid + '.' + randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, id, { mode: 0o600 });
    try { fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch {} }
    const cur = fs.readFileSync(file, 'utf8').trim();
    return /^[a-f0-9]{32}$/.test(cur) ? cur : id;
  } catch { return ''; }
}

export const USAGE_ENDPOINT = 'https://www.jianqingteng.com/qingtengfang/api/usage.php';
export const USAGE_SCHEMA = 2;

const TTL_MS = 14 * 24 * 3600 * 1000; // 离线补发窗口 14 天（规范 7–14 天）
const QUEUE_MAX = 200;
const BATCH_MAX = 100;
const PAYLOAD_MAX_BYTES = 65536;
const HEARTBEAT_DEFAULT_MS = 45000; // 规范 30–60s
const MAX_ACTIVE_S = 86400;
const MAX_UPTIME_S = 30 * 86400;
const DEFAULT_ACTIONS = ['run_tool', 'save_result'];

const EVENT_TYPES = new Set(['launch', 'active_start', 'heartbeat', 'active_end', 'exit', 'action']);
const START_REASONS = new Set(['open', 'foreground', 'visible']);
const END_REASONS = new Set(['idle', 'hidden', 'minimized', 'window_closed', 'suspend', 'lock', 'quit', 'logout', 'page_hidden', 'other']);
const ACTION_RE = /^[a-z0-9_.-]{1,32}$/;
const SESSION_RE = /^[a-f0-9]{12,32}$/;
const AID_RE = /^[a-f0-9]{12,32}$/;
const EID_RE = /^[a-f0-9]{16,64}$/;
const INSTALL_RE = /^[a-f0-9]{16,64}$/;
const PROP_KEY_RE = /^[a-z][a-z0-9_]{0,23}$/;
const PROP_STR_RE = /^[a-zA-Z0-9_.:-]{1,32}$/;

const randHex = (n) => randomBytes(n).toString('hex');

function normPlatform(p) {
  return p === 'win32' ? 'windows' : p === 'darwin' ? 'macos' : String(p || 'linux');
}

function normLocale(locale) {
  return String(locale || '').toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}

const clampActive = (v) => {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(MAX_ACTIVE_S, n));
};

/** props：仅扁平字典、只保留 string(短枚举)/number(有限)/bool，总 JSON ≤ 512 字节；字符串不允许路径分隔符。 */
function sanitizeProps(props) {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const out = {};
  for (const k of Object.keys(props)) {
    if (Object.keys(out).length >= 12) break;
    if (!PROP_KEY_RE.test(k)) continue;
    const v = props[k];
    if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string' && PROP_STR_RE.test(v)) out[k] = v;
  }
  if (!Object.keys(out).length) return null;
  const json = JSON.stringify(out);
  if (Buffer.byteLength(json, 'utf8') > 512) return null;
  return out;
}

function parseRetryAfter(header, nowMs) {
  if (header === null || header === undefined) return null;
  const s = String(header).trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Math.min(Math.max(0, Number(s) * 1000), 24 * 3600 * 1000);
  const ts = Date.parse(s);
  if (Number.isFinite(ts)) return Math.min(Math.max(0, ts - nowMs), 24 * 3600 * 1000);
  return null;
}

export function createUsage(opts = {}) {
  const dataDir = opts.dataDir;
  const test = opts.test === true || process.env.ZHIJIAN_USAGE_TEST === '1';
  const forcedDisabled = opts.disabled === true || process.env.ZHIJIAN_USAGE_DISABLED === '1';
  let enabled = !forcedDisabled && opts.enabled !== false;
  const noNetwork = test && opts.noNetwork === true;
  const endpoint = opts.endpoint || process.env.ZHIJIAN_USAGE_ENDPOINT || USAGE_ENDPOINT;
  const version = String(opts.version || '');
  const platform = normPlatform(opts.platform || process.platform);
  const arch = opts.arch || process.arch;
  const channel = opts.channel || (platform === 'windows' ? 'zhijian-win' : 'zhijian-mac');
  const osVersion = String(opts.osVersion || os.release());
  const tzOffset = Number.isFinite(opts.tzOffset) ? opts.tzOffset : -new Date().getTimezoneOffset();
  const usageDir = path.join(dataDir, 'usage');
  const installFile = path.join(usageDir, 'install-id.json');
  const queueFile = path.join(usageDir, 'queue.json');
  const legacyDailyFile = path.join(usageDir, 'daily.json');
  const getLocale = () => (opts.getLocale ? opts.getLocale() : (opts.locale || 'zh-CN'));
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 6000;
  const flushDelayMs = Number.isFinite(opts.flushDelayMs)
    ? opts.flushDelayMs
    : (Number.isFinite(opts.openDelayMs) ? opts.openDelayMs : 1200);
  const heartbeatMs = Number.isFinite(opts.heartbeatMs) && opts.heartbeatMs > 0 ? opts.heartbeatMs : HEARTBEAT_DEFAULT_MS;
  const backoffBaseMs = Number.isFinite(opts.backoffBaseMs) ? opts.backoffBaseMs : 30000;
  const backoffMaxMs = Number.isFinite(opts.backoffMaxMs) ? opts.backoffMaxMs : 30 * 60 * 1000;
  const wallNow = typeof opts.nowMs === 'function' ? opts.nowMs : () => Date.now();
  const monoNow = typeof opts.monotonicNow === 'function'
    ? opts.monotonicNow
    : () => Number(process.hrtime.bigint()) / 1e6;
  const uptimeSec = typeof opts.uptimeSec === 'function'
    ? opts.uptimeSec
    : () => Math.floor(process.uptime());
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const actionAllow = new Set(
    (Array.isArray(opts.actions) && opts.actions.length ? opts.actions : DEFAULT_ACTIONS)
      .filter((a) => typeof a === 'string' && ACTION_RE.test(a)),
  );

  let queue = [];
  let installId = '';
  let session = randHex(8); // 16 hex，符合 12–32 hex
  let started = false;
  let launchEnqueued = false;
  let closing = false;
  let exited = false;
  let active = null; // { aid, startMono, seq }
  let hbTimer = null;
  let flushTimer = null;
  let flushingPromise = null;
  let currentAbort = null;
  let retryNotBefore = 0;
  let failures = 0;
  let unsupported = false;
  let supported = null; // 服务端 supported_events 白名单（null = 未知/旧服务端）

  // ---------- 持久化 ----------
  function atomicWrite(file, obj) {
    fs.mkdirSync(usageDir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function ensureInstallId() {
    if (installId) return installId;
    try {
      const j = JSON.parse(fs.readFileSync(installFile, 'utf8'));
      const id = typeof j === 'string' ? j : j && j.install_id;
      if (typeof id === 'string' && INSTALL_RE.test(id)) { installId = id; return id; }
    } catch {}
    installId = randHex(16); // 32 hex
    try { atomicWrite(installFile, { install_id: installId, created_at: new Date(wallNow()).toISOString() }); } catch {}
    return installId;
  }
  function saveQueue() {
    if (!enabled) return;
    try {
      atomicWrite(queueFile, {
        schema: USAGE_SCHEMA,
        events: queue,
        retry_not_before: retryNotBefore > 0 ? retryNotBefore : 0,
        failures,
      });
    } catch (err) {
      log('usage queue save failed: ' + (err && err.message ? err.message : err));
    }
  }
  function validStored(e) {
    if (!e || typeof e !== 'object' || !EVENT_TYPES.has(e.type)) return false;
    if (typeof e.eid !== 'string' || !EID_RE.test(e.eid)) return false;
    if (!Number.isFinite(e.t)) return false;
    if (typeof e.session !== 'string' || !SESSION_RE.test(e.session)) return false;
    if (e.type === 'active_start') return typeof e.aid === 'string' && AID_RE.test(e.aid) && START_REASONS.has(e.reason);
    if (e.type === 'heartbeat') return typeof e.aid === 'string' && AID_RE.test(e.aid) && Number.isFinite(e.seq) && Number.isFinite(e.active_s);
    if (e.type === 'active_end') return typeof e.aid === 'string' && AID_RE.test(e.aid) && Number.isFinite(e.active_s) && END_REASONS.has(e.reason);
    if (e.type === 'exit') return Number.isFinite(e.uptime_s);
    if (e.type === 'action') return typeof e.action === 'string' && ACTION_RE.test(e.action);
    return true; // launch
  }
  function loadQueue() {
    queue = [];
    if (!enabled) return;
    try {
      const j = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.events) ? j.events : []);
      const cutoff = (wallNow() - TTL_MS) / 1000;
      const seen = new Set();
      const out = [];
      for (const e of list) {
        // v1 的 open/exit 旧事件不带 v2 字段，不再补发，避免与 v2 双计数。
        if (!validStored(e)) continue;
        if (Number(e.t) < cutoff) continue;
        if (seen.has(e.eid)) continue;
        seen.add(e.eid);
        out.push(e);
      }
      queue = out.slice(-QUEUE_MAX);
      if (j && !Array.isArray(j)) {
        if (Number.isFinite(j.retry_not_before) && j.retry_not_before > wallNow()) retryNotBefore = j.retry_not_before;
        if (Number.isFinite(j.failures) && j.failures > 0) failures = Math.min(Math.floor(j.failures), 20);
      }
    } catch { queue = []; }
  }

  // ---------- 事件构造 ----------
  function eventPayload(e) {
    const out = {
      eid: e.eid, type: e.type, t: Math.floor(Number(e.t)), version: e.version || version, session: e.session,
    };
    if (e.type === 'active_start') {
      out.aid = e.aid;
      out.reason = START_REASONS.has(e.reason) ? e.reason : 'foreground';
    } else if (e.type === 'heartbeat') {
      out.aid = e.aid;
      out.seq = Math.max(1, Math.floor(Number(e.seq) || 1));
      out.active_s = clampActive(e.active_s);
    } else if (e.type === 'active_end') {
      out.aid = e.aid;
      const seq = Math.floor(Number(e.seq));
      if (Number.isFinite(seq) && seq > 0) out.seq = seq;
      out.active_s = clampActive(e.active_s);
      out.reason = END_REASONS.has(e.reason) ? e.reason : 'other';
    } else if (e.type === 'exit') {
      const up = Math.max(0, Math.min(MAX_UPTIME_S, Math.round(Number(e.uptime_s) || 0)));
      out.uptime_s = up;
      out.duration_s = up; // 兼容旧口径，与 uptime_s 相同
      if (typeof e.reason === 'string' && END_REASONS.has(e.reason)) out.reason = e.reason;
    } else if (e.type === 'action') {
      out.action = e.action;
      const props = sanitizeProps(e.props);
      if (props) out.props = props;
    }
    return out;
  }
  function buildPayload(batch) {
    return {
      schema: USAGE_SCHEMA,
      app: 'zhijian',
      install_id: ensureInstallId(),
      version,
      platform,
      arch,
      os_version: osVersion,
      locale: normLocale(getLocale()),
      channel,
      tz_offset: tzOffset,
      ...(_sharedDeviceId() ? { device_id: _sharedDeviceId() } : {}),
      events: batch.map(eventPayload),
    };
  }
  function pickBatch() {
    let batch = queue.slice(0, BATCH_MAX);
    while (batch.length && Buffer.byteLength(JSON.stringify(buildPayload(batch)), 'utf8') > PAYLOAD_MAX_BYTES) batch.pop();
    return batch;
  }
  function enqueue(type, extra = {}) {
    if (!enabled || exited) return null;
    if (closing && type !== 'exit') return null;
    if (!EVENT_TYPES.has(type)) return null;
    if (supported && !supported.has(type)) return null;
    const e = {
      eid: randHex(16),
      type,
      t: Math.floor(wallNow() / 1000),
      version,
      session,
      ...extra,
    };
    queue.push(e);
    if (queue.length > QUEUE_MAX) queue = queue.slice(-QUEUE_MAX);
    saveQueue(); // 先入队持久化，再发送
    scheduleFlush(flushDelayMs);
    return e;
  }

  // ---------- 发送调度 ----------
  function clearFlushTimer() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  }
  function scheduleFlush(delayMs = 0) {
    if (!enabled || unsupported) return;
    clearFlushTimer();
    const wait = Math.max(Number(delayMs) || 0, retryNotBefore - wallNow(), 0);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush().catch(() => {});
    }, wait);
    if (flushTimer.unref) flushTimer.unref();
  }
  function bumpFailure() {
    failures = Math.min(failures + 1, 20);
    const delay = Math.min(backoffMaxMs, backoffBaseMs * Math.pow(2, Math.min(failures - 1, 10)));
    retryNotBefore = wallNow() + delay;
    saveQueue();
    scheduleFlush(delay);
  }
  function applyResults(batchIds, results) {
    const statusBy = new Map();
    for (const r of results) {
      if (r && typeof r.eid === 'string' && typeof r.status === 'string') statusBy.set(r.eid, r);
    }
    let removed = 0;
    queue = queue.filter((e) => {
      if (!batchIds.has(e.eid)) return true;
      const r = statusBy.get(e.eid);
      if (!r) return true; // 没有回执：保留，下次重试
      if (r.status === 'accepted' || r.status === 'duplicate') { removed += 1; return false; }
      if (r.status === 'rejected') {
        log(`usage event rejected (${e.type}): ${r.reason || 'unknown'}`);
        removed += 1;
        return false;
      }
      return true;
    });
    return removed;
  }
  function dropUnsupportedTypes(supportedList) {
    const set = new Set(supportedList.filter((t) => typeof t === 'string'));
    supported = set;
    const before = queue.length;
    queue = queue.filter((e) => set.has(e.type));
    if (queue.length !== before) log(`usage: server does not support ${before - queue.length} queued event(s), dropped silently`);
  }

  async function sendBatch(batch) {
    const body = JSON.stringify(buildPayload(batch));
    const batchIds = new Set(batch.map((e) => e.eid));
    const ctrl = new AbortController();
    currentAbort = ctrl;
    const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, timeoutMs);
    if (timer.unref) timer.unref();
    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body,
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (currentAbort === ctrl) currentAbort = null;
      if (!enabled) return false;
      log('usage flush network failed: ' + (err && err.message ? err.message : String(err)));
      bumpFailure();
      return false;
    }
    clearTimeout(timer);
    if (currentAbort === ctrl) currentAbort = null;
    if (!enabled) return false;

    const now = wallNow();
    if (res.status === 429) {
      const ra = parseRetryAfter(res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null, now) ?? 60000;
      failures = Math.min(failures + 1, 20);
      retryNotBefore = now + ra;
      saveQueue();
      scheduleFlush(ra);
      log(`usage rate limited (429), retry after ${Math.round(ra / 1000)}s`);
      return false;
    }
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      // 旧服务端没有 usage 接口：静默停用本次进程的统计发送，不打扰用户。
      unsupported = true;
      log(`usage endpoint unavailable (${res.status}), disabled silently`);
      return false;
    }
    let json = null;
    try { json = await res.json(); } catch {}
    if (!enabled) return false;

    if (res.ok) {
      if (!json || typeof json !== 'object') {
        bumpFailure();
        return false;
      }
      let removed = 0;
      if (Array.isArray(json.results)) {
        removed = applyResults(batchIds, json.results);
        if (Array.isArray(json.supported_events)) dropUnsupportedTypes(json.supported_events);
        if (removed <= 0) {
          // 有回执但一条都没删（例如全部缺失）→ 退避后重试，避免空转
          bumpFailure();
          return false;
        }
      } else if (json.ok !== false) {
        // 旧服务端（无 results）：整批视为已收，删除本批
        queue = queue.filter((e) => !batchIds.has(e.eid));
        removed = batch.length;
        if (Array.isArray(json.supported_events)) dropUnsupportedTypes(json.supported_events);
      } else {
        bumpFailure();
        return false;
      }
      failures = 0;
      retryNotBefore = 0;
      saveQueue();
      return removed > 0;
    }

    // 非 2xx：若有逐事件回执则按回执处理
    if (json && Array.isArray(json.results)) {
      const removed = applyResults(batchIds, json.results);
      if (removed > 0) {
        failures = 0;
        retryNotBefore = 0;
        saveQueue();
        return true;
      }
    }
    bumpFailure();
    return false;
  }

  async function runFlush() {
    try {
      let guard = 0;
      while (enabled && !unsupported && queue.length && wallNow() >= retryNotBefore && guard < 25) {
        guard += 1;
        const batch = pickBatch();
        if (!batch.length) break;
        const progressed = await sendBatch(batch);
        if (!progressed) break;
      }
    } finally {
      flushingPromise = null;
      if (enabled && !unsupported && queue.length) scheduleFlush(wallNow() >= retryNotBefore ? 0 : retryNotBefore - wallNow());
    }
  }

  /** 发送队列；单飞（并发调用会等待同一轮完成后再检查是否有新事件），可 await。 */
  async function flush() {
    if (!enabled || noNetwork) return;
    while (flushingPromise) {
      try { await flushingPromise; } catch {}
    }
    if (!enabled || unsupported) return;
    if (!queue.length) return;
    if (wallNow() < retryNotBefore) {
      // 定时器可能比 retryNotBefore 早到几毫秒（setTimeout 的常见抖动）：
      // 这时必须按剩余时间重排，否则这一轮重试会永久停住（只能在下一个 60s 心跳/长延迟时才被叫醒）。
      scheduleFlush(retryNotBefore - wallNow());
      return;
    }
    flushingPromise = runFlush();
    await flushingPromise;
  }

  // ---------- 生命周期 ----------
  function beginLaunch() {
    if (launchEnqueued || !enabled || exited) return;
    launchEnqueued = true;
    enqueue('launch');
  }

  function start() {
    if (started || exited || !enabled) return false;
    started = true;
    ensureInstallId();
    beginLaunch(); // 入队即持久化；成功发送/入队后不重复
    return true;
  }

  function elapsedActiveS() {
    if (!active) return 0;
    return clampActive(Math.floor((monoNow() - active.startMono) / 1000));
  }
  function stopHeartbeat() {
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
  }
  function startHeartbeat() {
    stopHeartbeat();
    hbTimer = setInterval(() => {
      if (!enabled || !active || exited || closing) return;
      active.seq += 1;
      enqueue('heartbeat', { aid: active.aid, seq: active.seq, active_s: elapsedActiveS() });
    }, heartbeatMs);
    if (hbTimer.unref) hbTimer.unref();
  }

  /** 开始一段活跃区间。reason: open | foreground | visible */
  function activeStart(reason = 'foreground') {
    if (!enabled || !started || exited || closing || active) return false;
    const r = START_REASONS.has(reason) ? reason : 'foreground';
    const aid = randHex(8); // 16 hex，符合 12–32 hex
    active = { aid, startMono: monoNow(), seq: 0 };
    enqueue('active_start', { aid, reason: r });
    startHeartbeat();
    return true;
  }

  /** 结束当前活跃区间（不产生 exit）。reason: hidden | minimized | window_closed | suspend | lock | quit | ... */
  function activeEnd(reason = 'other') {
    if (!active || !enabled || exited) return false;
    const r = END_REASONS.has(reason) ? reason : 'other';
    const a = active;
    const activeS = elapsedActiveS();
    const seq = a.seq + 1;
    stopHeartbeat();
    active = null;
    enqueue('active_end', { aid: a.aid, seq, active_s: activeS, reason: r });
    return true;
  }

  /** 白名单 action；props 仅保留短枚举/数字/布尔。 */
  function action(name, props) {
    if (!enabled || !started || exited || closing) return null;
    if (typeof name !== 'string' || !actionAllow.has(name) || !ACTION_RE.test(name)) return null;
    const clean = sanitizeProps(props);
    const extra = { action: name };
    if (clean) extra.props = clean;
    return enqueue('action', extra);
  }

  /** 退出前尽力 flush：入队 active_end(quit) + exit，整体等待不超过 timeoutMs，不阻塞退出过久。 */
  async function shutdown(options = {}) {
    if (!enabled) return;
    const reason = END_REASONS.has(options.reason) ? options.reason : 'quit';
    if (active) activeEnd('quit');
    if (closing) {
      await raceFlush(options.timeoutMs);
      return;
    }
    closing = true;
    clearFlushTimer();
    stopHeartbeat();
    if (!started || exited) return;
    const up = Math.max(0, Math.min(MAX_UPTIME_S, Math.round(Number(uptimeSec()) || 0)));
    enqueue('exit', { uptime_s: up, duration_s: up, reason });
    exited = true;
    clearFlushTimer();
    await raceFlush(options.timeoutMs);
    clearFlushTimer();
    stopHeartbeat();
  }
  function raceFlush(timeoutMsOpt) {
    if (!enabled || noNetwork) return Promise.resolve();
    const ms = Number.isFinite(timeoutMsOpt) ? Math.max(0, timeoutMsOpt) : 1500;
    const p = flush().catch(() => {});
    return Promise.race([
      p,
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
      }),
    ]);
  }
  function stop(options) {
    if (typeof options === 'string') return shutdown({ reason: options });
    return shutdown(options || {});
  }

  // ---------- 开关 ----------
  function setEnabled(next) {
    const want = next !== false && !forcedDisabled;
    if (want === enabled) return enabled;
    if (!want) {
      enabled = false;
      stopHeartbeat();
      clearFlushTimer();
      active = null;
      closing = false;
      queue = [];
      retryNotBefore = 0;
      failures = 0;
      unsupported = false;
      supported = null;
      try { if (currentAbort) currentAbort.abort(); } catch {}
      currentAbort = null;
      installId = '';
      // 关闭即清空队列、删除安装标识（下次开启会生成全新 install_id）
      try { fs.unlinkSync(queueFile); } catch {}
      try { fs.unlinkSync(installFile); } catch {}
      try { fs.unlinkSync(legacyDailyFile); } catch {}
      log('usage disabled: collection stopped, queue cleared, install_id reset');
    } else {
      enabled = true;
      unsupported = false;
      supported = null;
      retryNotBefore = 0;
      failures = 0;
      queue = [];
      installId = '';
      try { fs.unlinkSync(queueFile); } catch {}
      try { fs.unlinkSync(installFile); } catch {}
      session = randHex(8);
      if (started && !exited) {
        launchEnqueued = false;
        beginLaunch();
      }
      log('usage enabled: a new install_id will be generated');
    }
    return enabled;
  }

  loadQueue();

  return {
    start,
    stop,
    shutdown,
    flush,
    setEnabled,
    isEnabled: () => enabled,
    activeStart,
    activeEnd,
    action,
    getQueueLength: () => queue.length,
    getInstallId: () => (enabled ? ensureInstallId() : ''),
  };
}
