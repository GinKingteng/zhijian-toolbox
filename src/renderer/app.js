// 指间轻转 · 界面主程序
// 全部工具统一走 invoke('run', {taskKey, tool, files, options})；队列在界面层串行派发。
import { STRINGS, resolveLang, makeT, l10n } from './i18n.js';
import './html-editor.js';

/* ============================================================
 * 1. 小工具函数
 * ============================================================ */
/* 产品标志（小尺寸） */
const LOGO_SMALL = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8"/><circle cx="12" cy="12" r="2.6"/></svg>';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(key, fallback) { try { const raw = localStorage.getItem(key); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } },
  del(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};

/* ============================================================
 * 1.1 隐私：本地存储（队列/草稿/历史/预设）一律剥离密码类键。
 * 与 src/core/privacy.mjs 保持同一判定（渲染层是 ESM 但 core 模块含 node 依赖，这里放纯函数副本）。
 * ============================================================ */
const SENSITIVE_KEY_RE = /(^|[_-])(pass(word)?|pwd|secret|token|credential|pin)($|[_-])|密码/i;
const SENSITIVE_TOKENS = new Set([
  'pass', 'passwd', 'password', 'passcode', 'passphrase', 'passkey', 'pwd', 'secret', 'secrets',
  'token', 'tokens', 'credential', 'credentials', 'pin',
]);
function isSensitiveKey(key) {
  const s = String(key || '');
  if (!s) return false;
  if (/密码/.test(s)) return true;
  if (SENSITIVE_KEY_RE.test(s)) return true;
  const tokens = s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((x) => x.toLowerCase());
  return tokens.some((x) => SENSITIVE_TOKENS.has(x) || x.endsWith('password') || x.endsWith('passwd') || x.endsWith('secret') || x.endsWith('token'));
}
/** 递归剔除密码类键（返回新对象/数组，不改入参）；非对象/过深层原样返回。 */
function stripSensitiveDeep(value, depth = 0) {
  if (depth > 8) return undefined;
  if (Array.isArray(value)) return value.map((v) => stripSensitiveDeep(v, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const k of Object.keys(value)) {
    if (isSensitiveKey(k)) continue;
    out[k] = stripSensitiveDeep(value[k], depth + 1);
  }
  return out;
}
function sanitizeOptionsMap(options, toolId) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return {};
  const out = stripSensitiveDeep(options);
  const clean = out && typeof out === 'object' && !Array.isArray(out) ? out : {};
  // 二维码内容（text/content）可能含 WiFi 密码、令牌等：与主进程历史记录一致，不落本地存储/草稿/队列。
  if (String(toolId || '') === 'qr-code') { delete clean.text; delete clean.content; }
  return clean;
}

