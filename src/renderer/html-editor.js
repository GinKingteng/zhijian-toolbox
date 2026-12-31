// 指间轻转 · 编辑网页（全屏专注的静态快照编辑器）
// 导出模块：mount(root, opts) / drafts() / draftInfo() / clearDrafts()
// 所有页面状态通过覆盖层实现；不改写/不注入脚本到导出的 HTML（保留原网页互动时原脚本照旧）。
import { buildInteractiveDoc, sanitizeInteractiveCapture, IA_KEY } from './html-interactive.js';

const MAX_STACK = 120;
const MAX_LOG = 200;
const LOG_KEY = 'zj.html.log.v2';
const DRAFT_INDEX = 'zj.htmlDrafts.v2';
const DRAFT_PREFIX = 'zj.htmlDraft.v2::';
const BASE_W = { desktop: 1280, tablet: 768, mobile: 375 };
const SNAP = 8;
const PLACEHOLDER_IMG = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#e5e7eb"/><text x="160" y="108" text-anchor="middle" font-family="sans-serif" font-size="16" fill="#6b7280">image</text></svg>');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = {
  get(key, fallback) { try { const raw = localStorage.getItem(key); return raw == null ? fallback : JSON.parse(raw); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; } },
  del(key) { try { localStorage.removeItem(key); } catch { /* ignore */ } },
};
const EXPORT_PREFS_KEY = 'zj.htmlEditor.exportPrefs.v1';
const PNG_MAX_HEIGHT = 30000;
const PDF_PAGE_SIZES = ['A4', 'A3', 'Letter'];
function normPdfPageSize(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (s === 'a3') return 'A3';
  if (s === 'letter') return 'Letter';
  return 'A4';
}
function readExportPrefs() {
  const raw = LS.get(EXPORT_PREFS_KEY, null);
  const o = (raw && typeof raw === 'object') ? raw : {};
  return { pdfPageSize: normPdfPageSize(o.pdfPageSize), pdfLandscape: o.pdfLandscape === true };
}
let _seq = 0;
function idSeq() { _seq += 1; return 'e' + Date.now().toString(36) + _seq.toString(36); }
function fmtClock(ts) { try { const d = new Date(ts); const p = (n) => String(n).padStart(2, '0'); return p(d.getHours()) + ':' + p(d.getMinutes()); } catch { return ''; } }
function pad2(n) { return String(n).padStart(2, '0'); }

/* ---------- 草稿存储（localStorage） ---------- */
function readIndex() { return LS.get(DRAFT_INDEX, {}) || {}; }
function readDraft(path) { return LS.get(DRAFT_PREFIX + path, null); }
function storeDraft(path, name, html, captured) {
  const t = Date.now();
  if (!LS.set(DRAFT_PREFIX + path, { path, name, html, savedAt: t, captured: !!captured })) return 0;
  const idx = readIndex();
  idx[path] = { path, name, savedAt: t, size: String(html || '').length };
  if (!LS.set(DRAFT_INDEX, idx)) return 0;
  return t;
}
export function drafts() {
  const idx = readIndex();
  return Object.values(idx).sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}
export function draftInfo() {
  const list = drafts();
  return list.length ? { name: list[0].name, path: list[0].path, savedAt: list[0].savedAt } : null;
}
export function clearDrafts() {
  const idx = readIndex();
  for (const k of Object.keys(idx)) LS.del(DRAFT_PREFIX + k);
  LS.del(DRAFT_INDEX);
}

/* ---------- 主题（只换配色、字体与按钮） ---------- */
const THEMES = {
  fresh: { primary: '#0f9d9a', secondary: '#0e7490', bg: '#f5fbfa', text: '#14343a', onPrimary: '#ffffff', line: '#cfe8e6', radius: '10px', font: '-apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif' },
  warm: { primary: '#e8743b', secondary: '#c2410c', bg: '#fffaf4', text: '#3a2a1c', onPrimary: '#ffffff', line: '#f3ddc9', radius: '12px', font: '-apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif' },
  biz: { primary: '#2563eb', secondary: '#1d4ed8', bg: '#f6f8fe', text: '#1c2740', onPrimary: '#ffffff', line: '#d5defa', radius: '8px', font: '-apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif' },
  forest: { primary: '#2f8f5b', secondary: '#166534', bg: '#f4faf5', text: '#173327', onPrimary: '#ffffff', line: '#cbe6d4', radius: '10px', font: '-apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif' },
  ink: { primary: '#2b2b2b', secondary: '#4b5563', bg: '#ffffff', text: '#1a1a1a', onPrimary: '#ffffff', line: '#e3e3e3', radius: '4px', font: 'Georgia, "Songti SC", "SimSun", serif' },
  gray: { primary: '#6b7280', secondary: '#4b5563', bg: '#f7f7f8', text: '#2b2d31', onPrimary: '#ffffff', line: '#e1e2e6', radius: '6px', font: '-apple-system, "PingFang SC", "Microsoft YaHei", system-ui, sans-serif' },
};
const THEME_KEYS = ['fresh', 'warm', 'biz', 'forest', 'ink', 'gray'];
const FONTS = {
  system: '',
  sans: '"PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif',
  serif: '"Songti SC", "SimSun", Georgia, serif',
  round: 'ui-rounded, "Yuanti SC", "Hiragino Maru Gothic ProN", "Quicksand", sans-serif',
  mono: 'ui-monospace, Menlo, Consolas, "Courier New", monospace',
};
const SYS_FONTS = new Set(['-apple-system', 'blinkmacsystemfont', 'system-ui', 'segoe ui', 'pingfang sc', 'microsoft yahei', 'hiragino sans gb', 'helvetica neue', 'helvetica', 'arial', 'sans-serif', 'serif', 'georgia', 'songti sc', 'simsun', 'times new roman', 'courier new', 'monospace', 'ui-monospace', 'menlo', 'consolas', 'ui-rounded', 'yuanti sc', 'quicksand', 'inherit', 'initial', 'math', 'emoji', 'fangsong', 'kaiti sc', 'stsong', 'noto sans sc', 'noto serif sc', 'dengxian', 'simhei', 'tahoma', 'verdana', 'calibri', 'cambria', 'garamond', 'palatino', 'futura', 'candara', 'optima', 'segoe ui symbol', 'apple color emoji', 'segoe ui emoji', 'noto color emoji']);

/* ---------- 右侧属性面板的字段描述 ---------- */
function shadowValue(name) {
  if (name === 'small') return '0 1px 3px rgba(0,0,0,.12)';
  if (name === 'medium') return '0 6px 18px rgba(0,0,0,.14)';
  if (name === 'large') return '0 16px 40px rgba(0,0,0,.2)';
  return '';
}
function shadowName(v) {
  if (!v || v === 'none') return 'none';
  if (v === shadowValue('small')) return 'small';
  if (v === shadowValue('medium')) return 'medium';
  if (v === shadowValue('large')) return 'large';
  return 'custom';
}

