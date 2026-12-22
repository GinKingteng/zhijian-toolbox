import { makeT, resolveLang } from './i18n.js';
import { createHtmlEditor } from './html-editor.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
const api = window.zhijian;
const MAX_FILES = 300;

const ICONS = {
  'image-compress': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M9 12h6M12 9l-3 3 3 3"/></svg>',
  'image-convert': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h13l-3-3M20 17H7l3 3"/><rect x="7" y="9" width="10" height="7" rx="1.6"/></svg>',
  'image-to-pdf': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M8.5 16l2.2-2.7 1.8 1.8 1.5-2.2 1.7 2.6"/><circle cx="9.3" cy="10.5" r="1"/></svg>',
  'pdf-merge': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4h7l4 4v12H8z"/><path d="M15 4v4h4M5 7v13h11"/><path d="M11.5 14v4m-2-2h4"/></svg>',
  'pdf-split': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="7" r="2.4"/><circle cx="6" cy="17" r="2.4"/><path d="M8 8.6l11 8.4M8 15.4L19 7M12.5 12h7"/></svg>',
  'pdf-to-images': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="8" height="7" rx="1.4"/><rect x="13" y="4" width="8" height="7" rx="1.4"/><rect x="3" y="13" width="8" height="7" rx="1.4"/><rect x="13" y="13" width="8" height="7" rx="1.4"/></svg>',
  'pdf-compress': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M12 10v7m0 0-2.5-2.5M12 17l2.5-2.5"/></svg>',
  'pdf-to-word': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M8.5 11h7M8.5 14h7M8.5 17h4"/></svg>',
  'docx-compress': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 11h6M9 14h6"/><path d="M12 19v-3m0 0-1.7 1.7M12 16l1.7 1.7"/></svg>',
  'pptx-compress': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M12 16v4M8 20h8"/><path d="M9 11l3-3 3 3M12 8v5"/></svg>',
  'xlsx-compress': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="1.8"/><path d="M4 10h16M4 15h16M9 4v16M15 4v16"/></svg>',
  'html-edit': '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18M7.5 13.2l-2.2 1.8 2.2 1.8M16.5 13.2l2.2 1.8-2.2 1.8M13.2 12.8l-2.4 4.4"/></svg>',
};

const TOOLS = {
  'image-compress': { kind: 'images', multiple: true, order: false, defaults: { targetValue: '500', targetUnit: 'KB', outFormat: 'keep', allowResize: true } },
  'image-convert': { kind: 'images', multiple: true, order: false, defaults: { format: 'webp', quality: '82' } },
  'image-to-pdf': { kind: 'images', multiple: true, order: true, defaults: { filename: '', pageSize: 'auto', orientation: 'auto', marginMm: '0', quality: '86' } },
  'pdf-merge': { kind: 'pdfs', multiple: true, order: true, defaults: { filename: '' } },
  'pdf-split': { kind: 'pdfs', multiple: false, order: false, defaults: { mode: 'each', every: '2', ranges: '' } },
  'pdf-to-images': { kind: 'pdfs', multiple: false, order: false, defaults: { format: 'png', dpi: '150', ranges: '' } },
  'pdf-compress': { kind: 'pdfs', multiple: false, order: false, defaults: { preset: 'balanced' } },
  'pdf-to-word': { kind: 'pdfs', multiple: false, order: false, defaults: { wordMode: 'layout' } },
  'docx-compress': { kind: 'docx', multiple: true, order: false, defaults: {} },
  'pptx-compress': { kind: 'pptx', multiple: true, order: false, defaults: {} },
  'xlsx-compress': { kind: 'xlsx', multiple: true, order: false, defaults: {} },
  'html-edit': { kind: 'html', multiple: false, order: false, defaults: {} },
};

const state = {
  version: '',
  platform: '',
  isMac: false,
  settings: { lang: 'system', theme: 'system', outputDir: '' },
  lang: 'zh-CN',
  t: makeT('zh-CN'),
  tool: 'image-compress',
  files: [],
  optMap: Object.fromEntries(Object.entries(TOOLS).map(([k, v]) => [k, { ...v.defaults }])),
  running: false,
  lastResult: null,
  lastUpdate: null,
  history: [],
  view: 'new',
  historyItem: null,
  historyQuery: '',
};

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function baseName(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}
function dirName(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i > 0 ? s.slice(0, i) : s;
}
function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}
function fmtPct(before, after) {
  if (!before || !after) return '';
  const d = Math.round((1 - after / before) * 100);
  if (d > 0) return `-${d}%`;
  if (d < 0) return `+${Math.abs(d)}%`;
  return '0%';
}
function formatError(err) {
  const code = (err && err.code) || 'ERROR';
  const key = 'error.' + code;
  let s = state.t(key);
  if (s === key) s = (state.lang === 'en-US' ? state.t('error.ERROR') : (err && err.message) || state.t('error.ERROR'));
  if (err && err.detail) s += state.lang === 'en-US' ? ` (${err.detail})` : `（${err.detail}）`;
  return s;
}

let htmlEditor = null;

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}

