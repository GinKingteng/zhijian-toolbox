// 指间轻转 · 「编辑网页」互动浏览（1.2.3）单测：
// - 互动沙箱策略默认不联网、桥脚本语法正确且能回传抓取
// - 本地资源内联（互动 iframe 无 allow-same-origin，必须内联才能显示）
// - Axure .rp 工程文件明确提示，不当作网页
// - 渲染层入口静态契约（按钮、沙箱、抓取后允许保留互动导出）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { interactiveCsp, interactiveBridgeScript, IA_KEY, IA_BRIDGE_ID, IA_CSP_ATTR } from '../src/renderer/html-interactive.js';
import { loadHtmlEntry, inlineHtmlLocalAssets } from '../electron/html-export.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function mkTmp(t, prefix = 'zhijian-ia-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

test('互动沙箱策略：默认不联网，允许外部资源时才放行 http/https', () => {
  const off = interactiveCsp(false);
  assert.match(off, /default-src 'none'/);
  assert.match(off, /connect-src 'none'/);
  assert.doesNotMatch(off, /https?:/);
  assert.match(off, /script-src 'unsafe-inline'/);
  assert.match(off, /frame-src 'none'/);

  const on = interactiveCsp(true);
  assert.match(on, /https: http:/);
  assert.match(on, /connect-src 'self' https: http:/);
});

test('互动桥脚本：语法有效、携带令牌、只做取证不执行页面以外操作', () => {
  const tok = 'ia-test-token-123';
  const s = interactiveBridgeScript(tok);
  assert.doesNotThrow(() => new Function(s), '桥脚本必须能在浏览器里解析');
  assert.ok(s.includes(JSON.stringify(tok)), '令牌应写入桥脚本');
  assert.ok(s.includes('postMessage'), '桥必须通过 postMessage 回传');
  assert.ok(s.includes('"captured"'), '桥必须支持抓取当前画面');
  assert.ok(s.includes('MutationObserver'), '桥应观察动态生成的入口');
  assert.ok(s.includes('ev.preventDefault'), '应拦下链接跳转/表单提交');
  assert.ok(s.includes(IA_BRIDGE_ID), '桥应能找到自己以便抓取前移除');
  assert.ok(s.includes(IA_CSP_ATTR), '抓取前应移除本次注入的沙箱策略标记');
  assert.ok(s.includes('ready'), '应上报就绪');
});

test('互动桥脚本：令牌中的特殊字符会被转义', () => {
  const s = interactiveBridgeScript('a"b\\c</script>');
  assert.ok(s.includes(JSON.stringify('a"b\\c</script>')));
  assert.doesNotThrow(() => new Function(s));
});

test('本地资源内联：相对图片转为 data URI，供无同源权限的互动窗口显示', async (t) => {
  const dir = mkTmp(t);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  fs.writeFileSync(path.join(dir, 'pic.png'), png);
  const html = '<!DOCTYPE html><html><body><img src="pic.png"><p>hi</p></body></html>';
  const out = await inlineHtmlLocalAssets(html, path.join(dir, 'index.html'), dir);
  assert.ok(out.includes('data:image/png;base64,'), '图片应内联为 data URI: ' + out.slice(0, 200));
  assert.ok(out.includes('<p>hi</p>'), '正文应保留');
  assert.ok(!/src="pic\.png"/.test(out), '相对路径不应残留');
});

test('Axure .rp 工程文件：明确提示先导出网页，不当作 HTML 编辑', async () => {
  await assert.rejects(
    () => loadHtmlEntry('/tmp/青藤坊 · 后台门户-3.rp'),
    (err) => err && err.code === 'BAD_HTML' && /Axure/.test(err.message) && /\.rp/.test(err.message) && /导出网页/.test(err.message) && !/HTML/.test(err.message),
  );
});