function uid(prefix = 'k') { return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
function baseName(p) { if (!p) return ''; const parts = String(p).split(/[\\/]/); return parts[parts.length - 1] || String(p); }
function dirName(p) { const s = String(p || ''); const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return i > 0 ? s.slice(0, i) : ''; }
function shortPath(p, max = 52) { const s = String(p || ''); return s.length <= max ? s : '…' + s.slice(-(max - 1)); }
function uniq(arr) { const out = []; const seen = new Set(); for (const x of arr || []) { if (x == null) continue; const k = String(x); if (seen.has(k)) continue; seen.add(k); out.push(x); } return out; }
function fmtBytes(n) {
  const v = Number(n);
  if (!isFinite(v) || v <= 0) return '';
  if (v < 1024) return `${Math.round(v)} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(v < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(v / 1024 / 1024 / 1024).toFixed(1)} GB`;
}
function pad2(n) { return String(n).padStart(2, '0'); }
function fmtClock(ts) { const d = new Date(Number(ts) || 0); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function fmtDateTime(ts) { const d = new Date(Number(ts) || 0); if (isNaN(d.getTime())) return ''; return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtClock(ts)}`; }
function dayStart(ts) { const d = new Date(Number(ts) || 0); d.setHours(0, 0, 0, 0); return d.getTime(); }
function relTime(ts) {
  const v = Number(ts) || 0; const diff = Date.now() - v;
  if (diff < 0 || diff < 60000) return t('time.now');
  if (diff < 3600000) return t('time.minutes', { n: Math.floor(diff / 60000) });
  if (diff < 86400000) return t('time.hours', { n: Math.floor(diff / 3600000) });
  if (diff < 7 * 86400000) return t('time.days', { n: Math.floor(diff / 86400000) });
  const d = new Date(v); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function settingsTime(ts) {
  if (!ts) return t('settings.lastCheckNever');
  if (isNaN(Number(ts))) return String(ts);
  const d = new Date(ts); const n = new Date(); const c = fmtClock(ts);
  if (d.toDateString() === n.toDateString()) return t('settings.timeToday', { t: c });
  const y = new Date(n.getTime() - 86400000);
  if (d.toDateString() === y.toDateString()) return t('settings.timeYesterday', { t: c });
  return t('settings.timeDate', { m: d.getMonth() + 1, d: d.getDate(), t: c });
}
function safeUrl(u) { return /^https:\/\/(www\.)?jianqingteng\.com(\/|$)/.test(String(u || '')); }

/* ============================================================
 * 2. 全局状态
 * ============================================================ */
const SITE = 'https://www.jianqingteng.com/';
const SITE_APP = 'https://www.jianqingteng.com/qingtengfang/app/zhijian?c=zhijian';
const SITE_FEEDBACK = 'https://www.jianqingteng.com/qingtengfang/feedback?c=zhijian';
const SITE_PRIVACY = 'https://www.jianqingteng.com/qingtengfang/privacy?c=zhijian';
const SITE_CHANGELOG = 'https://www.jianqingteng.com/qingtengfang/changelog?c=zhijian';

const state = {
  ready: false,
  version: '',
  platform: '',
  isMac: false,
  isWin: false,
  settings: { lang: 'zh-CN', theme: 'system', outputDir: '', usageConsent: 'granted', onboarded: false },
  categories: [],
  tools: [],
  presets: [],
  presetMeta: LS.get('zj.presetMeta.v1', { defaults: {}, pins: [] }) || { defaults: {}, pins: [] },
  components: [],
  compInstall: null,
  defaultOutHint: '',
  usageLocked: false,
  route: { name: 'workbench' },
  routeKey: '',
  homeFiles: [],
  tool: { id: null, files: [], options: {}, outDir: '', result: null, pickedPreset: '', showAllOutputs: false, checkedPaths: [], rejectedFiles: [], form: null, formValues: {} },
  toolDrafts: {},
  lastOptions: LS.get('zj.lastOptions.v1', {}) || {},
  optMoreOpen: {},
  fileMeta: {},
  workbenchTour: false,
  quickStartSeen: LS.get('zj.quickStartSeen.v1', false) === true,
  queue: [],
  activeKey: null,
  paused: false,
  processing: false,
  seq: 0,
  history: [],
  editor: null,
  palette: { open: false, query: '', active: 0, items: [] },
  settingsTab: 'general',
  historyFilter: { q: '', status: '', cat: '' },
  presetFilter: 'all',
  pendingFiles: null,
  updateState: null,
  lastChecked: LS.get('zj.lastCheck.v1', 0) || 0,
  onboardConsent: false,
  onboardOpen: false,
  toolsFilter: { q: '', cat: 'all' },
  modal: null,
  lastFocus: null,
  toastTimer: null,
  readDraftCount: 0,
  logsCount: 0,
};

let lang = 'zh-CN';
let t = makeT('zh-CN');

/* 任务队列持久化：退出应用后队列不清空；正在运行的任务重启后回到等待状态，由用户点开始或新任务触发后继续。 */
const QUEUE_KEY = 'zj.queue.v1';
const QUEUE_MAX = 200;
let _queueSaveTimer = 0;
function queueSnapshot() {
  const live = state.queue.filter((q) => q.status === 'waiting' || q.status === 'running');
  const done = state.queue.filter((q) => q.status !== 'waiting' && q.status !== 'running').slice(-30);
  const src = live.concat(done).slice(-QUEUE_MAX);
  return src.map((q) => {
    let result = q.status === 'waiting' || q.status === 'running' ? null : (q.result || null);
    if (result) { try { if (JSON.stringify(result).length > 20000) result = null; } catch { result = null; } }
    const cleanQ = stripSensitiveDeep({
      id: q.id, tool: q.tool,
      files: Array.isArray(q.files) ? q.files : [],
      options: q.options || {}, outDir: q.outDir || '',
      status: q.status === 'running' ? 'waiting' : q.status,
      current: 0, total: Number(q.total) || (q.files ? q.files.length : 0), file: '', stage: '', cancelling: false,
      createdAt: Number(q.createdAt) || Date.now(), startedAt: Number(q.startedAt) || 0, finishedAt: Number(q.finishedAt) || 0,
      result, userOptions: q.userOptions || {},
    });
    cleanQ.options = sanitizeOptionsMap(cleanQ.options, cleanQ.tool);
    cleanQ.userOptions = sanitizeOptionsMap(cleanQ.userOptions, cleanQ.tool);
    return cleanQ;
  });
}
function persistQueueNow() {
  clearTimeout(_queueSaveTimer); _queueSaveTimer = 0;
  let list = queueSnapshot();
  if (LS.set(QUEUE_KEY, list)) return;
  // 存不下时先丢掉已完成任务的结果，再只保留未完成任务
  list = list.map((q) => ({ ...q, result: null }));
  if (LS.set(QUEUE_KEY, list)) return;
  LS.set(QUEUE_KEY, list.filter((q) => q.status === 'waiting' || q.status === 'running'));
}
function persistQueue() {
  if (_queueSaveTimer) return;
  _queueSaveTimer = setTimeout(() => { _queueSaveTimer = 0; persistQueueNow(); }, 250);
}
function restoreQueue() {
  const raw = LS.get(QUEUE_KEY, []);
  if (!Array.isArray(raw)) return;
  const tools = new Set((state.tools || []).map((x) => x.id));
  const seen = new Set(); const out = [];
  for (const x of raw) {
    if (!x || typeof x !== 'object' || !x.id || !tools.has(x.tool)) continue;
    if (!Array.isArray(x.files) || !x.files.length) continue;
    if (seen.has(x.id)) continue;
    const st = ['waiting', 'running', 'success', 'partial', 'failed', 'cancelled'].includes(x.status) ? x.status : 'waiting';
    const status = st === 'running' ? 'waiting' : st;
    const total = Number(x.total) || x.files.length || 1;
    out.push({
      id: String(x.id), tool: String(x.tool), files: x.files.map(String),
      options: sanitizeOptionsMap(x.options, x.tool),
      outDir: x.outDir ? String(x.outDir) : '', status, current: 0, total, file: '', stage: '', cancelling: false,
      createdAt: Number(x.createdAt) || Date.now(), startedAt: Number(x.startedAt) || 0, finishedAt: Number(x.finishedAt) || 0,
      result: x.result ? stripSensitiveDeep(x.result) : null,
      userOptions: sanitizeOptionsMap(x.userOptions, x.tool),
    });
    seen.add(String(x.id));
    if (out.length >= QUEUE_MAX) break;
  }
  state.queue = out;
  state.processing = false; state.activeKey = null; state.paused = false;
}
window.addEventListener('pagehide', () => { try { persistQueueNow(); } catch { /* ignore */ } });
window.addEventListener('beforeunload', () => { try { persistQueueNow(); } catch { /* ignore */ } });

function refreshI18n() {
  const want = resolveLang(state.settings.lang);
  lang = want;
  t = makeT(lang);
  try { document.documentElement.lang = lang; } catch { /* ignore */ }
  applyStatic();
  if (state.onboardOpen) renderOnboarding();
}

function applyStatic() {
  const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  document.title = t('app.name');
  set('brandName', t('app.name'));
  set('brandTag', t('app.tagline'));
  set('newTaskLabel', t('nav.new'));
  const navMap = {
    'nav-workbench': 'nav.workbench', 'nav-tools': 'nav.tools', 'nav-queue': 'nav.queue',
    'nav-history': 'nav.history', 'nav-presets': 'nav.presets', 'nav-settings': 'nav.settings',
  };
  for (const [id, key] of Object.entries(navMap)) {
    const el = document.getElementById(id);
    if (!el) continue;
    const label = el.querySelector('.nav-label');
    if (label) label.textContent = t(key);
    el.title = t(key);
    el.setAttribute('aria-label', t(key));
  }
  const newBtn = document.getElementById('nav-new-task');
  if (newBtn) { newBtn.title = t('nav.new'); newBtn.setAttribute('aria-label', t('nav.new')); }
  set('sidebarLocal', t('nav.local'));
  set('topSearchText', t('top.search'));
  const tsBtn = document.getElementById('topSearch');
  if (tsBtn) tsBtn.setAttribute('aria-label', t('top.searchLabel'));
  const kbd = document.getElementById('topSearchKbd');
  if (kbd) kbd.textContent = state.isMac ? '⌘K' : 'Ctrl K';
  const tt = document.getElementById('theme-toggle');
  if (tt) { tt.setAttribute('aria-label', t('top.theme')); tt.title = t('top.theme'); }
  set('paletteHintUpDown', t('palette.updown'));
  set('paletteHintEnter', t('palette.enter'));
  set('paletteHintEsc', t('palette.esc'));
  set('dragOverlayText', t('drop.overlay'));
  const pi = document.getElementById('palette-input');
  if (pi) { pi.placeholder = t('palette.placeholder'); pi.setAttribute('aria-label', t('palette.placeholder')); }
  const pd = document.getElementById('paletteDialog');
  if (pd) pd.setAttribute('aria-label', t('palette.placeholder'));
  const sw = document.querySelector('.sidebar-privacy');
  if (sw) sw.title = t('nav.local');
  set('sidebarVersion', state.version ? t('foot.version', { v: state.version }) : '');
}

/* 主题 */
function systemDark() { try { return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches); } catch { return false; } }
function effectiveTheme() { const pref = state.settings.theme || 'system'; return pref === 'dark' || (pref === 'system' && systemDark()) ? 'dark' : 'light'; }
function applyTheme() {
  const theme = effectiveTheme();
  try { document.documentElement.dataset.theme = theme; } catch { /* ignore */ }
  // Windows：原生最小化/最大化/关闭按钮叠在顶栏右侧，底色需要和应用面板色一起切换。
  try {
    if (window.zhijian && typeof window.zhijian.invoke === 'function') {
      window.zhijian.invoke('set-titlebar-theme', { theme }).catch(() => {});
    }
  } catch { /* ignore */ }
}
try {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  if (mq && mq.addEventListener) mq.addEventListener('change', () => { if ((state.settings.theme || 'system') === 'system') applyTheme(); });
} catch { /* ignore */ }

function applySettings(next) {
  if (!next || typeof next !== 'object') return;
  state.settings = { ...state.settings, ...next };
  hideOnboardingIfDone();
  applyTheme();
  refreshI18n();
  updateChrome();
}

function hideOnboardingIfDone() {
  if (state.settings.onboarded && state.onboardOpen) {
    state.onboardOpen = false;
    const ob = document.getElementById('onboarding');
    if (ob) { ob.hidden = true; ob.innerHTML = ''; }
  }
}

/* 调用主进程 */
async function call(action, payload = {}) {
  const api = window.zhijian;
  if (!api || typeof api.invoke !== 'function') {
    const e = new Error(t('err.bridge')); e.code = 'BRIDGE'; throw e;
  }
  let res;
  try { res = await api.invoke(action, payload); }
  catch (err) { res = { ok: false, error: { code: 'IPC', message: err && err.message ? String(err.message) : String(err) } }; }
  if (res && res.ok === true) return res.data;
  const raw = res && res.error;
  const e = new Error(typeof raw === 'string' ? raw : ((raw && raw.message) || ''));
  e.code = (raw && raw.code) || 'GENERIC';
  e.detail = (raw && raw.detail) || '';
  throw e;
}

/* ============================================================
 * 3. 轻提示 / 弹窗
 * ============================================================ */
function toast(msg, action) {
  const el = document.getElementById('toast');
  if (!el) return;
  if (!msg) { el.hidden = true; return; }
  el.innerHTML = `<span class="toast-msg">${esc(msg)}</span>${action && action.label ? `<button type="button" data-act="toast-action">${esc(action.label)}</button>` : ''}`;
  el.hidden = false;
  state.toastAction = (action && action.fn) || null;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { el.hidden = true; state.toastAction = null; }, 4600);
}

function focusables(container) {
  if (!container) return [];
  return $$('button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', container)
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
}
function trapTab(e, container) {
  const f = focusables(container);
  if (!f.length) { e.preventDefault(); return; }
  const first = f[0]; const last = f[f.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) { if (active === first || !container.contains(active)) { e.preventDefault(); last.focus(); } }
  else if (active === last) { e.preventDefault(); first.focus(); }
}

function openModal(cfg) {
  state.lastFocus = document.activeElement;
  state.modal = cfg;
  renderModal();
  const root = document.getElementById('modalRoot');
  const target = root && (root.querySelector('[data-autofocus]') || root.querySelector('input, select, textarea') || root.querySelector('.modal-foot .btn-primary') || root.querySelector('.modal'));
  if (target && target.focus) setTimeout(() => { try { target.focus(); } catch { /* ignore */ } }, 30);
}
function closeModal() {
  if (!state.modal) return;
  const m = state.modal;
  state.modal = null;
  const root = document.getElementById('modalRoot');
  if (root) root.innerHTML = '';
  const lf = state.lastFocus;
  state.lastFocus = null;
  if (m && typeof m.onClose === 'function') { try { m.onClose(); } catch { /* ignore */ } }
  if (lf && document.contains(lf) && lf.focus) { try { lf.focus(); } catch { /* ignore */ } }
}
function renderModal() {
  const root = document.getElementById('modalRoot');
  if (!root) return;
  const m = state.modal;
  if (!m) { root.innerHTML = ''; return; }
  const actions = (m.actions || []).map((a, i) => `<button type="button" class="btn ${a.cls || ''}" data-act="modal-action" data-idx="${i}" ${a.id ? `id="${esc(a.id)}" data-testid="${esc(a.id)}"` : ''} ${a.disabled ? 'disabled' : ''}>${esc(a.label)}</button>`).join('');
  root.innerHTML = `<div class="modal-backdrop" data-act="modal-backdrop">
    <div class="modal ${m.wide ? 'is-wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="modalTitle" tabindex="-1">
      <div class="modal-head"><h2 id="modalTitle">${esc(m.title || '')}</h2><button type="button" class="icon-btn" data-act="modal-close" aria-label="${esc(t('common.close'))}">✕</button></div>
      <div class="modal-body">${m.body || ''}</div>
      ${actions ? `<div class="modal-foot">${m.footNote ? `<span class="muted small">${m.footNote}</span><span class="spacer"></span>` : ''}${actions}</div>` : ''}
    </div></div>`;
  const dlg = root.querySelector('.modal');
  if (dlg && m.dom && typeof m.dom === 'function') m.dom(dlg);
}

function confirmModal({ title, body, confirmText, cancelText, danger = false, onConfirm, after }) {
  openModal({
    title,
    body: `<p>${esc(body || '')}</p>`,
    actions: [
      { label: cancelText || t('common.cancel'), cls: 'btn-ghost', id: 'modal-cancel', onClick: () => closeModal() },
      {
        label: confirmText || t('common.confirm'), cls: danger ? 'btn-danger-solid' : 'btn-primary', id: 'modal-confirm',
        onClick: async () => {
          closeModal();
          try { await onConfirm && await onConfirm(); } catch (err) { toast(errMsg(err)); }
          if (after) after();
        },
      },
    ],
  });
}

function promptModal({ title, label, value = '', placeholder = '', confirmText, hint = '', validate, maxlength = 80 }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };
    const submit = () => {
      const input = document.getElementById('prompt-input');
      const raw = input ? input.value.trim() : '';
      const err = validate ? validate(raw) : '';
      if (err) { const box = document.getElementById('prompt-error'); if (box) { box.textContent = err; box.hidden = false; } return; }
      settled = true;
      closeModal();
      resolve(raw);
    };
    openModal({
      title,
      body: `<div><label for="prompt-input" class="small muted">${esc(label || '')}</label>
        <input type="text" id="prompt-input" class="modal-input" data-autofocus maxlength="${Number(maxlength) > 0 ? Number(maxlength) : 80}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off">
        <div id="prompt-error" class="note note-danger" style="margin-top:8px" hidden></div>
        ${hint ? `<div class="small muted" style="margin-top:6px">${esc(hint)}</div>` : ''}</div>`,
      actions: [
        { label: t('common.cancel'), cls: 'btn-ghost', id: 'modal-cancel', onClick: () => { closeModal(); finish(null); } },
        { label: confirmText || t('common.confirm'), cls: 'btn-primary', id: 'modal-confirm', onClick: submit },
      ],
      onEnter: submit,
      onClose: () => finish(null),
    });
  });
}

/* ============================================================
 * 4. 工具 / 历史 / 预设 辅助
 * ============================================================ */
const toolById = (id) => state.tools.find((x) => x.id === id) || null;
const catById = (id) => state.categories.find((x) => x.id === id) || null;
const toolName = (tool) => l10n(tool && (tool.name || {}), lang) || (tool && tool.id) || '';
const toolDesc = (tool) => {
  let d = l10n(tool && (tool.desc || tool.d || {}), lang);
  if (lang === 'zh-CN') d = String(d || '').replace(/HTML\s*文件/g, '网页文件').replace(/HTML/g, '网页');
  return d;
};
const catName = (cat) => l10n(cat && (cat.name || {}), lang);
const catTools = (catId) => state.tools.filter((x) => x.cat === catId);

function defaultsFor(tool) {
  const o = {};
  for (const opt of (tool && tool.options) || []) {
    let v = opt.default;
    if (v === undefined || v === null) {
      if (opt.type === 'switch') v = false;
      else if (opt.type === 'number') v = opt.min != null ? opt.min : 0;
      else if (opt.type === 'select') v = (opt.choices && opt.choices[0] && opt.choices[0].value) || '';
      else v = '';
    }
    o[opt.key] = v;
  }
  return o;
}
function normalizeOptions(tool, options) {
  const out = {};
  for (const opt of tool.options || []) {
    let v = options ? options[opt.key] : undefined;
    if (v === undefined) continue;
    if (opt.type === 'switch') v = !!v;
    else if (opt.type === 'number') {
      let n = Number(v);
      if (!isFinite(n) || v === '' || v === null) n = opt.default != null ? Number(opt.default) : 0;
      if (opt.min != null && n < opt.min) n = Number(opt.min);
      if (opt.max != null && n > opt.max) n = Number(opt.max);
      v = n;
    } else if (opt.type === 'textarea' && v && typeof v === 'object') {
      // pdf-fill-form 的 fields 可以是 {字段:值} 对象（历史"再次处理"），原样保留；文本域显示时再序列化
      v = v;
    } else v = String(v == null ? '' : v);
    out[opt.key] = v;
  }
  return out;
}
function optionValueText(tool, key, value) {
  const opt = (tool.options || []).find((o) => o.key === key);
  if (!opt) return `${key}: ${value}`;
  const label = l10n(opt.label || {}, lang) || key;
  if (opt.type === 'switch') return `${label}: ${value ? (lang === 'zh-CN' ? '开' : 'On') : (lang === 'zh-CN' ? '关' : 'Off')}`;
  if (opt.type === 'select') {
    const c = (opt.choices || []).find((x) => String(x.value) === String(value));
    if (c) return `${label}: ${l10n(c, lang) || c.value}`;
  }
  const v = String(value == null ? '' : value);
  return `${label}: ${v.length > 28 ? v.slice(0, 27) + '…' : v}`;
}

/* ---------- 工具草稿 / 上次使用的选项（仅本机，密码类键一律剥离） ---------- */
const DRAFT_KEY = 'zj.toolDrafts.v1';
const LAST_OPTIONS_KEY = 'zj.lastOptions.v1';
const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
let _toolMemoryTimer = 0;
function cleanDraftOf(ts) {
  return {
    files: (ts.files || []).slice(0, 1000).map(String),
    options: sanitizeOptionsMap(ts.options || {}, ts.id),
    outDir: ts.outDir || '',
    pickedPreset: ts.pickedPreset || '',
    formValues: sanitizeOptionsMap(ts.formValues || {}, ts.id),
    at: Date.now(),
  };
}
function persistToolMemoryNow() {
  if (_toolMemoryTimer) { clearTimeout(_toolMemoryTimer); _toolMemoryTimer = 0; }
  const drafts = {};
  for (const [id, d] of Object.entries(state.toolDrafts || {})) {
    if (!d || !d.at || Date.now() - d.at > DRAFT_TTL_MS) continue;
    drafts[id] = { files: d.files, options: d.options, outDir: d.outDir, pickedPreset: d.pickedPreset, formValues: d.formValues || {}, at: d.at };
  }
  LS.set(DRAFT_KEY, drafts);
  LS.set(LAST_OPTIONS_KEY, state.lastOptions || {});
}
function persistToolMemorySoon() {
  if (_toolMemoryTimer) return;
  _toolMemoryTimer = setTimeout(() => { _toolMemoryTimer = 0; try { persistToolMemoryNow(); } catch { /* ignore */ } }, 400);
}
/** 把当前工具页的 文件/选项/输出位置/预设/表单值 存进内存草稿与"上次选项"。 */
function rememberToolDraft() {
  const ts = state.tool;
  if (!ts || !ts.id || !toolById(ts.id)) return;
  const d = cleanDraftOf(ts);
  state.toolDrafts = state.toolDrafts || {};
  state.toolDrafts[ts.id] = d;
  state.lastOptions = state.lastOptions || {};
  state.lastOptions[ts.id] = d.options;
  persistToolMemorySoon();
}
function loadToolMemory() {
  const raw = LS.get(DRAFT_KEY, {});
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [id, d] of Object.entries(raw)) {
      if (!toolById(id) || !d || typeof d !== 'object') continue;
      const at = Number(d.at) || 0;
      if (!at || Date.now() - at > DRAFT_TTL_MS) continue;
      state.toolDrafts[id] = {
        files: Array.isArray(d.files) ? d.files.map(String).slice(0, 1000) : [],
        options: sanitizeOptionsMap(d.options, id),
        outDir: typeof d.outDir === 'string' ? d.outDir : '',
        pickedPreset: typeof d.pickedPreset === 'string' ? d.pickedPreset : '',
        formValues: sanitizeOptionsMap(d.formValues, id),
        at,
      };
    }
  }
  const last = LS.get(LAST_OPTIONS_KEY, {});
  if (last && typeof last === 'object' && !Array.isArray(last)) {
    const out = {};
    for (const [id, opts] of Object.entries(last)) { if (toolById(id)) out[id] = sanitizeOptionsMap(opts, id); }
    state.lastOptions = out;
  }
}
function optionSetsEqual(tool, a, b) {
  if (!tool) return true;
  const na = Object.assign(defaultsFor(tool), normalizeOptions(tool, a || {}));
  const nb = Object.assign(defaultsFor(tool), normalizeOptions(tool, b || {}));
  for (const k of Object.keys(na)) if (JSON.stringify(na[k]) !== JSON.stringify(nb[k])) return false;
  return true;
}
function hasNonDefaultOptions(tool, opts) {
  if (!tool) return false;
  const na = Object.assign(defaultsFor(tool), normalizeOptions(tool, opts || {}));
  const nb = defaultsFor(tool);
  for (const k of Object.keys(nb)) if (JSON.stringify(na[k]) !== JSON.stringify(nb[k])) return true;
  return false;
}
function draftIsMeaningful(tool, draft) {
  if (!draft) return false;
  return !!(draft.files && draft.files.length) || !!draft.outDir || !!draft.pickedPreset ||
    hasNonDefaultOptions(tool, draft.options) || Object.keys(draft.formValues || {}).length > 0;
}

function historySort(list) { return (list || []).slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)); }
function upsertHistory(item) {
  if (!item || !item.id) return;
  state.history = [item, ...state.history.filter((h) => h.id !== item.id)];
  if (state.history.length > 500) state.history.length = 500;
}
async function reloadHistory() {
  try { const d = await call('history-list'); const list = Array.isArray(d) ? d : (d && Array.isArray(d.items) ? d.items : []); state.history = historySort(list); } catch { /* keep previous */ }
}
function historyStatusClass(st) { return st === 'success' || st === 'done' ? 'ok' : st === 'partial' ? 'warn' : st === 'failed' ? 'bad' : 'muted'; }
function historyStatusKey(st) { return st === 'success' || st === 'done' ? 'status.success' : st === 'partial' ? 'status.partial' : st === 'failed' ? 'status.failed' : st === 'cancelled' ? 'status.cancelled' : 'status.done'; }
function historyStatusIcon(st) { return st === 'success' || st === 'done' ? '✓' : st === 'partial' ? '!' : st === 'failed' ? '✕' : '◷'; }
function historySearchText(h) {
  const tool = toolById(h.tool); const parts = [h.tool, tool ? tool.name.zh : '', tool ? tool.name.en : '', tool ? tool.id : '', h.title, h.base, h.summary, ...(Array.isArray(h.inputs) ? h.inputs : []), ...(h.outputs || [])];
  return parts.filter(Boolean).join(' ').toLowerCase();
}
function fmtDuration(ms) { const v = Number(ms) || 0; if (v < 1000) return `${Math.max(0, Math.round(v))} ms`; if (v < 60000) return `${(v / 1000).toFixed(v < 10000 ? 1 : 0)} s`; const m = Math.floor(v / 60000); const s = Math.round((v % 60000) / 1000); return `${m} min ${s} s`; }

/* 预设元数据（默认 / 固定到工作台，仅本机保存） */
function savePresetMeta() { LS.set('zj.presetMeta.v1', state.presetMeta); }
function presetDefaultId(toolId) { return state.presetMeta.defaults && state.presetMeta.defaults[toolId]; }
function presetIsPinned(id) { return Array.isArray(state.presetMeta.pins) && state.presetMeta.pins.includes(id); }
function prunePresetMeta() {
  const ids = new Set(state.presets.map((p) => p.id));
  for (const k of Object.keys(state.presetMeta.defaults || {})) if (!ids.has(state.presetMeta.defaults[k])) delete state.presetMeta.defaults[k];
  state.presetMeta.pins = (state.presetMeta.pins || []).filter((id) => ids.has(id)).slice(0, 3);
  savePresetMeta();
}

/* 错误文案：错误码 → i18n 表；未知码统一走通用文案；原始 message/detail 只在展开详情里出现。 */
function hasErrKey(code) {
  const c = String(code || '').toUpperCase();
  return !!c && Object.prototype.hasOwnProperty.call(STRINGS, 'err.' + c);
}
function errMsg(err) {
  if (typeof err === 'string') return hasErrKey(err) ? t('err.' + err.toUpperCase()) : t('err.GENERIC');
  const code = String((err && err.code) || 'GENERIC').toUpperCase();
  if (hasErrKey(code)) return t('err.' + code);
  return t('err.GENERIC');
}
function errDetailText(err) {
  const e = (err && typeof err === 'object') ? err : { message: String(err == null ? '' : err) };
  const lines = [t('err.code', { code: String(e.code || 'GENERIC') })];
  if (e.message) lines.push(String(e.message));
  if (e.detail) lines.push(String(e.detail));
  return lines.join('\n');
}
function looksCJK(s) { return /[\u3400-\u9fff]/.test(String(s || '')); }
/** 失败条目/历史失败行的原因：有错误码查表；没有则中文界面原样显示，英文界面不含中文时显示原文，否则通用文案。 */
function errText(code, raw) {
  if (code && hasErrKey(code)) return t('err.' + String(code).toUpperCase());
  const s = raw == null ? '' : String(raw);
  if (s && (lang === 'zh-CN' || !looksCJK(s))) return s;
  return t('err.GENERIC');
}
async function copyToClipboard(text) {
  const s = String(text == null ? '' : text);
  try { if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') { await navigator.clipboard.writeText(s); return true; } } catch { /* ignore, fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = s; ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

/* 拖放 / 添加文件 */
const EXT_KIND = {
  '.png': 'images', '.jpg': 'images', '.jpeg': 'images', '.webp': 'images', '.gif': 'images', '.avif': 'images', '.tiff': 'images', '.tif': 'images', '.svg': 'images',
  '.pdf': 'pdfs', '.doc': 'office-legacy', '.docx': 'docx', '.xls': 'office-legacy', '.xlsx': 'xlsx', '.ppt': 'office-legacy', '.pptx': 'pptx',
  '.csv': 'tables', '.tsv': 'tables', '.txt': 'texts', '.md': 'texts', '.json': 'texts', '.log': 'texts',
  '.html': 'html', '.htm': 'html',
};
/* 与主进程 IMAGE_EXTS / KIND_SPECS 对齐：.bmp/.heic/.heif 不在支持列表，拖入时明确提示。
   已知 kind 用扩展名做同步预判；最终能否处理以主进程 expand IPC 为准。 */
const IMAGE_EXT_ACCEPT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.tif', '.tiff', '.avif', '.svg'];
const KIND_ACCEPT = {
  images: IMAGE_EXT_ACCEPT,
  pdfs: ['.pdf'],
  docx: ['.docx'],
  pptx: ['.pptx'],
  xlsx: ['.xlsx'],
  office: ['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt'],
  'office-legacy': ['.doc', '.xls', '.ppt'],
  'images-pdf': [...IMAGE_EXT_ACCEPT, '.pdf'],
  html: ['.html', '.htm', '.zip'],
  // 1.2.0 新增 kind（core-features 若用别的名字，未知 kind 会原样交给 expand 判定）
  tables: ['.csv', '.tsv', '.xlsx', '.xls'],
  texts: ['.txt', '.md', '.csv', '.tsv', '.json', '.log'],
  any: null,
};
function extOfPath(p) { const m = /(\.[A-Za-z0-9]+)$/.exec(String(p || '')); return m ? m[1].toLowerCase() : ''; }
function kindAcceptsPath(kind, p) {
  if (!Object.prototype.hasOwnProperty.call(KIND_ACCEPT, kind)) return true; // 未知 kind：交给主进程判断
  const list = KIND_ACCEPT[kind];
  if (!list) return true;
  return list.includes(extOfPath(p));
}
function recommendTools(files, kind) {
  const kinds = new Set();
  for (const f of files || []) { const m = /(\.[A-Za-z0-9]+)$/.exec(String(f)); if (m) { const k = EXT_KIND[m[1].toLowerCase()]; if (k) kinds.add(k); } }
  const out = [];
  const add = (id) => { const tl = toolById(id); if (tl && !out.includes(id)) out.push(id); };
  if (kinds.has('images')) ['image-compress', 'image-convert', 'image-resize', 'image-to-pdf', 'ocr-recognize', 'batch-rename'].forEach(add);
  if (kinds.has('pdfs')) ['pdf-merge', 'pdf-split', 'pdf-compress', 'pdf-to-word', 'pdf-to-images', 'ocr-recognize'].forEach(add);
  if (kinds.has('office') || kinds.has('office-legacy')) ['office-to-pdf', 'docx-compress', 'pptx-compress', 'xlsx-compress'].forEach(add);
  if (kinds.has('docx')) ['docx-compress', 'office-to-pdf'].forEach(add);
  if (kinds.has('pptx')) ['pptx-compress', 'pptx-organize', 'office-to-pdf'].forEach(add);
  if (kinds.has('xlsx')) ['table-convert', 'xlsx-compress', 'office-to-pdf'].forEach(add);
  if (kinds.has('tables')) ['table-convert', 'xlsx-compress'].forEach(add);
  if (kinds.has('texts')) ['text-tidy', 'table-convert', 'batch-rename'].forEach(add);
  if (kinds.has('html')) ['html-edit'].forEach(add);
  if (!out.length) ['batch-rename', 'ocr-recognize', 'pdf-merge', 'image-compress'].forEach(add);
  return out.slice(0, 8).map(toolById).filter(Boolean);
}

/* ============================================================
 * 5. 顶部 / 导航 / 渲染分发
 * ============================================================ */
function updateChrome() {
  const r = state.route;
  const titles = { workbench: 'nav.workbench', tools: 'nav.tools', queue: 'nav.queue', history: 'nav.history', presets: 'nav.presets', settings: 'nav.settings', tool: 'tool.htmlTitle' };
  let titleKey = titles[r.name] || 'nav.workbench';
  if (r.name === 'tool') { const tl = toolById(r.id); titleKey = tl ? null : 'nav.tools'; }
  const pageTitle = document.getElementById('pageTitle');
  if (pageTitle) pageTitle.textContent = titleKey ? t(titleKey) : toolName(toolById(r.id));
  const activeNav = r.name === 'tool' ? 'tools' : r.name;
  $$('.nav-item[data-nav]').forEach((el) => {
    const on = el.dataset.nav === activeNav;
    el.classList.toggle('is-active', on);
    if (on) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
  });
  const badge = document.getElementById('queueBadge');
  if (badge) {
    const n = state.queue.filter((q) => q.status === 'running' || q.status === 'waiting').length;
    badge.textContent = String(n);
    badge.hidden = n === 0;
  }
  const sv = document.getElementById('sidebarVersion');
  if (sv) sv.textContent = state.version ? t('foot.version', { v: state.version }) : '';
}

function navigate(route) {
  if (state.route.name === 'tool' && state.tool.id && (route.name !== 'tool' || route.id !== state.route.id)) rememberToolDraft();
  state.route = route;
  closePalette(true);
  scheduleRender();
}

let renderScheduled = false;
function scheduleRender() {
  if (state.route.name === 'tool' && state.tool.id) rememberToolDraft();
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => { renderScheduled = false; try { renderNow(); } catch (err) { console.error('[render]', err); const v = document.getElementById('view'); if (v) v.innerHTML = `<div class="empty">${esc(String(err && err.message || err))}</div>`; } });
}

/* 同页重绘前记录焦点/选区，重绘后恢复（队列/筛选等局部刷新之外的整页刷新也不丢键盘焦点）。 */
function captureFocusIn(container) {
  const a = document.activeElement;
  if (!a || a === container || !container.contains(a)) return null;
  const token = { id: a.id || '', attrs: {}, sel: null };
  if (!token.id) {
    const d = a.dataset || {};
    for (const k of ['testid', 'act', 'key', 'idx', 'path', 'id', 'tab', 'q', 'opt', 'change', 'field']) {
      if (d[k] !== undefined && d[k] !== '') token.attrs[k] = d[k];
    }
  }
  try { if (typeof a.selectionStart === 'number' && typeof a.selectionEnd === 'number') token.sel = [a.selectionStart, a.selectionEnd]; } catch { /* ignore */ }
  return token;
}
function restoreFocusIn(container, token) {
  if (!token) return;
  let el = null;
  if (token.id) el = document.getElementById(token.id);
  if (!el && token.attrs && Object.keys(token.attrs).length) {
    const parts = Object.entries(token.attrs).map(([k, v]) => '[data-' + k + '="' + String(v).replace(/["\\]/g, '\\$&') + '"]');
    try { el = container.querySelector(parts.join('')); } catch { el = null; }
  }
  if (!el || el.disabled) return;
  try { el.focus({ preventScroll: true }); } catch { try { el.focus(); } catch { /* ignore */ } }
  if (token.sel && typeof el.setSelectionRange === 'function') { try { el.setSelectionRange(token.sel[0], token.sel[1]); } catch { /* ignore */ } }
}

function renderNow() {
  if (!state.ready) return;
  refreshI18nIfNeeded();
  const view = document.getElementById('view');
  if (!view) return;
  const r = state.route;
  const key = JSON.stringify(r);
  let html = '';
  if (r.name === 'workbench') html = renderWorkbench();
  else if (r.name === 'tools') html = renderToolsPage();
  else if (r.name === 'tool') html = renderToolPage();
  else if (r.name === 'queue') html = renderQueuePage();
  else if (r.name === 'history') html = renderHistoryPage();
  else if (r.name === 'presets') html = renderPresetsPage();
  else if (r.name === 'settings') html = renderSettingsPage();
  else html = renderWorkbench();
  const changed = state.routeKey !== key;
  const langChanged = view.dataset.renderLang !== lang;
  const focusToken = changed || langChanged ? null : captureFocusIn(view);
  const scrollTop = view.scrollTop;
  state.routeKey = key;
  view.innerHTML = html;
  view.dataset.renderKey = `${key}|${lang}`;
  view.dataset.renderLang = lang;
  if (changed) { view.scrollTop = 0; try { view.focus({ preventScroll: true }); } catch { /* ignore */ } }
  else {
    view.scrollTop = scrollTop;
    if (focusToken) restoreFocusIn(view, focusToken);
  }
  updateChrome();
  applyStatic();
}

let i18nAppliedLang = '';
function refreshI18nIfNeeded() {
  const want = resolveLang(state.settings.lang);
  if (want !== i18nAppliedLang) { i18nAppliedLang = want; refreshI18n(); }
}

/* 局部刷新历史列表（筛选时不重建输入框） */
function renderHistoryGroupsInto() {
  const box = document.getElementById('historyGroups');
  if (box) box.innerHTML = historyGroupsHtml();
}

/* ============================================================
 * 6. 工作台
 * ============================================================ */
function renderWorkbench() {
  const recent = historySort(state.history).slice(0, 5);
  const reco = state.homeFiles.length ? recommendTools(state.homeFiles, 'any') : [];
  const usedIds = [];
  for (const h of historySort(state.history)) { if (toolById(h.tool) && !usedIds.includes(h.tool)) usedIds.push(h.tool); if (usedIds.length >= 4) break; }
  const recentTools = usedIds.map(toolById).filter(Boolean);
  const pinned = (state.presetMeta.pins || []).map((id) => state.presets.find((p) => p.id === id)).filter((p) => p && toolById(p.tool)).slice(0, 3);
  const cats = state.categories.filter((c) => c.id !== 'all');
  const showQuickStart = state.workbenchTour || (state.settings.onboarded === true && !state.quickStartSeen);

  let html = `<div class="view-inner">
    <div class="hero">
      <h1>${esc(t('wb.title'))}</h1>
      <p>${esc(t('wb.sub'))}</p>
    </div>
    ${showQuickStart ? `<section class="quick-start" id="quickStartCard" data-testid="quick-start" aria-label="${esc(t('wb.quickStart'))}">
      <div class="qs-main"><div class="qs-title">${esc(t('wb.quickStart'))}</div><div class="small muted">${esc(t('wb.quickStartText'))}</div></div>
      <div class="qs-actions">
        <button type="button" class="btn btn-sm btn-primary" data-act="quickstart-tour" data-testid="quickstart-tour">${esc(t('wb.quickStartBtn'))}</button>
        <button type="button" class="btn btn-sm btn-ghost" data-act="quickstart-dismiss" data-testid="quickstart-dismiss">${esc(t('wb.quickStartClose'))}</button>
      </div>
    </section>` : ''}
    <section class="dropzone" id="homeDropzone" data-testid="home-dropzone" aria-label="${esc(t('wb.drop'))}">
      <svg class="dz-icon" viewBox="0 0 48 48" aria-hidden="true"><rect x="7" y="12" width="34" height="27" rx="6" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M15 23h18M15 30h11" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="33" cy="12" r="9" fill="var(--panel)"/><path d="M33 16.5v-9M29.4 11l3.6-3.6L36.6 11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      <div class="dz-title">${esc(t('wb.drop'))}</div>
      <div class="dz-hint">${esc(t('wb.dropHint'))}</div>
      <div class="dz-actions">
        <button type="button" class="btn btn-primary" id="home-pick-files" data-testid="home-pick-files" data-act="home-pick">${esc(t('wb.pickFiles'))}</button>
        <button type="button" class="btn" id="home-pick-folder" data-testid="home-pick-folder" data-act="home-pick-folder">${esc(t('wb.pickFolder'))}</button>
        <button type="button" class="btn" id="home-paste" data-testid="home-paste" data-act="home-paste">${esc(t('wb.paste'))}</button>
      </div>
      <div class="dz-privacy">${esc(t('nav.local'))}</div>
    </section>
    ${state.homeFiles.length ? renderHomeTray(reco) : ''}
    <h2 class="h2">${esc(t('wb.categories'))}</h2>
    <div class="cat-grid" id="home-categories" data-testid="home-categories">
      ${cats.map((c) => `<button type="button" class="cat-card" data-act="open-cat" data-cat="${esc(c.id)}">
        <span class="cat-ico">${CAT_ICON[c.id] || CAT_ICON.all}</span>
        <span class="grow"><span class="cat-name" style="display:block">${esc(catName(c) || c.id)}</span><span class="cat-count">${esc(t('wb.catCount', { n: catTools(c.id).length }))}</span></span>
      </button>`).join('')}
      <button type="button" class="cat-card" data-act="goto-tools">
        <span class="cat-ico">${CAT_ICON.all}</span>
        <span class="grow"><span class="cat-name" style="display:block">${esc(t('wb.allTools'))}</span><span class="cat-count">${esc(t('wb.allToolsCount', { n: state.tools.length }))}</span></span>
      </button>
    </div>
    <h2 class="h2">${esc(t('wb.allTools'))}<span class="spacer"></span><button type="button" class="link-btn" data-act="goto-tools">${esc(t('wb.viewAll'))}</button></h2>
    <div class="tool-grid" id="tool-grid" data-testid="tool-grid">${toolCardsHtml(state.tools)}</div>
    ${pinned.length ? `<h2 class="h2">${esc(t('presets.mine'))}</h2><div class="pin-list">${pinned.map((p) => `<button type="button" class="pin-card" data-act="preset-use" data-id="${esc(p.id)}"><span class="cat-ico" style="width:30px;height:30px">★</span><span class="grow"><span style="display:block;font-weight:600;font-size:13px" class="ellipsis">${esc(p.name)}</span><span class="small muted">${esc(toolName(toolById(p.tool)))}</span></span></button>`).join('')}</div>` : ''}
    ${recentTools.length ? `<h2 class="h2">${esc(t('wb.recentTools'))}</h2><div class="pin-list">${recentTools.map((tl) => `<button type="button" class="pin-card" data-act="open-tool" data-id="${esc(tl.id)}"><span class="cat-ico" style="width:30px;height:30px">↻</span><span class="grow"><span style="display:block;font-weight:600;font-size:13px" class="ellipsis">${esc(toolName(tl))}</span><span class="small muted">${esc(toolDesc(tl)).slice(0, 46)}</span></span></button>`).join('')}</div>` : ''}
    <h2 class="h2">${esc(t('wb.recent'))}<span class="spacer"></span><button type="button" class="link-btn" data-act="goto-history">${esc(t('wb.viewAll'))}</button></h2>
    ${recent.length ? `<div class="recent-list" id="recent-list">${recent.map((h) => `<button type="button" class="recent-item" data-act="history-open" data-id="${esc(h.id)}">
      <span class="hi-st ${historyStatusClass(h.status)}">${historyStatusIcon(h.status)}</span>
      <span class="grow"><span class="ri-title ellipsis" style="display:block">${esc(h.title || baseName(h.base) || '')}</span><span class="ri-meta">${esc(toolName(toolById(h.tool)) || h.tool)} · ${esc(relTime(h.createdAt))}</span></span>
      <span class="badge ${h.status === 'failed' ? 'badge-danger' : h.status === 'partial' ? 'badge-warn' : h.status === 'cancelled' ? 'badge-muted' : 'badge-ok'}">${esc(t(historyStatusKey(h.status)))}</span>
    </button>`).join('')}</div>` : `<div class="empty">${esc(t('wb.recentEmpty'))}</div>`}
  </div>`;
  return html;
}

function renderHomeTray(reco) {
  return `<section class="wb-tray" id="wb-tray" data-testid="wb-tray" aria-label="${esc(t('wb.tray', { n: state.homeFiles.length }))}">
    <div class="wb-tray-head"><strong>${esc(t('wb.tray', { n: state.homeFiles.length }))}</strong><span class="spacer"></span><button type="button" class="link-btn" data-act="home-clear">${esc(t('wb.trayClear'))}</button></div>
    <div class="wb-files">${state.homeFiles.map((p) => `<span class="file-chip"><span class="ellipsis" title="${esc(p)}">${esc(baseName(p))}</span><button type="button" class="x" data-act="home-remove" data-path="${esc(p)}" aria-label="${esc(t('tool.remove'))}">✕</button></span>`).join('')}</div>
    <div class="small muted" style="margin-bottom:6px">${esc(t('wb.recommend'))}</div>
    <div class="wb-reco">${reco.map((tl) => `<button type="button" class="reco" data-act="open-tool" data-id="${esc(tl.id)}" data-with-home="1"><span class="reco-name">${esc(toolName(tl))}</span><span class="reco-desc ellipsis">${esc(toolDesc(tl))}</span></button>`).join('')}</div>
  </section>`;
}

const CAT_ICON = {
  all: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="7" height="7" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="13" y="4" width="7" height="7" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="4" y="13" width="7" height="7" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><rect x="13" y="13" width="7" height="7" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  image: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="9" cy="10" r="1.6" fill="currentColor"/><path d="m5.5 17 4.4-4.2 3 2.8 2.3-2.2 3.3 3.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/></svg>',
  pdf: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h7l4 4V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M14 3.5v4h4M8.5 13.5h7M8.5 16.5h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  office: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8 9h8M8 13h8M8 17h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  ocr: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M8 9h8M8 12h8M8 15h4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  web: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3.5 12h17M12 3.5c2.6 2.3 3.9 5.2 3.9 8.5s-1.3 6.2-3.9 8.5c-2.6-2.3-3.9-5.2-3.9-8.5S9.4 5.8 12 3.5Z" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  file: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.5a2 2 0 0 1 2-2h4l2 2.2h6a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
};

/* ============================================================
 * 7. 全部工具页
 * ============================================================ */
/* ---------- 搜索：工具页与 ⌘K 共用同一匹配（分词 + 同义词 + 别名） ----------
 * 规则：小写；中文按连续汉字分 token，英文/数字按整词匹配（避免 password 命中 word）。
 * 同义词只在整词/整词片段上匹配；别名表覆盖常见口语（改名、转word、表格…）。
 * “转 word / 转 pdf”做方向保护：要求“转”后紧跟目标格式，避免“PDF 转图片”命中“转 PDF”。 */
const SEARCH_SYNONYMS = {
  '压缩': ['compress'], '转换': ['convert'], '合并': ['merge'], '拆分': ['split'], '裁剪': ['crop'], '裁切': ['crop'],
  '水印': ['watermark'], '加密': ['encrypt'], '密码': ['password'], '表格': ['table'], '改名': ['rename'], '重命名': ['rename'],
  '文字': ['text'], '文本': ['text'], '识别': ['recognize', 'ocr'], '提取': ['extract'], '图片': ['image'], '照片': ['photo', 'image'],
  '网页': ['html'], '尺寸': ['resize'], '拼接': ['stitch'], '旋转': ['rotate'], '修复': ['repair'], '签名': ['sign'],
  '标注': ['annotate'], '打码': ['redact'], '页码': ['page number'], '扫描件': ['scan'], '长图': ['stitch'],
  '可搜索': ['searchable'], '格式': ['convert', 'format'],
  'compress': ['压缩'], 'convert': ['转换'], 'merge': ['合并'], 'split': ['拆分'], 'rename': ['重命名', '改名'], 'table': ['表格'],
  'watermark': ['水印'], 'password': ['密码'], 'encrypt': ['加密'], 'rotate': ['旋转'], 'crop': ['裁剪'], 'resize': ['尺寸'],
  'stitch': ['拼接'], 'repair': ['修复'], 'ocr': ['识别'], 'image': ['图片'], 'photo': ['照片'], 'scan': ['扫描件'], 'sign': ['签名'],
  'annotate': ['标注'], 'redact': ['打码'], 'extract': ['提取'], 'text': ['文字', '文本'], 'html': ['网页'],
};
const SEARCH_ALIASES = {
  'pdf-to-word': ['转word', '转成word', 'word转换', 'word'],
  'office-to-pdf': ['转word', '转excel', '转ppt', '转pdf', 'word转pdf', 'excel转pdf', 'ppt转pdf', 'office转pdf'],
  'image-to-pdf': ['转pdf', '图片转pdf'],
  'pdf-encrypt': ['加密pdf', '设置密码', '加密码', '加密'],
  'pdf-remove-password': ['去密码', '解除密码', '移除密码', '解密', 'remove password'],
  'pdf-fill-form': ['填表', '表单', '填写表单', 'form'],
  'pdf-page-numbers': ['加页码', '页码', '编号'],
  'pdf-to-images': ['pdf转图片', 'pdf转jpg', 'pdf转png', '转图片'],
  'pdf-to-excel': ['pdf转excel', 'pdf转表格', '提取表格', '转excel'],
  'pdf-to-ppt': ['pdf转ppt', '转ppt'],
  'pdf-extract-text': ['提取文字', '文字提取', '提取文本', 'pdf转txt', '转txt', '转文字'],
  'ocr-recognize': ['文字识别', '识别文字', '图片转文字', 'ocr', '扫描件转文字'],
  'ocr-table': ['表格识别', '识别表格', '表格', 'table'],
  'ocr-scan': ['扫描件', '扫描件工作流', '扫描pdf', '可搜索pdf'],
  'image-stitch': ['拼接', '拼图', '长图', '九宫格', '网格拼图'],
  'image-crop-rotate': ['裁剪', '裁切', '旋转', '翻转', '拉直'],
  'image-annotate': ['打码', '标注', '遮挡', '涂黑', '马赛克'],
  'image-watermark': ['加水印', '水印'],
  'image-compress': ['压缩图片', '图片压缩', '缩小图片'],
  'pdf-compress': ['压缩pdf', 'pdf压缩', 'pdf变小'],
  'pdf-merge': ['合并pdf', 'pdf合并', '合并'],
  'pdf-split': ['拆分pdf', 'pdf拆分', '分割pdf'],
  'pdf-organize': ['页面整理', '整理页面', '排序页面', '删除页面', '旋转页面'],
  'image-convert': ['格式转换', '转格式', '图片格式', '转换图片'],
  'pdf-repair': ['修复pdf', 'pdf打不开', '损坏pdf'],
  'image-info': ['照片信息', 'exif', '去信息', '清除exif'],
  'docx-compress': ['word压缩', '压缩word', 'docx压缩'],
  'pptx-compress': ['ppt压缩', '压缩ppt'],
  'xlsx-compress': ['excel压缩', '压缩excel'],
  'batch-rename': ['改名', '重命名', '批量改名', '批量重命名'],
  'html-edit': ['编辑网页', '网页编辑', '网页'],
  'office-legacy-convert': ['旧版office', 'doc转', 'xls转', 'ppt转'],
  // 1.2.0 新增工具（catalog 就绪后名称本身也可搜到）
  'file-checksum': ['校验', '哈希', 'md5', 'sha256', 'checksum', 'hash'],
  'table-convert': ['表格转换', '表格', 'excel转csv', 'csv转excel'],
  'pdf-inspect': ['体检', 'pdf体检', '检查pdf', 'pdf检查'],
  'text-tidy': ['文本整理', '整理文本', '去重', '排序文本'],
  'image-idphoto': ['证件照', '一寸照', '二寸照', 'id photo'],
  // 2026-12-30 新增工具
  'pdf-to-markdown': ['转markdown', 'markdown', 'md', 'pdf转md', '转md', '提取标题', 'pdf to markdown'],
  'pdf-bookmarks': ['书签', 'pdf书签', 'bookmark', 'bookmarks', '大纲', '提纲'],
  'zip-tool': ['zip', '压缩包', '解压', '打包', 'zip压缩', 'zip解压', 'unzip', 'archive'],
  'pdf-fill-batch': ['批量填表', '批量填写', '批量填充', '表单批量', 'csv填表', 'excel填表', 'fill form batch'],
  'pdf-visual-organize': ['可视化整理', '缩略图', '页面缩略图', '拖拽排序', '整理页面顺序', '页面排序', 'visual organize', 'thumbnails'],
  'file-duplicates': ['重复文件', '查重', '重复', '相同文件', 'duplicate', 'duplicates'],
  'qr-code': ['二维码', 'qr', 'qrcode', '生成二维码', '识别二维码', '扫码', 'qr code'],
  'image-ico': ['ico', '图标', '网站图标', 'favicon', 'ico图标'],
  'image-effects': ['圆角', '阴影', '圆角阴影', '边框', 'rounded', 'shadow', 'image effects'],
  'office-to-image': ['office转图片', 'word转图片', 'excel转图片', 'ppt转图片', '文档转图片', 'office to image'],
  'office-to-text': ['office转文本', 'word转文本', 'word转txt', 'excel转文本', 'ppt转文本', 'office to text'],
  'file-organize': ['归类', '整理文件', '分类整理', '按扩展名分类', '按日期分类', '自动整理', 'organize'],
};
const SEARCH_FORMAT_WORDS = new Set(['pdf', 'word', 'excel', 'ppt', 'pptx', 'txt', 'jpg', 'jpeg', 'png', 'webp', 'csv', 'md', '图片', '文字', '表格', '幻灯片']);
function searchTokens(q) {
  const s = String(q == null ? '' : q).toLowerCase().trim();
  if (!s) return [];
  const out = [];
  for (const part of s.split(/[\s,，;；、/\\|]+/)) {
    const segs = part.match(/[a-z0-9]+|[\u3400-\u9fff]+/g) || [];
    for (const seg of segs) if (seg) out.push(seg);
  }
  return uniq(out);
}
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function latinWordMatch(hay, w) {
  try { return new RegExp('(^|[^a-z0-9])' + escapeRe(w) + '(s|es)?($|[^a-z0-9])').test(hay); } catch { return false; }
}
function tokenMatch(hay, tok) {
  if (/^[a-z0-9]+$/.test(tok)) {
    if (latinWordMatch(hay, tok)) return true;
  } else if (hay.includes(tok)) return true;
  const syn = SEARCH_SYNONYMS[tok];
  if (syn && syn.length) {
    for (const alt of syn) {
      const parts = searchTokens(alt);
      if (parts.length && parts.every((p) => (/^[a-z0-9]+$/.test(p) ? latinWordMatch(hay, p) : hay.includes(p)))) return true;
    }
  }
  return false;
}
function toolSearchHay(tl) {
  const cat = catById(tl.cat);
  const aliases = []
    .concat(Array.isArray(tl.aliases) ? tl.aliases : [])
    .concat(Array.isArray(tl.alias) ? tl.alias : [])
    .concat(Array.isArray(SEARCH_ALIASES[tl.id]) ? SEARCH_ALIASES[tl.id] : []);
  return [tl.id, tl.num, tl.name && tl.name.zh, tl.name && tl.name.en, tl.desc && tl.desc.zh, tl.desc && tl.desc.en, tl.d && tl.d.zh, tl.d && tl.d.en, catName(cat), cat && cat.name && cat.name.en, tl.kind]
    .concat(aliases)
    .concat((tl.options || []).map((o) => `${l10n(o.label || {}, 'zh-CN')} ${l10n(o.label || {}, 'en-US')} ${l10n(o.placeholder || {}, 'zh-CN')} ${l10n(o.placeholder || {}, 'en-US')} ${l10n(o.hint || {}, 'zh-CN')} ${l10n(o.hint || {}, 'en-US')}`))
    .filter(Boolean).join(' ').toLowerCase();
}
function matchSearchText(hay, q) {
  const tokens = searchTokens(q);
  if (!tokens.length) return true;
  if (!tokens.every((tok) => tokenMatch(hay, tok))) return false;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i] !== '转') continue;
    const fmt = tokens[i + 1];
    if (!SEARCH_FORMAT_WORDS.has(fmt)) continue;
    const re = new RegExp('转(?:成|为|換|换)?[\\s\\-]*' + escapeRe(fmt), 'i');
    if (!re.test(hay)) return false;
  }
  return true;
}
const _toolHayCache = new Map();
function toolHay(tl) {
  let h = _toolHayCache.get(tl.id);
  if (h === undefined) { h = toolSearchHay(tl); _toolHayCache.set(tl.id, h); }
  return h;
}
function toolMatches(tl, q) {
  const s = String(q == null ? '' : q).trim();
  if (!s) return true;
  return matchSearchText(toolHay(tl), s);
}
function searchSuggestions() {
  return lang === 'zh-CN' ? ['压缩', '转 Word', '密码', '表格', '图片'] : ['compress', 'Word', 'password', 'table', 'image'];
}

function toolCardsHtml(list) {
  return list.map((tl) => `<button type="button" class="tool-card" data-testid="tool-${esc(tl.id)}" data-act="open-tool" data-id="${esc(tl.id)}">
    <span class="tc-top"><span class="tc-num">${esc(tl.num || '')}</span><span class="tc-name">${esc(toolName(tl))}</span></span>
    <span class="tc-desc">${esc(toolDesc(tl))}</span>
  </button>`).join('');
}

function toolsBodyHtml() {
  const q = state.toolsFilter.q;
  const cat = state.toolsFilter.cat;
  let list = state.tools.filter((tl) => (cat === 'all' || tl.cat === cat) && toolMatches(tl, q));
  if (!list.length) {
    return `<div class="empty tools-empty" data-testid="tools-empty">
      <div>${esc(t('tools.noResult', { q }))}</div>
      <div class="empty-suggest"><span class="small muted">${esc(t('tools.suggest'))}</span>${searchSuggestions().map((s) => `<button type="button" class="chip" data-act="tools-suggest" data-q="${esc(s)}">${esc(s)}</button>`).join('')}</div>
      <div class="empty-actions">
        <button type="button" class="btn btn-sm" data-act="tools-clear" data-testid="tools-clear">${esc(t('tools.clearSearch'))}</button>
        <button type="button" class="btn btn-sm btn-primary" data-act="tools-browse-all" data-testid="tools-browse-all">${esc(t('tools.browseAll'))}</button>
      </div>
    </div>`;
  }
  const cats = state.categories.filter((c) => c.id !== 'all' && (cat === 'all' || c.id === cat));
  return cats.map((c) => {
    const items = list.filter((tl) => tl.cat === c.id);
    if (!items.length) return '';
    return `<section class="cat-section" data-cat="${esc(c.id)}"><div class="cat-section-head"><h3>${esc(catName(c) || c.id)}</h3><span class="count">${esc(t('tools.count', { n: items.length }))}</span></div>
      <div class="tool-grid" data-testid="tool-grid-${esc(c.id)}">${toolCardsHtml(items)}</div></section>`;
  }).join('');
}

function renderToolsPage() {
  const q = state.toolsFilter.q; const cat = state.toolsFilter.cat;
  let list = state.tools.filter((tl) => (cat === 'all' || tl.cat === cat) && toolMatches(tl, q));
  const cats = state.categories.filter((c) => c.id !== 'all');
  const pendingNote = state.pendingFiles && state.pendingFiles.length ? `<div class="note note-info" style="margin-bottom:12px">${esc(t('history.retool'))}：${state.pendingFiles.length} ${esc(t('history.files'))} <button type="button" class="link-btn" data-act="clear-pending">${esc(t('common.clear'))}</button></div>` : '';
  return `<div class="view-inner" data-testid="tools-page">
    <div class="page-head"><div><h1>${esc(t('tools.title'))}</h1><p class="sub">${esc(t('tools.sub'))}</p></div><span class="badge badge-soft" id="toolsCount">${esc(t('tools.count', { n: list.length }))}</span></div>
    ${pendingNote}
    <div class="toolbar-row">
      <div class="search-box"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4.2 4.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        <input type="search" id="tools-q" data-testid="tools-search" data-input="tools-q" value="${esc(q)}" placeholder="${esc(t('tools.searchPlaceholder'))}" aria-label="${esc(t('common.search'))}" autocomplete="off"></div>
    </div>
    <div class="chip-row" id="tools-cats" role="group" aria-label="${esc(t('tools.filterLabel'))}">
      <button type="button" class="chip ${cat === 'all' ? 'is-active' : ''}" data-act="tools-cat" data-cat="all">${esc(t('cat.all'))}</button>
      ${cats.map((c) => `<button type="button" class="chip ${cat === c.id ? 'is-active' : ''}" data-act="tools-cat" data-cat="${esc(c.id)}" data-testid="cat-filter-${esc(c.id)}">${esc(catName(c) || c.id)}</button>`).join('')}
    </div>
    <div id="toolsBody">${toolsBodyHtml()}</div>
  </div>`;
}

function refreshToolsBody() {
  const body = document.getElementById('toolsBody');
  if (body) body.innerHTML = toolsBodyHtml();
  const count = document.getElementById('toolsCount');
  if (count) {
    const q = state.toolsFilter.q; const cat = state.toolsFilter.cat;
    const n = state.tools.filter((tl) => (cat === 'all' || tl.cat === cat) && toolMatches(tl, q)).length;
    count.textContent = t('tools.count', { n });
  }
  $$('#tools-cats .chip').forEach((el) => el.classList.toggle('is-active', el.dataset.cat === state.toolsFilter.cat));
}

/* ============================================================
 * 8. 工具页
 * ============================================================ */
const KIND_KEY = { 'office-legacy': 'officeLegacy', 'images-pdf': 'imagesPdf' };
function kindLabel(kind) { return t('kind.' + (KIND_KEY[kind] || kind || 'any')); }
function optLabel(opt) { return l10n((opt && (opt.label || opt.name)) || {}, lang) || (opt && opt.key) || ''; }
function optHint(opt) { return l10n((opt && (opt.hint || opt.desc || opt.description)) || {}, lang); }

function activeEntryFor(toolId) {
  const running = state.queue.find((q) => q.tool === toolId && q.status === 'running');
  if (running) return running;
  return state.queue.find((q) => q.tool === toolId && q.status === 'waiting') || null;
}

function renderToolPage() {
  const tl = toolById(state.route.id);
  if (!tl) return `<div class="view-inner"><div class="empty">${esc(t('tools.noResult', { q: state.route.id || '' }))}</div></div>`;
  const ts = state.tool;
  const isHtml = tl.editor === 'html' || tl.id === 'html-edit';
  const entry = activeEntryFor(tl.id);
  const result = ts.result || null;
  let html = `<div class="view-inner" data-testid="tool-page" data-tool="${esc(tl.id)}">
    <div class="tool-head">
      <button type="button" class="btn btn-sm btn-ghost back-btn" data-act="goto-tools">← ${esc(t('tool.back'))}</button>
      <div class="tool-title-wrap"><span class="tool-cat-chip">${esc(catName(catById(tl.cat)) || '')}</span><h1 class="tool-title" id="toolTitle">${esc(toolName(tl))}</h1><p class="tool-desc">${esc(toolDesc(tl))}</p></div>
    </div>`;
  const comp = tl.component ? (state.components || []).find((c) => c.id === tl.component && c.status === 'missing') : null;
  if (comp) {
    html += `<div class="note note-info tool-comp-note" data-testid="tool-comp-note" style="margin-bottom:12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;line-height:1.7"><span>${esc(t('settings.compToolMissing'))}</span><button type="button" class="btn btn-sm btn-primary" data-act="install-tool-component" data-id="${esc(tl.component)}" data-testid="tool-comp-install">${esc(t('settings.compToolInstall'))}</button></div>`;
  }
  if (isHtml) {
    html += renderHtmlEntry(tl);
  } else {
    html += `<div class="tool-cols"><div class="tool-main">
      ${renderFilesPanel(tl)}
      ${renderOptionsPanel(tl)}
      ${renderRunPanel(tl, entry)}
      ${result ? renderResultCard(tl, result) : ''}
      ${renderToolRecent(tl)}
    </div><div class="tool-side">
      ${renderPresetPanel(tl)}
      <div class="panel" id="toolOutPanel"><div class="panel-title">${esc(t('tool.output'))}</div>
        <div class="tool-outdir" id="toolOutDir" data-testid="tool-outdir" style="margin-top:8px;word-break:break-all;font-size:12.5px;color:var(--text-2)">${esc(ts.outDir || t('tool.outputDefault'))}</div>
        <div class="out-actions">
          <button type="button" class="btn btn-sm" id="outDirChoose" data-testid="tool-outdir-choose" data-act="choose-out">${ts.outDir ? esc(t('tool.outputChange')) : esc(t('wb.pickFolder'))}</button>
          ${ts.outDir ? `<button type="button" class="btn btn-sm btn-ghost" data-act="reset-out">${esc(t('tool.outputRestore'))}</button>` : ''}
          ${ts.outDir ? `<button type="button" class="btn btn-sm btn-ghost" data-act="copy-path" data-path="${esc(ts.outDir)}" data-testid="tool-outdir-copy">${esc(t('common.copyPath'))}</button>` : ''}
        </div>
      </div>
    </div></div>`;
  }
  html += `</div>`;
  return html;
}

function fileMetaOf(p) { const m = state.fileMeta || {}; return m[String(p)] || null; }
function fileTypeLabel(p) { const e = extOfPath(p); return e ? e.slice(1).toUpperCase() : ''; }
/** 向主进程询问文件大小（stat-paths 由主进程提供；旧主进程没有时静默降级为不显示大小）。 */
async function ensureFileMeta(paths) {
  const list = uniq((paths || []).map(String).filter(Boolean)).slice(0, 1000);
  state.fileMeta = state.fileMeta || {};
  const want = list.filter((p) => { const m = state.fileMeta[p]; return !m || !m.checked; });
  if (!want.length) return false;
  try {
    const res = await call('stat-paths', { paths: want });
    const arr = Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : []);
    const byPath = new Map();
    for (const it of arr) if (it && typeof it === 'object' && it.path) byPath.set(String(it.path), it);
    for (const p of want) {
      const m = state.fileMeta[p] || (state.fileMeta[p] = {});
      const it = byPath.get(p);
      if (it) {
        if (it.size != null && Number.isFinite(Number(it.size))) m.size = Number(it.size);
        if (it.ext) m.ext = String(it.ext);
      }
      m.checked = true;
    }
    return byPath.size > 0;
  } catch {
    for (const p of want) (state.fileMeta[p] || (state.fileMeta[p] = {})).checked = true;
    return false;
  }
}
function fileRejectedReason(x) {
  if (!x) return t('tool.rejectedUnsupported');
  if (x.reason === 'FILE_NOT_FOUND') return t('tool.rejectedFileNotFound');
  if (x.reason === 'UNSUPPORTED_FILE' || x.reason === 'EXPAND_FAILED') return t('tool.rejectedUnsupported');
  if (x.code && hasErrKey(x.code)) return t('err.' + String(x.code).toUpperCase());
  return t('tool.rejectedUnsupported');
}
function renderFilesPanel(tl) {
  const ts = state.tool; const n = ts.files.length;
  const checkedSet = new Set(ts.checkedPaths || []);
  ts.checkedPaths = (ts.checkedPaths || []).filter((p) => ts.files.includes(p));
  const selectedCount = ts.checkedPaths.length;
  const allChecked = n > 0 && selectedCount === n;
  const rows = ts.files.map((p, i) => {
    const meta = fileMetaOf(p) || {};
    const type = meta.ext ? String(meta.ext).replace(/^\./, '').toUpperCase() : fileTypeLabel(p);
    const size = (meta.size != null && Number.isFinite(Number(meta.size))) ? fmtBytes(meta.size) : '';
    const isChecked = checkedSet.has(String(p));
    return `<div class="file-row ${isChecked ? 'is-checked' : ''}" draggable="true" data-file-row data-idx="${i}" data-path="${esc(p)}">
      <input type="checkbox" class="fi-check" data-change="file-check" data-path="${esc(p)}" ${isChecked ? 'checked' : ''} aria-label="${esc(t('tool.selectFile'))}" title="${esc(t('tool.selectFile'))}">
      <span class="fi-order">${i + 1}</span>
      <span class="fi-name" title="${esc(p)}">${esc(baseName(p))}</span>
      <span class="fi-type" title="${esc(t('tool.accept', { kind: kindLabel(tl.kind) }))}">${esc(type || '—')}</span>
      ${size ? `<span class="fi-size">${esc(size)}</span>` : ''}
      <button type="button" class="fi-btn" data-act="file-up" data-idx="${i}" ${i === 0 ? 'disabled' : ''} aria-label="${esc(t('tool.moveUp'))}" title="${esc(t('tool.moveUp'))}">↑</button>
      <button type="button" class="fi-btn" data-act="file-down" data-idx="${i}" ${i === n - 1 ? 'disabled' : ''} aria-label="${esc(t('tool.moveDown'))}" title="${esc(t('tool.moveDown'))}">↓</button>
      <button type="button" class="fi-btn danger" data-act="file-remove" data-idx="${i}" aria-label="${esc(t('tool.remove'))}" title="${esc(t('tool.remove'))}">✕</button>
    </div>`;
  }).join('');
  const rejected = Array.isArray(ts.rejectedFiles) ? ts.rejectedFiles : [];
  const rejectedHtml = rejected.length ? `<div class="note note-warn file-rejected" data-testid="file-rejected">
      <div>${esc(t('tool.rejectedTitle', { n: rejected.length }))}</div>
      <ul class="file-rejected-list">${rejected.slice(0, 8).map((x) => `<li><span class="oname">${esc(baseName((x && x.path) || ''))}</span> <span class="small muted">${esc(fileRejectedReason(x))}</span></li>`).join('')}${rejected.length > 8 ? `<li class="small muted">+${rejected.length - 8}</li>` : ''}</ul>
      <button type="button" class="link-btn" data-act="files-dismiss-rejected">${esc(t('tool.rejectedDismiss'))}</button>
    </div>` : '';
  return `<section class="panel" id="filesPanel">
    <div class="panel-head"><div><div class="panel-title">${esc(t('tool.files'))}</div>
      <div class="panel-sub">${esc(t('tool.filesInfo', { n }))} · ${esc(t('tool.accept', { kind: kindLabel(tl.kind) }))}</div></div></div>
    <div class="toolbar-row">
      <button type="button" class="btn btn-primary" id="pick-files-btn" data-testid="file-input-${esc(tl.kind)}" data-act="pick-files" data-kind="${esc(tl.kind)}" data-multiple="${tl.multiple ? '1' : '0'}">${esc(t('tool.addFiles'))}</button>
      <button type="button" class="btn" id="pick-folder-btn" data-act="pick-folder" data-kind="${esc(tl.kind)}">${esc(t('tool.addFolder'))}</button>
      <button type="button" class="btn" id="paste-files-btn" data-act="paste-files">${esc(t('wb.paste'))}</button>
      <span class="spacer"></span>
      ${n ? `<label class="file-check-all small muted"><input type="checkbox" data-change="file-check-all" ${allChecked ? 'checked' : ''} ${selectedCount > 0 && !allChecked ? 'data-indeterminate="1"' : ''}> <span>${esc(t('tool.selectAll'))}</span></label>
        <button type="button" class="btn btn-sm" id="filesRemoveSelected" data-act="files-remove-selected" data-testid="files-remove-selected" ${selectedCount ? '' : 'disabled'}>${esc(t('tool.removeSelected', { n: selectedCount }))}</button>
        <button type="button" class="link-btn" data-act="clear-files">${esc(t('tool.clearFiles'))}</button>` : ''}
    </div>
    ${rejectedHtml}
    ${n ? `<div class="file-list" id="tool-files" data-testid="tool-files">${rows}</div>` : `<div class="file-drop-mini" id="toolDropMini" data-testid="tool-drop">${esc(t('tool.dropFiles'))}</div>`}
    <div class="small muted" style="margin-top:8px">${esc(t('tool.filesHint'))}</div>
  </section>`;
}
/** 只更新勾选相关的 DOM（不整页重绘，保留焦点与滚动）。 */
function applyFileSelectionDom() {
  const ts = state.tool; const files = ts.files || [];
  const sel = new Set((ts.checkedPaths || []).map(String).filter((p) => files.includes(p)));
  ts.checkedPaths = Array.from(sel);
  const panel = document.getElementById('filesPanel');
  if (panel) {
    $$('.file-row', panel).forEach((row) => {
      const on = sel.has(String(row.dataset.path || ''));
      row.classList.toggle('is-checked', on);
      const cb = row.querySelector('.fi-check');
      if (cb) cb.checked = on;
    });
    const all = panel.querySelector('.file-check-all input');
    if (all) { all.checked = files.length > 0 && sel.size === files.length; all.indeterminate = sel.size > 0 && sel.size < files.length; }
    const btn = document.getElementById('filesRemoveSelected');
    if (btn) { btn.disabled = sel.size === 0; btn.textContent = t('tool.removeSelected', { n: sel.size }); }
  }
  rememberToolDraft();
}
/** 拖拽排序：insertAt 为“插入到原数组的哪个下标之前”（落在某行下半部时传 idx+1）。 */
function moveFileByDrag(from, insertAt) {
  const files = state.tool.files || [];
  if (!(from >= 0 && from < files.length)) return;
  let to = Number(insertAt);
  if (!Number.isFinite(to)) return;
  if (to < 0) to = 0;
  if (to > files.length) to = files.length;
  if (to > from) to -= 1;
  if (to === from) return;
  const [item] = files.splice(from, 1);
  files.splice(to, 0, item);
  scheduleRender();
}

function renderOption(tl, opt, val) {
  const id = `opt-${tl.id}-${opt.key}`;
  const label = optLabel(opt);
  const hint = optHint(opt);
  const ph = l10n((opt && opt.placeholder) || {}, lang) || '';
  const dis = opt.disabled ? 'disabled' : '';
  const attrs = `id="${esc(id)}" data-change="opt" data-opt="${esc(opt.key)}" data-opt-type="${esc(opt.type || 'text')}" ${dis}`;
  const hintHtml = hint ? `<div class="opt-row-hint">${esc(hint)}</div>` : '';
  if (opt.type === 'switch') {
    return `<div class="opt-field opt-switch-row" data-opt-row="${esc(opt.key)}">
      <label class="opt-label" for="${esc(id)}">${esc(label)}</label>
      <div class="opt-control"><label class="switch"><input type="checkbox" ${attrs} ${val ? 'checked' : ''} aria-label="${esc(label)}"><span class="track" aria-hidden="true"></span></label></div>
      ${hintHtml}
    </div>`;
  }
  let ctl = '';
  if (opt.type === 'select') {
    const choices = opt.choices || opt.options || [];
    ctl = `<select ${attrs}>${choices.map((c) => {
      const v = (c && typeof c === 'object' && c.value !== undefined) ? c.value : c;
      const l = (c && typeof c === 'object') ? (l10n(c.label || c.name || c, lang) || String(v)) : String(c);
      return `<option value="${esc(v)}" ${String(v) === String(val) ? 'selected' : ''}>${esc(l)}</option>`;
    }).join('')}</select>`;
  } else if (opt.type === 'number') {
    const min = opt.min != null ? `min="${esc(opt.min)}"` : '';
    const max = opt.max != null ? `max="${esc(opt.max)}"` : '';
    const step = opt.step != null ? `step="${esc(opt.step)}"` : 'step="1"';
    ctl = `<input type="number" ${attrs} ${min} ${max} ${step} value="${esc(val == null ? '' : val)}">${opt.unit ? `<span class="opt-unit">${esc(opt.unit)}</span>` : ''}`;
  } else if (/pass(word)?|pwd|密码|secret|token/i.test(String(opt.key || '')) || /密码|password/i.test(label)) {
    // 密码类选项（如 pdf-encrypt / pdf-inspect 的 password）用掩码输入，不显示明文
    ctl = `<input type="password" ${attrs} value="${esc(val == null ? '' : val)}" placeholder="${esc(ph)}" autocomplete="new-password">`;
  } else if (opt.type === 'textarea') {
    const shownVal = (val && typeof val === 'object')
      ? Object.entries(val).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(', ') : String(v == null ? '' : v)}`).join('\n')
      : (val == null ? '' : val);
    ctl = `<textarea ${attrs} rows="3" placeholder="${esc(ph)}">${esc(shownVal)}</textarea>`;
  } else {
    const liveAttr = (tl.id === 'batch-rename' && opt.key === 'pattern') ? ' data-input="rename-pattern"' : '';
    ctl = `<input type="text" ${attrs}${liveAttr} value="${esc(val == null ? '' : val)}" placeholder="${esc(ph)}" autocomplete="off">`;
  }
  return `<div class="opt-field" data-opt-row="${esc(opt.key)}">
    <label class="opt-label" for="${esc(id)}">${esc(label)}</label>
    <div class="opt-control">${ctl}</div>
    ${hintHtml}
  </div>`;
}

