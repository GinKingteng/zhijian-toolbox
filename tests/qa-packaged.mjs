// 指间轻转 · 打包版真实界面自动化测试（macOS / Windows 通用，通过 CDP 驱动 Electron 窗口）
// 用法：ZHIJIAN_APP_BIN=<app 可执行文件> node tests/qa-packaged.mjs
//   macOS: ZHIJIAN_APP_BIN="$PWD/dist/mac-arm64/指间轻转.app/Contents/MacOS/指间轻转" npm run qa:packaged
//   Windows: ZHIJIAN_APP_BIN=<dist\win-unpacked\指间轻转.exe> npm run qa:packaged
// 隔离：所有数据写入临时目录（ZHIJIAN_DATA_DIR），统计上报关闭，打开结果/文件夹/官网被记录到日志而不真的拉起窗口。
// 截图：默认写入 test-output/qa-shots/；可用 ZHIJIAN_QA_SHOTS 指定目录；ZHIJIAN_QA_KEEP=1 保留临时夹具目录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { makeEncryptedPdf } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let appBin = process.env.ZHIJIAN_APP_BIN || '';
if (!appBin) {
  const mac = path.join(root, 'dist', 'mac-arm64', '指间轻转.app', 'Contents', 'MacOS', '指间轻转');
  const win = path.join(root, 'dist', 'win-unpacked', '指间轻转.exe');
  if (fs.existsSync(mac)) appBin = mac;
  else if (fs.existsSync(win)) appBin = win;
}
if (!appBin || !fs.existsSync(appBin)) { console.error('未找到打包版可执行文件，请设置 ZHIJIAN_APP_BIN'); process.exit(1); }

const shotsDir = process.env.ZHIJIAN_QA_SHOTS || path.join(root, 'test-output', 'qa-shots');
fs.mkdirSync(shotsDir, { recursive: true });
for (const f of fs.readdirSync(shotsDir)) if (/\.png$/i.test(f)) fs.rmSync(path.join(shotsDir, f), { force: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-qa-ui-'));
const fx = path.join(tmp, '测试 素材');
const outDir = path.join(tmp, '集合 输出');
const dataDir = path.join(tmp, 'data');
const badDir = path.join(tmp, 'bad');
const manyDir = path.join(fx, '批量 301');
for (const d of [fx, outDir, dataDir, badDir, manyDir]) fs.mkdirSync(d, { recursive: true });
// 测试从中文界面开始（Windows CI 默认 locale 为 en-US，否则首屏是英文）
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ lang: 'zh-CN', theme: 'system', outputDir: '' }, null, 2));
const pickPath = path.join(tmp, 'pick.json');
const shellLog = path.join(tmp, 'shell.log');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- 夹具 ----------------
const svgImg = (w, h, color, text) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${color}"/><text x="40" y="${Math.round(h / 3)}" font-size="${Math.round(Math.min(w, h) / 6)}" fill="#ffffff" font-family="Helvetica">${text}</text></svg>`;
const noiseBuf = (w, h) => {
  const b = Buffer.alloc(w * h * 3);
  let s = 987654321;
  for (let i = 0; i < b.length; i += 1) { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; b[i] = (s >>> 16) & 255; }
  return b;
};
async function makeTextPdf(file, pages, w, h, label) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i += 1) {
    const p = doc.addPage([w, h]);
    p.drawText(`${label} page ${i}`, { x: 24, y: h - 48, size: 18, font });
    p.drawText(`ZHIJIAN QA SHEET ${i}`, { x: 24, y: 40, size: 12, font });
  }
  fs.writeFileSync(file, await doc.save());
}
async function makeScanPdf(file, pages) {
  const jpg = await sharp(noiseBuf(800, 600), { raw: { width: 800, height: 600, channels: 3 } }).jpeg({ quality: 98 }).toBuffer();
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    const img = await doc.embedJpg(jpg);
    const p = doc.addPage([595, 842]);
    p.drawImage(img, { x: 20, y: 20, width: 555, height: 802 });
  }
  fs.writeFileSync(file, await doc.save());
}
const F = {
  imgZh: path.join(fx, '中文 图片.jpg'),
  imgEn: path.join(fx, 'photo b.png'),
  noise: path.join(fx, '噪声 512.png'),
  pdfManual: path.join(fx, '手册 2026.pdf'),
  pdfContract: path.join(fx, '合同 A.pdf'),
  pdfScan: path.join(fx, '扫描件 合同.pdf'),
  pdfEnc: path.join(fx, '加密 合同.pdf'),
  badPdf: path.join(badDir, '损坏.pdf'),
  emptyPdf: path.join(badDir, '空.pdf'),
  badJpg: path.join(badDir, '损坏.jpg'),
  emptyPng: path.join(badDir, '空.png'),
  html: path.join(fx, 'sample-editable.html'),
};
await sharp(Buffer.from(svgImg(900, 600, '#23635a', 'ZHIJIAN QA'))).jpeg({ quality: 92 }).toFile(F.imgZh);
await sharp(Buffer.from(svgImg(800, 500, '#3b6fa1', 'Photo B'))).png().toFile(F.imgEn);
await sharp(noiseBuf(512, 512), { raw: { width: 512, height: 512, channels: 3 } }).png().toFile(F.noise);
await makeTextPdf(F.pdfManual, 4, 300, 400, 'Manual');
await makeTextPdf(F.pdfContract, 2, 400, 560, 'Contract');
await makeScanPdf(F.pdfScan, 2);
fs.writeFileSync(F.pdfEnc, makeEncryptedPdf({ pages: 2 }));
fs.writeFileSync(F.badPdf, '%PDF-1.4\nthis is broken');
fs.writeFileSync(F.emptyPdf, '');
fs.writeFileSync(F.badJpg, 'this is not an image');
fs.writeFileSync(F.emptyPng, '');
const tinyPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 51, g: 102, b: 153 } } }).png().toBuffer();
for (let i = 1; i <= 301; i += 1) fs.writeFileSync(path.join(manyDir, `批量图 ${String(i).padStart(3, '0')}.png`), tinyPng);
fs.writeFileSync(path.join(fx, 'pic.png'), tinyPng);
fs.writeFileSync(F.html, `<!doctype html><html><head><meta charset="utf-8"><title>Plain</title><style>body{font-family:sans-serif;padding:24px;} h1{color:#124b43;}</style></head><body><h1>Original Title</h1><p id="para">Hello world editable text</p><img id="pic" src="pic.png" alt="Old alt" width="120" height="80"><a href="https://example.com/">link</a><script>window.__ran=1;document.body.setAttribute('data-script-ran','1');</script></body></html>`);

