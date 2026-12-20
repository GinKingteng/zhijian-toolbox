// 指间轻转 · 匿名使用统计（仅 open / exit 两个事件，白名单字段，绝不上传文件名或路径）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';

export const USAGE_ENDPOINT = 'https://www.jianqingteng.com/qingtengfang/api/usage.php';
const TTL_MS = 30 * 24 * 3600 * 1000;
const DAILY_MAX = 20;
const QUEUE_MAX = 200;

const randHex = (n) => randomBytes(n).toString('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
const dayKey = () => new Date().toISOString().slice(0, 10);

function normPlatform(p) {
  return p === 'win32' ? 'windows' : p === 'darwin' ? 'macos' : String(p || 'linux');
}

function normLocale(locale) {
  return String(locale || '').toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}

export function createUsage(opts) {
  const dataDir = opts.dataDir;
  const test = opts.test === true || process.env.ZHIJIAN_USAGE_TEST === '1';
  const disabled = opts.disabled === true || process.env.ZHIJIAN_USAGE_DISABLED === '1';
  const endpoint = opts.endpoint || process.env.ZHIJIAN_USAGE_ENDPOINT || USAGE_ENDPOINT;
  const version = String(opts.version || '');
  const platform = normPlatform(opts.platform || process.platform);
  const arch = opts.arch || process.arch;
  const channel = opts.channel || (platform === 'windows' ? 'zhijian-win' : 'zhijian-mac');
  const usageDir = path.join(dataDir, 'usage');
  const installFile = path.join(usageDir, 'install-id.json');
  const queueFile = path.join(usageDir, 'queue.json');
  const dailyFile = path.join(usageDir, 'daily.json');
  const getLocale = () => opts.getLocale ? opts.getLocale() : (opts.locale || 'zh-CN');
  const timeoutMs = opts.timeoutMs || 6000;
  const openDelayMs = Number.isFinite(opts.openDelayMs) ? opts.openDelayMs : (2500 + Math.floor(Math.random() * 2500));
  const session = randHex(6);
  let queue = [];
  let daily = { date: dayKey(), count: 0 };
  let installId = '';
  let startedAt = 0;
  let started = false;
  let exited = false;
  let timers = [];
  let flushing = false;

  function atomicWrite(file, obj) {
    fs.mkdirSync(usageDir, { recursive: true });
    const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 6);
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function ensureInstallId() {
    if (installId) return installId;
    try {
      const j = JSON.parse(fs.readFileSync(installFile, 'utf8'));
      const id = typeof j === 'string' ? j : j && j.install_id;
      if (typeof id === 'string' && /^[a-f0-9]{16,64}$/.test(id)) { installId = id; return id; }
    } catch {}
    installId = randHex(16);
    try { atomicWrite(installFile, { install_id: installId, created_at: new Date().toISOString() }); } catch {}
    return installId;
  }
  function loadQueue() {
    try {
      const j = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
      const list = Array.isArray(j) ? j : (j && Array.isArray(j.events) ? j.events : []);
      queue = list.filter((e) => e && (e.type === 'open' || e.type === 'exit') && e.eid && e.t).slice(-QUEUE_MAX);
      const cutoff = (Date.now() - TTL_MS) / 1000;
      queue = queue.filter((e) => Number(e.t) >= cutoff);
    } catch { queue = []; }
  }
  function saveQueue() {
    try { atomicWrite(queueFile, { schema: 1, events: queue }); } catch {}
  }
  function loadDaily() {
    try {
      const d = JSON.parse(fs.readFileSync(dailyFile, 'utf8'));
      if (d && d.date === dayKey() && Number.isFinite(d.count)) daily = { date: d.date, count: d.count };
      else daily = { date: dayKey(), count: 0 };
    } catch { daily = { date: dayKey(), count: 0 }; }
  }
  function bumpDaily() {
    if (daily.date !== dayKey()) daily = { date: dayKey(), count: 0 };
    daily.count += 1;
    try { atomicWrite(dailyFile, daily); } catch {}
  }
  function enqueue(type, extra = {}) {
    if (disabled) return;
    loadQueue();
    const e = { eid: randHex(16), type, t: nowSec(), version, session, ...extra };
    queue.push(e);
    if (queue.length > QUEUE_MAX) queue = queue.slice(-QUEUE_MAX);
    saveQueue();
  }
  function payload(batch) {
    return {
      schema: 1, app: 'zhijian', install_id: ensureInstallId(), version, platform, arch,
      os_version: os.release(), locale: normLocale(getLocale()), channel,
      tz_offset: -new Date().getTimezoneOffset(),
      events: batch.map((e) => ({
        eid: e.eid, type: e.type, t: e.t, version: e.version || version, session: e.session,
        ...(e.type === 'exit' ? { duration_s: e.duration_s } : {}),
      })),
    };
  }
  async function flush() {
    if (disabled || test && opts.noNetwork === true) return;
    if (flushing) return; // 同一时刻只发一批，避免 open/flush/quit 并发重复上报
    loadQueue();
    loadDaily();
    if (!queue.length || daily.count >= DAILY_MAX) return;
    const batch = queue.slice(0, 100);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    flushing = true;
    try {
      const res = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload(batch)), signal: ctrl.signal,
      });
      // 只有真正拿到服务器响应才消耗当日配额；离线/超时保留配额，下次可立即重试。
      bumpDaily();
      if (res.ok) {
        loadQueue();
        const ids = new Set(batch.map((x) => x.eid));
        queue = queue.filter((e) => !ids.has(e.eid));
        saveQueue();
      } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        loadQueue();
        const ids = new Set(batch.map((x) => x.eid));
        queue = queue.filter((e) => !ids.has(e.eid));
        saveQueue();
      }
    } catch {
      // 失败静默，保留队列下次补报
    } finally {
      flushing = false;
      clearTimeout(timer);
    }
  }
  function start() {
    if (started || disabled) return;
    started = true;
    const t = setTimeout(() => {
      if (disabled || exited) return;
      startedAt = Date.now();
      enqueue('open');
      ensureInstallId();
      flush();
    }, openDelayMs);
    if (t.unref) t.unref();
    timers.push(t);
  }
  function stop() {
    if (exited) return;
    exited = true;
    timers.forEach(clearTimeout);
    timers = [];
    if (disabled || !started) return;
    if (startedAt) {
      enqueue('exit', { duration_s: Math.max(0, Math.min(86400, Math.round((Date.now() - startedAt) / 1000))) });
    }
  }
  return { start, stop, flush, getQueueLength: () => { loadQueue(); return queue.length; } };
}