/* ==== S8-UI-PURE-BEGIN ====
 * 以下函数不依赖 DOM / state / t()，只做纯计算，供渲染层使用与 tests/feature-ui.test.mjs 抽取测试。
 * 步骤语法与 src/core/media-extra.mjs 的 parseStepsText 保持一致（逗号分隔的行语法）。 */
const PIPELINE_STEP_OPS = ['resize', 'crop', 'rotate', 'flipH', 'flipV', 'watermark', 'compress', 'convert', 'stripMeta'];
const PIPELINE_STEP_LIMIT = 8;
const PIPELINE_IMAGE_FORMATS = ['jpeg', 'png', 'webp'];
const WB_PAGE_LIMIT = 300;

function pipelineStepDefaults(op) {
  switch (op) {
    case 'resize': return { op, width: '', height: '', percent: '', mode: 'fit', allowEnlarge: false };
    case 'crop': return { op, left: '', top: '', right: '', bottom: '' };
    case 'rotate': return { op, deg: '90' };
    case 'watermark': return { op, text: '', position: 'bottom-right', opacity: '0.5', fontSize: '', color: '' };
    case 'compress': return { op, targetBytes: '', quality: '' };
    case 'convert': return { op, format: 'webp', quality: '' };
    default: return { op };
  }
}

/** 把 steps 文本解析成构建器可编辑的结构；任何一行不认识都返回 ok:false（原文由调用方保留，不覆盖）。 */
function parsePipelineSteps(raw) {
  const out = [];
  const lines = String(raw == null ? '' : raw).split(/\r?\n/);
  const fail = (error, line) => ({ ok: false, error, line: line || 0, steps: [] });
  const isSize = (s) => /^\d+(?:\.\d+)?%?$/.test(s || '');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/[,，]/).map((s) => s.trim());
    const opRaw = (parts[0] || '').toLowerCase();
    const a = parts.slice(1);
    switch (opRaw) {
      case 'resize': {
        const step = pipelineStepDefaults('resize');
        let k = 0;
        const nextSize = () => {
          while (k < a.length && a[k] === '') k += 1;
          if (k >= a.length || !isSize(a[k])) return undefined;
          return a[k++];
        };
        const first = nextSize();
        if (first !== undefined && first.endsWith('%')) {
          step.percent = first.slice(0, -1);
          step.mode = 'percent';
        } else {
          if (first !== undefined) step.width = first;
          const second = nextSize();
          if (second !== undefined) step.height = second;
          while (k < a.length) {
            const tok = a[k++];
            if (!tok) continue;
            const low = tok.toLowerCase();
            if (['fit', 'fill', 'stretch', 'percent'].includes(low)) step.mode = low;
            else if (tok === 'allowEnlarge' || tok === 'true') step.allowEnlarge = true;
            else if (tok === 'false' || tok === 'noEnlarge') step.allowEnlarge = false;
            else return fail('resize:' + tok, i + 1);
          }
        }
        if (step.mode === 'percent' && !step.percent) return fail('resize:percent', i + 1);
        out.push(step);
        break;
      }
      case 'convert': {
        const step = pipelineStepDefaults('convert');
        step.format = String(a[0] || '').toLowerCase();
        if (a[1] !== undefined && a[1] !== '') step.quality = a[1];
        out.push(step);
        break;
      }
      case 'rotate': {
        const step = pipelineStepDefaults('rotate');
        if (a[0] !== undefined && a[0] !== '') step.deg = a[0];
        out.push(step);
        break;
      }
      case 'crop': {
        const step = pipelineStepDefaults('crop');
        ['left', 'top', 'right', 'bottom'].forEach((key, idx) => {
          if (a[idx] !== undefined && a[idx] !== '') step[key] = a[idx];
        });
        out.push(step);
        break;
      }
      case 'watermark': {
        const step = pipelineStepDefaults('watermark');
        step.text = a[0] || '';
        if (a[1]) step.position = String(a[1]).toLowerCase();
        if (a[2] !== undefined && a[2] !== '') step.opacity = a[2];
        if (a[3] !== undefined && a[3] !== '') step.fontSize = a[3];
        if (a[4] !== undefined && a[4] !== '') step.color = a[4];
        out.push(step);
        break;
      }
      case 'compress': {
        const step = pipelineStepDefaults('compress');
        if (a[0]) {
          if (!/^(\d+(?:\.\d+)?)\s*(kb|mb|b)?$/i.test(a[0])) return fail('compress:target', i + 1);
          step.targetBytes = a[0];
        }
        if (a[1] !== undefined && a[1] !== '') step.quality = a[1];
        out.push(step);
        break;
      }
      case 'stripmeta': out.push(pipelineStepDefaults('stripMeta')); break;
      case 'fliph': out.push(pipelineStepDefaults('flipH')); break;
      case 'flipv': out.push(pipelineStepDefaults('flipV')); break;
      default: return fail('op:' + (parts[0] || ''), i + 1);
    }
  }
  if (!out.length) return fail('empty', 0);
  return { ok: true, steps: out, error: '', line: 0 };
}

/** 构建器结构 → steps 行文本（core parseStepsText 可直接读回）。 */
function serializePipelineSteps(steps) {
  const lines = [];
  const v = (x) => String(x == null ? '' : x).replace(/[\r\n]+/g, ' ').trim();
  const trimTail = (arr) => { while (arr.length > 1 && arr[arr.length - 1] === '') arr.pop(); return arr; };
  for (const s of steps || []) {
    if (!s || !s.op) continue;
    switch (s.op) {
      case 'resize': {
        const mode = v(s.mode) || 'fit';
        if (mode === 'percent' || v(s.percent)) { lines.push(`resize,${v(s.percent) || '100'}%`); break; }
        const width = v(s.width);
        const height = v(s.height);
        let line = 'resize';
        if (width) line += ',' + width;
        if (width && height) line += ',' + height;
        if (mode !== 'fit') line += ',' + mode;
        if (s.allowEnlarge) line += ',allowEnlarge';
        lines.push(line);
        break;
      }
      case 'crop': lines.push(trimTail(['crop', v(s.left), v(s.top), v(s.right), v(s.bottom)]).join(',')); break;
      case 'rotate': lines.push(`rotate,${v(s.deg) || '90'}`); break;
      case 'flipH': lines.push('flipH'); break;
      case 'flipV': lines.push('flipV'); break;
      case 'stripMeta': lines.push('stripMeta'); break;
      case 'watermark': lines.push(trimTail(['watermark', v(s.text), v(s.position), v(s.opacity), v(s.fontSize), v(s.color)]).join(',')); break;
      case 'compress': lines.push(trimTail(['compress', v(s.targetBytes), v(s.quality)]).join(',')); break;
      case 'convert': lines.push(trimTail(['convert', v(s.format), v(s.quality)]).join(',')); break;
      default: break;
    }
  }
  return lines.join('\n');
}

/** 工作台状态（按输入文件顺序 + 文件内页序）→ core 的 plan：{pages:[{source,page,rotate}], splits:[输出页序号]} */
function buildPdfPlanFromFiles(files, items) {
  const list = Array.isArray(files) ? files : [];
  const map = items && typeof items === 'object' ? items : {};
  const pages = [];
  const marks = [];
  for (let si = 0; si < list.length; si += 1) {
    const it = map[list[si]];
    const arr = it && Array.isArray(it.pages) ? it.pages : [];
    for (const pg of arr) {
      if (!pg || pg.deleted) continue;
      pages.push({ source: si, page: Number(pg.page) || 0, rotate: ((Math.round(Number(pg.rotate) || 0) % 360) + 360) % 360 });
      marks.push(!!pg.splitAfter);
    }
  }
  const splits = [];
  for (let i = 0; i < marks.length - 1; i += 1) if (marks[i]) splits.push(i + 1);
  return { pages, splits };
}

/**
 * OCR 结果项置信度：整页平均 confidenceAvg 与逐行 lines[].confidence（拿不到就只返回平均）。
 * 系统 OCR（macOS Vision）返回 0..1 小数，Windows 为 null；这里统一换算成 0..100 的整数百分比，
 * 阈值：平均 < 70% 或逐行 < 60% 记为低置信度。已按百分数给出的值原样使用。
 */
function ocrConfidencePct(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const pct = n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(pct)));
}
function ocrLowInfo(item) {
  if (!item || typeof item !== 'object') return { avg: null, lowLines: 0, warn: false };
  const avg = ocrConfidencePct(item.confidenceAvg);
  let lowLines = 0;
  for (const key of ['lines', 'segments']) {
    if (!Array.isArray(item[key])) continue;
    for (const l of item[key]) {
      if (!l || typeof l !== 'object') continue;
      const pct = ocrConfidencePct(l.confidence !== undefined ? l.confidence : l.conf);
      if (pct != null && pct < 60) lowLines += 1;
    }
  }
  return { avg, lowLines, warn: (avg != null && avg < 70) || lowLines > 0 };
}

/**
 * 统一结果摘要（纯函数）：优先读取主进程 normalizeResult 的 summary
 * （d.summary / res.summary / d.result.summary）；旧数据没有 summary 时用
 * total / failed / outputs / failures 计数回退。返回值恒为非负整数，不出现 undefined / NaN。
 */
function resultSummaryOf(res) {
  const r = res && typeof res === 'object' ? res : {};
  // 兼容 {ok, data} 包裹的队列结果，以及直接传入结果数据的旧调用。
  const d = r.data && typeof r.data === 'object' ? r.data : r;
  const result = d.result && typeof d.result === 'object' ? d.result : {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const len = (v) => (Array.isArray(v) ? v.length : 0);
  const looksProtocolSummary = (s) => s && typeof s === 'object' && !Array.isArray(s)
    && ['total', 'succeeded', 'failed', 'skipped', 'warnings'].some((k) => typeof s[k] === 'number');
  // 只认真正的协议 summary；旧工具的业务字段 result.summary（如 PDF 体检的 {pages,...}）不能劫持回退（复核 R5P-06）。
  const given = [d.summary, r.summary, result.summary].find(looksProtocolSummary);
  if (given) {
    return {
      total: num(given.total), succeeded: num(given.succeeded), failed: num(given.failed),
      skipped: num(given.skipped), warnings: num(given.warnings),
    };
  }
  // 旧数据回退：只取第一个非空数组计成功/失败/跳过（与主进程 summary 的统计口径一致）。
  const outputs = len(d.outputs);
  let itemTotal = 0; let itemFailed = 0; let itemSkipped = 0;
  for (const key of ['items', 'files', 'images']) {
    if (!Array.isArray(result[key]) || !result[key].length) continue;
    itemTotal = result[key].length;
    for (const it of result[key]) {
      if (it && typeof it === 'object' && it.skipped === true) itemSkipped += 1;
      else if (it && typeof it === 'object' && it.ok === false) itemFailed += 1;
    }
    break;
  }
  const listFailed = Math.max(
    len(result.failedFiles), len(result.failed), len(result.errors),
    len(d.failedFiles), len(d.failed), len(d.errors),
    r.ok === false ? 1 : 0,
  );
  const failed = Math.max(num(d.failed), num(r.historyItem && r.historyItem.failed), itemFailed, listFailed);
  const skipped = Math.max(num(d.skipped), len(d.skipped), num(result.skipped), len(result.skipped), itemSkipped, num(result.notStarted));
  const total = Math.max(num(d.total), num(d.totalCount), itemTotal, outputs + failed + skipped, failed + skipped);
  const succeeded = Math.max(0, total - failed - skipped);
  const warnings = Math.max(len(d.warnings), len(result.warnings), len(r.warnings));
  return { total, succeeded, failed, skipped, warnings };
}

/**
 * 高风险动作确认判定（纯函数）：只在真正会修改磁盘/移动文件时返回确认信息，预览与默认值返回 null。
 * - batch-rename：原地改名（inPlace===true）且不是预览（dryRun!==true）
 * - file-organize：实际移动（dryRun===false）
 * - file-duplicates：action==='move'
 */
function dangerousRunInfo(toolId, options) {
  const o = options && typeof options === 'object' ? options : {};
  const truthy = (v) => v === true || v === 1 || ['true', '1', 'yes', 'on'].includes(String(v == null ? '' : v).trim().toLowerCase());
  const falsy = (v) => v === false || v === 0 || ['false', '0', 'no', 'off'].includes(String(v == null ? '' : v).trim().toLowerCase());
  if (toolId === 'batch-rename') {
    if (truthy(o.inPlace) && !truthy(o.dryRun)) {
      return { kind: 'in-place-rename', titleKey: 'safety.renameTitle', bodyKey: 'safety.renameBody' };
    }
  } else if (toolId === 'file-organize') {
    if (falsy(o.dryRun)) {
      return { kind: 'organize-move', titleKey: 'safety.organizeTitle', bodyKey: 'safety.organizeBody' };
    }
  } else if (toolId === 'file-duplicates') {
    // 核心用 pickEnum trim+lowercase 识别 move；导入预设的 action 可能写成 "MOVE"/" move "，确认判定必须同口径（复核 R5P-01）。
    if (String(o.action == null ? '' : o.action).trim().toLowerCase() === 'move') {
      return { kind: 'duplicate-move', titleKey: 'safety.duplicatesTitle', bodyKey: 'safety.duplicatesBody' };
    }
  }
  return null;
}
/* ==== S8-UI-PURE-END ==== */

/* ---------- 填写表单（pdf-fill-form）：点选填写 UI ---------- */
function formValuesFilledCount() {
  const fv = (state.tool && state.tool.formValues) || {};
  let n = 0;
  for (const v of Object.values(fv)) {
    if (typeof v === 'boolean') n += 1;
    else if (Array.isArray(v)) { if (v.length) n += 1; }
    else if (v != null && String(v).trim() !== '') n += 1;
  }
  return n;
}
function updateFormFilledCountDom() {
  const el = document.getElementById('formFilledCount');
  if (el) el.textContent = t('form.filledCount', { n: formValuesFilledCount() });
}
function renderFormFieldControl(f, idx) {
  const name = String((f && f.name) || '');
  const type = String((f && f.type) || 'text');
  const fv = (state.tool.formValues || {});
  const touched = Object.prototype.hasOwnProperty.call(fv, name);
  const baseVal = type === 'checkbox' ? !!(f && (f.checked != null ? f.checked : f.value)) : (f && f.value != null ? f.value : '');
  const cur = touched ? fv[name] : (type === 'optionlist' && Array.isArray(f && f.selected) ? f.selected.slice() : baseVal);
  const id = `ff-${idx}`;
  const labelHtml = `<label class="ff-label" for="${id}"><span class="ff-name">${esc(name || '—')}</span></label>`;
  if (f && f.readOnly) {
    let shown = '';
    if (type === 'checkbox') shown = cur ? '✓' : '—';
    else if (Array.isArray(cur)) shown = cur.join(', ');
    else if (type === 'button' || type === 'signature') shown = '';
    else shown = String(cur == null ? '' : cur);
    return `<div class="form-field is-readonly" data-field-row="${esc(name)}">
      <div class="ff-label"><span class="ff-name">${esc(name || '—')}</span><span class="badge badge-muted">${esc(t('form.readOnly'))}</span></div>
      <div class="ff-readonly" title="${esc(shown)}">${esc(shown || '—')}</div>
    </div>`;
  }
  if (type === 'checkbox') {
    return `<label class="form-field form-check" for="${id}" data-field-row="${esc(name)}">
      <input type="checkbox" id="${id}" data-change="form-field" data-field="${esc(name)}" data-field-kind="checkbox" ${cur ? 'checked' : ''}>
      <span class="ff-name">${esc(name || '—')}</span>
    </label>`;
  }
  if (type === 'dropdown' || type === 'radio' || type === 'optionlist') {
    const options = Array.isArray(f && f.options) ? f.options.map(String) : [];
    if (!options.length) {
      return `<div class="form-field is-readonly" data-field-row="${esc(name)}"><div class="ff-label"><span class="ff-name">${esc(name || '—')}</span><span class="badge badge-muted">${esc(type)}</span></div><div class="small muted">${esc(t('form.unsupportedField'))}</div></div>`;
    }
    const multi = type === 'optionlist' || (type === 'dropdown' && f && f.multiSelect === true);
    const chosen = new Set((Array.isArray(cur) ? cur : (cur === '' || cur == null ? [] : [cur])).map(String));
    const optsHtml = (multi ? '' : `<option value="">—</option>`) + options.map((o) => `<option value="${esc(o)}" ${chosen.has(o) ? 'selected' : ''}>${esc(o)}</option>`).join('');
    return `<div class="form-field" data-field-row="${esc(name)}">
      ${labelHtml}
      <div class="ff-control">
        <select id="${id}" data-change="form-field" data-field="${esc(name)}" data-field-kind="${esc(type)}" ${multi ? 'multiple size="3"' : ''}>${optsHtml}</select>
        ${multi ? `<div class="small muted">${esc(t('form.multiHint'))}</div>` : ''}
      </div>
    </div>`;
  }
  if (type === 'text') {
    return `<div class="form-field" data-field-row="${esc(name)}">
      ${labelHtml}
      <div class="ff-control"><input type="text" id="${id}" data-change="form-field" data-field="${esc(name)}" data-field-kind="text" value="${esc(cur == null ? '' : String(cur))}" autocomplete="off"></div>
    </div>`;
  }
  return `<div class="form-field is-readonly" data-field-row="${esc(name)}"><div class="ff-label"><span class="ff-name">${esc(name || '—')}</span><span class="badge badge-muted">${esc(type)}</span></div><div class="small muted">${esc(t('form.unsupportedField'))}</div></div>`;
}
function renderFormFieldsInner() {
  const tl = toolById(state.tool.id);
  if (!tl || tl.id !== 'pdf-fill-form') return '';
  const ts = state.tool;
  const f = ts.form;
  if (!ts.files.length || ts.files.length > 1) return `<div class="small muted">${esc(t('form.chooseFile'))}</div>`;
  if (!f || f.for !== ts.files[0]) return `<div class="small muted">${esc(t('form.chooseFile'))}</div>`;
  if (f.loading) return `<div class="small muted">${esc(t('form.loading'))}</div>`;
  if (f.error) return `<div class="note note-warn">${esc(t('form.error', { msg: f.error }))}</div>`;
  if (f.note) {
    const key = f.note === 'xfa' ? 'form.xfa' : f.note === 'encrypted' ? 'form.encrypted' : f.note === 'unavailable' ? 'form.unavailable' : 'form.none';
    return `<div class="small muted">${esc(t(key))}</div>`;
  }
  if (!Array.isArray(f.fields) || !f.fields.length) return `<div class="small muted">${esc(t('form.none'))}</div>`;
  return `<div class="form-fields">${f.fields.map((x, i) => renderFormFieldControl(x, i)).join('')}</div>
    <div class="small muted form-note" id="formFilledCount">${esc(t('form.filledCount', { n: formValuesFilledCount() }))}</div>
    <div class="small muted form-note">${esc(t('form.requiredNote'))} ${esc(t('form.manualOverrides'))}</div>`;
}
function updateFormPanelDom() {
  const box = document.getElementById('formFieldsBox');
  if (box) box.innerHTML = renderFormFieldsInner();
}
let _formLoadSeq = 0;
async function refreshFormFields() {
  const tl = toolById(state.tool.id);
  if (!tl || tl.id !== 'pdf-fill-form') return;
  const ts = state.tool;
  const path = ts.files && ts.files.length ? ts.files[0] : '';
  const seq = ++_formLoadSeq;
  const prevFor = ts.form && ts.form.for;
  // 只有"从旧文件换到新文件"才清空；草稿恢复/手动刷新同一文件时保留已填值
  if (prevFor && prevFor !== path) ts.formValues = {};
  if (!path) { ts.form = null; updateFormPanelDom(); return; }
  ts.form = { for: path, loading: true, fields: [], count: 0, note: '', error: null };
  updateFormPanelDom();
  let res = null; let err = null;
  try { res = await call('form-fields', { path, password: (ts.options && ts.options.password) || '' }); }
  catch (e) { err = e; }
  if (!err && res && res.ok === false && res.error) err = { code: res.error.code || 'GENERIC', message: res.error.message || '' };
  if (seq !== _formLoadSeq) return;
  if (state.tool !== ts || state.tool.id !== 'pdf-fill-form' || (ts.files[0] || '') !== path) return;
  if (err) {
    const code = String(err.code || '');
    if (code === 'BAD_ACTION' || code === 'BAD_TOOL') ts.form = { for: path, loading: false, fields: [], count: 0, note: 'unavailable', error: null };
    else if (code === 'ENCRYPTED_PDF' || code === 'PASSWORD_REQUIRED' || code === 'BAD_PASSWORD') ts.form = { for: path, loading: false, fields: [], count: 0, note: 'encrypted', error: null };
    else if (code === 'XFA_FORM') ts.form = { for: path, loading: false, fields: [], count: 0, note: 'xfa', error: null };
    else if (code === 'NO_FIELDS' || code === 'NO_FIELDS_FOUND') ts.form = { for: path, loading: false, fields: [], count: 0, note: 'none', error: null };
    else ts.form = { for: path, loading: false, fields: [], count: 0, note: 'error', error: errMsg(err) };
  } else {
    const data = (res && res.data && typeof res.data === 'object') ? res.data : (res || {});
    const fields = Array.isArray(data.fields) ? data.fields : [];
    const note = String(data.note || (res && res.note) || '');
    if (/xfa/i.test(note)) ts.form = { for: path, loading: false, fields: [], count: 0, note: 'xfa', error: null };
    else ts.form = { for: path, loading: false, fields, count: fields.length, note: fields.length ? '' : 'none', error: null };
  }
  // 换文件后清掉不再存在的字段值；只读字段永不进入 formValues
  if (ts.form && ts.form.fields && ts.form.fields.length) {
    const allowed = new Set(ts.form.fields.filter((f) => !f.readOnly).map((f) => String(f.name)));
    for (const k of Object.keys(ts.formValues || {})) if (!allowed.has(k)) delete ts.formValues[k];
    // 历史"再次处理"带来的 fields 对象：作为点选 UI 的初始已填值（只读字段不参与）
    if (!Object.keys(ts.formValues || {}).length && ts.options && ts.options.fields && typeof ts.options.fields === 'object' && !Array.isArray(ts.options.fields)) {
      const fv = {};
      for (const [k, v] of Object.entries(ts.options.fields)) if (allowed.has(k)) fv[k] = v;
      if (Object.keys(fv).length) ts.formValues = fv;
    }
  } else {
    ts.formValues = {};
  }
  updateFormPanelDom();
  rememberToolDraft();
}
function buildRunOptions(tl, ts) {
  const options = normalizeOptions(tl, ts.options);
  if (tl && tl.id === 'pdf-fill-form') {
    const fv = ts.formValues || {};
    const picked = (options.fields && typeof options.fields === 'object' && !Array.isArray(options.fields)) ? { ...options.fields } : {};
    for (const [k, v] of Object.entries(fv)) {
      if (typeof v === 'boolean') picked[k] = v;
      else if (Array.isArray(v)) { if (v.length) picked[k] = v.slice(); }
      else if (v != null && String(v).trim() !== '') picked[k] = String(v);
    }
    const manual = typeof options.fields === 'string' ? options.fields : '';
    if (Object.keys(picked).length) {
      // 手写「字段名=值」覆盖同名点选字段；其余点选字段进 fields 对象（core 的 normalizeFieldsInput 兼容）
      for (const line of manual.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const idx = line.indexOf('=');
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim();
        if (k) picked[k] = line.slice(idx + 1);
      }
      options.fields = picked;
    }
  }
  if (ts.outDir) options.outDir = ts.outDir;
  return options;
}

/* ---------- S8：页面可视化整理（pdf-visual-organize）工作台 ---------- */
function wbNewItem(path) {
  return { path, loading: false, loaded: false, error: '', tooMany: false, total: 0, thumbs: {}, dims: {}, pages: [], planApplied: false };
}
function wbReadPlan(raw) {
  let obj = raw;
  if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch { obj = null; } }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const pages = [];
  for (const p of Array.isArray(obj.pages) ? obj.pages : []) {
    if (!p || typeof p !== 'object') continue;
    const source = Number(p.source);
    const page = Number(p.page);
    if (!Number.isInteger(source) || source < 0 || !Number.isInteger(page) || page < 1) continue;
    const rot = Number(p.rotate) || 0;
    pages.push({ source, page, rotate: [0, 90, 180, 270].includes(rot) ? rot : 0 });
  }
  if (!pages.length) return null;
  const splits = uniq((Array.isArray(obj.splits) ? obj.splits : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1)).sort((a, b) => a - b);
  return { pages, splits };
}
function wbState(ts) {
  const files = (ts.files || []).map(String);
  const key = files.join('\u0001');
  let wb = ts.wb;
  if (!wb) {
    wb = ts.wb = { key, active: 0, items: {}, restore: wbReadPlan(ts.options && ts.options.plan) };
  } else if (wb.key !== key) {
    const prev = wb.items || {};
    const items = {};
    for (const p of files) items[p] = prev[p] || wbNewItem(p);
    wb.items = items; wb.key = key;
  }
  if (!wb.items || typeof wb.items !== 'object') wb.items = {};
  for (const p of files) if (!wb.items[p]) wb.items[p] = wbNewItem(p);
  wb.active = Math.max(0, Math.min(Math.max(0, files.length - 1), Number(wb.active) || 0));
  return wb;
}
function wbWritePlan(ts) {
  const wb = wbState(ts);
  const plan = buildPdfPlanFromFiles(ts.files || [], wb.items);
  if (!(ts.files || []).length) {
    // 没有输入文件时不写空计划（避免把默认选项变成“已修改”）
    if (!ts.options) ts.options = {};
    if (String(ts.options.plan || '') !== '') {
      ts.options.plan = '';
      const el0 = document.getElementById('opt-pdf-visual-organize-plan');
      if (el0 && document.activeElement !== el0) el0.value = '';
      rememberToolDraft();
    }
    return plan;
  }
  const text = JSON.stringify(plan);
  if (!ts.options) ts.options = {};
  const changed = String(ts.options.plan == null ? '' : ts.options.plan) !== text;
  ts.options.plan = text;
  const el = document.getElementById('opt-pdf-visual-organize-plan');
  if (el && document.activeElement !== el && el.value !== text) el.value = text;
  if (changed) rememberToolDraft();
  return plan;
}
function wbApplyRestoreToItem(wb, ts, it) {
  const plan = wb.restore;
  if (!plan) return;
  const files = (ts.files || []).map(String);
  const si = files.indexOf(it.path);
  if (si < 0) return;
  const wanted = plan.pages.filter((p) => p.source === si);
  if (!wanted.length) return;
  const byPage = new Map((it.pages || []).map((p) => [p.page, p]));
  const used = new Set();
  const next = [];
  for (const w of wanted) {
    const cur = byPage.get(w.page);
    if (!cur || used.has(w.page)) continue;
    used.add(w.page);
    next.push({ page: cur.page, rotate: w.rotate, deleted: false, splitAfter: !!cur.splitAfter });
  }
  for (const p of it.pages || []) if (!used.has(p.page)) next.push(Object.assign({}, p, { deleted: true }));
  if (next.length) it.pages = next;
}
function wbApplyRestoreSplits(wb, ts) {
  const plan = wb.restore;
  if (!plan) return;
  const files = (ts.files || []).map(String);
  for (const p of files) { const it = wb.items[p]; if (it) for (const pg of it.pages || []) pg.splitAfter = false; }
  const want = new Set(plan.splits || []);
  let pos = 0;
  for (const p of files) {
    const it = wb.items[p]; if (!it) continue;
    for (const pg of it.pages || []) {
      if (pg.deleted) continue;
      pos += 1;
      if (want.has(pos)) pg.splitAfter = true;
    }
  }
}
function wbOnLoaded(ts, path, data) {
  const wb = wbState(ts);
  const it = wb.items[path];
  if (!it) return;
  const rawPages = Array.isArray(data.pages) ? data.pages : [];
  const total = Number(data.total) || rawPages.length;
  it.loading = false;
  if (total > WB_PAGE_LIMIT || rawPages.length > WB_PAGE_LIMIT) {
    it.tooMany = true; it.loaded = false; it.total = total; it.pages = []; it.thumbs = {}; it.planApplied = true;
  } else {
    it.loaded = true; it.error = ''; it.tooMany = false;
    const thumbs = {}; const dims = {}; const nums = [];
    for (const pg of rawPages) {
      const n = Number(pg && pg.index);
      if (!Number.isInteger(n) || n < 1 || nums.includes(n)) continue;
      nums.push(n);
      thumbs[n] = pg && typeof pg.dataUrl === 'string' ? pg.dataUrl : '';
      dims[n] = { width: Number(pg && pg.width) || 0, height: Number(pg && pg.height) || 0 };
    }
    it.thumbs = thumbs; it.dims = dims; it.total = nums.length || total;
    const known = new Map((it.pages || []).map((p) => [p.page, p]));
    const pages = [];
    for (const p of it.pages || []) if (nums.includes(p.page)) pages.push(p);
    for (const n of nums) if (!known.has(n)) pages.push({ page: n, rotate: 0, deleted: false, splitAfter: false });
    it.pages = pages;
    if (wb.restore && !it.planApplied) {
      wbApplyRestoreToItem(wb, ts, it);
      wbApplyRestoreSplits(wb, ts);
    }
    it.planApplied = true;
  }
  if (wb.restore) {
    const files = (ts.files || []).map(String);
    const done = files.every((p) => { const x = wb.items[p]; return !x || x.loaded || x.error || x.tooMany || x.planApplied; });
    if (done) wb.restore = null;
  }
  wbWritePlan(ts);
  updateWorkbenchDom(ts);
}
async function wbLoadItem(ts, path, force) {
  const wb = wbState(ts);
  const it = wb.items[path];
  if (!it || it.loading) return;
  if (it.loaded && !force) return;
  it.loading = true; it.error = ''; it.tooMany = false;
  updateWorkbenchDom(ts);
  let res = null; let err = null;
  try { res = await call('pdf-thumbs', { path, password: String((ts.options && ts.options.password) || '') }); }
  catch (e) { err = e; }
  if (state.tool !== ts || ts.id !== 'pdf-visual-organize') return;
  if (wbState(ts).items[path] !== it) return;
  if (err) {
    it.loading = false;
    const code = String((err && err.code) || '');
    it.error = code === 'BAD_ACTION' || code === 'BAD_TOOL' ? t('org.unavailable') : errMsg(err);
    updateWorkbenchDom(ts);
    return;
  }
  const data = (res && typeof res === 'object') ? (res.data && typeof res.data === 'object' ? res.data : res) : {};
  wbOnLoaded(ts, path, data);
}
function wbEnsureLoaded(ts) {
  if (!ts || ts.id !== 'pdf-visual-organize') return;
  const wb = wbState(ts);
  for (const p of (ts.files || []).map(String)) {
    const it = wb.items[p];
    if (!it || it.loading || it.loaded || it.tooMany || it.error) continue;
    wbLoadItem(ts, p, false);
  }
}
function wbTabsHtml(ts, wb) {
  return (ts.files || []).map((p, i) => {
    const it = wb.items[p] || {};
    const n = Array.isArray(it.pages) ? it.pages.filter((x) => !x.deleted).length : 0;
    const tag = it.loading ? t('org.tabLoading') : it.tooMany ? t('org.tabTooMany') : it.error ? '!' : it.loaded ? String(n) : '…';
    return `<button type="button" id="wbTab-${i}" class="wb-tab ${i === wb.active ? 'is-active' : ''}" data-act="wb-tab" data-idx="${i}" data-testid="wb-tab-${i}" title="${esc(p)}"><span class="wb-tab-name">${esc(baseName(p))}</span><span class="wb-tab-n">${esc(tag)}</span></button>`;
  }).join('');
}
function renderWorkbenchBody(ts, wb) {
  const files = (ts.files || []).map(String);
  if (!files.length) return `<div class="wb-empty" data-testid="wb-empty">${esc(t('org.needFiles'))}</div>`;
  const it = wb.items[files[wb.active]];
  if (!it) return `<div class="wb-empty" data-testid="wb-empty">${esc(t('org.needFiles'))}</div>`;
  if (it.loading) return `<div class="wb-loading" data-testid="wb-loading">${esc(t('org.loading'))}</div>`;
  if (it.tooMany) return `<div class="note note-warn" data-testid="wb-too-many">${esc(t('org.tooMany', { n: WB_PAGE_LIMIT }))}</div>`;
  if (it.error) return `<div class="note note-danger" data-testid="wb-error"><div>${esc(it.error)}</div><button type="button" class="btn btn-sm" data-act="wb-retry" data-testid="wb-retry">${esc(t('org.retry'))}</button></div>`;
  if (!it.loaded || !it.pages.length) return `<div class="wb-empty" data-testid="wb-empty">${esc(t('org.empty'))}</div>`;
  const live = it.pages.filter((p) => !p.deleted);
  const dead = it.pages.filter((p) => p.deleted);
  const splitCount = buildPdfPlanFromFiles(ts.files || [], wb.items).splits.length;
  const cards = it.pages.map((pg, idx) => {
    const rot = Number(pg.rotate) || 0;
    const img = it.thumbs[pg.page] || '';
    const btn = (act, label, key, cls) => `<button type="button" class="wb-btn ${cls || ''}" data-act="${act}" data-idx="${idx}" aria-label="${esc(t('org.' + key))}" title="${esc(t('org.' + key))}">${label}</button>`;
    const acts = pg.deleted
      ? `<button type="button" class="wb-btn wb-btn-wide" data-act="wb-restore" data-idx="${idx}" aria-label="${esc(t('org.restore'))}" title="${esc(t('org.restore'))}">${esc(t('org.restore'))}</button>`
      : `${btn('wb-first', '«', 'first')}${btn('wb-up', '↑', 'up')}${btn('wb-down', '↓', 'down')}${btn('wb-last', '»', 'last')}${btn('wb-rotate', '⟳', 'rotate')}<button type="button" class="wb-btn wb-btn-wide ${pg.splitAfter ? 'is-on' : ''}" data-act="wb-split" data-idx="${idx}" aria-pressed="${pg.splitAfter ? 'true' : 'false'}" aria-label="${esc(t('org.split'))}" title="${esc(t('org.split'))}">${esc(t('org.splitShort'))}</button>${btn('wb-delete', '✕', 'delete', 'danger')}`;
    return `<div class="wb-page ${pg.deleted ? 'is-deleted' : ''}" draggable="${pg.deleted ? 'false' : 'true'}" data-wb-page data-idx="${idx}" data-testid="wb-page-${idx}">
      <div class="wb-thumb" data-wb-thumb>${img ? `<img src="${esc(img)}" alt="${esc(t('org.pageAlt', { n: pg.page }))}" draggable="false"${rot ? ` style="transform:rotate(${rot}deg)"` : ''}>` : ''}${pg.splitAfter && !pg.deleted ? `<span class="wb-split-flag" title="${esc(t('org.split'))}">${esc(t('org.splitFlag'))}</span>` : ''}</div>
      <div class="wb-page-meta"><span class="wb-page-num">${esc(t('org.page', { n: pg.page }))}</span>${rot ? `<span class="badge badge-soft">${rot}°</span>` : ''}</div>
      <div class="wb-page-acts">${acts}</div>
    </div>`;
  }).join('');
  return `<div class="wb-bar"><span class="small muted" data-testid="wb-summary">${esc(t('org.summary', { total: it.pages.length, live: live.length, dead: dead.length, splits: splitCount }))}</span><span class="small muted">${esc(t('org.hint'))}</span></div>
    <div class="wb-grid">${cards}</div>
    ${!live.length ? `<div class="wb-empty">${esc(t('org.allDeleted'))}</div>` : ''}`;
}
function updateWorkbenchDom(ts) {
  const wb = ts && ts.wb;
  if (!wb) return;
  const body = document.getElementById('wbBody');
  const active = document.activeElement;
  const keep = active && active.dataset && active.dataset.act
    ? { act: String(active.dataset.act), idx: active.dataset.idx == null ? '' : String(active.dataset.idx) }
    : null;
  const gridOld = body && body.querySelector ? body.querySelector('.wb-grid') : null;
  const scrollTop = gridOld ? gridOld.scrollTop : 0;
  if (body) body.innerHTML = renderWorkbenchBody(ts, wb);
  const tabs = document.getElementById('wbTabs');
  if (tabs) tabs.innerHTML = wbTabsHtml(ts, wb);
  // 局部刷新保持页网格滚动位置与键盘焦点（不整页重绘）
  if (body) {
    const grid = body.querySelector ? body.querySelector('.wb-grid') : null;
    if (grid && scrollTop) grid.scrollTop = scrollTop;
    if (keep && body.querySelectorAll) {
      for (const b of body.querySelectorAll('[data-act]')) {
        if (b.dataset && String(b.dataset.act) === keep.act && String(b.dataset.idx == null ? '' : b.dataset.idx) === keep.idx) {
          try { b.focus({ preventScroll: true }); } catch { /* ignore */ }
          break;
        }
      }
    }
  }
}
function renderPdfWorkbenchPanel() {
  const ts = state.tool;
  const wb = wbState(ts);
  wbWritePlan(ts);
  const hasFiles = (ts.files || []).length > 0;
  return `<section class="wb-panel" id="pdfWorkbenchPanel" data-testid="pdf-workbench-panel">
    <div class="wb-head"><div><div class="panel-title">${esc(t('org.title'))}</div><div class="panel-sub">${esc(t('org.sub'))}</div></div>
      <button type="button" class="btn btn-sm" data-act="wb-reload" data-testid="wb-reload" ${hasFiles ? '' : 'disabled'}>${esc(t('org.reload'))}</button></div>
    ${hasFiles ? `<div class="wb-tabs" id="wbTabs">${wbTabsHtml(ts, wb)}</div>` : ''}
    <div id="wbBody" data-testid="wb-body">${renderWorkbenchBody(ts, wb)}</div>
  </section>`;
}
function wbPageAction(ts, act, idx) {
  const wb = wbState(ts);
  const files = (ts.files || []).map(String);
  const it = wb.items[files[wb.active]];
  if (!it) return;
  const pages = it.pages || [];
  const i = Number(idx);
  if (!(i >= 0 && i < pages.length)) return;
  const pg = pages[i];
  if (act === 'wb-rotate') { if (pg.deleted) return; pg.rotate = ((Number(pg.rotate) || 0) + 90) % 360; }
  else if (act === 'wb-delete') { pg.deleted = true; }
  else if (act === 'wb-restore') { pg.deleted = false; }
  else if (act === 'wb-split') { if (pg.deleted) return; pg.splitAfter = !pg.splitAfter; }
  else if (act === 'wb-up') {
    if (pg.deleted) return;
    let j = i - 1; while (j >= 0 && pages[j].deleted) j -= 1;
    if (j >= 0) { const x = pages[j]; pages[j] = pages[i]; pages[i] = x; }
  } else if (act === 'wb-down') {
    if (pg.deleted) return;
    let j = i + 1; while (j < pages.length && pages[j].deleted) j += 1;
    if (j < pages.length) { const x = pages[j]; pages[j] = pages[i]; pages[i] = x; }
  } else if (act === 'wb-first') {
    if (pg.deleted) return;
    let j = 0; while (j < pages.length && pages[j].deleted) j += 1;
    if (j < i) { pages.splice(i, 1); pages.splice(j, 0, pg); }
  } else if (act === 'wb-last') {
    if (pg.deleted) return;
    if (i < pages.length - 1) { pages.splice(i, 1); pages.push(pg); }
  } else return;
  wbWritePlan(ts);
  updateWorkbenchDom(ts);
}
function wbMovePage(ts, from, insertAt) {
  const wb = wbState(ts);
  const files = (ts.files || []).map(String);
  const it = wb.items[files[wb.active]];
  if (!it) return;
  const pages = it.pages || [];
  const i = Number(from);
  if (!(i >= 0 && i < pages.length) || pages[i].deleted) return;
  const moved = pages[i];
  pages.splice(i, 1);
  let at = Math.max(0, Math.min(pages.length, Number(insertAt) || 0));
  if (i < at) at = Math.max(0, at - 1);
  pages.splice(at, 0, moved);
  wbWritePlan(ts);
  updateWorkbenchDom(ts);
}
function wbSyncAndLoad(ts) {
  if (!ts || ts.id !== 'pdf-visual-organize') return;
  wbState(ts);
  wbEnsureLoaded(ts);
  wbWritePlan(ts);
  updateWorkbenchDom(ts);
}