function setPick(obj) {
  fs.writeFileSync(pickPath, JSON.stringify({ images: [], pdfs: [], folder: '', outDir, ...obj }));
}
const outFiles = () => fs.readdirSync(outDir);
const outFile = (name) => path.join(outDir, name);
const pageCount = async (file) => { const doc = await PDFDocument.load(fs.readFileSync(file)); return doc.getPageCount(); };
const pageSize = async (file, idx = 0) => { const doc = await PDFDocument.load(fs.readFileSync(file)); const p = doc.getPage(idx); return [Math.round(p.getWidth()), Math.round(p.getHeight())]; };
const imgSize = async (file) => { const m = await sharp(file).metadata(); return [m.width, m.height]; };
const readShell = () => (fs.existsSync(shellLog) ? fs.readFileSync(shellLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
async function waitShell(pred, ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const hit = readShell().find(pred); if (hit) return hit; await sleep(60); }
  throw new Error('shell 日志中没有匹配的动作: ' + JSON.stringify(readShell().slice(-4)));
}

// ---------------- CDP 驱动 ----------------
const env = {
  ...process.env,
  ZHIJIAN_DATA_DIR: dataDir,
  ZHIJIAN_USAGE_DISABLED: '1',
  ZHIJIAN_TEST_PICK: pickPath,
  ZHIJIAN_TEST_SHELL_LOG: shellLog,
  ZHIJIAN_TEST_OFFLINE: '1',
};
delete env.ELECTRON_RUN_AS_NODE;

let app = null; // { child, ws, send }
async function launch() {
  const port = 9400 + Math.floor(Math.random() * 500);
  const child = spawn(appBin, [`--remote-debugging-port=${port}`], { env, stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 120 && !target; i += 1) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((x) => x.type === 'page' && x.url.includes('index.html')) || null;
    } catch {}
  }
  if (!target) { try { child.kill('SIGKILL'); } catch {} throw new Error('app CDP page did not appear'); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
  const cdp = { child, ws, nextId: 1, pending: new Map() };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && cdp.pending.has(m.id)) { const { res, rej } = cdp.pending.get(m.id); cdp.pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
  };
  cdp.send = (method, params = {}) => new Promise((res, rej) => { const i = cdp.nextId++; cdp.pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  cdp.evalJS = async (expr) => {
    const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  app = cdp;
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1240, height: 860, deviceScaleFactor: 1, mobile: false });
  await waitFor(`document.querySelector('#dropTitle') && document.querySelector('#dropTitle').textContent.trim().length > 0`, 20000);
  await sleep(350);
}
async function closeApp() {
  if (!app) return;
  try { app.ws.close(); } catch {}
  const child = app.child; app = null;
  await new Promise((resolve) => {
    let done = false; const fin = () => { if (!done) { done = true; resolve(); } };
    child.once('exit', fin);
    try { child.kill('SIGTERM'); } catch { fin(); }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} fin(); }, 5000);
  });
  await sleep(400);
}
const evalJS = (expr) => app.evalJS(expr);
async function waitFor(expr, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await evalJS(`!!(${expr})`)) return; } catch {} await sleep(150); }
  throw new Error('timeout: ' + expr);
}
async function shot(name) {
  // 屏幕锁定时 captureScreenshot 可能一直不返回；超时则跳过该截图，不阻塞功能断言和结果落盘。
  const r = await Promise.race([
    app.send('Page.captureScreenshot', { format: 'png', fromSurface: true }),
    new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
  ]);
  if (!r || !r.data) return '';
  const file = path.join(shotsDir, name);
  fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  return file;
}

// ---------------- 页面操作 ----------------
const setOpt = async (key, value) => {
  const v = typeof value === 'boolean' ? value : String(value);
  const r = await evalJS(`(() => { const el = document.querySelector('#optionsPanel [data-opt=${JSON.stringify(key)}]'); if (!el) return 'missing'; if (el.type === 'checkbox') { el.checked = ${v === true || v === 'true'}; el.dispatchEvent(new Event('change', { bubbles: true })); } else { el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } return 'ok'; })()`);
  if (r !== 'ok') throw new Error(`找不到选项 ${key}: ${r}`);
  await sleep(60);
};
const switchTool = async (tool) => {
  // 应用对“点击当前已激活工具”直接 return（不会清空结果/文件）；先切到另一个工具再切回来。
  const active = await evalJS(`(document.querySelector('.tool-btn.on') || { dataset: {} }).dataset ? (document.querySelector('.tool-btn.on') || { dataset: {} }).dataset.tool || '' : ''`);
  if (active === tool) {
    const other = tool === 'pdf-merge' ? 'image-convert' : 'pdf-merge';
    await evalJS(`document.querySelector('.tool-btn[data-tool=${JSON.stringify(other)}]').click()`);
    await sleep(250);
  }
  await evalJS(`document.querySelector('.tool-btn[data-tool=${JSON.stringify(tool)}]').click()`);
  await waitFor(`document.querySelector('#errorBox').hidden && document.querySelector('#resultBox').hidden && !!document.querySelector('#optionsPanel [data-opt]')`, 8000);
  await sleep(180);
};
const clickSel = (sel) => evalJS(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'missing'; el.click(); return 'ok'; })()`);
const textOf = (sel) => evalJS(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? el.textContent.trim() : ''; })()`);
const visible = (sel) => evalJS(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el || el.hidden) return false; const st = getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden' && el.getClientRects().length > 0; })()`);
const pickFiles = async () => {
  await clickSel('#btnPick');
  await waitFor(`!document.querySelector('#errorBox').hidden || !document.querySelector('#filePanel').hidden`, 20000);
  const err = await evalJS(`document.querySelector('#errorBox').hidden ? '' : document.querySelector('#errorBox').textContent.trim()`);
  if (err) throw new Error('选文件出错: ' + err);
  await sleep(200);
  return textOf('#fileCount');
};
const readResult = () => evalJS(`(() => {
  const rb = document.querySelector('#resultBox'); const eb = document.querySelector('#errorBox');
  if (eb && !eb.hidden) return { kind: 'error', text: eb.textContent.trim() };
  return {
    kind: rb && !rb.hidden ? 'result' : 'none',
    items: [...document.querySelectorAll('#resultBox .result-name')].map((e) => e.textContent.trim()),
    fails: [...document.querySelectorAll('#resultBox .result-fail')].map((e) => e.textContent.trim()),
    text: (rb ? rb.innerText : '').replace(/\\s+/g, ' ').slice(0, 600),
  };
})()`);
async function runAndRead() {
  await clickSel('#btnRun');
  await sleep(150);
  await waitFor(`(!document.querySelector('#resultBox').hidden || !document.querySelector('#errorBox').hidden) && !document.querySelector('#btnRun').disabled`, 180000);
  await sleep(250);
  return readResult();
}
const stateInfo = () => evalJS(`window.zhijian.invoke('state', {})`);
const readConfig = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));

