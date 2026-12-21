// 指间轻转 · HTML 轻编辑（静态预览、文字/图片修改、撤销重做、另存副本）
const MAX_STACK = 40;
const BLOCK_SEL = 'p,h1,h2,h3,h4,h5,h6,li,td,th,blockquote,figcaption,dt,dd,pre,address,article,section,header,footer,div';

function injectBaseLocal(html, baseHref) {
  const esc = String(baseHref).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const tag = `<base href="${esc}" data-zhijian-base="1">`;
  const s = String(html || '');
  if (/<head\b[^>]*>/i.test(s)) return s.replace(/<head\b[^>]*>/i, (m) => m + tag);
  if (/<html\b[^>]*>/i.test(s)) return s.replace(/<html\b[^>]*>/i, (m) => m + '<head>' + tag + '</head>');
  return tag + s;
}

function dirToFileUrl(dir) {
  let d = String(dir || '').replace(/\\/g, '/');
  if (!d.startsWith('/')) d = '/' + d;
  return 'file://' + d.split('/').map((p) => encodeURIComponent(p)).join('/') + '/';
}

export function createHtmlEditor(cfg) {
  const { invoke, getT, toast, onOpen, onSaved } = cfg;
  const $ = (s) => document.querySelector(s);
  const frame = $('#heFrame');
  const stage = $('#heStage');
  const selBar = $('#heSelBar');
  const imgBar = $('#heImgBar');
  const textPop = $('#heTextPop');
  const altPop = $('#heAltPop');
  const textInput = $('#heTextInput');
  const altInput = $('#heAltInput');
  const hintEl = $('#heHint');
  const warnEl = $('#heScriptWarn');
  const emptyEl = $('#heEmpty');
  const btnUndo = $('#heUndo'), btnRedo = $('#heRedo');

  let sourcePath = '';
  let sourceDir = '';
  let baseHref = '';
  let doc = null;
  let stack = [];
  let idx = -1;
  let modified = false;
  let fit = false;
  let scriptHeavy = false;
  let selectedImg = null;
  let lastRange = null;
  let textMode = 'edit';
  let editEl = null;
  let editBefore = '';
  let loadSeq = 0;

  function t(k, v) { try { return getT()(k, v); } catch { return k; } }

  function bindStaticUi() {
    for (const el of [selBar, imgBar, textPop, altPop]) {
      el.addEventListener('mousedown', (e) => e.preventDefault());
    }
    selBar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-he]'); if (!b) return;
      const act = b.dataset.he;
      if (act === 'delete') { deleteSelection(); return; }
      openTextPop(act);
    });
    imgBar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-he]'); if (!b) return;
      const act = b.dataset.he;
      if (act === 'imgReplace') replaceImage();
      else if (act === 'imgAlt') openAltPop();
      else if (act === 'imgDelete') deleteImage();
    });
    $('#heTextOk').addEventListener('click', applyTextPop);
    $('#heTextCancel').addEventListener('click', hideTextPop);
    $('#heAltOk').addEventListener('click', applyAltPop);
    $('#heAltCancel').addEventListener('click', hideAltPop);
    textInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); applyTextPop(); } else if (e.key === 'Escape') { e.preventDefault(); hideTextPop(); } });
    altInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyAltPop(); } else if (e.key === 'Escape') { e.preventDefault(); hideAltPop(); } });
    $('#heUndo').addEventListener('click', undo);
    $('#heRedo').addEventListener('click', redo);
    $('#heFit').addEventListener('click', toggleFit);
    $('#heSave').addEventListener('click', () => save(false));
    $('#heSaveAs').addEventListener('click', () => save(true));
    stage.addEventListener('scroll', hideFloats);
  }

  function updateHint() {
    hintEl.textContent = t('he.hint');
    warnEl.hidden = !scriptHeavy;
    warnEl.textContent = t('he.scriptHeavy');
  }

  function refreshLabels() {
    updateHint();
    updateButtons();
    $('#heBadge').textContent = t('he.badge.modified');
  }

  function updateButtons() {
    btnUndo.disabled = idx <= 0;
    btnRedo.disabled = idx >= stack.length - 1;
    const badge = $('#heBadge');
    if (badge) { badge.hidden = !modified; }
    $('#heFit').classList.toggle('on', fit);
  }

  function doctypeString() {
    const dt = doc && doc.doctype;
    if (!dt) return '<!DOCTYPE html>';
    let s = '<!DOCTYPE ' + dt.name;
    if (dt.publicId) s += ' PUBLIC "' + dt.publicId + '"';
    if (dt.systemId) s += (dt.publicId ? ' ' : ' SYSTEM ') + '"' + dt.systemId + '"';
    return s + '>';
  }

  function serializeSnapshot() {
    if (!doc) return '';
    const clone = doc.documentElement.cloneNode(true);
    clone.querySelectorAll('#__zj_he_ui__').forEach((n) => n.remove());
    clone.querySelectorAll('base[data-zhijian-base]').forEach((n) => n.remove());
    clone.querySelectorAll('.zj-he-imgsel').forEach((n) => n.classList.remove('zj-he-imgsel'));
    clone.querySelectorAll('[contenteditable]').forEach((n) => n.removeAttribute('contenteditable'));
    return doctypeString() + '\n' + clone.outerHTML;
  }

  function setRecord(html) {
    stack = stack.slice(0, idx + 1);
    stack.push(html);
    if (stack.length > MAX_STACK) stack.shift();
    idx = stack.length - 1;
    modified = stack[idx] !== stack[0];
    hideFloats();
    updateButtons();
  }

  function recordAfter(beforeHtml) {
    finishInlineEdit(true);
    const after = serializeSnapshot();
    if (after && after !== beforeHtml) setRecord(after);
    else modified = stack[idx] !== stack[0], updateButtons();
  }

  function applyUiCss() {
    if (!doc) return;
    let st = doc.getElementById('__zj_he_ui__');
    if (!st) {
      st = doc.createElement('style');
      st.id = '__zj_he_ui__';
      (doc.head || doc.documentElement).appendChild(st);
    }
    st.textContent = 'img{cursor:pointer} img.zj-he-imgsel{outline:2px solid #0a8f7a !important;outline-offset:2px}';
    if (fit) {
      const w = Math.max(doc.documentElement.scrollWidth || 0, doc.body ? (doc.body.scrollWidth || 0) : 0);
      const cw = frame.clientWidth || 1;
      if (w > cw + 4) {
        const z = Math.max(0.3, Math.min(1, cw / w));
        st.textContent += ` html{zoom:${z}!important}`;
      }
    }
  }

  function hideFloats() {
    selBar.hidden = true;
    imgBar.hidden = true;
  }
  function hideTextPop() { textPop.hidden = true; }
  function hideAltPop() { altPop.hidden = true; }

  function rectToStage(r) {
    const fr = frame.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    return { left: fr.left - sr.left + r.left, top: fr.top - sr.top + r.top, width: r.width, height: r.height };
  }

  function placeBar(el, r, preferBelow = false) {
    el.hidden = false;
    const pos = rectToStage(r);
    const bw = el.offsetWidth || 240;
    const bh = el.offsetHeight || 40;
    const sw = stage.clientWidth;
    let left = pos.left + pos.width / 2 - bw / 2;
    left = Math.max(8, Math.min(sw - bw - 8, left));
    let top = preferBelow ? pos.top + pos.height + 8 : pos.top - bh - 8;
    if (!preferBelow && top < 8) top = pos.top + pos.height + 8;
    top = Math.max(8, Math.min(stage.clientHeight - bh - 8, top));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }

  function clearImgSel() {
    if (selectedImg) { try { selectedImg.classList.remove('zj-he-imgsel'); } catch {} }
    selectedImg = null;
    imgBar.hidden = true;
  }

  function updateSelBar() {
    if (!doc || editEl) return;
    const sel = doc.getSelection ? doc.getSelection() : null;
    if (!sel || sel.rangeCount === 0) { selBar.hidden = true; return; }
    const range = sel.getRangeAt(0);
    if (range.collapsed || !String(range.toString()).trim()) { selBar.hidden = true; return; }
    let rect = range.getBoundingClientRect();
    if ((!rect || (rect.width === 0 && rect.height === 0)) && sel.rangeCount) rect = sel.getRangeAt(0).getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) { selBar.hidden = true; return; }
    lastRange = range.cloneRange();
    placeBar(selBar, rect, false);
  }

  function deleteSelection() {
    if (!doc || !lastRange) return;
    const before = serializeSnapshot();
    try {
      lastRange.deleteContents();
      const sel = doc.getSelection(); if (sel) sel.removeAllRanges();
    } catch {}
    recordAfter(before);
  }

  function openTextPop(mode) {
    if (!doc || !lastRange) return;
    textMode = mode === 'replace' ? 'replace' : 'edit';
    textInput.value = lastRange.toString();
    selBar.hidden = true;
    placeBar(textPop, lastRange.getBoundingClientRect(), false);
    updateSingleText();
    textInput.focus(); textInput.select();
  }

  function updateSingleText() {
    const ok = $('#heTextOk');
    if (ok) ok.textContent = t(textMode === 'replace' ? 'he.replace' : 'he.edit');
  }

  function applyTextPop() {
    if (!doc || !lastRange) { hideTextPop(); return; }
    const before = serializeSnapshot();
    const val = textInput.value;
    try {
      if (textMode === 'replace') {
        lastRange.deleteContents();
        lastRange.insertNode(doc.createTextNode(val));
      } else {
        lastRange.deleteContents();
        lastRange.insertNode(doc.createTextNode(val));
      }
      const sel = doc.getSelection(); if (sel) sel.removeAllRanges();
    } catch (e) { toast(String(e && e.message || e)); }
    hideTextPop();
    lastRange = null;
    recordAfter(before);
  }

  function onKeyDown(e) {
    if (editEl) {
      if (e.key === 'Escape') { e.preventDefault(); finishInlineEdit(); }
      else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finishInlineEdit(); }
      return;
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && doc) {
      const sel = doc.getSelection();
      if (sel && sel.rangeCount && !sel.getRangeAt(0).collapsed) {
        e.preventDefault();
        lastRange = sel.getRangeAt(0).cloneRange();
        deleteSelection();
      }
    }
  }

  function onDblClick(e) {
    if (!doc) return;
    const target = e.target;
    if (!target || target.nodeType !== 1) return;
    if (target.closest('img,a,input,textarea,select,button')) return;
    try {
      const sel = doc.getSelection();
      if (sel) sel.removeAllRanges();
    } catch {}
    hideFloats();
    const block = target.closest(BLOCK_SEL) || target;
    if (!block || block === doc.body || block === doc.documentElement) return;
    editBefore = serializeSnapshot();
    editEl = block;
    try { block.setAttribute('contenteditable', 'plaintext-only'); } catch { block.setAttribute('contenteditable', 'true'); }
    try { block.focus(); } catch {}
  }

  function finishInlineEdit(suppressRecord = false) {
    if (!editEl) return;
    const el = editEl;
    editEl = null;
    try { el.removeAttribute('contenteditable'); } catch {}
    try { el.blur(); } catch {}
    if (suppressRecord) return;
    try {
      const after = serializeSnapshot();
      if (after && after !== editBefore) setRecord(after);
    } catch {}
    editBefore = '';
  }

  function selectImage(img) {
    if (!img || !doc) return;
    if (selectedImg !== img) clearImgSel();
    if (editEl) finishInlineEdit();
    selectedImg = img;
    img.classList.add('zj-he-imgsel');
    selBar.hidden = true;
    const r = img.getBoundingClientRect();
    placeBar(imgBar, r, false);
  }

  async function replaceImage() {
    if (!selectedImg) return;
    const before = serializeSnapshot();
    const r = await invoke('html-pick-image');
    if (!r.ok) { toast(r.error.message || t('he.error')); return; }
    if (!r.data || !r.data.dataUrl) return;
    selectedImg.setAttribute('src', r.data.dataUrl);
    recordAfter(before);
    // 重新显示选中框（setRecord 隐藏了浮条）
    if (selectedImg) { const img = selectedImg; selectedImg = null; selectImage(img); }
  }

  function openAltPop() {
    if (!selectedImg) return;
    altInput.value = selectedImg.getAttribute('alt') || '';
    imgBar.hidden = true;
    placeBar(altPop, selectedImg.getBoundingClientRect(), false);
    altInput.focus(); altInput.select();
  }

  function applyAltPop() {
    if (!selectedImg) { hideAltPop(); return; }
    const before = serializeSnapshot();
    const v = altInput.value;
    if (v) selectedImg.setAttribute('alt', v); else selectedImg.removeAttribute('alt');
    hideAltPop();
    recordAfter(before);
  }

  function deleteImage() {
    if (!selectedImg) return;
    const before = serializeSnapshot();
    try { selectedImg.remove(); } catch {}
    clearImgSel();
    recordAfter(before);
  }

  function attachDocListeners(d) {
    d.addEventListener('click', (e) => {
      if (editEl) return;
      const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (a) e.preventDefault();
      const img = e.target && e.target.closest ? e.target.closest('img') : null;
      if (img) { selectImage(img); } else { clearImgSel(); selBar.hidden = true; }
    }, true);
    d.addEventListener('submit', (e) => e.preventDefault(), true);
    d.addEventListener('mouseup', () => { setTimeout(() => { if (!editEl) updateSelBar(); }, 0); });
    d.addEventListener('keyup', () => { if (!editEl) updateSelBar(); });
    d.addEventListener('mousedown', () => { hideTextPop(); hideAltPop(); }, true);
    d.addEventListener('keydown', onKeyDown, true);
    d.addEventListener('dblclick', onDblClick);
    d.addEventListener('blur', () => { if (editEl) finishInlineEdit(); }, true);
    try { d.defaultView.addEventListener('scroll', hideFloats); } catch {}
  }

  function loadFrameHtml(html) {
    const seq = ++loadSeq;
    return new Promise((resolve) => {
      const onload = () => {
        if (seq !== loadSeq) { frame.removeEventListener('load', onload); return; }
        frame.removeEventListener('load', onload);
        resolve();
      };
      frame.addEventListener('load', onload);
      frame.srcdoc = injectBaseLocal(html, baseHref);
      setTimeout(() => { if (seq === loadSeq) resolve(); }, 5000);
    }).then(() => {
      if (seq !== loadSeq) return;
      doc = frame.contentDocument;
      if (!doc) return;
      try {
        doc.querySelectorAll('meta[http-equiv]').forEach((m) => {
          if (String(m.getAttribute('http-equiv')).toLowerCase() === 'refresh') m.remove();
        });
      } catch {}
      attachDocListeners(doc);
      editEl = null; selectedImg = null; lastRange = null;
      hideFloats(); hideTextPop(); hideAltPop();
      applyUiCss();
    });
  }

  async function open(source) {
    const r = await invoke('html-load', { path: source });
    if (!r.ok) { toast(r.error.message || t('he.error')); return false; }
    sourcePath = r.data.path;
    sourceDir = r.data.dir;
    baseHref = dirToFileUrl(sourceDir);
    scriptHeavy = !!r.data.scriptHeavy;
    $('#heName').textContent = r.data.name || '';
    fit = false;
    stack = []; idx = -1; modified = false;
    updateHint();
    $('#htmlEditor').hidden = false;
    emptyEl.hidden = true;
    await loadFrameHtml(r.data.html);
    if (!doc) { toast(t('he.error')); return false; }
    const snap = serializeSnapshot();
    stack = [snap]; idx = 0; modified = false;
    updateButtons();
    applyUiCss();
    if (typeof onOpen === 'function') onOpen(source, r.data);
    return true;
  }

  function close() {
    loadSeq += 1;
    sourcePath = ''; sourceDir = ''; baseHref = '';
    doc = null; stack = []; idx = -1; modified = false; fit = false; editEl = null;
    hideFloats(); hideTextPop(); hideAltPop();
    try { frame.srcdoc = '<!doctype html><html><body></body></html>'; } catch {}
    $('#htmlEditor').hidden = true;
  }

  async function undo() {
    if (idx <= 0 || !doc) return;
    idx -= 1;
    const html = stack[idx];
    await loadFrameHtml(html);
    modified = stack[idx] !== stack[0];
    applyUiCss();
    updateButtons();
  }

  async function redo() {
    if (idx >= stack.length - 1 || !doc) return;
    idx += 1;
    const html = stack[idx];
    await loadFrameHtml(html);
    modified = stack[idx] !== stack[0];
    applyUiCss();
    updateButtons();
  }

  function toggleFit() {
    fit = !fit;
    applyUiCss();
    updateButtons();
  }

  async function save(asNew) {
    if (!doc || !sourcePath) return;
    finishInlineEdit();
    const html = serializeSnapshot();
    let outputPath = '';
    if (asNew) {
      const pick = await invoke('html-choose-save', { source: sourcePath });
      if (!pick.ok) { toast(pick.error.message || t('he.error')); return; }
      outputPath = pick.data || '';
      if (!outputPath) return;
    }
    const r = await invoke('html-save', { source: sourcePath, html, ...(outputPath ? { outputPath } : {}) });
    if (!r.ok) { toast(r.error.message || t('he.error')); return; }
    modified = false;
    sourcePath = r.data.path;
    sourceDir = r.data.outDir;
    baseHref = dirToFileUrl(sourceDir);
    $('#heName').textContent = r.data.name;
    updateButtons();
    toast(t('he.saved', { name: r.data.name }));
    if (typeof onSaved === 'function') onSaved(r.data);
  }

  function updateUiLanguage() {
    refreshLabels();
    if (!textPop.hidden) updateSingleText();
  }

  bindStaticUi();

  return {
    open, close, save, undo, redo, isOpen: () => !$('#htmlEditor').hidden,
    refreshLabels: updateUiLanguage,
    get sourcePath() { return sourcePath; },
    serialize: serializeSnapshot,
  };
}