/* ---------- S8：image-pipeline 可视化步骤构建器 ---------- */
function pipelineMode(ts) {
  return String((ts.options && ts.options.stepsMode) || 'visual') === 'advanced' ? 'advanced' : 'visual';
}
function pipelineState(ts) {
  const text = String(ts.options && ts.options.steps != null ? ts.options.steps : '');
  if (!ts.pipe || ts.pipe.text !== text || !ts.pipe.parsed) ts.pipe = { text, parsed: parsePipelineSteps(text) };
  return ts.pipe.parsed;
}
function pipeOpLabel(op) { return t('pipe.op.' + op); }
function pipeParseErrorText(parsed) {
  if (parsed && parsed.error === 'empty') return t('pipe.empty');
  if (parsed && parsed.line) return t('pipe.parseError', { n: parsed.line });
  return t('pipe.parseErrorNoLine');
}
function pipeInputHtml(step, i, field, opts) {
  const o = opts || {};
  const id = `pipe-${i}-${field}`;
  const val = step[field] == null ? '' : String(step[field]);
  if (o.kind === 'select') {
    const choices = (o.choices || []).map((c) => `<option value="${esc(c[0])}" ${String(c[0]) === val ? 'selected' : ''}>${esc(c[1])}</option>`).join('');
    return `<select id="${id}" data-change="pipe-field" data-idx="${i}" data-field="${field}">${choices}</select>`;
  }
  const typeAttr = o.kind === 'number' ? 'number' : 'text';
  const extra = o.kind === 'number' ? ` min="${o.min != null ? o.min : ''}" max="${o.max != null ? o.max : ''}" step="${o.step != null ? o.step : 'any'}"` : '';
  return `<input type="${typeAttr}" id="${id}" data-input="pipe-field" data-change="pipe-field" data-idx="${i}" data-field="${field}" value="${esc(val)}" placeholder="${esc(o.placeholder || '')}" autocomplete="off"${extra}>`;
}
function pipeFieldHtml(step, i, field, label, opts) {
  const hint = opts && opts.hint ? `<span class="pipe-field-hint">${esc(opts.hint)}</span>` : '';
  return `<label class="pipe-field" for="pipe-${i}-${field}"><span class="pipe-field-label">${esc(label)}</span>${pipeInputHtml(step, i, field, opts)}${hint}</label>`;
}
function pipeCheckHtml(step, i, field, label) {
  return `<label class="pipe-field pipe-field-check" for="pipe-${i}-${field}"><input type="checkbox" id="pipe-${i}-${field}" data-change="pipe-field" data-idx="${i}" data-field="${field}" ${step[field] === true || step[field] === 'true' ? 'checked' : ''}><span>${esc(label)}</span></label>`;
}
function pipeFieldsHtml(step, i) {
  const F = (field, label, opts) => pipeFieldHtml(step, i, field, label, opts);
  switch (step.op) {
    case 'resize': {
      const mode = String(step.mode || 'fit');
      const modeSel = F('mode', t('pipe.field.mode'), { kind: 'select', choices: [['fit', t('pipe.mode.fit')], ['fill', t('pipe.mode.fill')], ['stretch', t('pipe.mode.stretch')], ['percent', t('pipe.mode.percent')]] });
      if (mode === 'percent') return `${modeSel}${F('percent', t('pipe.field.percent'), { kind: 'number', placeholder: '50', min: 1, max: 1000 })}`;
      return `${modeSel}${F('width', t('pipe.field.width'), { kind: 'number', placeholder: '800', min: 1 })}${F('height', t('pipe.field.height'), { kind: 'number', placeholder: t('pipe.field.auto'), min: 1, hint: t('pipe.field.heightHint') })}${pipeCheckHtml(step, i, 'allowEnlarge', t('pipe.field.allowEnlarge'))}`;
    }
    case 'crop':
      return `${F('left', t('pipe.field.left'), { placeholder: t('pipe.field.zeroPct') })}${F('top', t('pipe.field.top'), { placeholder: t('pipe.field.zeroPct') })}${F('right', t('pipe.field.right'), { placeholder: t('pipe.field.zeroPct') })}${F('bottom', t('pipe.field.bottom'), { placeholder: t('pipe.field.zeroPct') })}`;
    case 'rotate': {
      const deg = String(step.deg == null ? '' : step.deg);
      const base = [['90', '90°'], ['180', '180°'], ['270', '270°']];
      const choices = ['90', '180', '270'].includes(deg) ? base : base.concat([[deg || '90', `${deg || '90'}°`]]);
      return F('deg', t('pipe.field.angle'), { kind: 'select', choices });
    }
    case 'watermark':
      return `${F('text', t('pipe.field.text'), { placeholder: t('pipe.field.textPh') })}${F('position', t('pipe.field.position'), { kind: 'select', choices: [['top-left', t('pipe.pos.tl')], ['top-right', t('pipe.pos.tr')], ['bottom-left', t('pipe.pos.bl')], ['bottom-right', t('pipe.pos.br')], ['center', t('pipe.pos.center')]] })}${F('opacity', t('pipe.field.opacity'), { kind: 'number', min: 0, max: 1, step: '0.05' })}${F('fontSize', t('pipe.field.fontSize'), { kind: 'number', min: 6, max: 5000, placeholder: t('pipe.field.auto') })}${F('color', t('pipe.field.color'), { placeholder: '#ffffff' })}`;
    case 'compress':
      return `${F('targetBytes', t('pipe.field.target'), { placeholder: '300KB / 307200' })}${F('quality', t('pipe.field.quality'), { kind: 'number', min: 1, max: 100 })}`;
    case 'convert':
      return `${F('format', t('pipe.field.format'), { kind: 'select', choices: [['jpeg', 'JPEG'], ['png', 'PNG'], ['webp', 'WebP']] })}${F('quality', t('pipe.field.quality'), { kind: 'number', min: 1, max: 100 })}`;
    default:
      return `<div class="small muted pipe-no-params">${esc(t('pipe.noParams'))}</div>`;
  }
}
function renderPipelinePreview(ts) {
  const pv = ts.pipePreview;
  if (!pv) return `<div class="small muted">${esc(t('pipe.previewIdle'))}</div>`;
  if (pv.loading) return `<div class="small muted" data-testid="pipe-preview-loading">${esc(t('pipe.previewLoading'))}</div>`;
  if (pv.error) return `<div class="note note-danger" data-testid="pipe-preview-error">${esc(t('pipe.previewFailed', { msg: pv.error }))}</div>`;
  if (!pv.dataUrl) return '';
  const meta = [];
  if (pv.width && pv.height) meta.push(`${pv.width}×${pv.height}`);
  if (pv.format) meta.push(String(pv.format).toUpperCase());
  if (Number(pv.outputBytes) > 0) meta.push(fmtBytes(pv.outputBytes));
  return `<div class="pipe-preview-box" data-testid="pipe-preview-result"><img src="${esc(pv.dataUrl)}" alt="${esc(t('pipe.previewAlt'))}" draggable="false"><div class="small muted">${esc(t('pipe.previewMeta', { meta: meta.join(' · ') }))}</div></div>`;
}
function updatePipelinePreviewDom(ts) {
  const box = document.getElementById('pipePreviewBox');
  if (box) box.innerHTML = renderPipelinePreview(ts);
}
let _pipePreviewTimer = 0;
function schedulePipelinePreview(ts, force, wait) {
  if (!ts || ts.id !== 'image-pipeline') return;
  if (!force && !ts.pipePreview) return;
  if (_pipePreviewTimer) clearTimeout(_pipePreviewTimer);
  ts.pipePreview = Object.assign({}, ts.pipePreview || {}, { loading: true, error: '' });
  updatePipelinePreviewDom(ts);
  _pipePreviewTimer = setTimeout(() => { _pipePreviewTimer = 0; runPipelinePreview(ts); }, wait != null ? wait : 420);
}
async function runPipelinePreview(ts) {
  if (state.tool !== ts || ts.id !== 'image-pipeline') return;
  const tl = toolById(ts.id);
  if (!tl) return;
  const files = (ts.files || []).map(String);
  if (!files.length) { ts.pipePreview = { error: t('pipe.needPreviewFile') }; updatePipelinePreviewDom(ts); return; }
  const parsed = pipelineState(ts);
  if (!parsed.ok) { ts.pipePreview = { error: pipeParseErrorText(parsed) }; updatePipelinePreviewDom(ts); return; }
  const options = buildRunOptions(tl, ts);
  const steps = String(options.steps == null ? '' : options.steps);
  ts.pipePreview = Object.assign({}, ts.pipePreview || {}, { loading: true, error: '' });
  updatePipelinePreviewDom(ts);
  let res = null; let err = null;
  try { res = await call('pipeline-preview', { files: [files[0]], options: { steps, format: options.format, quality: options.quality } }); }
  catch (e) { err = e; }
  if (state.tool !== ts || ts.id !== 'image-pipeline') return;
  if (err) {
    const code = String((err && err.code) || '');
    ts.pipePreview = { error: code === 'BAD_ACTION' || code === 'BAD_TOOL' ? t('pipe.previewUnavailable') : errMsg(err) };
    updatePipelinePreviewDom(ts);
    return;
  }
  const data = (res && typeof res === 'object') ? (res.data && typeof res.data === 'object' ? res.data : res) : {};
  if (!data.dataUrl) { ts.pipePreview = { error: t('pipe.previewEmpty') }; updatePipelinePreviewDom(ts); return; }
  ts.pipePreview = { dataUrl: String(data.dataUrl), width: Number(data.width) || 0, height: Number(data.height) || 0, outputBytes: Number(data.outputBytes) || 0, format: String(data.format || ''), error: '' };
  updatePipelinePreviewDom(ts);
}
function renderPipelinePanel() {
  const ts = state.tool;
  const parsed = pipelineState(ts);
  const text = String((ts.options && ts.options.steps) || '');
  const head = `<div class="panel-head"><div><div class="panel-title">${esc(t('pipe.title'))}</div><div class="panel-sub">${esc(t('pipe.sub'))}</div></div></div>`;
  if (!parsed.ok && parsed.error !== 'empty') {
    return `<section class="pipe-panel" id="pipelinePanel" data-testid="pipeline-panel">${head}
      <div class="note note-warn" data-testid="pipe-parse-error">${esc(pipeParseErrorText(parsed))}</div>
      <div class="pipe-tools"><button type="button" class="btn btn-sm" data-act="pipeline-advanced" data-testid="pipeline-advanced">${esc(t('pipe.toAdvanced'))}</button></div>
    </section>`;
  }
  const steps = parsed.ok ? parsed.steps.slice() : [];
  const addOptions = PIPELINE_STEP_OPS.map((op) => `<option value="${esc(op)}">${esc(pipeOpLabel(op))}</option>`).join('');
  const list = steps.map((step, i) => `<div class="pipe-step" data-pipe-step="${i}" data-testid="pipe-step-${i}">
    <div class="pipe-step-head"><span class="pipe-step-n">${i + 1}</span><span class="pipe-step-op">${esc(pipeOpLabel(step.op))}</span><span class="grow"></span>
      <button type="button" class="wb-btn" id="pipe-up-${i}" data-act="pipeline-up" data-idx="${i}" ${i === 0 ? 'disabled' : ''} aria-label="${esc(t('pipe.up'))}" title="${esc(t('pipe.up'))}">↑</button>
      <button type="button" class="wb-btn" id="pipe-down-${i}" data-act="pipeline-down" data-idx="${i}" ${i === steps.length - 1 ? 'disabled' : ''} aria-label="${esc(t('pipe.down'))}" title="${esc(t('pipe.down'))}">↓</button>
      <button type="button" class="btn btn-sm btn-ghost" id="pipe-remove-${i}" data-act="pipeline-remove" data-idx="${i}">${esc(t('common.delete'))}</button>
    </div>
    <div class="pipe-fields">${pipeFieldsHtml(step, i)}</div>
  </div>`).join('');
  return `<section class="pipe-panel" id="pipelinePanel" data-testid="pipeline-panel">${head}
    ${steps.length ? `<div class="pipe-steps">${list}</div>` : `<div class="wb-empty" data-testid="pipe-empty">${esc(t('pipe.emptyHint'))}</div>`}
    <div class="pipe-add"><label class="small muted" for="pipelineAddOp">${esc(t('pipe.addOp'))}</label>
      <select id="pipelineAddOp" data-testid="pipeline-add-op">${addOptions}</select>
      <button type="button" class="btn btn-sm btn-primary" id="pipelineAdd" data-act="pipeline-add" data-testid="pipeline-add" ${steps.length >= PIPELINE_STEP_LIMIT ? 'disabled' : ''}>${esc(t('pipe.add'))}</button>
      <span class="small muted">${esc(t('pipe.limit', { n: PIPELINE_STEP_LIMIT }))}</span>
    </div>
    <div class="pipe-preview" data-testid="pipe-preview">
      <div class="pipe-preview-head"><span class="small muted">${esc(t('pipe.previewTitle'))}</span><span class="grow"></span>
        <button type="button" class="btn btn-sm" data-act="pipeline-preview" data-testid="pipeline-preview" ${(ts.files || []).length ? '' : 'disabled'}>${esc(t('pipe.preview'))}</button></div>
      <div id="pipePreviewBox">${renderPipelinePreview(ts)}</div>
    </div>
    <details class="pipe-text" data-testid="pipe-text"><summary class="small muted">${esc(t('pipe.textSummary'))}</summary><pre id="pipeTextPreview">${esc(text)}</pre></details>
  </section>`;
}
function pipelineFieldChanged(el) {
  const ts = state.tool;
  const tl = toolById(ts && ts.id);
  if (!tl || tl.id !== 'image-pipeline') return;
  const parsed = pipelineState(ts);
  if (!parsed.ok) return;
  const i = Number(el.dataset.idx);
  const field = String(el.dataset.field || '');
  const step = parsed.steps[i];
  if (!step || !field) return;
  if (el.type === 'checkbox') step[field] = !!el.checked;
  else step[field] = el.value;
  const text = serializePipelineSteps(parsed.steps);
  ts.options.steps = text;
  ts.pipe = { text, parsed };
  rememberToolDraft();
  const ta = document.getElementById('opt-image-pipeline-steps');
  if (ta && document.activeElement !== ta && ta.value !== text) ta.value = text;
  const pre = document.getElementById('pipeTextPreview');
  if (pre && pre.textContent !== text) pre.textContent = text;
  if (field === 'mode') scheduleRender();
  schedulePipelinePreview(ts, false);
}
function pipelineMutate(fn) {
  const ts = state.tool;
  const parsed = pipelineState(ts);
  let steps = parsed.ok ? parsed.steps.slice() : (parsed.error === 'empty' ? [] : null);
  if (!steps) return;
  if (fn(steps) === false) return;
  const text = serializePipelineSteps(steps);
  ts.options.steps = text;
  ts.pipe = { text, parsed: steps.length ? { ok: true, steps, error: '', line: 0 } : { ok: false, steps: [], error: 'empty', line: 0 } };
  rememberToolDraft();
  schedulePipelinePreview(ts, false);
  scheduleRender();
}

/* ---------- S8：batch-rename 实时预览 / 撤销 ---------- */
let _renamePreviewTimer = 0;
function renameKeyOf(tl, ts) {
  const files = uniq((ts.files || []).map(String));
  let options = {};
  try { options = buildRunOptions(tl, ts); } catch { options = normalizeOptions(tl, ts.options); }
  return JSON.stringify([files, options]);
}
function scheduleRenamePreview() {
  if (_renamePreviewTimer) clearTimeout(_renamePreviewTimer);
  _renamePreviewTimer = setTimeout(() => { _renamePreviewTimer = 0; runRenamePreview(); }, 320);
}
async function runRenamePreview() {
  const tl = toolById('batch-rename');
  const ts = state.tool;
  if (!tl || !ts || ts.id !== 'batch-rename' || state.route.name !== 'tool' || state.route.id !== 'batch-rename') return;
  const files = uniq((ts.files || []).map(String));
  const options = buildRunOptions(tl, ts);
  const key = JSON.stringify([files, options]);
  if (!files.length) {
    ts.rename = Object.assign({}, ts.rename || {}, { key, loading: false, preview: [], error: '' });
    updateRenamePreviewDom();
    return;
  }
  if (ts.rename && ts.rename.key === key && (ts.rename.loading || Array.isArray(ts.rename.preview))) return;
  ts.rename = Object.assign({}, ts.rename || {}, { key, loading: true, error: '' });
  updateRenamePreviewDom();
  let res = null;
  try { res = await call('rename-preview', { files, options }); }
  catch {
    if (state.tool !== ts || ts.id !== 'batch-rename') return;
    ts.rename = Object.assign({}, ts.rename || {}, { key, loading: false, error: 'preview', preview: null });
    updateRenamePreviewDom();
    return;
  }
  if (state.tool !== ts || ts.id !== 'batch-rename') return;
  if (!ts.rename || ts.rename.key !== key) return;
  const data = (res && typeof res === 'object') ? (res.data && typeof res.data === 'object' ? res.data : res) : {};
  const preview = Array.isArray(data.preview) ? data.preview : [];
  ts.rename = Object.assign({}, ts.rename || {}, { key, loading: false, preview, error: '' });
  updateRenamePreviewDom();
}
function renameReasonText(reason) {
  if (reason == null) return '';
  return noteTextOf(reason) || '';
}
function renderRenamePreviewInner() {
  const ts = state.tool;
  const r = ts.rename || {};
  if (!(ts.files || []).length) return `<div class="small muted">${esc(t('rename.needFiles'))}</div>`;
  if (r.loading) return `<div class="small muted" data-testid="rename-loading">${esc(t('rename.loading'))}</div>`;
  if (r.error) return `<div class="small muted" data-testid="rename-error">${esc(t('rename.previewFailed'))}</div>`;
  const list = Array.isArray(r.preview) ? r.preview : null;
  if (!list) return `<div class="small muted">${esc(t('rename.waiting'))}</div>`;
  if (!list.length) return `<div class="small muted">${esc(t('rename.empty'))}</div>`;
  const skipped = list.filter((x) => x && x.skipped).length;
  const rows = list.map((x) => {
    if (!x || typeof x !== 'object') return '';
    const from = baseName(x.from || '');
    const to = baseName(x.to || '');
    const reason = renameReasonText(x.reason);
    return `<div class="rename-row ${x.skipped ? 'is-skipped' : ''}" data-testid="rename-row"><span class="rename-from" title="${esc(x.from || '')}">${esc(from)}</span><span class="rename-arrow" aria-hidden="true">→</span><span class="rename-to" title="${esc(x.to || '')}">${esc(to || '—')}</span>${x.skipped ? `<span class="badge badge-warn">${esc(t('rename.skipped'))}</span>${reason ? `<span class="rename-reason small muted">${esc(reason)}</span>` : ''}` : ''}</div>`;
  }).join('');
  return `<div class="rename-summary small muted" data-testid="rename-summary">${esc(t('rename.summary', { n: list.length, skipped }))}</div><div class="rename-list" data-testid="rename-list">${rows}</div>`;
}
function renderRenamePanel() {
  const ts = state.tool;
  const undo = ts.rename && ts.rename.undo ? ts.rename.undo : null;
  return `<section class="rename-panel" id="renamePanel" data-testid="rename-panel">
    <div class="panel-head"><div><div class="panel-title">${esc(t('rename.title'))}</div><div class="panel-sub">${esc(t('rename.sub'))}</div></div>
      <button type="button" class="btn btn-sm" data-act="rename-undo" data-testid="rename-undo">${esc(t('rename.undo'))}</button></div>
    <div id="renamePreviewBox">${renderRenamePreviewInner()}</div>
    ${undo ? `<div class="note note-info" data-testid="rename-undo-summary">${esc(t('rename.undoSummary', { restored: undo.restored, skipped: undo.skipped }))}</div>` : ''}
  </section>`;
}
function updateRenamePreviewDom() {
  const box = document.getElementById('renamePreviewBox');
  if (box) box.innerHTML = renderRenamePreviewInner();
}

/* ---------- S8：OCR 校对（ocr-recognize / ocr-scan 的 .txt / .docx 输出项） ---------- */
function ocrResultItems(res) {
  const d = (res && res.data) || {};
  const result = d.result || (res && res.result) || {};
  const items = result.items || result.files || [];
  return Array.isArray(items) ? items : [];
}
function ocrItemForOutput(res, p) {
  return ocrResultItems(res).find((it) => it && it.ok !== false && String(it.output || '') === String(p)) || null;
}
function ocrToolActive() {
  const tl = toolById(state.tool && state.tool.id);
  return !!(tl && (tl.id === 'ocr-recognize' || tl.id === 'ocr-scan'));
}
function ocrProofBtnHtml(p, res) {
  if (!ocrToolActive()) return '';
  const ext = extOfPath(p);
  if (ext !== '.txt' && ext !== '.docx') return '';
  const info = ocrLowInfo(ocrItemForOutput(res, p));
  const badge = info.warn
    ? `<span class="badge badge-warn" data-testid="ocr-low-badge">${esc(info.avg != null ? t('ocr.lowBadge', { n: info.avg }) : t('ocr.lowBadgeShort'))}</span>`
    : '';
  return `${badge}<button type="button" class="btn btn-sm" data-act="ocr-proof" data-path="${esc(p)}" data-testid="ocr-proof">${esc(t('ocr.proof'))}</button>`;
}
async function openOcrProof(path) {
  if (!path) return;
  openModal({ title: t('ocr.proofTitle'), wide: true, body: `<div class="small muted">${esc(t('ocr.loading'))}</div>` });
  let text = null; let err = null;
  try { const r = await call('ocr-proof-read', { path }); text = r && typeof r.text === 'string' ? r.text : ''; }
  catch (e) { err = e; }
  if (err) { closeModal(); toast(errMsg(err)); return; }
  const res = state.tool.result || (state.lastResultByTool && state.lastResultByTool[state.tool.id]) || null;
  const info = ocrLowInfo(res ? ocrItemForOutput(res, path) : null);
  const tips = [];
  if (info.lowLines > 0) tips.push(t('ocr.lowLines', { n: info.lowLines }));
  if (info.avg != null && info.avg < 70) tips.push(t('ocr.lowAvg', { n: info.avg }));
  else if (info.avg != null) tips.push(t('ocr.confidenceAvg', { n: info.avg }));
  const tipHtml = tips.length
    ? `<div class="note ${info.warn ? 'note-warn' : 'note-info'}" data-testid="ocr-confidence-tip">${tips.map((x) => esc(x)).join('<br>')}</div>`
    : '';
  openModal({
    title: t('ocr.proofTitle'),
    wide: true,
    body: `<div class="ocr-proof" data-testid="ocr-proof-editor" data-path="${esc(path)}">
      <div class="small muted ocr-proof-file">${esc(path)}</div>
      ${tipHtml}
      <textarea id="ocrProofText" class="ocr-proof-text" data-testid="ocr-proof-text" spellcheck="false" aria-label="${esc(t('ocr.proofTitle'))}">${esc(text == null ? '' : text)}</textarea>
      <div class="small muted">${esc(t('ocr.proofHint'))}</div>
    </div>`,
    actions: [
      { label: t('common.cancel'), cls: 'btn-ghost', id: 'ocr-proof-cancel', onClick: () => closeModal() },
      {
        label: t('ocr.proofSave'), cls: 'btn-primary', id: 'ocr-proof-save',
        onClick: async () => {
          const el = document.getElementById('ocrProofText');
          const val = el ? el.value : '';
          try { await call('ocr-proof-save', { path, text: val }); closeModal(); toast(t('ocr.proofSaved')); }
          catch (e) { toast(errMsg(e)); }
        },
      },
    ],
  });
}

/* ---------- S8：pdf-repair 逐页可读性检查（按钮触发，不自动调用） ---------- */
function repairTargetOf(ts) {
  const files = (ts.files || []).map(String);
  if (!files.length) return '';
  if (!ts.repairTarget || !files.includes(ts.repairTarget)) ts.repairTarget = files[0];
  return ts.repairTarget;
}
function renderRepairPanel() {
  const ts = state.tool;
  const files = (ts.files || []).map(String);
  const target = repairTargetOf(ts);
  const rc = ts.repairCheck || null;
  const picker = files.length > 1
    ? `<select id="repairTarget" data-change="repair-file" data-testid="repair-file" aria-label="${esc(t('repair.pickFile'))}">${files.map((p) => `<option value="${esc(p)}" ${p === target ? 'selected' : ''}>${esc(baseName(p))}</option>`).join('')}</select>`
    : '';
  let body = '';
  if (!target) body = `<div class="small muted">${esc(t('repair.needFile'))}</div>`;
  else if (rc && rc.path === target && rc.loading) body = `<div class="small muted" data-testid="repair-loading">${esc(t('repair.loading'))}</div>`;
  else if (rc && rc.path === target && rc.error) body = `<div class="note note-danger" data-testid="repair-error">${esc(t('repair.failed', { msg: rc.error }))}</div>`;
  else if (rc && rc.path === target && Array.isArray(rc.pages) && rc.pages.length) {
    const readable = rc.pages.filter((x) => x && x.readable === true).length;
    const list = rc.pages.map((x, i) => {
      const ok = !!(x && x.readable === true);
      const reason = x && x.reason ? (noteTextOf(x.reason) || '') : '';
      return `<div class="repair-row ${ok ? 'is-ok' : 'is-bad'}" data-testid="repair-row"><span class="repair-page">${esc(t('repair.page', { n: Number(x && x.page) || i + 1 }))}</span><span class="badge ${ok ? 'badge-ok' : 'badge-danger'}">${esc(ok ? t('repair.readable') : t('repair.unreadable'))}</span>${reason ? `<span class="small muted repair-reason">${esc(reason)}</span>` : ''}</div>`;
    }).join('');
    body = `<div class="repair-summary small muted" data-testid="repair-summary">${esc(t('repair.summary', { readable, total: rc.pages.length }))}</div><div class="repair-list" data-testid="repair-list">${list}</div>`;
  } else body = `<div class="small muted" data-testid="repair-idle">${esc(t('repair.idle'))}</div>`;
  return `<section class="repair-panel" id="repairPanel" data-testid="repair-panel">
    <div class="repair-head"><div><div class="panel-title">${esc(t('repair.title'))}</div><div class="panel-sub">${esc(t('repair.sub'))}</div></div>
      <div class="repair-actions">${picker}<button type="button" class="btn btn-sm" data-act="repair-check" data-testid="repair-check" ${target ? '' : 'disabled'}>${esc(t('repair.check'))}</button></div></div>
    <div id="repairBox">${body}</div>
  </section>`;
}
async function runRepairCheck() {
  const ts = state.tool;
  const tl = toolById(ts && ts.id);
  if (!tl || tl.id !== 'pdf-repair') return;
  const path = repairTargetOf(ts);
  if (!path) { toast(t('repair.needFile')); return; }
  ts.repairCheck = { path, loading: true, error: '', pages: [], total: 0 };
  scheduleRender();
  let res = null; let err = null;
  try { res = await call('pdf-repair-pages', { path, password: String((ts.options && ts.options.password) || '') }); }
  catch (e) { err = e; }
  if (state.tool !== ts || ts.id !== 'pdf-repair') return;
  if (err) {
    const code = String((err && err.code) || '');
    ts.repairCheck = { path, loading: false, error: code === 'BAD_ACTION' || code === 'BAD_TOOL' ? t('repair.unavailable') : errMsg(err), pages: [], total: 0 };
    scheduleRender();
    return;
  }
  const data = (res && typeof res === 'object') ? (res.data && typeof res.data === 'object' ? res.data : res) : {};
  const pages = Array.isArray(data.pages) ? data.pages : [];
  ts.repairCheck = { path, loading: false, error: '', pages, total: Number(data.total) || pages.length };
  scheduleRender();
}

function renderOptionsPanel(tl) {
  const ts = state.tool;
  const visualSteps = tl.id === 'image-pipeline' && pipelineMode(ts) === 'visual';
  const opts = (tl.options || []).filter((o) => !(visualSteps && o.key === 'steps'));
  const fold = opts.length > 4;
  const primary = fold ? opts.slice(0, 4) : opts;
  const extra = fold ? opts.slice(4) : [];
  const defaults = defaultsFor(tl);
  const extraChanged = extra.filter((o) => JSON.stringify(ts.options[o.key] === undefined ? defaults[o.key] : ts.options[o.key]) !== JSON.stringify(defaults[o.key])).length;
  const prevOpen = state.optMoreOpen[tl.id];
  const moreOpen = prevOpen === undefined ? extraChanged > 0 : !!prevOpen;
  const formPanel = tl.id === 'pdf-fill-form'
    ? `<section class="form-panel" id="formFieldsPanel" data-testid="form-fields-panel">
        <div class="form-panel-head"><div class="panel-title">${esc(t('form.title'))}</div>${ts.files.length === 1 ? `<button type="button" class="btn btn-sm btn-ghost" data-act="form-refresh" data-testid="form-refresh">${esc(t('form.retry'))}</button>` : ''}</div>
        <div id="formFieldsBox">${renderFormFieldsInner()}</div>
      </section>`
    : '';
  const customPanels = [
    formPanel,
    tl.id === 'pdf-visual-organize' ? renderPdfWorkbenchPanel() : '',
    visualSteps ? renderPipelinePanel() : '',
    tl.id === 'pdf-repair' ? renderRepairPanel() : '',
  ].join('');
  const afterPanel = tl.id === 'batch-rename' ? renderRenamePanel() : '';
  if (tl.id === 'batch-rename') {
    const curKey = renameKeyOf(tl, ts);
    if (!ts.rename || ts.rename.key !== curKey) scheduleRenamePreview();
  }
  return `<section class="panel" id="optionsPanel" data-testid="options-panel">
    <div class="panel-head"><div class="panel-title">${esc(t('tool.options'))}</div>
      ${opts.length ? `<button type="button" class="link-btn" data-act="reset-options">${esc(t('tool.reset'))}</button>` : ''}</div>
    ${customPanels}
    ${opts.length ? `<div class="opt-list">${primary.map((o) => renderOption(tl, o, ts.options[o.key])).join('')}</div>
      ${extra.length ? `<details class="opt-more" data-opt-more="${esc(tl.id)}" ${moreOpen ? 'open' : ''}><summary><span class="opt-more-title">${esc(t('tool.moreOptions', { n: extra.length }))}</span>${extraChanged ? `<span class="small muted"> · ${esc(t('tool.extraOptionsSet', { n: extraChanged }))}</span>` : ''}</summary>
        <div class="opt-list opt-more-list">${extra.map((o) => renderOption(tl, o, ts.options[o.key])).join('')}</div></details>` : ''}` : `<div class="small muted">${esc(t('tool.noOptions'))}</div>`}
    ${afterPanel}
  </section>`;
}

/** 工具所需的最少输入数：目录里 min=0 表示可以零文件运行（如二维码生成），不能按缺省值 1 处理。 */
function toolMin(tl) {
  const n = Number(tl && tl.min);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 1;
}

function renderRunPanel(tl, entry) {
  const ts = state.tool; const n = ts.files.length;
  const min = toolMin(tl);
  if (entry && entry.status === 'running') {
    const shown = Math.max(1, Math.min(entry.current || 0, entry.total || 1));
    const pct = entry.total > 0 ? Math.max(0, Math.min(100, Math.round((shown / entry.total) * 100))) : 0;
    return `<div class="run-box" id="runBox" data-testid="run-panel">
      <div class="run-note" id="runState">${esc(t('tool.running'))}</div>
      <div class="progress" role="progressbar" aria-label="${esc(t('queue.progressLabel'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i id="runBar" style="width:${pct}%"></i></div>
      <div class="progress-label"><span id="runProgressText">${esc(t('queue.currentStep', { c: shown, t: entry.total || 0 }))}</span><span class="ellipsis" id="runProgressFile">${esc(baseName(entry.file || ''))}</span></div>
      <button type="button" class="btn btn-danger run-btn" id="cancel-button" data-testid="cancel-button" data-act="cancel-entry" data-key="${esc(entry.id)}" ${entry.cancelling ? 'disabled' : ''}>${esc(entry.cancelling ? t('tool.cancelling') : t('tool.cancel'))}</button>
    </div>`;
  }
  const busy = state.processing;
  const queued = entry && entry.status === 'waiting';
  let hint = '';
  if (n < min) hint = n === 0 ? t('tool.needFile') : t('tool.needMore', { n: min, m: min - n });
  const label = busy ? t('tool.enqueue', { n }) : t('tool.run', { n });
  const canRun = n >= min;
  return `<div class="run-box" id="runBox" data-testid="run-panel">
    <button type="button" class="btn btn-primary run-btn" id="run-button" data-testid="run-button" data-act="run" ${canRun ? '' : 'disabled'} aria-describedby="runHint">${esc(label)}</button>
    ${queued ? `<div class="run-note">${esc(t('tool.queuedBehind', { n: state.queue.filter((q) => q.status === 'waiting' && q.id !== entry.id).length }))}</div>` : ''}
    ${hint ? `<div class="run-hint is-warn" id="runHint">${esc(hint)}</div>` : `<div class="run-hint" id="runHint">${esc(t('queue.sub'))}</div>`}
  </div>`;
}

const NOTE_KEY_MAP = { mediaNoGainOrAlreadyTight: 'note.mediaNoGainOrAlreadyTight' };
function noteTextOf(n) {
  if (typeof n === 'string') {
    if (NOTE_KEY_MAP[n]) return t(NOTE_KEY_MAP[n]);
    // 没有对应翻译的自由文本告警不能静默丢掉（英文界面也至少显示原文，复核 R5P-08）。
    return n;
  }
  if (!n || typeof n !== 'object') return '';
  const code = n.code || n.note;
  if (code && NOTE_KEY_MAP[code]) return t(NOTE_KEY_MAP[code]);
  if (code && hasErrKey(code)) return t('err.' + String(code).toUpperCase());
  const s = n.message || n.msg || n.text || n.reason || code || '';
  if (!s) return '';
  return String(s);
}
function notesTexts(res) {
  const out = [];
  const d = (res && res.data) || {};
  const result = d.result || (res && res.result) || {};
  // 合并所有可能来源（含 notes 与 warnings）：末尾 uniq 去重；warnings 非空时在结果区一定可见。
  const sources = [
    res && res.notes, res && res.warnings,
    res && res.result && res.result.notes, res && res.result && res.result.warnings,
    d.notes, d.warnings, result.notes, result.warnings,
  ];
  for (const src of sources) {
    if (src === null || src === undefined) continue;
    for (const n of Array.isArray(src) ? src : [src]) {
      const s = noteTextOf(n);
      if (s) out.push(s);
    }
  }
  // 结果项里的告警（如图片压缩无法达到目标：unreachable + minBytes + message）
  for (const key of ['items', 'files', 'images']) {
    if (!Array.isArray(result[key])) continue;
    for (const it of result[key]) {
      if (!it || typeof it !== 'object') continue;
      if (it.ok !== false && it.unreachable) {
        const min = Number(it.minBytes) > 0 ? fmtBytes(it.minBytes) : '';
        if (min) out.push(t('result.unreachableMin', { min }));
        else if (it.message && lang === 'zh-CN') out.push(String(it.message));
      }
    }
  }
  return uniq(out).slice(0, 12);
}

function outcomeKind(res) {
  if (res.cancelled || (res.error && res.error.code === 'CANCELLED')) return 'cancelled';
  if (!res.ok) return 'failed';
  const d = res.data || {}; const result = d.result || {};
  const failed = Number(d.failed) || 0;
  const total = Number(d.total) || 0;
  const outputs = d.outputs || [];
  let missed = 0;
  if (result.missed != null) missed = Number(result.missed) || 0;
  else if (Array.isArray(result.targets)) missed = result.targets.filter((x) => x && (x.ok === false || x.met === false || x.reached === false)).length;
  if (failed > 0 && (outputs.length === 0 || (total > 0 && failed >= total))) return 'allFailed';
  if (failed > 0) return 'someFailed';
  if (missed > 0) return 'partial';
  return 'success';
}