// ---------------- 用例收集 ----------------
const results = [];
async function check(group, name, fn) {
  try {
    const detail = await fn();
    results.push({ group, name, ok: true, detail: detail === undefined || detail === null ? '' : String(detail) });
    console.log(`  PASS  [${group}] ${name}${detail ? ' — ' + String(detail).slice(0, 150) : ''}`);
  } catch (err) {
    const msg = String(err && err.message || err).replace(/\s+/g, ' ').slice(0, 500);
    let shotPath = '';
    try { shotPath = await shot(`FAIL-${String(results.length + 1).padStart(2, '0')}.png`); } catch {}
    results.push({ group, name, ok: false, detail: msg, shot: shotPath });
    console.log(`  FAIL  [${group}] ${name} — ${msg}`);
  }
}

let appVersion = '?';
async function main() {
  console.log('== 启动打包版:', appBin);
  await launch();

  // ===== A. 启动与中文首屏 =====
  await check('启动', '中文首屏、11 个工具按钮、独立 userData', async () => {
    const info = await evalJS(`({ title: document.querySelector('#dropTitle').textContent.trim(), tools: [...document.querySelectorAll('.tool-btn')].map((b) => b.dataset.tool), nav: document.querySelector('#btnHistory').innerText.trim() })`);
    assert.deepEqual(info.tools, ['image-compress', 'image-convert', 'image-to-pdf', 'pdf-merge', 'pdf-split', 'pdf-to-images', 'pdf-compress', 'pdf-to-word', 'html-edit', 'docx-compress', 'pptx-compress', 'xlsx-compress']);
    assert.ok(/[\u4e00-\u9fff]/.test(info.nav), '默认界面应为中文: ' + info.nav);
    const st = await stateInfo();
    assert.equal(st.ok, true);
    assert.equal(st.data.userData, dataDir, 'userData 必须指向测试临时目录');
    assert.equal(st.data.platform, process.platform);
    appVersion = st.data.version;
    assert.equal(appVersion, PKG_VERSION, '打包版版本号应与 package.json 一致');
    await shot('zh-01-首屏.png');
    return `v${appVersion} nav=${info.nav} drop=${info.title}`;
  });

  // ===== B. 设置：输出目录 / 英文界面 / 深色主题 =====
  await check('设置', '设置面板打开并截图', async () => {
    await clickSel('#btnSettings');
    await waitFor(`!document.querySelector('#settingsPage').hidden`, 5000);
    await sleep(250);
    assert.equal(await textOf('#aboutVersion'), appVersion);
    await shot('zh-02-设置面板.png');
    return 'settingsPage 可见';
  });
  await check('设置', '选择默认输出目录（中文+空格路径）', async () => {
    setPick({});
    await clickSel('#btnSetOutDir');
    await waitFor(`document.querySelector('#setOutDir').value === ${JSON.stringify(outDir)}`, 6000);
    return await evalJS(`document.querySelector('#setOutDir').value`);
  });
  await check('设置', '切换英文界面（实时重渲染）', async () => {
    const before = await textOf('#btnHistory');
    await evalJS(`(() => { const el = document.querySelector('#selLang'); el.value = 'en-US'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`document.querySelector('#btnHistory').innerText.includes('History')`, 5000);
    const nav = await textOf('#btnHistory');
    assert.notEqual(nav, before);
    await sleep(250);
    await shot('en-01-设置面板英文.png');
    return `nav: ${before} → ${nav}`;
  });
  await check('设置', '切换深色主题', async () => {
    await evalJS(`(() => { const el = document.querySelector('#selTheme'); el.value = 'dark'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`document.documentElement.dataset.theme === 'dark'`, 5000);
    await sleep(200);
    await shot('en-02-设置面板深色.png');
    return await evalJS(`document.documentElement.dataset.theme`);
  });
  await check('设置', 'config.json 已落盘（语言/主题/输出目录）', async () => {
    await waitFor(`true`);
    await sleep(200);
    const cfg = readConfig();
    assert.equal(cfg.lang, 'en-US');
    assert.equal(cfg.theme, 'dark');
    assert.equal(cfg.outputDir, outDir);
    return JSON.stringify({ lang: cfg.lang, theme: cfg.theme, outputDir: cfg.outputDir });
  });
  await check('设置', '关闭设置回到英文深色主界面', async () => {
    await clickSel('#btnSettingsBack');
    await waitFor(`document.querySelector('#settingsPage').hidden`, 5000);
    await sleep(250);
    await shot('en-03-英文深色首屏.png');
    return await textOf('#toolTitle');
  });

  // ===== C. 重启：持久化 =====
  await check('持久化', '重启后保持英文界面、深色主题、输出目录', async () => {
    await closeApp();
    await launch();
    const nav = await textOf('#btnHistory');
    assert.ok(nav.includes('History'), '重启后应为英文: ' + nav);
    assert.equal(await evalJS(`document.documentElement.dataset.theme`), 'dark');
    const st = await stateInfo();
    assert.equal(st.data.settings.outputDir, outDir);
    assert.equal(st.data.settings.lang, 'en-US');
    assert.equal(st.data.settings.theme, 'dark');
    await sleep(250);
    await shot('en-04-重启后持久化.png');
    return `nav=${nav} theme=dark outputDir=ok`;
  });

  // ===== D. 图片压缩（英文界面跑一次，验证英文文案） =====
  await check('图片压缩', '英文界面：拖入/选择 2 张图片并压缩到 40KB', async () => {
    await switchTool('image-compress');
    setPick({ images: [F.imgZh, F.imgEn] });
    const count = await pickFiles();
    await setOpt('targetValue', '40');
    await setOpt('targetUnit', 'KB');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 2);
    assert.ok(res.text.includes('Compressed') || /Output|outputs/i.test(res.text), res.text);
    for (const name of res.items) { const p = outFile(name); assert.ok(fs.existsSync(p), 'missing ' + name); assert.ok(fs.statSync(p).size <= 40 * 1024, `${name} 超过 40KB`); }
    await shot('en-05-图片压缩结果.png');
    return `files=${count} → ${res.items.join(', ')}`;
  });

  // ===== E. 切回中文（设置）=====
  await check('设置', '切回中文界面与浅色主题', async () => {
    await clickSel('#btnSettings');
    await waitFor(`!document.querySelector('#settingsPage').hidden`, 5000);
    await sleep(150);
    await evalJS(`(() => { const el = document.querySelector('#selLang'); el.value = 'zh-CN'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`document.querySelector('#btnHistory').innerText.includes('历史')`, 5000);
    await evalJS(`(() => { const el = document.querySelector('#selTheme'); el.value = 'light'; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`document.documentElement.dataset.theme === 'light'`, 5000);
    await sleep(200);
    await shot('zh-03-设置面板恢复中文浅色.png');
    await clickSel('#btnSettingsBack');
    await waitFor(`document.querySelector('#settingsPage').hidden`, 5000);
    await sleep(200);
    const cfg = readConfig();
    assert.equal(cfg.lang, 'zh-CN');
    assert.equal(cfg.theme, 'light');
    return JSON.stringify({ lang: cfg.lang, theme: cfg.theme, outputDir: cfg.outputDir });
  });

  // ===== F. 图片压缩（中文 + 边界） =====
  await check('图片压缩', '中文界面：2 张图片压缩到 40KB', async () => {
    await switchTool('image-compress');
    setPick({ images: [F.imgZh, F.imgEn] });
    const count = await pickFiles();
    await setOpt('targetValue', '40');
    await setOpt('targetUnit', 'KB');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 2);
    assert.ok(res.text.includes('完成'), res.text);
    for (const name of res.items) { const p = outFile(name); assert.ok(fs.existsSync(p), 'missing ' + name); assert.ok(fs.statSync(p).size <= 40 * 1024); }
    await shot('zh-04-图片压缩结果.png');
    return `files=${count} → ${res.items.join(', ')}`;
  });
  await check('图片压缩', '重名保护：再次压缩不覆盖，生成 -N 新文件', async () => {
    const existing = new Set(outFiles());
    const before = existing.size;
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 2);
    assert.ok(res.items.every((n) => /-\d+\.(jpg|jpeg|png|webp)$/i.test(n)), res.items.join(','));
    assert.ok(res.items.every((n) => !existing.has(n)), '不应覆盖已有输出: ' + res.items.join(','));
    assert.equal(outFiles().length, before + 2);
    return res.items.join(', ');
  });
  await check('打开/文件夹', '结果项的“打开”“所在文件夹”与底部“打开输出文件夹”', async () => {
    const opened = await evalJS(`(() => { const el = document.querySelector('#resultBox [data-open]'); if (!el) return ''; const p = el.dataset.open; el.click(); return p; })()`);
    assert.ok(opened && opened.startsWith(outDir), 'open target=' + opened);
    assert.equal((await waitShell((e) => e.action === 'open' && e.target === opened)).action, 'open');
    const revealed = await evalJS(`(() => { const el = document.querySelector('#resultBox .result-item [data-reveal]'); if (!el) return ''; const p = el.dataset.reveal; el.click(); return p; })()`);
    assert.equal(revealed, opened);
    await waitShell((e) => e.action === 'reveal' && e.target === revealed);
    const folder = await evalJS(`(() => { const el = document.querySelector('#resultBox .result-foot [data-reveal]'); if (!el) return ''; const p = el.dataset.reveal; el.click(); return p; })()`);
    assert.equal(folder, outDir);
    await waitShell((e) => e.action === 'reveal' && e.target === outDir);
    return `open=${path.basename(opened)} reveal=ok folder=ok`;
  });
  await check('图片压缩', '边界：目标大小不可达 → 明确报错且不留下半成品', async () => {
    await switchTool('image-compress');
    setPick({ images: [F.noise] });
    await pickFiles();
    await setOpt('targetValue', '1');
    await setOpt('targetUnit', 'KB');
    const before = outFiles().length;
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(/目标|太小|无法|压缩/.test(res.text), res.text);
    assert.equal(outFiles().length, before, '失败不应写入输出文件');
    await shot('zh-05-目标不可达报错.png');
    return res.text;
  });
  await check('图片压缩', '边界：目标大小填 0 → 校验报错', async () => {
    await switchTool('image-compress');
    setPick({ images: [F.imgZh] });
    await pickFiles();
    await setOpt('targetValue', '0');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(res.text.length > 0);
    return res.text;
  });
  await check('图片压缩', '边界：不支持格式（.txt 改名为 .pdf 等）不进入任务', async () => {
    await switchTool('image-compress');
    setPick({ images: [F.badJpg] });
    await pickFiles();
    await setOpt('targetValue', '40');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(/损坏|图片|读取|失败/.test(res.text), res.text);
    await shot('zh-06-损坏图片报错.png');
    return res.text;
  });

  // ===== G. 图片格式转换 =====
  await check('图片格式转换', 'jpg+png → png（质量 82）', async () => {
    await switchTool('image-convert');
    setPick({ images: [F.imgZh, F.imgEn] });
    const count = await pickFiles();
    await setOpt('format', 'png');
    await setOpt('quality', '82');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 2);
    assert.ok(res.items.every((n) => /\.png$/i.test(n)), res.items.join(','));
    for (const name of res.items) assert.ok(fs.existsSync(outFile(name)));
    await shot('zh-07-图片格式转换结果.png');
    return `files=${count} → ${res.items.join(', ')}`;
  });
  await check('图片格式转换', '边界：质量 999 → 夹紧为 100；输出 webp', async () => {
    await switchTool('image-convert');
    setPick({ images: [F.imgZh] });
    await pickFiles();
    await setOpt('format', 'webp');
    await setOpt('quality', '999');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.ok(/\.webp$/i.test(res.items[0]), res.items.join(','));
    assert.ok(fs.existsSync(outFile(res.items[0])));
    return res.items[0];
  });
  await check('图片格式转换', '部分失败：1 好 + 1 坏 → 结果列出失败项并保留成功项', async () => {
    await switchTool('image-convert');
    setPick({ images: [F.badJpg, F.imgZh] });
    await pickFiles();
    await setOpt('format', 'jpeg');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 1, '应有 1 个成功项: ' + JSON.stringify(res));
    assert.equal(res.fails.length, 1, '应有 1 条失败说明: ' + JSON.stringify(res));
    await shot('zh-08-部分失败结果.png');
    return res.fails[0];
  });
  await check('图片格式转换', '全部损坏 / 空文件 → 报错', async () => {
    await switchTool('image-convert');
    setPick({ images: [F.badJpg, F.emptyPng] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(/损坏|图片|失败/.test(res.text), res.text);
    return res.text;
  });

  // ===== H. 图片转 PDF =====
  await check('图片转 PDF', '2 张图片 → 自定义中文文件名（非法字符替换）', async () => {
    await switchTool('image-to-pdf');
    setPick({ images: [F.imgZh, F.imgEn] });
    await pickFiles();
    await setOpt('filename', '测试 合集:1/2');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items[0], '测试 合集_1_2.pdf', res.items.join(','));
    assert.equal(await pageCount(outFile('测试 合集_1_2.pdf')), 2);
    await shot('zh-09-图片转PDF结果.png');
    return res.items[0];
  });
  await check('图片转 PDF', '边界：A4 横向 + 页边距 10mm + 默认文件名', async () => {
    await switchTool('image-to-pdf');
    setPick({ images: [F.imgZh, F.imgEn] });
    await pickFiles();
    await setOpt('filename', '');
    await setOpt('pageSize', 'a4');
    await setOpt('orientation', 'landscape');
    await setOpt('marginMm', '10');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.ok(/^图片合集(-2)?\.pdf$/.test(res.items[0]), res.items.join(','));
    const file = outFile(res.items[0]);
    assert.equal(await pageCount(file), 2);
    const [w, h] = await pageSize(file);
    assert.ok(w > h && Math.abs(w - 842) <= 1 && Math.abs(h - 595) <= 1, `A4 landscape 期望 842x595 实际 ${w}x${h}`);
    return `${res.items[0]} ${w}x${h}`;
  });
  await check('图片转 PDF', '错误：损坏图片 / 空文件', async () => {
    await switchTool('image-to-pdf');
    setPick({ images: [F.badJpg, F.emptyPng] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    return res.text;
  });

  // ===== I. PDF 合并 =====
  await check('PDF 合并', '2 个 PDF → 默认文件名，页数 2+4=6', async () => {
    await switchTool('pdf-merge');
    setPick({ pdfs: [F.pdfContract, F.pdfManual] });
    const count = await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.ok(/^合并文档(-\d+)?\.pdf$/.test(res.items[0]), res.items.join(','));
    assert.equal(await pageCount(outFile(res.items[0])), 6);
    await shot('zh-10-PDF合并结果.png');
    return `${res.items[0]} files=${count}`;
  });
  await check('PDF 合并', '自定义文件名（含 / 与空格）', async () => {
    await switchTool('pdf-merge');
    setPick({ pdfs: [F.pdfManual, F.pdfContract] });
    await pickFiles();
    await setOpt('filename', '合集 合同/2026');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.ok(/^合集 合同_2026(-\d+)?\.pdf$/.test(res.items[0]), res.items.join(','));
    assert.equal(await pageCount(outFile(res.items[0])), 6);
    return res.items[0];
  });
  await check('PDF 合并', '错误：加密 PDF 被拒绝并提示', async () => {
    await switchTool('pdf-merge');
    setPick({ pdfs: [F.pdfEnc, F.pdfContract] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(/加密|密码/.test(res.text), res.text);
    await shot('zh-11-加密PDF报错.png');
    return res.text;
  });
  await check('PDF 合并', '错误：损坏 PDF / 空文件', async () => {
    await switchTool('pdf-merge');
    setPick({ pdfs: [F.badPdf, F.pdfContract] });
    await pickFiles();
    const r1 = await runAndRead();
    assert.equal(r1.kind, 'error', JSON.stringify(r1));
    await switchTool('pdf-merge');
    setPick({ pdfs: [F.emptyPdf, F.pdfContract] });
    await pickFiles();
    const r2 = await runAndRead();
    assert.equal(r2.kind, 'error', JSON.stringify(r2));
    return `损坏: ${r1.text.slice(0, 60)} | 空: ${r2.text.slice(0, 60)}`;
  });

  // ===== J. PDF 拆分 =====
  await check('PDF 拆分', '每 1 页一个文件（默认 each）→ 4 个文件', async () => {
    await switchTool('pdf-split');
    setPick({ pdfs: [F.pdfManual] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 4, res.items.join(','));
    for (let i = 1; i <= 4; i += 1) { const n = `手册 2026-p${i}.pdf`; assert.ok(fs.existsSync(outFile(n)), 'missing ' + n); assert.equal(await pageCount(outFile(n)), 1); }
    await shot('zh-12-PDF拆分结果.png');
    return res.items.join(', ');
  });
  await check('PDF 拆分', '每 2 页一个文件 → 2 个文件（2 页 + 2 页）', async () => {
    await setOpt('mode', 'every');
    await setOpt('every', '2');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 2, res.items.join(','));
    const created = res.items.map((n) => outFile(n));
    assert.equal(await pageCount(created[0]), 2);
    assert.equal(await pageCount(created[1]), 2);
    return res.items.join(', ');
  });
  await check('PDF 拆分', '按页码范围 1-2, 4 → 2 个文件', async () => {
    await setOpt('mode', 'ranges');
    await setOpt('ranges', '1-2, 4');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    assert.equal(res.items.length, 2, res.items.join(','));
    const created = res.items.map((n) => outFile(n));
    assert.equal(await pageCount(created[0]), 2);
    assert.equal(await pageCount(created[1]), 1);
    return res.items.join(', ');
  });
  await check('PDF 拆分', '边界：越界页码范围 9 → 报错', async () => {
    await setOpt('mode', 'ranges');
    await setOpt('ranges', '9');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(/页|范围/.test(res.text), res.text);
    return res.text;
  });
  await check('PDF 拆分', '边界：非数字范围 abc → 报错', async () => {
    await setOpt('ranges', 'abc');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    return res.text;
  });
  await check('PDF 拆分', '错误：加密 PDF', async () => {
    await switchTool('pdf-split');
    setPick({ pdfs: [F.pdfEnc] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res));
    assert.ok(/加密|密码/.test(res.text), res.text);
    return res.text;
  });

  // ===== K. PDF 转图片 =====
  await check('PDF 转图片', '手册 → jpg / 72dpi / 第 1-2 页 → 2 张 300x400 图片', async () => {
    await switchTool('pdf-to-images');
    setPick({ pdfs: [F.pdfManual] });
    const count = await pickFiles();
    await setOpt('format', 'jpeg');
    await setOpt('dpi', '72');
    await setOpt('ranges', '1-2');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    const imgRows = res.items.filter((n) => /^page-\d+\./.test(n));
    assert.equal(imgRows.length, 2, res.items.join(','));
    assert.deepEqual(imgRows, ['page-001.jpg', 'page-002.jpg']);
    const folder = path.join(outDir, '手册 2026-images');
    assert.ok(fs.existsSync(folder), 'folder missing: ' + folder);
    for (const n of ['page-001.jpg', 'page-002.jpg']) { assert.ok(fs.existsSync(path.join(folder, n)), 'missing ' + n); const [w, h] = await imgSize(path.join(folder, n)); assert.ok(Math.abs(w - 300) <= 1 && Math.abs(h - 400) <= 1, `${n} ${w}x${h}`); }
    await shot('zh-13-PDF转图片结果.png');
    return `${res.items.join(', ')} folder=${path.basename(folder)} files=${count}`;
  });
  await check('PDF 转图片', '边界：最高档 300 DPI（下拉上限；9999 夹紧由核心测试覆盖）', async () => {
    await switchTool('pdf-to-images');
    setPick({ pdfs: [F.pdfManual] });
    await pickFiles();
    await setOpt('format', 'png');
    await setOpt('dpi', '300');
    await setOpt('ranges', '1');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    const folder = path.join(outDir, '手册 2026-images-2');
    assert.ok(fs.existsSync(folder), 'folder missing: ' + fs.readdirSync(outDir).join('|'));
    const [w, h] = await imgSize(path.join(folder, 'page-001.png'));
    assert.ok(Math.abs(w - 1250) <= 2 && Math.abs(h - 1667) <= 2, `300dpi 期望 ~1250x1667 实际 ${w}x${h}`);
    return `${w}x${h}`;
  });
  await check('PDF 转图片', '错误：加密 PDF / 损坏 PDF', async () => {
    await switchTool('pdf-to-images');
    setPick({ pdfs: [F.pdfEnc] });
    await pickFiles();
    const r1 = await runAndRead();
    assert.equal(r1.kind, 'error', JSON.stringify(r1));
    assert.ok(/加密|密码/.test(r1.text), r1.text);
    await switchTool('pdf-to-images');
    setPick({ pdfs: [F.badPdf] });
    await pickFiles();
    const r2 = await runAndRead();
    assert.equal(r2.kind, 'error', JSON.stringify(r2));
    return `加密: ${r1.text} | 损坏: ${r2.text.slice(0, 60)}`;
  });

  // ===== L. 压缩 PDF =====
  await check('压缩 PDF', '四种压缩强度：输出有效 PDF 且体积不大于原文件', async () => {
    const origSize = fs.statSync(F.pdfScan).size;
    const info = [];
    const shapes = { light: [595, 842], balanced: null, small: null, strong: null };
    for (const preset of ['light', 'balanced', 'small', 'strong']) {
      await switchTool('pdf-compress');
      setPick({ pdfs: [F.pdfScan] });
      await pickFiles();
      await setOpt('preset', preset);
      const res = await runAndRead();
      assert.equal(res.kind, 'result', JSON.stringify(res));
      const name = res.items[0];
      assert.ok(new RegExp(`^扫描件 合同-compressed(-\\d+)?\\.pdf$`).test(name), name);
      const file = outFile(name);
      const size = fs.statSync(file).size;
      assert.ok(size <= origSize, `${preset}: ${size} > ${origSize}`);
      assert.ok(await pageCount(file) >= 1);
      info.push(`${preset}=${(size / 1024).toFixed(0)}KB`);
      if (preset === 'balanced') { await shot('zh-14-压缩PDF结果.png'); shapes.balanced = res.text; }
      await sleep(100);
    }
    return `原 ${(origSize / 1024).toFixed(0)}KB → ${info.join(', ')}`;
  });
  await check('压缩 PDF', '错误：损坏 PDF / 空文件 / 加密 PDF', async () => {
    const out = [];
    for (const [label, file] of [['损坏', F.badPdf], ['空', F.emptyPdf], ['加密', F.pdfEnc]]) {
      await switchTool('pdf-compress');
      setPick({ pdfs: [file] });
      await pickFiles();
      const res = await runAndRead();
      assert.equal(res.kind, 'error', `${label}: ${JSON.stringify(res)}`);
      out.push(`${label}: ${res.text.slice(0, 40)}`);
    }
    return out.join(' | ');
  });

  // ===== M. 批量上限 300 =====
  await check('批量上限', '选择含 301 张图片的文件夹 → 明确提示上限 300', async () => {
    await switchTool('image-compress');
    setPick({ folder: manyDir });
    await clickSel('#btnPickFolder');
    await waitFor(`!document.querySelector('#errorBox').hidden`, 30000);
    const text = await textOf('#errorBox');
    assert.ok(/300/.test(text), '提示应包含 300: ' + text);
    assert.equal(await evalJS(`document.querySelectorAll('#fileList .file-item').length`), 0);
    await shot('zh-15-超过批量上限300提示.png');
    return text;
  });
  await check('批量上限', '超限后仍可重新选择少量文件继续使用', async () => {
    await switchTool('image-compress');
    setPick({ images: [F.imgZh] });
    const count = await pickFiles();
    assert.ok(/1/.test(count), count);
    await setOpt('targetValue', '40');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res));
    return `count=${count} out=${res.items[0]}`;
  });

  // ===== N. 历史任务（左侧常驻） =====
  await check('新建任务', '新建按钮打开工具选择器，选中后进入新任务页，左侧历史常驻', async () => {
    await clickSel('#btnNewTask');
    await waitFor(`!document.querySelector('#toolPickerModal').hidden`, 5000);
    const tools = await evalJS(`[...document.querySelectorAll('#toolPickerModal .tool-btn')].map(b => b.dataset.tool)`);
    assert.equal(tools.length, 12, '工具选择器应有 12 个工具: ' + JSON.stringify(tools));
    assert.ok(await visible('#historyBody .hist-item'), '左侧历史任务应同时可见');
    await shot('zh-15b-新建任务选择器.png');
    await evalJS(`document.querySelector('#toolPickerModal .tool-btn[data-tool="image-compress"]').click()`);
    await waitFor(`document.querySelector('#toolPickerModal').hidden && !document.querySelector('#newTaskWorkspace').hidden`, 5000);
    return `tools=${tools.length}`;
  });
  await check('切换工具', '工具页标题旁「切换工具」可直接换类型，不离开当前页', async () => {
    await clickSel('#btnSwitchTool');
    await waitFor(`!document.querySelector('#toolPickerModal').hidden`, 5000);
    const ptitle = await textOf('#pickerTitle');
    assert.ok(/切换工具|Switch tool/.test(ptitle), ptitle);
    await evalJS(`document.querySelector('#toolPickerModal .tool-btn[data-tool="pdf-merge"]').click()`);
    await waitFor(`document.querySelector('#toolPickerModal').hidden`, 5000);
    const title = await textOf('#toolTitle');
    assert.ok(/合并 PDF|Merge PDF/.test(title), title);
    return `picker=${ptitle} -> ${title}`;
  });
  await check('历史任务', '左侧常驻历史：列出刚才的处理记录并截图', async () => {
    await sleep(300);
    const count = await evalJS(`document.querySelectorAll('#historyBody .hist-item').length`);
    assert.ok(count >= 10, '历史条数过少: ' + count);
    const first = await textOf('#historyBody .hist-item');
    await shot('zh-16-历史任务左侧列表.png');
    return `count=${count} first=${first.replace(/\s+/g, ' ').slice(0, 80)}`;
  });
  await check('历史任务', '点击历史项进入详情：打开结果 / 文件夹 / 输出目录按钮', async () => {
    const before = readShell().length;
    await evalJS(`document.querySelector('#historyBody .hist-item').click()`);
    await waitFor(`!document.querySelector('#historyDetail').hidden && !!document.querySelector('#historyDetail [data-hist-open]')`, 5000);
    await evalJS(`(() => { const el = document.querySelector('#historyDetail [data-hist-open]'); el.click(); })()`);
    const e1 = await waitShell((e) => e.action === 'open');
    await evalJS(`(() => { const el = document.querySelector('#historyDetail [data-hist-reveal]'); el.click(); })()`);
    await waitShell((e) => e.action === 'reveal' && e.target === e1.target);
    assert.ok(readShell().length > before);
    const hasFolder = await evalJS(`!!document.querySelector('#historyDetail [data-hist-folder]')`);
    if (hasFolder) {
      await evalJS(`(() => { const el = document.querySelector('#historyDetail [data-hist-folder]'); el.click(); })()`);
      await waitShell((e) => e.action === 'open' && e.target === outDir);
    }
    await shot('zh-16b-历史任务详情.png');
    return `open=${path.basename(e1.target)} reveal=ok histFolder=${hasFolder}`;
  });
  await check('历史任务', '清空历史（确认后清空并持久化）', async () => {
    await evalJS(`window.confirm = () => true`);
    await clickSel('#btnClearHistory');
    await waitFor(`document.querySelectorAll('#historyBody .hist-item').length === 0`, 5000);
    await sleep(250);
    const hist = JSON.parse(fs.readFileSync(path.join(dataDir, 'history.json'), 'utf8'));
    const arr = Array.isArray(hist) ? hist : (hist.items || hist.history || []);
    assert.equal(arr.length, 0, 'history.json 应为空');
    assert.equal(await visible('#historyDetail'), false, '清空后回到新任务页');
    await shot('zh-17-历史已清空.png');
    return 'cleared';
  });
  await check('历史任务', '清空后重启仍为空（持久化）', async () => {
    await closeApp();
    await launch();
    await sleep(300);
    const count = await evalJS(`document.querySelectorAll('#historyBody .hist-item').length`);
    assert.equal(count, 0);
    await shot('zh-18-重启后历史为空.png');
    return 'count=0';
  });

  // ===== O. 关于页 / 更新检查离线 / 官网链接 =====
  await check('更新检查', '关于页：版本号正确、离线检查更新给出失败提示且界面不崩', async () => {
    await clickSel('#btnSettings');
    await waitFor(`!document.querySelector('#settingsPage').hidden`, 5000);
    await sleep(150);
    await evalJS(`document.querySelector('.settings-tab[data-stab="about"]').click()`);
    await waitFor(`!document.querySelector('[data-spane="about"]').hidden`, 5000);
    assert.equal(await textOf('#aboutVersion'), appVersion);
    await clickSel('#btnCheckUpdate');
    await waitFor(`!document.querySelector('#updateBox').hidden && document.querySelector('#updateBox').textContent.trim().length > 0`, 15000);
    await sleep(300);
    const text = await textOf('#updateBox');
    await shot('zh-19-检查更新离线失败提示.png');
    assert.ok(/失败|网络|无法/.test(text), '应提示失败: ' + text);
    // 失败之后仍可关闭设置并继续操作
    await clickSel('#btnSettingsBack');
    await waitFor(`document.querySelector('#settingsPage').hidden`, 5000);
    const nav = await textOf('#btnHistory');
    return `${text.replace(/\s+/g, ' ').slice(0, 80)} | nav=${nav}`;
  });
  await check('关于', '官网 / 问题反馈按钮调用 open-url 且带渠道参数 c=zhijian', async () => {
    await clickSel('#btnSettings');
    await waitFor(`!document.querySelector('#settingsPage').hidden`, 5000);
    await sleep(150);
    const before = readShell().length;
    await evalJS(`document.querySelector('.settings-tab[data-stab="about"]').click()`);
    await sleep(150);
    await clickSel('#btnOfficial');
    const e1 = await waitShell((e) => e.action === 'open-url' && /\/app\/zhijian\?c=zhijian/.test(e.target));
    await clickSel('#btnFeedback');
    const e2 = await waitShell((e) => e.action === 'open-url' && /\/feedback\?c=zhijian/.test(e.target));
    assert.ok(readShell().length >= before + 2);
    await clickSel('#btnSettingsBack');
    await waitFor(`document.querySelector('#settingsPage').hidden`, 5000);
    return `${e1.target} | ${e2.target}`;
  });

  // ===== O2. HTML 轻编辑 =====
  const waitFile = async (fp, ms = 6000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fs.existsSync(fp)) return; await sleep(100); } throw new Error('文件未生成: ' + fp); };
  const frameInfo = (expr) => evalJS(`(() => { const d = document.querySelector('#heFrame').contentDocument; return (${expr}); })()`);
  await check('HTML 编辑', '入口打开 HTML：沙箱不执行脚本、相对图片加载、静态提示可见', async () => {
    await evalJS(`document.querySelector('.tool-btn[data-tool="html-edit"]').click()`);
    await sleep(300);
    const title = await textOf('#dropTitle');
    assert.ok(/HTML|网页/.test(title), title);
    setPick({ html: [F.html] });
    await clickSel('#btnPick');
    await waitFor(`!document.querySelector('#htmlEditor').hidden`, 8000);
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; const img = d && d.querySelector('#pic'); return !!img && img.complete; })()`, 8000);
    const info = await frameInfo(`({ ran: typeof d.defaultView.__ran, flag: d.body.getAttribute('data-script-ran'), title: d.querySelector('h1').textContent, pic: d.querySelector('#pic').naturalWidth })`);
    assert.equal(info.ran, 'undefined');
    assert.equal(info.flag, null);
    assert.equal(info.title, 'Original Title');
    assert.ok(info.pic > 0, '相对路径图片应按原目录加载: ' + info.pic);
    assert.ok((await textOf('#heHint')).length > 0);
    await shot('zh-21-HTML编辑器.png');
    return `title=${info.title} picWidth=${info.pic}`;
  });
  await check('HTML 编辑', '选中文字编辑、双击块编辑、撤销重做', async () => {
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; const p = d.querySelector('#para'); const r = d.createRange(); r.selectNodeContents(p); const sel = d.defaultView.getSelection(); sel.removeAllRanges(); sel.addRange(r); d.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); return true; })()`);
    await waitFor(`!document.querySelector('#heSelBar').hidden`, 5000);
    await clickSel('#heSelBar [data-he="edit"]');
    await waitFor(`!document.querySelector('#heTextPop').hidden`, 5000);
    await evalJS(`((() => { const el = document.querySelector('#heTextInput'); el.value = 'Modified text'; el.dispatchEvent(new Event('input', { bubbles: true })); })())`);
    await clickSel('#heTextOk');
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; return d && d.querySelector('#para').textContent === 'Modified text'; })()`, 5000);
    await clickSel('#heUndo');
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; return d && d.querySelector('#para').textContent === 'Hello world editable text'; })()`, 5000);
    await clickSel('#heRedo');
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; return d && d.querySelector('#para').textContent === 'Modified text'; })()`, 5000);
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('h1').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return true; })()`);
    await waitFor(`!!(document.querySelector('#heFrame').contentDocument.querySelector('h1').getAttribute('contenteditable'))`, 3000);
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; const h = d.querySelector('h1'); h.textContent = 'Changed Heading'; h.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()`);
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; const h = d.querySelector('h1'); return h && !h.hasAttribute('contenteditable') && h.textContent === 'Changed Heading'; })()`, 4000);
    return 'edit/delete/undo/redo/in-place ok';
  });
  await check('HTML 编辑', '图片：改 Alt、替换为内嵌 data URL、删除', async () => {
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('#pic').dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()`);
    await waitFor(`!document.querySelector('#heImgBar').hidden`, 4000);
    await clickSel('#heImgBar [data-he="imgAlt"]');
    await waitFor(`!document.querySelector('#heAltPop').hidden`, 4000);
    await evalJS(`(() => { const el = document.querySelector('#heAltInput'); el.value = 'New alt'; })()`);
    await clickSel('#heAltOk');
    await waitFor(`document.querySelector('#heFrame').contentDocument.querySelector('#pic').alt === 'New alt'`, 4000);
    setPick({ htmlImage: F.imgEn });
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('#pic').dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()`);
    await waitFor(`!document.querySelector('#heImgBar').hidden`, 4000);
    await clickSel('#heImgBar [data-he="imgReplace"]');
    await waitFor(`(document.querySelector('#heFrame').contentDocument.querySelector('#pic').src || '').startsWith('data:image/png;base64,')`, 5000);
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('#pic').dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()`);
    await waitFor(`!document.querySelector('#heImgBar').hidden`, 4000);
    await clickSel('#heImgBar [data-he="imgDelete"]');
    await waitFor(`!document.querySelector('#heFrame').contentDocument.querySelector('#pic')`, 4000);
    return 'alt+replace+delete ok';
  });
  await check('HTML 编辑', '保存副本不覆盖原文件、内容正确且不带测试注入；另存为成功', async () => {
    const srcBefore = fs.readFileSync(F.html, 'utf8');
    await clickSel('#heSave');
    const edited = path.join(fx, 'sample-editable-已编辑.html');
    await waitFile(edited, 8000);
    await sleep(250);
    assert.equal(fs.readFileSync(F.html, 'utf8'), srcBefore, '原文件不应被改动');
    const out = fs.readFileSync(edited, 'utf8');
    assert.ok(out.includes('Modified text') && out.includes('Changed Heading'), '编辑内容应保存');
    assert.ok(!out.includes('data-zhijian-base') && !out.includes('__zj_he_ui__') && !out.includes('contenteditable'), '保存结果不应包含编辑期注入');
    assert.ok(!out.includes('data:image/png;base64,'), '已删除的图片不应保留 data URL');
    const saveAs = path.join(outDir, 'html-save-as.html');
    setPick({ htmlSave: saveAs });
    await clickSel('#heSaveAs');
    await waitFile(saveAs, 8000);
    await sleep(250);
    assert.ok(fs.readFileSync(saveAs, 'utf8').includes('Changed Heading'));
    await shot('zh-22-HTML编辑保存.png');
    return `saved=${path.basename(edited)} saveAs=${path.basename(saveAs)}`;
  });
  await check('HTML 编辑', '空文件页面恢复工具切换后不残留编辑器', async () => {
    await evalJS(`document.querySelector('.tool-btn[data-tool="image-compress"]').click()`);
    await waitFor(`document.querySelector('#htmlEditor').hidden && !document.querySelector('#newTaskWorkspace').hidden`, 5000);
    return 'editor hidden';
  });

  // ===== P. 最终状态一致性 =====
  await check('收尾', '配置文件与界面状态一致（未污染真实用户目录）', async () => {
    const cfg = readConfig();
    assert.equal(cfg.lang, 'zh-CN');
    assert.equal(cfg.theme, 'light');
    assert.equal(cfg.outputDir, outDir);
    const hist = readShell().filter((e) => e.action === 'open' || e.action === 'reveal');
    assert.ok(hist.every((e) => e.target.startsWith(tmp)), '所有被打开/定位的路径都应位于测试临时目录');
    const st = await stateInfo();
    assert.equal(st.data.userData, dataDir);
    await shot('zh-20-收尾首屏.png');
    return `config=${JSON.stringify({ lang: cfg.lang, theme: cfg.theme })} shellActions=${hist.length}`;
  });
}

let fatal = null;
try { await main(); } catch (err) { fatal = err; console.error('FATAL:', err && err.stack || err); }
await closeApp();
if (process.env.ZHIJIAN_QA_KEEP === '1') console.log('临时目录保留:', tmp);
else { try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }); } catch {} }

const pass = results.filter((r) => r.ok).length;
const fail = results.length - pass;
const summary = {
  time: new Date().toISOString(), platform: process.platform, arch: process.arch, appBin, appVersion,
  pass, fail, fatal: fatal ? String(fatal && fatal.message || fatal) : null, results,
};
fs.writeFileSync(path.join(shotsDir, 'qa-packaged-results.json'), JSON.stringify(summary, null, 2));
console.log(`\n== 结果: ${pass} 通过 / ${fail} 失败${fatal ? ' （FATAL: ' + fatal.message + '）' : ''}`);
if (fail) for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ [${r.group}] ${r.name}: ${r.detail}`);
console.log('截图与结果 JSON:', shotsDir);
if (fatal || fail) process.exitCode = 1;