test('渲染层入口契约：互动按钮、隔离沙箱、抓取后进入编辑与保留互动导出', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/html-editor.js'), 'utf8');
  assert.ok(src.includes('data-testid="he-interact-btn"'), '应有互动浏览入口');
  assert.ok(src.includes('data-testid="he-ia-capture"'), '应有「编辑当前画面」');
  assert.ok(src.includes('data-testid="he-ia-external"'), '应有联网开关');
  assert.ok(src.includes("E.frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals')"), '互动窗口不得带 allow-same-origin');
  assert.ok(src.includes("E.frame.setAttribute('sandbox', 'allow-same-origin')"), '回到编辑态应恢复编辑沙箱');
  assert.ok(src.includes('interactiveCaptured === true'), '捕获后应允许保留互动导出');
  assert.ok(src.includes("postInteractive({ type: 'capture' })"), '点击后应请求当前画面快照');
  assert.ok(src.includes('sanitizeInteractiveCapture(raw)'), '抓取结果应清洗掉桥脚本再进入编辑');
  assert.ok(src.includes("S.iaEditBefore = serialize('edit')"), '进入互动前应保存编辑快照，退出可恢复');
  assert.ok(src.includes('window.addEventListener(\'message\', onInteractiveMessage)'), '应监听互动窗口消息');
  assert.ok(src.includes("window.removeEventListener('message', onInteractiveMessage)"), '清理时应移除消息监听');
});

test('主进程契约：本地资源内联 IPC 存在且有 64 MB 上限回退', () => {
  const src = fs.readFileSync(path.join(ROOT, 'electron/main.mjs'), 'utf8');
  assert.ok(src.includes("if (action === 'html-inline-assets')"), '主进程应提供 html-inline-assets');
  assert.ok(src.includes('inlineHtmlLocalAssets(html, source, documentsDir())'), '应调用本地资源内联');
  assert.ok(src.includes("reason: 'TOO_LARGE'"), '超大结果应回退原文');
  const exportSrc = fs.readFileSync(path.join(ROOT, 'electron/html-export.mjs'), 'utf8');
  assert.ok(exportSrc.includes("this && extOf(p) === '.rp'") || exportSrc.includes("if (extOf(p) === '.rp')"), '应识别 .rp 并给出明确提示');
});

test('顶栏契约：标题行单独常驻，工具行另起一层，互动模式保留标题', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/renderer/html-editor.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'src/renderer/styles.css'), 'utf8');
  assert.ok(src.includes('class="he-titlebar" id="heTitlebar"'));
  assert.ok(src.includes('class="he-toolsbar" id="heToolsbar"'));
  const hi = src.indexOf('id="heTitlebar"');
  const fi = src.indexOf('id="heFileName"');
  const ti = src.indexOf('id="heToolsbar"');
  assert.ok(hi >= 0 && fi > hi && ti > fi, '文件名必须在标题行内，工具行排在其后');
  assert.ok(src.includes("esc(t('app.name'))"), '标题行应显示应用名');
  assert.ok(css.includes('body.is-mac .he-titlebar { min-height: 52px; padding-left: 86px; }'), 'macOS 窗口控制留白只加在标题行');
  assert.ok(css.includes('body.is-win .he-titlebar { min-height: 53px; padding-right: 148px; }'), 'Windows 窗口控制留白只加在标题行');
  assert.ok(css.includes('.he-shell.he-interacting .he-toolsbar { display: none; }'), '互动模式只收起工具行，保留标题行');
  assert.ok(!css.includes('body.is-mac .he-top {') && !css.includes('body.is-win .he-top {'), '窗口控制留白不应再压在整个多行顶栏');
});

test('界面文案契约：互动浏览中英文案键齐全', async () => {
  const mod = await import('../src/renderer/i18n.js');
  const bundle = mod.STRINGS || mod.default || mod.strings || Object.values(mod).find((v) => v && typeof v === 'object' && v['he.preview']);
  assert.ok(bundle, '应能取得文案表');
  for (const key of ['he.interactive', 'he.interactiveOn', 'he.iaTitle', 'he.iaHint', 'he.iaPath', 'he.iaStart', 'he.iaEntries', 'he.iaNoEntries', 'he.iaAllowExternal', 'he.iaCapture', 'he.iaReset', 'he.iaExit', 'he.iaCaptured', 'he.iaCaptureFailed', 'he.iaNotReady', 'he.iaLoadFailed', 'he.iaKeepNote']) {
    const v = bundle[key];
    assert.ok(v, '缺少文案 ' + key);
    if (Array.isArray(v)) { assert.ok(v[0] && v[1], key + ' 需要中英文成对'); }
  }
});