/** 从结果里收集失败明细（failedFiles / failed 数组 / items|files|images 里 ok:false 的项）。 */
function failureListOf(res) {
  const d = (res && res.data) || {};
  const result = d.result || {};
  const out = [];
  const seen = new Set();
  const add = (x) => {
    if (x == null) return;
    if (typeof x === 'string') {
      const key = 's:' + x; if (seen.has(key)) return; seen.add(key);
      out.push({ name: baseName(x) || x, path: x, code: '', message: '' }); return;
    }
    if (typeof x !== 'object' || x.ok === true || x.skipped === true) return;
    const path = x.inputPath || x.input || x.src || x.source || x.file || x.path || x.output || '';
    const name = x.name || (path ? baseName(path) : '');
    const code = x.code || x.errorCode || '';
    const rawMsg = x.message || x.error || x.reason || '';
    if (!name && !rawMsg && !code) return;
    const key = `${path}|${name}|${code}|${String(rawMsg).slice(0, 80)}`;
    if (seen.has(key)) return; seen.add(key);
    out.push({ name: name || '—', path: String(path || ''), code: String(code || ''), message: String(rawMsg || '') });
  };
  for (const key of ['failedFiles', 'failed', 'errors']) {
    if (Array.isArray(d[key])) d[key].forEach(add);
  }
  for (const key of ['failedFiles', 'failed', 'errors']) {
    if (Array.isArray(result[key])) result[key].forEach(add);
  }
  for (const key of ['items', 'files', 'images']) {
    if (!Array.isArray(result[key])) continue;
    for (const x of result[key]) if (x && typeof x === 'object' && x.ok === false) add(x);
  }
  return out.slice(0, 200);
}
function retryInfoOf(res) {
  const d = (res && res.data) || {};
  const result = d.result || {};
  const failures = failureListOf(res);
  const failPaths = uniq(failures.map((f) => f.path).filter(Boolean));
  const allInputs = uniq([]
    .concat(Array.isArray(d.files) ? d.files : [])
    .concat(Array.isArray(result.files) ? result.files : [])
    .concat(Array.isArray(res && res.historyItem && res.historyItem.inputFiles) ? res.historyItem.inputFiles : [])
    .map((x) => (typeof x === 'string' ? x : (x && (x.path || x.file)) || ''))
    .filter(Boolean));
  if (failPaths.length) return { files: failPaths, explicit: true, count: failPaths.length };
  const inputs = allInputs.length ? allInputs : (state.tool.files || []).slice();
  return { files: inputs, explicit: false, count: inputs.length };
}

function renderOutputRows(outputs, outDir, showAll, res) {
  const list = outputs || [];
  const shown = showAll ? list : list.slice(0, 14);
  return `<div class="output-list">${shown.map((p) => `<div class="output-row" data-testid="result-output">
      <span class="oname" title="${esc(p)}">${esc(baseName(p))}</span>
      ${ocrProofBtnHtml(p, res)}
      <button type="button" class="btn btn-sm btn-ghost" data-act="open-output" data-path="${esc(p)}">${esc(t('result.open'))}</button>
      <button type="button" class="btn btn-sm btn-ghost" data-act="reveal-output" data-path="${esc(p)}" title="${esc(t('common.reveal'))}" aria-label="${esc(t('common.reveal'))}${esc(baseName(p))}">${esc(t('common.reveal'))}</button>
    </div>`).join('')}</div>
    ${!showAll && list.length > shown.length ? `<button type="button" class="link-btn" data-act="result-more">${esc(t('result.moreOutputs', { n: list.length - shown.length }))}</button>` : ''}`;
}

/** 统一摘要条：成功 / 失败 / 跳过 / 警告（数据来自 resultSummaryOf，兼容旧数据）。 */
function resultSummaryBarHtml(res) {
  const s = resultSummaryOf(res);
  return `<div class="result-summary result-counts" data-testid="result-summary" role="status">
    <span class="result-count" data-summary="succeeded">${esc(t('result.summarySuccess', { n: s.succeeded }))}</span>
    <span class="result-count${s.failed > 0 ? ' bad' : ''}" data-summary="failed">${esc(t('result.summaryFailed', { n: s.failed }))}</span>
    <span class="result-count${s.skipped > 0 ? ' warn' : ''}" data-summary="skipped">${esc(t('result.summarySkipped', { n: s.skipped }))}</span>
    <span class="result-count${s.warnings > 0 ? ' warn' : ''}" data-summary="warnings">${esc(t('result.summaryWarnings', { n: s.warnings }))}</span>
  </div>`;
}