function applyTheme() {
  const pref = state.settings.theme || 'system';
  const dark = pref === 'dark' || (pref === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

function applyStaticI18n() {
  const t = state.t;
  document.title = t('app.name');
  for (const el of $$('[data-i18n]')) el.textContent = t(el.getAttribute('data-i18n'));
  for (const el of $$('[data-i18n-ph]')) el.placeholder = t(el.getAttribute('data-i18n-ph'));
  const outInput = $('#setOutDir');
  outInput.placeholder = t('out.auto');
  const gear = $('#btnSettings');
  if (gear) { gear.title = t('nav.settings'); gear.setAttribute('aria-label', t('nav.settings')); }
  const back = $('#btnSettingsBack');
  if (back) { back.title = t('settings.back'); back.setAttribute('aria-label', t('settings.back')); }
}
function applyLang() {
  state.lang = resolveLang(state.settings.lang);
  state.t = makeT(state.lang);
  document.documentElement.lang = state.lang === 'en-US' ? 'en' : 'zh-CN';
  applyStaticI18n();
  $('#aboutName').textContent = state.t('app.name');
  $('#aboutVersion').textContent = state.version || '—';
  renderTool({ keepFiles: true });
  if (htmlEditor) htmlEditor.refreshLabels();
  renderSettingsState();
  if (state.lastResult) renderResult(state.lastResult);
  else if (state.lastError) showError(state.lastError);
  renderHistory();
  if (state.view === 'history' && state.historyItem) renderHistoryDetail(state.historyItem);
  renderUpdateBox();
}

function curMeta() { return TOOLS[state.tool]; }
function curOpts() { return state.optMap[state.tool]; }

function updateOutbox() {
  const t = state.t;
  const chosen = state.settings.outputDir;
  $('#outPath').textContent = chosen || t('out.auto');
  $('#outPath').title = chosen || '';
  $('#btnOutReset').hidden = !chosen;
}

function clearOutputsUI() {
  state.lastResult = null;
  state.lastError = null;
  $('#errorBox').hidden = true;
  $('#resultBox').hidden = true;
  $('#resultBox').innerHTML = '';
  $('#progressBox').hidden = true;
  $('#progressBar').style.width = '0%';
}

function renderFiles() {
  const meta = curMeta();
  const t = state.t;
  const list = $('#fileList');
  const showDrop = state.files.length === 0;
  $('#drop').hidden = !showDrop;
  $('#filePanel').hidden = showDrop;
  $('#btnPickFolder').hidden = !meta.multiple;
  $('#fileCount').textContent = t(state.lang === 'en-US' && state.files.length === 1 ? 'files.countOne' : 'files.count', { n: state.files.length });
  $('#orderHint').hidden = !meta.order;
  $('#orderHint').textContent = t('files.order');
  if (!showDrop) {
    list.innerHTML = state.files.map((p, i) => `
      <li class="file-item" data-idx="${i}">
        <span class="file-idx">${i + 1}</span>
        <div class="file-body">
          <div class="file-name" title="${esc(p)}">${esc(baseName(p))}</div>
          <div class="file-path" title="${esc(p)}">${esc(dirName(p))}</div>
        </div>
        <div class="file-actions">
          ${meta.order ? `<button class="icon-btn" data-act="up" title="${esc(t('pick.up'))}" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="icon-btn" data-act="down" title="${esc(t('pick.down'))}" ${i === state.files.length - 1 ? 'disabled' : ''}>↓</button>` : ''}
          <button class="icon-btn" data-act="remove" title="${esc(t('pick.remove'))}">✕</button>
        </div>
      </li>`).join('');
  } else {
    list.innerHTML = '';
  }
  updateRunButton();
}

function updateRunButton() {
  const meta = curMeta();
  const need = state.tool === 'pdf-merge' ? 2 : 1;
  $('#btnRun').textContent = state.running ? state.t('run.working') : state.t('run.start');
  $('#btnRun').disabled = state.running || state.files.length < need;
  $('#btnPick').disabled = state.running;
  $('#btnAdd').disabled = state.running;
  $('#btnClearFiles').disabled = state.running;
  $('#btnRun').classList.toggle('loading', state.running);
}

function renderTool({ keepFiles = false } = {}) {
  const t = state.t;
  const meta = curMeta();
  for (const b of $$('.tool-btn')) {
    b.classList.toggle('on', b.dataset.tool === state.tool);
    const ic = $('.ticon', b);
    if (ic) ic.innerHTML = ICONS[b.dataset.tool] || '';
  }
  $('#toolTitle').textContent = t(`tool.${state.tool}.name`);
  $('#toolDesc').textContent = t(`tool.${state.tool}.desc`);
  $('#dropTitle').textContent = t(`drop.title.${meta.kind}`);
  $('#dropHint').textContent = t(`drop.hint.${meta.kind}`) + (meta.kind === 'pdfs' && !meta.multiple ? ` · ${t('drop.hint.one')}` : '');
  const isHtml = meta.kind === 'html';
  $('#btnRun').hidden = isHtml;
  $('#outbox').hidden = isHtml || state.view !== 'new';
  if (!keepFiles) {
    state.files = [];
    clearOutputsUI();
  }
  renderOptions();
  renderFiles();
  updateOutbox();
}

function optionField(labelKey, controlHtml, full = false) {
  return `<div class="opt-field${full ? ' full' : ''}"><label>${esc(state.t(labelKey))}</label>${controlHtml}</div>`;
}
function selectHtml(opt, opts) {
  const ctx = state.t;
  return `<select data-opt="${opt}">${opts.map(([v, key]) => `<option value="${esc(v)}" ${String(curOpts()[opt]) === v ? 'selected' : ''}>${esc(ctx(key))}</option>`).join('')}</select>`;
}
function inputHtml(opt, type, attrs = '') {
  return `<input type="${type}" data-opt="${opt}" value="${esc(curOpts()[opt] ?? '')}" ${attrs}>`;
}
function renderOptions() {
  const t = state.t;
  const o = curOpts();
  if (curMeta().kind === 'html') { $('#optionsPanel').innerHTML = ''; $('#optionsPanel').hidden = true; return; }
  $('#optionsPanel').hidden = false;
  let html = '<div class="opt-grid">';
  if (state.tool === 'image-compress') {
    html += optionField('opt.target', `<div class="opt-control">${inputHtml('targetValue', 'number', 'min="1" step="any"')}
      ${selectHtml('targetUnit', [['KB', 'opt.unit.kb'], ['MB', 'opt.unit.mb']])}</div>`);
    html += optionField('opt.outFormat', selectHtml('outFormat', [['keep', 'opt.keep'], ['jpeg', 'opt.jpeg'], ['png', 'opt.png'], ['webp', 'opt.webp']]));
    html += `<div class="opt-field full">
      <label class="check-line"><input type="checkbox" data-opt="allowResize" ${o.allowResize ? 'checked' : ''}><span>${esc(t('opt.allowResize'))}</span></label>
      <p class="hint">${esc(t('opt.allowResize.hint'))}</p>
    </div>`;
  } else if (state.tool === 'image-convert') {
    html += optionField('opt.format', selectHtml('format', [['jpeg', 'opt.jpeg'], ['png', 'opt.png'], ['webp', 'opt.webp']]));
    html += optionField('opt.quality', inputHtml('quality', 'number', 'min="40" max="100" step="1"'));
  } else if (state.tool === 'image-to-pdf') {
    html += optionField('opt.filename', inputHtml('filename', 'text', `placeholder="${esc(t('default.imagePdfName'))}"`));
    html += optionField('opt.pageSize', selectHtml('pageSize', [['auto', 'opt.auto'], ['a4', 'opt.a4']]));
    html += optionField('opt.orientation', selectHtml('orientation', [['auto', 'opt.autoOrient'], ['portrait', 'opt.portrait'], ['landscape', 'opt.landscape']]));
    html += optionField('opt.margin', inputHtml('marginMm', 'number', 'min="0" max="40" step="1"'));
    html += optionField('opt.quality', inputHtml('quality', 'number', 'min="40" max="100" step="1"'));
  } else if (state.tool === 'pdf-merge') {
    html += optionField('opt.filename', inputHtml('filename', 'text', `placeholder="${esc(t('default.pdfMergeName'))}"`), true);
  } else if (state.tool === 'pdf-split') {
    html += optionField('opt.splitMode', selectHtml('mode', [['each', 'opt.mode.each'], ['every', 'opt.mode.every'], ['ranges', 'opt.mode.ranges']]), true);
    html += `<div class="opt-field" data-show-if="mode=every"><label>${esc(t('opt.every'))}</label>${inputHtml('every', 'number', 'min="1" step="1"')}</div>`;
    html += `<div class="opt-field full" data-show-if="mode=ranges"><label>${esc(t('opt.ranges'))}</label>${inputHtml('ranges', 'text', `placeholder="${esc(t('opt.ranges.ph'))}"`)}</div>`;
    html += `<p class="opt-note">${esc(t('opt.rangeNote'))}</p>`;
  } else if (state.tool === 'pdf-to-images') {
    html += optionField('opt.format', selectHtml('format', [['png', 'opt.png'], ['jpeg', 'opt.jpeg']]));
    html += optionField('opt.dpi', selectHtml('dpi', [['72', '72 DPI'], ['96', '96 DPI'], ['150', '150 DPI'], ['200', '200 DPI'], ['300', '300 DPI']]));
    html += `<div class="opt-field full"><label>${esc(t('opt.ranges'))}</label>${inputHtml('ranges', 'text', `placeholder="${esc(t('opt.ranges.ph'))}"`)}<p class="hint">${esc(t('opt.rangeNote'))}</p></div>`;
  } else if (state.tool === 'pdf-compress') {
    html += optionField('opt.preset', selectHtml('preset', [['light', 'opt.preset.light'], ['balanced', 'opt.preset.balanced'], ['small', 'opt.preset.small'], ['strong', 'opt.preset.strong']]), true);
    html += `<p class="opt-note">${esc(t('opt.pdfNote'))}</p>`;
  } else if (state.tool === 'pdf-to-word') {
    html += optionField('opt.wordMode', selectHtml('wordMode', [['layout', 'opt.wordMode.layout'], ['editable', 'opt.wordMode.editable']]), true);
    html += `<p class="opt-note">${esc(t(o.wordMode === 'editable' ? 'opt.wordNote.editable' : 'opt.wordNote.layout'))}</p>`;
  } else if (['docx-compress', 'pptx-compress', 'xlsx-compress'].includes(state.tool)) {
    html += `<p class="opt-note">${esc(t('opt.officeNote'))}</p>`;
  }
  html += '</div>';
  $('#optionsPanel').innerHTML = html;
  syncOptionVisibility();
}
function syncOptionVisibility() {
  const mode = curOpts().mode;
  for (const el of $$('[data-show-if]', $('#optionsPanel'))) {
    const [k, v] = el.getAttribute('data-show-if').split('=');
    el.hidden = !(k === 'mode' && mode === v);
  }
}

async function addPaths(paths) {
  const meta = curMeta();
  const kind = meta.kind;
  const clean = paths.filter((p) => typeof p === 'string' && p);
  if (!clean.length) return;
  if (kind === 'html') {
    const r = await api.invoke('expand', { kind, paths: clean });
    if (!r.ok) { showError(r.error); return; }
    const incoming = r.data || [];
    if (!incoming.length) { showError({ code: 'BAD_HTML' }); return; }
    state.files = [incoming[0]];
    clearOutputsUI();
    renderFiles();
    await htmlEditor.open(incoming[0]);
    return;
  }
  const r = await api.invoke('expand', { kind, paths: clean });
  if (!r.ok) { showError(r.error); return; }
  let incoming = r.data || [];
  if (!meta.multiple) incoming = incoming.slice(0, 1);
  if (meta.multiple) {
    let next = [...state.files];
    for (const p of incoming) if (!next.includes(p)) next.push(p);
    if (next.length > MAX_FILES) { showError({ code: 'TOO_MANY_FILES' }); return; }
    state.files = next;
  } else {
    state.files = incoming;
  }
  clearOutputsUI();
  renderFiles();
}
async function pickFiles() {
  const meta = curMeta();
  const r = await api.invoke('choose-files', { kind: meta.kind, multiple: meta.multiple });
  if (!r.ok) { showError(r.error); return; }
  const paths = r.data || [];
  if (!paths.length) return;
  await addPaths(paths);
}
async function pickFolder() {
  const meta = curMeta();
  if (!meta.multiple) return;
  const r = await api.invoke('choose-folder', { title: state.t('pick.folder') });
  if (!r.ok) { showError(r.error); return; }
  if (!r.data) return;
  await addPaths([r.data]);
}

function showError(err) {
  state.lastError = err || { code: 'ERROR' };
  const box = $('#errorBox');
  const sep = state.lang === 'en-US' ? ': ' : '：';
  box.textContent = `${state.t('run.error')}${sep}${formatError(state.lastError)}`;
  box.hidden = false;
  $('#resultBox').hidden = true;
}

function collectRunOptions() {
  const t = state.t;
  const o = curOpts();
  const tool = state.tool;
  if (tool === 'image-compress') {
    const val = Number(o.targetValue);
    if (!Number.isFinite(val) || val <= 0) throw { code: 'BAD_TARGET' };
    const unit = o.targetUnit === 'MB' ? 1024 * 1024 : 1024;
    return { targetBytes: Math.round(val * unit), outFormat: o.outFormat, allowResize: !!o.allowResize, outDir: state.settings.outputDir || '' };
  }
  if (tool === 'image-convert') return { format: o.format, quality: Number(o.quality), outDir: state.settings.outputDir || '' };
  if (tool === 'image-to-pdf') return {
    filename: String(o.filename || '').trim() || t('default.imagePdfName'),
    pageSize: o.pageSize, orientation: o.orientation, marginMm: Number(o.marginMm), quality: Number(o.quality), outDir: state.settings.outputDir || '',
  };
  if (tool === 'pdf-merge') return { filename: String(o.filename || '').trim() || t('default.pdfMergeName'), outDir: state.settings.outputDir || '' };
  if (tool === 'pdf-split') return { mode: o.mode, every: Number(o.every), ranges: String(o.ranges || ''), outDir: state.settings.outputDir || '' };
  if (tool === 'pdf-to-images') return { format: o.format, dpi: Number(o.dpi), ranges: String(o.ranges || ''), outDir: state.settings.outputDir || '' };
  if (tool === 'pdf-compress') return { preset: o.preset, outDir: state.settings.outputDir || '' };
  if (tool === 'pdf-to-word') return { mode: o.wordMode === 'editable' ? 'editable' : 'layout', outDir: state.settings.outputDir || '' };
  if (['docx-compress', 'pptx-compress', 'xlsx-compress'].includes(tool)) return { outDir: state.settings.outputDir || '' };
  return {};
}

function handleProgress(info) {
  if (!state.running || !info) return;
  const box = $('#progressBox');
  box.hidden = false;
  const cur = Number(info.current) || 0;
  const total = Number(info.total) || state.files.length || 1;
  const pct = Math.max(0, Math.min(100, Math.round((cur / total) * 100)));
  $('#progressBar').style.width = pct + '%';
  $('#progressText').textContent = state.t('run.progress', { current: cur, total, file: info.file || '' });
}

async function runTool() {
  if (state.running) return;
  if (!state.files.length) { toast(state.t('run.empty')); return; }
  const meta = curMeta();
  if (state.tool === 'pdf-merge' && state.files.length < 2) { showError({ code: 'NEED_TWO' }); return; }
  let options;
  try {
    options = collectRunOptions();
  } catch (e) {
    showError(e && e.code ? e : { code: 'ERROR', message: String(e) });
    return;
  }
  state.running = true;
  clearOutputsUI();
  $('#errorBox').hidden = true;
  $('#resultBox').hidden = true;
  $('#progressBox').hidden = false;
  $('#progressBar').style.width = '0%';
  $('#progressText').textContent = state.t('run.progress', { current: 0, total: state.files.length, file: '' });
  updateRunButton();
  try {
    const r = await api.invoke('run', { tool: state.tool, files: state.files, options });
    state.running = false;
    updateRunButton();
    if (!r.ok) {
      $('#progressBox').hidden = true;
      showError(r.error || { code: 'ERROR' });
      $('#errorBox').scrollIntoView({ block: 'nearest' });
      return;
    }
    $('#progressBox').hidden = true;
    state.lastResult = r.data;
    state.lastError = null;
    renderResult(r.data);
    loadHistory();
    $('#resultBox').scrollIntoView({ block: 'nearest' });
  } catch (e) {
    state.running = false;
    updateRunButton();
    $('#progressBox').hidden = true;
    showError({ code: 'ERROR', detail: String(e && e.message || e) });
  }
}

function pagesLabel(n) {
  if (state.lang === 'en-US') return `${n} ${Number(n) === 1 ? 'page' : 'pages'}`;
  return `${n} ${state.t('run.pages')}`;
}

function outputRowsOf(data) {
  const r = data.result || {};
  const out = [];
  const fails = [];
  const key = data.tool;
  if (key === 'pdf-merge' || key === 'image-to-pdf') {
    if (r.output) {
      const parts = [pagesLabel(r.pageCount)];
      if (r.pageCount) parts.unshift(fmtBytes(r.size));
      out.push({ path: r.output, meta: parts.join(' · ') });
    }
  } else if (Array.isArray(r.items)) {
    for (const it of r.items) {
      if (it && it.ok) {
        const meta = [];
        if (Number.isFinite(it.newBytes)) meta.push(fmtBytes(it.newBytes));
        if (Number.isFinite(it.originalBytes) && Number.isFinite(it.newBytes)) {
          const pct = fmtPct(it.originalBytes, it.newBytes);
          if (pct) meta.push(pct);
        }
        if (it.note === 'kept') meta.push(state.t('run.note.kept'));
        if (it.note === 'officeAlreadyTight') meta.push(state.t('run.note.tight'));
        if (it.width && it.height) meta.push(`${it.width}×${it.height}`);
        out.push({ path: it.output, meta: meta.join(' · ') });
      } else if (it) {
        fails.push(`${baseName(it.input || '')}${state.lang === 'en-US' ? ': ' : '：'}${state.t('error.' + (it.code || 'ERROR')) === 'error.' + (it.code || 'ERROR') ? (it.error || it.message || '') : state.t('error.' + (it.code || 'ERROR'))}`);
      }
    }
  } else if (Array.isArray(r.files)) {
    for (const f of r.files) out.push({ path: f.output, meta: `${f.from}-${f.to} · ${fmtBytes(f.size)} · ${pagesLabel(f.pages)}` });
  } else if (Array.isArray(r.images)) {
    for (const im of r.images) out.push({ path: im.output, meta: `p${im.page} · ${fmtBytes(im.size)}` });
    if (r.folder) out.push({ path: r.folder, meta: state.t('run.folder') });
  } else if (key === 'pdf-compress' && r.output) {
    const meta = [fmtBytes(r.newBytes)];
    if (Number.isFinite(r.savedBytes)) meta.push(`${state.t('run.saved')} ${fmtBytes(r.savedBytes)}`);
    if (r.method) meta.push(state.t(`run.method.${r.method}`) || r.method);
    out.push({ path: r.output, meta: meta.join(' · ') });
  } else if (key === 'pdf-to-word' && r.output) {
    const meta = [];
    if (r.size) meta.push(fmtBytes(r.size));
    if (Number.isFinite(r.pages)) meta.push(pagesLabel(r.pages));
    out.push({ path: r.output, meta: meta.join(' · ') });
  } else if (r.output) {
    out.push({ path: r.output, meta: r.size ? fmtBytes(r.size) : '' });
  }
  return { out, fails };
}

function renderResult(data) {
  const t = state.t;
  const { out, fails } = outputRowsOf(data);
  const extra = data.failed ? t('run.failedPart', { n: data.failed }) : '';
  const summary = state.lang === 'en-US'
    ? `${data.total} ${data.total === 1 ? 'file' : 'files'}, ${data.outputs.length} ${data.outputs.length === 1 ? 'output' : 'outputs'}${extra}`
    : t('run.summary', { n: data.total, out: data.outputs.length, extra });
  const rows = out.map((it, i) => `
    <div class="result-item" data-idx="${i}">
      <div class="result-name" title="${esc(it.path)}">${esc(baseName(it.path))}</div>
      <div class="result-meta">${esc(it.meta || '')}</div>
      <div class="result-actions">
        <button class="btn tiny" data-open="${esc(it.path)}">${esc(t('run.open'))}</button>
        <button class="btn tiny ghost" data-reveal="${esc(it.path)}">${esc(t('run.reveal'))}</button>
      </div>
    </div>`).join('');
  const failHtml = fails.length ? `<div class="result-fail">${esc(t('run.failureItem'))}：${esc(fails.join('；'))}</div>` : '';
  const notesHtml = (Array.isArray(data.notes) ? data.notes : []).map((w) => {
    if (!w || typeof w !== 'object') return '';
    const key = 'run.warn.' + w.code;
    const msg = t(key, { page: w.page, count: w.count });
    return msg === key ? '' : `<div class="result-note">${esc(msg)}</div>`;
  }).join('');
  $('#resultBox').innerHTML = `
    <div class="result-head">
      <h3>${esc(t('run.done'))}</h3>
      <span class="sum">${esc(summary)}</span>
    </div>
    <div class="result-section-title">${esc(t('run.outputTitle'))}</div>
    <div class="result-list">${rows}</div>
    ${failHtml}
    ${notesHtml}
    <div class="result-foot">
      <button class="btn small" data-reveal="${esc(data.outDir)}">${esc(t('run.openFolder'))}</button>
    </div>`;
  $('#resultBox').hidden = false;
}

function historyView(h) {
  const t = state.t;
  const toolName = t(`tool.${h.tool}.name`) === `tool.${h.tool}.name` ? (h.tool || '') : t(`tool.${h.tool}.name`);
  const time = (() => { try { return new Date(h.createdAt).toLocaleString(state.lang === 'en-US' ? 'en-US' : 'zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch { return ''; } })();
  let histTitle = h.title || '';
  if (h.tool === 'pdf-merge' && Number.isFinite(h.inputCount)) histTitle = t('history.mergeTitle', { n: h.inputCount });
  if (h.tool === 'pdf-to-word') histTitle = state.lang === 'en-US' ? `${h.base || h.title || ''} → Word` : `${h.base || h.title || ''} 转 Word`;
  if (['docx-compress', 'pptx-compress', 'xlsx-compress'].includes(h.tool)) histTitle = toolName;
  if (h.tool === 'image-to-pdf' && Number.isFinite(h.inputCount)) {
    histTitle = state.lang === 'en-US'
      ? `${h.inputCount} ${h.inputCount === 1 ? 'image' : 'images'} to PDF`
      : t('history.img2pdfTitle', { n: h.inputCount });
  }
  let histSummary = h.summary || '';
  if (Number.isFinite(h.inputCount) && Number.isFinite(h.outputCount)) {
    if (state.lang === 'en-US') {
      histSummary = `${h.inputCount} ${h.inputCount === 1 ? 'file' : 'files'} · ${h.outputCount} ${h.outputCount === 1 ? 'output' : 'outputs'}`;
      if (h.failed) histSummary += ` · ${h.failed} failed`;
    } else {
      histSummary = t('history.summary', { files: h.inputCount, out: h.outputCount });
      if (h.failed) histSummary += t('history.failed', { n: h.failed });
    }
  }
  return { toolName, time, title: histTitle, summary: histSummary };
}

function renderHistory() {
  const t = state.t;
  const body = $('#historyBody');
  const count = $('#historyCount');
  if (count) count.textContent = String(state.history.length);
  if (!state.history.length) {
    body.innerHTML = `<div class="history-empty">${esc(t('history.empty'))}</div>`;
    return;
  }
  const q = String(state.historyQuery || '').trim().toLowerCase();
  const list = state.history.filter((h) => {
    if (!q) return true;
    const v = historyView(h);
    return `${v.toolName} ${v.title} ${v.summary}`.toLowerCase().includes(q);
  });
  if (!list.length) {
    body.innerHTML = `<div class="history-empty">${esc(t('history.emptySearch'))}</div>`;
    return;
  }
  body.innerHTML = list.map((h) => {
    const v = historyView(h);
    const on = state.view === 'history' && state.historyItem && state.historyItem.id === h.id;
    return `<button type="button" class="hist-item${on ? ' on' : ''}" data-hist-id="${esc(h.id)}">
      <div class="hist-head"><span class="hist-tool">${esc(v.toolName)}</span><span class="hist-time">${esc(v.time)}</span></div>
      <div class="hist-title" title="${esc(v.title)}">${esc(v.title)}</div>
      <div class="hist-sum">${esc(v.summary)}</div>
    </button>`;
  }).join('');
}

function renderHistoryDetail(h) {
  if (!h) return;
  const t = state.t;
  const v = historyView(h);
  const outs = (Array.isArray(h.outputs) ? h.outputs : []).map((p, i) => `
    <div class="result-item" data-idx="${i}">
      <div class="result-name" title="${esc(p)}">${esc(baseName(p))}</div>
      <div class="result-actions">
        <button class="btn tiny" data-hist-open="${esc(p)}">${esc(t('run.open'))}</button>
        <button class="btn tiny ghost" data-hist-reveal="${esc(p)}">${esc(t('run.reveal'))}</button>
      </div>
    </div>`).join('');
  $('#historyDetail').innerHTML = `<div class="detail-card">
    <div class="detail-head">
      <div>
        <span class="hist-tool">${esc(v.toolName)}</span>
        <h2>${esc(v.title)}</h2>
        <p class="detail-meta">${esc(v.summary)} · ${esc(v.time)}</p>
      </div>
      <div class="detail-actions">
        <button class="btn primary small" id="btnHistoryNew">${esc(t('history.useTool'))}</button>
      </div>
    </div>
    <div class="result-section-title">${esc(t('run.outputTitle'))}</div>
    <div class="result-list">${outs || `<div class="muted">${esc(t('history.detailTitle'))}</div>`}</div>
    ${h.outDir ? `<div class="result-foot"><button class="btn small" data-hist-folder="${esc(h.outDir)}">${esc(t('history.openFolder'))}</button></div>` : ''}
  </div>`;
}

async function loadHistory() {
  const r = await api.invoke('history-list');
  if (!r.ok) return;
  state.history = r.data || [];
  if (state.historyItem) {
    const found = state.history.find((x) => x.id === state.historyItem.id);
    if (found) {
      state.historyItem = found;
      if (state.view === 'history') renderHistoryDetail(found);
    } else if (state.view === 'history') {
      newTask(state.tool);
      return;
    }
  }
  renderHistory();
}

function closePicker() {
  $('#toolPickerModal').hidden = true;
}

let pickerMode = 'new';
function syncPickerText() {
  const tt = $('#pickerTitle'), ss = $('#pickerSub');
  if (tt) tt.textContent = state.t(pickerMode === 'switch' ? 'picker.switchTitle' : 'picker.title');
  if (ss) ss.textContent = state.t(pickerMode === 'switch' ? 'picker.switchSub' : 'picker.sub');
}

function openPicker(mode = 'new') {
  pickerMode = mode;
  syncPickerText();
  $('#toolPickerModal').hidden = false;
}

function newTask(tool) {
  if (state.running) { toast(state.t('run.working')); return; }
  if (!TOOLS[tool]) return;
  if (htmlEditor) htmlEditor.close();
  closePicker();
  $('#settingsPage').hidden = true;
  $('.topbar').hidden = false;
  state.view = 'new';
  state.historyItem = null;
  state.tool = tool;
  $('#newTaskWorkspace').hidden = false;
  $('#historyDetail').hidden = true;
  $('#htmlEditor').hidden = true;
  $('#outbox').hidden = false;
  renderTool();
  $('#newTaskWorkspace').scrollTop = 0;
  renderHistory();
}

async function openHistoryItem(id) {
  const h = state.history.find((x) => x.id === id);
  if (!h) return;
  if (state.running) { toast(state.t('run.working')); return; }
  if (h.tool === 'html-edit' && Array.isArray(h.outputs) && h.outputs[0]) {
    state.view = 'editor';
    state.historyItem = h;
    state.tool = 'html-edit';
    state.files = [h.outputs[0]];
    $('#settingsPage').hidden = true;
    $('.topbar').hidden = false;
    renderTool({ keepFiles: true });
    const ok = await htmlEditor.open(h.outputs[0]);
    if (ok) { renderHistory(); return; }
  }
  if (htmlEditor) htmlEditor.close();
  state.view = 'history';
  state.historyItem = h;
  $('#settingsPage').hidden = true;
  $('.topbar').hidden = false;
  state.tool = TOOLS[h.tool] ? h.tool : state.tool;
  state.files = [];
  clearOutputsUI();
  renderTool({ keepFiles: true });
  $('#newTaskWorkspace').hidden = true;
  $('#historyDetail').hidden = true;
  $('#htmlEditor').hidden = true;
  $('#outbox').hidden = true;
  $('#historyDetail').hidden = false;
  renderHistoryDetail(h);
  renderHistory();
  $('#historyDetail').scrollTop = 0;
}

async function openPath(target, mode) {
  if (!target) return;
  const r = await api.invoke('open-path', { target, mode });
  if (!r.ok) toast(formatError(r.error));
}

function renderSettingsState() {
  const s = state.settings;
  $('#selLang').value = ['system', 'zh-CN', 'en-US'].includes(s.lang) ? s.lang : 'system';
  $('#selTheme').value = ['system', 'light', 'dark'].includes(s.theme) ? s.theme : 'system';
  $('#setOutDir').value = s.outputDir || '';
  $('#setOutDir').title = s.outputDir || '';
  $('#aboutVersion').textContent = state.version || '—';
  $('#aboutName').textContent = state.t('app.name');
  $('#btnSetOutClear').hidden = !s.outputDir;
  const chkUsage = $('#chkUsage');
  if (chkUsage) {
    chkUsage.checked = s.usage !== false;
    chkUsage.disabled = !!state.usageLocked;
    const lockHint = $('#usageLockedHint');
    if (lockHint) lockHint.hidden = !state.usageLocked;
  }
  updateOutbox();
}

function renderUpdateBox() {
  const box = $('#updateBox');
  const r = state.lastUpdate;
  if (!r) { box.hidden = true; box.innerHTML = ''; return; }
  const t = state.t;
  box.hidden = false;
  if (!r.ok) {
    box.innerHTML = `<div>${esc(t('about.failed'))}</div>`;
    return;
  }
  if (!r.newer) {
    box.innerHTML = `<div>${esc(t('about.latestWith', { v: r.latest }))}</div>`;
    return;
  }
  const notes = state.lang === 'en-US' ? (r.notesEn || r.notes || '') : (r.notes || '');
  box.innerHTML = `<div><strong>${esc(t('about.available', { v: r.latest }))}</strong></div>
    ${notes ? `<pre>${esc(notes)}</pre>` : ''}
    <div class="update-actions">
      <button class="btn primary small" data-open-url="${esc(r.pageUrl)}">${esc(t('about.download'))}</button>
    </div>`;
}

async function saveSettings(patch) {
  const r = await api.invoke('save-settings', { patch });
  if (!r.ok) { toast(formatError(r.error)); return false; }
  state.settings = { ...state.settings, ...r.data };
  renderSettingsState();
  return true;
}

function bindEvents() {
  // New task picker / tool list
  $('#btnNewTask').addEventListener('click', () => openPicker('new'));
  $('#btnSwitchTool').addEventListener('click', () => openPicker('switch'));
  $('#btnClosePicker').addEventListener('click', closePicker);
  $('#toolPickerModal').addEventListener('click', (e) => { if (e.target === $('#toolPickerModal')) closePicker(); });
  $('#toolsNav').addEventListener('click', (e) => {
    const b = e.target.closest('.tool-btn');
    if (!b || state.running) return;
    newTask(b.dataset.tool);
  });
  // Drop zone
  $('#btnPick').addEventListener('click', pickFiles);
  $('#btnPickFolder').addEventListener('click', pickFolder);
  $('#btnAdd').addEventListener('click', pickFiles);
  $('#btnClearFiles').addEventListener('click', () => {
    if (state.running) return;
    state.files = [];
    clearOutputsUI();
    renderFiles();
  });
  $('#fileList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn || state.running) return;
    const li = btn.closest('.file-item');
    const idx = Number(li && li.dataset.idx);
    if (!Number.isInteger(idx)) return;
    const act = btn.dataset.act;
    if (act === 'remove') state.files.splice(idx, 1);
    if (act === 'up' && idx > 0) [state.files[idx - 1], state.files[idx]] = [state.files[idx], state.files[idx - 1]];
    if (act === 'down' && idx < state.files.length - 1) [state.files[idx + 1], state.files[idx]] = [state.files[idx], state.files[idx + 1]];
    clearOutputsUI();
    renderFiles();
  });

  // Global drag and drop
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    dragDepth += 1;
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragover', (e) => {
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.dataTransfer) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop', async (e) => {
    if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    if (state.running) return;
    const paths = [];
    for (const f of Array.from(e.dataTransfer.files)) {
      try {
        const p = api.pathForFile(f);
        if (p) paths.push(p);
      } catch {}
    }
    if (paths.length) await addPaths(paths);
  });

  // Paste files or screenshots (⌘V / Ctrl+V). The main process intercepts the
  // shortcut (Chromium does not fire paste on non-editable documents) and reads
  // Finder file URLs / clipboard images.
  async function pasteFromClipboard() {
    if (state.running) return;
    const r = await api.invoke('import-clipboard');
    if (r && r.ok && Array.isArray(r.data) && r.data.length) await addPaths(r.data);
  }
  if (api.onPasteClipboard) api.onPasteClipboard(() => { pasteFromClipboard(); });
  window.addEventListener('paste', async (e) => {
    if (state.running) return;
    const dt = e.clipboardData;
    if (!dt) return;
    if (Array.from(dt.files || []).length || Array.from(dt.items || []).some((it) => it.type && it.type.startsWith('image/'))) {
      e.preventDefault();
      await pasteFromClipboard();
    }
  });

  $('#btnPaste').addEventListener('click', () => { pasteFromClipboard(); });

  // Options changes
  $('#optionsPanel').addEventListener('input', (e) => {
    const el = e.target.closest('[data-opt]');
    if (!el) return;
    const k = el.dataset.opt;
    curOpts()[k] = el.type === 'checkbox' ? el.checked : el.value;
  });
  $('#optionsPanel').addEventListener('change', (e) => {
    const el = e.target.closest('[data-opt]');
    if (!el) return;
    const k = el.dataset.opt;
    curOpts()[k] = el.type === 'checkbox' ? el.checked : el.value;
    if (k === 'mode') syncOptionVisibility();
    if (k === 'wordMode') { const n = $('#optionsPanel .opt-note'); if (n) n.textContent = state.t(el.value === 'editable' ? 'opt.wordNote.editable' : 'opt.wordNote.layout'); }
  });

  // Output dir
  $('#btnOutChange').addEventListener('click', async () => {
    const r = await api.invoke('choose-out-dir', { current: state.settings.outputDir || '' });
    if (!r.ok) { toast(formatError(r.error)); return; }
    if (!r.data) return;
    await saveSettings({ outputDir: r.data });
  });
  $('#outPath').style.cursor = 'pointer';
  $('#outPath').title = state.t('out.label');
  $('#outPath').addEventListener('click', () => $('#btnOutChange').click());
  $('#btnOutReset').addEventListener('click', async () => { await saveSettings({ outputDir: '' }); });

  // Run
  $('#btnRun').addEventListener('click', runTool);

  // Result actions
  $('#resultBox').addEventListener('click', (e) => {
    const b = e.target.closest('[data-open], [data-reveal]');
    if (!b) return;
    if (b.dataset.open) openPath(b.dataset.open, 'open');
    else openPath(b.dataset.reveal, 'reveal');
  });

  // Settings page (main-area page, not a modal)
  const openSettings = () => {
    if (!$('#toolPickerModal').hidden) closePicker();
    $('.app').classList.add('settings-open');
    renderSettingsState();
    state.lastUpdate = null;
    renderUpdateBox();
    $('#settingsPage').hidden = false;
    $('.topbar').hidden = true;
    $('#newTaskWorkspace').hidden = true;
    $('#historyDetail').hidden = true;
    $('#htmlEditor').hidden = true;
    $$('.settings-tab').forEach((b) => b.classList.toggle('on', b.dataset.stab === 'general'));
    $$('[data-spane]').forEach((el) => { el.hidden = el.dataset.spane !== 'general'; });
  };
  const closeSettings = () => {
    $('.app').classList.remove('settings-open');
    $('#settingsPage').hidden = true;
    $('.topbar').hidden = false;
    if (htmlEditor && htmlEditor.sourcePath) {
      $('#htmlEditor').hidden = false;
      $('#newTaskWorkspace').hidden = true;
      $('#historyDetail').hidden = true;
      $('#outbox').hidden = true;
    } else if (state.view === 'history' && state.historyItem) {
      $('#newTaskWorkspace').hidden = true;
      $('#historyDetail').hidden = false;
      $('#outbox').hidden = true;
    } else {
      $('#newTaskWorkspace').hidden = false;
      $('#historyDetail').hidden = true;
      $('#outbox').hidden = curMeta().kind === 'html';
    }
  };
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnSettingsBack').addEventListener('click', closeSettings);
  $$('.settings-tab').forEach((b) => b.addEventListener('click', () => {
    const tab = b.dataset.stab;
    $$('.settings-tab').forEach((x) => x.classList.toggle('on', x === b));
    $$('[data-spane]').forEach((el) => { el.hidden = el.dataset.spane !== tab; });
  }));

  $('#selLang').addEventListener('change', async (e) => {
    const lang = e.target.value;
    if (await saveSettings({ lang })) applyLang();
  });
  $('#selTheme').addEventListener('change', async (e) => {
    const theme = e.target.value;
    if (await saveSettings({ theme })) applyTheme();
  });
  $('#btnSetOutDir').addEventListener('click', async () => {
    const r = await api.invoke('choose-out-dir', { current: state.settings.outputDir || '' });
    if (!r.ok) { toast(formatError(r.error)); return; }
    if (!r.data) return;
    await saveSettings({ outputDir: r.data });
    const box = $('#updateBox');
    if (box) box.hidden = box.hidden;
  });
  $('#btnSetOutClear').addEventListener('click', async () => { await saveSettings({ outputDir: '' }); });
  $('#chkUsage').addEventListener('change', async (e) => {
    const want = !!e.target.checked;
    const ok = await saveSettings({ usage: want });
    if (!ok) { e.target.checked = !want; return; }
    toast(state.t(want ? 'about.usageOn' : 'about.usageOff'));
  });

  // Check update
  $('#btnCheckUpdate').addEventListener('click', async () => {
    const btn = $('#btnCheckUpdate');
    btn.disabled = true;
    btn.textContent = state.t('about.checking');
    try {
      const r = await api.invoke('check-update');
      if (!r.ok) state.lastUpdate = { ok: false };
      else state.lastUpdate = r.data;
      renderUpdateBox();
    } catch {
      state.lastUpdate = { ok: false };
      renderUpdateBox();
    } finally {
      btn.disabled = false;
      btn.textContent = state.t('about.check');
    }
  });
  $('#updateBox').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-open-url]');
    if (!b) return;
    const r = await api.invoke('open-url', { url: b.dataset.openUrl });
    if (!r.ok) toast(formatError(r.error));
  });
  $('#btnOfficial').addEventListener('click', async () => {
    const r = await api.invoke('open-url', { url: 'https://www.jianqingteng.com/qingtengfang/app/zhijian?c=zhijian' });
    if (!r.ok) toast(formatError(r.error));
  });
  $('#btnFeedback').addEventListener('click', async () => {
    const r = await api.invoke('open-url', { url: 'https://www.jianqingteng.com/qingtengfang/feedback?c=zhijian' });
    if (!r.ok) toast(formatError(r.error));
  });

  // History (always visible left sidebar)
  $('#historySearch').addEventListener('input', (e) => {
    state.historyQuery = e.target.value || '';
    renderHistory();
  });
  $('#btnClearHistory').addEventListener('click', async () => {
    if (!state.history.length) return;
    if (!window.confirm(state.t('history.clearConfirm'))) return;
    const r = await api.invoke('history-clear');
    if (!r.ok) { toast(formatError(r.error)); return; }
    state.history = [];
    state.historyItem = null;
    if (state.view === 'history') newTask(state.tool);
    else renderHistory();
  });
  $('#historyBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-hist-id]');
    if (b) openHistoryItem(b.dataset.histId);
  });
  $('#historyDetail').addEventListener('click', (e) => {
    const b = e.target.closest('#btnHistoryNew, [data-hist-open], [data-hist-reveal], [data-hist-folder]');
    if (!b) return;
    if (b.id === 'btnHistoryNew') { newTask(state.historyItem ? state.historyItem.tool : state.tool); return; }
    if (b.dataset.histOpen) openPath(b.dataset.histOpen, 'open');
    else if (b.dataset.histReveal) openPath(b.dataset.histReveal, 'reveal');
    else if (b.dataset.histFolder) openPath(b.dataset.histFolder, 'open');
  });
  // Escape closes modals
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#settingsPage').hidden) closeSettings();
      if (!$('#toolPickerModal').hidden) closePicker();
    }
  });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if ((state.settings.theme || 'system') === 'system') applyTheme();
  });
}

async function boot() {
  bindEvents();
  try {
    const r = await api.invoke('state');
    if (r.ok) {
      state.version = r.data.version;
      state.platform = r.data.platform;
      state.isMac = !!r.data.isMac;
      state.usageLocked = !!r.data.usageLocked;
      state.settings = { ...state.settings, ...(r.data.settings || {}) };
      document.body.classList.toggle('is-mac', state.isMac);
    }
  } catch {}
  htmlEditor = createHtmlEditor({
    invoke: (action, payload) => api.invoke(action, payload),
    getT: () => state.t,
    toast,
    onOpen: (source) => {
      state.view = 'editor';
      state.files = [source];
      $('#newTaskWorkspace').hidden = true;
      $('#historyDetail').hidden = true;
      $('#outbox').hidden = true;
      $('#htmlEditor').hidden = false;
    },
    onSaved: () => { loadHistory(); },
  });
  applyTheme();
  state.lang = resolveLang(state.settings.lang);
  state.t = makeT(state.lang);
  document.documentElement.lang = state.lang === 'en-US' ? 'en' : 'zh-CN';
  applyStaticI18n();
  renderTool();
  renderSettingsState();
  await loadHistory();
  api.onProgress(handleProgress);
}

boot();