export function mount(root, opts) {
  const cfg = opts || {};
  const t = typeof cfg.t === 'function' ? cfg.t : (k) => k;
  const rawInvoke = typeof cfg.invoke === 'function' ? cfg.invoke : (action, payload) => {
    const z = window.zhijian;
    if (z && typeof z.invoke === 'function') return z.invoke(action, payload);
    return Promise.resolve({ ok: false, error: { message: 'unavailable' } });
  };
  // 统一成 { ok, data } | { ok:false, error } 形状：既接受 app.js 里已解包的 invoke，
  // 也接受直接返回信封（{ok,data}）的实现。
  async function put(action, payload) {
    try {
      const r = await rawInvoke(action, payload);
      if (r && typeof r === 'object' && r.ok === true && Object.prototype.hasOwnProperty.call(r, 'data')) return { ok: true, data: r.data };
      if (r && typeof r === 'object' && r.ok === false) return r;
      return { ok: true, data: r };
    } catch (err) {
      return { ok: false, error: { code: (err && err.code) || 'GENERIC', message: (err && err.message) || String(err), detail: err && err.detail } };
    }
  }
  const toast = typeof cfg.toast === 'function' ? cfg.toast : () => {};
  const confirmBox = async (title, body, confirmText, danger) => {
    if (typeof cfg.confirm !== 'function') return true;
    try { return await cfg.confirm({ title: title || '', body: body || '', confirmText: confirmText || t('he.closeConfirm') || 'OK', danger: !!danger }); } catch { return false; }
  };
  const lang = () => (typeof cfg.lang === 'function' ? cfg.lang() : 'zh-CN') || 'zh-CN';
  void lang;

  /* ---------- 状态 ---------- */
  const savedExportPrefs = readExportPrefs();
  const S = {
    path: cfg.path || '', sourcePath: cfg.path || '', entryPath: '', name: '', dir: '', scriptHeavy: false,
    // 原始载入文本（进入互动浏览时运行它；有编辑时用当前编辑快照 serialize('edit')）。
    sourceHtml: '',
    // 互动浏览：在隔离 iframe 里运行原网页脚本，点开隐藏页面/弹窗后再抓取当前画面进入编辑。
    interactive: false, iaToken: '', iaEntries: [], iaPath: [], iaReady: false, iaAllowExternal: false,
    iaEditBefore: '', iaCaptureWait: null, iaTimer: 0, iaCapturing: false,
    interactiveCaptured: false,
    baseUrl: cfg.baseUrl || '',
    // 从网址打开 / 新建网页时，页面内容由主进程直接给出，不落盘，也不走 html-load。
    pendingHtml: typeof cfg.html === 'string' ? cfg.html : '',
    initName: typeof cfg.name === 'string' ? cfg.name : '',
    doc: null, win: null, theme: 'fresh',
    stack: [], idx: -1,
    log: LS.get(LOG_KEY, []) || [],
    sel: [], hoverId: null,
    scale: 1, device: 'desktop', zoomMode: 'fit',
    preview: false, respMode: false,
    editing: null, // {el, range, beforeHtml}
    clipboard: null, styleClip: null,
    savedAt: 0, dirty: false, saveTimer: 0, saveTick: 0,
    busy: false, sheet: null, findbarOpen: false,
    find: { q: '', replace: '', cs: false, whole: false, marks: [], cur: 0 },
    ignored: new Set(), issues: [],
    orig: new Map(),
    logPreview: null,
    drag: null,
    guides: [],
    treeFilter: '',
    destroyed: false,
    exportFormat: 'folder', exportMode: 'keep', lastExportPath: '',
    exportPdfPage: savedExportPrefs.pdfPageSize, exportPdfLandscape: savedExportPrefs.pdfLandscape,
  };

  /* ---------- 外壳 ---------- */
  root.innerHTML = '';
  root.hidden = false;
  const shell = document.createElement('div');
  shell.className = 'he-shell he-dev-desktop';
  shell.id = 'htmlEditorShell';
  shell.innerHTML = [
    '<header class="he-top" id="heTop">',
    // 第一层：标题行常驻（应用名 · 文件名 + 自动保存状态）。Mac 红黄绿按钮 / Windows 窗口按钮只占这一行。
    '  <div class="he-titlebar" id="heTitlebar">',
    '    <button type="button" class="he-btn he-icon-btn he-back-btn" id="heBack" data-testid="he-back" title="' + esc(t('he.backWorkbench')) + '" aria-label="' + esc(t('he.backWorkbench')) + '">←<span class="he-back-label">' + esc(t('he.backWorkbench')) + '</span></button>',
    '    <div class="he-title-group">',
    '      <span class="he-app-name">' + esc(t('app.name')) + '</span>',
    '      <span class="he-title-sep" aria-hidden="true">·</span>',
    '      <span class="he-file-name" id="heFileName" data-testid="he-file-name"></span>',
    '    </div>',
    '    <span class="he-autosave" id="heAutoSave" data-testid="he-autosave" role="status"></span>',
    '  </div>',
    // 第二层：工具行；窗口窄时只在这一层内换行，标题行始终完整。
    '  <div class="he-toolsbar" id="heToolsbar">',
    '    <div class="he-top-left">',
    '      <button type="button" class="he-btn" id="heOpenBtn" data-testid="he-open-btn" title="' + esc(t('he.openFile')) + '">' + esc(t('he.openFile')) + '</button>',
    '      <button type="button" class="he-btn" id="heSaveDraft" data-testid="he-save-draft" title="' + esc(t('he.saveDraft')) + '">' + esc(t('he.saveDraft')) + '</button>',
    '      <button type="button" class="he-btn he-mm-btn" id="heMM" data-testid="he-menu-main" title="' + esc(t('menu.label')) + '" aria-label="' + esc(t('menu.label')) + '">☰</button>',
    '    </div>',
    '    <div class="he-devices" role="group" aria-label="' + esc(t('he.deviceLabel')) + '">',
    '      <button type="button" class="he-btn he-dev" data-device="desktop" id="heDevDesktop" data-testid="he-device-desktop">' + esc(t('he.device.desktop')) + '</button>',
    '      <button type="button" class="he-btn he-dev" data-device="tablet" id="heDevTablet" data-testid="he-device-tablet">' + esc(t('he.device.tablet')) + '</button>',
    '      <button type="button" class="he-btn he-dev" data-device="mobile" id="heDevMobile" data-testid="he-device-mobile">' + esc(t('he.device.mobile')) + '</button>',
    '    </div>',
    '    <span class="he-tools-gap"></span>',
    '    <div class="he-top-right">',
    '      <button type="button" class="he-btn he-icon-btn" id="heUndo" data-testid="he-undo" title="' + esc(t('he.undo')) + '" aria-label="' + esc(t('he.undo')) + '">↶</button>',
    '      <button type="button" class="he-btn he-icon-btn" id="heRedo" data-testid="he-redo" title="' + esc(t('he.redo')) + '" aria-label="' + esc(t('he.redo')) + '">↷</button>',
    '      <button type="button" class="he-btn" id="heFindBtn" data-testid="he-find-btn">' + esc(t('he.find')) + '</button>',
    '      <button type="button" class="he-btn" id="heCheckBtn" data-testid="he-check-btn">' + esc(t('he.checkTitle')) + ' <span class="he-badge" id="heCheckBadge" data-testid="he-check-badge" hidden></span></button>',
    '      <button type="button" class="he-btn" id="heLogBtn" data-testid="he-log-btn">' + esc(t('he.logTitle')) + '</button>',
    '      <button type="button" class="he-btn" id="heRestoreBtn" data-testid="he-restore-btn" title="' + esc(t('he.resetElem')) + '">' + esc(t('he.resetElem')) + '</button>',
    '      <button type="button" class="he-btn he-icon-btn" id="heHelpBtn" data-testid="he-help-btn" title="' + esc(t('he.shortcuts')) + '" aria-label="' + esc(t('he.shortcuts')) + '">?</button>',
    '      <button type="button" class="he-btn" id="heInteractBtn" data-testid="he-interact-btn" aria-pressed="false">' + esc(t('he.interactive')) + '</button>',
    '      <button type="button" class="he-btn he-primary" id="heExportBtn" data-testid="he-export-btn">' + esc(t('he.exportTitle')) + '…</button>',
    '    </div>',
    '  </div>',
    '</header>',
    '<div class="he-banner" id="heBanner" hidden></div>',
    '<div class="he-main">',
    '  <main class="he-center" id="heCenter">',
    '    <div class="he-toolbar" id="heToolbar">',
    '      <button type="button" class="he-btn he-primary" id="heAddBtn" data-testid="he-add-btn">＋ ' + esc(t('he.add')) + '</button>',
    '      <button type="button" class="he-btn" id="heTplBtn" data-testid="he-tpl-btn">' + esc(t('he.template')) + '</button>',
    '      <button type="button" class="he-btn" id="heThemeBtn" data-testid="he-theme-btn">' + esc(t('he.theme')) + '</button>',
    '      <button type="button" class="he-btn" id="heTableBtn" data-testid="he-table-btn">' + esc(t('he.table')) + '</button>',
    '      <button type="button" class="he-btn" id="hePageBtn" data-testid="he-page-btn">' + esc(t('he.pageSettings')) + '</button>',
    '      <span class="he-toolbar-gap"></span>',
    '      <label class="he-inline-check"><input type="checkbox" id="heGridChk"> ' + esc(t('he.grid')) + '</label>',
    '      <label class="he-inline-check"><input type="checkbox" id="heSnapChk" checked> ' + esc(t('he.snapOn')) + '</label>',
    '      <span class="he-toolbar-gap"></span>',
    '      <button type="button" class="he-btn" id="heRespBtn" data-testid="he-resp-btn" hidden>' + esc(t('he.respMode')) + '</button>',
    '      <button type="button" class="he-btn" id="heRespResetBtn" data-testid="he-resp-reset" hidden>' + esc(t('he.respReset')) + '</button>',
    '      <select id="heZoomSel" class="he-select" aria-label="' + esc(t('he.pageZoom', { z: 100 })) + '">',
    '        <option value="fit">' + esc(t('he.fit')) + '</option><option value="50">50%</option><option value="75">75%</option><option value="100">100%</option><option value="125">125%</option><option value="150">150%</option></select>',
    '      <button type="button" class="he-btn" id="hePreviewBtn" data-testid="he-preview-btn">' + esc(t('he.preview')) + '</button>',
    '    </div>',
    '    <div class="he-banner he-resp-banner" id="heRespBanner" hidden></div>',
    '    <div class="he-banner he-preview-banner" id="hePreviewBanner" hidden>' + esc(t('he.previewHint')) + '</div>',
    '    <div class="he-iabar" id="heIABar" data-testid="he-iabar" hidden>',
    '      <div class="he-ia-row"><span class="he-ia-title">' + esc(t('he.iaTitle')) + '</span><span class="he-ia-path" id="heIAPath" data-testid="he-ia-path"></span><span class="he-grow"></span>',
    '        <label class="he-inline-check"><input type="checkbox" id="heIAExternal" data-testid="he-ia-external"> ' + esc(t('he.iaAllowExternal')) + '</label>',
    '        <button type="button" class="he-btn" id="heIAReset" data-testid="he-ia-reset">' + esc(t('he.iaReset')) + '</button>',
    '        <button type="button" class="he-btn" id="heIAExit" data-testid="he-ia-exit">' + esc(t('he.iaExit')) + '</button>',
    '        <button type="button" class="he-btn he-primary" id="heIACapture" data-testid="he-ia-capture">' + esc(t('he.iaCapture')) + '</button></div>',
    '      <div class="he-ia-hint">' + esc(t('he.iaHint')) + '</div>',
    '      <div class="he-ia-entries" id="heIAEntries" data-testid="he-ia-entries"></div>',
    '    </div>',
    '    <div class="he-canvas" id="heCanvas">',
    '    <div class="he-stage" id="heStage">',
    '      <div class="he-stage-empty" id="heStageEmpty" hidden>' + esc(t('he.canvasEmpty')) + '</div>',
    '      <div class="he-stage-inner" id="heStageInner" data-testid="he-stage">',
    '        <iframe id="heFrame" class="he-frame" title="' + esc(t('he.preview')) + '" sandbox="allow-same-origin"></iframe>',
    '        <div class="he-overlay" id="heOverlay" aria-hidden="true"></div>',
    '        <div class="he-drop-hint" id="heDropHint" hidden>' + esc(t('he.dragDropHere')) + '</div>',
    '      </div>',
    '    </div>',
    '    <div class="he-floats" id="heFloats">',
    '      <div class="he-selbar" id="heSelBar" data-testid="he-selbar" hidden></div>',
    '      <div class="he-textbar" id="heTextBar" data-testid="he-textbar" hidden></div>',
    '      <div class="he-menu he-ctx" id="heCtx" data-testid="he-ctx" hidden role="menu"></div>',
    '      <div class="he-findbar" id="heFindBar" data-testid="he-findbar" hidden></div>',
    '      <div class="he-busy" id="heBusy" hidden><span class="he-spin"></span><span>' + esc(t('he.exportWorking')) + '</span></div>',
    '    </div>',
    '    </div>',
    '    <div class="he-statusbar"><span id="heStatusWidth"></span><span id="heStatusZoom"></span><span id="heStatusMod"></span><span class="he-status-hint" id="heTextHint" hidden>' + esc(t('he.textEditHint')) + '</span><span class="he-status-grow"></span><span id="heStatusDirty"></span></div>',
    '  </main>',
    '  <aside class="he-right" id="heRight" aria-label="' + esc(t('he.panelProps')) + '"><div class="he-panel" id="hePanel" data-testid="he-panel"></div></aside>',
    '</div>',
    '<div class="he-sheet-mask" id="heSheetMask" hidden><div class="he-sheet" id="heSheet" role="dialog" aria-modal="true" tabindex="-1" aria-labelledby="heSheetTitle"><div class="he-sheet-head"><h2 id="heSheetTitle"></h2><button type="button" class="he-btn he-icon-btn" id="heSheetClose" aria-label="' + esc(t('he.exportCancel')) + '">×</button></div><div class="he-sheet-body" id="heSheetBody"></div></div></div>',
  ].join('\n');
  root.appendChild(shell);

  const $ = (sel) => root.querySelector(sel);
  const $$ = (sel) => Array.from(root.querySelectorAll(sel));
  const E = {
    shell, top: $('#heTop'), canvas: $('#heCanvas'), frame: $('#heFrame'), overlay: $('#heOverlay'), stage: $('#heStage'), inner: $('#heStageInner'), stageEmpty: $('#heStageEmpty'),
    right: $('#heRight'), center: $('#heCenter'),
    name: $('#heFileName'), autosave: $('#heAutoSave'), banner: $('#heBanner'), respBanner: $('#heRespBanner'), previewBanner: $('#hePreviewBanner'),
    tree: null, treeSearch: null, treeCount: null, pageNote: null,
    selBar: $('#heSelBar'), textBar: $('#heTextBar'), ctx: $('#heCtx'), findBar: $('#heFindBar'), busy: $('#heBusy'),
    panel: $('#hePanel'), sheetMask: $('#heSheetMask'), sheet: $('#heSheet'), sheetTitle: $('#heSheetTitle'), sheetBody: $('#heSheetBody'),
    statusW: $('#heStatusWidth'), statusZ: $('#heStatusZoom'), statusM: $('#heStatusMod'), dirty: $('#heStatusDirty'), textHint: $('#heTextHint'),
    undo: $('#heUndo'), redo: $('#heRedo'), checkBadge: $('#heCheckBadge'), checkBtn: $('#heCheckBtn'),
    zoomSel: $('#heZoomSel'), respBtn: $('#heRespBtn'), respReset: $('#heRespResetBtn'), gridChk: $('#heGridChk'), snapChk: $('#heSnapChk'),
    previewBtn: $('#hePreviewBtn'), tabTree: null, tabPages: null, dropHint: $('#heDropHint'),
    interactBtn: $('#heInteractBtn'), iaBar: $('#heIABar'), iaPath: $('#heIAPath'), iaEntries: $('#heIAEntries'),
    iaReset: $('#heIAReset'), iaCapture: $('#heIACapture'), iaExit: $('#heIAExit'), iaExternal: $('#heIAExternal'),
    mm: $('#heMM'), saveDraft: $('#heSaveDraft'), openBtn: $('#heOpenBtn'),
  };

  /* ---------- 工具 ---------- */
  function themeOf(key) { return THEMES[key] || THEMES.fresh; }
  function curTheme() { return themeOf(S.theme); }
  function elById(id) { if (!S.doc || !id) return null; try { return S.doc.querySelector('[data-zj-id="' + String(id).replace(/"/g, '\\"') + '"]'); } catch { return null; } }
  function ensureId(el) { if (!el) return ''; let id = el.getAttribute('data-zj-id'); if (!id) { id = idSeq(); el.setAttribute('data-zj-id', id); } return id; }
  function typeLabel(el) {
    const tag = (el.tagName || '').toLowerCase();
    const key = 'he.type.' + (['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'img', 'button', 'a', 'table', 'form', 'input', 'select', 'textarea', 'option', 'optgroup', 'label', 'summary', 'nav', 'header', 'footer', 'svg', 'text', 'tspan', 'hr', 'video', 'audio', 'source', 'iframe', 'section', 'div', 'article', 'main', 'aside', 'span', 'strong', 'em', 'small', 'mark', 'del', 'ins', 'blockquote', 'figure', 'figcaption', 'caption', 'pre', 'code', 'time'].includes(tag) ? tag : 'other');
    let s = t(key);
    if (s === key) { const o = t('he.type.other'); s = o === 'he.type.other' ? '内容区块' : o; }
    return s;
  }
  function snippetOf(el) {
    try { if (el.tagName === 'IMG') return el.getAttribute('alt') || ''; const s = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim(); return s.length > 18 ? s.slice(0, 18) + '…' : s; } catch { return ''; }
  }
  function elemName(el) { const sn = snippetOf(el); return sn ? t('he.elemName', { type: typeLabel(el), text: sn }) : t('he.elemNameNoText', { type: typeLabel(el) }); }
  function selElements() { return S.sel.filter((el) => el && el.isConnected && el.ownerDocument === S.doc); }
  function isLocked(el) { for (let n = el; n && n.nodeType === 1; n = n.parentElement) { if (n.hasAttribute('data-zj-lock')) return true; } return false; }
  function isGroupEl(el) { return el && el.getAttribute && el.getAttribute('data-zj-group') === '1'; }
  function isHiddenNow(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const h = n.getAttribute('data-zj-hide'); if (h && h.split(/\s+/).includes(S.device)) return true;
    }
    return false;
  }
  function deviceLabel(d) { return t('he.device.' + d); }
  const INLINE_EDIT_TAGS = new Set(['BR', 'SPAN', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'SMALL', 'SUP', 'SUB', 'A', 'MARK', 'FONT', 'CODE', 'LABEL', 'ABBR', 'CITE', 'Q', 'TIME', 'DEL', 'INS', 'KBD', 'SAMP', 'VAR', 'WBR']);
  const TEXT_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'CANVAS', 'IFRAME', 'TEXTAREA']);
  /** 收集元素内真正显示给读者看的文字段（每个文本节点一段），供右侧逐段修改，保留原有标签结构。 */
  function collectTextRuns(el) {
    const out = [];
    if (!el || !el.ownerDocument || !el.contains) return out;
    let walker;
    try { walker = el.ownerDocument.createTreeWalker(el, 4); } catch { return out; }
    let node;
    while ((node = walker.nextNode())) {
      const val = node.nodeValue || '';
      if (!val.replace(/[\s\u00a0]+/g, '')) continue;
      const host = node.parentElement;
      if (!host || !el.contains(host)) continue;
      let skip = false;
      for (let n = host; n && n.nodeType === 1; n = n.parentElement) {
        if (TEXT_SKIP_TAGS.has(n.tagName) || isLocked(n)) { skip = true; break; }
        if (n === el) break;
      }
      if (skip) continue;
      const svgRoot = host.closest ? host.closest('svg') : null;
      if (svgRoot && (svgRoot === el || el.contains(svgRoot))) {
        let svgTextOk = false;
        for (let n = host; n && n !== svgRoot; n = n.parentElement) {
          const nn = (n.tagName || '').toUpperCase();
          if (nn === 'TEXT' || nn === 'TSPAN' || nn === 'FOREIGNOBJECT') { svgTextOk = true; break; }
        }
        if (!svgTextOk) continue;
      }
      out.push({ node, host });
    }
    return out;
  }
  function hasTextEditTarget(el) {
    if (!el) return false;
    const tg = (el.tagName || '').toUpperCase();
    if (tg === 'IMG') return false;
    if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT') return true;
    if (canEditText(el)) return true;
    return collectTextRuns(el).length > 0;
  }
  function textRunLabel(run, rootEl) {
    const host = run.host;
    const tg = (host.tagName || '').toLowerCase();
    if (host === rootEl) {
      if (tg === 'a') return t('he.contentLinkText');
      if (tg === 'button' || rootEl.getAttribute('role') === 'button') return t('he.contentButtonText');
      return t('he.contentText');
    }
    const type = typeLabel(host);
    const sn = snippetOf(host);
    return sn ? type + ' · ' + sn : type;
  }
  function safeHtml(str) { return String(str == null ? '' : str); }

  /* ============================================================
   * 序列化 / 载入
   * ============================================================ */
  function dirToFileUrl(dir) {
    const d = String(dir || '').replace(/\\/g, '/');
    if (!d) return '';
    let out;
    try { out = encodeURI('file://' + (d.charAt(0) === '/' ? d : '/' + d)); } catch { out = 'file://' + d; }
    return out.endsWith('/') ? out : out + '/';
  }
  function resolveUrl(baseDir, val) {
    if (!val) return val;
    const v = String(val).trim();
    if (!v || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|data:|mailto:|tel:|javascript:)/i.test(v)) return val;
    const base = dirToFileUrl(baseDir);
    if (!base) return val;
    try { return new URL(v.replace(/^\.\//, ''), base).href; } catch { return val; }
  }
  function relativizeUrl(baseDir, val) {
    const v = String(val == null ? '' : val);
    const base = dirToFileUrl(baseDir);
    if (!base || !v.startsWith(base)) return v;
    return v.slice(base.length) || './';
  }
  function ensureMeta(doc, withViewport) {
    if (!doc.head) return;
    if (!doc.querySelector('meta[charset]') && !doc.querySelector('meta[http-equiv="Content-Type" i]')) {
      const m = doc.createElement('meta'); m.setAttribute('charset', 'utf-8'); doc.head.insertBefore(m, doc.head.firstChild);
    }
    if (withViewport && !doc.querySelector('meta[name="viewport"]')) {
      const m = doc.createElement('meta'); m.setAttribute('name', 'viewport'); m.setAttribute('content', 'width=device-width, initial-scale=1');
      const cs = doc.querySelector('meta[charset]'); if (cs && cs.nextSibling) doc.head.insertBefore(m, cs.nextSibling); else doc.head.appendChild(m);
    }
  }
  const EDITOR_CSS = [
    '.zj-find-mark{background:#ffe066 !important;color:inherit !important;padding:0 !important;border-radius:2px}',
    '.zj-find-mark.zj-cur{background:#ff922b !important;box-shadow:0 0 0 2px #f08c00}',
    '.zj-hidden-now{opacity:.35 !important;filter:grayscale(.6)}',
    '[contenteditable="true"]{outline:2px dashed #0f9d9a !important;outline-offset:2px;cursor:text !important}',
    '[data-zj-hover]{outline:1px dashed rgba(15,157,154,.85) !important;outline-offset:1px}',
    'a,button,input,select,textarea,summary,[role="button"]{cursor:default !important}',
  ].join('\n');
  /** 交给主进程的隐藏浏览器窗口离线运行一次页面脚本，抓取渲染后的 DOM 作为可编辑快照。
   *  编辑器本身的 iframe 仍不执行脚本（所见即所得编辑态），导出时脚本可保留或固定当前样子。失败则回退原始静态 HTML。 */
  async function renderDynamicOnce(html) {
    try {
      const doc = new DOMParser().parseFromString(html || '<!DOCTYPE html><html><body></body></html>', 'text/html');
      doc.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]').forEach((n) => n.remove());
      const clean = '<!DOCTYPE html>\n' + doc.documentElement.outerHTML;
      const res = await put('html-render-dynamic', { html: clean, dir: S.dir });
      const out = res && res.data && typeof res.data.html === 'string' ? res.data.html : '';
      if (!out) return null;
      const d2 = new DOMParser().parseFromString(out, 'text/html');
      d2.querySelectorAll('base[data-zj-render-base]').forEach((n) => n.remove());
      return '<!DOCTYPE html>\n' + d2.documentElement.outerHTML;
    } catch { return null; }
  }
  function buildEditDoc(html) {
    let d;
    try { d = new DOMParser().parseFromString(html || '<!DOCTYPE html><html><body></body></html>', 'text/html'); } catch { return ''; }
    ensureMeta(d, true);
    // 编辑态禁用 <meta http-equiv=refresh>，否则 iframe 到点会自动刷新，正在改的内容会跳回原样。
    d.querySelectorAll('meta[http-equiv]').forEach((m) => {
      const he = m.getAttribute('http-equiv') || '';
      if (/^\s*refresh\s*$/i.test(he)) {
        m.setAttribute('data-zj-refresh-equiv', he);
        m.setAttribute('http-equiv', 'x-zj-inert-refresh');
      }
    });
    let csp = d.querySelector('meta[http-equiv="Content-Security-Policy" i]');
    if (!csp) { csp = d.createElement('meta'); csp.setAttribute('http-equiv', 'Content-Security-Policy'); d.head.insertBefore(csp, d.head.firstChild); }
    csp.setAttribute('content', "script-src 'none'; object-src 'none'; frame-src 'none'; connect-src 'none'; img-src file: data: blob:; style-src 'unsafe-inline' file: data:; font-src file: data:; media-src file: data: blob:; base-uri file:");
    // 编辑态不执行原网页脚本：把 script 的 type 临时改成惰性类型（记住原 type，导出/序列化时原样还原），
    // 这样 iframe 不会去尝试执行脚本，也就不会在控制台留下被拦截的报错。
    d.querySelectorAll('script').forEach((sc) => {
      const t = sc.getAttribute('type');
      if (t && t !== 'text/x-zj-inert') sc.setAttribute('data-zj-stype', t);
      sc.setAttribute('type', 'text/x-zj-inert');
    });
    let base = d.querySelector('base');
    if (!base) { base = d.createElement('base'); base.setAttribute('data-zj-internal-base', '1'); d.head.appendChild(base); }
    else if (!base.hasAttribute('data-zj-base-orig')) base.setAttribute('data-zj-base-orig', base.getAttribute('href') || '');
    base.setAttribute('href', dirToFileUrl(S.dir));
    const st = d.createElement('style'); st.id = 'zj-he-style'; st.setAttribute('data-zj-internal', '1'); st.textContent = EDITOR_CSS;
    d.head.appendChild(st);
    return '<!DOCTYPE html>\n' + d.documentElement.outerHTML;
  }
  function serialize(mode, opts) {
    if (!S.doc || !S.doc.documentElement) return '';
    const out = document.implementation.createHTMLDocument('');
    out.replaceChild(out.importNode(S.doc.documentElement.cloneNode(true), true), out.documentElement);
    out.querySelectorAll('mark.zj-find-mark').forEach((m) => { const p = m.parentNode; while (m.firstChild) p.insertBefore(m.firstChild, m); p.removeChild(m); try { p.normalize(); } catch { /* ignore */ } });
    out.querySelectorAll('style#zj-he-style, style[data-zj-internal]').forEach((n) => n.remove());
    // 还原载入时为本地预览临时注入/改写的 <base>，导出文件里不能留下本机绝对路径。
    out.querySelectorAll('[data-zj-internal-base]').forEach((n) => n.remove());
    out.querySelectorAll('base[data-zj-base-orig]').forEach((n) => {
      const orig = n.getAttribute('data-zj-base-orig');
      if (orig) n.setAttribute('href', orig); else n.removeAttribute('href');
      n.removeAttribute('data-zj-base-orig');
    });
    out.querySelectorAll('meta[data-zj-refresh-equiv]').forEach((m) => {
      m.setAttribute('http-equiv', m.getAttribute('data-zj-refresh-equiv'));
      m.removeAttribute('data-zj-refresh-equiv');
    });
    out.querySelectorAll('[contenteditable], [data-zj-editing]').forEach((n) => { n.removeAttribute('contenteditable'); n.removeAttribute('data-zj-editing'); });
    out.querySelectorAll('.zj-hidden-now').forEach((n) => n.classList.remove('zj-hidden-now'));
    out.querySelectorAll('[data-zj-hover]').forEach((n) => n.removeAttribute('data-zj-hover'));
    out.querySelectorAll('[data-zj-find-cur]').forEach((n) => n.removeAttribute('data-zj-find-cur'));
    // 还原编辑态里被置为惰性的脚本类型（原脚本内容不动）
    out.querySelectorAll('script[data-zj-stype], script[type="text/x-zj-inert"]').forEach((sc) => {
      const t = sc.getAttribute('data-zj-stype');
      if (t) sc.setAttribute('type', t); else sc.removeAttribute('type');
      sc.removeAttribute('data-zj-stype');
    });
    if (mode !== 'exportKeep' && mode !== 'exportFreeze') {
      return '<!DOCTYPE html>\n' + out.documentElement.outerHTML;
    }
    // —— 导出：把编辑器的内部标记换成页面自己的类名 ——
    const respMap = new Map();
    out.querySelectorAll('style#zj-he-resp').forEach((st) => {
      st.id = 'zj-responsive';
      let css = st.textContent || '';
      css = css.replace(/\[data-zj-id="([^"]+)"\]/g, (m, id) => {
        const el = out.querySelector('[data-zj-id="' + id + '"]');
        const cls = 'zj-r-' + id.replace(/[^a-zA-Z0-9_-]/g, '');
        if (el) el.classList.add(cls);
        respMap.set(id, cls);
        return '.' + cls;
      });
      st.textContent = css;
    });
    const hideDevices = new Set();
    out.querySelectorAll('[data-zj-hide]').forEach((n) => {
      String(n.getAttribute('data-zj-hide') || '').split(/\s+/).forEach((dv) => { if (dv) { n.classList.add('zj-hd-' + dv); hideDevices.add(dv); } });
    });
    if (hideDevices.size) {
      const rules = [];
      if (hideDevices.has('desktop')) rules.push('@media (min-width: 1024px) { .zj-hd-desktop { display: none !important; } }');
      if (hideDevices.has('tablet')) rules.push('@media (min-width: 768px) and (max-width: 1023px) { .zj-hd-tablet { display: none !important; } }');
      if (hideDevices.has('mobile')) rules.push('@media (max-width: 767px) { .zj-hd-mobile { display: none !important; } }');
      const st = out.createElement('style'); st.id = 'zj-responsive-hide'; st.textContent = rules.join('\n'); out.head.appendChild(st);
    }
    out.querySelectorAll('[data-zj-id]').forEach((n) => n.removeAttribute('data-zj-id'));
    out.querySelectorAll('[data-zj-hide], [data-zj-lock], [data-zj-group], [data-zj-orig], [data-zj-textattrs], [data-zj-placeholder]').forEach((n) => {
      ['data-zj-hide', 'data-zj-lock', 'data-zj-group', 'data-zj-orig', 'data-zj-textattrs', 'data-zj-placeholder'].forEach((a) => n.removeAttribute(a));
    });
    // 整套网站（文件夹 / zip）导出保留相对路径，随包把资源一起复制出来；单网页 / PDF / PNG 才转成绝对地址。
    const keepRelative = !!(opts && opts.keepRelative);
    const urlAttrs = [['IMG', 'src'], ['SCRIPT', 'src'], ['LINK', 'href'], ['VIDEO', 'src'], ['VIDEO', 'poster'], ['AUDIO', 'src'], ['SOURCE', 'src'], ['TRACK', 'src'], ['EMBED', 'src'], ['INPUT', 'src'], ['A', 'href'], ['AREA', 'href'], ['IFRAME', 'src'], ['USE', 'href'], ['IMAGE', 'href']];
    if (!keepRelative) {
      for (const [tag, attr] of urlAttrs) {
        out.querySelectorAll(tag).forEach((n) => { if (n.hasAttribute(attr)) { const v = n.getAttribute(attr); const nv = resolveUrl(S.dir, v); if (nv !== v) n.setAttribute(attr, nv); } });
      }
    } else {
      for (const [tag, attr] of urlAttrs) {
        out.querySelectorAll(tag).forEach((n) => { if (n.hasAttribute(attr)) { const v = n.getAttribute(attr); const nv = relativizeUrl(S.dir, v); if (nv !== v) n.setAttribute(attr, nv); } });
      }
    }
    if (mode === 'exportFreeze') {
      out.querySelectorAll('meta[http-equiv]').forEach((m) => { if (/^\s*refresh\s*$/i.test(m.getAttribute('http-equiv') || '')) m.remove(); });
      out.querySelectorAll('script').forEach((n) => n.remove());
      out.querySelectorAll('*').forEach((el) => {
        for (const a of Array.from(el.attributes || [])) {
          if (/^on/i.test(a.name)) el.removeAttribute(a.name);
        }
        for (const a of ['href', 'src', 'action', 'formaction', 'xlink:href']) {
          const v = el.getAttribute && el.getAttribute(a);
          if (v && /^\s*javascript:/i.test(v)) el.removeAttribute(a);
        }
      });
    }
    ensureMeta(out, true);
    out.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]').forEach((n) => { if (/script-src 'none'/.test(n.getAttribute('content') || '')) n.remove(); });
    return '<!DOCTYPE html>\n' + out.documentElement.outerHTML;
  }

  /* ============================================================
   * 载入与初始化
   * ============================================================ */
  function attachDocListeners(d) {
    d.addEventListener('mousedown', onDocMouseDown, true);
    d.addEventListener('click', onDocClick, true);
    d.addEventListener('dblclick', onDocDblClick, true);
    d.addEventListener('contextmenu', onDocContextMenu, true);
    d.addEventListener('mouseover', onDocMouseOver, true);
    d.addEventListener('mouseout', onDocMouseOut, true);
    d.addEventListener('input', onDocInput, true);
    d.addEventListener('keydown', onDocKeyDown, true);
    d.addEventListener('focusout', onDocFocusOut, true);
  }
  function onDocFocusOut(e) {
    if (!S.editing) return;
    const ed = S.editing; const el = ed.el;
    if (!el || !el.isConnected) { finishEdit(false); return; }
    const to = e.relatedTarget;
    if (to && (el === to || el.contains(to))) return;
    setTimeout(() => { if (S.editing && S.editing.el === el) { try { finishEdit(true); } catch { /* ignore */ } } }, 0);
  }
  function clearCanvasHover() {
    try { if (S._hover && S._hover.isConnected) S._hover.removeAttribute('data-zj-hover'); } catch { /* ignore */ }
    S._hover = null;
  }
  function onDocMouseOver(e) {
    if (S.preview || S.editing || S.drag) return;
    let el = e.target && e.target.nodeType === 3 ? e.target.parentElement : e.target;
    if (!el || !el.closest) return;
    el = el.closest('[data-zj-id]');
    if (!el || el === S.doc.body || el === S.doc.documentElement) el = null;
    if (el === S._hover) return;
    clearCanvasHover();
    if (el) { el.setAttribute('data-zj-hover', '1'); S._hover = el; }
  }
  function onDocMouseOut(e) {
    if (S.preview || S.editing || !S._hover) return;
    const to = e.relatedTarget;
    if (to && S._hover.contains(to)) return;
    clearCanvasHover();
  }
  function onDocClick(e) {
    if (S.preview) { e.preventDefault(); e.stopPropagation(); toast(t('he.previewHint')); return; }
    const a = e.target && e.target.closest ? e.target.closest('a[href], button, input[type="submit"], input[type="button"], [role="button"]') : null;
    if (a) { e.preventDefault(); e.stopPropagation(); }
    // 表单控件在编辑态不提交
    if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName || '')) { /* allow focus for typing? they are not editable */ }
    if (e.target && e.target.tagName === 'SUMMARY') e.preventDefault();
  }
  function onDocInput(e) {
    if (S.preview) return;
    // 表单控件在编辑态可以打字但不提交；不改 DOM 内容
    if (S.editing) { /* contenteditable handled separately */ }
  }
  function onDocKeyDown(e) {
    if (S.editing) {
      if (e.key === 'Escape') { e.preventDefault(); finishEdit(true); return; }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishEdit(true); return; }
      return;
    }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
      else if (k === 'c' && S.sel.length) { e.preventDefault(); actCopy(); }
      else if (k === 'x' && S.sel.length) { e.preventDefault(); actCopy(); setTimeout(() => actDelete(), 0); }
      else if (k === 'v') { e.preventDefault(); actPaste(); }
      else if (k === 'a') { e.preventDefault(); const all = Array.from(S.doc.body.querySelectorAll('[data-zj-id]')).filter((n) => n.parentElement && n.parentElement.closest('body') && !TREE_SKIP.has(n.tagName)); /* 只选第一层 */ const kids = Array.from(S.doc.body.children).filter((n) => n.hasAttribute('data-zj-id')); setSel(kids); }
      else if (k === 'd' && S.sel.length) { e.preventDefault(); actDuplicate(); }
      else if (k === 'f') { e.preventDefault(); openFindBar(); }
      else if (k === 's') { e.preventDefault(); saveDraftNow(true); }
      else if (k === 'g') { e.preventDefault(); actGroup(); }
    }
    const dtg = e.target;
    const dtag = dtg && dtg.tagName ? dtg.tagName.toLowerCase() : '';
    const dtyping = dtag === 'input' || dtag === 'textarea' || dtag === 'select' || (dtg && dtg.isContentEditable);
    if (!mod && !e.altKey && !dtyping && (e.key === '?' || (e.shiftKey && e.key === '/'))) { e.preventDefault(); openShortcutSheet(); return; }
    if ((e.key === 'Delete' || e.key === 'Backspace') && S.sel.length) { e.preventDefault(); actDelete(); }
    if (e.key === 'Escape') { e.preventDefault(); handleEscape(); return; }
    if (e.key.indexOf('Arrow') === 0 && S.sel.length && !S.editing) {
      e.preventDefault();
      nudge(e.key, e.shiftKey ? 8 : 1);
    }
  }

  function afterFrameLoad() {
    try {
      S.win = E.frame.contentWindow;
      S.doc = E.frame.contentDocument;
    } catch (err) { S.doc = null; }
    if (!S.doc || !S.doc.body) { toast(t('he.loading')); return; }
    // 本次加载的标记用后即删：不让它进入撤销栈 / 导出。
    const _loadMark = S.doc.querySelector('meta[name="zj-he-load-token"]');
    if (_loadMark) _loadMark.remove();
    ensureMeta(S.doc, false);
    if (!S.doc.getElementById('zj-he-resp')) {
      const st = S.doc.createElement('style'); st.id = 'zj-he-resp'; st.setAttribute('data-zj-internal', '1'); S.doc.head.appendChild(st);
    }
    // 给所有元素编号（不碰不可编辑的标签）
    const all = Array.from(S.doc.body.querySelectorAll('*'));
    for (const n of all) { if (!TREE_SKIP.has(n.tagName)) ensureId(n); }
    if (!S.baselineMs) {
      S.baselineMs = Date.now();
      S.orig = new Map();
      for (const n of all) { const id = n.getAttribute('data-zj-id'); if (id) S.orig.set(id, n.outerHTML); }
    }
    // 恢复选中（按 id）
    S.sel = S.sel.map((el) => (el && el.isConnected ? el : null)).filter(Boolean);
    attachDocListeners(S.doc);
    // 重新套用响应式规则（媒体查询在 iframe 内按实际宽度生效；用内联 style 更新）
    try { rebuildRespFromStyle(); } catch { /* ignore */ }
    const _bg = cssColor(S.win.getComputedStyle(S.doc.body).backgroundColor);
    const _th = THEME_KEYS.find((k) => THEMES[k].bg.toLowerCase() === String(_bg || '').toLowerCase());
    if (_th) S.theme = _th;
    S.find.marks = [];
    if (S.findbarOpen && S.find.q) { try { doFind(false); } catch { /* ignore */ } }
    markHidden();
    fitFrame();
    renderTree();
    renderPanel();
    refreshOverlay();
    runChecks();
    updateUndoButtons();
    updateStageEmpty();
  }
  function updateStageEmpty() {
    if (S.interactive) { E.stageEmpty.hidden = true; return; }
    if (!S.doc || !S.doc.body) { E.stageEmpty.hidden = false; return; }
    const has = Array.from(S.doc.body.children).some((n) => !TREE_SKIP.has(n.tagName) && n.getAttribute('data-zj-id'));
    E.stageEmpty.hidden = has || !!S.preview;
  }
  function fitFrame() {
    if (!S.doc || !S.doc.documentElement) return;
    try {
      const h = Math.max(S.doc.documentElement.scrollHeight || 0, S.doc.body.scrollHeight || 0, 600);
      E.frame.style.height = Math.round(h) + 'px';
      S.naturalH = h;
    } catch { /* ignore */ }
  }
  function applyScale() {
    if (S.interactive || !S.doc) return;
    let w = BASE_W[S.device];
    let z;
    const stageW = E.stage.clientWidth || 800;
    if (S.zoomMode === 'fit') { z = Math.min(1, Math.max(0.25, (stageW - 48) / w)); }
    else { z = Math.max(0.25, Number(S.zoomMode) / 100); }
    S.scale = z;
    E.inner.style.width = w + 'px';
    E.inner.style.transform = 'scale(' + z + ')';
    const left = Math.max(12, Math.round((stageW - w * z) / 2));
    E.inner.style.left = left + 'px';
    E.stage.style.setProperty('--he-natural-h', (S.naturalH || 600) + 'px');
    E.stage.style.minHeight = '0';
    E.stage.style.setProperty('--he-scaled-h', Math.round((S.naturalH || 600) * z) + 'px');
    // 给 stage 一个占位高度（因为 inner 是绝对定位 + transform）
    E.stage.style.paddingBottom = '0px';
    E.stage.style.setProperty('--he-zoom', String(z));
    E.overlay.style.setProperty('--z', String(z));
    // 占位：用一个不可见的 spacer 撑开滚动区
    let spacer = E.stage.querySelector('.he-stage-spacer');
    if (!spacer) { spacer = document.createElement('div'); spacer.className = 'he-stage-spacer'; spacer.style.cssText = 'width:1px;pointer-events:none'; E.stage.appendChild(spacer); }
    spacer.style.height = Math.round((S.naturalH || 600) * z + 48) + 'px';
    E.statusZ.textContent = t('he.pageZoom', { z: Math.round(z * 100) });
    E.statusW.textContent = t('he.pageWidth', { w });
  }
  function setDevice(d) {
    if (!BASE_W[d]) d = 'desktop';
    S.device = d;
    E.shell.classList.remove('he-dev-desktop', 'he-dev-tablet', 'he-dev-mobile');
    E.shell.classList.add('he-dev-' + d);
    $$('.he-dev').forEach((b) => { b.classList.toggle('on', b.getAttribute('data-device') === d); b.setAttribute('aria-pressed', b.getAttribute('data-device') === d ? 'true' : 'false'); });
    showRespControls();
    markHidden();
    applyScale();
    refreshOverlay();
    renderPanel();
    updateStageEmpty();
  }
  function showRespControls() {
    const narrow = S.device !== 'desktop';
    E.respBtn.hidden = !narrow;
    E.respReset.hidden = !narrow;
    E.respBtn.classList.toggle('on', narrow && S.respMode);
    E.respBtn.setAttribute('aria-pressed', narrow && S.respMode ? 'true' : 'false');
    E.respBtn.textContent = S.respMode ? t('he.respModeOn') : t('he.respMode');
    E.respReset.textContent = t('he.respReset');
    E.respBanner.hidden = !(S.respMode && narrow);
    E.respBanner.textContent = t('he.respModeNote', { device: deviceLabel(S.device) });
  }
  function toggleRespMode() {
    if (S.device === 'desktop') return;
    S.respMode = !S.respMode;
    showRespControls();
    renderPanel();
    if (S.respMode) toast(t('he.respModeNote', { device: deviceLabel(S.device) }));
  }
  function respResetAll() {
    S.respMode = false;
    const st = S.doc && S.doc.getElementById('zj-he-resp');
    if (st) st.textContent = '';
    S.resp = {};
    showRespControls();
    renderPanel();
    refreshOverlay();
    toast(t('he.respResetDone'));
  }
  function applyRespRule(elId, prop, value) {
    // 手机/平板单独设置：写进 #zj-he-resp 的媒体查询，不动电脑上的内联样式
    if (!S.doc) return;
    const st = S.doc.getElementById('zj-he-resp');
    if (!st) return;
    const max = S.device === 'mobile' ? 767 : 1023;
    const min = S.device === 'mobile' ? 0 : 768;
    const med = min ? '@media (min-width:' + min + 'px) and (max-width:' + max + 'px)' : '@media (max-width:' + max + 'px)';
    const br = /^(\d+(?:\.\d+)?)$/.test(String(value).trim()) && !/^(opacity|z-index|font-weight|line-height|letter-spacing)$/.test(prop) ? Number(value) + 'px' : String(value);
    const key = 'zj-r-' + elId;
    // 用一个隐藏样式块收集规则：每次重建所有规则
    S.resp = S.resp || {};
    S.resp[S.device] = S.resp[S.device] || {};
    S.resp[S.device][elId] = Object.assign({}, S.resp[S.device][elId] || {}, { [prop]: br });
    const rules = [];
    for (const dv of ['tablet', 'mobile']) {
      const mmax = dv === 'mobile' ? 767 : 1023; const mmin = dv === 'mobile' ? 0 : 768;
      const mq = mmin ? '@media (min-width:' + mmin + 'px) and (max-width:' + mmax + 'px)' : '@media (max-width:' + mmax + 'px)';
      let blocks = '';
      const map = S.resp[dv] || {};
      for (const id of Object.keys(map)) {
        const ps = map[id]; if (!ps) continue;
        const decls = Object.keys(ps).map((p) => p + ': ' + ps[p] + ' !important').join('; ');
        blocks += '\n  [data-zj-id="' + id + '"] { ' + decls + '; }';
      }
      if (blocks) rules.push(mq + ' {' + blocks + '\n}');
    }
    st.textContent = rules.join('\n');
  }
  function rebuildRespFromStyle() {
    // 从已加载页面的 #zj-he-resp 中恢复 S.resp（撤销/重做后保持一致）
    S.resp = {};
    const st = S.doc && S.doc.getElementById('zj-he-resp');
    if (!st) return;
    const css = st.textContent || '';
    // 解析形如 @media (max-width:767px) { [data-zj-id="e1"] { font-size: 18px !important; } }
    const re = /@media\s*\(([^)]*)\)\s*\{\s*([\s\S]*?)\n\}/g;
    let m;
    while ((m = re.exec(css))) {
      const cond = m[1]; const body = m[2];
      const dv = /767/.test(cond) ? 'mobile' : 'tablet';
      const ere = /\[data-zj-id="([^"]+)"\]\s*\{([^}]*)\}/g; let e2;
      while ((e2 = ere.exec(body))) {
        const decls = {}; e2[2].split(';').forEach((d) => { const i = d.indexOf(':'); if (i > 0) { decls[d.slice(0, i).trim()] = d.slice(i + 1).replace(/!important/, '').trim(); } });
        S.resp[dv] = S.resp[dv] || {}; S.resp[dv][e2[1]] = decls;
      }
    }
  }

  /* ============================================================
   * 快照栈 / 修改记录 / 草稿
   * ============================================================ */
  const tl = (k, fb) => { const s = t(k); return s === k ? fb : s; };
  // 没有磁盘路径的网页（从网址打开 / 新建）用固定草稿位置，避免和文件草稿混在一起。
  function draftKey() { return S.sourcePath || S.path || ('newpage::' + (S.name || 'untitled')); }
  function updateUndoButtons() {
    E.undo.disabled = S.idx <= 0;
    E.redo.disabled = S.idx >= S.stack.length - 1;
    E.undo.setAttribute('aria-disabled', S.idx <= 0 ? 'true' : 'false');
    E.redo.setAttribute('aria-disabled', S.idx >= S.stack.length - 1 ? 'true' : 'false');
  }
  function setBusy(b) { S.busy = !!b; E.busy.hidden = !b; }
  function initStack(html) {
    S.stack = [html]; S.idx = 0; S.baselineMs = Date.now();
    S.dirty = false;
    updateUndoButtons();
  }
  function persistLog() {
    try {
      // 控制体积：总文本超过 2MB 时从最旧的记录开始丢弃快照
      let total = 0; for (const e of S.log) total += (e.html || '').length;
      if (total > 2000000) {
        for (const e of S.log) { if (total <= 2000000) break; if (e.html) { total -= e.html.length; e.html = ''; } }
      }
      if (LS.set(LOG_KEY, S.log)) return;
      // 还是放不下：只保留最近 60 条
      S.log = S.log.slice(-60);
      let total2 = 0; for (const e of S.log) total2 += (e.html || '').length;
      if (total2 > 1200000) { for (const e of S.log) { if (total2 <= 1200000) break; if (e.html) { total2 -= e.html.length; e.html = ''; } } }
      if (LS.set(LOG_KEY, S.log)) return;
      for (const e of S.log) e.html = '';
      LS.set(LOG_KEY, S.log.map((e) => ({ t: e.t, a: e.a, html: '' })));
    } catch { /* ignore */ }
  }
  function pushLog(label, html) {
    S.log.push({ t: Date.now(), a: label || '', html: html || '' });
    if (S.log.length > MAX_LOG) S.log.splice(0, S.log.length - MAX_LOG);
    persistLog();
  }
  function record(label) {
    if (!S.doc) return false;
    // 编辑态下触发了其他操作（面板改样式、点工具栏等）：先把正在改的文字提交，不能丢弃。
    if (S.editing) finishEdit(true);
    const snap = serialize('edit');
    if (snap === S.stack[S.idx]) { refreshAfterEdit(); return false; }
    if (S.idx < S.stack.length - 1) S.stack = S.stack.slice(0, S.idx + 1);
    S.stack.push(snap);
    if (S.stack.length > MAX_STACK) { S.stack.shift(); }
    S.idx = S.stack.length - 1;
    S.dirty = true;
    S.logPreview = null;
    pushLog(label, snap);
    E.autosave.textContent = t('he.autosave.saving');
    scheduleSave();
    refreshAfterEdit();
    updateUndoButtons();
    return true;
  }
  function refreshAfterEdit() {
    if (!S.doc) return;
    fitFrame();
    applyScale();
    renderTree();
    renderPanel();
    markHidden();
    refreshOverlay();
    runChecksSoon();
    updateStageEmpty();
  }
  function scheduleSave() {
    clearTimeout(S.saveTimer);
    E.autosave.textContent = t('he.autosave.saving');
    S.saveTimer = setTimeout(() => saveDraftNow(false), 1800);
  }
  function saveDraftNow(manual) {
    clearTimeout(S.saveTimer);
    let html = '';
    try { html = serialize('edit'); } catch { html = ''; }
    if (!html) return false;
    const ts = storeDraft(draftKey(), S.name, html, S.interactiveCaptured);
    if (!ts) {
      E.autosave.textContent = t('he.autosave.failed');
      E.autosave.setAttribute('data-failed', '1');
      return false;
    }
    E.autosave.removeAttribute('data-failed');
    S.savedAt = ts;
    E.autosave.textContent = t('he.autosave.saved', { t: fmtClock(ts) });
    if (manual) toast(t('he.draftSaved'));
    return true;
  }
  function setDirtyFromStack() {
    S.dirty = S.idx > 0;
    E.dirty.textContent = '';
    E.statusM.textContent = t('he.pageModified', { n: Math.max(0, S.stack.length - 1) });
  }
  async function gotoSnapshot(i) {
    if (S.busy) return;
    if (i < 0 || i >= S.stack.length) return;
    if (S.editing) finishEdit(false);
    S.idx = i;
    S.sel = [];
    closeCtx();
    await loadFrameFromHtml(S.stack[i]);
    rebuildRespFromStyle();
    updateUndoButtons();
    setDirtyFromStack();
    scheduleSave();
  }
  function undo() {
    if (S.idx <= 0) { toast(t('he.undoEmpty')); return; }
    gotoSnapshot(S.idx - 1);
  }
  function redo() {
    if (S.idx >= S.stack.length - 1) { toast(t('he.redoEmpty')); return; }
    gotoSnapshot(S.idx + 1);
  }

  function loadFrameFromHtml(html) {
    return new Promise((resolve) => {
      let done = false;
      const token = 'zjld' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const finish = () => {
        if (done) return; done = true;
        try { E.frame.removeEventListener('load', onLoad); } catch { /* ignore */ }
        try { afterFrameLoad(); } catch (err) { console.error('[html-editor] frame load', err); }
        resolve();
      };
      const onLoad = () => {
        // 切换沙箱属性 / 移除地址会触发旧文档的加载，旧 load 可能晚到；确认是本次文档才接管，
        // 否则新文档会错过事件、失去选中与双击编辑能力（捕获后尤其容易遇到）。
        try {
          const d = E.frame.contentDocument;
          const mk = d && d.head ? d.head.querySelector('meta[name="zj-he-load-token"]') : null;
          if (!mk || mk.getAttribute('content') !== token) return;
        } catch { return; }
        finish();
      };
      E.frame.addEventListener('load', onLoad);
      try {
        let doc = buildEditDoc(html);
        doc = doc.replace(/<head(\s[^>]*)?>/i, (m) => m + '<meta name="zj-he-load-token" content="' + token + '">');
        E.frame.removeAttribute('src');
        E.frame.srcdoc = doc;
      } catch { finish(); return; }
      setTimeout(() => {
        try {
          const d = E.frame.contentDocument;
          const mk = d && d.head ? d.head.querySelector('meta[name="zj-he-load-token"]') : null;
          if (mk && mk.getAttribute('content') === token) finish();
        } catch { /* ignore */ }
      }, 3500);
      setTimeout(finish, 9000);
    });
  }

  /* ============================================================
   * 选中框 / 浮动条 / 状态
   * ============================================================ */
  function setSel(els, opts) {
    const list = (els || []).filter((el) => el && el.isConnected && el.hasAttribute && el.hasAttribute('data-zj-id'));
    S.sel = list;
    if (S.editing && !(opts && opts.keepEditing)) finishEdit(false);
    closeCtx();
    renderTree();
    renderPanel();
    refreshOverlay();
  }
  function toggleSel(el, additive) {
    if (!el) return;
    if (!additive) { setSel([el]); return; }
    const i = S.sel.indexOf(el);
    if (i >= 0) S.sel.splice(i, 1); else S.sel.push(el);
    renderTree(); renderPanel(); refreshOverlay();
  }
  function currentEl() { const els = selElements(); return els.length === 1 ? els[0] : (els[0] || null); }
  function refreshOverlay() {
    if (S.interactive) { E.overlay.innerHTML = ''; E.selBar.hidden = true; E.textBar.hidden = true; E.ctx.hidden = true; return; }
    if (!S.doc || S.preview) { E.overlay.innerHTML = ''; E.selBar.hidden = true; E.textBar.hidden = true; E.ctx.hidden = true; return; }
    const z = S.scale;
    const els = selElements();
    let html = '';
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) continue;
      const locked = isLocked(el);
      const id = el.getAttribute('data-zj-id');
      html += '<div class="he-selbox' + (locked ? ' is-locked' : '') + (els.length > 1 ? ' is-multi' : '') + '" data-zj-sel="' + esc(id) + '" style="left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px">';
      if (els.length === 1 && !locked) {
        html += ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((d) => '<span class="he-handle he-h-' + d + '" data-handle="' + d + '"></span>').join('');
      }
      const badge = typeLabel(el) + (isHiddenNow(el) ? ' · ' + t('he.hiddenBadge') : '') + (locked ? ' · ' + t('he.lockedBadge') : '');
      html += '<span class="he-seltag">' + esc(badge) + '</span></div>';
    }
    if (S.hoverId) {
      const he = elById(S.hoverId);
      if (he && !els.includes(he)) {
        const r = he.getBoundingClientRect();
        html += '<div class="he-hoverbox" style="left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px"></div>';
      }
    }
    for (const g of S.guides) {
      html += g.vertical ? '<div class="he-guide is-v" style="left:' + g.at + 'px"></div>' : '<div class="he-guide is-h" style="top:' + g.at + 'px"></div>';
    }
    E.overlay.style.setProperty('--z', String(z));
    E.overlay.innerHTML = html;
    if (els.length) { buildSelBar(els); E.selBar.hidden = false; positionFloats(els); }
    else { E.selBar.hidden = true; E.ctx.hidden = true; }
    E.statusW.textContent = t('he.pageWidth', { w: BASE_W[S.device] });
    E.statusZ.textContent = t('he.pageZoom', { z: Math.round(S.scale * 100) });
    E.statusM.textContent = t('he.pageModified', { n: Math.max(0, S.stack.length - 1) });
  }
  function stageOrigin() {
    const sr = E.stage.getBoundingClientRect();
    return { x: sr.left + E.inner.offsetLeft - E.stage.scrollLeft, y: sr.top + E.inner.offsetTop - E.stage.scrollTop, w: E.stage.clientWidth, h: E.stage.clientHeight };
  }
  function positionFloats(els) {
    if (S.interactive) return;
    const z = S.scale;
    const cr = E.canvas.getBoundingClientRect();
    const o = stageOrigin();
    const first = els.find((e) => e.getBoundingClientRect().width > 0) || els[0];
    if (!first) return;
    const r = first.getBoundingClientRect();
    if (E.selBar.hidden) return;
    const selLeft = o.x - cr.left + r.left * z;
    const selTop = o.y - cr.top + r.top * z;
    const selBottom = selTop + r.height * z;
    const selRight = selLeft + r.width * z;
    const visible = selBottom > 0 && selTop < cr.height && selRight > 0 && selLeft < cr.width;
    if (!visible) { E.selBar.style.visibility = 'hidden'; return; }
    E.selBar.style.visibility = '';
    const barW = E.selBar.offsetWidth || 260;
    const barH = E.selBar.offsetHeight || 34;
    const left = Math.max(6, Math.min(selLeft, Math.max(6, cr.width - barW - 6)));
    let top = selTop - barH - 10;
    if (top < 8) top = selBottom + 10;
    top = Math.max(8, Math.min(top, Math.max(8, cr.height - barH - 8)));
    E.selBar.style.left = Math.round(left) + 'px';
    E.selBar.style.top = Math.round(top) + 'px';
  }
  function btn(act, label, extra, title) {
    return '<button type="button" class="he-btn he-mini' + (extra ? ' ' + extra : '') + '" data-he-act="' + esc(act) + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(label) + '</button>';
  }
  function buildSelBar(els) {
    const one = els.length === 1;
    const el = els[0];
    const locked = els.every((e) => isLocked(e));
    let h = '';
    h += '<span class="he-selbar-count">' + esc(one ? typeLabel(el) : t('he.selectBarCount', { n: els.length })) + '</span>';
    if (one && locked) {
      h += btn('unlock', t('he.unlock'));
      h += btn('more', '⋯', '', t('he.bar.more'));
    } else {
      if (one && el.tagName === 'IMG') { h += btn('replaceImg', t('he.replaceImg')); h += btn('alt', t('he.writeAlt')); }
      if (one && hasTextEditTarget(el)) { h += btn('editText', t('he.editText')); }
      if (!one) { h += btn('group', t('he.multiGroup')); if (els.some(isGroupEl)) h += btn('ungroup', t('he.multiUngroup')); }
      if (one && isGroupEl(el)) h += btn('ungroup', t('he.multiUngroup'));
      h += btn('duplicate', t('he.menuDuplicate'));
      h += btn('delete', t('he.menuDelete'), 'he-danger');
      h += btn('more', '⋯ ' + t('he.bar.more'), '', t('he.bar.more'));
    }
    E.selBar.innerHTML = h;
  }
  function closeCtx() { if (E.ctx) { E.ctx.hidden = true; E.ctx.innerHTML = ''; } }
  function openMenu(items, x, y) {
    const cr = E.canvas.getBoundingClientRect();
    E.ctx.innerHTML = items.map((it) => it === '-' ? '<div class="he-menu-sep"></div>' : '<button type="button" class="he-menuitem' + (it.danger ? ' he-danger' : '') + '" role="menuitem" data-he-menu="' + esc(it.key) + '"' + (it.disabled ? ' disabled' : '') + '>' + esc(it.label) + '</button>').join('');
    E.ctx.hidden = false;
    const mw = E.ctx.offsetWidth || 210;
    const mh = E.ctx.offsetHeight || 320;
    E.ctx.style.left = Math.max(6, Math.min(x - cr.left, Math.max(6, cr.width - mw - 6))) + 'px';
    E.ctx.style.top = Math.max(6, Math.min(y - cr.top, Math.max(6, cr.height - mh - 6))) + 'px';
  }
  function moreMenuItems() {
    const els = selElements();
    const one = els.length === 1; const el = els[0];
    const allLocked = els.length && els.every((e) => isLocked(e));
    const anyHidden = els.some((e) => (e.getAttribute('data-zj-hide') || '').split(/\s+/).includes(S.device));
    const items = [];
    if (one && el.tagName === 'IMG') { items.push({ key: 'replaceImg', label: t('he.replaceImg') }, { key: 'alt', label: t('he.writeAlt') }); }
    items.push({ key: 'copy', label: t('he.menuCopy') }, { key: 'paste', label: t('he.menuPaste'), disabled: !S.clipboard }, { key: 'duplicate', label: t('he.menuDuplicate') });
    items.push('-');
    items.push({ key: 'layerUp', label: t('he.menuUp') }, { key: 'layerDown', label: t('he.menuDown') }, { key: 'layerTop', label: t('he.menuTop') }, { key: 'layerBottom', label: t('he.menuBottom') });
    items.push('-');
    if (els.length > 1) items.push({ key: 'group', label: t('he.menuGroup') });
    if (els.some(isGroupEl)) items.push({ key: 'ungroup', label: t('he.menuUngroup') });
    items.push({ key: anyHidden ? 'show' : 'hide', label: anyHidden ? t('he.menuShow') : t('he.menuHide') });
    items.push({ key: allLocked ? 'unlock' : 'lock', label: allLocked ? t('he.menuUnlock') : t('he.menuLock') });
    items.push('-');
    items.push({ key: 'copyStyle', label: t('he.menuCopyStyle') }, { key: 'pasteStyle', label: t('he.menuPasteStyle'), disabled: !S.styleClip });
    items.push({ key: 'resetEl', label: t('he.resetElem'), disabled: one ? !S.orig.has(el.getAttribute('data-zj-id')) : true });
    items.push('-');
    items.push({ key: 'delete', label: t('he.menuDelete'), danger: true });
    return items;
  }

  /* ============================================================
   * 内容树
   * ============================================================ */
  const TREE_SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'BASE', 'TITLE']);
  function collectTreeItems() {
    if (!S.doc) return [];
    const q = String(S.treeFilter || '').trim().toLowerCase();
    const items = [];
    const walk = (parent, depth) => {
      for (const n of Array.from(parent.children || [])) {
        if (TREE_SKIP.has(n.tagName)) continue;
        const id = n.getAttribute('data-zj-id');
        if (!id) continue;
        const name = elemName(n);
        const match = !q || name.toLowerCase().includes(q);
        if (match) {
          items.push({ id, name, depth, hidden: isHiddenNow(n), locked: isLocked(n), tag: n.tagName, group: isGroupEl(n) });
        }
        walk(n, depth + 1);
      }
    };
    walk(S.doc.body, 0);
    return items;
  }
  function renderTree() {
    if (!E.tree) return;
    if (S.leftTab === 'pages') { renderPagesTab(); return; }
    renderTreeOnly();
  }
  function renderTreeOnly() {
    if (!E.tree) return;
    if (!S.doc) { E.tree.innerHTML = ''; return; }
    const q = String(S.treeFilter || '').trim();
    const items = collectTreeItems();
    if (!items.length) {
      E.tree.innerHTML = '<div class="he-tree-empty">' + esc(q ? t('he.treeNoMatch') : t('he.treeEmpty')) + '</div>';
    } else {
      E.tree.innerHTML = items.map((it) => {
        const el = elById(it.id);
        const on = el && S.sel.includes(el);
        return '<div class="he-trow' + (on ? ' on' : '') + (it.hidden ? ' is-hidden' : '') + '" role="treeitem" aria-selected="' + (on ? 'true' : 'false') + '" data-tree-id="' + esc(it.id) + '" draggable="true" tabindex="0" style="padding-left:' + (it.depth * 12 + 8) + 'px">' +
          '<span class="he-trow-type he-tag-' + esc(String(it.tag).toLowerCase()) + '">' + esc(typeLabel(el || { tagName: it.tag })) + '</span>' +
          '<span class="he-trow-name">' + esc(it.name) + '</span>' +
          (it.group ? '<span class="he-trow-chip">' + esc(tl('he.multiGroup', '组')) + '</span>' : '') +
          (it.locked ? '<span class="he-trow-chip">' + esc(t('he.lockedBadge')) + '</span>' : '') +
          (it.hidden ? '<span class="he-trow-chip">' + esc(t('he.hiddenBadge')) + '</span>' : '') +
          '</div>';
      }).join('');
    }
    E.treeCount.textContent = t('he.treeCount', { n: items.length });
  }

  /* ============================================================
   * 画布交互：点选 / 拖动 / 缩放 / 改字 / 富文本小条
   * ============================================================ */
  function canEditText(el) {
    const tg = (el.tagName || '').toLowerCase();
    if (el.namespaceURI && el.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
    if (['img', 'svg', 'video', 'audio', 'iframe', 'table', 'form', 'input', 'select', 'textarea', 'hr', 'br', 'ul', 'ol'].includes(tg)) return false;
    if (S.doc && S.doc.body === el) return false;
    for (const c of Array.from(el.children)) {
      if (!INLINE_EDIT_TAGS.has(c.tagName)) return false;
      if (c.namespaceURI && c.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
    }
    return true;
  }
  function pickElement(target, drill) {
    if (!target || target === S.doc.body || target === S.doc.documentElement) return null;
    let el = target.nodeType === 3 ? target.parentElement : target;
    const stack = [];
    while (el && el !== S.doc.body) { if (el.nodeType === 1 && el.hasAttribute('data-zj-id')) stack.push(el); el = el.parentElement; }
    if (!stack.length) return null;
    const sel = S.sel.length === 1 ? S.sel[0] : null;
    // 单击选中最贴近鼠标的那一层（stack[0]）；如果点的是当前选中项里面的子项，则选到它的直接子级。
    if (sel) {
      const i = stack.indexOf(sel);
      if (i > 0) return stack[i - 1];
      // 双击当前已选中的元素、且它有父级容器时，选到上一层
      if (drill && stack[0] === sel && stack.length > 1) return stack[1];
    }
    return stack[0];
  }
  function onDocMouseDown(e) {
    if (S.preview) return;
    if (S.editing) {
      const ed = S.editing.el;
      if (ed && (ed === e.target || ed.contains(e.target))) return; // 让默认的放光标/选字生效
      finishEdit(true);
    }
    if (e.button !== 0) return;
    const el = pickElement(e.target, false);
    if (!el) { if (!e.shiftKey && !e.metaKey && !e.ctrlKey) setSel([]); return; }
    e.preventDefault();
    if (e.shiftKey || e.metaKey || e.ctrlKey) toggleSel(el, true);
    else setSel([el]);
  }
  function onDocDblClick(e) {
    if (S.preview) return;
    if (S.editing) return;
    const el = pickElement(e.target, true);
    if (!el) return;
    e.preventDefault();
    setSel([el]);
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    if (el.tagName === 'IMG') { actReplaceImg(); return; }
    if (canEditText(el)) { startEdit(el); return; }
    focusPanelText(el);
  }
  function onDocContextMenu(e) {
    if (S.preview) return;
    e.preventDefault();
    const el = pickElement(e.target, false);
    if (!el) return;
    if (!S.sel.includes(el)) setSel([el]);
    const o = stageOrigin();
    openMenu(moreMenuItems(), o.x + e.clientX * S.scale, o.y + e.clientY * S.scale);
  }
  function onOverlayMouseDown(e) {
    if (S.preview || e.button !== 0) return;
    const handle = e.target.closest && e.target.closest('[data-handle]');
    const box = e.target.closest && e.target.closest('[data-zj-sel]');
    if (!box) return;
    const el = elById(box.getAttribute('data-zj-sel'));
    if (!el) return;
    e.preventDefault(); e.stopPropagation();
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    // 第一次点在网页上选中内容后会生成选框；第二次点会落在选框上。
    // 用按下事件的连续次数识别双击，避免点到选框后被拖拽逻辑吃掉双击。
    if (e.detail >= 2 && !handle) { triggerElementDblClick(el); return; }
    if (S.editing) finishEdit(true);
    if (handle) startResize(e, el, handle.getAttribute('data-handle'));
    else startDrag(e, el);
  }
  function triggerElementDblClick(el) {
    if (!el || S.preview) return;
    if (S.editing) return;
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    if (el.tagName === 'IMG') { actReplaceImg(); return; }
    if (canEditText(el)) { startEdit(el); return; }
    focusPanelText(el);
  }
  function onOverlayHover(e) {
    if (!S.doc || S.preview || S.drag) return;
    const over = e.target.closest && e.target.closest('[data-zj-sel]');
    if (over) { if (S.hoverId) { S.hoverId = null; } return; }
  }
  function onOverlayDblClick(e) {
    const box = e.target.closest && e.target.closest('[data-zj-sel]');
    if (!box || S.preview) return;
    const el = elById(box.getAttribute('data-zj-sel'));
    if (!el) return;
    e.preventDefault(); e.stopPropagation();
    triggerElementDblClick(el);
  }
  function startDrag(e, el) {
    if (S.editing) finishEdit(true);
    const cs = S.win.getComputedStyle(el);
    const pos = cs.position || 'static';
    let position = pos, baseLeft = 0, baseTop = 0;
    if (pos === 'static') position = 'relative';
    else { baseLeft = parseFloat(cs.left); if (!isFinite(baseLeft)) baseLeft = 0; baseTop = parseFloat(cs.top); if (!isFinite(baseTop)) baseTop = 0; }
    S.drag = { mode: 'move', el, handle: null, startX: e.clientX, startY: e.clientY, r0: el.getBoundingClientRect(), baseLeft, baseTop, position, moved: false, grid: E.gridChk.checked, snap: E.snapChk.checked };
    E.shell.classList.add('he-dragging');
    window.addEventListener('mousemove', onDragMove, true);
    window.addEventListener('mouseup', onDragEnd, true);
  }
  function startResize(e, el, handle) {
    const cs = S.win.getComputedStyle(el);
    const pos = cs.position || 'static';
    let position = pos, baseLeft = 0, baseTop = 0;
    if (pos === 'static') position = 'relative';
    else { baseLeft = parseFloat(cs.left); if (!isFinite(baseLeft)) baseLeft = 0; baseTop = parseFloat(cs.top); if (!isFinite(baseTop)) baseTop = 0; }
    S.drag = { mode: 'resize', el, handle, startX: e.clientX, startY: e.clientY, r0: el.getBoundingClientRect(), baseLeft, baseTop, position, moved: false, grid: E.gridChk.checked, snap: E.snapChk.checked, isImg: el.tagName === 'IMG' };
    E.shell.classList.add('he-dragging');
    window.addEventListener('mousemove', onDragMove, true);
    window.addEventListener('mouseup', onDragEnd, true);
  }
  function snapMove(d, dx, dy) {
    const guides = [];
    if (!d.snap) return { dx, dy, guides };
    const el = d.el, r0 = d.r0;
    const parent = el.parentElement && el.parentElement !== S.doc.documentElement ? el.parentElement : S.doc.body;
    let pr;
    try { pr = parent.getBoundingClientRect(); } catch { return { dx, dy, guides }; }
    if (!pr || (!pr.width && !pr.height)) return { dx, dy, guides };
    const pcs = S.win.getComputedStyle(parent);
    const pl = pr.left + (parseFloat(pcs.paddingLeft) || 0), prr = pr.right - (parseFloat(pcs.paddingRight) || 0);
    const pt = pr.top + (parseFloat(pcs.paddingTop) || 0), pb = pr.bottom - (parseFloat(pcs.paddingBottom) || 0);
    const xLines = [pl, (pl + prr) / 2, prr], yLines = [pt, (pt + pb) / 2, pb];
    for (const sib of Array.from(parent.children || [])) {
      if (sib === el || TREE_SKIP.has(sib.tagName)) continue;
      const r = sib.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      xLines.push(r.left, r.left + r.width / 2, r.right);
      yLines.push(r.top, r.top + r.height / 2, r.bottom);
    }
    const tol = 6;
    let bestX = null, bestY = null;
    const candsX = [r0.left + dx, r0.left + r0.width / 2 + dx, r0.right + dx];
    const candsY = [r0.top + dy, r0.top + r0.height / 2 + dy, r0.bottom + dy];
    for (const line of xLines) {
      for (const v of candsX) {
        const delta = line - v;
        if (Math.abs(delta) <= tol && (!bestX || Math.abs(delta) < Math.abs(bestX.delta))) bestX = { delta, line };
      }
    }
    for (const line of yLines) {
      for (const v of candsY) {
        const delta = line - v;
        if (Math.abs(delta) <= tol && (!bestY || Math.abs(delta) < Math.abs(bestY.delta))) bestY = { delta, line };
      }
    }
    if (bestX) { dx += bestX.delta; guides.push({ vertical: true, at: bestX.line }); }
    else if (d.grid) { const nl = Math.round((r0.left + dx) / SNAP) * SNAP; dx += nl - (r0.left + dx); }
    if (bestY) { dy += bestY.delta; guides.push({ vertical: false, at: bestY.line }); }
    else if (d.grid) { const nt = Math.round((r0.top + dy) / SNAP) * SNAP; dy += nt - (r0.top + dy); }
    return { dx, dy, guides };
  }
  function onDragMove(e) {
    const d = S.drag; if (!d) return;
    const z = S.scale;
    const dx = (e.clientX - d.startX) / z, dy = (e.clientY - d.startY) / z;
    if (d.mode === 'move') {
      if (!d.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
      d.moved = true;
      const sr = snapMove(d, dx, dy);
      S.guides = sr.guides;
      d.el.style.position = d.position;
      d.el.style.left = Math.round((d.baseLeft + sr.dx) * 100) / 100 + 'px';
      d.el.style.top = Math.round((d.baseTop + sr.dy) * 100) / 100 + 'px';
    } else {
      d.moved = true;
      const h = d.handle;
      let w = d.r0.width, hh = d.r0.height, dx0 = 0, dy0 = 0;
      if (h === 'e') w = d.r0.width + dx;
      else if (h === 'w') { w = d.r0.width - dx; dx0 = dx; }
      else if (h === 's') hh = d.r0.height + dy;
      else if (h === 'n') { hh = d.r0.height - dy; dy0 = dy; }
      else {
        if (h.includes('e')) w = d.r0.width + dx;
        if (h.includes('w')) { w = d.r0.width - dx; dx0 = dx; }
        if (h.includes('s')) hh = d.r0.height + dy;
        if (h.includes('n')) { hh = d.r0.height - dy; dy0 = dy; }
        if (d.isImg && d.r0.width > 0 && d.r0.height > 0) {
          const ratio = d.r0.width / d.r0.height;
          if (Math.abs(dx) >= Math.abs(dy)) hh = w / ratio; else w = hh * ratio;
          if (h.includes('w')) dx0 = d.r0.width - w;
          if (h.includes('n')) dy0 = d.r0.height - hh;
        }
      }
      w = Math.max(8, w); hh = Math.max(8, hh);
      if (d.grid) { w = Math.max(8, Math.round(w / SNAP) * SNAP); hh = Math.max(8, Math.round(hh / SNAP) * SNAP); if (h.includes('w')) dx0 = d.r0.width - w; if (h.includes('n')) dy0 = d.r0.height - hh; }
      if (d.position === 'static' && !/inline/.test(S.win.getComputedStyle(d.el).display)) { /* 保持块级 */ }
      d.el.style.position = d.position;
      d.el.style.display = 'inline-block';
      d.el.style.width = Math.round(w) + 'px';
      d.el.style.height = Math.round(hh) + 'px';
      if (dx0 || dy0) {
        if (dx0) d.el.style.left = Math.round((d.baseLeft + dx0) * 100) / 100 + 'px';
        if (dy0) d.el.style.top = Math.round((d.baseTop + dy0) * 100) / 100 + 'px';
      }
    }
    refreshOverlay();
  }
  function onDragEnd() {
    const d = S.drag; if (!d) return;
    S.drag = null;
    E.shell.classList.remove('he-dragging');
    window.removeEventListener('mousemove', onDragMove, true);
    window.removeEventListener('mouseup', onDragEnd, true);
    S.guides = [];
    if (d.moved) {
      // 记录前确保样式已经落到 DOM
      S.sel = [d.el];
      record(d.mode === 'move' ? tl('he.moved', '移动了位置') : tl('he.resized', '调整了大小'));
      setSel([d.el]);
    } else {
      refreshOverlay();
    }
  }
  function nudge(key, step) {
    const els = selElements(); if (!els.length) return;
    let any = false;
    for (const el of els) {
      if (isLocked(el)) continue;
      const cs = S.win.getComputedStyle(el);
      const pos = cs.position || 'static';
      let baseLeft = 0, baseTop = 0, position = pos;
      if (pos === 'static') position = 'relative';
      else { baseLeft = parseFloat(cs.left); if (!isFinite(baseLeft)) baseLeft = 0; baseTop = parseFloat(cs.top); if (!isFinite(baseTop)) baseTop = 0; }
      el.style.position = position;
      if (key === 'ArrowLeft') el.style.left = (baseLeft - step) + 'px';
      else if (key === 'ArrowRight') el.style.left = (baseLeft + step) + 'px';
      else if (key === 'ArrowUp') el.style.top = (baseTop - step) + 'px';
      else if (key === 'ArrowDown') el.style.top = (baseTop + step) + 'px';
      any = true;
    }
    if (!any) { toast(t('he.lockedToast')); return; }
    record(tl('he.nudged', '微调位置'));
  }

  function startEdit(el) {
    if (!el || !canEditText(el)) return;
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    if (S.editing) finishEdit(true);
    // 先把可能被祖先锁住的情况排除
    const before = el.outerHTML;
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('data-zj-editing', '1');
    S.editing = { el, before };
    try {
      el.focus({ preventScroll: true });
      const sel = S.win.getSelection();
      const range = S.doc.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges(); sel.addRange(range);
    } catch { /* ignore */ }
    E.textHint.hidden = false;
    refreshOverlay();
  }
  function finishEdit(commit) {
    if (!S.editing) return;
    const ed = S.editing; const el = ed.el; const before = ed.before;
    S.editing = null;
    E.textHint.hidden = true;
    E.textBar.hidden = true;
    try { if (el && el.isConnected) { el.removeAttribute('contenteditable'); el.removeAttribute('data-zj-editing'); } } catch { /* ignore */ }
    if (!el || !el.isConnected) return;
    if (!commit) {
      if (el.outerHTML !== before) {
        try { el.outerHTML = before; } catch { /* ignore */ }
        S.sel = [];
        refreshAfterEdit();
      }
      return;
    }
    if (el.outerHTML === before) { refreshOverlay(); return; }
    // 清掉空属性
    if (el.tagName === 'A' && !el.getAttribute('href')) el.removeAttribute('href');
    S.sel = [el];
    record(tl('he.editedText', '修改文字'));
  }
  let _textBarRaf = 0;
  function onDocSelectionChange() {
    if (!S.editing || _textBarRaf) return;
    _textBarRaf = requestAnimationFrame(() => { _textBarRaf = 0; renderTextBar(); });
  }
  function renderTextBar() {
    if (!S.editing || S.preview || !S.win) { E.textBar.hidden = true; return; }
    let sel;
    try { sel = S.win.getSelection(); } catch { sel = null; }
    if (!sel || !sel.rangeCount || sel.isCollapsed) { E.textBar.hidden = true; return; }
    const range = sel.getRangeAt(0);
    const el = S.editing.el;
    if (!el || !el.contains(range.commonAncestorContainer)) { E.textBar.hidden = true; return; }
    let rr;
    try { rr = range.getBoundingClientRect(); } catch { E.textBar.hidden = true; return; }
    const cr = E.canvas.getBoundingClientRect(); const o = stageOrigin();
    const selLeft2 = o.x - cr.left + rr.left * S.scale;
    const selTop2 = o.y - cr.top + rr.top * S.scale;
    const selBottom2 = o.y - cr.top + rr.bottom * S.scale;
    const visible2 = selBottom2 > 0 && selTop2 < cr.height && (selLeft2 + rr.width * S.scale) > 0 && selLeft2 < cr.width;
    if (!visible2) { E.textBar.hidden = true; return; }
    const left = Math.max(6, Math.min(selLeft2, Math.max(6, cr.width - 420)));
    let top = selTop2 - 46;
    if (top < 8) top = selBottom2 + 10;
    top = Math.max(8, Math.min(top, Math.max(8, cr.height - 44)));
    const tb = [
      '<button type="button" class="he-btn he-mini he-tb-b" data-he-textact="bold" title="' + esc(t('he.textBar.bold')) + '" aria-label="' + esc(t('he.textBar.bold')) + '">B</button>',
      '<button type="button" class="he-btn he-mini he-tb-i" data-he-textact="italic" title="' + esc(t('he.textBar.italic')) + '" aria-label="' + esc(t('he.textBar.italic')) + '">I</button>',
      '<button type="button" class="he-btn he-mini he-tb-u" data-he-textact="underline" title="' + esc(t('he.textBar.underline')) + '" aria-label="' + esc(t('he.textBar.underline')) + '">U</button>',
      '<button type="button" class="he-btn he-mini he-tb-s" data-he-textact="strikeThrough" title="' + esc(t('he.textBar.strike')) + '" aria-label="' + esc(t('he.textBar.strike')) + '">S</button>',
      '<input type="color" class="he-tb-color" data-he-textcolor value="#e11d48" title="' + esc(t('he.textBar.color')) + '" aria-label="' + esc(t('he.textBar.color')) + '">',
      '<select class="he-select he-tb-size" data-he-textsize title="' + esc(t('he.textBar.size')) + '" aria-label="' + esc(t('he.textBar.size')) + '"><option value="">' + esc(t('he.textBar.size')) + '</option>' + [12, 14, 16, 18, 20, 24, 28, 32, 40].map((n) => '<option value="' + n + '">' + n + ' px</option>').join('') + '</select>',
      '<button type="button" class="he-btn he-mini" data-he-textact="link" title="' + esc(t('he.textBar.link')) + '">' + esc(t('he.textBar.link')) + '</button>',
      '<button type="button" class="he-btn he-mini" data-he-textact="clear" title="' + esc(t('he.textBar.clear')) + '">' + esc(tl('he.textBar.clear', '清除')) + '</button>',
    ].join('');
    E.textBar.innerHTML = tb;
    E.textBar.style.left = Math.round(left) + 'px';
    E.textBar.style.top = Math.round(top) + 'px';
    E.textBar.hidden = false;
  }
  function runTextExec(act) {
    if (!S.editing) return;
    try { S.win.focus(); } catch { /* ignore */ }
    const d = S.doc;
    try {
      if (act === 'link') { saveRange(); openLinkSheet(); return; }
      if (act === 'clear') { d.execCommand('removeFormat', false, null); }
      else { d.execCommand(act, false, null); }
      refreshOverlay();
      renderTextBar();
    } catch (err) { console.warn('[html-editor] exec', err); }
  }
  function saveRange() {
    try { const s = S.win.getSelection(); if (s && s.rangeCount) S.savedRange = s.getRangeAt(0).cloneRange(); } catch { S.savedRange = null; }
  }
  function restoreRange() {
    try {
      if (!S.savedRange) return false;
      const s = S.win.getSelection(); s.removeAllRanges(); s.addRange(S.savedRange); return true;
    } catch { return false; }
  }
  function applyTextSize(px) {
    if (!S.editing || !px) return;
    try {
      S.win.focus();
      S.doc.execCommand('fontSize', false, '7');
      S.doc.querySelectorAll('font[size="7"]').forEach((f) => {
        const span = S.doc.createElement('span');
        span.setAttribute('style', 'font-size:' + Number(px) + 'px');
        while (f.firstChild) span.appendChild(f.firstChild);
        f.parentNode.replaceChild(span, f);
      });
      refreshOverlay();
    } catch (err) { console.warn(err); }
  }
  function applyTextColor(color) {
    if (!S.editing) return;
    try { S.win.focus(); S.doc.execCommand('foreColor', false, color); } catch { /* ignore */ }
  }
  async function openLinkSheet() {
    const range = S.savedRange;
    openSheet(t('he.textBar.link'), '<div class="he-sheet-pad">' +
      '<label class="he-field"><span>' + esc(t('he.linkUrl')) + '</span><input type="text" class="he-input" id="heLinkUrl" placeholder="https://example.com" value=""></label>' +
      '<p class="he-hint">' + esc(t('he.linkOpenHint')) + '</p>' +
      '<div class="he-sheet-actions">' + '<button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.exportCancel')) + '</button><button type="button" class="he-btn he-primary" id="heLinkOk">' + esc(t('he.contentOk')) + '</button></div></div>',
      () => {
        const inp = $('#heLinkUrl'); if (inp) { inp.focus(); inp.select(); }
        const ok = $('#heLinkOk');
        if (ok) ok.addEventListener('click', () => { const v = ($('#heLinkUrl') || {}).value || ''; closeSheet(); applyLinkFromSheet(v, range); });
      });
  }
  async function applyLinkFromSheet(raw, range) {
    let v = String(raw || '').trim();
    if (!v) return;
    if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|mailto:|tel:)/i.test(v)) {
      const go = await confirmBox(t('he.linkNoScheme'), '', t('he.linkFix'));
      if (!go) return;
      v = 'https://' + v.replace(/^\/+/, '');
    }
    if (S.editing) {
      try {
        S.win.focus();
        if (range) { const s = S.win.getSelection(); s.removeAllRanges(); s.addRange(range); }
        S.doc.execCommand('createLink', false, v);
      } catch (err) { console.warn(err); }
      return;
    }
  }

  /* ============================================================
   * 编辑动作：复制 / 粘贴 / 删除 / 层级 / 成组 / 锁定 / 隐藏 / 样式
   * ============================================================ */
  function ensureAllIds(node) {
    if (!node || node.nodeType !== 1) return;
    if (!TREE_SKIP.has(node.tagName)) ensureId(node);
    node.querySelectorAll('*').forEach((n) => { if (!TREE_SKIP.has(n.tagName)) ensureId(n); });
  }
  function stripIdsDeep(node) {
    if (node.removeAttribute) node.removeAttribute('data-zj-id');
    node.querySelectorAll('[data-zj-id]').forEach((n) => n.removeAttribute('data-zj-id'));
  }
  function insertionPoint(ref) {
    if (!ref || !ref.isConnected) return { parent: S.doc.body, before: null };
    const ok = ['BODY', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'ASIDE', 'HEADER', 'FOOTER', 'NAV', 'LI', 'TD', 'TH', 'BLOCKQUOTE', 'FORM', 'FIGURE', 'DETAILS', 'UL', 'OL', 'TABLE', 'TBODY', 'TR'];
    let r = ref;
    while (r.parentElement && !ok.includes(r.parentElement.tagName)) r = r.parentElement;
    return { parent: r.parentElement || S.doc.body, before: r.nextSibling };
  }
  function insertNodeRaw(node, ref) {
    const p = insertionPoint(ref || (S.sel.length ? S.sel[S.sel.length - 1] : null));
    p.parent.insertBefore(node, p.before);
    ensureAllIds(node);
    return node;
  }
  function insertAndRecord(node, label) {
    insertNodeRaw(node, null);
    S.sel = [node];
    record(label);
    setSel([node]);
    try { node.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* ignore */ }
    return node;
  }
  function actCopy() {
    const els = selElements(); if (!els.length) return;
    S.clipboard = els.map((e) => e.outerHTML);
    toast(t('he.copiedElem'));
  }
  function actPaste() {
    if (!S.clipboard || !S.clipboard.length) { toast(t('he.nothingCopied')); return; }
    const ref = S.sel.length ? S.sel[S.sel.length - 1] : null;
    const inserted = [];
    for (const html of S.clipboard) {
      const tpl = S.doc.createElement('template'); tpl.innerHTML = html;
      const node = tpl.content.firstElementChild; if (!node) continue;
      stripIdsDeep(node);
      insertNodeRaw(node, ref);
      inserted.push(node);
    }
    if (!inserted.length) return;
    S.sel = inserted;
    record(t('he.pastedElem'));
    setSel(inserted);
  }
  function actDuplicate() {
    const els = selElements().filter((e) => !isLocked(e)); if (!els.length) { if (S.sel.length) toast(t('he.lockedToast')); return; }
    const inserted = [];
    for (const el of els) {
      const tpl = S.doc.createElement('template'); tpl.innerHTML = el.outerHTML;
      const node = tpl.content.firstElementChild; if (!node) continue;
      stripIdsDeep(node);
      el.parentElement.insertBefore(node, el.nextSibling);
      ensureAllIds(node);
      inserted.push(node);
    }
    if (!inserted.length) return;
    S.sel = inserted;
    record(t('he.copiedElem'));
    setSel(inserted);
  }
  function actDelete() {
    const els = selElements(); if (!els.length) return;
    const del = [], names = [];
    for (const el of els) {
      if (isLocked(el)) continue;
      // 避免父子同时选中时重复删除
      if (els.some((o) => o !== el && o.contains(el))) continue;
      names.push(elemName(el)); del.push(el);
    }
    if (!del.length) { toast(t('he.lockedToast')); return; }
    for (const el of del) { try { el.remove(); } catch { /* ignore */ } }
    S.sel = [];
    record(t('he.deleted', { what: names[0] + (names.length > 1 ? ' 等 ' + names.length + ' 个' : '') }));
    setSel([]);
  }
  function actLayer(dir) {
    const els = selElements(); if (!els.length) return;
    let any = false;
    for (const el of els) {
      if (isLocked(el)) continue;
      const p = el.parentElement; if (!p) continue;
      if (dir === 'up') { const nx = el.nextElementSibling; if (nx) { p.insertBefore(el, nx.nextElementSibling); any = true; } }
      else if (dir === 'down') { const pv = el.previousElementSibling; if (pv) { p.insertBefore(el, pv); any = true; } }
      else if (dir === 'top') { if (el !== p.lastElementChild) { p.appendChild(el); any = true; } }
      else if (dir === 'bottom') { if (el !== p.firstElementChild) { p.insertBefore(el, p.firstElementChild); any = true; } }
    }
    if (!any) { if (S.sel.some(isLocked)) toast(t('he.lockedToast')); return; }
    S.sel = els;
    record(t('he.menu' + ({ up: 'Up', down: 'Down', top: 'Top', bottom: 'Bottom' }[dir])));
    setSel(els);
  }
  function actGroup() {
    const els = selElements().filter((e) => !isLocked(e));
    if (els.length < 2) return;
    const parent = els[0].parentElement;
    if (!els.every((e) => e.parentElement === parent)) { toast(t('he.groupSameParent')); return; }
    const ordered = Array.from(parent.children).filter((n) => els.includes(n));
    const group = S.doc.createElement('div');
    group.setAttribute('data-zj-group', '1');
    group.setAttribute('style', 'display:block;position:relative');
    parent.insertBefore(group, ordered[0]);
    for (const el of ordered) group.appendChild(el);
    ensureId(group);
    S.sel = [group];
    record(t('he.grouped', { n: ordered.length }));
    setSel([group]);
  }
  function actUngroup() {
    const groups = selElements().filter(isGroupEl);
    if (!groups.length) return;
    const kids = [];
    for (const g of groups) {
      if (isLocked(g)) continue;
      const p = g.parentElement; if (!p) continue;
      for (const c of Array.from(g.children)) { p.insertBefore(c, g); kids.push(c); }
      g.remove();
    }
    if (!kids.length) return;
    S.sel = kids;
    record(t('he.ungrouped'));
    setSel(kids);
  }
  function actLock() {
    const els = selElements(); if (!els.length) return;
    const allLocked = els.every((e) => isLocked(e));
    for (const el of els) {
      if (allLocked) {
        // 只去掉自己这层的锁
        el.removeAttribute('data-zj-lock');
      } else el.setAttribute('data-zj-lock', '1');
    }
    record(allLocked ? t('he.unlock') : t('he.lock'));
    setSel(els);
  }
  function actHide() {
    const els = selElements(); if (!els.length) return;
    const allHidden = els.every((e) => (e.getAttribute('data-zj-hide') || '').split(/\s+/).includes(S.device));
    for (const el of els) {
      const cur = (el.getAttribute('data-zj-hide') || '').split(/\s+/).filter(Boolean);
      let next;
      if (allHidden) next = cur.filter((dv) => dv !== S.device);
      else next = Array.from(new Set(cur.concat([S.device])));
      if (next.length) el.setAttribute('data-zj-hide', next.join(' ')); else el.removeAttribute('data-zj-hide');
    }
    markHidden();
    record(allHidden ? t('he.show') : t('he.hide'));
    setSel(els);
  }
  function actCopyStyle() {
    const els = selElements(); if (!els.length) return;
    S.styleClip = els[0].getAttribute('style') || '';
    toast(t('he.styleCopied'));
  }
  function actPasteStyle() {
    const els = selElements(); if (!els.length || S.styleClip == null) { toast(t('he.noStyle')); return; }
    for (const el of els) {
      if (isLocked(el)) continue;
      if (S.styleClip) el.setAttribute('style', S.styleClip); else el.removeAttribute('style');
    }
    record(t('he.pastedStyle'));
    setSel(els);
  }
  function actResetEl() {
    const els = selElements(); if (els.length !== 1) return;
    const el = els[0]; const id = el.getAttribute('data-zj-id');
    const orig = S.orig.get(id);
    if (!orig) { toast(t('he.noStyle')); return; }
    const tpl = S.doc.createElement('template'); tpl.innerHTML = orig;
    const node = tpl.content.firstElementChild; if (!node) return;
    el.parentNode.replaceChild(node, el);
    S.sel = [node];
    record(t('he.resetElemDone'));
    setSel([node]);
  }
  async function actReplaceImg() {
    const els = selElements(); if (els.length !== 1 || els[0].tagName !== 'IMG') return;
    const el = els[0];
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    try {
      const res = await put('html-pick-image', {});
      if (!res || !res.ok) { toast(tl('he.replaceImgNoApi', t('he.replaceImgFail')) + (res && res.error && res.error.message ? '：' + res.error.message : '')); return; }
      if (!res.data || !res.data.dataUrl) return;
      el.setAttribute('src', res.data.dataUrl);
      el.removeAttribute('srcset');
      if (!el.getAttribute('alt')) el.setAttribute('alt', res.data.name || t('he.add.image'));
      toast(t('he.replaceImgDone'));
      setSel([el]);
      record(t('he.replaceImgDone'));
    } catch (err) {
      toast(t('he.replaceImgFail') + (err && err.message ? '：' + err.message : ''));
    }
  }
  function actAlt() {
    const els = selElements(); if (els.length !== 1) return;
    const el = els[0];
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    openSheet(t('he.writeAlt'), '<div class="he-sheet-pad">' +
      '<label class="he-field"><span>' + esc(t('he.contentAlt')) + '</span><textarea class="he-input" id="heAltInput" rows="3">' + esc(el.getAttribute('alt') || '') + '</textarea></label>' +
      '<div class="he-sheet-actions"><button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.exportCancel')) + '</button><button type="button" class="he-btn he-primary" id="heAltOk">' + esc(tl('he.contentOk', '确定')) + '</button></div></div>',
      () => {
        const inp = $('#heAltInput'); if (inp) inp.focus();
        const ok = $('#heAltOk');
        if (ok) ok.addEventListener('click', () => { const v = ($('#heAltInput') || {}).value || ''; el.setAttribute('alt', v.trim()); closeSheet(); record(t('he.writeAlt')); setSel([el]); });
      });
  }
  function markHidden() {
    if (!S.doc) return;
    S.doc.querySelectorAll('[data-zj-hide]').forEach((n) => {
      const h = (n.getAttribute('data-zj-hide') || '').split(/\s+/);
      n.classList.toggle('zj-hidden-now', h.includes(S.device));
    });
  }
  function actEditText() {
    const els = selElements(); if (els.length !== 1) return;
    const el = els[0];
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    if (el.tagName === 'IMG') { actReplaceImg(); return; }
    if (canEditText(el)) { startEdit(el); return; }
    if (hasTextEditTarget(el)) { focusPanelText(el); return; }
    toast(tl('he.contentNoText', '这个内容里没有可直接修改的文字；可以点画布里的文字、图片或图标，单独修改它们。'));
  }
  function focusPanelText(el) {
    if (!el || !el.isConnected) return;
    if (!S.openSec) S.openSec = new Set();
    S.openSec.add('content');
    renderPanel();
    const f = E.panel && E.panel.querySelector('textarea[data-he-prop="text-run"], [data-he-prop="text"], [data-he-prop="input-value"], [data-he-prop="input-placeholder"], [data-he-prop="textarea-text"]');
    if (!f) return;
    try {
      f.focus({ preventScroll: true });
      f.scrollIntoView({ block: 'nearest' });
    } catch { /* ignore */ }
  }
  function actUnlink() {
    const els = selElements().filter((e) => e.tagName === 'A');
    if (!els.length) return;
    for (const el of els) el.removeAttribute('href');
    record(t('he.linkRemove'));
    setSel(els);
  }

  /* ============================================================
   * 添加内容 / 模板
   * ============================================================ */
  function ZH() { return /^zh/i.test(lang()); }
  function mk(tag, style, html) { const el = S.doc.createElement(tag); if (style) el.setAttribute('style', style); if (html != null) el.innerHTML = html; return el; }
  function mkText(tag, style, text) { const el = S.doc.createElement(tag); if (style) el.setAttribute('style', style); el.textContent = text; return el; }
  function btnStyle() {
    const th = curTheme();
    return 'display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:10px 20px;border:0;border-radius:' + th.radius + ';background:' + th.primary + ';color:' + th.onPrimary + ';font-size:15px;font-weight:600;line-height:1.4;text-decoration:none;cursor:pointer;';
  }
  function buildAddItem(key) {
    const th = curTheme();
    const zh = ZH();
    const S1 = 'font-size:16px;line-height:1.7;margin:0 0 12px;';
    const sm = zh ? '在这里写一段文字，双击就能改。' : 'Write a sentence here — double-click to edit.';
    let el;
    switch (key) {
      case 'heading': el = mkText('h2', 'font-size:30px;line-height:1.3;margin:0 0 12px;color:' + th.primary + ';', zh ? '这里的标题' : 'Your heading here'); break;
      case 'subheading': el = mkText('h3', 'font-size:22px;line-height:1.4;margin:0 0 10px;', zh ? '小标题' : 'Subheading'); break;
      case 'text': el = mkText('p', S1, sm); break;
      case 'image': el = S.doc.createElement('img'); el.setAttribute('src', PLACEHOLDER_IMG); el.setAttribute('alt', t('he.add.image')); el.setAttribute('style', 'display:block;max-width:100%;height:auto;width:320px;border-radius:8px;'); break;
      case 'button': { el = mkText('button', btnStyle(), t('he.add.button')); el.setAttribute('type', 'button'); break; }
      case 'link': { el = mkText('a', 'color:' + th.secondary + ';text-decoration:underline;font-size:16px;', t('he.add.link')); el.setAttribute('href', '#'); break; }
      case 'container': el = mkText('div', 'padding:20px;border:1px dashed ' + th.line + ';border-radius:' + th.radius + ';min-height:56px;background:' + th.bg + ';', sm); break;
      case 'list': {
        el = S.doc.createElement('ul'); el.setAttribute('style', 'margin:0 0 14px;padding-left:22px;line-height:1.9;font-size:16px;');
        (zh ? ['第一项', '第二项', '第三项'] : ['First item', 'Second item', 'Third item']).forEach((x) => { const li = S.doc.createElement('li'); li.textContent = x; el.appendChild(li); });
        break;
      }
      case 'table': {
        el = S.doc.createElement('table'); el.setAttribute('style', 'border-collapse:collapse;width:100%;font-size:15px;margin:0 0 16px;');
        const c1 = zh ? ['列一', '列二', '列三'] : ['Column 1', 'Column 2', 'Column 3'];
        let h = '<tbody><tr>' + c1.map((x) => '<th style="border:1px solid ' + th.line + ';padding:8px 12px;background:' + th.bg + ';text-align:left;">' + x + '</th>').join('') + '</tr>';
        for (let i = 0; i < 2; i++) h += '<tr>' + [1, 2, 3].map((j) => '<td style="border:1px solid ' + th.line + ';padding:8px 12px;">' + (zh ? '内容 ' : 'Cell ') + (i + 1) + '-' + j + '</td>').join('') + '</tr>';
        el.innerHTML = h + '</tbody>';
        break;
      }
      case 'form': {
        el = S.doc.createElement('form'); el.setAttribute('novalidate', ''); el.setAttribute('style', 'display:grid;gap:10px;max-width:420px;padding:20px;border:1px solid ' + th.line + ';border-radius:' + th.radius + ';background:#fff;');
        const inp = 'width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid ' + th.line + ';border-radius:6px;font:inherit;font-size:15px;';
        el.innerHTML = '<label style="display:grid;gap:6px;font-size:14px;">' + (zh ? '你的称呼' : 'Your name') + '<input type="text" name="name" style="' + inp + '"></label>' +
          '<label style="display:grid;gap:6px;font-size:14px;">' + (zh ? '邮箱' : 'Email') + '<input type="email" name="email" style="' + inp + '"></label>' +
          '<label style="display:grid;gap:6px;font-size:14px;">' + (zh ? '想说的话' : 'Message') + '<textarea name="message" rows="3" style="' + inp + '"></textarea></label>' +
          '<div><button type="button" style="' + btnStyle() + '">' + (zh ? '提交' : 'Send') + '</button></div>';
        break;
      }
      case 'shape': {
        el = S.doc.createElement('div');
        el.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="120" viewBox="0 0 180 120" style="display:block;max-width:100%;"><rect x="6" y="6" width="168" height="108" rx="12" fill="' + th.bg + '" stroke="' + th.line + '"/><circle cx="62" cy="60" r="28" fill="' + th.primary + '"/><rect x="100" y="40" width="56" height="40" rx="8" fill="' + th.secondary + '"/></svg>';
        break;
      }
      case 'icon': el = mkText('span', 'display:inline-block;font-size:28px;line-height:1;color:' + th.primary + ';', '★'); break;
      case 'divider': { el = S.doc.createElement('hr'); el.setAttribute('style', 'border:0;border-top:1px solid ' + th.line + ';margin:20px 0;'); break; }
      case 'spacer': { el = S.doc.createElement('div'); el.setAttribute('style', 'height:32px;'); el.setAttribute('aria-hidden', 'true'); break; }
      case 'quote': el = mkText('blockquote', 'margin:16px 0;padding:6px 18px;border-left:3px solid ' + th.secondary + ';color:' + th.text + ';font-size:17px;line-height:1.8;', zh ? '把一句值得记住的话放在这里。' : 'Put a line worth remembering here.'); break;
      case 'callout': el = mkText('div', 'margin:14px 0;padding:12px 16px;border-left:4px solid ' + th.primary + ';background:' + th.bg + ';border-radius:6px;font-size:15px;line-height:1.7;', zh ? '这里是提示内容，可以换成重要说明。' : 'A callout for something important.'); break;
      case 'columns2': case 'columns3': {
        el = S.doc.createElement('div'); el.setAttribute('style', 'display:flex;gap:16px;flex-wrap:wrap;margin:14px 0;');
        const n = key === 'columns3' ? 3 : 2;
        for (let i = 0; i < n; i++) el.appendChild(mkText('div', 'flex:1 1 180px;min-width:140px;padding:14px;background:' + th.bg + ';border-radius:8px;line-height:1.7;font-size:15px;', (zh ? '第 ' + (i + 1) + ' 栏' : 'Column ' + (i + 1)) + ' · ' + sm));
        break;
      }
      case 'card': {
        el = mk('div', 'padding:18px;border:1px solid ' + th.line + ';border-radius:12px;background:#fff;box-shadow:' + shadowValue('small') + ';margin:0 0 14px;max-width:360px;',
          '<h3 style="margin:0 0 8px;font-size:19px;">' + (zh ? '卡片标题' : 'Card title') + '</h3><p style="margin:0;line-height:1.7;font-size:15px;">' + sm + '</p>');
        break;
      }
      case 'navbar': {
        el = S.doc.createElement('nav'); el.setAttribute('style', 'display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 20px;background:#fff;border-bottom:1px solid ' + th.line + ';flex-wrap:wrap;');
        el.innerHTML = '<a href="#" style="font-weight:700;font-size:18px;color:' + th.primary + ';text-decoration:none;">' + (zh ? '品牌名称' : 'Brand') + '</a><div style="display:flex;gap:18px;flex-wrap:wrap;"><a href="#" style="color:' + th.text + ';text-decoration:none;font-size:15px;">' + (zh ? '首页' : 'Home') + '</a><a href="#" style="color:' + th.text + ';text-decoration:none;font-size:15px;">' + (zh ? '服务' : 'Services') + '</a><a href="#" style="color:' + th.text + ';text-decoration:none;font-size:15px;">' + (zh ? '联系我们' : 'Contact') + '</a></div>';
        break;
      }
      case 'footer': {
        el = mk('footer', 'padding:22px 16px;text-align:center;color:' + th.text + ';border-top:1px solid ' + th.line + ';font-size:14px;line-height:1.7;', '© ' + new Date().getFullYear() + ' ' + (zh ? '在这里写版权信息' : 'Your copyright here'));
        break;
      }
      case 'video': {
        el = mk('div', 'padding:22px;border:1px dashed ' + th.line + ';border-radius:8px;text-align:center;color:#6b7280;font-size:14px;background:' + th.bg + ';', esc(t('he.add.video')) + ' — ' + (zh ? '这个版本还不能在这里插入视频，先放了一个占位块。你可以在「检查」里看到它。' : 'Video embedding isn\'t available in this version yet; this is a placeholder.'));
        el.setAttribute('data-zj-placeholder', 'video');
        break;
      }
      case 'map': {
        el = mk('div', 'padding:22px;border:1px dashed ' + th.line + ';border-radius:8px;text-align:center;color:#6b7280;font-size:14px;background:' + th.bg + ';', esc(t('he.add.mapOff')));
        el.setAttribute('data-zj-placeholder', 'map');
        break;
      }
      default: el = mkText('p', S1, sm);
    }
    ensureAllIds(el);
    return el;
  }
  function buildTemplate(key) {
    const th = curTheme(); const zh = ZH();
    const sec = (style, inner) => { const s = S.doc.createElement('section'); s.setAttribute('style', style); s.innerHTML = inner; return s; };
    const c = 'padding:18px;border:1px solid ' + th.line + ';border-radius:12px;background:#fff;';
    switch (key) {
      case 'banner':
        return sec('padding:52px 28px;border-radius:16px;text-align:center;background:linear-gradient(135deg,' + th.primary + ',' + th.secondary + ');color:#fff;margin:0 0 24px;',
          '<h1 style="margin:0 0 14px;font-size:36px;line-height:1.25;color:#fff;">' + (zh ? '一句话说清你能帮上什么' : 'Say what you do in one line') + '</h1>' +
          '<p style="margin:0 auto 22px;max-width:560px;font-size:17px;line-height:1.7;opacity:.92;color:#fff;">' + (zh ? '给访客一个继续看下去的理由：你做了什么、为谁做、下一步做什么。' : 'Give visitors a reason to keep reading: what you do, for whom, and what to do next.') + '</p>' +
          '<a href="#" style="display:inline-block;padding:11px 26px;border-radius:' + th.radius + ';background:#fff;color:' + th.primary + ';font-weight:600;text-decoration:none;">' + (zh ? '了解详情' : 'Learn more') + '</a>');
      case 'services': {
        const items = zh ? [['品牌设计', '从标志到整套视觉，让第一眼就记住你。'], ['网站搭建', '清晰的结构、顺手的体验，手机上也好用。'], ['内容策划', '把想说的话整理成读者愿意看下去的文字。']] : [['Brand design', 'From logo to a full visual system people remember.'], ['Websites', 'Clear structure, easy navigation, good on phones too.'], ['Content', 'Turn what you want to say into words people read.']];
        return sec('padding:8px 0 20px;margin:0 0 20px;',
          '<h2 style="margin:0 0 18px;font-size:26px;text-align:center;color:' + th.primary + ';">' + (zh ? '我们提供的服务' : 'What we offer') + '</h2><div style="display:flex;gap:16px;flex-wrap:wrap;">' +
          items.map(([a, b]) => '<div style="flex:1 1 200px;padding:18px;border:1px solid ' + th.line + ';border-radius:12px;background:' + th.bg + ';"><h3 style="margin:0 0 8px;font-size:19px;">' + a + '</h3><p style="margin:0 0 12px;line-height:1.7;font-size:15px;">' + b + '</p><a href="#" style="color:' + th.secondary + ';font-weight:600;text-decoration:none;">' + (zh ? '了解更多 →' : 'Learn more →') + '</a></div>').join('') + '</div>');
      }
      case 'features3': {
        const items = zh ? [['快速上手', '打开就能看懂，不用学习。'], ['本机处理', '文件留在你的电脑里。'], ['双语文案', '中文和英文随你选。']] : [['Easy start', 'Opens and makes sense right away.'], ['On your computer', 'Files stay on your machine.'], ['Two languages', 'Chinese or English, your pick.']];
        return sec('padding:8px 0 20px;', '<h2 style="margin:0 0 18px;font-size:26px;text-align:center;color:' + th.primary + ';">' + (zh ? '为什么选我们' : 'Why choose us') + '</h2><div style="display:flex;gap:16px;flex-wrap:wrap;">' +
          items.map(([a, b], i) => '<div style="flex:1 1 190px;padding:18px;border:1px solid ' + th.line + ';border-radius:12px;text-align:center;background:' + th.bg + ';"><div style="width:44px;height:44px;line-height:44px;margin:0 auto 10px;border-radius:50%;background:' + th.primary + ';color:#fff;font-weight:700;">' + (i + 1) + '</div><h3 style="margin:0 0 6px;font-size:18px;">' + a + '</h3><p style="margin:0;font-size:14px;line-height:1.7;">' + b + '</p></div>').join('') + '</div>');
      }
      case 'pricing': {
        const plans = zh ? [['基础版', '¥0', '个人使用 · 基础功能', '免费开始'], ['进阶版', '¥29', '全部功能 · 优先支持', '选择进阶'], ['团队版', '¥99', '多人协作 · 专属服务', '联系我们']] : [['Basic', '$0', 'Personal use · core features', 'Start free'], ['Plus', '$29', 'All features · priority support', 'Choose Plus'], ['Team', '$99', 'For teams · dedicated help', 'Contact us']];
        return sec('padding:8px 0 20px;', '<h2 style="margin:0 0 18px;font-size:26px;text-align:center;color:' + th.primary + ';">' + (zh ? '价格方案' : 'Pricing') + '</h2><div style="display:flex;gap:16px;flex-wrap:wrap;">' +
          plans.map(([a, p, b, cta], i) => '<div style="flex:1 1 190px;padding:20px;border:1px solid ' + (i === 1 ? th.primary : th.line) + ';border-radius:12px;background:#fff;text-align:center;"><h3 style="margin:0 0 6px;font-size:18px;">' + a + '</h3><div style="font-size:30px;font-weight:700;color:' + th.primary + ';margin:6px 0 10px;">' + p + '</div><p style="margin:0 0 14px;font-size:14px;line-height:1.7;">' + b + '</p><a href="#" style="display:inline-block;padding:8px 18px;border-radius:' + th.radius + ';background:' + (i === 1 ? th.primary : th.bg) + ';color:' + (i === 1 ? '#fff' : th.primary) + ';text-decoration:none;font-weight:600;">' + cta + '</a></div>').join('') + '</div>');
      }
      case 'faq': {
        const qs = zh ? [['这个服务适合谁？', '适合想自己动手整理网页内容、又不想学代码的人。'], ['修改会丢吗？', '每次修改都会自动保存草稿，导出前还能随时回到之前的样子。'], ['能在手机上打开吗？', '导出的网页是标准的 HTML 文件，在电脑和手机浏览器里都能看。']] : [['Who is this for?', 'For people who want to tidy up a web page themselves without writing code.'], ['Will my edits be lost?', 'Drafts save automatically, and you can go back to earlier versions at any time.'], ['Does it work on phones?', 'The exported page is standard HTML and opens in any modern browser.']];
        return sec('padding:8px 0 20px;', '<h2 style="margin:0 0 16px;font-size:26px;color:' + th.primary + ';">' + (zh ? '常见问题' : 'FAQ') + '</h2>' +
          qs.map(([q, a]) => '<details style="margin:0 0 10px;padding:12px 16px;border:1px solid ' + th.line + ';border-radius:10px;background:' + th.bg + ';"><summary style="font-weight:600;cursor:pointer;">' + q + '</summary><p style="margin:8px 0 0;line-height:1.7;font-size:15px;">' + a + '</p></details>').join(''));
      }
      case 'reviews': {
        const rs = zh ? [['“改完就导出了，比想象中简单得多。”', '小林 · 独立店主'], ['“不用安装额外的软件，网页里的字直接就能改。”', '陈女士 · 行政']] : [['"Edited and exported — far easier than I expected."', 'Lin · small shop owner'], ['"No extra software to install; I just edited the words on the page."', 'Ms. Chen · office admin']];
        return sec('padding:8px 0 20px;', '<h2 style="margin:0 0 16px;font-size:26px;color:' + th.primary + ';">' + (zh ? '大家怎么说' : 'What people say') + '</h2><div style="display:flex;gap:16px;flex-wrap:wrap;">' +
          rs.map(([q, a]) => '<blockquote style="flex:1 1 240px;margin:0;padding:18px;border-left:3px solid ' + th.secondary + ';background:' + th.bg + ';border-radius:0 10px 10px 0;"><p style="margin:0 0 10px;font-size:16px;line-height:1.8;">' + q + '</p><footer style="font-size:13px;color:#6b7280;">' + a + '</footer></blockquote>').join('') + '</div>');
      }
      case 'team': {
        const ms = zh ? [['王敏', '设计负责人'], ['李想', '前端工程师'], ['周雨', '内容策划'], ['赵川', '客户服务']] : [['Mia Wang', 'Design lead'], ['Leo Li', 'Front-end engineer'], ['Yu Zhou', 'Content'], ['Chuan Zhao', 'Customer care']];
        return sec('padding:8px 0 20px;', '<h2 style="margin:0 0 16px;font-size:26px;text-align:center;color:' + th.primary + ';">' + (zh ? '团队成员' : 'Our team') + '</h2><div style="display:flex;gap:16px;flex-wrap:wrap;justify-content:center;">' +
          ms.map(([n, r], i) => '<div style="flex:1 1 150px;max-width:190px;text-align:center;padding:16px;border:1px solid ' + th.line + ';border-radius:12px;background:#fff;"><div style="width:56px;height:56px;line-height:56px;margin:0 auto 10px;border-radius:50%;background:' + th.bg + ';color:' + th.primary + ';font-weight:700;font-size:20px;">' + n.charAt(0) + '</div><div style="font-weight:600;">' + n + '</div><div style="font-size:13px;color:#6b7280;margin-top:4px;">' + r + '</div></div>').join('') + '</div>');
      }
      case 'contact': {
        const inp = 'width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid ' + th.line + ';border-radius:6px;font:inherit;font-size:15px;';
        return sec('padding:8px 0 20px;max-width:560px;', '<h2 style="margin:0 0 14px;font-size:26px;color:' + th.primary + ';">' + (zh ? '联系我们' : 'Contact us') + '</h2>' +
          '<form novalidate style="display:grid;gap:10px;padding:20px;border:1px solid ' + th.line + ';border-radius:12px;background:#fff;">' +
          '<label style="display:grid;gap:6px;font-size:14px;">' + (zh ? '称呼' : 'Name') + '<input type="text" style="' + inp + '"></label>' +
          '<label style="display:grid;gap:6px;font-size:14px;">' + (zh ? '邮箱' : 'Email') + '<input type="email" style="' + inp + '"></label>' +
          '<label style="display:grid;gap:6px;font-size:14px;">' + (zh ? '留言' : 'Message') + '<textarea rows="4" style="' + inp + '"></textarea></label>' +
          '<div><button type="button" style="' + btnStyle() + '">' + (zh ? '发送' : 'Send') + '</button></div></form>');
      }
      case 'footer': {
        return sec('padding:26px 16px;border-top:1px solid ' + th.line + ';text-align:center;font-size:14px;line-height:1.9;color:' + th.text + ';margin-top:24px;',
          '<div style="font-weight:700;font-size:17px;color:' + th.primary + ';margin-bottom:6px;">' + (zh ? '品牌名称' : 'Brand name') + '</div>' +
          '<div><a href="#" style="color:' + th.text + ';text-decoration:none;margin:0 8px;">' + (zh ? '首页' : 'Home') + '</a><a href="#" style="color:' + th.text + ';text-decoration:none;margin:0 8px;">' + (zh ? '关于我们' : 'About') + '</a><a href="#" style="color:' + th.text + ';text-decoration:none;margin:0 8px;">' + (zh ? '联系我们' : 'Contact') + '</a></div>' +
          '<div style="margin-top:8px;font-size:13px;color:#6b7280;">© ' + new Date().getFullYear() + ' ' + (zh ? '保留所有权利' : 'All rights reserved') + '</div>');
      }
      default: return null;
    }
  }

  /* ============================================================
   * 属性面板
   * ============================================================ */
  function cssColor(v) {
    if (!v) return '#000000';
    const s = String(v).trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(s)) return ('#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3]).toLowerCase();
    const m = s.match(/^rgba?\(([^)]+)\)$/i);
    if (m) {
      const p = m[1].split(/[,\s/]+/).map((x) => parseFloat(x));
      if (p.length >= 3) return '#' + [p[0], p[1], p[2]].map((n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0')).join('');
    }
    return '#000000';
  }
  function fRow(label, control, hint) {
    return '<div class="he-field"><label class="he-flabel">' + esc(label) + '</label><div class="he-fctl">' + control + (hint ? '<div class="he-hint">' + esc(hint) + '</div>' : '') + '</div></div>';
  }
  function inpNum(prop, value, attrs) { return '<input type="number" class="he-input he-num" data-he-prop="' + prop + '" value="' + esc(value == null ? '' : value) + '" step="1"' + (attrs || '') + '>'; }
  function inpText(prop, value, ph) { return '<input type="text" class="he-input" data-he-prop="' + prop + '" value="' + esc(value == null ? '' : value) + '"' + (ph ? ' placeholder="' + esc(ph) + '"' : '') + '>'; }
  function inpChk(prop, checked, label) { return '<label class="he-chk"><input type="checkbox" data-he-prop="' + prop + '"' + (checked ? ' checked' : '') + '> ' + esc(label || '') + '</label>'; }
  function inpColor(prop, value) { return '<input type="color" class="he-color" data-he-prop="' + prop + '" value="' + esc(cssColor(value)) + '">'; }
  function inpSel(prop, value, opts) {
    return '<select class="he-select" data-he-prop="' + prop + '">' + opts.map((o) => '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(value) ? ' selected' : '') + '>' + esc(o[1]) + '</option>').join('') + '</select>';
  }
  function fBtn(act, label, cls, extra) {
    return '<button type="button" class="he-btn he-mini' + (cls ? ' ' + cls : '') + '" data-he-act="' + act + '"' + (extra || '') + '>' + esc(label) + '</button>';
  }
  function sec(key, title, body) {
    const open = S.openSec.has(key);
    return '<section class="he-sec"><button type="button" class="he-sec-head' + (open ? ' open' : '') + '" data-he-sec="' + key + '" aria-expanded="' + (open ? 'true' : 'false') + '"><span>' + esc(title) + '</span><span class="he-sec-ico">' + (open ? '▾' : '▸') + '</span></button>' + (open ? '<div class="he-sec-body">' + body + '</div>' : '') + '</section>';
  }
  function n2(v) { const x = parseFloat(v); return isFinite(x) ? Math.round(x * 100) / 100 : 0; }
  function fontOptions(current) {
    const opts = [['', t('he.fontSystem')], ['sans', t('he.fontSans')], ['serif', t('he.fontSerif')], ['round', t('he.fontRound')], ['mono', t('he.fontMono')]];
    const match = opts.find((o) => FONTS[o[0]] === current);
    if (!match && current) opts.push(['__custom', current.split(',')[0].replace(/["']/g, '').trim()]);
    return opts;
  }

  function sectionContent(els) {
    const one = els.length === 1; const el = els[0];
    let h = '';
    if (!one) { S.textRuns = []; S.textRunOwner = null; return '<p class="he-hint">' + esc(tl('he.panelMulti', '已选 ' + els.length + ' 个内容。这里的改动会一起应用。')) + '</p>'; }
    const tg = (el.tagName || '').toLowerCase();
    const runs = collectTextRuns(el);
    S.textRuns = runs;
    S.textRunOwner = el;
    if (tg === 'img') {
      h += fRow(t('he.contentImg'), '<div class="he-row">' + fBtn('replaceImg', t('he.replaceImg')) + '</div>');
      h += fRow(t('he.contentAlt'), inpText('alt', el.getAttribute('alt') || '', t('he.contentAlt')), !el.getAttribute('alt') ? t('he.contentAltEmpty') : '');
    } else if (el.getAttribute('data-zj-placeholder')) {
      h += '<p class="he-hint">' + esc(el.textContent || '') + '</p>' + fRow(tl('he.panelActions', '操作'), fBtn('delete', t('he.menuDelete'), 'he-danger'));
    } else if (tg === 'input') {
      const tp = (el.getAttribute('type') || 'text').toLowerCase();
      if (['button', 'submit', 'reset'].includes(tp)) {
        h += fRow(t('he.contentButtonText'), '<input type="text" class="he-input" data-he-prop="input-value" value="' + esc(el.getAttribute('value') || el.value || '') + '">');
      } else if (['checkbox', 'radio', 'hidden', 'file', 'image', 'range', 'color'].includes(tp)) {
        h += '<p class="he-hint">' + esc(tl('he.inputNoText', '这种表单控件本身没有可直接修改的文字；它旁边的说明文字可以在画布里点选修改。')) + '</p>';
      } else {
        h += fRow(tl('he.inputPlaceholder', '提示文字'), '<input type="text" class="he-input" data-he-prop="input-placeholder" value="' + esc(el.getAttribute('placeholder') || '') + '" placeholder="' + esc(tl('he.inputPlaceholderPh', '输入框没填内容时显示的文字')) + '">');
        h += fRow(tl('he.inputValue', '当前内容'), '<input type="text" class="he-input" data-he-prop="input-value" value="' + esc(el.getAttribute('value') || el.value || '') + '">');
      }
    } else if (tg === 'textarea') {
      h += fRow(t('he.contentText'), '<textarea class="he-input he-textarea" data-he-prop="textarea-text" rows="4">' + esc(el.textContent || el.value || '') + '</textarea>');
    } else if (tg === 'svg' && !runs.length) {
      h += fRow(t('he.contentImg'), '<p class="he-hint">' + esc(tl('he.svgNote', '矢量图形可以在画布上拖动、缩放和改颜色。')) + '</p>');
    } else if (el.children.length === 0 && !['img', 'svg', 'video', 'audio', 'iframe', 'hr', 'br', 'input', 'select', 'textarea', 'table', 'form', 'ul', 'ol', 'canvas'].includes(tg)) {
      const text = el.textContent || '';
      let label = t('he.contentText');
      if (tg === 'a') label = t('he.contentLinkText');
      else if (tg === 'button' || el.getAttribute('role') === 'button') label = t('he.contentButtonText');
      h += fRow(label, '<textarea class="he-input he-textarea" data-he-prop="text" rows="3">' + esc(text) + '</textarea>', '');
    } else if (runs.length) {
      if (tg === 'svg') h += '<p class="he-hint">' + esc(tl('he.svgNote', '矢量图形可以在画布上拖动、缩放和改颜色。')) + '</p>';
      if (tg === 'select') h += '<p class="he-hint">' + esc(tl('he.selectNote', '下面列出每个选项的文字，修改只影响对应的选项。')) + '</p>';
      h += '<p class="he-hint">' + esc(tl('he.contentPartsNote', '这块内容包含多个部分。下面逐段列出其中的文字，改哪段只动哪段，原有样式、图标和链接都会保留。')) + '</p>';
      const ownerId = el.getAttribute('data-zj-id') || '';
      runs.forEach((run, idx) => {
        const label = textRunLabel(run, el);
        const control = '<textarea class="he-input he-textarea" data-he-prop="text-run" data-he-run="' + idx + '" data-he-owner="' + esc(ownerId) + '" rows="2">' + esc(run.node.nodeValue || '') + '</textarea>';
        h += fRow(label, control, '');
      });
      if (tg === 'select') {
        const groups = [...el.querySelectorAll('optgroup')];
        groups.forEach((group, idx) => {
          h += fRow(tl('he.optgroupLabel', '选项组名'), '<input type="text" class="he-input" data-he-prop="optgroup-label" data-he-group="' + idx + '" value="' + esc(group.getAttribute('label') || '') + '">', '');
        });
      }
    } else {
      h += '<p class="he-hint">' + esc(tl('he.contentNoText', '这个内容里没有可直接修改的文字；可以点画布里的文字、图片或图标，单独修改它们。')) + '</p>';
    }
    return h;
  }
  function sectionAppearance(els) {
    const el = els[0];
    const cs = S.win.getComputedStyle(el);
    let h = '';
    // 字体
    const ff = el.style.fontFamily || '';
    const fopts = fontOptions(ff);
    h += fRow(t('he.font'), inpSel('font', ff || '', fopts));
    h += '<div class="he-grid2">' + fRow(t('he.fontSize'), inpNum('font-size', Math.round(n2(cs.fontSize)), ' min="6" max="240"')) + fRow(t('he.lineHeight'), inpNum('line-height', cs.lineHeight === 'normal' ? '' : n2(cs.lineHeight), ' step="0.1"')) + '</div>';
    h += '<div class="he-row he-checks">' + inpChk('bold', n2(cs.fontWeight) >= 600, t('he.bold')) + inpChk('italic', cs.fontStyle === 'italic', t('he.italic')) + inpChk('underline', /underline/.test(cs.textDecorationLine || cs.textDecoration || ''), t('he.underline')) + inpChk('strike', /line-through/.test(cs.textDecorationLine || cs.textDecoration || ''), t('he.strike')) + '</div>';
    h += fRow(t('he.textColor'), '<div class="he-row">' + inpColor('color', cs.color) + '</div>');
    h += fRow(t('he.align'), '<div class="he-row he-btnrow">' +
      '<button type="button" class="he-btn he-mini' + (cs.textAlign === 'left' || cs.textAlign === 'start' || !cs.textAlign ? ' on' : '') + '" data-he-act="align" data-val="left" title="' + esc(t('he.alignLeft')) + '">' + esc(t('he.alignLeft')) + '</button>' +
      '<button type="button" class="he-btn he-mini' + (cs.textAlign === 'center' ? ' on' : '') + '" data-he-act="align" data-val="center">' + esc(t('he.alignCenter')) + '</button>' +
      '<button type="button" class="he-btn he-mini' + (cs.textAlign === 'right' || cs.textAlign === 'end' ? ' on' : '') + '" data-he-act="align" data-val="right">' + esc(t('he.alignRight')) + '</button></div>');
    h += fRow(t('he.letterSpacing'), inpNum('letter-spacing', n2(cs.letterSpacing), ' step="0.1"'));
    // 背景
    const bgc = cssColor(cs.backgroundColor);
    h += '<div class="he-sub">' + esc(t('he.background')) + '</div>';
    h += fRow(t('he.bgColor'), '<div class="he-row">' + inpColor('background-color', bgc) + fBtn('bgNone', t('he.bgNone')) + '</div>');
    h += fRow(t('he.bgGradient'), '<div class="he-row">' + inpColor('gradFrom', curTheme().primary) + '<span class="he-hint">' + esc(t('he.bgGradFrom')) + '</span>' + inpColor('gradTo', curTheme().secondary) + '<span class="he-hint">' + esc(t('he.bgGradTo')) + '</span></div>');
    // 边框
    const bw = n2(cs.borderTopWidth) || 0;
    const bstyle = cs.borderTopStyle === 'none' ? 'none' : (cs.borderTopStyle === 'dashed' || cs.borderTopStyle === 'dotted' ? 'dashed' : 'solid');
    h += '<div class="he-sub">' + esc(t('he.border')) + '</div>';
    h += fRow(t('he.borderWidth'), inpNum('border-width', bw, ' min="0" max="40"'));
    h += '<div class="he-grid2">' + fRow(tl('he.borderStyle', '样式'), inpSel('border-style', bstyle, [['none', t('he.borderNone')], ['solid', t('he.borderSolid')], ['dashed', '虚' + t('he.borderSolid')/* 虚线 */]])) + fRow(t('he.borderColor'), inpColor('border-color', cs.borderTopColor)) + '</div>';
    h += '<div class="he-grid2">' + fRow(t('he.radius'), inpNum('radius', n2(cs.borderRadius), ' min="0" max="200"')) + fRow(t('he.shadow'), inpSel('shadow', shadowName(cs.boxShadow), [['none', t('he.shadowNone')], ['small', t('he.shadowSmall')], ['medium', t('he.shadowMedium')], ['large', t('he.shadowLarge')]])) + '</div>';
    const op = Math.round(n2(cs.opacity) * 100);
    h += fRow(t('he.opacity'), '<div class="he-row"><input type="range" class="he-range" data-he-prop="opacity" min="0" max="100" value="' + (isFinite(op) ? op : 100) + '"><span class="he-range-val" data-op-val>' + (isFinite(op) ? op : 100) + '%</span></div>');
    return h;
  }
  function sectionSpacing(els) {
    const el = els[0]; const cs = S.win.getComputedStyle(el);
    const p = (s) => Math.round(n2(cs[s]));
    let h = '<div class="he-sub">' + esc(t('he.padding')) + '</div><div class="he-grid4">' +
      fRow(t('he.top'), inpNum('padding-top', p('paddingTop'), ' min="0"')) + fRow(t('he.right'), inpNum('padding-right', p('paddingRight'), ' min="0"')) + fRow(t('he.bottom'), inpNum('padding-bottom', p('paddingBottom'), ' min="0"')) + fRow(t('he.left'), inpNum('padding-left', p('paddingLeft'), ' min="0"')) + '</div>';
    h += '<div class="he-sub">' + esc(t('he.margin')) + '</div><div class="he-grid4">' +
      fRow(t('he.top'), inpNum('margin-top', p('marginTop'))) + fRow(t('he.right'), inpNum('margin-right', p('marginRight'))) + fRow(t('he.bottom'), inpNum('margin-bottom', p('marginBottom'))) + fRow(t('he.left'), inpNum('margin-left', p('marginLeft'))) + '</div>';
    h += fRow(t('he.spacingPreset'), '<div class="he-row he-btnrow">' + fBtn('spacing', t('he.spacingCompact'), '', ' data-val="compact"') + fBtn('spacing', t('he.spacingNormal'), '', ' data-val="normal"') + fBtn('spacing', t('he.spacingLoose'), '', ' data-val="loose"') + '</div>');
    return h;
  }
  function sectionLayout(els) {
    const el = els[0];
    let h = '';
    h += '<div class="he-grid2">' + fRow(t('he.width'), inpText('width', el.style.width || '', t('he.auto'))) + fRow(t('he.height'), inpText('height', el.style.height || '', t('he.auto'))) + '</div>';
    const free = el.style.position === 'absolute' || el.style.position === 'fixed';
    h += '<div class="he-row">' + inpChk('freePosition', free, t('he.freePosition')) + '</div><div class="he-hint">' + esc(t('he.freePositionHint')) + '</div>';
    h += fRow(t('he.menuUp') + ' / ' + t('he.menuDown'), '<div class="he-row he-btnrow">' + fBtn('layerUp', '↑ ' + t('he.menuUp')) + fBtn('layerDown', '↓ ' + t('he.menuDown')) + fBtn('layerTop', t('he.menuTop')) + fBtn('layerBottom', t('he.menuBottom')) + '</div>');
    return h;
  }
  function sectionResponsive(els) {
    const el = els[0];
    const hidden = (dv) => (el.getAttribute('data-zj-hide') || '').split(/\s+/).includes(dv);
    let h = '<div class="he-row he-checks">' + inpChk('show-desktop', !hidden('desktop'), t('he.showDesktop')) + inpChk('show-tablet', !hidden('tablet'), t('he.showTablet')) + inpChk('show-mobile', !hidden('mobile'), t('he.showMobile')) + '</div>';
    h += '<div class="he-hint">' + esc(tl('he.showHint', '取消勾选后，这个内容在对应的屏幕上不显示；编辑时能看到它，但颜色会变淡。')) + '</div>';
    if (S.device !== 'desktop') {
      h += '<div class="he-row">' + inpChk('respOnly', S.respMode, t('he.respMode')) + '</div>';
      if (S.respMode) {
        h += '<div class="he-hint">' + esc(t('he.respModeNote', { device: deviceLabel(S.device) })) + '</div>';
        h += '<div class="he-row">' + fBtn('respClearEl', t('he.respReset'), '', ' data-val="el"') + '</div>';
      }
    }
    return h;
  }
  function sectionLink(els) {
    const el = els[0];
    let h = '';
    if (el.tagName !== 'A') {
      h += '<p class="he-hint">' + esc(tl('he.linkNotLink', '这个内容还不是链接。可以把整块内容变成链接，再设置地址。')) + '</p>';
      h += '<div class="he-row">' + fBtn('makeLink', tl('he.linkMake', '把它变成链接')) + '</div>';
      return h;
    }
    const href = el.getAttribute('href');
    const hasHref = href != null && href !== '';
    let kind = 'none';
    if (hasHref) kind = href.charAt(0) === '#' ? 'anchor' : (/^(?:https?:|mailto:|tel:|\/\/)/i.test(href) ? 'url' : 'file');
    const opts = [['url', t('he.linkUrl')], ['anchor', t('he.linkAnchor')], ['file', t('he.linkFile')], ['none', t('he.linkKindNone')]];
    h += fRow(t('he.linkKind'), inpSel('link-kind', kind, opts));
    if (kind === 'url' || kind === 'file') {
      h += fRow(t('he.linkUrl'), inpText('link-url', hasHref ? href : '', 'https://example.com'));
      if (kind === 'url') h += '<p class="he-hint">' + esc(t('he.linkOpenHint')) + (hasHref && /^https?:/i.test(href) ? ' ' + t('he.linkExtHint') : '') + '</p>';
    } else if (kind === 'anchor') {
      h += fRow(t('he.linkAnchor'), inpText('link-anchor', (href || '').replace(/^#/, ''), 'section-1'));
      h += '<p class="he-hint">' + esc(t('he.linkAnchorHint')) + '</p>';
    } else {
      h += '<p class="he-hint">' + esc(t('he.linkNoneHint')) + '</p>';
    }
    if (hasHref) {
      const tg = el.getAttribute('target') || '_self';
      h += fRow(t('he.linkTarget'), inpSel('link-target', tg, [['_self', t('he.linkTargetSelf')], ['_blank', t('he.linkTargetBlank')]]));
      h += '<div class="he-row">' + fBtn('unlink', t('he.linkRemove')) + '</div>';
    }
    return h;
  }
  function renderPanel() {
    if (!S.doc) { E.panel.innerHTML = ''; return; }
    const els = selElements();
    if (!S.openSec) S.openSec = new Set(['content', 'appearance', 'link']);
    if (!els.length) {
      E.panel.innerHTML = '<div class="he-panel-empty"><h3>' + esc(tl('he.panelPickTitle', '在网页上点选要改的内容')) + '</h3><p>' + esc(tl('he.panelPick', '在中间网页上直接点一下文字、图片或按钮，网页上会出现选框，这里就能改它。')) + '</p><p class="he-hint">' + esc(tl('he.panelPickHow', '双击文字可以直接在网页上改；换图片、改颜色、调大小都在这里。按 Esc 取消选中。')) + '</p></div>' +
        '<section class="he-sec"><div class="he-sec-head open" style="cursor:default"><span>' + esc(tl('he.pageSettings', '页面设置')) + '</span></div><div class="he-sec-body">' + pageSettingsBody() + '</div></section>';
      return;
    }
    const one = els.length === 1;
    const el = els[0];
    const locked = els.some((e) => isLocked(e));
    const hidden = els.some((e) => isHiddenNow(e));
    let h = '';
    h += '<div class="he-panel-head"><h3>' + esc(one ? elemName(el) : t('he.selectBarCount', { n: els.length })) + '</h3><div class="he-panel-headbtns">' + fBtn('layerUp', '↑', '', ' title="' + esc(t('he.menuUp')) + '"') + fBtn('layerDown', '↓', '', ' title="' + esc(t('he.menuDown')) + '"') + fBtn('lockToggle', locked ? t('he.unlock') : t('he.lock')) + fBtn('hideToggle', hidden ? t('he.show') : t('he.hide')) + '</div></div>';
    if (locked) h += '<div class="he-notice he-notice-warn">' + esc(t('he.lockedNotice')) + '</div>';
    if (hidden) h += '<div class="he-notice">' + esc(t('he.hiddenNotice')) + '</div>';
    if (!one) h += '<div class="he-notice">' + esc(tl('he.panelMulti', '已选 ' + els.length + ' 个内容。这里的改动会一起应用。')) + '</div>';
    if (one && el.parentElement && el.parentElement.getAttribute('data-zj-group') === '1') h += '<div class="he-notice">' + esc(t('he.panelGrouped')) + '</div>';
    if (S.scriptHeavy) h += '<div class="he-notice">' + esc(t('he.pageDynNote')) + '</div>';
    h += sec('content', t('he.panelContent'), sectionContent(els));
    h += sec('appearance', t('he.panelAppearance'), sectionAppearance(els));
    h += sec('spacing', t('he.padding') + ' / ' + t('he.margin'), sectionSpacing(els));
    h += sec('layout', tl('he.panelLayout', '尺寸与位置'), sectionLayout(els));
    h += sec('responsive', tl('he.panelResponsive', '响应式与显隐'), sectionResponsive(els));
    h += sec('link', t('he.linkKind'), sectionLink(els));
    h += '<div class="he-panel-foot">' + fBtn('resetEl', t('he.resetElem')) + fBtn('delete', t('he.menuDelete'), 'he-danger') + '</div>';
    E.panel.innerHTML = h;
  }

  /* 页面设置（未选中内容时显示在右侧面板） */
  function pageSettingsBody() {
    const d = S.doc; if (!d) return '';
    const desc = d.querySelector('meta[name="description"]');
    const ff = d.body.style.fontFamily || ''; const fopts = fontOptions(ff);
    return fRow(t('he.pageTitle'), inpText('page-title', d.title || '')) +
      fRow(t('he.pageDesc'), inpText('page-desc', desc ? desc.getAttribute('content') || '' : '')) +
      fRow(t('he.pageBg'), '<div class="he-row">' + inpColor('page-bg', cssColor(S.win.getComputedStyle(d.body).backgroundColor)) + '</div>') +
      fRow(t('he.pageFont'), inpSel('page-font', ff || '', fopts)) +
      '<p class="he-hint">' + esc(t('he.pageNote')) + '</p>' +
      '<p class="he-hint">' + esc(tl('he.pageSingleHint', '一次只编辑一个网页文件。')) + '</p>';
  }
  function renderPagesTab() {
    if (!E.tree) return;
    const d = S.doc; if (!d) { E.tree.innerHTML = ''; return; }
    const desc = d.querySelector('meta[name="description"]');
    const ff = d.body.style.fontFamily || ''; const fopts = fontOptions(ff);
    E.tree.innerHTML = '<div class="he-pages">' +
      '<p class="he-hint">' + esc(t('he.pageSingle')) + '</p>' +
      fRow(t('he.pageTitle'), inpText('page-title', d.title || '')) +
      fRow(t('he.pageDesc'), inpText('page-desc', desc ? desc.getAttribute('content') || '' : '')) +
      fRow(t('he.pageBg'), '<div class="he-row">' + inpColor('page-bg', cssColor(S.win.getComputedStyle(d.body).backgroundColor)) + '</div>') +
      fRow(t('he.pageFont'), inpSel('page-font', ff || '', fopts)) +
      '<p class="he-hint">' + esc(t('he.pageNote')) + '</p>' +
      '<p class="he-hint">' + esc(tl('he.pageSingleHint', '这个版本一次只编辑一个网页文件，不能切换其他页面。')) + '</p>' +
      '</div>';
    E.treeCount.textContent = '1';
  }
  function setLeftTab(tab) {
    if (!E.tabTree || !E.tabPages) return;
    S.leftTab = tab === 'pages' ? 'pages' : 'tree';
    E.tabTree.classList.toggle('on', S.leftTab === 'tree');
    E.tabPages.classList.toggle('on', S.leftTab === 'pages');
    E.tabTree.setAttribute('aria-pressed', S.leftTab === 'tree' ? 'true' : 'false');
    E.tabPages.setAttribute('aria-pressed', S.leftTab === 'pages' ? 'true' : 'false');
    E.pageNote.hidden = true;
    if (S.leftTab === 'pages') renderPagesTab(); else renderTree();
  }
  function renderLeft() { if (S.leftTab === 'pages') renderPagesTab(); else renderTree(); }

  /* ============================================================
   * 属性修改
   * ============================================================ */
  function panelVal(prop) { const i = E.panel.querySelector('[data-he-prop="' + prop + '"]'); return i ? (i.type === 'checkbox' ? i.checked : i.value) : ''; }
  async function applyProp(prop, input) {
    const pages = /^page-/.test(prop);
    const els = pages ? [] : selElements();
    if (!pages && !els.length) return;
    const val = input.type === 'checkbox' ? input.checked : input.value;
    const free = pages ? els : els.filter((e) => !isLocked(e));
    if (!pages && !free.length) { toast(t('he.lockedToast')); renderPanel(); return; }
    const one = free.length === 1; const el = free[0];
    const label = (k, fb) => tl(k, fb);
    switch (prop) {
      case 'text': if (one) { el.textContent = String(val).replace(/\u00a0/g, ' '); record(tl('he.editedText', '修改文字')); } break;
      case 'text-run': {
        if (!one) break;
        const run = (S.textRuns || [])[Number(input.getAttribute('data-he-run'))];
        const ownerId = input.getAttribute('data-he-owner') || '';
        if (!run || !run.node || !run.node.isConnected || !el.contains(run.node)) break;
        if (S.textRunOwner !== el || el.getAttribute('data-zj-id') !== ownerId) break;
        if (isLocked(run.host)) { toast(t('he.lockedToast')); break; }
        const nextVal = String(val).replace(/\u00a0/g, ' ');
        if (run.node.nodeValue !== nextVal) { run.node.nodeValue = nextVal; record(tl('he.editedText', '修改文字')); }
        break;
      }
      case 'input-value': if (one) { const v = String(val).replace(/\u00a0/g, ' '); el.setAttribute('value', v); try { el.value = v; } catch { /* ignore */ } record(tl('he.editedText', '修改文字')); } break;
      case 'input-placeholder': if (one) { const v = String(val); if (v) el.setAttribute('placeholder', v); else el.removeAttribute('placeholder'); record(tl('he.editedText', '修改文字')); } break;
      case 'textarea-text': if (one) { const v = String(val).replace(/\u00a0/g, ' '); el.textContent = v; try { el.value = v; } catch { /* ignore */ } record(tl('he.editedText', '修改文字')); } break;
      case 'optgroup-label': if (one) {
        const gi = Number(input.getAttribute('data-he-group') || '-1');
        const group = el.tagName === 'SELECT' ? el.querySelectorAll('optgroup')[gi] : null;
        if (!group || !el.contains(group)) break;
        if (isLocked(group)) { toast(t('he.lockedToast')); break; }
        const v = String(val).replace(/\u00a0/g, ' ');
        if ((group.getAttribute('label') || '') !== v) { if (v) group.setAttribute('label', v); else group.removeAttribute('label'); record(tl('he.editedText', '修改文字')); }
      } break;
      case 'alt': if (one) { el.setAttribute('alt', val); record(t('he.writeAlt')); } break;
      case 'font': for (const e of free) { const f = FONTS[val]; if (f) e.style.fontFamily = f; else e.style.removeProperty('font-family'); } record(t('he.font')); break;
      case 'font-size': {
        if (String(val).trim() === '') { for (const e of free) e.style.removeProperty('font-size'); record(t('he.fontSize')); break; }
        if (S.respMode && S.device !== 'desktop') { for (const e of free) applyRespRule(e.getAttribute('data-zj-id'), 'font-size', Number(val)); record(t('he.fontSize')); }
        else { for (const e of free) e.style.fontSize = Number(val) + 'px'; record(t('he.fontSize')); }
        break;
      }
      case 'line-height': for (const e of free) { if (val === '') e.style.removeProperty('line-height'); else e.style.lineHeight = String(val); } record(label('he.lineHeight', '行高')); break;
      case 'letter-spacing': for (const e of free) { if (val === '') e.style.removeProperty('letter-spacing'); else e.style.letterSpacing = Number(val) + 'px'; } record(label('he.letterSpacing', '字间距')); break;
      case 'bold': for (const e of free) { if (val) e.style.fontWeight = '700'; else e.style.removeProperty('font-weight'); } record(t('he.bold')); break;
      case 'italic': for (const e of free) { if (val) e.style.fontStyle = 'italic'; else e.style.removeProperty('font-style'); } record(t('he.italic')); break;
      case 'underline': case 'strike': {
        const u = !!panelVal('underline'), st = !!panelVal('strike');
        const deco = [u ? 'underline' : '', st ? 'line-through' : ''].filter(Boolean).join(' ');
        for (const e of free) { if (deco) e.style.textDecoration = deco; else e.style.removeProperty('text-decoration'); }
        record(t('he.underline'));
        break;
      }
      case 'color': for (const e of free) e.style.color = val; record(t('he.textColor')); break;
      case 'background-color': for (const e of free) { e.style.backgroundColor = val; if (/gradient/i.test(e.style.backgroundImage || '')) e.style.backgroundImage = 'none'; } record(t('he.background')); break;
      case 'gradFrom': case 'gradTo': {
        const f = panelVal('gradFrom') || curTheme().primary, tt = panelVal('gradTo') || curTheme().secondary;
        for (const e of free) e.style.backgroundImage = 'linear-gradient(180deg, ' + f + ', ' + tt + ')';
        record(t('he.bgGradient'));
        break;
      }
      case 'border-width': case 'border-style': case 'border-color': {
        const w = String(panelVal('border-width') || '').trim();
        const st = panelVal('border-style') || 'solid';
        const col = panelVal('border-color') || '#000000';
        for (const e of free) {
          if (st === 'none' || w === '' || Number(w) === 0) e.style.border = 'none';
          else e.style.border = Math.max(1, Number(w) || 1) + 'px ' + st + ' ' + col;
        }
        record(t('he.border'));
        break;
      }
      case 'radius': for (const e of free) { if (val === '' || Number(val) === 0) e.style.removeProperty('border-radius'); else e.style.borderRadius = Number(val) + 'px'; } record(t('he.radius')); break;
      case 'shadow': if (val !== 'custom') { const sv = shadowValue(val); for (const e of free) { if (sv) e.style.boxShadow = sv; else e.style.removeProperty('box-shadow'); } record(t('he.shadow')); } break;
      case 'opacity': { const v = Math.max(0, Math.min(100, Number(val))); for (const e of free) { if (v >= 100) e.style.removeProperty('opacity'); else e.style.opacity = String(v / 100); } record(t('he.opacity')); break; }
      case 'width': case 'height': for (const e of free) { const s = String(val).trim(); if (!s) e.style.removeProperty(prop); else e.style[prop] = /^\d+(\.\d+)?$/.test(s) ? s + 'px' : s; } record(prop === 'width' ? t('he.width') : t('he.height')); break;
      case 'freePosition': for (const e of free) e.style.position = val ? 'absolute' : 'relative'; record(t('he.freePosition')); break;
      case 'padding-top': case 'padding-right': case 'padding-bottom': case 'padding-left': case 'margin-top': case 'margin-right': case 'margin-bottom': case 'margin-left': {
        for (const e of free) { const s = String(val).trim(); if (s === '') e.style.removeProperty(prop); else e.style.setProperty(prop, Number(s) + 'px'); }
        record(t('he.padding'));
        break;
      }
      case 'show-desktop': case 'show-tablet': case 'show-mobile': {
        const dv = prop.slice(5);
        for (const e of free) {
          let cur = (e.getAttribute('data-zj-hide') || '').split(/\s+/).filter(Boolean);
          cur = val ? cur.filter((x) => x !== dv) : Array.from(new Set(cur.concat([dv])));
          if (cur.length) e.setAttribute('data-zj-hide', cur.join(' ')); else e.removeAttribute('data-zj-hide');
        }
        markHidden();
        record(val ? t('he.show') : t('he.hide'));
        break;
      }
      case 'respOnly': S.respMode = !!val; showRespControls(); renderPanel(); break;
      case 'link-kind': {
        for (const e of free) {
          if (e.tagName !== 'A') continue;
          const cur = e.getAttribute('href') || '';
          if (val === 'none') e.removeAttribute('href');
          else if (val === 'anchor') { if (cur.charAt(0) !== '#') e.setAttribute('href', '#'); }
          else if (val === 'file') { if (!cur || cur.charAt(0) === '#') e.setAttribute('href', './'); }
          else { if (!cur || cur.charAt(0) === '#') e.setAttribute('href', 'https://'); }
        }
        record(t('he.linkKind'));
        break;
      }
      case 'link-url': {
        let v = String(val || '').trim();
        if (!v) { for (const e of free) if (e.tagName === 'A') e.setAttribute('href', ''); record(t('he.linkUrl')); break; }
        if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\/)/i.test(v)) {
          const ok = await confirmBox(t('he.linkNoScheme'), '', t('he.linkFix'));
          if (!ok) { renderPanel(); break; }
          v = 'https://' + v.replace(/^\/+/, '');
        }
        for (const e of free) if (e.tagName === 'A') e.setAttribute('href', v);
        record(t('he.linkUrl'));
        break;
      }
      case 'link-anchor': for (const e of free) if (e.tagName === 'A') e.setAttribute('href', '#' + String(val || '').replace(/^#/, '')); record(t('he.linkAnchor')); break;
      case 'link-target': for (const e of free) { if (e.tagName !== 'A') continue; if (val === '_blank') { e.setAttribute('target', '_blank'); e.setAttribute('rel', 'noopener'); } else { e.removeAttribute('target'); e.removeAttribute('rel'); } } record(t('he.linkTarget')); break;
      case 'page-title': S.doc.title = String(val); record(t('he.pageTitle')); break;
      case 'page-desc': {
        let m = S.doc.querySelector('meta[name="description"]');
        if (!m) { m = S.doc.createElement('meta'); m.setAttribute('name', 'description'); S.doc.head.appendChild(m); }
        m.setAttribute('content', String(val));
        record(t('he.pageDesc'));
        break;
      }
      case 'page-bg': S.doc.body.style.backgroundColor = val; record(t('he.pageBg')); break;
      case 'page-font': { const f = FONTS[val]; if (f) S.doc.body.style.fontFamily = f; else S.doc.body.style.removeProperty('font-family'); record(t('he.pageFont')); break; }
      default: break;
    }
  }
  function applyPageProp(prop, input) { applyProp(prop, input); }

  function rebuildRespStyle() {
    const st = S.doc && S.doc.getElementById('zj-he-resp'); if (!st) return;
    const rules = [];
    for (const dv of ['tablet', 'mobile']) {
      const mmax = dv === 'mobile' ? 767 : 1023; const mmin = dv === 'mobile' ? 0 : 768;
      const mq = mmin ? '@media (min-width:' + mmin + 'px) and (max-width:' + mmax + 'px)' : '@media (max-width:' + mmax + 'px)';
      let blocks = '';
      const map = (S.resp && S.resp[dv]) || {};
      for (const id of Object.keys(map)) {
        const ps = map[id]; if (!ps) continue;
        const decls = Object.keys(ps).map((p) => p + ': ' + ps[p] + ' !important').join('; ');
        blocks += '\n  [data-zj-id="' + id + '"] { ' + decls + '; }';
      }
      if (blocks) rules.push(mq + ' {' + blocks + '\n}');
    }
    st.textContent = rules.join('\n');
  }

  /* ============================================================
   * 动作分发
   * ============================================================ */
  function handleAction(act, tgt) {
    switch (act) {
      case 'undo': undo(); break;
      case 'redo': redo(); break;
      case 'lockToggle': actLock(); break;
      case 'hideToggle': actHide(); break;
      case 'group': actGroup(); break;
      case 'ungroup': actUngroup(); break;
      case 'lock': actLock(); break;
      case 'unlock': actLock(); break;
      case 'hide': actHide(); break;
      case 'show': actHide(); break;
      case 'copy': actCopy(); break;
      case 'paste': actPaste(); break;
      case 'duplicate': actDuplicate(); break;
      case 'delete': actDelete(); break;
      case 'layerUp': actLayer('up'); break;
      case 'layerDown': actLayer('down'); break;
      case 'layerTop': actLayer('top'); break;
      case 'layerBottom': actLayer('bottom'); break;
      case 'copyStyle': actCopyStyle(); break;
      case 'pasteStyle': actPasteStyle(); break;
      case 'resetEl': actResetEl(); break;
      case 'replaceImg': actReplaceImg(); break;
      case 'alt': actAlt(); break;
      case 'editText': actEditText(); break;
      case 'unlink': actUnlink(); break;
      case 'makeLink': actMakeLink(); break;
      case 'align': {
        const v = tgt.getAttribute('data-val') || 'left';
        const els = selElements().filter((e) => !isLocked(e)); if (!els.length) { toast(t('he.lockedToast')); break; }
        for (const e of els) e.style.textAlign = v;
        record(t('he.align'));
        break;
      }
      case 'spacing': {
        const v = tgt.getAttribute('data-val') || 'normal';
        const map = { compact: '8px 12px', normal: '16px 24px', loose: '32px 48px' };
        const els = selElements().filter((e) => !isLocked(e)); if (!els.length) { toast(t('he.lockedToast')); break; }
        for (const e of els) e.style.padding = map[v] || map.normal;
        record(v === 'compact' ? t('he.spacingCompact') : v === 'loose' ? t('he.spacingLoose') : t('he.spacingNormal'));
        break;
      }
      case 'bgNone': {
        const els = selElements().filter((e) => !isLocked(e)); if (!els.length) break;
        for (const e of els) { e.style.backgroundColor = 'transparent'; e.style.backgroundImage = 'none'; }
        record(t('he.bgNone'));
        break;
      }
      case 'respClearEl': {
        const el = selElements()[0]; if (!el) break;
        const id = el.getAttribute('data-zj-id');
        if (S.resp) for (const dv of ['tablet', 'mobile']) { if (S.resp[dv]) delete S.resp[dv][id]; }
        rebuildRespStyle();
        record(t('he.respReset'));
        break;
      }
      case 'respReset': respResetAll(); break;
      case 'more': {
        const r = E.selBar.getBoundingClientRect();
        openMenu(moreMenuItems(), r.left, r.bottom + 4);
        break;
      }
      default: break;
    }
  }
  function actMakeLink() {
    const els = selElements().filter((e) => !isLocked(e) && e.tagName !== 'A');
    if (els.length !== 1) return;
    const el = els[0];
    const a = S.doc.createElement('a');
    a.setAttribute('href', '#');
    a.setAttribute('style', 'color:inherit;text-decoration:inherit;cursor:pointer');
    ensureId(a);
    el.parentNode.insertBefore(a, el);
    a.appendChild(el);
    S.sel = [a];
    record(tl('he.linkMake', '把它变成链接'));
    setSel([a]);
  }
  function handleMenu(key) {
    switch (key) {
      case 'editText': actEditText(); break;
      case 'replaceImg': actReplaceImg(); break;
      case 'alt': actAlt(); break;
      case 'copy': actCopy(); break;
      case 'paste': actPaste(); break;
      case 'duplicate': actDuplicate(); break;
      case 'delete': actDelete(); break;
      case 'layerUp': case 'layerDown': case 'layerTop': case 'layerBottom': handleAction(key); break;
      case 'group': actGroup(); break;
      case 'ungroup': actUngroup(); break;
      case 'hide': case 'show': actHide(); break;
      case 'lock': case 'unlock': actLock(); break;
      case 'copyStyle': actCopyStyle(); break;
      case 'pasteStyle': actPasteStyle(); break;
      case 'resetEl': actResetEl(); break;
      case 'openFile': openAnother(); break;
      case 'openUrl': openUrlSheet(); break;
      case 'newPage': openNewSheet(); break;
      case 'saveDraft': saveDraftNow(true); break;
      case 'find': openFindBar(); break;
      case 'check': runChecks(); break;
      case 'log': openLogSheet(); break;
      case 'export': openExportSheet(); break;
      case 'preview': togglePreview(); break;
      case 'back': onBack(); break;
      default: break;
    }
  }

  /* ============================================================
   * 顶层事件：点击 / 修改 / 输入
   * ============================================================ */
  function onRootClick(e) {
    const tg = e.target;
    const actEl = tg.closest && tg.closest('[data-he-act]');
    if (actEl) { e.preventDefault(); handleAction(actEl.getAttribute('data-he-act'), actEl); return; }
    const secEl = tg.closest && tg.closest('[data-he-sec]');
    if (secEl) { const k = secEl.getAttribute('data-he-sec'); if (S.openSec.has(k)) S.openSec.delete(k); else S.openSec.add(k); renderPanel(); return; }
    const menuEl = tg.closest && tg.closest('[data-he-menu]');
    if (menuEl) { const key = menuEl.getAttribute('data-he-menu'); closeCtx(); handleMenu(key); return; }
    const itemEl = tg.closest && tg.closest('[data-he-add]');
    if (itemEl) { const key = itemEl.getAttribute('data-he-add'); closeSheet(); insertAndRecord(buildAddItem(key), t('he.inserted', { what: t('he.add.' + key) })); return; }
    const tplEl = tg.closest && tg.closest('[data-he-tpl]');
    if (tplEl) { const key = tplEl.getAttribute('data-he-tpl'); closeSheet(); const node = buildTemplate(key); if (node) insertAndRecord(node, t('he.tpl.inserted', { what: t('he.tpl.' + key) })); return; }
    const themeEl = tg.closest && tg.closest('[data-he-theme]');
    if (themeEl) { const key = themeEl.getAttribute('data-he-theme'); closeSheet(); applyTheme(key); return; }
    const textAct = tg.closest && tg.closest('[data-he-textact]');
    if (textAct) { runTextExec(textAct.getAttribute('data-he-textact')); return; }
    const findEl = tg.closest && tg.closest('[data-he-find]');
    if (findEl && findEl.tagName === 'BUTTON') { handleFind(findEl.getAttribute('data-he-find')); return; }
    const chkEl = tg.closest && tg.closest('[data-he-check]');
    if (chkEl) { handleCheckAction(chkEl.getAttribute('data-he-check'), chkEl.getAttribute('data-key')); return; }
    const logEl = tg.closest && tg.closest('[data-he-log]');
    if (logEl) { openLogSheet(Number(logEl.getAttribute('data-he-log'))); return; }
    const logRestore = tg.closest && tg.closest('[data-he-logrestore]');
    if (logRestore) { restoreLog(Number(logRestore.getAttribute('data-he-logrestore'))); return; }
    const logBack = tg.closest && tg.closest('[data-he-logback]');
    if (logBack) { openLogSheet(null); return; }
    const sheetEl = tg.closest && tg.closest('[data-sheet-cancel]');
    if (sheetEl) { closeSheet(); return; }
    const expEl = tg.closest && tg.closest('[data-export]');
    if (expEl) { handleExportAction(expEl.getAttribute('data-export')); return; }
    const tblEl = tg.closest && tg.closest('[data-table]');
    if (tblEl) { handleTableAction(tblEl.getAttribute('data-table')); return; }
    const newEl = tg.closest && tg.closest('[data-he-new]');
    if (newEl) { createNewPage(newEl.getAttribute('data-he-new')); return; }
    if (tg === E.sheetMask) closeSheet();
  }
  function onRootChange(e) {
    const tg = e.target;
    if (!tg || !tg.getAttribute) return;
    if (tg.hasAttribute('data-export-pdf-size')) { S.exportPdfPage = normPdfPageSize(tg.value); saveExportPrefs(); return; }
    if (tg.hasAttribute('data-export-pdf-landscape')) { S.exportPdfLandscape = !!tg.checked; saveExportPrefs(); return; }
    const prop = tg.getAttribute('data-he-prop');
    if (prop) { if (/^page-/.test(prop)) applyPageProp(prop, tg); else applyProp(prop, tg); return; }
    if (tg.getAttribute('data-he-textsize')) { applyTextSize(tg.value); return; }
    const f = tg.getAttribute('data-he-find');
    if (f === 'cs' || f === 'whole') { S.find.cs = !!(E.findBar.querySelector('[data-he-find="cs"]') || {}).checked; S.find.whole = !!(E.findBar.querySelector('[data-he-find="whole"]') || {}).checked; doFind(); }
    if (tg.name === 'heExportMode') { const keepAllowed = !S.dynamicRendered || S.interactiveCaptured === true; S.exportMode = (tg.value === 'freeze' || !keepAllowed) ? 'freeze' : 'keep'; }
    if (tg.name === 'heExportFmt') {
      const v = tg.value;
      if (!exportFormatOk(v)) return;
      S.exportFormat = v;
      const interactive = exportFormatIsInteractive(v);
      const block = E.sheetBody.querySelector('[data-export-scriptblock]');
      if (block) block.classList.toggle('is-disabled', !interactive);
      const keepAllowed = !S.dynamicRendered || S.interactiveCaptured === true;
      E.sheetBody.querySelectorAll('input[name="heExportMode"]').forEach((r) => {
        r.disabled = !interactive || (r.value === 'keep' && !keepAllowed);
        // 固定格式（PDF/图片）或动态渲染页面总是勾选“固定为现在的样子”；否则恢复用户之前的选择。
        r.checked = interactive ? (keepAllowed ? (r.value === (S.exportMode === 'freeze' ? 'freeze' : 'keep')) : r.value === 'freeze') : r.value === 'freeze';
        const lab = r.closest('.he-fmt'); if (lab) lab.classList.toggle('off', !interactive || (r.value === 'keep' && !keepAllowed));
      });
      const note = E.sheetBody.querySelector('[data-export-fixednote]');
      if (note) note.hidden = interactive;
      const pdfOpts = E.sheetBody.querySelector('[data-export-pdfopts]');
      if (pdfOpts) pdfOpts.hidden = v !== 'pdf';
    }
  }
  let _findTimer = 0;
  function onRootInput(e) {
    const tg = e.target;
    if (!tg || !tg.getAttribute) return;
    const prop = tg.getAttribute('data-he-prop');
    if (prop === 'opacity') {
      const v = Number(tg.value);
      const ov = E.panel.querySelector('[data-op-val]'); if (ov) ov.textContent = v + '%';
      for (const el of selElements()) { if (!isLocked(el)) { if (v >= 100) el.style.removeProperty('opacity'); else el.style.opacity = String(v / 100); } }
      return;
    }
    if (tg.getAttribute('data-he-textcolor')) { applyTextColor(tg.value); return; }
    const f = tg.getAttribute('data-he-find');
    if (f === 'q') { S.find.q = tg.value; clearTimeout(_findTimer); _findTimer = setTimeout(() => doFind(false), 260); return; }
    if (f === 'r') { S.find.replace = tg.value; return; }
    if (tg === E.treeSearch) { S.treeFilter = tg.value; renderLeft(); return; }
    if (tg === E.zoomSel) return;
  }

  /* ============================================================
   * 主工具栏 / 顶栏交互
   * ============================================================ */
  function showBanner(msg) {
    if (!msg) { E.banner.hidden = true; E.banner.innerHTML = ''; return; }
    E.banner.innerHTML = '<span>' + esc(msg) + '</span>';
    E.banner.hidden = false;
    clearTimeout(S.bannerTimer);
    S.bannerTimer = setTimeout(() => { E.banner.hidden = true; E.banner.innerHTML = ''; }, 6000);
  }
  function togglePreview() {
    if (S.interactive) return;
    S.preview = !S.preview;
    E.shell.classList.toggle('he-previewing', S.preview);
    E.previewBtn.classList.toggle('on', S.preview);
    E.previewBtn.setAttribute('aria-pressed', S.preview ? 'true' : 'false');
    E.previewBtn.textContent = S.preview ? t('he.previewOn') : t('he.preview');
    E.previewBanner.hidden = !S.preview;
    if (S.preview) { if (S.editing) finishEdit(true); closeCtx(); }
    refreshOverlay();
    updateStageEmpty();
  }
  /* ============================================================
   * 互动浏览：在隔离 iframe 里运行原网页脚本，点开菜单/弹窗/隐藏页面后再抓取当前画面编辑
   * ============================================================ */
  function interactiveSourceHtml() {
    try { if (S.interactiveCaptured || S.dirty) return serialize('edit'); } catch { /* ignore */ }
    if (S.sourceHtml) return S.sourceHtml;
    try { return serialize('edit'); } catch { return ''; }
  }
  function postInteractive(msg) {
    if (!S.interactive || !S.iaToken) return;
    try { E.frame.contentWindow.postMessage(Object.assign({ [IA_KEY]: S.iaToken }, msg), '*'); } catch { /* ignore */ }
  }
  function renderInteractiveBar() {
    if (!E.iaBar) return;
    if (E.iaPath) E.iaPath.textContent = S.iaPath.length ? t('he.iaPath') + S.iaPath.join(' › ') : t('he.iaPath') + t('he.iaStart');
    if (E.iaEntries) {
      const list = Array.isArray(S.iaEntries) ? S.iaEntries : [];
      const label = '<span class="he-ia-entries-label">' + esc(t('he.iaEntries')) + '</span>';
      E.iaEntries.innerHTML = list.length
        ? label + list.map((e, i) => '<button type="button" class="he-btn he-ia-chip" data-ia-entry="' + i + '" data-testid="he-ia-entry">' + esc(String((e && e.label) || '')) + '</button>').join('')
        : label + '<span class="he-ia-empty">' + esc(t('he.iaNoEntries')) + '</span>';
    }
    if (E.iaExternal) E.iaExternal.checked = !!S.iaAllowExternal;
  }
  function onInteractiveMessage(ev) {
    if (!S.interactive || !ev || !ev.data || ev.data[IA_KEY] !== S.iaToken) return;
    try { if (ev.source !== E.frame.contentWindow) return; } catch { /* ignore */ }
    const d = ev.data;
    if (d.type === 'ready') {
      S.iaReady = true;
      postInteractive({ type: 'rescan' });
    } else if (d.type === 'entries' && Array.isArray(d.entries)) {
      S.iaEntries = d.entries.filter((e) => e && typeof e === 'object').map((e) => ({ label: String(e.label || ''), tag: String(e.tag || '') }));
      renderInteractiveBar();
    } else if (d.type === 'step') {
      const label = String(d.label == null ? '' : d.label).trim();
      if (label) {
        S.iaPath.push(label);
        if (S.iaPath.length > 20) S.iaPath = S.iaPath.slice(-20);
        renderInteractiveBar();
      }
    } else if (d.type === 'notice') {
      toast(String(d.message || ''));
    } else if (d.type === 'captured' && typeof d.html === 'string') {
      const w = S.iaCaptureWait; S.iaCaptureWait = null;
      if (w) w(d.html);
    }
  }
  function iaFrameHeight() { return Math.max(560, Math.min(900, Math.round((window.innerHeight || 900) * 0.72))); }
  async function loadInteractiveFrame() {
    if (!S.interactive) return;
    if (S.iaTimer) { clearTimeout(S.iaTimer); S.iaTimer = 0; }
    S.iaReady = false; S.iaCaptureWait = null; S.iaEntries = [];
    renderInteractiveBar();
    let src = interactiveSourceHtml();
    if (S.entryPath || S.path) {
      try {
        const res = await put('html-inline-assets', { html: src, sourcePath: S.entryPath || S.path });
        if (res && res.ok && res.data && typeof res.data.html === 'string' && res.data.inlined) src = res.data.html;
      } catch { /* 退回原文本：本地外链资源可能在沙箱里不加载 */ }
    }
    if (!S.interactive) return;
    let doc = '';
    try { doc = buildInteractiveDoc(src, { token: S.iaToken, allowExternal: S.iaAllowExternal }); } catch { toast(t('he.iaLoadFailed')); return; }
    let url = '';
    try {
      const r = await put('html-interactive-open', { html: doc, key: S.iaToken });
      if (r && r.ok && r.data && typeof r.data.url === 'string') url = r.data.url;
    } catch { /* ignore */ }
    if (!S.interactive) return;
    if (!url) { toast(t('he.iaLoadFailed')); return; }
    E.overlay.innerHTML = '';
    E.selBar.hidden = true; E.textBar.hidden = true; E.ctx.hidden = true;
    E.frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    E.frame.style.height = iaFrameHeight() + 'px';
    E.frame.removeAttribute('srcdoc');
    E.frame.setAttribute('src', url + (url.indexOf('?') >= 0 ? '&' : '?') + 'v=' + Date.now());
    S.iaTimer = setTimeout(() => { if (S.interactive && !S.iaReady) toast(t('he.iaNotReady')); }, 6000);
  }
  async function enterInteractive() {
    if (S.busy || S.interactive) return;
    if (S.editing) finishEdit(true);
    if (S.preview) togglePreview();
    S.iaEditBefore = '';
    try { S.iaEditBefore = serialize('edit'); } catch { S.iaEditBefore = ''; }
    S.iaToken = 'ia' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    S.iaEntries = []; S.iaPath = []; S.iaReady = false;
    S.interactive = true;
    E.shell.classList.add('he-interacting');
    if (E.interactBtn) { E.interactBtn.classList.add('on'); E.interactBtn.setAttribute('aria-pressed', 'true'); E.interactBtn.textContent = t('he.interactiveOn'); }
    if (E.iaBar) E.iaBar.hidden = false;
    renderInteractiveBar();
    await loadInteractiveFrame();
  }
  function resetInteractiveUi() {
    if (S.iaTimer) { clearTimeout(S.iaTimer); S.iaTimer = 0; }
    S.interactive = false; S.iaReady = false; S.iaCaptureWait = null; S.iaEntries = [];
    E.shell.classList.remove('he-interacting');
    if (E.iaBar) E.iaBar.hidden = true;
    if (E.interactBtn) { E.interactBtn.classList.remove('on'); E.interactBtn.setAttribute('aria-pressed', 'false'); E.interactBtn.textContent = t('he.interactive'); }
    E.frame.setAttribute('sandbox', 'allow-same-origin');
    E.frame.removeAttribute('src');
    E.frame.style.height = '';
  }
  function exitInteractive(restore) {
    if (!S.interactive) return;
    const back = S.iaEditBefore || '';
    resetInteractiveUi();
    if (restore && back) {
      // 退出互动浏览：回到进入前的编辑快照，未导出的修改不丢。
      S.sel = [];
      loadFrameFromHtml(back).then(() => { refreshOverlay(); updateStageEmpty(); updateUndoButtons(); });
    }
  }
  async function restartInteractive() {
    if (!S.interactive) return;
    S.iaPath = []; S.iaReady = false; S.iaEntries = [];
    renderInteractiveBar();
    await loadInteractiveFrame();
  }
  async function captureInteractiveToEdit() {
    if (!S.interactive || S.iaCapturing) return;
    if (!S.iaReady) { toast(t('he.iaNotReady')); return; }
    S.iaCapturing = true;
    try {
    const raw = await new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; S.iaCaptureWait = null; resolve(''); } }, 6000);
      S.iaCaptureWait = (html) => { if (!done) { done = true; clearTimeout(timer); resolve(html); } };
      postInteractive({ type: 'capture' });
    });
    if (!raw) { toast(t('he.iaCaptureFailed')); return; }
    let clean = '';
    try { clean = sanitizeInteractiveCapture(raw); } catch { clean = raw; }
    if (!clean) { toast(t('he.iaCaptureFailed')); return; }
    resetInteractiveUi();
    S.sel = []; S.baselineMs = 0; S.orig = new Map();
    await loadFrameFromHtml(clean);
    S.dynamicRendered = true;
    S.interactiveCaptured = true;
    S.exportMode = 'freeze';
    try { initStack(serialize('edit')); } catch { /* ignore */ }
    S.dirty = true;
    S.savedAt = 0; E.autosave.textContent = '';
    updateUndoButtons(); updateStageEmpty(); runChecks();
    scheduleSave();
    showBanner(tl('he.iaCaptured', '已按你点开的画面进入编辑：可以继续改文字、换图、调样式；导出可选「固定为现在的样子」或「保留原网页互动」。'));
    } finally { S.iaCapturing = false; }
  }
  function toggleInteractive() {
    if (!S.interactive) { enterInteractive(); return; }
    exitInteractive(true);
  }
  function openAddSheet() {
    const cat = (titleKey, keys) => '<div class="he-add-cat"><div class="he-sub">' + esc(t(titleKey)) + '</div><div class="he-addgrid">' +
      keys.map((k) => '<button type="button" class="he-additem" data-he-add="' + k + '" data-testid="he-add-' + k + '">' + esc(t('he.add.' + k)) + '</button>').join('') + '</div></div>';
    const body = '<div class="he-sheet-pad">' +
      cat('he.add.catText', ['heading', 'subheading', 'text']) +
      cat('he.add.catMedia', ['image', 'button', 'link', 'shape', 'icon', 'divider', 'spacer']) +
      cat('he.add.catBlock', ['container', 'list', 'table', 'form', 'columns2', 'columns3', 'card', 'callout', 'quote', 'navbar', 'footer', 'video', 'map']) +
      '<p class="he-hint">' + esc(t('he.add.mapOff')) + '</p>' +
      '</div>';
    openSheet(t('he.add'), body, null, true);
  }
  function openTplSheet() {
    const keys = ['banner', 'services', 'features3', 'pricing', 'faq', 'reviews', 'team', 'contact', 'footer'];
    const body = '<div class="he-sheet-pad"><p class="he-hint">' + esc(tl('he.tplHint', '选一个模板，会放到你选中的内容后面（没选中就放到网页最后）。')) + '</p><div class="he-tplgrid">' +
      keys.map((k) => '<button type="button" class="he-tplitem" data-he-tpl="' + k + '" data-testid="he-tpl-' + k + '">' + esc(t('he.tpl.' + k)) + '</button>').join('') + '</div></div>';
    openSheet(t('he.template'), body, null, true);
  }
  function openThemeSheet() {
    const body = '<div class="he-sheet-pad"><p class="he-hint">' + esc(t('he.themeHint')) + '</p><div class="he-themegrid">' +
      THEME_KEYS.map((k) => { const th = THEMES[k]; return '<button type="button" class="he-themecard' + (S.theme === k ? ' on' : '') + '" data-he-theme="' + k + '" data-testid="he-theme-' + k + '"><span class="he-themeswatch" style="background:' + th.bg + ';border-color:' + th.line + '"><span style="background:' + th.primary + '"></span><span style="background:' + th.secondary + '"></span><span style="background:' + th.text + '"></span></span><span class="he-themename">' + esc(t('he.theme.' + k)) + '</span></button>'; }).join('') + '</div></div>';
    openSheet(t('he.theme'), body, null, true);
  }
  function applyTheme(key) {
    const from = themeOf(S.theme), to = themeOf(key);
    const body = S.doc.body;
    const repl = [];
    if (from.primary !== to.primary) repl.push([from.primary, to.primary]);
    if (from.secondary !== to.secondary) repl.push([from.secondary, to.secondary]);
    if (from.bg !== to.bg) repl.push([from.bg, to.bg]);
    if (from.text !== to.text) repl.push([from.text, to.text]);
    const colorForms = (hex) => {
      if (!/^#[0-9a-f]{6}$/i.test(hex)) return [hex];
      const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
      return Array.from(new Set([hex.toLowerCase(), hex.toUpperCase(), 'rgb(' + r + ', ' + g + ', ' + b + ')', 'rgb(' + r + ',' + g + ',' + b + ')', 'rgba(' + r + ', ' + g + ', ' + b + ', 1)']));
    };
    const pairs = [];
    for (const [a, b] of repl) for (const f of colorForms(a)) pairs.push([f, b]);
    const replText = (s) => { for (const [f, b] of pairs) if (s.indexOf(f) >= 0) s = s.split(f).join(b); return s; };
    body.querySelectorAll('[style]').forEach((n) => { const s = n.getAttribute('style'); if (s) n.setAttribute('style', replText(s)); });
    S.doc.querySelectorAll('style').forEach((st) => { if (st.id === 'zj-he-style' || st.id === 'zj-he-resp') return; st.textContent = replText(st.textContent || ''); });
    body.style.backgroundColor = to.bg;
    body.style.color = to.text;
    body.style.fontFamily = to.font;
    S.doc.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]').forEach((b) => { b.style.backgroundColor = to.primary; b.style.color = to.onPrimary; b.style.borderRadius = to.radius; });
    S.doc.querySelectorAll('h1, h2, h3').forEach((h) => { h.style.color = to.primary; });
    S.theme = key;
    record(t('he.themeApplied', { what: t('he.theme.' + key) }));
    showBanner(t('he.themeApplied', { what: t('he.theme.' + key) }));
  }

  /* ============================================================
   * 查找替换（只在当前页、只改文字）
   * ============================================================ */
  function isBoundary(ch) { return ch == null || !/[A-Za-z0-9_]/.test(ch); }
  function textNodesForFind() {
    const arr = [];
    if (!S.doc || !S.doc.body) return arr;
    const w = S.doc.createTreeWalker(S.doc.body, 4 /* SHOW_TEXT */, {
      acceptNode(n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return 2; // REJECT
        const p = n.parentElement;
        if (!p) return 2;
        if (TREE_SKIP.has(p.tagName)) return 2;
        if (p.closest && p.closest('script,style,noscript,textarea,option')) return 2;
        if (p.closest && p.closest('#zj-he-style')) return 2;
        return 1;
      },
    });
    while (w.nextNode()) arr.push(w.currentNode);
    return arr;
  }
  function clearMarks() {
    if (!S.doc) { S.find.marks = []; return; }
    S.doc.querySelectorAll('mark.zj-find-mark').forEach((m) => { const p = m.parentNode; if (!p) return; p.replaceChild(S.doc.createTextNode(m.textContent || ''), m); });
    S.find.marks = [];
  }
  function updateFindCount() {
    const el = E.findBar ? E.findBar.querySelector('#heFindCount') : null;
    if (el) el.textContent = S.find.marks.length ? t('he.findCount', { i: S.find.cur + 1, n: S.find.marks.length }) : '0 / 0';
  }
  function doFind(keepCur) {
    if (!S.doc) return;
    clearMarks();
    const q = String(S.find.q || '');
    if (!q) { S.find.cur = 0; updateFindCount(); return; }
    const nodes = textNodesForFind();
    const marks = [];
    for (const node of nodes) {
      const text = node.nodeValue; const cs = S.find.cs, whole = S.find.whole;
      const hay = cs ? text : text.toLowerCase(); const nd = cs ? q : q.toLowerCase();
      let at = 0; const idxs = [];
      while (true) {
        const i = hay.indexOf(nd, at); if (i < 0) break;
        if (!whole || (isBoundary(hay[i - 1]) && isBoundary(hay[i + nd.length]))) idxs.push(i);
        at = i + nd.length;
        if (!nd.length) break;
      }
      if (!idxs.length) continue;
      const frag = S.doc.createDocumentFragment(); let last = 0;
      for (const pos of idxs) {
        if (pos > last) frag.appendChild(S.doc.createTextNode(text.slice(last, pos)));
        const mk = S.doc.createElement('mark'); mk.className = 'zj-find-mark'; mk.textContent = text.slice(pos, pos + q.length);
        frag.appendChild(mk); marks.push(mk); last = pos + q.length;
      }
      if (last < text.length) frag.appendChild(S.doc.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
    S.find.marks = marks;
    if (keepCur) { if (S.find.cur >= marks.length) S.find.cur = 0; } else S.find.cur = 0;
    if (marks.length) highlightCurMark(true);
    else if (q) toast(t('he.findNone', { q }));
    updateFindCount();
  }
  function highlightCurMark(scroll) {
    const marks = S.find.marks;
    marks.forEach((m, i) => { m.classList.toggle('zj-cur', i === S.find.cur); });
    const cur = marks[S.find.cur];
    if (cur && scroll) scrollToEl(cur);
    updateFindCount();
  }
  function scrollToEl(el) {
    try {
      const r = el.getBoundingClientRect();
      const top = E.inner.offsetTop + (r.top + r.height / 2) * S.scale - E.stage.clientHeight / 2;
      E.stage.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
      E.overlay.insertAdjacentHTML('beforeend', '<div class="he-flash" style="left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px"></div>');
      setTimeout(() => { const f = E.overlay.querySelector('.he-flash'); if (f) f.remove(); }, 1400);
    } catch { /* ignore */ }
  }
  function findStep(dir) {
    if (!S.find.marks.length) doFind(false);
    if (!S.find.marks.length) return;
    S.find.cur = (S.find.cur + dir + S.find.marks.length) % S.find.marks.length;
    highlightCurMark(true);
  }
  function replaceOne() {
    if (!S.doc) return;
    if (!S.find.marks.length) { doFind(false); if (!S.find.marks.length) { toast(tl('he.findNothing', t('he.findNone', { q: S.find.q }))); return; } }
    const marks = S.find.marks.filter((m) => m.isConnected);
    if (!marks.length) { doFind(false); return; }
    const cur = Math.min(S.find.cur, marks.length - 1);
    const m = marks[cur];
    const parent = m.parentNode;
    parent.replaceChild(S.doc.createTextNode(S.find.replace || ''), m);
    try { parent.normalize(); } catch { /* ignore */ }
    S.find.cur = cur;
    record(t('he.findReplacedOne'));
    doFind(true);
    toast(t('he.findReplacedOne'));
  }
  function replaceAll() {
    if (!S.doc) return;
    if (!S.find.marks.length) doFind(false);
    const marks = S.find.marks.filter((m) => m.isConnected);
    if (!marks.length) { toast(t('he.findNone', { q: S.find.q })); return; }
    const n = marks.length;
    for (const m of marks) {
      const p = m.parentNode; if (!p) continue;
      p.replaceChild(S.doc.createTextNode(S.find.replace || ''), m);
      try { p.normalize(); } catch { /* ignore */ }
    }
    record(t('he.findReplaced', { n }));
    doFind(false);
    toast(t('he.findReplaced', { n }));
  }
  function openFindBar() {
    S.findbarOpen = !S.findbarOpen;
    if (!S.findbarOpen) { E.findBar.hidden = true; clearMarks(); return; }
    if (S.preview) togglePreview();
    E.findBar.innerHTML =
      '<input type="search" class="he-input he-find-q" id="heFindQ" data-he-find="q" placeholder="' + esc(t('he.findPh')) + '" value="' + esc(S.find.q) + '" aria-label="' + esc(t('he.findPh')) + '">' +
      '<button type="button" class="he-btn he-mini" data-he-find="prev" title="' + esc(t('he.findPrev')) + '">↑</button>' +
      '<button type="button" class="he-btn he-mini" data-he-find="next" title="' + esc(t('he.findNext')) + '">↓</button>' +
      '<span class="he-find-count" id="heFindCount">0 / 0</span>' +
      '<input type="text" class="he-input he-find-r" id="heFindR" data-he-find="r" placeholder="' + esc(t('he.findReplace')) + '" value="' + esc(S.find.replace) + '" aria-label="' + esc(t('he.findReplace')) + '">' +
      '<button type="button" class="he-btn he-mini" data-he-find="replace">' + esc(t('he.findReplace')) + '</button>' +
      '<button type="button" class="he-btn he-mini" data-he-find="all">' + esc(t('he.findAll')) + '</button>' +
      '<label class="he-inline-check"><input type="checkbox" data-he-find="cs"' + (S.find.cs ? ' checked' : '') + '> ' + esc(t('he.findCase')) + '</label>' +
      '<label class="he-inline-check"><input type="checkbox" data-he-find="whole"' + (S.find.whole ? ' checked' : '') + '> ' + esc(t('he.findWhole')) + '</label>' +
      '<span class="he-find-scope">' + esc(t('he.findScope')) + '：' + esc(t('he.findScopeCurrent')) + '</span>' +
      '<button type="button" class="he-btn he-mini" data-he-find="close" title="' + esc(t('he.findClose')) + '">×</button>';
    E.findBar.hidden = false;
    const q = $('#heFindQ'); if (q) { q.focus(); q.select(); }
    if (S.find.q) doFind(false);
    updateFindCount();
  }
  function handleFind(act) {
    if (act === 'prev') findStep(-1);
    else if (act === 'next') findStep(1);
    else if (act === 'replace') replaceOne();
    else if (act === 'all') replaceAll();
    else if (act === 'close') { S.findbarOpen = false; E.findBar.hidden = true; clearMarks(); }
  }

  /* ============================================================
   * 表格批量改文案（.csv；.xlsx 当前版本不能读取，明确说明）
   * ============================================================ */
  function parseCsv(text) {
    const rows = []; let row = [], cur = '', q = false;
    const s = String(text || '').replace(/\r\n?/g, '\n').replace(/^\uFEFF/, '');
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',' || c === '\t') { row.push(cur); cur = ''; }
      else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
      else cur += c;
    }
    if (cur.length || row.length) { row.push(cur); rows.push(row); }
    return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
  }
  function countInText(text, needle, cs, whole) {
    if (!needle) return 0;
    const hay = cs ? text : text.toLowerCase(); const nd = cs ? needle : needle.toLowerCase();
    let n = 0, at = 0;
    while (true) {
      const i = hay.indexOf(nd, at); if (i < 0) break;
      if (!whole || (isBoundary(hay[i - 1]) && isBoundary(hay[i + nd.length]))) n++;
      at = i + nd.length; if (!nd.length) break;
    }
    return n;
  }
  function countInDoc(needle, cs, whole) {
    let n = 0;
    for (const node of textNodesForFind()) n += countInText(node.nodeValue || '', needle, cs, whole);
    return n;
  }
  function openTableSheet() {
    S.table = { pairs: null, total: 0, mismatch: 0, cs: false, exact: false };
    const body = '<div class="he-sheet-pad"><p class="he-hint">' + esc(t('he.tableHelp')) + '</p>' +
      '<div class="he-row he-btnrow"><button type="button" class="he-btn" data-table="tpl">' + esc(t('he.tableDownload')) + '</button>' +
      '<button type="button" class="he-btn" data-table="pick">' + esc(t('he.tablePick')) + '</button>' +
      '<input type="file" id="heTableFile" accept=".csv,text/csv,.xlsx" hidden></div>' +
      '<div id="heTableArea"><p class="he-hint">' + esc(tl('he.tablePickHint', '先下载模板填好，或选一个已有两列的表格文件。')) + '</p></div>' +
      '<div class="he-sheet-actions"><button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.tableClose')) + '</button></div></div>';
    openSheet(t('he.tableTitle'), body, () => {
      const fi = $('#heTableFile');
      if (fi) fi.addEventListener('change', () => { const f = fi.files && fi.files[0]; if (f) readTableFile(f); fi.value = ''; });
    }, true);
  }
  async function handleTableAction(act) {
    if (act === 'tpl') {
      const zh = ZH();
      const csv = '\uFEFF' + (zh ? '原文字,新文字' : 'Old text,New text') + '\r\n' + (zh ? '旧的文案,新的文案' : 'old wording,new wording') + '\r\n';
      try {
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = zh ? '批量改文案模板.csv' : 'bulk-edit-template.csv';
        document.body.appendChild(a); a.click();
        setTimeout(() => { try { URL.revokeObjectURL(a.href); a.remove(); } catch { /* ignore */ } }, 1000);
      } catch { toast(t('he.tableBad')); }
      return;
    }
    if (act === 'pick') { const fi = $('#heTableFile'); if (fi) fi.click(); return; }
    if (act === 'apply') { applyTableRows(); return; }
  }
  function tableRowsHtml(rows, total, mismatch, allRows) {
    const zh = ZH();
    let h = '<div class="he-tablewrap">';
    if (total === 0) h += '<p class="he-note he-note-warn">' + esc(t('he.tableNothing')) + '</p>';
    else { h += '<p class="he-hint">' + esc(t('he.tableSummary', { n: total })) + '</p>'; }
    if (mismatch > 0) h += '<p class="he-hint">' + esc(t('he.tableMismatch', { n: mismatch })) + '</p>';
    h += '<table class="he-rtable"><thead><tr><th>' + esc(t('he.tableOld')) + '</th><th>' + esc(t('he.tableNew')) + '</th><th>' + esc(t('he.tablePage')) + '</th></tr></thead><tbody>';
    for (const r of rows.slice(0, 5)) h += '<tr><td>' + esc(r.old) + '</td><td>' + esc(r.new) + '</td><td>' + r.count + '</td></tr>';
    h += '</tbody></table><p class="he-hint">' + esc(t('he.tablePreview', { n: Math.min(5, rows.length) })) + '</p>';
    h += '<div class="he-row he-checks">' + inpChk('table-exact', S.table.exact, t('he.tableExact')) + inpChk('table-case', S.table.cs, t('he.tableCase')) + '</div>';
    h += '<div class="he-row"><button type="button" class="he-btn he-primary" data-table="apply"' + (total === 0 ? ' disabled' : '') + '>' + esc(t('he.tableApply', { n: total })) + '</button></div>';
    h += '</div>';
    return h;
  }
  async function readTableFile(file) {
    const area = $('#heTableArea'); if (!area) return;
    area.innerHTML = '<p class="he-hint">' + esc(t('he.tableParsing')) + '</p>';
    const fail = (msg) => { if (area.isConnected) area.innerHTML = '<p class="he-note he-note-warn">' + esc(msg || t('he.tableBad')) + '</p>'; };
    try {
      const isXlsx = /\.xlsx$/i.test(file.name);
      let rows = null, limit = 500, note = '';
      if (isXlsx) {
        let p = '';
        try { p = (window.zhijian && typeof window.zhijian.pathForFile === 'function') ? window.zhijian.pathForFile(file) : ''; } catch { p = ''; }
        if (!p) { fail(t('he.tableReadFail')); toast(t('he.tableReadFail')); return; }
        const res = await put('read-table', { path: p });
        if (!res || !res.ok || !res.data || !Array.isArray(res.data.rows)) { fail(t('he.tableReadFail')); toast(t('he.tableReadFail')); return; }
        rows = res.data.rows.map((r) => (Array.isArray(r) ? r.map((x) => (x == null ? '' : String(x))) : [])).filter((r) => r.some((x) => x.trim() !== ''));
        const all = Number(res.data.totalRows) || rows.length;
        limit = 2000;
        if (all > limit) note = t('he.tableLimit', { n: limit, all });
      } else {
        const text = await file.text();
        rows = parseCsv(text);
      }
      if (!rows.length) { fail(t('he.tableNoRows')); return; }
      let header = rows[0].map((x) => String(x).trim());
      let oldIdx, newIdx, dataRows;
      if (isXlsx) {
        // 表格只按前两列对应：第一列原文字、第二列新文字；首行是模板表头时跳过。
        const tplHeader = /^(原文字|原文|旧文字|旧文案|原文案|old\s*text|oldtext|old)$/i.test(header[0] || '') &&
          /^(新文字|新文|new\s*text|newtext|new)$/i.test(header[1] || '');
        oldIdx = 0; newIdx = 1; dataRows = tplHeader ? rows.slice(1) : rows;
      } else {
        oldIdx = header.findIndex((h) => /原文字|原文|old/i.test(h));
        newIdx = header.findIndex((h) => /新文字|新文|new/i.test(h));
        dataRows = rows.slice(1);
        if (oldIdx < 0 || newIdx < 0) {
          if (rows[0].length < 2) { fail(t('he.tableNoRows')); return; }
          oldIdx = 0; newIdx = 1; dataRows = rows;
        }
      }
      const pairs = [];
      for (const r of dataRows.slice(0, limit)) {
        const old = String(r[oldIdx] == null ? '' : r[oldIdx]).trim();
        const nw = String(r[newIdx] == null ? '' : r[newIdx]);
        if (!old) continue;
        pairs.push({ old, new: nw, count: 0 });
      }
      if (!pairs.length) { fail(t('he.tableNoRows')); return; }
      computeTable(pairs);
      if (!area.isConnected) return;
      area.innerHTML = tableRowsHtml(pairs, S.table.total, S.table.mismatch) + (note ? '<p class="he-hint he-tablenote" data-testid="he-table-limit">' + esc(note) + '</p>' : '');
    } catch (err) {
      fail(t('he.tableReadFail'));
      toast(t('he.tableReadFail'));
    }
  }
  function computeTable(pairs) {
    let total = 0, mismatch = 0;
    for (const p of pairs) {
      p.count = countInDoc(p.old, S.table.cs, S.table.exact);
      total += p.count; if (p.count === 0) mismatch++;
    }
    S.table.pairs = pairs; S.table.total = total; S.table.mismatch = mismatch;
  }
  function replaceAllInText(text, needle, repl, cs, whole) {
    if (!needle) return { text, n: 0 };
    const hay = cs ? text : text.toLowerCase(); const nd = cs ? needle : needle.toLowerCase();
    let out = '', i = 0, n = 0;
    while (true) {
      const at = hay.indexOf(nd, i); if (at < 0) break;
      if (whole && !(isBoundary(hay[at - 1]) && isBoundary(hay[at + nd.length]))) { out += text.slice(i, at + 1); i = at + 1; continue; }
      out += text.slice(i, at) + repl; n++; i = at + nd.length;
      if (!nd.length) break;
    }
    out += text.slice(i);
    return { text: out, n };
  }
  function applyTableRows() {
    const tb = S.table; if (!tb || !tb.pairs) return;
    const pairs = tb.pairs.filter((p) => p.old && p.count > 0);
    if (!pairs.length) { toast(t('he.tableNothing')); return; }
    let total = 0;
    for (const node of textNodesForFind()) {
      let text = node.nodeValue || ''; let changed = false;
      for (const p of pairs) {
        const r = replaceAllInText(text, p.old, p.new, tb.cs, tb.exact);
        if (r.n) { text = r.text; total += r.n; changed = true; }
      }
      if (changed) node.nodeValue = text;
    }
    if (!total) { toast(t('he.tableNothing')); return; }
    closeSheet();
    record(t('he.tableTitle') + ' · ' + total);
    toast(t('he.tableApplied', { n: total }));
  }

  /* ============================================================
   * 检查
   * ============================================================ */
  function fmtBytes(n) { if (!n || n < 0) return '0 KB'; return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
  function computeIssues() {
    const d = S.doc; const issues = [];
    if (!d) return issues;
    const seenFonts = new Set(); let external = 0;
    const idOf = (el) => el.getAttribute('data-zj-id') || '';
    d.querySelectorAll('img').forEach((img) => {
      const src = (img.getAttribute('src') || '').trim(); const id = idOf(img);
      if (!src) { issues.push({ kind: 'img', key: 'img-src::' + id, el: img, text: t('he.checkImgMissingSrc'), actionable: true }); return; }
      if (/^(?:https?:)?\/\//i.test(src)) { external++; return; }
      const dataLike = /^data:/i.test(src);
      if (dataLike && src.length > 600000) { issues.push({ kind: 'large', key: 'large-data::' + id, el: img, text: t('he.checkLargeImg', { size: fmtBytes(Math.round(src.length * 0.75)) }), actionable: true }); return; }
      if (!dataLike && img.complete && img.naturalWidth === 0) { issues.push({ kind: 'img', key: 'img-miss::' + id, el: img, text: t('he.checkImgMissing'), actionable: true }); return; }
      if (img.naturalWidth > 1800 && img.naturalHeight > 1100) { issues.push({ kind: 'large', key: 'large-dim::' + id, el: img, text: t('he.checkLargeImg', { size: img.naturalWidth + '×' + img.naturalHeight }), actionable: true }); }
    });
    d.querySelectorAll('a[href]').forEach((a) => {
      const href = (a.getAttribute('href') || '').trim(); const id = idOf(a);
      if (!href || href === '#') { issues.push({ kind: 'link', key: 'link-empty::' + id, el: a, text: t('he.checkLinkEmpty'), actionable: true }); return; }
      if (/^javascript:/i.test(href)) { issues.push({ kind: 'link', key: 'link-js::' + id, el: a, text: t('he.checkLinkJs'), actionable: true }); return; }
      if (href.charAt(0) === '#') {
        const target = href.slice(1);
        if (target && !d.getElementById(target) && !d.querySelector('[name="' + target.replace(/"/g, '\\"') + '"]')) issues.push({ kind: 'link', key: 'link-anchor::' + id + '::' + target, el: a, text: t('he.checkLinkAnchor', { target }), actionable: true });
        return;
      }
      if (/^(?:https?:|mailto:|tel:)/i.test(href)) return;
      if (/\.(?:html?|php|aspx?|jsp)(?:[?#].*)?$/i.test(href) || /^\//.test(href)) issues.push({ kind: 'link', key: 'link-rel::' + id, el: a, text: t('he.checkLinkRelative', { target: href }), actionable: true });
    });
    const collectFont = (css) => {
      const re = /font-family\s*:\s*([^;}"']+)/gi; let m;
      while ((m = re.exec(css))) {
        const first = m[1].split(',')[0].replace(/^["']|["']$/g, '').trim();
        if (first && !/^var\(/.test(first) && !SYS_FONTS.has(first.toLowerCase()) && !seenFonts.has(first)) {
          seenFonts.add(first);
          issues.push({ kind: 'font', key: 'font::' + first, font: first, el: null, text: t('he.checkFont', { font: first }), actionable: true });
        }
      }
    };
    d.querySelectorAll('[style]').forEach((n) => { const s = n.getAttribute('style') || ''; if (/font-family/i.test(s)) collectFont(s); });
    d.querySelectorAll('style').forEach((st) => { if (st.id === 'zj-he-style' || st.id === 'zj-he-resp' || st.id === 'zj-he-findcss') return; collectFont(st.textContent || ''); });
    if (external) issues.push({ kind: 'external', key: 'external', el: null, text: t('he.checkExternal', { n: external }), actionable: false });
    d.querySelectorAll('[data-zj-placeholder]').forEach((n) => { issues.push({ kind: 'placeholder', key: 'ph::' + idOf(n), el: n, text: (n.textContent || '').trim(), actionable: false }); });
    if (S.scriptHeavy || d.querySelectorAll('script').length) issues.push({ kind: 'dynamic', key: 'dynamic', el: null, text: tl('he.checkDynamic', t('he.checkDynNote')), actionable: false });
    return issues;
  }
  function runChecks() {
    if (!S.doc) return;
    S.issues = computeIssues();
    for (const i of S.issues) i.ignored = S.ignored.has(i.key);
    const n = S.issues.filter((i) => i.actionable && !i.ignored).length;
    E.checkBadge.hidden = n === 0;
    E.checkBadge.textContent = String(n);
    E.checkBtn.setAttribute('aria-label', t('he.checkTitle') + (n ? ' · ' + t('he.checkIssues', { n }) : ' · ' + t('he.checkNone')));
  }
  function runChecksSoon() { clearTimeout(S.checkTimer); S.checkTimer = setTimeout(() => { if (S.doc) runChecks(); }, 500); }
  function kindLabel(kind) { return kind === 'img' ? t('he.contentImg') : kind === 'font' ? t('he.font') : kind === 'link' ? t('he.linkKind') : kind === 'large' ? tl('he.checkLarge', '大图片') : kind; }
  function checkSheetHtml() {
    const act = S.issues.filter((i) => i.actionable);
    const info = S.issues.filter((i) => !i.actionable);
    const pending = act.filter((i) => !i.ignored).length;
    let h = '<div class="he-sheet-pad">';
    if (!pending && !act.length && !info.length) h += '<p class="he-done">✓ ' + esc(t('he.checkNone')) + '</p>';
    if (act.length) {
      h += '<p class="he-hint">' + esc(pending ? t('he.checkIssues', { n: pending }) : t('he.checkNone')) + '</p>';
      h += '<div class="he-checklist">' + act.map((i) => '<div class="he-checkitem' + (i.ignored ? ' ignored' : '') + '"><div class="he-checktext"><span class="he-checktag">' + esc(kindLabel(i.kind)) + '</span>' + esc(i.text) + '</div><div class="he-checkbtns">' +
        (i.el && i.el.isConnected ? '<button type="button" class="he-btn he-mini" data-he-check="locate" data-key="' + esc(i.key) + '">' + esc(t('he.checkLocate')) + '</button>' : '') +
        ((i.kind === 'img' || i.kind === 'large') && i.el && i.el.isConnected ? '<button type="button" class="he-btn he-mini" data-he-check="reselect" data-key="' + esc(i.key) + '">' + esc(t('he.checkReselect')) + '</button><button type="button" class="he-btn he-mini he-danger" data-he-check="delete" data-key="' + esc(i.key) + '">' + esc(t('he.checkDelete')) + '</button>' : '') +
        (i.ignored ? '<span class="he-hint">' + esc(t('he.checkIgnored')) + '</span>' : '<button type="button" class="he-btn he-mini" data-he-check="ignore" data-key="' + esc(i.key) + '">' + esc(t('he.checkIgnore')) + '</button>') +
        '</div></div>').join('') + '</div>';
    }
    if (info.length) h += '<div class="he-sub">' + esc(tl('he.checkInfo', '还可以留意')) + '</div>' + info.map((i) => '<div class="he-checkitem info"><div class="he-checktext">' + esc(i.text) + '</div></div>').join('');
    h += '<div class="he-sheet-actions"><button type="button" class="he-btn" data-he-check="recheck" data-key="">' + esc(t('he.checkRecheck')) + '</button><button type="button" class="he-btn he-primary" data-sheet-cancel>' + esc(t('he.logClose')) + '</button></div>';
    h += '<p class="he-hint">' + esc(t('he.checkFooter')) + '</p></div>';
    return h;
  }
  function openCheckSheet() {
    runChecks();
    openSheet(t('he.checkTitle'), checkSheetHtml(), null, true, 'check');
  }
  async function handleCheckAction(act, key) {
    if (act === 'recheck') { runChecks(); openCheckSheet(); return; }
    const issue = S.issues.find((i) => i.key === key);
    if (!issue) return;
    if (act === 'ignore') { S.ignored.add(key); runChecks(); openCheckSheet(); return; }
    if (act === 'locate') { if (issue.el && issue.el.isConnected) { closeSheet(); setSel([issue.el]); scrollToEl(issue.el); } return; }
    if (act === 'delete' || act === 'reselect') {
      if (!issue.el || !issue.el.isConnected) { openCheckSheet(); return; }
      S.sel = [issue.el];
      if (act === 'delete') actDelete();
      else { await actReplaceImg(); }
      runChecks();
      if (S.sheetKind === 'check') openCheckSheet();
    }
  }

  /* ============================================================
   * 修改记录
   * ============================================================ */
  function openLogSheet(previewIdx) {
    if (previewIdx == null) {
      if (!S.log.length) { openSheet(t('he.logTitle'), '<div class="he-sheet-pad"><p class="he-hint">' + esc(t('he.logEmpty')) + '</p></div>', null, false, 'log'); return; }
      const rows = [];
      for (let i = S.log.length - 1; i >= 0; i--) {
        const e = S.log[i];
        rows.push('<button type="button" class="he-logrow" data-he-log="' + i + '" data-testid="he-log-row"><span class="he-logtime">' + esc(fmtClock(e.t)) + '</span><span class="he-logact">' + esc(e.a || '') + '</span><span class="he-logmore">' + (e.html ? '›' : '·') + '</span></button>');
      }
      openSheet(t('he.logTitle'), '<div class="he-sheet-pad he-log"><p class="he-hint">' + esc(t('he.logNote')) + '</p><div class="he-loglist">' + rows.join('') + '</div></div>', null, false, 'log');
      return;
    }
    const e = S.log[previewIdx];
    if (!e) { openLogSheet(null); return; }
    let preview = '';
    if (e.html) {
      preview = '<iframe class="he-logframe" sandbox="" title="' + esc(t('he.logTitle')) + '" srcdoc="' + esc(e.html) + '"></iframe>';
    } else {
      preview = '<p class="he-hint">' + esc(t('he.logNoSnap')) + '</p>';
    }
    const body = '<div class="he-logpreview"><div class="he-logphead"><span class="he-logptime">' + esc(fmtClock(e.t) + ' · ' + (e.a || '')) + '</span><span class="he-grow"></span>' +
      (e.html ? '<button type="button" class="he-btn he-primary" data-he-logrestore="' + previewIdx + '" data-testid="he-log-restore">' + esc(t('he.logRestore')) + '</button>' : '') +
      '<button type="button" class="he-btn" data-he-logback="1">' + esc(t('he.logClose')) + '</button></div>' + preview + '</div>';
    openSheet(t('he.logTitle'), body, null, true, 'log');
  }
  async function restoreLog(idx) {
    const e = S.log[idx]; if (!e || !e.html) { toast(t('he.logNoSnap')); return; }
    const stamp = fmtClock(e.t);
    closeSheet();
    const ok = await confirmBox(t('he.logRestoreTitle', { t: stamp }), t('he.logRestoreDesc'), t('he.logRestore'));
    if (!ok) return;
    S.sel = [];
    await loadFrameFromHtml(e.html);
    rebuildRespFromStyle();
    S.dirty = true;
    record(t('he.logRestoredAt', { t: stamp }));
    updateUndoButtons();
    toast(t('he.logRestored', { t: stamp }));
  }

  /* ============================================================
   * 快捷键帮助
   * ============================================================ */
  function openShortcutSheet() {
    let mac = false;
    try { mac = document.body.classList.contains('is-mac') || /Mac/i.test(navigator.platform || ''); } catch { /* ignore */ }
    const MOD = mac ? '⌘' : 'Ctrl';
    const SHIFT = mac ? '⇧' : 'Shift';
    const row = (label, keys) => '<tr><td>' + esc(label) + '</td><td style="width:42%"><div class="sc-keys">' + keys.map((x) => '<kbd>' + esc(x) + '</kbd>').join('') + '</div></td></tr>';
    const group = (titleKey, rows) => '<div class="he-sub">' + esc(t(titleKey)) + '</div><table class="sc-table" data-testid="he-shortcut-table"><tbody>' + rows.map(([lk, keys]) => row(t(lk), keys)).join('') + '</tbody></table>';
    const body = '<div class="he-sheet-pad">'
      + '<p class="he-hint">' + esc(t('he.scLead')) + '</p>'
      + group('he.scGroupEdit', [
        ['he.sc.saveDraft', [MOD, 'S']],
        ['he.sc.find', [MOD, 'F']],
        ['he.sc.undo', [MOD, 'Z']],
        ['he.sc.redo', [MOD, SHIFT, 'Z']],
        ['he.sc.redoAlt', [MOD, 'Y']],
        ['he.sc.help', ['?']],
      ])
      + group('he.scGroupSelect', [
        ['he.sc.copy', [MOD, 'C']],
        ['he.sc.cut', [MOD, 'X']],
        ['he.sc.paste', [MOD, 'V']],
        ['he.sc.duplicate', [MOD, 'D']],
        ['he.sc.selectAll', [MOD, 'A']],
        ['he.sc.group', [MOD, 'G']],
        ['he.sc.delete', ['Delete', 'Backspace']],
        ['he.sc.nudge', ['←', '↑', '→', '↓']],
        ['he.sc.nudgeFine', [SHIFT, '←', '↑', '→', '↓']],
        ['he.sc.esc', ['Esc']],
      ])
      + group('he.scGroupText', [
        ['he.sc.finishText', [MOD, 'Enter']],
        ['he.sc.finishTextEsc', ['Esc']],
      ])
      + group('he.scGroupTree', [
        ['he.sc.treeMove', ['↑', '↓']],
        ['he.sc.treeSelect', ['Enter', 'Space']],
      ])
      + '<div class="he-sheet-actions"><button type="button" class="he-btn he-primary" data-sheet-cancel data-testid="he-shortcut-close">' + esc(t('he.logClose')) + '</button></div></div>';
    openSheet(t('he.shortcuts'), body, null, false, 'help');
  }

  /* ============================================================
   * 导出
   * ============================================================ */
  // 五种导出格式，默认“整套网站（文件夹）”。
  // folder / html / zip 可以选择保留互动或固定为现在的样子；pdf / png 始终固定为现在的样子。
  const EXPORT_FORMATS = [
    ['folder', 'he.exportFormatFolder', 'he.exportFormatFolderDesc'],
    ['html', 'he.exportFormatHtml', 'he.exportFormatHtmlDesc'],
    ['zip', 'he.exportFormatZip', 'he.exportFormatZipDesc'],
    ['pdf', 'he.exportFormatPdf', 'he.exportFormatPdfDesc'],
    ['png', 'he.exportFormatPng', 'he.exportFormatPngDesc'],
  ];
  const EXPORT_INTERACTIVE = ['folder', 'html', 'zip'];
  function exportFormatOk(f) { return EXPORT_FORMATS.some(([k]) => k === f); }
  function exportFormatIsInteractive(f) { return EXPORT_INTERACTIVE.indexOf(f) >= 0; }
  function saveExportPrefs() {
    LS.set(EXPORT_PREFS_KEY, { pdfPageSize: normPdfPageSize(S.exportPdfPage), pdfLandscape: !!S.exportPdfLandscape });
  }
  function exportSheetHtml() {
    const fmt = exportFormatOk(S.exportFormat) ? S.exportFormat : 'folder';
    const interactive = exportFormatIsInteractive(fmt);
    const keepAllowed = !S.dynamicRendered || S.interactiveCaptured === true;
    const keep = interactive && keepAllowed && S.exportMode !== 'freeze';
    const keepOn = interactive && keepAllowed;
    let h = '<div class="he-sheet-pad">';
    h += '<p class="he-hint">' + esc(t('he.exportWhereHint')) + '</p>';
    h += '<div class="he-sub">' + esc(t('he.exportFormat')) + '</div><div class="he-fmtlist">';
    for (const [key, lk, dk] of EXPORT_FORMATS) {
      h += '<label class="he-fmt"><input type="radio" name="heExportFmt" value="' + key + '" data-testid="he-export-fmt-' + key + '"' + (key === fmt ? ' checked' : '') + '><span class="he-fmt-name">' + esc(t(lk)) + '</span>' + (dk ? '<span class="he-fmt-desc">' + esc(t(dk)) + '</span>' : '') + '</label>';
    }
    h += '</div>';
    const paper = normPdfPageSize(S.exportPdfPage);
    h += '<div data-export-pdfopts' + (fmt === 'pdf' ? '' : ' hidden') + '><div class="he-sub">' + esc(t('he.pdfPaper')) + '</div><div class="he-fmtlist">';
    h += '<label class="he-fmt"><span class="he-fmt-name" style="flex:0 0 auto">' + esc(t('he.pdfPageSize')) + '</span><select class="he-select" data-export-pdf-size data-testid="he-export-pdf-size" aria-label="' + esc(t('he.pdfPageSize')) + '" style="max-width:180px">'
      + PDF_PAGE_SIZES.map((s) => '<option value="' + s + '"' + (s === paper ? ' selected' : '') + '>' + s + '</option>').join('') + '</select></label>';
    h += '<label class="he-fmt"><input type="checkbox" data-export-pdf-landscape data-testid="he-export-pdf-landscape"' + (S.exportPdfLandscape ? ' checked' : '') + '><span class="he-fmt-name">' + esc(t('he.pdfLandscape')) + '</span><span class="he-fmt-desc">' + esc(t('he.pdfLandscapeDesc')) + '</span></label>';
    h += '</div></div>';
    h += '<div data-export-scriptblock' + (interactive ? '' : ' class="is-disabled"') + '><div class="he-sub">' + esc(t('he.exportScripts')) + '</div><div class="he-fmtlist">';
    h += '<label class="he-fmt' + (keepOn ? '' : ' off') + '"><input type="radio" name="heExportMode" value="keep"' + (keep ? ' checked' : '') + (keepOn ? '' : ' disabled') + '><span class="he-fmt-name">' + esc(t('he.exportKeepScripts')) + ' <span class="he-fmt-badge he-fmt-good">' + esc(t('he.exportKeepScriptsRecommended')) + '</span></span><span class="he-fmt-desc">' + esc(t('he.exportKeepScriptsDesc')) + '</span></label>';
    h += '<label class="he-fmt' + (keepOn ? '' : ' off') + '"><input type="radio" name="heExportMode" value="freeze"' + (!keep ? ' checked' : '') + (keepOn ? '' : ' disabled') + '><span class="he-fmt-name">' + esc(t('he.exportFreeze')) + '</span><span class="he-fmt-desc">' + esc(t('he.exportFreezeDesc')) + '</span></label>';
    h += '</div></div>';
    h += '<p class="he-hint" data-export-fixednote' + (interactive ? ' hidden' : '') + '>' + esc(t('he.exportScriptsFixed')) + '</p>';
    if (S.interactiveCaptured) h += '<p class="he-hint" data-testid="he-export-dyn-note">' + esc(tl('he.iaKeepNote', '已按你点开的画面编辑：保留互动会从这个画面继续运行原网页，运行时重新生成的内容可能被原脚本刷新覆盖；要固定内容请选择「固定为现在的样子」。')) + '</p>';
    else if (S.dynamicRendered) h += '<p class="he-hint" data-testid="he-export-dyn-note">' + esc(tl('he.exportDynFixed', '已按网页运行后的画面载入：导出固定为现在的样子，原文件不会被改动。')) + '</p>';
    h += '<p class="he-hint">' + esc(t('he.exportStaticNote')) + '</p>';
    h += '<div class="he-sheet-actions"><button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.exportCancel')) + '</button><button type="button" class="he-btn he-primary" data-export="go" data-testid="he-export-go">' + esc(t('he.exportGo')) + '</button></div></div>';
    return h;
  }
  function openExportSheet() {
    if (S.interactive) { toast(t('he.interactiveOn')); return; }
    if (!exportFormatOk(S.exportFormat)) S.exportFormat = 'folder';
    if (!S.exportMode) S.exportMode = 'keep';
    openSheet(t('he.exportTitle'), exportSheetHtml(), null, true, 'export');
  }
  async function openPath(target, mode) {
    try {
      const r = await put('open-path', { target, mode });
      if (!r || !r.ok) toast(exportErrorInfo(r && r.error).text);
    } catch (e) { toast(exportErrorInfo(e).text); }
  }
  const EXPORT_ERROR_KEYS = {
    BAD_PATH: 'he.exportErr.BAD_PATH',
    BAD_FORMAT: 'he.exportErr.BAD_FORMAT',
    EXPORT_FAILED: 'he.exportErr.EXPORT_FAILED',
    OVERWRITE_SOURCE: 'he.exportErr.OVERWRITE_SOURCE',
    NO_FILES: 'he.exportErr.NO_FILES',
    TOO_LARGE: 'he.exportErr.TOO_LARGE',
    BAD_HTML: 'he.exportErr.BAD_HTML',
    OPEN_FAILED: 'he.exportErr.OPEN_FAILED',
    FETCH_FAILED: 'he.exportErr.FETCH_FAILED',
  };
  function exportErrorInfo(err) {
    const e = (err && typeof err === 'object') ? err : {};
    const code = String(e.code || '').trim().toUpperCase();
    const message = e.message || (typeof err === 'string' ? err : '');
    const detail = e.detail || '';
    let text = '';
    const key = code && EXPORT_ERROR_KEYS[code];
    if (key) { const s = t(key); if (s !== key) text = s; }
    if (!text) { const g = t('err.GENERIC'); text = g !== 'err.GENERIC' ? g : t('he.exportFailed'); }
    return { code, message: String(message || ''), detail: String(detail || ''), text };
  }
  function showExportError(err) {
    const info = exportErrorInfo(err);
    try { console.error('[html-export]', err); } catch { /* ignore */ }
    const raw = [info.code ? t('err.code', { code: info.code }) : '', info.message, info.detail].filter(Boolean).join('\n');
    openSheet(t('he.exportTitle'),
      '<div class="he-sheet-pad"><p>' + esc(t('he.exportFailed')) + '</p>'
      + '<p class="he-hint" data-testid="he-export-error-reason">' + esc(info.text) + '</p>'
      + (raw ? '<details class="err-details" data-testid="he-export-error-details"><summary>' + esc(t('err.details')) + '</summary><pre>' + esc(raw) + '</pre></details>' : '')
      + '<div class="he-sheet-actions"><button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.logClose')) + '</button></div></div>',
      null, false, 'export');
  }
  async function startExport() {
    if (S.busy) return;
    if (S.editing) finishEdit(true);
    const format = exportFormatOk(S.exportFormat) ? S.exportFormat : 'folder';
    const interactive = exportFormatIsInteractive(format);
    runChecks();
    const actionable = S.issues.filter((i) => i.actionable && !i.ignored);
    if (actionable.length) {
      const ok = await confirmBox(t('he.checkTitle'), t('he.checkIssues', { n: actionable.length }) + ' ' + t('he.checkFooter'), t('he.exportGo'));
      if (!ok) { openCheckSheet(); return; }
    }
    // PDF / 图片固定为现在的样子，不带原网页的互动；已按互动画面捕捉的动态页面允许“从当前画面继续互动”。
    const keepAllowed = !S.dynamicRendered || S.interactiveCaptured === true;
    const mode = (interactive && keepAllowed && S.exportMode !== 'freeze') ? 'exportKeep' : 'exportFreeze';
    let html = '';
    try { html = serialize(mode, { keepRelative: format === 'folder' || format === 'zip' || format === 'html' }); } catch (err) { console.error(err); html = ''; }
    if (!html || html.length < 20) { toast(t('he.exportNothing')); return; }
    const srcName = S.name || baseName(S.path) || 'index.html';
    const stem = srcName.replace(/\.[A-Za-z0-9]{1,8}$/, '') || srcName;
    const suggestedName = t('he.exportDefaultName', { name: stem });
    setBusy(true);
    try {
      const pick = await put('html-choose-export', { format, sourcePath: S.sourcePath || S.path || '', suggestedName });
      if (!pick || !pick.ok) { setBusy(false); showExportError(pick && pick.error); return; }
      const outPath = typeof pick.data === 'string' ? pick.data : '';
      if (!outPath) { setBusy(false); return; }
      const payload = { format, html, sourcePath: S.entryPath || S.path || '', outputPath: outPath, title: S.name || stem, baseUrl: S.baseUrl || '' };
      if (format === 'pdf') { payload.pageSize = normPdfPageSize(S.exportPdfPage); payload.landscape = !!S.exportPdfLandscape; }
      const res = await put('html-export', payload);
      setBusy(false);
      if (!res || !res.ok) { showExportError(res && res.error); return; }
      const outData = (res && res.data) || {};
      const savedPath = outData.path || outPath;
      S.lastExportPath = savedPath;
      S.log.push({ t: Date.now(), a: t('he.exportDone') + ' → ' + baseName(savedPath), html: '' });
      if (S.log.length > MAX_LOG) S.log.splice(0, S.log.length - MAX_LOG);
      persistLog();
      E.autosave.textContent = t('he.autosave.exported', { t: fmtClock(Date.now()) });
      const truncated = format === 'png' && outData.truncated === true;
      const pageH = Math.max(Math.round(Number(outData.pageHeight) || 0), Math.round(Number(outData.exportedHeight) || 0));
      const exportedH = Math.round(Number(outData.exportedHeight) || 0) || PNG_MAX_HEIGHT;
      const truncNote = truncated
        ? '<p class="he-hint" data-testid="he-export-truncated" style="background:var(--warn-soft);color:var(--warn-text);border:1px solid var(--line);border-radius:8px;padding:8px 10px;line-height:1.6">⚠ ' + esc(t('he.exportPngTruncated', { page: Math.max(pageH, exportedH), max: PNG_MAX_HEIGHT, exported: exportedH })) + '</p>'
        : '';
      openSheet(t('he.exportDone'), '<div class="he-sheet-pad"><p class="he-done">✓ ' + esc(t('he.exportDone')) + '</p><p class="he-hint he-path">' + esc(t('he.exportDonePath', { path: savedPath })) + '</p>' + truncNote + '<p class="he-hint">' + esc(mode === 'exportFreeze' ? t('he.exportFrozenNote') : t('he.exportKeptNote')) + '</p><div class="he-sheet-actions">' +
        '<button type="button" class="he-btn" data-export="reveal" data-testid="he-export-reveal">' + esc(tl('he.exportReveal', '打开所在文件夹')) + '</button>' +
        '<button type="button" class="he-btn he-primary" data-export="open" data-testid="he-export-open">' + esc(tl('he.exportOpen', '打开看看')) + '</button>' +
        '<button type="button" class="he-btn" data-export="again">' + esc(t('he.exportMore')) + '</button>' +
        '<button type="button" class="he-btn" data-export="close">' + esc(t('he.logClose')) + '</button></div></div>', null, false, 'export');
    } catch (err) { setBusy(false); showExportError(err); }
  }
  async function handleExportAction(act) {
    if (act === 'go') { await startExport(); }
    else if (act === 'again') { openExportSheet(); }
    else if (act === 'open') { if (S.lastExportPath) await openPath(S.lastExportPath, 'open'); }
    else if (act === 'reveal') { if (S.lastExportPath) await openPath(S.lastExportPath, 'reveal'); }
    else if (act === 'close') { closeSheet(); }
  }
  function syncTopMetrics() {
    try { if (E.top) E.shell.style.setProperty('--he-top-h', E.top.offsetHeight + 'px'); } catch { /* ignore */ }
  }
  function openSheet(title, bodyHtml, onMount, wide, kind) {
    syncTopMetrics();
    S.sheetKind = kind || '';
    E.sheetTitle.textContent = title;
    E.sheetBody.innerHTML = bodyHtml;
    E.sheet.classList.toggle('he-sheet-wide', !!wide);
    E.sheetMask.hidden = false;
    closeCtx();
    const first = E.sheet.querySelector('input:not([type="hidden"]),select,textarea,button');
    try { if (first) first.focus(); } catch { /* ignore */ }
    if (typeof onMount === 'function') { try { onMount(); } catch (err) { console.error(err); } }
    if (!E.sheet.contains(document.activeElement)) { try { E.sheet.focus(); } catch { /* ignore */ } }
  }
  function closeSheet() {
    E.sheetMask.hidden = true;
    E.sheetBody.innerHTML = '';
    S.sheetKind = '';
    S.sheet = null;
  }

  /* ============================================================
   * 事件绑定 / 键盘 / 对话框焦点
   * ============================================================ */
  function baseName(p) {
    const s = String(p || '').replace(/[\\/]+$/, '');
    return s.split(/[\\/]/).pop() || '';
  }

  function bindEvents() {
    const on = (id, ev, fn) => { const n = document.getElementById(id); if (n) n.addEventListener(ev, fn); };
    on('heBack', 'click', onBack);
    on('heUndo', 'click', undo);
    on('heRedo', 'click', redo);
    on('heFindBtn', 'click', openFindBar);
    on('heCheckBtn', 'click', openCheckSheet);
    on('heLogBtn', 'click', () => openLogSheet(null));
    on('heRestoreBtn', 'click', actResetEl);
    on('heHelpBtn', 'click', openShortcutSheet);
    on('heExportBtn', 'click', openExportSheet);
    on('heAddBtn', 'click', openAddSheet);
    on('hePageBtn', 'click', () => { setSel([]); renderPanel(); E.panel.scrollTop = 0; });
    on('heTplBtn', 'click', openTplSheet);
    on('heThemeBtn', 'click', openThemeSheet);
    on('heTableBtn', 'click', openTableSheet);
    on('heRespBtn', 'click', toggleRespMode);
    on('heRespResetBtn', 'click', async () => {
      const ok = await confirmBox(tl('he.respReset', '恢复默认'), tl('he.respResetNote', '平板上、手机上单独调过的样式会全部清掉，桌面版不受影响。'), tl('he.respReset', '恢复默认'));
      if (ok) { respResetAll(); toast(tl('he.respResetDone', '已恢复默认')); }
    });
    on('hePreviewBtn', 'click', togglePreview);
    on('heInteractBtn', 'click', toggleInteractive);
    on('heIACapture', 'click', captureInteractiveToEdit);
    on('heIAExit', 'click', () => exitInteractive(true));
    on('heIAReset', 'click', () => restartInteractive());
    on('heIAExternal', 'change', (e) => { S.iaAllowExternal = !!(e && e.target && e.target.checked); if (S.interactive) loadInteractiveFrame(); });
    if (E.iaEntries) E.iaEntries.addEventListener('click', (e) => { const b = e.target && e.target.closest ? e.target.closest('[data-ia-entry]') : null; if (!b || !S.interactive) return; postInteractive({ type: 'click', index: Number(b.getAttribute('data-ia-entry')) }); });
    on('heSheetClose', 'click', closeSheet);
    on('heMM', 'click', openMainMenu);
    on('heOpenBtn', 'click', openAnother);
    on('heSaveDraft', 'click', () => { saveDraftNow(true); });
    on('heUpBtn', 'click', () => actLayer('up'));
    on('heDownBtn', 'click', () => actLayer('down'));
    E.shell.addEventListener('mousedown', (e) => {
      if (S.editing && !(E.textBar && E.textBar.contains(e.target))) { try { finishEdit(true); } catch { /* ignore */ } }
      if (e.target === E.sheetMask) closeSheet();
    }, true);

    $$('.he-dev').forEach((b) => b.addEventListener('click', () => setDevice(b.getAttribute('data-device'))));

    if (E.autosave) E.autosave.addEventListener('click', () => { if (E.autosave.getAttribute('data-failed')) saveDraftNow(true); });
    if (E.gridChk) E.gridChk.addEventListener('change', () => { E.shell.classList.toggle('he-grid-on', !!E.gridChk.checked); });
    if (E.snapChk) E.snapChk.addEventListener('change', () => { if (!E.snapChk.checked) toast(tl('he.snapOff', '已关闭吸附：拖动时不再自动对齐网格和其他元素。')); });
    if (E.zoomSel) E.zoomSel.addEventListener('change', () => {
      const v = E.zoomSel.value;
      S.zoomMode = v === 'fit' ? 'fit' : Number(v);
      applyScale(); refreshOverlay(); positionFloats(selElements());
    });

    E.overlay.addEventListener('mousedown', onOverlayMouseDown);
    E.overlay.addEventListener('dblclick', onOverlayDblClick, true);

    root.addEventListener('click', onRootClick);
    root.addEventListener('change', onRootChange);
    root.addEventListener('input', onRootInput);
    root.addEventListener('keydown', onRootKeyDown);
    window.addEventListener('message', onInteractiveMessage);

    if (E.tree) {
      E.tree.addEventListener('click', onTreeClick);
      E.tree.addEventListener('dblclick', onTreeDblClick);
      E.tree.addEventListener('keydown', onTreeKey);
      E.tree.addEventListener('dragstart', onTreeDragStart);
      E.tree.addEventListener('dragover', onTreeDragOver);
      E.tree.addEventListener('drop', onTreeDrop);
      E.tree.addEventListener('dragend', () => { const d = E.tree.querySelector('.he-trow.he-dragging'); if (d) d.classList.remove('he-dragging'); });
    }
    E.stage.addEventListener('scroll', () => { if (S.sel.length) positionFloats(selElements()); });
  }

  function trapFocus(e) {
    if (e.key !== 'Tab') return;
    const f = Array.from(E.sheet.querySelectorAll('button:not([disabled]):not([hidden]), [href], input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter((n) => n.offsetParent !== null);
    if (!f.length) { e.preventDefault(); return; }
    const first = f[0], last = f[f.length - 1];
    if (!E.sheet.contains(document.activeElement)) { e.preventDefault(); first.focus(); return; }
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }

  function onRootKeyDown(e) {
    if (S.interactive) { if (e.key === 'Escape') { e.preventDefault(); exitInteractive(true); } return; }
    if (!E.sheetMask.hidden) {
      if (e.key === 'Tab') { trapFocus(e); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSheet(); }
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); handleEscape(); return; }
    const tg = e.target;
    const tag = tg && tg.tagName ? tg.tagName.toLowerCase() : '';
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || (tg && tg.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;
    if (!mod && !e.altKey && !typing && (e.key === '?' || (e.shiftKey && e.key === '/'))) { e.preventDefault(); openShortcutSheet(); return; }
    if (!mod || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 's') { e.preventDefault(); saveDraftNow(true); return; }
    if (k === 'f') { e.preventDefault(); openFindBar(); return; }
    if (typing) return;
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    else if ((k === 'z' && e.shiftKey) || k === 'y') { e.preventDefault(); redo(); }
    else if (k === 'g') { e.preventDefault(); actGroup(); }
  }

  function handleEscape() {
    if (!E.sheetMask.hidden) { closeSheet(); return true; }
    if (E.ctx && !E.ctx.hidden) { closeCtx(); return true; }
    if (S.editing) { finishEdit(true); return true; }
    if (!E.findBar.hidden) { S.findbarOpen = false; E.findBar.hidden = true; clearMarks(); return true; }
    if (S.preview) { togglePreview(); return true; }
    if (S.sel.length) { setSel([]); return true; }
    onBack();
    return true;
  }

  /* ---------- 左侧内容树：点选 / 双击改字 / 键盘 / 拖动调顺序 ---------- */
  let _treeDragId = '';
  function treeRowEl(target) { return target && target.closest ? target.closest('.he-trow') : null; }
  function onTreeClick(e) {
    const row = treeRowEl(e.target);
    if (!row) return;
    const el = elById(row.getAttribute('data-tree-id'));
    if (!el) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey) { toggleSel(el, true); return; }
    if (S.editing) finishEdit(true);
    setSel([el]);
    if (S.preview) return;
  }
  function onTreeDblClick(e) {
    const row = treeRowEl(e.target);
    if (!row) return;
    const el = elById(row.getAttribute('data-tree-id'));
    if (!el) return;
    setSel([el]);
    if (isLocked(el)) { toast(t('he.lockedToast')); return; }
    if (el.tagName === 'IMG') { actReplaceImg(); return; }
    if (canEditText(el)) startEdit(el);
    else { const p = E.panel.querySelector('input, select, textarea'); if (p) try { p.focus(); } catch { /* ignore */ } }
  }
  function onTreeKey(e) {
    const row = treeRowEl(e.target);
    if (!row) return;
    const rows = Array.from(E.tree.querySelectorAll('.he-trow'));
    const i = rows.indexOf(row);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const nx = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (nx) nx.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const el = elById(row.getAttribute('data-tree-id'));
      if (el) setSel([el]);
    }
  }
  function onTreeDragStart(e) {
    const row = treeRowEl(e.target);
    if (!row) return;
    _treeDragId = row.getAttribute('data-tree-id') || '';
    row.classList.add('he-dragging');
    try { e.dataTransfer.setData('text/plain', _treeDragId); e.dataTransfer.effectAllowed = 'move'; } catch { /* ignore */ }
  }
  function onTreeDragOver(e) {
    const row = treeRowEl(e.target);
    if (!row || !_treeDragId) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
  }
  function onTreeDrop(e) {
    const row = treeRowEl(e.target);
    if (!row || !_treeDragId) return;
    e.preventDefault();
    const src = elById(_treeDragId);
    const dst = elById(row.getAttribute('data-tree-id'));
    _treeDragId = '';
    if (!src || !dst || src === dst || isLocked(src)) return;
    if (src.contains(dst)) return;
    if (dst.parentElement && dst.parentElement.closest('[data-zj-lock]')) return;
    const r = row.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    try {
      if (dst.parentNode) dst.parentNode.insertBefore(src, after ? dst.nextSibling : dst);
    } catch { return; }
    record(tl('he.treeMoved', '调整了顺序'));
    setSel([src]);
  }

  /* ---------- 窗口事件 / 返回 / 清理 ---------- */
  const onWinResize = () => { if (S.destroyed) return; if (S.interactive) { E.frame.style.height = iaFrameHeight() + 'px'; return; } if (!S.doc) return; syncTopMetrics(); applyScale(); refreshOverlay(); positionFloats(selElements()); };
  const onBeforeUnload = () => {
    if (S.destroyed || !S.dirty) return;
    try { if (S.doc) storeDraft(draftKey(), S.name, serialize('edit'), S.interactiveCaptured); } catch { /* ignore */ }
  };

  let leaving = false;
  async function onBack() {
    if (leaving) return;
    if (S.dirty) {
      const ok = await confirmBox(
        tl('he.leaveTitle', '关闭编辑'),
        tl('he.leaveBody', '修改还没有导出。草稿会为你保留，下次打开还能接着改。'),
        tl('he.leaveDirty', '关闭编辑')
      );
      if (!ok) return;
    }
    leaving = true;
    try { if (S.dirty) saveDraftNow(false); } catch { /* ignore */ }
    cleanup();
    try { if (typeof cfg.onClose === 'function') cfg.onClose(); } catch { /* ignore */ }
  }

  function cleanup() {
    S.destroyed = true;
    clearTimeout(S.saveTimer);
    clearInterval(S.timer);
    clearTimeout(_findTimer);
    clearTimeout(S.bannerTimer);
    try {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onBeforeUnload);
      window.removeEventListener('resize', onWinResize);
      window.removeEventListener('message', onInteractiveMessage);
    } catch { /* ignore */ }
    S.doc = null; S.win = null;
  }

  function showFatal(msg) {
    root.innerHTML = '<div class="he-fatal" role="alert"><div class="he-fatal-msg"></div><div class="he-sheet-actions"><button type="button" class="he-btn he-primary" id="heFatalBack" data-testid="he-fatal-back">' + esc(t('he.back')) + '</button></div></div>';
    const p = root.querySelector('.he-fatal-msg');
    if (p) p.textContent = msg || tl('he.loadError', '这个网页暂时打不开，请确认文件还在，再试一次。');
    const b = root.querySelector('#heFatalBack');
    if (b) b.addEventListener('click', () => { cleanup(); try { if (typeof cfg.onClose === 'function') cfg.onClose(); } catch { /* ignore */ } });
  }

  /* ---------- 启动 ---------- */
  const ctrl = {
    focus() { try { E.frame.focus(); if (E.frame.contentWindow) E.frame.contentWindow.focus(); } catch { /* ignore */ } },
    handleEscape,
    destroy() { try { cleanup(); } catch { /* ignore */ } },
  };

  async function loadCurrent() {
    let data = null;
    let fromPending = false;
    if (S.pendingHtml) {
      fromPending = true;
      data = { html: S.pendingHtml, name: S.initName || S.name || 'index.html', dir: '', path: '', scriptHeavy: false };
      S.pendingHtml = '';
    } else {
      try {
        const res = await put('html-load', { path: S.path });
        if (!res || !res.ok) throw new Error((res && res.error && res.error.message) || t('err.GENERIC'));
        data = res.data || {};
      } catch (err) {
        if (!S.destroyed) showFatal(err && err.message ? err.message : String(err));
        return;
      }
    }
    if (S.destroyed) return;

    S.name = data.name || baseName(S.path) || 'index.html';
    S.dir = data.dir || '';
    S.sourcePath = data.sourcePath || data.path || (fromPending ? '' : S.path) || '';
    S.entryPath = data.path || '';
    S.scriptHeavy = !!data.scriptHeavy;
    S.interactive = false; S.interactiveCaptured = false; S.iaCaptureWait = null; S.iaReady = false; S.iaEntries = []; S.iaPath = [];
    if (E.shell) E.shell.classList.remove('he-interacting');
    if (E.iaBar) E.iaBar.hidden = true;
    if (E.interactBtn) { E.interactBtn.classList.remove('on'); E.interactBtn.setAttribute('aria-pressed', 'false'); E.interactBtn.textContent = t('he.interactive'); }
    if (!Array.isArray(S.log)) S.log = [];
    E.name.textContent = S.name;
    E.name.title = S.sourcePath || data.path || S.path || S.baseUrl || S.name;

    let html = String(data.html || '');
    S.orig = new Map();
    S.baselineMs = 0;
    S.dirty = false;
    S.savedAt = 0;
    // 新建 / 从网址打开：每次都以主进程给的内容为准，不恢复同名旧草稿。
    const saved = fromPending ? null : readDraft(draftKey());
    const usingDraft = !!(saved && typeof saved.html === 'string' && saved.html && saved.html !== html);
    if (usingDraft) {
      html = saved.html;
      S.dirty = true;
      S.savedAt = saved.savedAt || Date.now();
      // 草稿来自「编辑当前画面」捕获：重开后可继续选择“保留原网页互动”。
      if (saved.captured === true) S.interactiveCaptured = true;
    } else if (saved && saved.html === html) {
      S.savedAt = saved.savedAt || 0;
    }
    // 首次打开且页面带脚本：先运行一次脚本抓取渲染后的 DOM，避免动态页面在编辑器里显示为空白容器。
    // 进入互动浏览时运行这份文本（已编辑/草稿则用 serialize('edit')）；不能拿运行后的快照再跑脚本。
    S.sourceHtml = html;
    if (!usingDraft && /<script[\s>]/i.test(html)) {
      const rendered = await renderDynamicOnce(html);
      if (rendered && rendered.length > html.length * 0.2) {
        html = rendered;
        S.dynamicRendered = true;
        S.exportMode = 'freeze';
        showBanner(tl('he.dynRendered', '已先按当前显示内容载入这个网页：可以直接点选修改；导出默认固定为现在的样子，需要原网页互动可在导出里选“保留”。'));
      }
    } else if (usingDraft && /<script[\s>]/i.test(html)) {
      S.dynamicRendered = true;
    }

    await loadFrameFromHtml(html);
    if (S.destroyed) return;
    rebuildRespFromStyle();
    initStack(serialize('edit'));
    S.dirty = false;
    if (S.savedAt) {
      E.autosave.textContent = t('he.autosave.saved', { t: fmtClock(S.savedAt) });
      S.dirty = true;
    } else {
      E.autosave.textContent = '';
    }
    setLeftTab('tree');
    setDevice('desktop');
    E.zoomSel.value = 'fit';
    applyScale(); refreshOverlay(); showRespControls(); updateUndoButtons(); updateStageEmpty();
    if (S.scriptHeavy) {
      showBanner(tl('he.scriptWarning', '这个网页带有互动效果。编辑时不会运行它们；导出时可选“保留原网页互动”或“固定为现在的样子”。'));
    }
    if (saved && saved.html === html && S.savedAt) {
      setTimeout(() => { if (!S.destroyed) toast(tl('he.draftRestored', '已恢复上次保存的草稿，可以接着改。')); }, 60);
    }
    return true;
  }

  let openingAnother = false;
  async function openAnother() {
    if (openingAnother || S.busy) return;
    if (S.dirty) {
      const ok = await confirmBox(tl('he.openDirtyTitle', '换一个网页'), tl('he.openDirtyBody', '当前网页有修改还没导出。换之前会先把草稿存好。'), tl('he.openFile', '打开另一个…'));
      if (!ok) return;
      try { saveDraftNow(false); } catch { /* ignore */ }
    }
    openingAnother = true;
    let path = '';
    try {
      const r = await put('choose-files', { kind: 'html', multiple: false });
      const d = r && r.ok ? r.data : null;
      const list = Array.isArray(d) ? d : (d && Array.isArray(d.paths) ? d.paths : []);
      path = list[0] || '';
    } catch { path = ''; }
    openingAnother = false;
    if (!path) return;
    if (String(path) === String(S.sourcePath || S.path)) { toast(tl('he.openSame', '已经是这个网页了。')); return; }
    const prevPath = S.path;
    S.path = String(path);
    S.sel = [];
    S.zoomMode = 'fit';
    S.busy = false;
    const ok = await loadCurrent();
    if (!ok) { S.path = prevPath; toast(tl('he.openFail', '没能打开这个网页。')); }
  }

  /* ============================================================
   * 从网址打开 / 新建网页：用主进程给出的内容替换当前页面
   * （不落盘；草稿键用页面名，导出时走 sourcePath:'' + baseUrl）
   * ============================================================ */
  async function replaceCurrentPage(html, name, baseUrl) {
    const body = String(html || '');
    if (!body) return false;
    if (S.editing) { try { finishEdit(true); } catch { /* ignore */ } }
    try { if (S.dirty && S.doc) saveDraftNow(false); } catch { /* ignore */ }
    closeCtx();
    if (!E.sheetMask.hidden) closeSheet();
    if (S.preview) { try { togglePreview(); } catch { /* ignore */ } }
    S.path = '';
    S.baseUrl = String(baseUrl || '');
    S.name = String(name || '') || t('he.newPageName');
    S.initName = S.name;
    S.pendingHtml = body;
    S.savedAt = 0;
    S.dirty = false;
    S.sel = [];
    S.zoomMode = 'fit';
    S.orig = new Map();
    S.busy = false;
    showBanner('');
    const ok = await loadCurrent();
    if (!ok) return false;
    toast(baseUrl ? t('he.urlDone', { name: S.name }) : t('he.newDone', { name: S.name }));
    return true;
  }

  let urlBusy = false;
  function openUrlSheet() {
    const body = '<div class="he-sheet-pad">' +
      '<p class="he-hint">' + esc(t('he.urlHint')) + '</p>' +
      '<label class="he-sub" for="heUrlInput">' + esc(t('he.urlLabel')) + '</label>' +
      '<input type="text" id="heUrlInput" class="he-input he-url-input" data-testid="he-url-input" placeholder="https://" autocomplete="off" spellcheck="false">' +
      '<div id="heUrlNote" class="he-hint" data-testid="he-url-note"></div>' +
      '<div class="he-sheet-actions"><button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.exportCancel')) + '</button><button type="button" class="he-btn he-primary" id="heUrlGo" data-testid="he-url-go">' + esc(t('he.urlGo')) + '</button></div></div>';
    openSheet(t('he.urlTitle'), body, () => {
      const inp = $('#heUrlInput'); const go = $('#heUrlGo');
      if (inp) inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); if (go) go.click(); } });
      if (go) go.addEventListener('click', () => { submitOpenUrl(); });
    }, false, 'url');
  }
  async function submitOpenUrl() {
    if (urlBusy) return;
    const inp = $('#heUrlInput'); const note = $('#heUrlNote');
    const url = inp ? String(inp.value || '').trim() : '';
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
      if (note) note.textContent = t('he.urlBad');
      toast(t('he.urlBad'));
      if (inp) { try { inp.focus(); } catch { /* ignore */ } }
      return;
    }
    urlBusy = true;
    const go = $('#heUrlGo'); if (go) go.disabled = true;
    if (note) note.textContent = t('he.urlFetching');
    const res = await put('html-open-url', { url });
    urlBusy = false;
    if (!res || !res.ok || !res.data || typeof res.data.html !== 'string' || !res.data.html) {
      const go2 = $('#heUrlGo'); if (go2) go2.disabled = false;
      const note2 = $('#heUrlNote'); if (note2) note2.textContent = t('he.urlFailed');
      toast(t('he.urlFailed'));
      return;
    }
    const d = res.data;
    await replaceCurrentPage(d.html, d.name || '', d.baseUrl || url);
  }

  let newBusy = false;
  const PAGE_TEMPLATES = [
    ['blank', 'he.newTplBlank'],
    ['onepage', 'he.newTplOnepage'],
    ['event', 'he.newTplEvent'],
    ['resume', 'he.newTplResume'],
    ['portfolio', 'he.newTplPortfolio'],
  ];
  function openNewSheet() {
    let h = '<div class="he-sheet-pad"><p class="he-hint">' + esc(t('he.newHint')) + '</p><div class="he-fmtlist">';
    for (const [key, lk] of PAGE_TEMPLATES) {
      const dk = t(lk + 'Desc');
      h += '<button type="button" class="he-fmt he-tplpick" data-he-new="' + key + '" data-testid="he-new-' + key + '"><span class="he-fmt-name">' + esc(t(lk)) + '</span>' + (dk !== lk + 'Desc' ? '<span class="he-fmt-desc">' + esc(dk) + '</span>' : '') + '</button>';
    }
    h += '</div><div class="he-sheet-actions"><button type="button" class="he-btn" data-sheet-cancel>' + esc(t('he.exportCancel')) + '</button></div></div>';
    openSheet(t('he.newTitle'), h, null, false, 'new');
  }
  async function createNewPage(template) {
    if (newBusy) return;
    if (!PAGE_TEMPLATES.some(([k]) => k === template)) template = 'blank';
    newBusy = true;
    const res = await put('html-new', { template });
    newBusy = false;
    if (!res || !res.ok || !res.data || typeof res.data.html !== 'string' || !res.data.html) {
      toast(t('he.newFailed'));
      return;
    }
    const d = res.data;
    await replaceCurrentPage(d.html, d.name || '', '');
  }

  function openMainMenu() {
    if (!E.mm) return;
    const r = E.mm.getBoundingClientRect();
    openMenu([
      { key: 'openFile', label: t('he.openFile') },
      { key: 'openUrl', label: t('he.openUrl') + '…' },
      { key: 'newPage', label: t('he.newPage') + '…' },
      { key: 'saveDraft', label: t('he.saveDraft') },
      '-',
      { key: 'find', label: t('he.find') },
      { key: 'check', label: t('he.checkTitle') },
      { key: 'log', label: t('he.logTitle') },
      '-',
      { key: 'preview', label: S.preview ? t('he.previewOn') : t('he.preview') },
      { key: 'export', label: t('he.exportTitle') + '…' },
      '-',
      { key: 'back', label: t('he.backWorkbench') },
    ], r.left, r.bottom + 4);
  }

  async function init() {
    bindEvents();
    syncTopMetrics();
    if (typeof ResizeObserver === 'function' && E.top) { try { const ro = new ResizeObserver(() => syncTopMetrics()); ro.observe(E.top); } catch { /* ignore */ } }
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onBeforeUnload);
    window.addEventListener('resize', onWinResize);
    S.timer = setInterval(() => { if (S.dirty && S.doc && !S.busy && !S.interactive) saveDraftNow(false); }, 60000);
    await loadCurrent();
  }

  init().catch((err) => { console.error('[html-editor] init', err); showFatal(err && err.message ? err.message : String(err)); });
  return ctrl;
}

window.ZJHtmlEditor = { mount, drafts, draftInfo, clearDrafts };