function renderResultCard(tl, res) {
  const ts = state.tool;
  const kind = outcomeKind(res);
  const d = res.data || {};
  const result = d.result || {};
  const outputs = Array.isArray(d.outputs) ? d.outputs : [];
  const outDir = d.outDir || '';
  const failures = failureListOf(res);
  const failed = (res.ok === false && kind !== 'cancelled')
    ? Math.max(1, Number(d.failed) || 0, failures.length, res.historyItem ? (Number(res.historyItem.failed) || 0) : 0)
    : Math.max(Number(d.failed) || 0, failures.length);
  const retry = retryInfoOf(res);
  const copyBtn = `<button type="button" class="btn btn-sm btn-ghost" data-act="copy-path" data-path="${esc(outDir)}" data-testid="result-copy-path">${esc(t('common.copyPath'))}</button>`;
  const failGroup = failures.length ? `<details class="fail-group" data-testid="result-failed" open>
      <summary>${esc(t('result.failedGroup', { n: failures.length }))}</summary>
      <ul class="fail-list">${failures.map((f) => `<li><span class="oname" title="${esc(f.path || f.name)}">${esc(f.name)}</span><span class="small muted fail-reason">${esc(f.message ? errText(f.code, f.message) : (f.code ? errText(f.code, '') : t('result.failReasonUnknown')))}</span></li>`).join('')}</ul>
    </details>` : '';
  const retryBtn = failed > 0 && retry.count > 0 ? `<button type="button" class="btn btn-sm btn-primary" data-act="result-retry" data-testid="result-retry">${esc(t(retry.explicit ? 'result.retryFailed' : 'result.retryAll', { n: retry.count }))}</button>` : '';
  const retryNote = failed > 0 && retry.count > 0 && !retry.explicit ? `<div class="small muted result-retry-note" data-testid="result-retry-note">${esc(t('result.retryAllNote', { n: retry.count }))}</div>` : '';
  const historyBtn = `<button type="button" class="btn btn-sm btn-ghost" data-act="goto-history" data-testid="result-goto-history">${esc(t('result.viewHistory'))}</button>`;
  const renameUndoBtn = tl && tl.id === 'batch-rename' ? `<button type="button" class="btn btn-sm" data-act="rename-undo" data-testid="rename-undo-result">${esc(t('rename.undo'))}</button>` : '';
  const summaryBar = resultSummaryBarHtml(res);
  if (kind === 'failed' || kind === 'cancelled' || (res.error && res.error.code === 'CANCELLED')) {
    const cancelled = kind === 'cancelled';
    const err = res.error || {};
    const title = cancelled ? t('result.titleCancelled', { n: outputs.length }) : t('err.title');
    const msg = cancelled ? t('err.CANCELLED') : errMsg(err);
    const cls = cancelled ? 'is-warn' : 'is-bad';
    return `<section class="result-card ${cls}" id="resultCard" data-testid="result-card" data-result="${cancelled ? 'cancelled' : 'failed'}" aria-live="polite">
      <div class="result-head"><span class="r-ico" aria-hidden="true">${cancelled ? '◷' : '✕'}</span><div class="result-title" id="resultTitle" tabindex="-1">${esc(title)}</div></div>
      ${!cancelled ? summaryBar : ''}
      <div class="result-out">${esc(msg)}</div>
      ${failGroup}
      ${outputs.length ? `<div class="result-out result-savedin"><span>${esc(t('result.savedIn', { dir: outDir }))}</span>${outDir ? copyBtn : ''}</div>${renderOutputRows(outputs, outDir, ts.showAllOutputs, res)}` : ''}
      ${!cancelled && (err.code || err.message || err.detail) ? `<details class="err-details" data-testid="result-error-details"><summary>${esc(t('err.details'))}</summary><pre>${esc(errDetailText(err))}</pre></details>` : ''}
      <div class="result-actions">
        ${retryBtn}
        ${renameUndoBtn}
        ${outDir ? `<button type="button" class="btn btn-sm" data-act="open-output" data-path="${esc(outDir)}">${esc(t('result.openOut'))}</button>` : ''}
        ${outDir && !outputs.length ? copyBtn : ''}
        ${historyBtn}
        ${!cancelled && (err.code || err.message) ? `<button type="button" class="btn btn-sm btn-ghost" data-act="copy-error" data-testid="result-copy-error">${esc(t('err.copy'))}</button>` : ''}
        <button type="button" class="btn btn-sm btn-ghost" data-act="result-close">${esc(t('result.close'))}</button>
      </div>
      ${retryNote}
    </section>`;
  }
  const notes = notesTexts(res);
  let title = ''; let cls = 'is-ok'; let ico = '✓'; const counts = [];
  const total = Number(d.total) || 0;
  if (kind === 'success') {
    title = t('result.titleSuccess', { n: outputs.length });
  } else if (kind === 'partial') {
    cls = 'is-warn'; ico = '!';
    const missed = result.missed != null ? Number(result.missed) || 0 : (Array.isArray(result.targets) ? result.targets.filter((x) => x && (x.ok === false || x.met === false || x.reached === false)).length : 0);
    title = t('result.titlePartial', { n: missed });
  } else if (kind === 'someFailed') {
    cls = 'is-warn'; ico = '!';
    title = t('result.titleSomeFailed', { n: failed });
  } else {
    cls = 'is-bad'; ico = '✕';
    title = t('result.titleAllFailed');
  }
  counts.push(`<span class="result-count">${esc(t('result.inputs', { n: total }))}</span>`);
  counts.push(`<span class="result-count">${esc(t('result.generated', { m: outputs.length }))}</span>`);
  if (failed > 0) counts.push(`<span class="result-count bad">${esc(t('result.failed', { k: failed }))}</span>`);
  const skipped = Array.isArray(result.skipped) ? result.skipped.length : (Number(result.skipped) || 0);
  if (skipped > 0) counts.push(`<span class="result-count warn">${esc(t('result.skipped', { k: skipped }))}</span>`);
  const notStarted = Array.isArray(result.notStarted) ? result.notStarted.length : (Number(result.notStarted) || 0);
  if (notStarted > 0) counts.push(`<span class="result-count warn">${esc(t('result.notStarted', { k: notStarted }))}</span>`);
  return `<section class="result-card ${cls}" id="resultCard" data-testid="result-card" data-result="${esc(kind)}" aria-live="polite">
    <div class="result-head"><span class="r-ico" aria-hidden="true">${ico}</span><div class="result-title" id="resultTitle" tabindex="-1">${esc(title)}</div></div>
    <div class="result-counts" data-testid="result-counts">${counts.join('')}</div>
    ${summaryBar}
    ${failGroup}
    ${outDir ? `<div class="result-out result-savedin"><span>${esc(t('result.savedIn', { dir: outDir }))}</span>${copyBtn}</div>` : ''}
    ${outputs.length ? renderOutputRows(outputs, outDir, ts.showAllOutputs, res) : `<div class="small muted">${esc(t('result.noOutputs'))}</div>`}
    ${notes.length ? `<div class="result-notes"><div style="font-weight:600;margin-bottom:2px">${esc(t('result.notes'))}</div><ul>${notes.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>` : ''}
    <div class="result-actions">
      ${retryBtn}
      ${renameUndoBtn}
      ${outDir ? `<button type="button" class="btn btn-sm" id="open-out-folder" data-act="open-output" data-path="${esc(outDir)}">${esc(t('result.openOut'))}</button>` : ''}
      ${historyBtn}
      <button type="button" class="btn btn-sm btn-ghost" data-act="result-close">${esc(t('result.close'))}</button>
    </div>
    ${retryNote}
  </section>`;
}

function renderToolRecent(tl) {
  const list = historySort(state.history).filter((h) => h.tool === tl.id).slice(0, 4);
  if (!list.length) return '';
  return `<section class="panel" id="toolRecent"><div class="panel-head"><div class="panel-title">${esc(t('tool.recentRuns'))}</div>
      <button type="button" class="link-btn" data-act="goto-history">${esc(t('wb.viewAll'))}</button></div>
    <div class="hist-list">${list.map((h) => `<button type="button" class="hist-item" data-act="history-open" data-id="${esc(h.id)}">
      <span class="hi-st ${historyStatusClass(h.status)}">${historyStatusIcon(h.status)}</span>
      <span class="hi-main"><span class="hi-title">${esc(h.title || baseName(h.base) || '')}</span><span class="hi-sub">${esc(t('history.when'))} ${esc(fmtDateTime(h.createdAt))}</span></span>
    </button>`).join('')}</div></section>`;
}

function presetIsDirty(tl, ts) {
  if (!tl || !ts || !ts.pickedPreset) return false;
  const p = state.presets.find((x) => x.id === ts.pickedPreset);
  if (!p || p.tool !== tl.id) return false;
  return !optionSetsEqual(tl, ts.options, p.options || {});
}
function updatePresetDirtyDom() {
  const tl = toolById(state.tool.id);
  const dirty = tl ? presetIsDirty(tl, state.tool) : false;
  const box = document.getElementById('presetDirty');
  if (box) box.hidden = !dirty;
  const ov = document.getElementById('presetOverwriteBtn');
  if (ov) ov.hidden = !dirty;
}
function renderPresetPanel(tl) {
  const ts = state.tool;
  const list = state.presets.filter((p) => p.tool === tl.id);
  const cur = ts.pickedPreset && list.some((p) => p.id === ts.pickedPreset) ? ts.pickedPreset : '';
  const curPreset = cur ? list.find((p) => p.id === cur) : null;
  const dirty = !!(curPreset && !optionSetsEqual(tl, ts.options, curPreset.options || {}));
  const def = presetDefaultId(tl.id);
  return `<div class="panel" id="presetPanel" data-testid="tool-presets">
    <div class="panel-title">${esc(t('tool.preset'))}</div>
    <div class="preset-row" style="margin-top:8px">
      <label class="sr-only" for="toolPresetSelect">${esc(t('presets.selectLabel'))}</label>
      <select id="toolPresetSelect" data-testid="tool-preset-select" data-change="tool-preset">
        <option value="">${esc(t('tool.presetNone'))}</option>
        ${list.map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.name)}${p.id === def ? ' · ' + esc(t('presets.defaultOn')) : ''}</option>`).join('')}
      </select>
    </div>
    <div class="preset-dirty" id="presetDirty" data-testid="preset-dirty" ${dirty ? '' : 'hidden'}>
      <span class="badge badge-warn">${esc(t('presets.modified'))}</span>
      <span class="small muted">${esc(t('presets.modifiedHint'))}</span>
    </div>
    <div class="out-actions" style="margin-top:0">
      <button type="button" class="btn btn-sm" id="presetSaveBtn" data-testid="preset-save" data-act="save-preset">${esc(t('tool.presetSave'))}</button>
      ${curPreset ? `<button type="button" class="btn btn-sm btn-primary" id="presetOverwriteBtn" data-testid="preset-overwrite" data-act="preset-overwrite" data-id="${esc(cur)}" ${dirty ? '' : 'hidden'}>${esc(t('presets.overwrite'))}</button>
        <button type="button" class="btn btn-sm btn-ghost" data-act="preset-set-default" data-id="${esc(cur)}" ${cur === def ? 'disabled' : ''}>${cur === def ? esc(t('presets.defaultOn')) : esc(t('presets.default'))}</button>
        <button type="button" class="btn btn-sm btn-ghost" data-act="preset-delete-tool" data-id="${esc(cur)}">${esc(t('common.delete'))}</button>` : ''}
    </div>
    ${cur && cur === def ? `<div class="panel-sub" style="margin-top:8px">${esc(t('presets.defaultNote'))}</div>` : ''}
  </div>`;
}
async function overwritePreset(id) {
  const tl = toolById(state.tool.id);
  const p = state.presets.find((x) => x.id === id && x.tool === state.tool.id);
  if (!tl || !p) return;
  try {
    const options = JSON.parse(JSON.stringify(stripSensitiveDeep(normalizeOptions(tl, state.tool.options))));
    const next = await call('preset-save', { id: p.id, name: p.name, tool: tl.id, options });
    state.presets = Array.isArray(next) ? next : state.presets;
    prunePresetMeta();
    state.tool.pickedPreset = p.id;
    toast(t('presets.overwriteDone'));
    scheduleRender();
  } catch (err) { toast(errMsg(err)); }
}

function renderHtmlEntry(tl) {
  let draft = null;
  try { draft = window.ZJHtmlEditor && window.ZJHtmlEditor.draftInfo ? window.ZJHtmlEditor.draftInfo() : null; } catch { draft = null; }
  return `<div class="tool-cols"><div class="tool-main">
    <section class="panel" id="htmlEntry"><div class="html-entry">
      <span class="cat-ico" style="width:44px;height:44px">${CAT_ICON.web}</span>
      <div style="min-width:0"><h2 class="h2" style="margin:0">${esc(t('tool.htmlTitle'))}</h2><p class="muted small" style="margin:4px 0 0;line-height:1.6">${esc(t('tool.htmlDesc'))}</p></div>
      <div class="dz-actions" style="margin-top:4px">
        <button type="button" class="btn btn-primary" id="html-open-pick" data-testid="html-open-pick" data-act="html-pick">${esc(t('tool.htmlOpen'))}</button>
        <button type="button" class="btn" id="html-open-folder" data-testid="html-open-folder" data-act="html-pick-folder">${esc(t('tool.htmlOpenFolder'))}</button>
        <button type="button" class="btn" id="html-open-url" data-testid="html-open-url" data-act="html-url">${esc(t('tool.htmlOpenUrl'))}</button>
        <button type="button" class="btn" id="html-new" data-testid="html-new" data-act="html-new">${esc(t('tool.htmlNew'))}</button>
        ${draft ? `<button type="button" class="btn" id="html-resume" data-testid="html-resume" data-act="html-resume">${esc(t('tool.htmlResume'))}</button>` : ''}
      </div>
      ${draft ? `<div class="small muted">${esc(t('tool.htmlDraftNote'))} ${esc(draft.name || baseName(draft.path || ''))}${draft.savedAt ? ` · ${esc(fmtDateTime(draft.savedAt))}` : ''}</div>` : ''}
      <div class="small muted" style="line-height:1.7">${esc(t('tool.htmlUnsupported'))}</div>
    </div></section>
    <section class="panel"><div class="panel-title" style="margin-bottom:6px">${esc(t('he.boundTitle') || t('tool.optionsTitle'))}</div><div class="small muted" style="line-height:1.8">${esc(t('he.boundNote'))}</div></section>
  </div><div class="tool-side"></div></div>`;
}

/* ---------- 打开工具 / 文件 ---------- */
function applyPresetToTool(pid) {
  const ts = state.tool; const tool = toolById(ts.id);
  if (!tool) return false;
  if (!pid) { ts.options = defaultsFor(tool); ts.pickedPreset = ''; return false; }
  const p = state.presets.find((x) => x.id === pid);
  if (!p) { ts.pickedPreset = ''; return false; }
  ts.options = Object.assign(defaultsFor(tool), normalizeOptions(tool, p.options || {}));
  ts.pickedPreset = p.id;
  return true;
}

function newEmptyToolState(id) {
  return { id, files: [], options: {}, outDir: '', result: null, pickedPreset: '', showAllOutputs: false, checkedPaths: [], rejectedFiles: [], form: null, formValues: {} };
}
function openTool(id, opts = {}) {
  const tool = toolById(id);
  if (!tool) return;
  if (state.tool.id && state.tool.id !== id) rememberToolDraft();
  let restoredDraft = false; let usedLast = false;
  if (state.tool.id !== id) {
    const draft = state.toolDrafts ? state.toolDrafts[id] : null;
    const fresh = !!(draft && (Date.now() - (Number(draft.at) || 0) <= DRAFT_TTL_MS) && draftIsMeaningful(tool, draft));
    const base = newEmptyToolState(id);
    base.result = (state.lastResultByTool && state.lastResultByTool[id]) || null;
    if (fresh) {
      base.files = uniq(draft.files || []).slice(0, 1000);
      base.options = Object.assign(defaultsFor(tool), normalizeOptions(tool, draft.options || {}));
      base.outDir = draft.outDir || '';
      const dp = draft.pickedPreset ? state.presets.find((p) => p.id === draft.pickedPreset && p.tool === id) : null;
      base.pickedPreset = dp ? dp.id : '';
      base.formValues = sanitizeOptionsMap(draft.formValues || {});
      restoredDraft = true;
    } else {
      base.options = defaultsFor(tool);
      const defId = presetDefaultId(id);
      const defP = defId ? state.presets.find((p) => p.id === defId && p.tool === id) : null;
      if (defP) {
        base.options = Object.assign(defaultsFor(tool), normalizeOptions(tool, defP.options || {}));
        base.pickedPreset = defP.id;
      } else {
        const last = state.lastOptions && state.lastOptions[id];
        if (last && typeof last === 'object' && !Array.isArray(last)) {
          const merged = Object.assign(defaultsFor(tool), normalizeOptions(tool, last));
          if (!optionSetsEqual(tool, merged, defaultsFor(tool))) { base.options = merged; usedLast = true; }
        }
      }
    }
    state.tool = base;
  }
  const ts = state.tool;
  const incoming = [];
  if (Array.isArray(opts.files)) incoming.push(...opts.files);
  if (opts.home && state.homeFiles.length) incoming.push(...state.homeFiles);
  if (state.pendingFiles && state.pendingFiles.length) { incoming.push(...state.pendingFiles); state.pendingFiles = null; }
  if (incoming.length) {
    const rejected = [];
    const accepted = [];
    for (const p of incoming) {
      const s = String(p);
      if (!kindAcceptsPath(tool.kind, s)) rejected.push({ path: s, reason: 'UNSUPPORTED_FILE' });
      else accepted.push(s);
    }
    const seen = new Set(ts.files);
    let over = false;
    for (const s of accepted) { if (seen.has(s)) continue; if (ts.files.length >= 1000) { over = true; break; } seen.add(s); ts.files.push(s); }
    if (over) toast(t('tool.overLimit'));
    if (rejected.length) ts.rejectedFiles = rejected.slice(0, 20).concat(ts.rejectedFiles || []).slice(0, 50);
  }
  if (restoredDraft && (ts.files.length || hasNonDefaultOptions(tool, ts.options) || ts.outDir || ts.pickedPreset)) toast(t('tool.draftRestored'));
  else if (usedLast) toast(t('tool.draftFromLast'));
  if (incoming.length && ts.rejectedFiles && ts.rejectedFiles.length) toast(t('tool.rejectedTitle', { n: ts.rejectedFiles.length }));
  navigate({ name: 'tool', id });
  if (ts.files.length) ensureFileMeta(ts.files).then((got) => { if (got && state.tool === ts) scheduleRender(); });
  if (tool.id === 'pdf-fill-form' && ts.files.length === 1) refreshFormFields();
  if (tool.id === 'pdf-visual-organize') wbSyncAndLoad(ts);
  if (tool.id === 'batch-rename') scheduleRenamePreview();
  if (tool.id === 'pdf-repair') { ts.repairCheck = null; ts.repairTarget = ts.files[0] || ''; }
}

function openEditor(path, initial) {
  let root = document.getElementById('htmlEditor');
  if (!root) { root = document.getElementById('editorRoot'); }
  if (!root) { root = document.createElement('div'); root.id = 'htmlEditor'; root.setAttribute('data-testid', 'html-editor'); document.body.appendChild(root); }
  root.hidden = false;
  if (!window.ZJHtmlEditor || typeof window.ZJHtmlEditor.mount !== 'function') { toast(t('err.GENERIC')); return; }
  if (state.editor) { try { state.editor.focus(); } catch { /* ignore */ } return; }
  root.innerHTML = '';
  const init = (initial && typeof initial === 'object') ? initial : {};
  const ctrl = window.ZJHtmlEditor.mount(root, {
    path: path || '',
    html: typeof init.html === 'string' ? init.html : undefined,
    name: typeof init.name === 'string' ? init.name : undefined,
    baseUrl: typeof init.baseUrl === 'string' ? init.baseUrl : undefined,
    lang: () => lang,
    t: (k, vars) => t(k, vars),
    invoke: (action, payload) => call(action, payload),
    toast: (m) => toast(m),
    confirm: (opts) => askConfirm(Object.assign({ title: t('he.unsavedTitle') }, opts || {})),
    onClose: () => { root.innerHTML = ''; root.hidden = true; state.editor = null; scheduleRender(); },
  });
  state.editor = ctrl || { focus: () => {} };
}

/* ---------- 文件添加 ---------- */
async function pickPaths(kind, multiple) {
  let first;
  try { first = await call('choose-files', { kind, multiple: !!multiple }); }
  catch (err) { toast(errMsg(err)); return null; }
  const paths = Array.isArray(first) ? first : (first ? [first] : []);
  if (!paths.length) return [];
  let list;
  try { list = await call('expand', { kind: kind || 'any', paths }); }
  catch (err) { toast(errMsg(err)); return null; }
  const arr = normExpandList(list);
  if (!arr.length) { toast(t('tool.expandEmpty')); return []; }
  return arr.map(String);
}

function normExpandList(res) {
  const arr = Array.isArray(res) ? res : (res && Array.isArray(res.paths) ? res.paths : (res && Array.isArray(res.items) ? res.items : []));
  return arr.map((x) => (typeof x === 'string' ? x : (x && (x.path || x.file)) || '')).filter(Boolean).map(String);
}
/** 按 tool.kind 校验并展开路径：本地扩展名预判 + 主进程 expand 权威判定；不兼容/不存在的返回 rejected（不静默加入）。 */
async function classifyPathsForTool(tl, paths) {
  const kind = (tl && tl.kind) || 'any';
  const arr = uniq((paths || []).map(String).filter(Boolean));
  const rejected = [];
  if (!arr.length) return { accepted: [], rejected };
  const oneByOne = async (list) => {
    const accepted = [];
    for (const p of list) {
      try { accepted.push(...normExpandList(await call('expand', { kind, paths: [p] }))); }
      catch (e) { rejected.push({ path: p, reason: e.code === 'FILE_NOT_FOUND' ? 'FILE_NOT_FOUND' : 'UNSUPPORTED_FILE', code: e.code || '' }); }
    }
    return uniq(accepted);
  };
  let maybe = arr;
  if (Object.prototype.hasOwnProperty.call(KIND_ACCEPT, kind) && kind !== 'any') {
    maybe = [];
    for (const p of arr) {
      if (kindAcceptsPath(kind, p)) maybe.push(p);
      else rejected.push({ path: p, reason: 'UNSUPPORTED_FILE' });
    }
    if (!maybe.length) return { accepted: [], rejected };
  }
  try {
    const accepted = normExpandList(await call('expand', { kind, paths: maybe }));
    return { accepted, rejected };
  } catch (err) {
    if (maybe.length === 1) {
      rejected.push({ path: maybe[0], reason: err.code === 'FILE_NOT_FOUND' ? 'FILE_NOT_FOUND' : 'UNSUPPORTED_FILE', code: err.code || '' });
      return { accepted: [], rejected };
    }
    const accepted = await oneByOne(maybe);
    return { accepted: uniq(accepted), rejected };
  }
}
async function afterToolFilesChanged(tsRef) {
  const ts = state.tool;
  if (tsRef && ts !== tsRef) return;
  const tl = toolById(ts.id);
  if (ts.files.length) {
    const got = await ensureFileMeta(ts.files);
    if (got && state.tool === ts) scheduleRender();
  }
  if (tl && tl.id === 'pdf-fill-form') refreshFormFields();
  if (tl && tl.id === 'pdf-visual-organize') wbSyncAndLoad(ts);
  if (tl && tl.id === 'batch-rename') scheduleRenamePreview();
  if (tl && tl.id === 'pdf-repair') {
    ts.repairCheck = null;
    if (!(ts.files || []).includes(ts.repairTarget)) ts.repairTarget = (ts.files || [])[0] || '';
  }
}
async function addPathsToTool(paths) {
  if (!paths || !paths.length) return 0;
  const ts = state.tool;
  const tl = toolById(ts.id);
  if (!tl) return 0;
  if (tl.editor === 'html' || tl.id === 'html-edit') return 0;
  let classification;
  try { classification = await classifyPathsForTool(tl, paths); }
  catch (err) { toast(errMsg(err)); return 0; }
  if (state.tool !== ts) return 0;
  const seen = new Set(ts.files);
  let added = 0; let over = false;
  for (const p of classification.accepted) {
    if (seen.has(p)) continue;
    if (ts.files.length >= 1000) { over = true; break; }
    seen.add(p); ts.files.push(p); added += 1;
  }
  if (classification.rejected.length) {
    ts.rejectedFiles = Array.isArray(ts.rejectedFiles) ? ts.rejectedFiles : [];
    const known = new Set(ts.rejectedFiles.map((x) => String(x && x.path)));
    for (const r of classification.rejected) {
      const key = String(r.path);
      if (known.has(key)) continue;
      ts.rejectedFiles.push(r); known.add(key);
    }
    ts.rejectedFiles = ts.rejectedFiles.slice(-50);
  }
  if (added) toast(t('wb.tray', { n: added }));
  if (classification.rejected.length) toast(t('tool.rejectedTitle', { n: classification.rejected.length }));
  if (over) toast(t('tool.overLimit'));
  if (added || classification.rejected.length) {
    rememberToolDraft();
    await afterToolFilesChanged(ts);
  }
  if (classification.rejected.length) scheduleRender();
  return added;
}

async function addFilesToTool(kind) {
  const tl = toolById(state.tool.id);
  if (!tl) return;
  if (kind === 'html') {
    let ps;
    try { ps = await call('choose-files', { kind: 'html', multiple: false }); } catch (err) { toast(errMsg(err)); return; }
    const arr = Array.isArray(ps) ? ps : (ps ? [ps] : []);
    if (arr.length) openEditor(String(arr[0]));
    return;
  }
  const paths = await pickPaths(kind || tl.kind || 'any', tl.multiple !== false);
  if (paths && paths.length) { await addPathsToTool(paths); scheduleRender(); }
}

async function addFolderToTool(kind) {
  let dir;
  try { dir = await call('choose-folder', { title: t('tool.addFolder'), current: '' }); } catch (err) { toast(errMsg(err)); return; }
  const d = typeof dir === 'string' ? dir : (dir && (dir.path || dir.dir)) || '';
  if (!d) return;
  let list;
  try { list = await call('expand', { kind: kind || 'any', paths: [d] }); } catch (err) { toast(errMsg(err)); return; }
  const arr = normExpandList(list);
  if (!arr.length) { toast(t('tool.expandEmpty')); return; }
  const added = await addPathsToTool(arr.map(String));
  if (added) scheduleRender();
}

/* ---------- 工作台文件 ---------- */
function homeMerge(paths) {
  const seen = new Set(state.homeFiles);
  let added = 0;
  for (const p of paths || []) { const s = String(p); if (seen.has(s)) continue; if (state.homeFiles.length >= 1000) { toast(t('tool.overLimit')); break; } seen.add(s); state.homeFiles.push(s); added += 1; }
  return added;
}

async function homeAddFiles() {
  const paths = await pickPaths('any', true);
  if (paths && paths.length) { homeMerge(paths); scheduleRender(); }
}

async function homeAddFolder() {
  let dir;
  try { dir = await call('choose-folder', { title: t('wb.pickFolder'), current: '' }); } catch (err) { toast(errMsg(err)); return; }
  const d = typeof dir === 'string' ? dir : (dir && (dir.path || dir.dir)) || '';
  if (!d) return;
  let list;
  try { list = await call('expand', { kind: 'any', paths: [d] }); } catch (err) { toast(errMsg(err)); return; }
  const arr = normExpandList(list);
  if (!arr.length) { toast(t('tool.expandEmpty')); return; }
  if (homeMerge(arr.map(String))) scheduleRender();
}

async function homePaste() {
  try {
    const res = await call('import-clipboard');
    const arr = normExpandList(res);
    if (!arr.length) { toast(t('tool.expandEmpty')); return; }
    if (homeMerge(arr.map(String))) scheduleRender();
  } catch (err) { toast(errMsg(err)); }
}

/* ---------- 运行 / 入队 ---------- */
/* Part 2 结束：队列逻辑与视图在下一段 */
/* ============================================================
 * 9. 任务队列（渲染层串行：一次只派发一个 run）
 * ============================================================ */
function missingComps() { return (state.components || []).filter((c) => c && c.status === 'missing'); }
function reminderOn() { return LS.get('zj.reminder.v1', true) !== false; }

function enqueueRunWith(tl, files, options, outDir, gate = {}) {
  if (!tl) return false;
  const list = uniq((files || []).map(String).filter(Boolean)).slice(0, 1000);
  // 目录里 min=0 的工具（如二维码生成）允许零文件入队；其余工具仍要求至少一个输入。
  if (!list.length && toolMin(tl) > 0) { toast(t('tool.needFile')); return false; }
  const opts = options && typeof options === 'object' ? options : {};
  // 高风险动作统一在此确认：enqueueRun / retryResultOnce 以及其它入队路径都走这里（复核 R5P-02）。
  const danger = dangerousRunInfo(tl.id, opts);
  if (danger && gate.confirmed !== true) {
    state.enqueueAt = Date.now();
    confirmModal({
      title: t(danger.titleKey),
      body: t(danger.bodyKey),
      confirmText: t('safety.confirmRun'),
      danger: true,
      onConfirm: () => {
        state.enqueueAt = Date.now();
        enqueueRunWith(tl, files, options, outDir, { confirmed: true });
      },
    });
    return true;
  }
  const entry = {
    id: uid('task'), tool: tl.id, files: list, options: opts, outDir: outDir || opts.outDir || '',
    status: 'waiting', current: 0, total: list.length, file: '', stage: '', cancelling: false,
    confirmed: !danger || gate.confirmed === true,
    createdAt: Date.now(), result: null, userOptions: sanitizeOptionsMap(opts, tl.id),
  };
  state.queue.push(entry);
  state.paused = false;
  persistQueueNow();
  toast(t('tool.addedToQueue'), { label: t('queue.viewResult'), fn: () => navigate({ name: 'queue' }) });
  updateChrome();
  if (!state.processing) startNext(); else scheduleRender();
  return true;
}
function enqueueRun() {
  const tl = toolById(state.tool.id);
  if (!tl) return;
  const ts = state.tool; const n = ts.files.length;
  const min = toolMin(tl);
  if (n === 0 && min > 0) { toast(t('tool.needFile')); return; }
  if (n < min) { toast(t('tool.needMore', { n: min, m: min - n })); return; }
  if (Date.now() - (state.enqueueAt || 0) < 350) return;
  state.enqueueAt = Date.now();
  enqueueRunWith(tl, ts.files.slice(), buildRunOptions(tl, ts), ts.outDir || '');
}
/** 重试失败项：有失败路径时只提交失败的文件；主进程没给失败明细时整批重试（UI 已明示）。 */
function retryResultOnce() {
  const tl = toolById(state.tool.id);
  if (!tl) return;
  const res = state.tool.result;
  if (!res) return;
  const info = retryInfoOf(res);
  if (!info.count) { toast(t('tool.needFile')); return; }
  const retryOpts = buildRunOptions(tl, state.tool);
  if (dangerousRunInfo(tl.id, retryOpts)) {
    // 重试同样经过 enqueueRunWith 的确认门禁；等用户确认后才提示“已开始重试”。
    enqueueRunWith(tl, info.files, retryOpts, state.tool.outDir || '');
    return;
  }
  const enabled = enqueueRunWith(tl, info.files, retryOpts, state.tool.outDir || '');
  if (enabled) toast(t('result.retryStarted', { n: info.files.length }));
}
function revealToolResult(toolId) {
  if (state.route.name !== 'tool' || state.tool.id !== toolId) return;
  const attempt = (n) => {
    if (state.route.name !== 'tool' || state.tool.id !== toolId) return;
    const card = document.getElementById('resultCard');
    if (!card) { if (n < 6) setTimeout(() => attempt(n + 1), 60); return; }
    try { card.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
    const title = document.getElementById('resultTitle');
    if (title && title.focus) { try { title.focus({ preventScroll: true }); } catch { /* ignore */ } }
  };
  setTimeout(() => attempt(0), 80);
}

async function startNext() {
  if (state.processing) return;
  const entry = state.queue.find((q) => q.status === 'waiting');
  if (!entry) { state.processing = false; state.activeKey = null; updateChrome(); return; }
  // 队列恢复/历史版本里的高风险任务没有确认标记：执行前必须确认，不能因“点开始下一项”绕过（R5P-02）。
  const queuedDanger = dangerousRunInfo(entry.tool, entry.options);
  if (queuedDanger && entry.confirmed !== true) {
    confirmModal({
      title: t(queuedDanger.titleKey),
      body: t(queuedDanger.bodyKey),
      confirmText: t('safety.confirmRun'),
      danger: true,
      onConfirm: () => { entry.confirmed = true; startNext(); },
    });
    return;
  }
  state.processing = true; state.activeKey = entry.id; state.paused = false;
  entry.status = 'running'; entry.startedAt = Date.now(); entry.current = 0; entry.cancelling = false;
  persistQueueNow();
  updateChrome(); scheduleRender();
  let res = null;
  try {
    const data = await call('run', { taskKey: entry.id, tool: entry.tool, files: entry.files, options: entry.options });
    res = { ok: true, data: data || {} };
  } catch (err) {
    const code = (err && err.code) || 'GENERIC';
    const error = { code, message: (err && err.message) || '', detail: (err && err.detail) || '' };
    const hist = err && err.historyItem;
    res = { ok: false, error, cancelled: code === 'CANCELLED', historyItem: hist || null };
  }
  const d = res.data || {};
  entry.status = res.ok ? (outcomeKind(res) === 'success' ? 'success' : 'partial') : (res.cancelled ? 'cancelled' : 'failed');
  entry.finishedAt = Date.now();
  entry.current = entry.total;
  entry.result = res;
  const histItem = (res.ok && d.historyItem) || res.historyItem || null;
  if (histItem) upsertHistory(histItem); else reloadHistory();
  state.lastResultByTool = state.lastResultByTool || {};
  state.lastResultByTool[entry.tool] = res;
  if (state.tool.id === entry.tool && state.route.name === 'tool') { state.tool.result = res; state.tool.showAllOutputs = false; }
  state.processing = false; state.activeKey = null;
  persistQueueNow();
  try {
    if (res.ok && entry.status !== 'success' && reminderOn() && document.hidden && typeof Notification === 'function') {
      new Notification(t('app.name'), { body: t('result.titlePartial', { n: Number(d.failed) || 0 }), silent: true });
    } else if (res.ok && reminderOn() && document.hidden && typeof Notification === 'function') {
      new Notification(t('app.name'), { body: t('result.titleSuccess', { n: (d.outputs || []).length }), silent: true });
    }
  } catch { /* 通知不可用时静默 */ }
  const waiting = state.queue.filter((q) => q.status === 'waiting').length;
  if (!res.ok && res.cancelled && waiting > 0) {
    state.paused = true;
    toast(t('queue.cancelledPaused', { n: waiting }), { label: t('queue.startNext'), fn: () => resumeQueue() });
  }
  updateChrome(); scheduleRender();
  if (state.route.name === 'tool' && state.tool.id === entry.tool) revealToolResult(entry.tool);
  if (waiting > 0 && !state.paused) setTimeout(() => { startNext(); }, 60);
}

function resumeQueue() {
  state.paused = false;
  persistQueueNow();
  updateChrome(); scheduleRender();
  startNext();
}

async function cancelEntry(id) {
  const e = state.queue.find((q) => q.id === id);
  if (!e) return;
  if (e.status === 'waiting') {
    state.queue = state.queue.filter((q) => q.id !== id);
    if (!state.processing) state.paused = false;
    persistQueueNow();
    toast(t('queue.removed'));
    updateChrome(); scheduleRender();
    return;
  }
  if (e.status !== 'running' || e.cancelling) return;
  e.cancelling = true;
  updateProgressDom(e); updateQueueItemDom(e); scheduleRender();
  try { await call('task-cancel', { taskKey: e.id }); }
  catch (err) { e.cancelling = false; toast(errMsg(err)); scheduleRender(); }
}

function handleProgress(info) {
  if (!info) return;
  const e = state.queue.find((q) => q.id === info.taskKey);
  if (!e) return;
  if (typeof info.total === 'number' && info.total > 0) e.total = info.total;
  if (typeof info.current === 'number' && info.current >= 0) e.current = Math.min(e.total || info.current, info.current);
  if (info.file) e.file = String(info.file);
  if (info.stage) e.stage = String(info.stage);
  persistQueue();
  if (state.route.name === 'queue') { if (!updateQueueItemDom(e)) scheduleRender(); }
  else if (state.route.name === 'tool' && state.tool.id === e.tool) updateProgressDom(e);
}

function updateProgressDom(e) {
  if (!e) return;
  const shown = Math.max(1, Math.min(e.current || 0, e.total || 1));
  const pct = e.total > 0 ? Math.max(0, Math.min(100, Math.round(((e.current || 0) / e.total) * 100))) : 0;
  const bar = document.getElementById('runBar');
  if (bar) bar.style.width = pct + '%';
  const pb = document.querySelector('#runBox .progress');
  if (pb) { pb.setAttribute('aria-valuenow', String(pct)); pb.setAttribute('aria-valuetext', t('queue.currentStep', { c: shown, t: e.total || 0 })); }
  const txt = document.getElementById('runProgressText');
  if (txt) txt.textContent = t('queue.currentStep', { c: shown, t: e.total || 0 });
  const f = document.getElementById('runProgressFile');
  if (f) f.textContent = baseName(e.file || '');
  const st = document.getElementById('runState');
  if (st) st.textContent = e.cancelling ? t('tool.cancelling') : t('tool.running');
  const cb = document.getElementById('cancel-button');
  if (cb && e.cancelling) { cb.disabled = true; cb.textContent = t('tool.cancelling'); }
}
/** 队列页进度局部更新：只改进度条/文案/元信息，不整页 innerHTML 重绘（保留焦点、选中、滚动与展开）。 */
function updateQueueItemDom(e) {
  if (!e) return false;
  const nodes = $$('.queue-item');
  const node = nodes.find((n) => n.dataset.qi === String(e.id));
  if (!node) return false;
  const shown = Math.max(1, Math.min(e.current || 0, e.total || 1));
  const pct = e.total > 0 ? Math.max(0, Math.min(100, Math.round(((e.current || 0) / e.total) * 100))) : 0;
  const bar = node.querySelector('[data-qbar]');
  if (bar) bar.style.width = pct + '%';
  const wrap = node.querySelector('[data-qbar-wrap]');
  if (wrap) {
    wrap.setAttribute('aria-valuenow', String(pct));
    wrap.setAttribute('aria-valuetext', t('queue.currentStep', { c: shown, t: e.total || 0 }));
  }
  const txt = node.querySelector('[data-qtext]');
  if (txt) txt.textContent = `${t('queue.currentStep', { c: shown, t: e.total || 0 })} · ${baseName(e.file || '')}`;
  const meta = node.querySelector('[data-qmeta]');
  if (meta) meta.textContent = `${t('queue.filesCount', { n: (e.files || []).length })}${e.stage ? ` · ${t('queue.stage', { stage: e.stage })}` : ''}`;
  const cb = node.querySelector('[data-act="cancel-entry"]');
  if (cb && e.cancelling) { cb.disabled = true; cb.textContent = t('tool.cancelling'); }
  return true;
}

function queueStatusKey(st) {
  if (st === 'running') return 'queue.running';
  if (st === 'waiting') return 'queue.waiting';
  if (st === 'success') return 'queue.done';
  if (st === 'partial') return 'queue.partial';
  if (st === 'failed') return 'queue.failed';
  if (st === 'cancelled') return 'queue.cancelled';
  return 'queue.done';
}
function queueStatusTone(st) {
  if (st === 'running') return 'badge-info';
  if (st === 'success') return 'badge-ok';
  if (st === 'partial') return 'badge-warn';
  if (st === 'failed') return 'badge-danger';
  if (st === 'cancelled') return 'badge-muted';
  return 'badge-soft';
}

function renderQueueItem(q, list) {
  const tl = toolById(q.tool);
  const name = tl ? toolName(tl) : q.tool;
  const base = q.files && q.files.length ? baseName(q.files[0]) : '';
  const more = q.files.length > 1 ? ` +${q.files.length - 1}` : '';
  const waitingList = list.filter((x) => x.status === 'waiting');
  const idx = q.status === 'waiting' ? waitingList.findIndex((x) => x.id === q.id) + 1 : 0;
  const shown = Math.max(1, Math.min(q.current || 0, q.total || 1));
  const pct = q.total > 0 ? Math.max(0, Math.min(100, Math.round(((q.current || 0) / q.total) * 100))) : 0;
  const canCancel = q.status === 'running' || q.status === 'waiting';
  let bar = '';
  if (q.status === 'running') {
    bar = `<div class="progress" role="progressbar" data-qbar-wrap aria-label="${esc(t('queue.progressLabel'))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-valuetext="${esc(t('queue.currentStep', { c: shown, t: q.total || 0 }))}"><i data-qbar style="width:${pct}%"></i></div>
      <div class="qi-progress-text small muted" id="qiProgress-${esc(q.id)}" data-qtext>${esc(t('queue.currentStep', { c: shown, t: q.total || 0 }))} · ${esc(baseName(q.file || ''))}</div>`;
  } else if (q.status === 'partial' || q.status === 'success') {
    const d = (q.result && q.result.data) || {};
    bar = `<div class="qi-progress-text small muted">${esc(t('result.generated', { m: (d.outputs || []).length }))}</div>`;
  }
  return `<div class="queue-item ${q.status === 'running' ? 'is-running' : ''}" data-qi="${esc(q.id)}" data-testid="queue-item" data-status="${esc(q.status)}">
    <div class="qi-head">
      <span class="qi-title"><strong>${esc(name)}</strong>${base ? ` · <span class="ellipsis">${esc(base)}${esc(more)}</span>` : ''}</span>
      <span class="spacer"></span>
      ${q.status === 'waiting' && idx ? `<span class="badge badge-muted">${esc(t('queue.position', { n: idx }))}</span>` : ''}
      <span class="badge ${queueStatusTone(q.status)}">${esc(q.cancelling ? t('queue.cancelling') : t(queueStatusKey(q.status)))}</span>
    </div>
    <div class="qi-meta small muted" data-qmeta>${esc(t('queue.filesCount', { n: q.files.length }))}${q.stage && q.status === 'running' ? ` · ${esc(t('queue.stage', { stage: q.stage }))}` : ''}</div>
    ${bar}
    <div class="qi-actions">
      ${canCancel ? `<button type="button" class="btn btn-sm btn-danger" data-act="cancel-entry" data-key="${esc(q.id)}" ${q.cancelling ? 'disabled' : ''}>${esc(q.status === 'waiting' ? t('queue.cancelWaiting') : (q.cancelling ? t('tool.cancelling') : t('tool.cancel')))}</button>` : ''}
      ${q.status !== 'running' && q.status !== 'waiting' && q.result ? `<button type="button" class="btn btn-sm" data-act="queue-result" data-key="${esc(q.id)}">${esc(t('queue.viewResult'))}</button>` : ''}
      ${q.status !== 'running' && q.status !== 'waiting' ? `<button type="button" class="btn btn-sm btn-ghost" data-act="goto-history">${esc(t('queue.goHistory'))}</button>` : ''}
    </div>
  </div>`;
}

function renderQueuePage() {
  const list = state.queue;
  const waiting = list.filter((q) => q.status === 'waiting').length;
  const paused = !!state.paused && waiting > 0 && !state.processing;
  let html = `<div class="view-inner" data-testid="queue-page">
    <div class="page-head"><div><h1>${esc(t('queue.title'))}</h1><p class="sub">${esc(t('queue.sub'))}</p></div>
      ${!state.processing && waiting > 0 ? `<button type="button" class="btn btn-primary" id="queueStartNext" data-testid="queue-start-next" data-act="queue-start-next">${esc(t('queue.startNext'))}</button>` : ''}
    </div>
    <div id="queuePanel" data-testid="queue-panel">
      ${paused ? `<div class="note note-warn" style="margin-bottom:12px">${esc(t('queue.cancelledPaused', { n: waiting }))}</div>` : ''}`;
  if (!list.length) html += `<div class="empty" data-testid="queue-empty"><p>${esc(t('queue.empty'))}</p><div class="empty-actions"><button type="button" class="btn btn-sm btn-primary" data-act="goto-workbench" data-testid="queue-empty-action">${esc(t('queue.emptyAction'))}</button></div></div>`;
  else html += `<div class="queue-list">${list.map((q) => renderQueueItem(q, list)).join('')}</div>`;
  html += `</div></div>`;
  return html;
}

function showQueueResult(id) {
  const q = state.queue.find((x) => x.id === id);
  if (!q || !q.result) return;
  const tl = toolById(q.tool);
  if (!tl) { navigate({ name: 'history' }); return; }
  if (tl.editor === 'html' || tl.id === 'html-edit') { navigate({ name: 'history' }); return; }
  state.lastResultByTool = state.lastResultByTool || {};
  state.lastResultByTool[q.tool] = q.result;
  if (state.tool.id !== q.tool) {
    if (state.tool.id) rememberToolDraft();
    state.tool = newEmptyToolState(q.tool);
    state.tool.files = q.files.slice();
    state.tool.options = Object.assign(defaultsFor(tl), sanitizeOptionsMap(q.userOptions || normalizeOptions(tl, q.options || {}), q.tool));
    state.tool.outDir = q.outDir || '';
    state.tool.result = q.result;
  } else {
    state.tool.result = q.result; state.tool.showAllOutputs = false;
  }
  navigate({ name: 'tool', id: q.tool });
  ensureFileMeta(state.tool.files).then((got) => { if (got) scheduleRender(); });
  if (q.tool === 'pdf-fill-form' && state.tool.files.length === 1) refreshFormFields();
  setTimeout(() => { const el = document.getElementById('resultCard'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' }); }, 80);
}

/* ============================================================
 * 10. 历史记录
 * ============================================================ */
function statusBucket(st) {
  const k = historyStatusKey(st);
  return k.replace('status.', '');
}

function historyFiltered() {
  const f = state.historyFilter || { q: '', status: '', cat: '' };
  const q = String(f.q || '').trim().toLowerCase();
  return historySort(state.history).filter((h) => {
    if (f.status && f.status !== 'all' && statusBucket(h.status) !== f.status) return false;
    if (f.cat && f.cat !== 'all') { const tl = toolById(h.tool); if (!tl || tl.cat !== f.cat) return false; }
    if (q) {
      const txt = [historySearchText(h), toolName(toolById(h.tool)) || '', h.title || '', h.base || ''].join(' ').toLowerCase();
      if (!txt.includes(q)) return false;
    }
    return true;
  });
}

function historyItemHtml(h) {
  const tl = toolById(h.tool);
  const name = tl ? toolName(tl) : (h.tool || '');
  const first = (Array.isArray(h.inputs) && h.inputs.length) ? (typeof h.inputs[0] === 'string' ? h.inputs[0] : (h.inputs[0] && (h.inputs[0].path || h.inputs[0].file)) || '') : '';
  const fileLabel = (first ? baseName(first) : '') + (Number(h.inputCount) > 1 ? ` +${Number(h.inputCount) - 1}` : '');
  const sub = [h.summary || '', t('history.inputCount', { n: Number(h.inputCount) || 0, m: Number(h.outputCount) || 0 })].filter(Boolean).join(' · ');
  return `<div class="hist-item" role="button" tabindex="0" data-act="history-open" data-id="${esc(h.id)}" data-testid="history-item" data-status="${esc(h.status || '')}">
    <span class="hi-st ${historyStatusClass(h.status)}" aria-hidden="true">${historyStatusIcon(h.status)}</span>
    <div class="hi-main">
      <div class="hi-title">${esc(name)}${fileLabel ? ` · ${esc(fileLabel)}` : ''}</div>
      <div class="hi-sub small muted">${esc(sub)}</div>
    </div>
    <span class="hi-when small muted">${esc(relTime(h.createdAt))}</span>
    <div class="hi-actions">
      <button type="button" class="icon-btn fi-btn" data-act="history-delete" data-id="${esc(h.id)}" title="${esc(t('common.delete'))}" aria-label="${esc(t('history.deleteTitle'))}">✕</button>
    </div>
  </div>`;
}

function historyGroupsHtml() {
  const list = historyFiltered();
  if (!list.length) {
    const f = state.historyFilter || { q: '', status: '', cat: '' };
    const filtered = !!(String(f.q || '').trim() || (f.status && f.status !== 'all') || (f.cat && f.cat !== 'all'));
    return `<div class="empty" data-testid="history-empty">
      <p>${esc(state.history.length ? t('history.noMatch') : t('history.empty'))}</p>
      <div class="empty-actions">
        ${filtered ? `<button type="button" class="btn btn-sm" data-act="history-clear-filters" data-testid="history-clear-filters">${esc(t('history.clearFilters'))}</button>` : ''}
        <button type="button" class="btn btn-sm btn-primary" data-act="goto-workbench" data-testid="history-empty-action">${esc(t('history.emptyAction'))}</button>
      </div>
    </div>`;
  }
  const today = dayStart(Date.now());
  const yest = today - 86400000;
  const groups = { today: [], yesterday: [], earlier: [] };
  for (const h of list) {
    const d0 = dayStart(h.createdAt || 0);
    if (d0 >= today) groups.today.push(h); else if (d0 >= yest) groups.yesterday.push(h); else groups.earlier.push(h);
  }
  const out = [];
  for (const [k, labelKey] of [['today', 'history.today'], ['yesterday', 'history.yesterday'], ['earlier', 'history.earlier']]) {
    if (!groups[k].length) continue;
    out.push(`<div class="hist-group" data-group="${k}"><div class="hist-group-title">${esc(t(labelKey))}</div><div class="hist-list">${groups[k].map(historyItemHtml).join('')}</div></div>`);
  }
  return out.join('');
}

function renderHistoryPage() {
  const f = state.historyFilter || { q: '', status: '', cat: '' };
  const statusOpts = [['', 'history.statusAll'], ['success', 'history.statusSuccess'], ['partial', 'history.statusPartial'], ['failed', 'history.statusFailed'], ['cancelled', 'history.statusCancelled']];
  const cats = state.categories || [];
  return `<div class="view-inner" data-testid="history-page">
    <div class="page-head"><div><h1>${esc(t('history.title'))}</h1><p class="sub">${esc(t('history.sub'))}</p></div>
      ${state.history.length ? `<button type="button" class="btn btn-sm btn-ghost" id="historyClear" data-testid="history-clear" data-act="history-clear">${esc(t('history.clear'))}</button>` : ''}
    </div>
    <div class="hist-toolbar">
      <div class="search-box">
        <input type="text" id="historySearch" data-testid="history-search" data-input="history-q" value="${esc(f.q || '')}" placeholder="${esc(t('history.searchPlaceholder'))}" aria-label="${esc(t('history.searchPlaceholder'))}" autocomplete="off" spellcheck="false">
      </div>
      <select id="historyStatus" data-testid="history-status" data-change="history-status" aria-label="${esc(t('history.statusAll'))}">
        ${statusOpts.map(([v, k]) => `<option value="${v}" ${(f.status || '') === v ? 'selected' : ''}>${esc(t(k))}</option>`).join('')}
      </select>
      <select id="historyCat" data-testid="history-cat" data-change="history-cat" aria-label="${esc(t('tools.filterLabel'))}">
        <option value="">${esc(t('history.catAll'))}</option>
        ${cats.filter((c) => c.id !== 'all').map((c) => `<option value="${esc(c.id)}" ${f.cat === c.id ? 'selected' : ''}>${esc(catName(c))}</option>`).join('')}
      </select>
    </div>
    <div id="historyGroups" data-testid="history-list">${historyGroupsHtml()}</div>
  </div>`;
}

function historyDetailHtml(h) {
  const tl = toolById(h.tool);
  const name = tl ? toolName(tl) : (h.tool || '');
  const inputs = Array.isArray(h.inputFiles) ? h.inputFiles : (Array.isArray(h.inputs) ? h.inputs : []);
  const outputs = Array.isArray(h.outputs) ? h.outputs : [];
  const fails = Array.isArray(h.failed) ? h.failed : [];
  const optKeys = h.options && typeof h.options === 'object' ? Object.keys(h.options) : [];
  const pathOf = (x) => (typeof x === 'string' ? x : (x && (x.path || x.file)) || '');
  const rowsFor = (list, withOpen) => `<div class="output-list">${list.map((x) => {
    const p = pathOf(x);
    return `<div class="output-row"><span class="oname ellipsis" title="${esc(p)}">${esc(baseName(p))}</span><span class="small muted ellipsis grow" title="${esc(p)}">${esc(shortPath(dirName(p), 34))}</span>${withOpen ? `<button type="button" class="btn btn-sm btn-ghost" data-act="open-output" data-path="${esc(p)}">${esc(t('result.open'))}</button>` : ''}<button type="button" class="btn btn-sm btn-ghost" data-act="reveal-output" data-path="${esc(p)}" aria-label="${esc(t('common.reveal'))}">${esc(t('common.reveal'))}</button></div>`;
  }).join('')}</div>`;
  return `<div class="hist-detail">
    <div class="row"><strong>${esc(name)}</strong><span class="badge badge-${historyStatusClass(h.status) === 'ok' ? 'ok' : historyStatusClass(h.status) === 'warn' ? 'warn' : historyStatusClass(h.status) === 'bad' ? 'danger' : 'muted'}">${esc(t(historyStatusKey(h.status)))}</span></div>
    <div class="small muted">${esc(t('history.when'))}：${esc(fmtDateTime(h.createdAt))} · ${esc(t('history.duration'))}：${esc(fmtDuration(h.durationMs))}</div>
    <div class="settings-section"><div class="panel-title">${esc(t('history.inputs'))}</div>${inputs.length ? rowsFor(inputs, false) : `<p class="small muted">${esc(t('history.noInputs'))}</p>`}</div>
    <div class="settings-section"><div class="panel-title">${esc(t('history.outputs'))}</div>${outputs.length ? rowsFor(outputs, true) : `<p class="small muted">${esc(t('history.noOutputs'))}</p>`}</div>
    <div class="settings-section"><div class="panel-title">${esc(t('history.options'))}</div>${optKeys.length ? `<div class="output-list">${optKeys.map((k) => `<div class="output-row"><span class="oname">${esc(tl ? optLabel((tl.options || []).find((o) => o.key === k) || { key: k }) : k)}</span><span class="small muted">${esc(tl ? optionValueText(tl, k, h.options[k]) : String(h.options[k]))}</span></div>`).join('')}</div>` : `<p class="small muted">${esc(t('history.noOptions'))}</p>`}</div>
    ${fails.length ? `<div class="settings-section"><div class="panel-title">${esc(t('history.failedList'))}</div><div class="output-list">${fails.map((x) => {
      const raw = (x && typeof x === 'object') ? (x.message || x.error || x.reason || '') : String(x || '');
      const code = (x && typeof x === 'object') ? (x.code || x.errorCode || '') : '';
      return `<div class="output-row"><span class="oname">${esc(baseName(pathOf(x) || (x && x.name) || ''))}</span><span class="small muted">${esc(errText(code, raw))}</span></div>`;
    }).join('')}</div></div>` : ''}
    ${h.summary ? `<p class="small muted" style="margin-top:8px">${esc(String(h.summary))}</p>` : ''}
  </div>`;
}

function startToolWith(tl, paths, options) {
  if (!tl) return;
  if (state.tool.id && state.tool.id !== tl.id) rememberToolDraft();
  const useOpts = options && typeof options === 'object' ? normalizeOptions(tl, options) : null;
  state.tool = newEmptyToolState(tl.id);
  state.tool.files = uniq(paths || []).slice(0, 1000);
  state.tool.options = useOpts ? Object.assign(defaultsFor(tl), useOpts) : defaultsFor(tl);
  if (!useOpts) {
    const defP = state.presets.find((p) => p.id === presetDefaultId(tl.id) && p.tool === tl.id);
    if (defP) { state.tool.options = Object.assign(defaultsFor(tl), normalizeOptions(tl, defP.options || {})); state.tool.pickedPreset = defP.id; }
  }
  if (state.toolDrafts) delete state.toolDrafts[tl.id]; // 新的来源覆盖旧草稿
  navigate({ name: 'tool', id: tl.id });
  if (state.tool.files.length) ensureFileMeta(state.tool.files).then((got) => { if (got) scheduleRender(); });
  if (tl.id === 'pdf-fill-form' && state.tool.files.length === 1) refreshFormFields();
}

async function resolveExistingInputFiles(paths) {
  const arr = uniq((paths || []).map(String).filter(Boolean));
  const ok = []; const missing = [];
  if (!arr.length) return { ok, missing };
  const checks = await Promise.all(arr.map(async (p) => {
    try { return { p, list: normExpandList(await call('expand', { kind: 'any', paths: [p] })) }; }
    catch (err) { return { p, code: (err && err.code) || 'FAILED' }; }
  }));
  for (const c of checks) {
    if (c.list && c.list.length) ok.push(...c.list);
    else missing.push(c.p);
  }
  return { ok: uniq(ok), missing: uniq(missing) };
}
function missingFilesModal(missing, remaining, onContinue) {
  const shown = missing.slice(0, 8).map((p) => `<li><span class="oname" title="${esc(p)}">${esc(baseName(p))}</span> <span class="small muted">${esc(shortPath(dirName(p), 40))}</span></li>`).join('');
  const more = missing.length > 8 ? `<li class="small muted">+${missing.length - 8}</li>` : '';
  openModal({
    title: t('history.missingFilesTitle'),
    body: `<p>${esc(t('history.missingFilesDesc', { n: missing.length }))}</p><ul class="output-list missing-list">${shown}${more}</ul>`,
    actions: [
      {
        label: remaining > 0 ? t('history.useRemaining', { n: remaining }) : t('history.missingOnlyClose'),
        cls: remaining > 0 ? 'btn-primary' : 'btn-ghost', id: 'history-missing-continue',
        onClick: () => { closeModal(); if (remaining > 0) onContinue(); },
      },
    ],
  });
}
function applyRetryHistory(tl, h, mode, inputs) {
  if (tl.editor === 'html' || tl.id === 'html-edit') {
    if (inputs.length) openEditor(inputs[0]); else navigate({ name: 'tool', id: tl.id });
    return;
  }
  if (mode === 'same') {
    if (!h.options || !Object.keys(h.options || {}).length) toast(t('history.againDefaults'));
    startToolWith(tl, inputs, h.options || null);
  } else {
    state.pendingFiles = inputs;
    state.toolsFilter = { q: '', cat: tl.cat || 'all' };
    navigate({ name: 'tools' });
  }
}
async function retryHistory(h, mode) {
  const tl = toolById(h.tool);
  if (!tl) { toast(t('presets.unknownTool', { id: h.tool })); navigate({ name: 'tools' }); return; }
  const rawInputs = Array.isArray(h.inputFiles) ? h.inputFiles : (Array.isArray(h.inputs) ? h.inputs.map((x) => (typeof x === 'string' ? x : (x && (x.path || x.file)) || '')).filter(Boolean) : []);
  const inputs = uniq(rawInputs.map(String).filter(Boolean));
  if (!inputs.length) { applyRetryHistory(tl, h, mode, []); return; }
  let checked;
  try { checked = await resolveExistingInputFiles(inputs); }
  catch (err) { toast(t('history.retryCheckFailed')); return; }
  if (checked.missing.length) {
    missingFilesModal(checked.missing, checked.ok.length, () => applyRetryHistory(tl, h, mode, checked.ok));
    return;
  }
  applyRetryHistory(tl, h, mode, checked.ok.length ? checked.ok : inputs);
}

function openHistoryDetail(id) {
  const h = state.history.find((x) => x.id === id);
  if (!h) return;
  openModal({
    title: t('history.detail'), wide: true,
    body: historyDetailHtml(h),
    actions: [
      { label: t('common.close'), cls: 'btn-ghost', id: 'history-close', onClick: () => closeModal() },
      { label: t('history.retool'), cls: 'btn-ghost', id: 'history-retool', onClick: () => { closeModal(); retryHistory(h, 'other'); } },
      { label: t('history.again'), cls: 'btn-primary', id: 'history-again', onClick: () => { closeModal(); retryHistory(h, 'same'); } },
    ],
  });
}

function askConfirm(cfg) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };
    openModal({
      title: cfg.title || '',
      body: `<p>${esc(cfg.body || '')}</p>`,
      actions: [
        { label: cfg.cancelText || t('common.cancel'), cls: 'btn-ghost', id: 'modal-cancel', onClick: () => { finish(false); closeModal(); } },
        { label: cfg.confirmText || t('common.confirm'), cls: cfg.danger ? 'btn-danger-solid' : 'btn-primary', id: 'modal-confirm', onClick: () => { finish(true); closeModal(); } },
      ],
      onClose: () => finish(false),
    });
  });
}

async function deleteHistoryItem(id) {
  const h = state.history.find((x) => x.id === id);
  if (!h) return;
  const ok = await askConfirm({ title: t('history.deleteTitle'), body: t('history.deleteDesc'), confirmText: t('common.delete'), danger: true });
  if (!ok) return;
  try {
    await call('history-delete', { id });
    state.history = state.history.filter((x) => x.id !== id);
    toast(t('history.deleted'));
    scheduleRender();
  } catch (err) { toast(errMsg(err)); }
}

async function clearHistoryAll() {
  if (!state.history.length) return;
  const ok = await askConfirm({ title: t('history.clearTitle'), body: t('history.clearDesc'), confirmText: t('history.clear'), danger: true });
  if (!ok) return;
  try {
    await call('history-clear');
    state.history = [];
    toast(t('history.cleared'));
    scheduleRender();
  } catch (err) { toast(errMsg(err)); }
}

/* ============================================================
 * 11. 我的预设
 * ============================================================ */
function presetSummary(p) {
  const tl = toolById(p.tool);
  if (!tl) return [];
  const vals = normalizeOptions(tl, p.options || {});
  const out = [];
  for (const opt of (tl.options || [])) {
    const v = vals[opt.key];
    if (v === undefined || v === null || v === '') continue;
    out.push(`${optLabel(opt)}：${optionValueText(tl, opt.key, v)}`);
  }
  return out;
}

function presetCardHtml(p) {
  const tl = toolById(p.tool);
  const name = tl ? toolName(tl) : t('presets.unknownTool', { id: p.tool });
  const opts = presetSummary(p);
  const def = presetDefaultId(p.tool) === p.id;
  return `<div class="preset-card" data-testid="preset-card" data-id="${esc(p.id)}" data-tool="${esc(p.tool)}">
    <div class="pc-head">
      <span class="pc-name" title="${esc(p.name)}">${esc(p.name)}</span>
      ${def ? `<span class="badge badge-ok">${esc(t('presets.defaultOn'))}</span>` : ''}
    </div>
    <div class="pc-tool">${esc(t('presets.tool'))}：${esc(name)}</div>
    ${opts.length ? `<div class="pc-opts">${opts.slice(0, 6).map((s) => `<span class="pc-opt" title="${esc(s)}">${esc(s)}</span>`).join('')}${opts.length > 6 ? `<span class="pc-opt">+${opts.length - 6}</span>` : ''}</div>` : ''}
    <div class="pc-actions">
      <button type="button" class="btn btn-sm btn-primary" data-act="preset-use" data-id="${esc(p.id)}" data-testid="preset-use">${esc(t('presets.use'))}</button>
      <button type="button" class="btn btn-sm btn-ghost" data-act="preset-pin" data-id="${esc(p.id)}" aria-pressed="${presetIsPinned(p.id) ? 'true' : 'false'}">${esc(presetIsPinned(p.id) ? t('presets.unpin') : t('presets.pin'))}</button>
      <button type="button" class="btn btn-sm btn-ghost" data-act="preset-default" data-id="${esc(p.id)}" ${def ? 'disabled' : ''}>${esc(def ? t('presets.defaultOn') : t('presets.default'))}</button>
      <span class="spacer"></span>
      <button type="button" class="btn btn-sm btn-ghost" data-act="preset-delete" data-id="${esc(p.id)}" aria-label="${esc(t('presets.deleteTitle', { name: p.name }))}">${esc(t('common.delete'))}</button>
    </div>
  </div>`;
}

function renderPresetsPage() {
  const list = state.presets.slice();
  const toolIds = uniq(list.map((p) => p.tool));
  let filter = state.presetFilter || 'all';
  if (filter !== 'all' && !toolIds.includes(filter)) filter = 'all';
  const shown = filter === 'all' ? list : list.filter((p) => p.tool === filter);
  shown.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  return `<div class="view-inner" data-testid="presets-page">
    <div class="page-head"><div><h1>${esc(t('presets.title'))}</h1><p class="sub">${esc(t('presets.sub'))}</p></div></div>
    <div class="preset-toolbar">
      <select id="presetFilter" data-testid="preset-filter" data-change="preset-filter" aria-label="${esc(t('tools.filterLabel'))}">
        <option value="all" ${filter === 'all' ? 'selected' : ''}>${esc(t('presets.filterAll'))}</option>
        ${toolIds.map((id) => `<option value="${esc(id)}" ${filter === id ? 'selected' : ''}>${esc(toolName(toolById(id)) || id)}</option>`).join('')}
      </select>
      <span class="small muted">${esc(t('presets.newHint'))}</span>
      <span class="spacer"></span>
      <button type="button" class="btn btn-sm" data-act="preset-export" data-testid="preset-export">${esc(t('presets.export'))}</button>
      <button type="button" class="btn btn-sm" data-act="preset-import" data-testid="preset-import">${esc(t('presets.import'))}</button>
    </div>
    ${!list.length
      ? `<div class="empty" data-testid="presets-empty"><p>${esc(t('presets.empty'))}</p><div class="empty-actions"><button type="button" class="btn btn-sm btn-primary" data-act="goto-tools" data-testid="presets-empty-action">${esc(t('presets.emptyAction'))}</button></div></div>`
      : (shown.length ? `<div class="preset-grid" id="presetsGrid">${shown.map(presetCardHtml).join('')}</div>` : `<div class="empty">${esc(t('presets.emptyFor'))}</div>`)}
  </div>`;
}

function usePreset(id) {
  const p = state.presets.find((x) => x.id === id);
  if (!p) return;
  const tl = toolById(p.tool);
  if (!tl) { toast(t('presets.unknownTool', { id: p.tool })); return; }
  if (tl.editor === 'html' || tl.id === 'html-edit') { navigate({ name: 'tool', id: tl.id }); return; }
  startToolWith(tl, [], p.options || {});
  state.tool.pickedPreset = p.id;
  scheduleRender();
}

function togglePresetDefault(id, stayOnTool) {
  const p = state.presets.find((x) => x.id === id);
  if (!p) return;
  const m = state.presetMeta || (state.presetMeta = { defaults: {}, pins: [] });
  if (!m.defaults) m.defaults = {};
  if (m.defaults[p.tool] === p.id) delete m.defaults[p.tool]; else m.defaults[p.tool] = p.id;
  savePresetMeta();
  if (stayOnTool && state.tool.id === p.tool) {
    if (m.defaults[p.tool] === p.id) state.tool.pickedPreset = p.id;
    else if (state.tool.pickedPreset === p.id) state.tool.pickedPreset = '';
  }
  toast(t('presets.default') + '：' + p.name);
  scheduleRender();
}

async function deletePreset(id, stayOnTool) {
  const p = state.presets.find((x) => x.id === id);
  if (!p) return;
  const ok = await askConfirm({ title: t('presets.deleteTitle', { name: p.name }), body: t('presets.deleteDesc'), confirmText: t('presets.delete'), danger: true });
  if (!ok) return;
  try {
    const next = await call('preset-delete', { id });
    state.presets = Array.isArray(next) ? next : state.presets.filter((x) => x.id !== id);
    prunePresetMeta();
    if (stayOnTool && state.tool.id === p.tool) {
      if (state.tool.pickedPreset === id) state.tool.pickedPreset = '';
    }
    toast(t('presets.deleted'));
    scheduleRender();
  } catch (err) { toast(errMsg(err)); }
}

async function exportPresets() {
  try {
    const r = await call('preset-export');
    if (!r || r.canceled) return; // 取消时静默
    toast(t('presets.exported', { n: Number(r.count) || 0 }));
  } catch (err) { toast(errMsg(err)); }
}

/** 把核心返回的 rejected.reason 映射到当前语言文案（序号用原文件里的 1 基条目号）。 */
function importSkipReasonText(item) {
  const no = (Number(item && item.index) || 0) + 1;
  const map = {
    'not-object': 'notObject',
    'missing-name': 'missingName',
    'unknown-tool': 'unknownTool',
    'bad-options': 'badOptions',
    limit: 'limit',
  };
  const key = 'presets.importSkip.' + (map[item && item.reason] || 'generic');
  return t(key, { n: no });
}

/** 被跳过的条目用模态逐条展示原因，不让警告悄悄消失。 */
function showImportReport(rejected) {
  if (!Array.isArray(rejected) || !rejected.length) return;
  const MAX_SHOWN = 50;
  const shown = rejected.slice(0, MAX_SHOWN).map((it) => `<li>${esc(importSkipReasonText(it))}</li>`).join('');
  const more = rejected.length > MAX_SHOWN ? `<li class="small muted">${esc(t('presets.importSkipMore', { n: rejected.length - MAX_SHOWN }))}</li>` : '';
  openModal({
    title: t('presets.importWarningsTitle', { n: rejected.length }),
    body: `<p>${esc(t('presets.importWarningsDesc'))}</p><ul class="output-list">${shown}${more}</ul>`,
    actions: [{ label: t('common.close'), cls: 'btn-primary', id: 'preset-import-report-close', onClick: () => closeModal() }],
  });
}

async function importPresets() {
  try {
    const r = await call('preset-import');
    if (!r || r.canceled) return; // 取消时静默
    state.presets = Array.isArray(r.presets) ? r.presets : state.presets;
    prunePresetMeta();
    savePresetMeta();
    const imported = Array.isArray(r.imported) ? r.imported.length : 0;
    const skipped = Number(r.skipped) || 0;
    toast(skipped > 0
      ? t('presets.importResult', { n: imported, m: skipped })
      : t('presets.imported', { n: imported }));
    scheduleRender();
    showImportReport(r.rejected);
  } catch (err) { toast(errMsg(err)); }
}

async function savePreset() {
  const ts = state.tool;
  const tl = toolById(ts.id);
  if (!tl) return;
  const hasExisting = state.presets.some((p) => p.tool === ts.id);
  const name = await promptModal({
    title: t('tool.presetSave'), label: t('tool.presetNamePrompt'), placeholder: t('tool.presetNamePh'),
    confirmText: t('tool.presetSave'), hint: hasExisting ? t('tool.presetSameNameHint') : t('presets.sub'),
    validate: (v) => {
      if (!v) return t('tool.presetNameRequired');
      return '';
    },
  });
  if (name == null) return;
  try {
    const cleanName = String(name).replace(/\s+/g, ' ').trim();
    const same = state.presets.find((p) => p.tool === ts.id && p.name === cleanName);
    const payload = { name: cleanName, tool: ts.id, options: JSON.parse(JSON.stringify(stripSensitiveDeep(normalizeOptions(tl, ts.options)))) };
    if (same) payload.id = same.id; // 同名覆盖更新，不产生重复
    const next = await call('preset-save', payload);
    state.presets = Array.isArray(next) ? next : state.presets;
    prunePresetMeta();
    const created = state.presets.filter((p) => p.tool === ts.id && p.name === cleanName).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0];
    if (created) ts.pickedPreset = created.id;
    toast(same ? t('tool.presetOverwritten', { name: cleanName }) : t('tool.presetSaved', { name: cleanName }));
    scheduleRender();
  } catch (err) {
    const code = err && err.code;
    toast(code === 'BAD_PRESET' ? t('tool.presetNameRequired') : errMsg(err));
  }
}

/* ============================================================
 * 12. 设置
 * ============================================================ */
function compText(c, field) {
  const k = `comp.${c.id}.${field}`;
  const v = t(k);
  if (v && v !== k) return v;
  if (field === 'name') return c.name || c.id;
  if (field === 'desc') return c.detail || c.desc || '';
  return '';
}

function openSite(url) {
  if (!safeUrl(url)) return;
  logNet('website', url);
  call('open-url', { url }).catch((err) => toast(errMsg(err)));
}

function logNet(kind, detail) {
  state.netLog = state.netLog || [];
  state.netLog.unshift({ kind, detail: String(detail || ''), at: Date.now() });
  if (state.netLog.length > 30) state.netLog.length = 30;
}

function netKindLabel(kind) {
  const k = 'settings.net.' + kind;
  const v = t(k);
  return v && v !== k ? v : (kind || '');
}

function renderGeneralPanel() {
  const s = state.settings;
  const theme = s.theme || 'system';
  const langV = s.lang || 'system';
  const outHint = state.defaultOutHint || '';
  const reminder = reminderOn();
  const notifOk = typeof Notification !== 'undefined';
  return `<div class="settings-panel" data-testid="settings-general" id="settingsGeneral">
    <h2>${esc(t('settings.generalTitle'))}</h2>
    <div class="settings-card">
      <div class="set-row">
        <div class="set-label"><div class="sl-title">${esc(t('settings.language'))}</div><div class="sl-hint">${esc(t('settings.languageHint'))}</div></div>
        <div class="set-control">
          <select id="settingLang" data-testid="setting-lang" data-change="setting-lang" aria-label="${esc(t('settings.language'))}">
            <option value="system" ${langV === 'system' ? 'selected' : ''}>${esc(t('settings.langSystem'))}</option>
            <option value="zh-CN" ${langV === 'zh-CN' ? 'selected' : ''}>简体中文</option>
            <option value="en-US" ${langV === 'en-US' ? 'selected' : ''}>English</option>
          </select>
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><div class="sl-title">${esc(t('settings.theme'))}</div><div class="sl-hint">${esc(t('settings.themeHint'))}</div></div>
        <div class="set-control">
          <select id="settingTheme" data-testid="setting-theme" data-change="setting-theme" aria-label="${esc(t('settings.theme'))}">
            <option value="system" ${theme === 'system' ? 'selected' : ''}>${esc(t('top.themeSystem'))}</option>
            <option value="light" ${theme === 'light' ? 'selected' : ''}>${esc(t('top.themeLight'))}</option>
            <option value="dark" ${theme === 'dark' ? 'selected' : ''}>${esc(t('top.themeDark'))}</option>
          </select>
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><div class="sl-title">${esc(t('settings.outDir'))}</div><div class="sl-hint">${esc(t('settings.outDirHint'))}</div></div>
        <div class="set-control">
          <div class="outdir-box" id="settingsOutDir" data-testid="settings-outdir">${esc(s.outputDir || outHint || t('settings.outDirNotSet'))}</div>
          <div class="row" style="flex-wrap:wrap">
            <button type="button" class="btn btn-sm" id="settingsOutDirChoose" data-act="settings-outdir-choose">${esc(t('settings.outDirChoose'))}</button>
            <button type="button" class="btn btn-sm btn-ghost" id="settingsOutDirReset" data-act="settings-outdir-reset" ${s.outputDir ? '' : 'disabled'}>${esc(t('settings.outDirReset'))}</button>
          </div>
          <div class="small muted">${esc(t('settings.outDirDefault'))}</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><div class="sl-title">${esc(t('settings.outputName'))}</div><div class="sl-hint">${esc(t('settings.outputNameHint'))}</div></div>
        <div class="set-control">
          <input type="text" id="settingOutputName" data-testid="setting-output-name" data-change="setting-output-name" maxlength="200" value="${esc(s.outputNameTemplate || '')}" placeholder="{name}-{date}-{index}" autocomplete="off" spellcheck="false" aria-label="${esc(t('settings.outputName'))}">
          <div class="small muted">${esc(t('settings.outputNameVars'))}</div>
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><div class="sl-title">${esc(t('settings.reminder'))}</div><div class="sl-hint">${esc(t('settings.reminderHint'))}</div></div>
        <div class="set-control">
          <label class="opt-switch"><input type="checkbox" id="settingReminder" data-testid="setting-reminder" data-change="setting-reminder" ${reminder && notifOk ? 'checked' : ''}><span>${esc(t('settings.reminderOn'))}</span></label>
          ${!notifOk ? `<div class="small muted">${esc(t('settings.reminderUnsupported'))}</div>` : ''}
        </div>
      </div>
      <div class="set-row">
        <div class="set-label"><div class="sl-title">${esc(t('settings.tour'))}</div></div>
        <div class="set-control"><div><button type="button" class="btn btn-sm" id="settingsTour" data-act="settings-tour">${esc(t('settings.tourBtn'))}</button></div></div>
      </div>
    </div>
    <p class="about-foot">${esc(t('settings.doneNote'))} · ${esc(t('settings.langInstant'))} ${esc(t('settings.themeInstant'))}</p>
  </div>`;
}

function componentStageText(inst) {
  if (!inst) return '';
  if (inst.stage === 'prepare') return t('settings.compStagePreparing');
  if (inst.stage === 'download') {
    const pct = Number(inst.percent) || 0;
    return t('settings.compStageDownloading', { p: pct });
  }
  if (inst.stage === 'verify') return t('settings.compStageVerifying');
  if (inst.stage === 'install') return t('settings.compStageInstalling');
  if (inst.stage === 'done') return t('settings.compStageDone');
  return t('settings.compStagePreparing');
}

function renderComponentsPanel() {
  const list = state.components || [];
  const ready = list.filter((c) => c.status === 'ready').length;
  const missing = list.filter((c) => c.status === 'missing').length;
  const inst = state.compInstall && state.compInstall.running ? state.compInstall : null;
  return `<div class="settings-panel" data-testid="settings-components" id="settingsComponents">
    <h2>${esc(t('settings.componentsTitle'))}</h2>
    <p class="muted" style="font-size:13px;line-height:1.7;margin-bottom:10px">${esc(t('settings.componentsLead'))}</p>
    <div class="comp-summary">
      <span class="badge badge-ok">${esc(t('settings.compReady', { n: ready }))}</span>
      ${missing ? `<span class="badge badge-warn">${esc(t('settings.compMissing', { m: missing }))}</span>` : ''}
      <span class="spacer"></span>
      <button type="button" class="btn btn-sm" id="compRecheck" data-testid="comp-recheck" data-act="comp-recheck" ${inst ? 'disabled' : ''}>${esc(t('settings.compRecheck'))}</button>
    </div>
    <div class="comp-list" data-testid="comp-list">
      ${list.map((c) => {
        const isReady = c.status === 'ready';
        const desc = compText(c, 'desc');
        const size = compText(c, 'size');
        const installing = inst && inst.id === c.id;
        const canInstall = !isReady && c.installable === true;
        return `<div class="comp-card" data-comp="${esc(c.id)}" data-status="${esc(c.status)}">
          <div class="cc-icon">${esc(c.id)}</div>
          <div class="cc-main">
            <div class="cc-name">${esc(compText(c, 'name'))} <span class="badge ${isReady ? 'badge-ok' : 'badge-warn'}">${esc(isReady ? t('settings.compReadyLabel') : t('settings.compMissingLabel'))}</span></div>
            ${desc ? `<div class="cc-desc">${esc(desc)}</div>` : ''}
            ${size ? `<div class="cc-size">${esc(size)}</div>` : ''}
            ${!isReady && !installing ? `<div class="cc-size">${esc(c.detail || '')}</div>` : ''}
            ${installing ? `<div class="comp-progress" data-testid="comp-progress" id="compProgress-${esc(c.id)}">
              <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(inst.percent || 0)}"><i id="compBar-${esc(c.id)}" style="width:${Math.max(0, Math.min(100, inst.percent || 0))}%"></i></div>
              <div class="progress-label"><span id="compStage-${esc(c.id)}">${esc(componentStageText(inst))}</span><span id="compPct-${esc(c.id)}">${Math.round(inst.percent || 0)}%</span></div>
            </div>` : ''}
          </div>
          <div class="cc-actions">
            ${canInstall && installing ? `<button type="button" class="btn btn-sm" data-act="comp-cancel" data-id="${esc(c.id)}" data-testid="comp-cancel" ${inst.cancelling ? 'disabled' : ''}>${esc(t(inst.cancelling ? 'settings.compCancelling' : 'settings.compCancel'))}</button>` : ''}
            ${canInstall && !installing ? `<button type="button" class="btn btn-sm btn-primary" data-act="comp-install" data-id="${esc(c.id)}" data-testid="comp-install" ${inst ? 'disabled' : ''}>${esc(t('settings.compInstall'))}</button>` : ''}
            <button type="button" class="btn btn-sm btn-ghost" data-act="open-url" data-url="${esc(SITE_APP)}">${esc(t('settings.compMore'))}</button>
          </div>
        </div>`;
      }).join('')}
    </div>
    ${missing ? `<div class="note note-info" style="margin-top:10px;line-height:1.7">${esc(t('settings.compInstallNote'))}</div>` : ''}
    <div class="settings-section"><h3>${esc(t('settings.compBasicsTitle'))}</h3><div class="settings-card small muted" style="line-height:1.7">${esc(t('settings.compBasics'))}</div></div>
  </div>`;
}
function renderPrivacyPanel() {
  const s = state.settings;
  const consent = s.usageConsent === 'granted';
  const locked = !!state.usageLocked;
  let draftCount = 0;
  try { const d = window.ZJHtmlEditor && window.ZJHtmlEditor.drafts ? window.ZJHtmlEditor.drafts() : []; draftCount = Array.isArray(d) ? d.length : 0; } catch { draftCount = 0; }
  const logs = state.netLog || [];
  return `<div class="settings-panel" data-testid="settings-privacy" id="settingsPrivacy">
    <h2>${esc(t('settings.privacyTitle'))}</h2>
    <ul class="privacy-lead">
      <li>${esc(t('settings.privacyPrinciple'))}</li>
      <li>${esc(t('settings.privacyPrinciple2'))}</li>
      <li>${esc(t('settings.privacyPrinciple3'))}</li>
    </ul>
    <div class="settings-section" style="margin-top:0">
      <h3>${esc(t('settings.privacyListTitle'))}</h3>
      <ol class="privacy-list">
        <li>${esc(t('settings.privacy1'))}</li>
        <li>${esc(t('settings.privacy2'))}</li>
        <li>${esc(t('settings.privacy3'))}</li>
        <li>${esc(t('settings.privacy4'))}</li>
        <li>${esc(t('settings.privacy5'))}</li>
        <li>${esc(t('settings.privacy6'))}</li>
      </ol>
    </div>
    <div class="settings-section">
      <h3>${esc(t('settings.privacyNeverTitle'))}</h3>
      <p class="small muted" style="line-height:1.7">${esc(t('settings.privacyNever'))}</p>
    </div>
    <div class="settings-section" id="usageSection" data-testid="settings-usage">
      <h3>${esc(t('settings.usageTitle'))}</h3>
      <div class="usage-row">
        <div class="ur-text">
          <div class="ur-title">${esc(t('settings.usageLead'))}</div>
          <div class="ur-state ${consent ? '' : 'muted'}">${esc(locked ? t('settings.usageLocked') : (consent ? t('settings.usageOn') : t('settings.usageOff')))}</div>
        </div>
        <label class="switch" title="${esc(t('settings.usageSwitch'))}"><input type="checkbox" id="usageConsent" data-testid="usage-consent" data-change="usage-consent" aria-label="${esc(t('settings.usageSwitch'))}" ${consent ? 'checked' : ''} ${locked ? 'disabled' : ''}><span class="track" aria-hidden="true"></span></label>
      </div>
      <div class="privacy-details">
        <details><summary>${esc(t('settings.usageSendsTitle'))}</summary><p style="margin-top:6px">${esc(t('settings.usageSends'))}</p><p>${esc(t('settings.usageNever'))}</p></details>
      </div>
    </div>
    <div class="settings-section">
      <h3>${esc(t('settings.draftsTitle'))}</h3>
      <div class="settings-card row" style="justify-content:space-between;gap:10px;flex-wrap:wrap">
        <span class="small muted">${esc(draftCount ? t('settings.draftsCount', { n: draftCount }) : t('settings.draftsNone'))}</span>
        <button type="button" class="btn btn-sm btn-ghost" data-act="drafts-clear" ${draftCount ? '' : 'disabled'}>${esc(t('settings.draftsClear'))}</button>
      </div>
    </div>
    <div class="settings-section">
      <h3>${esc(t('settings.netRecent'))}</h3>
      <div class="settings-card">
        ${logs.length
          ? `<div class="output-list">${logs.map((l) => `<div class="output-row"><span class="oname">${esc(netKindLabel(l.kind))}</span><span class="small muted grow ellipsis" title="${esc(l.detail)}">${esc(l.detail)}</span><span class="small muted">${esc(fmtClock(l.at))}</span></div>`).join('')}</div>`
          : `<div class="small muted">${esc(t('settings.netNone'))}</div>`}
        <div class="small muted" style="margin-top:8px">${esc(t('settings.noNetLog'))}</div>
      </div>
      <div class="row" style="margin-top:10px;flex-wrap:wrap;gap:6px">
        <button type="button" class="btn btn-sm" data-act="open-privacy">${esc(t('settings.aboutPrivacy'))}</button>
        <button type="button" class="btn btn-sm" data-act="open-url" data-url="${esc(SITE_FEEDBACK)}">${esc(t('settings.netFeedback'))}</button>
        <button type="button" class="btn btn-sm" data-act="open-url" data-url="${esc(SITE_APP)}">${esc(t('settings.netSite'))}</button>
      </div>
    </div>
  </div>`;
}

function renderShortcutsPanel() {
  const mac = state.isMac || /Mac/i.test(state.platform || '');
  const MOD = mac ? '⌘' : 'Ctrl';
  // 主界面（工具页/全局）快捷键：只列真正绑定了的键。
  const mainRows = [
    ['settings.sc.palette', [MOD, 'K']],
    ['settings.sc.tools', [MOD, '1']],
    ['settings.sc.settings', [MOD, ',']],
    ['settings.sc.run', [MOD, '↵']],
    ['settings.sc.cancel', ['Esc']],
    ['settings.sc.esc', ['Esc']],
  ];
  // 编辑网页（全屏编辑器内生效，由 html-editor.js 处理）。
  const editorRows = [
    ['settings.sc.find', [MOD, 'F']],
    ['settings.sc.saveDraft', [MOD, 'S']],
    ['settings.sc.undo', [MOD, 'Z']],
    ['settings.sc.redo', [MOD, mac ? '⇧' : 'Shift', 'Z']],
    ['settings.sc.del', ['Del']],
    ['settings.sc.copy', [MOD, 'C']],
    ['settings.sc.paste', [MOD, 'V']],
    ['settings.sc.group', [MOD, 'g']],
    ['settings.sc.move', ['↑', '↓', '←', '→']],
  ];
  const table = (rows) => `<div class="settings-card" style="padding:6px 10px">
      <table class="sc-table"><tbody>
        ${rows.map(([k, keys]) => `<tr><td>${esc(t(k))}</td><td style="width:40%"><div class="sc-keys">${keys.map((x) => `<kbd>${esc(x)}</kbd>`).join('')}</div></td></tr>`).join('')}
      </tbody></table>
    </div>`;
  return `<div class="settings-panel" data-testid="settings-shortcuts" id="settingsShortcuts">
    <h2>${esc(t('settings.shortcutsTitle'))}</h2>
    <p class="small muted" style="line-height:1.7;margin-bottom:10px">${esc(t('settings.shortcutsLead'))}</p>
    <h3 class="sc-scope">${esc(t('settings.scopeMain'))}</h3>
    ${table(mainRows)}
    <h3 class="sc-scope">${esc(t('settings.scopeEditor'))}</h3>
    <p class="small muted" style="margin:0 0 6px;line-height:1.7">${esc(t('settings.shortcutsInEditor'))}</p>
    ${table(editorRows)}
  </div>`;
}

function renderUpdateBox() {
  const u = state.updateState;
  const last = state.lastChecked ? settingsTime(state.lastChecked) : t('settings.lastCheckNever');
  const atNote = `<div class="small muted">${esc(state.lastChecked ? t('settings.updateOkAt', { t: last }) : t('settings.lastCheckNever'))}</div>`;
  if (!u) return `<div class="update-box" id="updateBox" data-testid="update-box">${atNote}</div>`;
  if (u.status === 'checking') return `<div class="update-box" id="updateBox" data-testid="update-box"><div class="up-title">${esc(t('settings.updateChecking'))}</div>${atNote}</div>`;
  if (u.status === 'error') return `<div class="update-box" id="updateBox" data-testid="update-box"><div class="up-title">${esc(t('settings.updateFailed'))}</div>${state.lastChecked ? `<div class="small muted">${esc(t('settings.updateFailedAt', { t: last }))}</div>` : ''}</div>`;
  const d = u.data || {};
  const cur = d.current || state.version;
  const newer = d.newer === true;
  if (!newer) {
    return `<div class="update-box" id="updateBox" data-testid="update-box"><div class="up-title">${esc(t('settings.updateLatest', { v: cur, t: last }))}</div></div>`;
  }
  const lang2 = lang.startsWith('en') ? 'en' : 'zh';
  let notes = lang2 === 'en' ? (d.notesEn || d.notes) : d.notes;
  if (!Array.isArray(notes)) notes = notes ? String(notes).split(/\r?\n/).filter(Boolean) : [];
  const notesText = notes.map((n) => String(n).replace(/^[-*•]\s*/, '').trim()).filter(Boolean);
  return `<div class="update-box" id="updateBox" data-testid="update-box">
    <div class="up-title">${esc(t('settings.updateAvailable', { v: d.latest || '' }))}</div>
    ${d.size ? `<div class="small muted">${esc(t('settings.updateSize', { s: fmtBytes(d.size) }))}</div>` : ''}
    ${notesText.length ? `<div class="small muted">${esc(notesText.length === 1 ? t('settings.updateOne') : t('settings.updateNotes'))}</div><ul>${notesText.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
    <div class="row" style="flex-wrap:wrap;gap:6px">
      <button type="button" class="btn btn-sm btn-primary" data-act="update-download">${esc(t('settings.updateDownload'))}</button>
      <button type="button" class="btn btn-sm btn-ghost" data-act="update-later">${esc(t('settings.updateLater'))}</button>
    </div>
    <div class="small muted">${esc(t('settings.updateNewerHint'))}</div>
  </div>`;
}

