// 指间轻转 · 编辑网页的「互动浏览」支持。
// 设计：原网页脚本只在隔离 iframe 中运行一次（sandbox=allow-scripts，无 allow-same-origin），
// 页面无法访问编辑器的窗口 / 本地接口；观察与取证全部通过 postMessage 桥完成。
// 用户点开菜单、弹窗、隐藏页面后，把当前 DOM 快照交回编辑器做静态所见即所得编辑。
// 本模块只导出字符串/DOM 工具，不直接读写文件，便于在 Node 下单测。

export const IA_BRIDGE_ID = 'zj-ia-bridge';
export const IA_CSP_ATTR = 'data-zj-ia-csp';
export const IA_KEY = 'zjia';

/** 互动浏览 iframe 的 CSP：默认不联网，只允许内联样式/脚本与内联后的本地资源。 */
export function interactiveCsp(allowExternal = false) {
  const ext = allowExternal ? ' https: http:' : '';
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval' data: blob:" + ext,
    "style-src 'unsafe-inline' data: blob:" + ext,
    "img-src data: blob: file:" + ext,
    'font-src data: blob: file:' + ext,
    'media-src data: blob: file:' + ext,
    'connect-src ' + (allowExternal ? "'self' https: http:" : "'none'"),
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** 注入到互动页面里的桥：只做三件事——上报可点入口、上报触发路径、按请求回传当前 DOM 快照。 */
export function interactiveBridgeScript(token) {
  const T = JSON.stringify(String(token || ''));
  return [
    '(function () {',
    '  var T = ' + T + ';',
    '  var SEL = \'a[href],button,input[type="button"],input[type="submit"],[role="button"],[role="tab"],[onclick],[data-page],[data-target^="#"],[data-action],[data-bs-toggle],[aria-controls],[data-toggle],summary,.nav-item,.tab,[class*="menu-item"],[class*="nav-item"]\';',
    '  var els = [];',
    '  var lastSig = "";',
    '  function send(m) { try { m.zjia = T; parent.postMessage(m, "*"); } catch (e) {} }',
    '  function visible(el) {',
    '    try {',
    '      if (!el || !el.isConnected) return false;',
    '      var r = el.getBoundingClientRect();',
    '      if (r.width < 2 || r.height < 2) return false;',
    '      var cs = getComputedStyle(el);',
    '      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;',
    '      return true;',
    '    } catch (e) { return false; }',
    '  }',
    '  function labelOf(el) {',
    '    var s = el.getAttribute && (el.getAttribute("aria-label") || el.getAttribute("title"));',
    '    if (!s && el.tagName === "INPUT") s = el.value || el.getAttribute("placeholder");',
    '    if (!s) s = (el.innerText || el.textContent || "");',
    '    s = String(s || "").replace(/\\s+/g, " ").trim();',
    '    if (s.length > 28) s = s.slice(0, 27) + "…";',
    '    return s || String(el.tagName || "元素").toLowerCase();',
    '  }',
    '  function collect() {',
    '    var raw = [];',
    '    try { raw = Array.prototype.slice.call(document.querySelectorAll(SEL)); } catch (e) { raw = []; }',
    '    var out = [];',
    '    for (var i = 0; i < raw.length && out.length < 60; i++) {',
    '      if (visible(raw[i])) out.push(raw[i]);',
    '    }',
    '    try {',
    '      var all = document.querySelectorAll("body *");',
    '      for (var j = 0; j < all.length && out.length < 80; j++) {',
    '        var x = all[j];',
    '        if (!visible(x) || out.indexOf(x) >= 0) continue;',
    '        if (x.closest && x.closest(SEL)) continue;',
    '        var cs = getComputedStyle(x);',
    '        if (cs.cursor !== "pointer") continue;',
    '        var tx = String(x.innerText || "").replace(/\\s+/g, " ").trim();',
    '        if (!tx || tx.length > 40 || /^[\d\s.,%¥$€£+\-]+$/.test(tx)) continue;',
    '        out.push(x);',
    '      }',
    '    } catch (e) {}',
    '    els = out;',
    '    var list = [];',
    '    for (var k = 0; k < out.length; k++) list.push({ label: labelOf(out[k]), tag: String(out[k].tagName || "").toLowerCase() });',
    '    return list;',
    '  }',
    '  function pushEntries() {',
    '    var list = collect();',
    '    var sig = JSON.stringify(list);',
    '    if (sig === lastSig) return;',
    '    lastSig = sig;',
    '    send({ type: "entries", entries: list });',
    '  }',
    '  var timer = 0;',
    '  function schedule() { clearTimeout(timer); timer = setTimeout(pushEntries, 120); }',
    '  window.addEventListener("message", function (ev) {',
    '    var d = ev.data;',
    '    if (!d || d.zjia !== T) return;',
    '    if (d.type === "click") {',
    '      var el = els[Number(d.index)];',
    '      if (el && el.isConnected) { try { el.click(); } catch (e) { send({ type: "notice", message: "这个入口没能点开，请直接在画面里点击试试。" }); } }',
    '      schedule();',
    '    } else if (d.type === "rescan") {',
    '      pushEntries();',
    '    } else if (d.type === "capture") {',
    '      var b = document.getElementById("zj-ia-bridge");',
    '      if (b && b.parentNode) b.parentNode.removeChild(b);',
    '      var metas = document.querySelectorAll("meta[' + IA_CSP_ATTR + ']");',
    '      for (var i = 0; i < metas.length; i++) if (metas[i].parentNode) metas[i].parentNode.removeChild(metas[i]);',
    '      // 表单控件的当前值不在 outerHTML 里（value/checked/selected 是属性状态之外的活状态），',
    '      // 在克隆体上补齐后再序列化，保证「编辑当前画面」保留用户看到的输入内容。',
    '      var root = document.documentElement.cloneNode(true);',
    '      try {',
    '        var live = document.querySelectorAll("input,textarea,select");',
    '        var copy = root.querySelectorAll("input,textarea,select");',
    '        for (var k = 0; k < live.length && k < copy.length; k++) {',
    '          var a = live[k], c = copy[k], tag = a.tagName;',
    '          if (tag === "INPUT") {',
    '            var ty = String(a.type || "").toLowerCase();',
    '            if (ty === "checkbox" || ty === "radio") { if (a.checked) c.setAttribute("checked", ""); else c.removeAttribute("checked"); }',
    '            else if (ty !== "file") { c.setAttribute("value", a.value); }',
    '          } else if (tag === "TEXTAREA") { c.textContent = a.value; }',
    '          else if (tag === "SELECT") {',
    '            for (var oi = 0; oi < a.options.length && oi < c.options.length; oi++) {',
    '              if (a.options[oi].selected) c.options[oi].setAttribute("selected", ""); else c.options[oi].removeAttribute("selected");',
    '            }',
    '          }',
    '        }',
    '      } catch (e) {}',
    '      send({ type: "captured", html: "<!DOCTYPE html>\\n" + root.outerHTML });',
    '    }',
    '  });',
    '  document.addEventListener("click", function (ev) {',
    '    var t = ev.target;',
    '    if (t && t.closest) {',
    '      var a = t.closest("a[href]");',
    '      if (a) {',
    '        var h = a.getAttribute("href") || "";',
    '        if (h && h.charAt(0) !== "#" && !/^javascript:/i.test(h)) {',
    '          ev.preventDefault(); ev.stopPropagation();',
    '          send({ type: "notice", message: "已拦下链接跳转：编辑时不会离开当前页面，请直接打开目标网页文件。" });',
    '          return;',
    '        }',
    '      }',
    '      var c = t.closest(SEL);',
    '      if (c) send({ type: "step", label: labelOf(c) });',
    '    }',
    '  }, true);',
    '  document.addEventListener("submit", function (ev) {',
    '    ev.preventDefault(); ev.stopPropagation();',
    '    send({ type: "notice", message: "已拦下表提交：编辑时不会离开当前页面。" });',
    '  }, true);',
    '  function init() {',
    '    pushEntries();',
    '    try { new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "aria-hidden", "open"] }); } catch (e) {}',
    '    setInterval(pushEntries, 1500);',
    '    window.addEventListener("load", schedule);',
    '    send({ type: "ready" });',
    '  }',
    '  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();',
    '})();',
  ].join('\n');
}

/** 生成互动预览文档：去掉原 CSP / 自动刷新，改为可运行内联脚本的隔离 CSP，并注入桥脚本。 */
export function buildInteractiveDoc(html, { token = '', allowExternal = false } = {}) {
  const d = new DOMParser().parseFromString(
    String(html || '<!DOCTYPE html><html><head></head><body></body></html>'),
    'text/html',
  );
  d.querySelectorAll('meta[http-equiv]').forEach((m) => {
    const he = (m.getAttribute('http-equiv') || '').trim().toLowerCase();
    // 自动刷新会打断浏览；原页面的 CSP 会阻断注入的桥 / 内联脚本，统一由本次沙箱策略替代。
    if (he === 'refresh' || he === 'content-security-policy') m.remove();
  });
  d.querySelectorAll('#' + IA_BRIDGE_ID + ', meta[' + IA_CSP_ATTR + ']').forEach((n) => n.remove());
  let head = d.head;
  if (!head) { head = d.createElement('head'); d.documentElement.insertBefore(head, d.documentElement.firstChild); }
  const csp = d.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', interactiveCsp(allowExternal));
  csp.setAttribute(IA_CSP_ATTR, '1');
  head.insertBefore(csp, head.firstChild);
  const bridge = d.createElement('script');
  bridge.id = IA_BRIDGE_ID;
  bridge.textContent = interactiveBridgeScript(token);
  head.insertBefore(bridge, csp.nextSibling);
  return '<!DOCTYPE html>\n' + d.documentElement.outerHTML;
}

/** 把互动窗口回传的当前画面清洗成可编辑快照：移除桥脚本、互动 CSP 标记（保留页面原脚本/当前状态）。 */
export function sanitizeInteractiveCapture(html) {
  const d = new DOMParser().parseFromString(
    String(html || '<!DOCTYPE html><html><head></head><body></body></html>'),
    'text/html',
  );
  d.querySelectorAll('#' + IA_BRIDGE_ID + ', meta[' + IA_CSP_ATTR + ']').forEach((n) => n.remove());
  return '<!DOCTYPE html>\n' + d.documentElement.outerHTML;
}