function renderAboutPanel() {
  let draftCount = 0;
  return `<div class="settings-panel" data-testid="settings-about" id="settingsAbout">
    <h2>${esc(t('settings.aboutTitle'))}</h2>
    <div class="about-hero">
      <span class="ah-logo">${LOGO_SMALL}</span>
      <div><div class="about-name">${esc(t('app.name'))}</div><div class="about-ver">${esc(t('settings.aboutVersion', { v: state.version || '' }))}</div></div>
    </div>
    <p class="muted" style="font-size:13px;line-height:1.7">${esc(t('settings.aboutTagline'))}</p>
    <p class="small" style="color:var(--ok-text);margin-top:6px">${esc(t('settings.aboutPromise'))}</p>
    <div class="about-links">
      <button type="button" class="btn btn-sm" data-act="open-url" data-url="${esc(SITE_APP)}">${esc(t('settings.aboutSite'))}</button>
      <button type="button" class="btn btn-sm" data-act="open-url" data-url="${esc(SITE_FEEDBACK)}">${esc(t('settings.aboutFeedback'))}</button>
      <button type="button" class="btn btn-sm" data-act="open-privacy">${esc(t('settings.aboutPrivacy'))}</button>
      <button type="button" class="btn btn-sm" data-act="open-license">${esc(t('settings.aboutLicense'))}</button>
    </div>
    <div class="settings-section" style="margin-top:16px">
      <h3>${esc(t('settings.aboutUpdate'))}</h3>
      <div><button type="button" class="btn btn-sm btn-primary" id="checkUpdate" data-testid="check-update" data-act="check-update">${esc(t('settings.aboutUpdate'))}</button></div>
      ${renderUpdateBox()}
    </div>
    <p class="about-foot">${esc(t('foot.version', { v: state.version || '' }))} · ${esc(state.isMac ? 'macOS' : 'Windows')}</p>
  </div>`;
}

function renderSettingsPage() {
  const tabs = [['general', 'settings.tab.general'], ['components', 'settings.tab.components'], ['privacy', 'settings.tab.privacy'], ['shortcuts', 'settings.tab.shortcuts'], ['about', 'settings.tab.about']];
  const cur = state.settingsTab || 'general';
  let panel = '';
  if (cur === 'components') panel = renderComponentsPanel();
  else if (cur === 'privacy') panel = renderPrivacyPanel();
  else if (cur === 'shortcuts') panel = renderShortcutsPanel();
  else if (cur === 'about') panel = renderAboutPanel();
  else panel = renderGeneralPanel();
  return `<div class="view-inner" data-testid="settings-page">
    <div class="page-head"><div><h1>${esc(t('settings.title'))}</h1></div></div>
    <div class="settings-layout">
      <div class="settings-tabs" role="tablist" aria-label="${esc(t('settings.title'))}">
        ${tabs.map(([id, k]) => `<button type="button" class="settings-tab ${cur === id ? 'is-active' : ''}" role="tab" aria-selected="${cur === id ? 'true' : 'false'}" data-testid="settings-tab-${id}" id="settingsTab-${id}" data-act="settings-tab" data-tab="${id}">${esc(t(k))}</button>`).join('')}
      </div>
      ${panel}
    </div>
  </div>`;
}

async function saveSetting(patch) {
  try {
    const next = await call('save-settings', { patch });
    if (next && typeof next === 'object') applySettings(next);
    return next;
  } catch (err) {
    toast(errMsg(err));
    return null;
  }
}

async function chooseAppOutDir() {
  try {
    const r = await call('choose-out-dir', { current: state.settings.outputDir || '' });
    if (r && typeof r === 'string') {
      const next = await saveSetting({ outputDir: r });
      if (next) { state.defaultOutHint = next.outputDir || state.defaultOutHint; toast(t('settings.outDirSet', { dir: r })); scheduleRender(); }
    }
  } catch (err) { toast(errMsg(err)); }
}

async function resetAppOutDir() {
  const next = await saveSetting({ outputDir: '' });
  if (next) { toast(t('settings.outDirResetDone')); scheduleRender(); }
}

async function refreshComponents(showToast) {
  try {
    const list = await call('components');
    state.components = Array.isArray(list) ? list : state.components;
    if (showToast !== false) toast(t('settings.compChecked'));
    scheduleRender();
  } catch (err) { toast(t('settings.compFailed')); }
}

function handleComponentProgress(info) {
  if (!info || !info.id) return;
  const cur = state.compInstall;
  if (!cur || cur.id !== info.id) return;
  if (info.stage) cur.stage = String(info.stage);
  if (typeof info.percent === 'number') cur.percent = Math.max(0, Math.min(100, Math.round(info.percent)));
  if (typeof info.received === 'number') cur.received = info.received;
  if (typeof info.total === 'number') cur.total = info.total;
  const bar = document.getElementById(`compBar-${info.id}`);
  const stage = document.getElementById(`compStage-${info.id}`);
  const pctEl = document.getElementById(`compPct-${info.id}`);
  const host = document.getElementById(`compProgress-${info.id}`);
  if (!host) {
    if (state.route.name === 'settings' && state.settingsTab === 'components') scheduleRender();
    return;
  }
  if (bar) bar.style.width = `${cur.percent || 0}%`;
  if (stage) stage.textContent = componentStageText(cur);
  if (pctEl) pctEl.textContent = `${cur.percent || 0}%`;
  const pb = host.querySelector('.progress');
  if (pb) pb.setAttribute('aria-valuenow', String(cur.percent || 0));
}

async function installComponent(id) {
  if (state.compInstall && state.compInstall.running) return;
  state.compInstall = { id, running: true, stage: 'prepare', percent: 0, received: 0, total: 0, cancelling: false };
  logNet('component', id);
  if (state.route.name === 'settings' && state.settingsTab === 'components') scheduleRender();
  let failure = null; let cancelled = false;
  try {
    await call('component-install', { id });
  } catch (err) {
    if (err && err.code === 'COMPONENT_INSTALL_CANCELLED') cancelled = true;
    else failure = err;
  }
  state.compInstall = null;
  try { const fresh = await call('components'); if (Array.isArray(fresh)) state.components = fresh; } catch { /* 忽略：下面仍会渲染 */ }
  scheduleRender();
  if (cancelled) { toast(t('settings.compInstallCancelled')); return; }
  if (!failure) {
    const c = (state.components || []).find((x) => x.id === id);
    if (c && c.status === 'ready') toast(t('settings.compInstalled'));
    else toast(t('settings.compInstallCheck'));
    return;
  }
  const msg = failure ? errMsg(failure) : t('settings.compInstallFailed');
  openModal({
    title: t('settings.compInstallModalTitle'),
    body: `<p>${esc(msg)}</p>${failure ? `<details class="err-details"><summary>${esc(t('err.details'))}</summary><pre>${esc(errDetailText(failure))}</pre></details>` : ''}<p class="small muted">${esc(t('settings.compInstallNote'))}</p>`,
    actions: [
      { label: t('common.close'), cls: 'btn-ghost', onClick: () => closeModal() },
      { label: t('settings.compRetry'), cls: 'btn-primary', id: 'comp-retry', onClick: () => { closeModal(); installComponent(id); } },
      { label: t('settings.compOfficial'), cls: 'btn-ghost', id: 'comp-official', onClick: () => { closeModal(); openSite(SITE_APP); } },
    ],
  });
}
async function checkUpdateNow() {
  if (state.updateState && state.updateState.status === 'checking') return;
  state.updateState = { status: 'checking' };
  if (state.route.name === 'settings' && state.settingsTab === 'about') scheduleRender();
  const ts = Date.now(); state.lastChecked = ts; LS.set('zj.lastCheck.v1', ts);
  logNet('update', SITE_APP);
  let data = null; let ok = true;
  try { data = await call('check-update'); if (data && data.ok === false) ok = false; }
  catch (err) { ok = false; data = { error: errMsg(err) }; }
  state.updateState = ok ? { status: 'done', data: data || {}, at: ts } : { status: 'error', at: ts };
  scheduleRender();
}

function openPrivacyModal() {
  openModal({
    title: t('settings.privacyModalTitle'),
    body: `<p>${esc(t('settings.privacyModalBody'))}</p><p class="small muted"><button type="button" class="link-btn" data-act="open-url" data-url="${esc(SITE_PRIVACY)}">${esc(t('settings.aboutPrivacy'))}</button></p>`,
    actions: [{ label: t('common.close'), cls: 'btn-primary', onClick: () => closeModal() }],
  });
}

function openLicenseModal() {
  openModal({
    title: t('settings.licenseTitle'),
    body: `<p>${esc(t('settings.licenseBody'))}</p>
      <ul><li>Electron — MIT License</li><li>Chromium — BSD 3-Clause License</li><li>Node.js — MIT License</li><li>以及其他直接或间接依赖的开源组件，许可文本随应用一同分发。</li></ul>
      <p class="small muted">完整许可文本可在应用安装目录的许可文件中查看。</p>`,
    actions: [{ label: t('common.close'), cls: btnPrimarySafe(), onClick: () => closeModal() }],
  });
}
function btnPrimarySafe() { return 'btn-primary'; }

/* ============================================================
 * 13. ⌘K 搜索
 * ============================================================ */
function recentToolIds() {
  const ids = [];
  for (const h of historySort(state.history)) { if (toolById(h.tool) && !ids.includes(h.tool)) ids.push(h.tool); if (ids.length >= 5) break; }
  return ids;
}

function paletteToolItem(tl) {
  return { kind: 'tool', id: tl.id, name: toolName(tl), desc: toolDesc(tl), cat: catName(catById(tl.cat)) };
}

function paletteCommands() {
  return [
    { kind: 'cmd', id: 'cmd:tools', name: t('wb.allTools'), desc: t('tools.sub'), keywords: 'tools all 全部 工具', go: () => navigate({ name: 'tools' }) },
    { kind: 'cmd', id: 'cmd:queue', name: t('nav.queue'), desc: t('queue.sub'), keywords: 'queue tasks 队列 任务', go: () => navigate({ name: 'queue' }) },
    { kind: 'cmd', id: 'cmd:history', name: t('nav.history'), desc: t('history.sub'), keywords: 'history 历史 记录', go: () => navigate({ name: 'history' }) },
    { kind: 'cmd', id: 'cmd:presets', name: t('nav.presets'), desc: t('presets.sub'), keywords: 'presets 预设', go: () => navigate({ name: 'presets' }) },
    { kind: 'cmd', id: 'cmd:settings', name: t('nav.settings'), desc: t('settings.tab.general'), keywords: 'settings preferences 设置 偏好', go: () => navigate({ name: 'settings' }) },
  ];
}
function buildPaletteGroups(q) {
  const qs = String(q || '').trim();
  const groups = [];
  const seen = new Set();
  const push = (title, items) => {
    const out = [];
    for (const it of items) {
      if (!it || seen.has(it.id)) continue;
      seen.add(it.id);
      out.push(it);
    }
    if (out.length) groups.push({ title, items: out });
  };
  const cmds = paletteCommands();
  if (!qs) {
    // 空查询：最近使用 + 按类别浏览（同类工具只出现一次）+ 快捷入口；不再重复列"全部工具"
    push(t('palette.recent'), recentToolIds().map(toolById).filter(Boolean).map(paletteToolItem));
    for (const c of state.categories) {
      if (c.id === 'all') continue;
      push(catName(c) || c.id, catTools(c.id).map(paletteToolItem));
    }
    push(t('palette.quickLinks'), cmds);
  } else {
    push(t('palette.tools'), state.tools.filter((tl) => toolMatches(tl, qs)).map(paletteToolItem));
    const cmdHit = cmds.filter((c) => matchSearchText([c.name, c.desc, c.keywords || ''].join(' ').toLowerCase(), qs));
    push(t('palette.quickLinks'), cmdHit);
  }
  const flat = [];
  for (const g of groups) for (const it of g.items) flat.push(it);
  return { groups, flat };
}

function renderPalette() {
  const root = document.getElementById('palette');
  if (!root) return;
  if (!state.palette.open) { root.hidden = true; return; }
  root.hidden = false;
  const inp = document.getElementById('palette-input');
  if (inp && inp.value !== state.palette.query) inp.value = state.palette.query;
  const built = buildPaletteGroups(state.palette.query);
  const groups = built.groups.filter((g) => g.items.length);
  const flat = [];
  for (const g of groups) for (const it of g.items) flat.push(it);
  state.palette.flat = flat;
  const active = Math.max(0, Math.min(state.palette.active || 0, flat.length - 1));
  state.palette.active = active;
  const list = document.getElementById('paletteList');
  if (!list) return;
  if (!flat.length) {
    list.innerHTML = `<div class="palette-empty" data-testid="palette-empty">
      <div>${esc(t('palette.noResult', { q: state.palette.query }))}</div>
      <div class="empty-suggest"><span class="small muted">${esc(t('palette.suggest'))}</span>${searchSuggestions().map((s) => `<button type="button" class="chip" data-act="palette-suggest" data-q="${esc(s)}">${esc(s)}</button>`).join('')}</div>
      <div class="empty-actions">
        <button type="button" class="btn btn-sm" data-act="palette-clear" data-testid="palette-empty-clear">${esc(t('palette.clear'))}</button>
        <button type="button" class="btn btn-sm btn-primary" data-act="palette-browse" data-testid="palette-empty-browse">${esc(t('palette.browseTools'))}</button>
      </div>
    </div>`;
  } else {
    let idx = -1;
    list.innerHTML = groups.map((g) => `<div class="palette-group-title">${esc(g.title)}</div>${g.items.map((it) => {
      idx += 1;
      const isActive = idx === active;
      const ico = it.kind === 'tool' ? (CAT_ICON[(catById((toolById(it.id) || {}).cat) || {}).id] || CAT_ICON.all) : '';
      return `<button type="button" class="palette-item ${isActive ? 'is-active' : ''}" role="option" aria-selected="${isActive ? 'true' : 'false'}" id="palItem${idx}" data-pidx="${idx}" data-testid="palette-item-${esc(it.id)}" tabindex="-1">
        ${ico ? `<span class="cat-ico" style="width:28px;height:28px">${ico}</span>` : `<span class="cat-ico" style="width:28px;height:28px">⌘</span>`}
        <span class="pi-main"><span class="pi-name" style="display:block">${esc(it.name)}</span><span class="pi-desc" style="display:block">${esc(it.desc || '')}</span></span>
        ${it.cat ? `<span class="pi-cat">${esc(it.cat)}</span>` : ''}
      </button>`;
    }).join('')}`).join('');
  }
  if (inp) inp.setAttribute('aria-activedescendant', flat.length ? `palItem${active}` : '');
  const foot = document.querySelector('.palette-foot');
  if (foot) foot.hidden = !flat.length;
}

function openPalette() {
  if (!state.ready || state.editor) return;
  state.palette = { open: true, query: '', active: 0, flat: [] };
  state.lastFocus = document.activeElement;
  renderPalette();
  requestAnimationFrame(() => { const inp = document.getElementById('palette-input'); if (inp) { inp.focus(); if (inp.select) inp.select(); } });
}

function closePalette(keepFocus) {
  const was = state.palette.open;
  state.palette.open = false;
  const root = document.getElementById('palette');
  if (root) root.hidden = true;
  if (was && !keepFocus) {
    const lf = state.lastFocus;
    state.lastFocus = null;
    if (lf && document.contains(lf) && lf.focus) { try { lf.focus(); } catch { /* ignore */ } }
  }
}

function movePalette(delta) {
  const flat = state.palette.flat || [];
  if (!flat.length) return;
  state.palette.active = (state.palette.active + delta + flat.length) % flat.length;
  const list = document.getElementById('paletteList');
  if (!list) return;
  $$('.palette-item', list).forEach((el) => {
    const on = Number(el.dataset.pidx) === state.palette.active;
    el.classList.toggle('is-active', on);
    el.setAttribute('aria-selected', on ? 'true' : 'false');
    if (on && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  });
  const inp = document.getElementById('palette-input');
  if (inp) inp.setAttribute('aria-activedescendant', `palItem${state.palette.active}`);
}

function runPaletteItem(idx) {
  const it = (state.palette.flat || [])[idx];
  if (!it) return;
  closePalette(true);
  if (it.kind === 'tool') openTool(it.id);
  else if (typeof it.go === 'function') it.go();
}

/* ============================================================
 * 14. 首启欢迎 / 入门
 * ============================================================ */
function onboardConsentChecked() {
  if (state.onboardConsent != null) return !!state.onboardConsent;
  return state.settings.usageConsent === 'granted';
}

function renderOnboarding() {
  const ob = document.getElementById('onboarding');
  if (!ob) return;
  if (!state.onboardOpen) { ob.hidden = true; ob.innerHTML = ''; return; }
  ob.hidden = false;
  const langV = state.settings.lang || 'system';
  const checked = onboardConsentChecked();
  const tourOnly = state.settings.onboarded === true;
  ob.innerHTML = `<div class="onboard-card" id="onboardCard" role="dialog" aria-modal="true" aria-labelledby="obTitle" tabindex="-1">
    <div class="onboard-top">
      <span class="ah-logo" style="width:46px;height:46px;border-radius:13px;display:flex;align-items:center;justify-content:center;background:var(--accent-soft)">${LOGO_SMALL}</span>
      <div><div class="onboard-title" id="obTitle">${esc(t(tourOnly ? 'onboarding.welcomeBack' : 'onboarding.welcome'))}</div><div class="small muted">${esc(t('app.tagline'))}</div></div>
    </div>
    <p class="onboard-lead">${esc(t('onboarding.lead'))}</p>
    <div class="onboard-steps">
      ${[1, 2, 3].map((n) => `<div class="onboard-step" data-testid="onboarding-step-${n}"><span class="os-n">${n}</span><div>${esc(t('onboarding.step' + n))}</div></div>`).join('')}
    </div>
    <div class="onboard-lang">
      <label class="small muted" for="onboardLang">${esc(t('onboarding.lang'))}</label>
      <select id="onboardLang" data-change="onboard-lang" aria-label="${esc(t('onboarding.lang'))}">
        <option value="system" ${langV === 'system' ? 'selected' : ''}>${esc(t('settings.langSystem'))}</option>
        <option value="zh-CN" ${langV === 'zh-CN' ? 'selected' : ''}>简体中文</option>
        <option value="en-US" ${langV === 'en-US' ? 'selected' : ''}>English</option>
      </select>
    </div>
    ${tourOnly ? '' : `<div class="consent-box">
      <div class="consent-title">
        <span class="ct-main">${esc(t('onboarding.consentTitle'))}</span>
        <label class="switch"><input type="checkbox" id="onboardConsent" data-testid="onboarding-consent" data-change="onboard-consent" aria-label="${esc(t('onboarding.consentSwitch'))}" ${checked ? 'checked' : ''}><span class="track" aria-hidden="true"></span></label>
      </div>
      <div class="consent-desc">${esc(t('onboarding.consentFull'))}</div>
    </div>`}
    <div class="onboard-privacy">${esc(t('onboarding.privacy'))} <button type="button" class="link-btn" data-act="open-privacy">${esc(t('onboarding.privacyLink'))}</button></div>
    <div class="onboard-foot">
      <button type="button" class="btn btn-primary" id="onboardConfirm" data-testid="onboarding-confirm" data-act="onboarding-confirm">${esc(t('onboarding.start'))}</button>
      ${tourOnly ? `<button type="button" class="btn btn-ghost" id="onboardCancel" data-testid="onboarding-cancel" data-act="onboarding-cancel">${esc(t('common.close'))}</button>` : ''}
      <span class="small muted">${esc(t('onboarding.note'))}</span>
    </div>
  </div>`;
  if (!state.onboardFocusDone) {
    state.onboardFocusDone = true;
    setTimeout(() => { const el = document.getElementById('onboardConfirm'); if (el && el.focus) { try { el.focus(); } catch { /* ignore */ } } }, 40);
  }
}

function openOnboarding(isTour) {
  if (isTour) { state.settings.onboarded = true; }
  state.onboardOpen = true; state.onboardConsent = null; state.onboardFocusDone = false;
  renderOnboarding();
}

function closeOnboarding() {
  if (state.settings.onboarded !== true) return;
  state.onboardOpen = false; state.onboardConsent = null;
  renderOnboarding();
}

async function onboardingConfirm() {
  const granted = onboardConsentChecked();
  const next = await saveSetting({ onboarded: true, usageConsent: granted ? 'granted' : 'declined' });
  if (!next) return;
  applySettings(next);
  state.onboardOpen = false; state.onboardConsent = null;
  renderOnboarding();
  scheduleRender();
}

/* ============================================================
 * 15. 拖放 / 剪贴板 / 事件绑定
 * ============================================================ */
function editorActive() {
  if (state.editor) return true;
  const el = document.getElementById('htmlEditor');
  return !!(el && !el.hidden);
}

function showDragOverlay() { const o = document.getElementById('dragOverlay'); if (o) o.hidden = false; }
function hideDragOverlay() { const o = document.getElementById('dragOverlay'); if (o) o.hidden = true; }

function dataTransferHasFiles(e) {
  const dt = e.dataTransfer; if (!dt) return false;
  if (dt.types) { for (let i = 0; i < dt.types.length; i++) { if (dt.types[i] === 'Files') return true; } }
  return !!(dt.files && dt.files.length);
}

function pathsFromDrop(e) {
  const out = [];
  const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
  state.fileMeta = state.fileMeta || {};
  for (const f of files) {
    try {
      const p = (window.zhijian && typeof window.zhijian.pathForFile === 'function') ? window.zhijian.pathForFile(f) : (f.path || '');
      if (p) {
        out.push(String(p));
        if (f && typeof f.size === 'number' && f.size > 0) state.fileMeta[String(p)] = Object.assign(state.fileMeta[String(p)] || {}, { size: f.size, checked: true });
      }
    } catch { /* ignore */ }
  }
  return out;
}

async function handleDroppedPaths(paths) {
  if (!paths || !paths.length) return;
  if (state.route.name === 'tool') {
    const tl = toolById(state.tool.id);
    if (!tl) return;
    if (tl.editor === 'html' || tl.id === 'html-edit') { if (paths[0]) openEditor(paths[0]); return; }
    const added = await addPathsToTool(paths);
    if (added) scheduleRender();
  } else if (state.route.name === 'tools') {
    state.pendingFiles = uniq([...(state.pendingFiles || []), ...paths]);
    scheduleRender();
  } else {
    homeMerge(paths);
    navigate({ name: 'workbench' });
  }
}

function handleClipboardPaths(paths) {
  if (editorActive()) return;
  const arr = Array.isArray(paths) ? paths : [];
  if (!arr.length) return;
  if (state.route.name === 'tool') { addPathsToTool(arr).then((n) => { if (n) scheduleRender(); }); }
  else if (state.route.name === 'tools') { state.pendingFiles = uniq([...(state.pendingFiles || []), ...arr]); scheduleRender(); }
  else { homeMerge(arr); navigate({ name: 'workbench' }); }
}

async function openOutput(path, mode) {
  if (!path) return;
  try { await call('open-path', { target: path, mode: mode || 'open' }); }
  catch (err) { toast(errMsg(err)); }
}

async function chooseToolOutDir() {
  let r;
  try { r = await call('choose-out-dir', { current: state.tool.outDir || '' }); } catch (err) { toast(errMsg(err)); return; }
  const d = typeof r === 'string' ? r : (r && (r.path || r.dir)) || '';
  if (d) { state.tool.outDir = d; toast(t('tool.outOverridden', { dir: d })); scheduleRender(); }
}

function togglePresetPin(id) {
  const p = state.presets.find((x) => x.id === id);
  if (!p) return;
  const m = state.presetMeta || (state.presetMeta = { defaults: {}, pins: [] });
  if (!Array.isArray(m.pins)) m.pins = [];
  const i = m.pins.indexOf(id);
  if (i >= 0) { m.pins.splice(i, 1); toast(t('presets.unpinned')); }
  else {
    if (m.pins.length >= 3) { toast(t('presets.pinFull')); return; }
    m.pins.push(id); toast(t('presets.pinned'));
  }
  savePresetMeta();
  scheduleRender();
}

async function pickHtmlAndOpen() {
  let ps;
  try { ps = await call('choose-files', { kind: 'html', multiple: false }); } catch (err) { toast(errMsg(err)); return; }
  const arr = Array.isArray(ps) ? ps : (ps ? [ps] : []);
  const first = arr.map((x) => (typeof x === 'string' ? x : (x && (x.path || x.file)) || '')).filter(Boolean)[0];
  if (first) openEditor(first);
}

async function pickHtmlFolderAndOpen() {
  let dir = '';
  try { dir = await call('choose-folder', { title: '选择包含网页的文件夹', current: '' }); } catch (err) { toast(errMsg(err)); return; }
  if (dir) openEditor(String(dir));
}

// 从网址打开：主进程联网读取网页内容，再交给编辑器；不把原网址当文件路径。
async function openHtmlFromUrl() {
  if (state.editor) return;
  const bad = t('he.urlBad');
  const url = await promptModal({
    title: t('he.urlTitle'),
    label: t('he.urlLabel'),
    value: '',
    placeholder: 'https://',
    confirmText: t('he.urlGo'),
    hint: t('he.urlHint'),
    maxlength: 2000,
    validate: (raw) => (!raw || !/^https?:\/\/[^\s]+$/i.test(raw) ? bad : ''),
  });
  if (!url) return;
  const target = String(url).trim();
  let d = null;
  try { d = await call('html-open-url', { url: target }); } catch (err) { d = null; }
  if (!d || typeof d.html !== 'string' || !d.html) { toast(t('he.urlFailed')); return; }
  openEditor('', { html: d.html, name: d.name || t('he.newPageName'), baseUrl: d.baseUrl || target });
}

const HTML_NEW_TEMPLATES = [
  ['blank', 'he.newTplBlank', 'he.newTplBlankDesc'],
  ['onepage', 'he.newTplOnepage', 'he.newTplOnepageDesc'],
  ['event', 'he.newTplEvent', 'he.newTplEventDesc'],
  ['resume', 'he.newTplResume', 'he.newTplResumeDesc'],
  ['portfolio', 'he.newTplPortfolio', 'he.newTplPortfolioDesc'],
];

// 新建网页：选一个模板，主进程给出初始页面内容，直接进编辑器改。
function openHtmlNewPicker() {
  if (state.editor) return;
  let busy = false;
  const body = '<p class="muted small" style="margin:0 0 10px">' + esc(t('he.newHint')) + '</p>' +
    HTML_NEW_TEMPLATES.map(([k, lk, dk]) =>
      '<button type="button" class="btn" data-html-new-tpl="' + k + '" data-testid="html-new-' + k + '" style="display:block;width:100%;text-align:left;margin-bottom:8px;white-space:normal">' +
      '<span style="font-weight:600">' + esc(t(lk)) + '</span><span class="small muted" style="display:block;margin-top:2px;font-weight:400">' + esc(t(dk)) + '</span></button>').join('');
  openModal({
    title: t('he.newTitle'),
    body: '<div data-html-new-picker>' + body + '</div>',
    actions: [
      { label: t('common.cancel'), cls: 'btn-ghost', id: 'modal-cancel', onClick: () => closeModal() },
    ],
    dom: (dlg) => {
      dlg.querySelectorAll('[data-html-new-tpl]').forEach((b) => b.addEventListener('click', async () => {
        if (busy) return;
        const template = b.getAttribute('data-html-new-tpl');
        busy = true;
        dlg.querySelectorAll('[data-html-new-tpl]').forEach((x) => { x.disabled = true; });
        let d = null;
        try { d = await call('html-new', { template }); } catch (err) { d = null; }
        busy = false;
        if (!d || typeof d.html !== 'string' || !d.html) {
          dlg.querySelectorAll('[data-html-new-tpl]').forEach((x) => { x.disabled = false; });
          toast(t('he.newFailed'));
          return;
        }
        closeModal();
        openEditor('', { html: d.html, name: d.name || t('he.newPageName') });
      }));
    },
  });
}

async function clearAllDrafts() {
  const ok = await askConfirm({ title: t('settings.draftsClearTitle'), body: t('settings.draftsClearDesc'), confirmText: t('settings.draftsClear'), danger: true });
  if (!ok) return;
  try {
    if (window.ZJHtmlEditor && typeof window.ZJHtmlEditor.clearDrafts === 'function') window.ZJHtmlEditor.clearDrafts();
    toast(t('settings.draftsCleared'));
    scheduleRender();
  } catch (err) { toast(errMsg(err)); }
}

async function onAction(act, el, e) {
  const ds = el.dataset || {};
  switch (act) {
    case 'cancel-entry': await cancelEntry(ds.key); break;
    case 'queue-start-next': resumeQueue(); break;
    case 'queue-result': showQueueResult(ds.key); break;
    case 'run': enqueueRun(); break;
    case 'choose-out': await chooseToolOutDir(); break;
    case 'reset-out': state.tool.outDir = ''; toast(t('tool.outputRestore')); scheduleRender(); break;
    case 'reset-options': { const tl = toolById(state.tool.id); if (tl) { state.tool.options = defaultsFor(tl); state.tool.pickedPreset = ''; toast(t('tool.resetDone')); scheduleRender(); if (tl.id === 'pdf-fill-form') refreshFormFields(); } break; }
    case 'clear-files': state.tool.files = []; state.tool.checkedPaths = []; state.tool.rejectedFiles = []; state.tool.form = null; state.tool.formValues = {}; scheduleRender(); break;
    case 'clear-pending': state.pendingFiles = null; scheduleRender(); break;
    case 'file-up': { const f = state.tool.files; const i = Number(ds.idx); if (i > 0) { [f[i - 1], f[i]] = [f[i], f[i - 1]]; scheduleRender(); } break; }
    case 'file-down': { const f = state.tool.files; const i = Number(ds.idx); if (i < f.length - 1) { [f[i + 1], f[i]] = [f[i], f[i + 1]]; scheduleRender(); } break; }
    case 'file-remove': {
      const i = Number(ds.idx);
      if (i >= 0 && i < state.tool.files.length) {
        const removed = state.tool.files.splice(i, 1)[0];
        state.tool.checkedPaths = (state.tool.checkedPaths || []).filter((p) => p !== removed);
        scheduleRender();
        afterToolFilesChanged();
      }
      break;
    }
    case 'files-remove-selected': {
      const sel = new Set(state.tool.checkedPaths || []);
      if (!sel.size) break;
      state.tool.files = state.tool.files.filter((p) => !sel.has(p));
      state.tool.checkedPaths = [];
      scheduleRender();
      afterToolFilesChanged();
      break;
    }
    case 'files-dismiss-rejected': state.tool.rejectedFiles = []; scheduleRender(); break;
    case 'form-refresh': await refreshFormFields(); break;
    case 'wb-tab': {
      const ts = state.tool; const wb = wbState(ts);
      wb.active = Math.max(0, Math.min(Math.max(0, (ts.files || []).length - 1), Number(ds.idx) || 0));
      updateWorkbenchDom(ts);
      const tb = document.getElementById('wbTab-' + wb.active);
      if (tb && tb.focus) { try { tb.focus({ preventScroll: true }); } catch { /* ignore */ } }
      break;
    }
    case 'wb-reload':
    case 'wb-retry': {
      const ts = state.tool; const wb = wbState(ts);
      const path = (ts.files || [])[wb.active];
      if (path) { const it = wb.items[path]; if (it) it.error = ''; wbLoadItem(ts, path, true); }
      break;
    }
    case 'wb-first': case 'wb-up': case 'wb-down': case 'wb-last':
    case 'wb-rotate': case 'wb-split': case 'wb-delete': case 'wb-restore':
      wbPageAction(state.tool, act, Number(ds.idx));
      break;
    case 'pipeline-add': {
      const sel = document.getElementById('pipelineAddOp');
      const op = (sel && sel.value) || 'resize';
      pipelineMutate((steps) => {
        if (steps.length >= PIPELINE_STEP_LIMIT) { toast(t('pipe.limit', { n: PIPELINE_STEP_LIMIT })); return false; }
        steps.push(pipelineStepDefaults(op));
        return true;
      });
      break;
    }
    case 'pipeline-up':
      pipelineMutate((steps) => {
        const i = Number(ds.idx);
        if (i <= 0 || i >= steps.length) return false;
        const x = steps[i - 1]; steps[i - 1] = steps[i]; steps[i] = x;
        return true;
      });
      break;
    case 'pipeline-down':
      pipelineMutate((steps) => {
        const i = Number(ds.idx);
        if (i < 0 || i >= steps.length - 1) return false;
        const x = steps[i + 1]; steps[i + 1] = steps[i]; steps[i] = x;
        return true;
      });
      break;
    case 'pipeline-remove':
      pipelineMutate((steps) => {
        const i = Number(ds.idx);
        if (i < 0 || i >= steps.length) return false;
        steps.splice(i, 1);
        return true;
      });
      break;
    case 'pipeline-advanced': {
      const ts = state.tool; const tl = toolById(ts.id);
      if (tl && tl.id === 'image-pipeline') { ts.options.stepsMode = 'advanced'; rememberToolDraft(); scheduleRender(); }
      break;
    }
    case 'pipeline-preview': schedulePipelinePreview(state.tool, true, 30); break;
    case 'rename-undo': {
      const ts = state.tool; const tl = toolById(ts.id);
      if (!tl || tl.id !== 'batch-rename') break;
      try {
        const r = await call('rename-undo', {});
        const restored = Number(r && r.restored) || 0;
        const skipped = Number(r && r.skipped) || 0;
        ts.rename = { key: '', loading: false, preview: null, undo: { restored, skipped, items: Array.isArray(r && r.items) ? r.items.slice(0, 30) : [] } };
        toast(t('rename.undoDone', { restored, skipped }));
        scheduleRender();
        scheduleRenamePreview();
      } catch (err) { toast(errMsg(err)); }
      break;
    }
    case 'ocr-proof': await openOcrProof(ds.path || ''); break;
    case 'repair-check': await runRepairCheck(); break;
    case 'copy-path': {
      const ok = await copyToClipboard(ds.path || '');
      toast(ok ? t('result.copied') : t('err.copyFailed'));
      break;
    }
    case 'copy-error': {
      const res = state.tool.result || (state.lastResultByTool && state.lastResultByTool[state.tool.id]) || null;
      const err = (res && res.error) || (res && res.data && res.data.error) || { code: 'GENERIC', message: '' };
      const ok = await copyToClipboard(errDetailText(err));
      toast(ok ? t('err.copied') : t('err.copyFailed'));
      break;
    }
    case 'result-retry': retryResultOnce(); break;
    case 'tools-clear': state.toolsFilter.q = ''; { const inp = document.getElementById('tools-q'); if (inp) { inp.value = ''; inp.focus(); } } refreshToolsBody(); break;
    case 'tools-suggest': state.toolsFilter.q = ds.q || ''; { const inp = document.getElementById('tools-q'); if (inp) { inp.value = state.toolsFilter.q; inp.focus(); } } refreshToolsBody(); break;
    case 'tools-browse-all': state.toolsFilter = { q: '', cat: 'all' }; scheduleRender(); break;
    case 'palette-clear': state.palette.query = ''; state.palette.active = 0; renderPalette(); { const inp = document.getElementById('palette-input'); if (inp) inp.focus(); } break;
    case 'palette-suggest': state.palette.query = ds.q || ''; state.palette.active = 0; renderPalette(); { const inp = document.getElementById('palette-input'); if (inp) inp.focus(); } break;
    case 'palette-browse': closePalette(true); state.toolsFilter = { q: '', cat: 'all' }; navigate({ name: 'tools' }); break;
    case 'goto-workbench': navigate({ name: 'workbench' }); break;
    case 'history-clear-filters': state.historyFilter = { q: '', status: '', cat: '' }; scheduleRender(); break;
    case 'quickstart-tour': LS.set('zj.quickStartSeen.v1', true); state.quickStartSeen = true; state.workbenchTour = false; openOnboarding(true); break;
    case 'quickstart-dismiss': LS.set('zj.quickStartSeen.v1', true); state.quickStartSeen = true; state.workbenchTour = false; scheduleRender(); break;
    case 'preset-overwrite': await overwritePreset(ds.id); break;
    case 'pick-files': await addFilesToTool(ds.kind || state.tool.kind || 'any'); scheduleRender(); break;
    case 'pick-folder': await addFolderToTool(ds.kind || state.tool.kind || 'any'); scheduleRender(); break;
    case 'paste-files': {
      if (state.route.name === 'tool') {
        try { const res = await call('import-clipboard'); const arr = normExpandList(res); if (!arr.length) { toast(t('tool.expandEmpty')); break; } const n = await addPathsToTool(arr.map(String)); if (n) scheduleRender(); }
        catch (err) { toast(errMsg(err)); }
      } else await homePaste();
      break;
    }
    case 'home-pick': await homeAddFiles(); break;
    case 'home-pick-folder': await homeAddFolder(); break;
    case 'home-paste': await homePaste(); break;
    case 'home-clear': state.homeFiles = []; scheduleRender(); break;
    case 'home-remove': state.homeFiles = state.homeFiles.filter((p) => p !== ds.path); scheduleRender(); break;
    case 'goto-tools': navigate({ name: 'tools' }); break;
    case 'goto-history': navigate({ name: 'history' }); break;
    case 'goto-comp': state.settingsTab = 'components'; navigate({ name: 'settings' }); break;
    case 'open-cat': state.toolsFilter = { q: '', cat: ds.cat || 'all' }; navigate({ name: 'tools' }); break;
    case 'tools-cat': state.toolsFilter.cat = ds.cat || 'all'; refreshToolsBody(); break;
    case 'open-tool': openTool(ds.id, { home: ds.withHome === '1' }); break;
    case 'open-output': await openOutput(ds.path, 'open'); break;
    case 'reveal-output': await openOutput(ds.path, 'reveal'); break;
    case 'result-close': { const ts = state.tool; ts.result = null; ts.showAllOutputs = false; if (state.lastResultByTool) delete state.lastResultByTool[ts.id]; scheduleRender(); break; }
    case 'result-more': state.tool.showAllOutputs = true; scheduleRender(); break;
    case 'save-preset': await savePreset(); break;
    case 'preset-use': usePreset(ds.id); break;
    case 'preset-default': togglePresetDefault(ds.id, false); break;
    case 'preset-set-default': togglePresetDefault(ds.id, true); break;
    case 'preset-pin': togglePresetPin(ds.id); break;
    case 'preset-delete': await deletePreset(ds.id, false); break;
    case 'preset-delete-tool': await deletePreset(ds.id, true); break;
    case 'preset-export': await exportPresets(); break;
    case 'preset-import': await importPresets(); break;
    case 'history-open': openHistoryDetail(ds.id); break;
    case 'history-delete': await deleteHistoryItem(ds.id); break;
    case 'history-clear': await clearHistoryAll(); break;
    case 'html-pick': await pickHtmlAndOpen(); break;
    case 'html-pick-folder': await pickHtmlFolderAndOpen(); break;
    case 'html-url': await openHtmlFromUrl(); break;
    case 'html-new': openHtmlNewPicker(); break;
    case 'html-resume': openEditor(''); break;
    case 'settings-tab': state.settingsTab = ds.tab || 'general'; scheduleRender(); break;
    case 'settings-outdir-choose': await chooseAppOutDir(); break;
    case 'settings-outdir-reset': await resetAppOutDir(); break;
    case 'settings-tour': state.workbenchTour = true; navigate({ name: 'workbench' }); break;
    case 'comp-recheck': await refreshComponents(); break;
    case 'comp-install': if (ds.id) await installComponent(ds.id); break;
    case 'install-tool-component': {
      const cid = String(ds.id || 'C2');
      state.settingsTab = 'components';
      navigate({ name: 'settings' });
      await installComponent(cid);
      break;
    }
    case 'comp-cancel': {
      const id = String(ds.id || '');
      if (state.compInstall && state.compInstall.id === id && !state.compInstall.cancelling) {
        state.compInstall.cancelling = true;
        scheduleRender();
        try { await call('component-cancel', { id }); } catch (err) { toast(errMsg(err)); }
      }
      break;
    }
    case 'drafts-clear': await clearAllDrafts(); break;
    case 'open-privacy': openPrivacyModal(); break;
    case 'open-license': openLicenseModal(); break;
    case 'check-update': await checkUpdateNow(); break;
    case 'update-download': {
      const d = (state.updateState && state.updateState.data) || {};
      const url = safeUrl(d.pageUrl) ? d.pageUrl : (safeUrl(d.downloadUrl) ? SITE_APP : SITE_APP);
      openSite(url);
      toast(t('settings.updateOpened'));
      break;
    }
    case 'update-later': state.updateState = null; scheduleRender(); break;
    case 'open-url': openSite(ds.url); break;
    case 'onboarding-confirm': await onboardingConfirm(); break;
    case 'onboarding-cancel': closeOnboarding(); break;
    case 'modal-action': { const m = state.modal; const a = m && m.actions && m.actions[Number(ds.idx)]; if (a && typeof a.onClick === 'function') { try { await a.onClick(); } catch (err) { toast(errMsg(err)); } } break; }
    case 'modal-close': closeModal(); break;
    case 'modal-backdrop': if (e.target === el) closeModal(); break;
    case 'toast-action': { const fn = state.toastAction; const el2 = document.getElementById('toast'); if (el2) el2.hidden = true; state.toastAction = null; if (fn) { try { fn(); } catch { /* ignore */ } } break; }
    default: break;
  }
}

function onChange(e) {
  const el = e.target;
  if (!el || !el.dataset) return;
  const kind = el.dataset.change;
  if (!kind) return;
  if (kind === 'opt') {
    const key = el.dataset.opt; const type = el.dataset.optType || 'text';
    const ts = state.tool;
    if (!key) return;
    if (type === 'switch') ts.options[key] = !!el.checked;
    else if (type === 'number') { const v = el.value === '' ? '' : Number(el.value); ts.options[key] = Number.isNaN(v) ? '' : v; }
    else ts.options[key] = el.value;
    // 保留当前预设选中状态，改为显示"已修改 · 覆盖更新"（不静默清空预设）
    rememberToolDraft();
    updatePresetDirtyDom();
    if (ts.id === 'image-pipeline' && key === 'stepsMode') scheduleRender();
    if (ts.id === 'batch-rename') scheduleRenamePreview();
    return;
  }
  if (kind === 'file-check') {
    const p = String(el.dataset.path || '');
    const set = new Set(state.tool.checkedPaths || []);
    if (el.checked) set.add(p); else set.delete(p);
    state.tool.checkedPaths = Array.from(set);
    applyFileSelectionDom();
    return;
  }
  if (kind === 'file-check-all') {
    state.tool.checkedPaths = el.checked ? state.tool.files.slice() : [];
    applyFileSelectionDom();
    return;
  }
  if (kind === 'form-field') {
    const name = String(el.dataset.field || '');
    const fk = String(el.dataset.fieldKind || 'text');
    if (!name) return;
    const fv = state.tool.formValues || (state.tool.formValues = {});
    if (fk === 'checkbox') fv[name] = !!el.checked;
    else if (fk === 'optionlist' || el.multiple) fv[name] = Array.from(el.selectedOptions || []).map((o) => o.value).filter((v) => v !== '');
    else fv[name] = el.value;
    if (fk !== 'checkbox' && !el.multiple) {
      if (fv[name] === '' || fv[name] == null) delete fv[name];
    }
    if (Array.isArray(fv[name]) && !fv[name].length) delete fv[name];
    updateFormFilledCountDom();
    rememberToolDraft();
    return;
  }
  switch (kind) {
    case 'pipe-field': pipelineFieldChanged(el); break;
    case 'setting-output-name': {
      const raw = String(el.value || '').trim().slice(0, 200);
      saveSetting({ outputNameTemplate: raw }).then((next) => {
        if (!next || typeof next !== 'object') return;
        if (!Object.prototype.hasOwnProperty.call(next, 'outputNameTemplate')) { toast(t('settings.outputNameUnavailable')); return; }
        const saved = typeof next.outputNameTemplate === 'string' ? next.outputNameTemplate : raw;
        const inp = document.getElementById('settingOutputName');
        if (inp && inp.value !== saved) inp.value = saved;
        toast(saved ? t('settings.outputNameSaved', { tpl: saved }) : t('settings.outputNameCleared'));
      });
      break;
    }
    case 'repair-file': {
      const ts = state.tool;
      ts.repairTarget = String(el.value || '');
      ts.repairCheck = null;
      scheduleRender();
      break;
    }
    case 'tool-preset': {
      const pid = el.value;
      const ok = applyPresetToTool(pid);
      if (ok) { const p = state.presets.find((x) => x.id === pid); if (p) toast(t('tool.presetApplied', { name: p.name })); }
      scheduleRender();
      break;
    }
    case 'history-status': state.historyFilter.status = el.value; renderHistoryGroupsInto(); break;
    case 'history-cat': state.historyFilter.cat = el.value; renderHistoryGroupsInto(); break;
    case 'preset-filter': state.presetFilter = el.value; scheduleRender(); break;
    case 'setting-lang': saveSetting({ lang: el.value }).then((next) => { if (next) scheduleRender(); }); break;
    case 'setting-theme': saveSetting({ theme: el.value }).then((next) => { if (next) { applyTheme(); scheduleRender(); } }); break;
    case 'setting-reminder': {
      const on = !!el.checked;
      LS.set('zj.reminder.v1', on);
      if (on && typeof Notification !== 'undefined') {
        try { if (Notification.permission === 'default' && Notification.requestPermission) Notification.requestPermission(); } catch { /* ignore */ }
      }
      toast(on ? t('settings.reminderOn') : t('settings.reminderHint'));
      if (on && typeof Notification === 'undefined') toast(t('settings.reminderUnsupported'));
      break;
    }
    case 'usage-consent': {
      if (state.usageLocked) { el.checked = state.settings.usageConsent === 'granted'; break; }
      const on = !!el.checked;
      call('save-settings', { patch: { usageConsent: on ? 'granted' : 'declined' } }).then((next) => {
        if (next && typeof next === 'object') { applySettings(next); toast(on ? t('settings.usageToggledOn') : t('settings.usageToggledOff')); if (on) logNet('stats', ''); scheduleRender(); }
        else { el.checked = !on; toast(t('settings.usageFailed')); }
      }).catch(() => { el.checked = !on; toast(t('settings.usageFailed')); });
      break;
    }
    case 'onboard-lang': saveSetting({ lang: el.value }).then((next) => { if (next) { renderOnboarding(); } }); break;
    case 'onboard-consent': state.onboardConsent = !!el.checked; break;
    default: break;
  }
}

function onInput(e) {
  const el = e.target;
  if (!el || !el.dataset) return;
  const kind = el.dataset.input;
  if (!kind) return;
  if (kind === 'tools-q') { state.toolsFilter.q = el.value; refreshToolsBody(); }
  else if (kind === 'history-q') { state.historyFilter.q = el.value; renderHistoryGroupsInto(); }
  else if (kind === 'rename-pattern') {
    const ts = state.tool;
    if (ts && ts.id === 'batch-rename') {
      ts.options.pattern = el.value;
      rememberToolDraft();
      scheduleRenamePreview();
    }
  } else if (kind === 'pipe-field') pipelineFieldChanged(el);
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = el.tagName ? el.tagName.toLowerCase() : '';
  if (tag === 'input') {
    const type = String(el.type || 'text').toLowerCase();
    return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color'].includes(type);
  }
  if (tag === 'textarea' || tag === 'select') return true;
  return !!el.isContentEditable;
}
function onKeydown(e) {
  const key = e.key;
  const mod = (state.isMac ? e.metaKey : e.ctrlKey) && !e.altKey;
  // 模态优先级：模态 > 搜索面板 > 欢迎
  const modalRoot = document.getElementById('modalRoot');
  const modalOpen = !!(state.modal && modalRoot && modalRoot.querySelector('.modal'));
  if (modalOpen) {
    if (key === 'Escape') { e.preventDefault(); closeModal(); return; }
    if (key === 'Tab') { trapTab(e, modalRoot.querySelector('.modal')); return; }
    if (key === 'Enter' && !e.shiftKey && !e.isComposing) {
      const tg = e.target;
      const tag = tg && tg.tagName ? tg.tagName.toLowerCase() : '';
      const inModal = tg && modalRoot.contains(tg);
      if (inModal && state.modal && typeof state.modal.onEnter === 'function' && tag !== 'textarea' && tag !== 'button') { e.preventDefault(); state.modal.onEnter(); return; }
    }
    return;
  }
  if (state.palette.open) {
    if (key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); return; }
    if (key === 'Tab') { const dlg = document.getElementById('paletteDialog'); if (dlg) trapTab(e, dlg); return; }
    if (key === 'ArrowDown') { e.preventDefault(); movePalette(1); return; }
    if (key === 'ArrowUp') { e.preventDefault(); movePalette(-1); return; }
    if (key === 'Enter' && !e.isComposing) {
      const tg = e.target;
      // 空态里的"清除搜索/浏览全部工具/建议词"按钮可按 Enter/Space 正常激活
      if (tg && tg.closest && tg.closest('.palette-empty') && tg.tagName && /^(button|a)$/i.test(tg.tagName)) return;
      e.preventDefault(); runPaletteItem(state.palette.active); return;
    }
    return;
  }
  if (state.onboardOpen) {
    if (key === 'Escape' && state.settings.onboarded === true) { e.preventDefault(); closeOnboarding(); return; }
    if (key === 'Tab') { const card = document.getElementById('onboardCard'); if (card) trapTab(e, card); return; }
    return;
  }
  if (editorActive()) {
    // 编辑网页有独立的全屏快捷键处理（html-editor.js）；这里只响应 ⌘K 以外的全局键
    if (key === 'Escape' && !state.palette.open) { const ed = state.editor; if (ed && typeof ed.handleEscape === 'function') { try { ed.handleEscape(); } catch { /* ignore */ } } return; }
    return;
  }
  if (mod && (key === 'k' || key === 'K')) { e.preventDefault(); openPalette(); return; }
  // 设置/关于页内不触发 ⌘1 / ⌘,（编辑器与弹层已在前面返回）
  if (mod && (key === '1')) {
    if (state.route.name === 'settings') return;
    e.preventDefault(); navigate({ name: 'tools' }); return;
  }
  if (mod && (key === ',')) {
    if (state.route.name === 'settings') return;
    e.preventDefault(); navigate({ name: 'settings' }); return;
  }
  // ⌘↵ 开始处理当前工具（焦点在输入框里时不触发，避免打断填写）
  if (mod && key === 'Enter' && !e.isComposing) {
    if (state.route.name !== 'tool' || isTypingTarget(e.target)) return;
    const tl = toolById(state.tool.id);
    if (!tl || tl.editor === 'html' || tl.id === 'html-edit') return;
    e.preventDefault();
    enqueueRun();
    return;
  }
  // Esc：取消当前正在运行的任务（焦点在输入框里时不触发；弹层/编辑器已在前面处理）
  if (key === 'Escape' && !isTypingTarget(e.target)) {
    const running = state.queue.find((q) => q.status === 'running' && q.id === state.activeKey) || state.queue.find((q) => q.status === 'running');
    if (running && !running.cancelling) { e.preventDefault(); cancelEntry(running.id); return; }
  }
  if (key === 'Enter' || key === ' ') {
    const tg = e.target;
    if (tg && tg.getAttribute && tg.getAttribute('role') === 'button' && !tg.disabled) { e.preventDefault(); tg.click(); }
  }
}

function bindEventsOnce() {
  if (state.bound) return; state.bound = true;
  document.addEventListener('click', (e) => {
    if (e.target && (e.target.id === 'palette' || (e.target.closest && e.target.closest('#paletteClose')))) { e.preventDefault(); closePalette(); return; }
    const pi = e.target.closest && e.target.closest('.palette-item');
    if (pi) { e.preventDefault(); runPaletteItem(Number(pi.dataset.pidx)); return; }
    const el = e.target.closest && e.target.closest('[data-act]');
    if (!el) return;
    if (el.disabled) return;
    const act = el.getAttribute('data-act');
    e.preventDefault();
    Promise.resolve(onAction(act, el, e)).catch((err) => { console.error(err); toast(errMsg(err)); });
  });
  document.addEventListener('change', onChange);
  document.addEventListener('input', onInput);
  document.addEventListener('keydown', onKeydown);
  // 文件列表：拖拽排序（键盘 ↑↓ 由 file-up/file-down 保留）；不兼容/不存在文件由 addPathsToTool 过滤
  const fileDrag = { from: null };
  const clearFileDragMarks = () => { $$('.file-row.is-dragging, .file-row.is-drag-over-top, .file-row.is-drag-over-bottom').forEach((x) => x.classList.remove('is-dragging', 'is-drag-over-top', 'is-drag-over-bottom')); };
  document.addEventListener('dragstart', (e) => {
    const row = e.target && e.target.closest && e.target.closest('.file-row[data-file-row]');
    if (!row || state.route.name !== 'tool') return;
    fileDrag.from = Number(row.dataset.idx);
    if (!Number.isFinite(fileDrag.from)) { fileDrag.from = null; return; }
    row.classList.add('is-dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-zj-file-idx', String(fileDrag.from)); e.dataTransfer.setData('text/plain', ''); } catch { /* ignore */ }
  });
  document.addEventListener('dragover', (e) => {
    if (fileDrag.from == null) return;
    const row = e.target && e.target.closest && e.target.closest('.file-row[data-file-row]');
    if (!row) return;
    e.preventDefault(); e.stopPropagation();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    const rect = row.getBoundingClientRect ? row.getBoundingClientRect() : null;
    const after = rect ? e.clientY > rect.top + rect.height / 2 : false;
    $$('.file-row.is-drag-over-top, .file-row.is-drag-over-bottom').forEach((x) => x.classList.remove('is-drag-over-top', 'is-drag-over-bottom'));
    row.classList.add(after ? 'is-drag-over-bottom' : 'is-drag-over-top');
  });
  document.addEventListener('drop', (e) => {
    if (fileDrag.from == null) return;
    const row = e.target && e.target.closest && e.target.closest('.file-row[data-file-row]');
    if (!row || state.route.name !== 'tool') { fileDrag.from = null; clearFileDragMarks(); return; }
    e.preventDefault(); e.stopPropagation();
    const from = fileDrag.from; const idx = Number(row.dataset.idx);
    const rect = row.getBoundingClientRect ? row.getBoundingClientRect() : null;
    const after = rect ? e.clientY > rect.top + rect.height / 2 : false;
    fileDrag.from = null; clearFileDragMarks();
    moveFileByDrag(from, after ? idx + 1 : idx);
  });
  document.addEventListener('dragend', () => { fileDrag.from = null; clearFileDragMarks(); });
  // 页面可视化整理：页卡片拖拽排序（同一输入文件内；按钮移动兜底）
  const wbDrag = { from: null };
  const clearWbMarks = () => { $$('.wb-page.is-dragging, .wb-page.is-drag-over-before, .wb-page.is-drag-over-after').forEach((x) => x.classList.remove('is-dragging', 'is-drag-over-before', 'is-drag-over-after')); };
  document.addEventListener('dragstart', (e) => {
    const card = e.target && e.target.closest && e.target.closest('[data-wb-page]');
    if (!card || state.route.name !== 'tool' || state.tool.id !== 'pdf-visual-organize') return;
    if (card.classList.contains('is-deleted')) { e.preventDefault(); return; }
    wbDrag.from = Number(card.dataset.idx);
    if (!Number.isFinite(wbDrag.from)) { wbDrag.from = null; return; }
    card.classList.add('is-dragging');
    try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/x-zj-wb-idx', String(wbDrag.from)); e.dataTransfer.setData('text/plain', ''); } catch { /* ignore */ }
  });
  document.addEventListener('dragover', (e) => {
    if (wbDrag.from == null) return;
    const card = e.target && e.target.closest && e.target.closest('[data-wb-page]');
    if (!card || card.classList.contains('is-deleted')) return;
    e.preventDefault(); e.stopPropagation();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    const rect = card.getBoundingClientRect ? card.getBoundingClientRect() : null;
    const after = rect ? e.clientY > rect.top + rect.height / 2 : false;
    $$('.wb-page.is-drag-over-before, .wb-page.is-drag-over-after').forEach((x) => x.classList.remove('is-drag-over-before', 'is-drag-over-after'));
    card.classList.add(after ? 'is-drag-over-after' : 'is-drag-over-before');
  });
  document.addEventListener('drop', (e) => {
    if (wbDrag.from == null) return;
    const card = e.target && e.target.closest && e.target.closest('[data-wb-page]');
    if (!card || card.classList.contains('is-deleted') || state.route.name !== 'tool' || state.tool.id !== 'pdf-visual-organize') { wbDrag.from = null; clearWbMarks(); return; }
    e.preventDefault(); e.stopPropagation();
    const from = wbDrag.from; const idx = Number(card.dataset.idx);
    const rect = card.getBoundingClientRect ? card.getBoundingClientRect() : null;
    const after = rect ? e.clientY > rect.top + rect.height / 2 : false;
    wbDrag.from = null; clearWbMarks();
    wbMovePage(state.tool, from, after ? idx + 1 : idx);
  });
  document.addEventListener('dragend', () => { wbDrag.from = null; clearWbMarks(); });
  // "更多设置"折叠状态按工具记忆
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (d && d.matches && d.matches('details[data-opt-more]')) {
      state.optMoreOpen[d.getAttribute('data-opt-more')] = !!d.open;
    }
  }, true);
  window.addEventListener('pagehide', () => { try { if (state.tool && state.tool.id) rememberToolDraft(); persistToolMemoryNow(); } catch { /* ignore */ } });
  const palInp = document.getElementById('palette-input');
  if (palInp) {
    palInp.addEventListener('input', () => {
      state.palette.query = palInp.value;
      state.palette.active = 0;
      renderPalette();
      const inp = document.getElementById('palette-input'); if (inp && document.activeElement !== inp) inp.focus();
    });
  }
  const navMap = { 'nav-workbench': { name: 'workbench' }, 'nav-tools': { name: 'tools' }, 'nav-queue': { name: 'queue' }, 'nav-history': { name: 'history' }, 'nav-presets': { name: 'presets' }, 'nav-settings': { name: 'settings' }, 'nav-new-task': { name: 'workbench' } };
  for (const [id, route] of Object.entries(navMap)) {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', () => { if (id === 'nav-new-task') { navigate({ name: 'workbench' }); requestAnimationFrame(() => { const dz = document.getElementById('home-pick-files'); if (dz && dz.focus) dz.focus(); }); } else navigate(route); });
  }
  const topSearch = document.getElementById('topSearch');
  if (topSearch) topSearch.addEventListener('click', openPalette);
  const themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) themeBtn.addEventListener('click', async () => {
    const cur = effectiveTheme();
    const next = cur === 'dark' ? 'light' : 'dark';
    const saved = await saveSetting({ theme: next });
    if (saved) { applyTheme(); toast(next === 'dark' ? t('top.themeDark') : t('top.themeLight')); scheduleRender(); }
  });
  // 拖放
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (editorActive() || !dataTransferHasFiles(e)) return;
    e.preventDefault(); dragDepth += 1; showDragOverlay();
  });
  window.addEventListener('dragover', (e) => {
    if (editorActive() || !dataTransferHasFiles(e)) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'copy'; } catch { /* ignore */ }
    showDragOverlay();
  });
  window.addEventListener('dragleave', (e) => {
    if (editorActive()) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) hideDragOverlay();
  });
  window.addEventListener('drop', (e) => {
    dragDepth = 0; hideDragOverlay();
    if (editorActive() || !dataTransferHasFiles(e)) return;
    e.preventDefault();
    const paths = pathsFromDrop(e);
    if (!paths.length) return;
    Promise.resolve(handleDroppedPaths(paths)).catch((err) => toast(errMsg(err)));
  });
  // 欢迎/引导层内的拖放不触发全局添加
  const ob = document.getElementById('onboarding');
  if (ob) { ['dragenter', 'dragover', 'drop'].forEach((ev) => ob.addEventListener(ev, (e) => { if (ev === 'drop') e.preventDefault(); e.stopPropagation(); })); }
  // 窗口失焦时收起拖放提示
  window.addEventListener('blur', () => { dragDepth = 0; hideDragOverlay(); });
}

function attachBridge() {
  const api = window.zhijian;
  if (!api || state.bridgeAttached) return;
  state.bridgeAttached = true;
  try {
    if (typeof api.onProgress === 'function') api.onProgress((info) => handleProgress(info));
    else if (typeof api.on === 'function') api.on('progress', (info) => handleProgress(info));
  } catch (err) { console.error('[progress]', err); }
  try {
    if (typeof api.onComponentProgress === 'function') api.onComponentProgress((info) => handleComponentProgress(info));
  } catch (err) { console.error('[component-progress]', err); }
  try {
    if (typeof api.onPasteClipboard === 'function') api.onPasteClipboard((paths) => handleClipboardPaths(paths));
  } catch (err) { console.error('[paste]', err); }
}

let bootTries = 0;
function waitBridgeOnce() {
  return !!(window.zhijian && typeof window.zhijian.invoke === 'function');
}

async function boot() {
  bindEventsOnce();
  if (!state.ready) {
    if (!waitBridgeOnce()) {
      bootTries += 1;
      if (bootTries === 1 || bootTries % 20 === 0) {
        const view = document.getElementById('view');
        if (view) view.innerHTML = `<div class="empty">${esc(t('common.loading'))}</div>`;
      }
      setTimeout(boot, 120);
      return;
    }
  }
  if (state.booting) return;
  state.booting = true;
  attachBridge();
  let s;
  try { s = await call('state'); }
  catch (err) {
    state.booting = false;
    const view = document.getElementById('view');
    if (view) view.innerHTML = `<div class="view-inner"><div class="empty">${esc(errMsg(err))}</div><div class="row" style="justify-content:center;margin-top:10px"><button type="button" class="btn btn-primary" id="bootRetry" data-testid="boot-retry">${esc(t('common.retry'))}</button></div></div>`;
    const rb = document.getElementById('bootRetry');
    if (rb) rb.addEventListener('click', () => { state.booting = false; boot(); });
    return;
  }
  s = s || {};
  state.version = s.version || '';
  state.platform = s.platform || '';
  state.isMac = s.isMac != null ? !!s.isMac : /Mac/i.test(String(s.platform || navigator.platform || ''));
  state.categories = Array.isArray(s.categories) ? s.categories : [];
  state.tools = Array.isArray(s.tools) ? s.tools : [];
  _toolHayCache.clear();
  loadToolMemory();
  restoreQueue();
  state.presets = Array.isArray(s.presets) ? s.presets : [];
  state.components = Array.isArray(s.components) ? s.components : [];
  state.defaultOutHint = s.defaultOutHint || '';
  state.usageLocked = !!s.usageLocked;
  state.settings = Object.assign({}, state.settings, s.settings || {});
  state.tool = newEmptyToolState(null);
  document.body.classList.toggle('is-mac', state.isMac);
  state.isWin = s.isWin != null ? !!s.isWin : /Windows/i.test(String(state.platform || navigator.platform || ''));
  document.body.classList.toggle('is-win', state.isWin);
  prunePresetMeta();
  refreshI18n();
  applyTheme();
  await reloadHistory();
  state.ready = true; state.booting = false;
  updateChrome();
  renderNow();
  if (!state.settings.onboarded) {
    state.onboardOpen = true; state.onboardConsent = null; state.onboardFocusDone = false;
    renderOnboarding();
  }
}

/* 供自动化测试/调试使用（只读） */
window.ZJApp = {
  state,
  navigate,
  openTool,
  openPalette,
  get lang() { return lang; },
  t: (k, vars) => t(k, vars),
};

boot();
