// 指间轻转 · 打包版真实界面自动化测试（macOS / Windows 通用，通过 CDP 驱动 Electron 窗口）
// 用法：ZHIJIAN_APP_BIN=<app 可执行文件> node tests/qa-packaged.mjs
//   macOS: ZHIJIAN_APP_BIN="$PWD/dist/mac-arm64/指间轻转.app/Contents/MacOS/指间轻转" npm run qa:packaged
//   Windows: ZHIJIAN_APP_BIN=<dist\win-unpacked\指间轻转.exe> npm run qa:packaged
// 隔离：所有数据写入临时目录（ZHIJIAN_DATA_DIR），统计上报关闭，打开结果/文件夹/官网被记录到日志而不真的拉起窗口。
// 截图：默认写入 test-output/qa-shots/；可用 ZHIJIAN_QA_SHOTS 指定目录；ZHIJIAN_QA_KEEP=1 保留临时夹具目录。
// 1.2.0：界面 DOM 统一为 kebab-case（侧栏 nav-*、工具盘 .tool-card、文件 #pick-files-btn、运行 #run-button 等），
//        57 个工具（1.2.0 的 45 个 + 2026-12-30 核心迭代新增 12 个）；本脚本按当前界面与语义维护。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { makeEncryptedPdf } from './helpers.mjs';
import { createRequire } from 'node:module';
const requireCjs = createRequire(import.meta.url);
// 应用核心用 @cantoo/pdf-lib（支持 password 解密）；测试读回加密 PDF 时用同一个包。
const { PDFDocument: CantooPDFDocument } = requireCjs('@cantoo/pdf-lib');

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
const manyDir = path.join(fx, '批量 1001');
const missingSrcDir = path.join(tmp, '待删 素材');
for (const d of [fx, outDir, dataDir, badDir, manyDir, missingSrcDir]) fs.mkdirSync(d, { recursive: true });
// 测试从中文界面开始（Windows CI 默认 locale 为 en-US，否则首屏是英文）；onboarded=true 跳过首启欢迎层，统计关闭。
fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ lang: 'zh-CN', theme: 'system', outputDir: '', usageConsent: 'declined', onboarded: true }, null, 2));
const pickPath = path.join(tmp, 'pick.json');
const shellLog = path.join(tmp, 'shell.log');
const SECRET = 'Zj-QA-pass-2026-xyz';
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
/** AcroForm 夹具：fullName 文本框 / agree 复选框 / color 下拉 / locked 只读文本框。 */
async function makeFormPdf(file) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([420, 595]);
  const form = doc.getForm();
  const name = form.createTextField('fullName');
  name.addToPage(page, { x: 40, y: 500, width: 200, height: 22 });
  const agree = form.createCheckBox('agree');
  agree.addToPage(page, { x: 40, y: 460, width: 16, height: 16 });
  const color = form.createDropdown('color');
  color.addOptions(['red', 'blue', 'green']);
  color.addToPage(page, { x: 40, y: 420, width: 120, height: 22 });
  const locked = form.createTextField('locked');
  locked.addToPage(page, { x: 40, y: 380, width: 200, height: 22 });
  locked.enableReadOnly();
  fs.writeFileSync(file, await doc.save());
}
/** PDF 体检夹具：第 1 页有文字，第 2 页空白。 */
async function makeInspectPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([300, 400]);
  p1.drawText('ZHIJIAN QA INSPECT PAGE', { x: 24, y: 340, size: 14, font });
  doc.addPage([300, 400]); // 空白页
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
  csv: path.join(fx, '表格 样例.csv'),
  xlsx: path.join(fx, '表格 样例.xlsx'),
  formPdf: path.join(fx, '表单 样本.pdf'),
  inspectPdf: path.join(fx, '体检 样本.pdf'),
  tidy: path.join(fx, '待整理.txt'),
  missingImg: path.join(missingSrcDir, '待删 图片.png'),
};
await sharp(Buffer.from(svgImg(900, 600, '#23635a', 'ZHIJIAN QA'))).jpeg({ quality: 92 }).toFile(F.imgZh);
await sharp(Buffer.from(svgImg(800, 500, '#3b6fa1', 'Photo B'))).png().toFile(F.imgEn);
await sharp(noiseBuf(512, 512), { raw: { width: 512, height: 512, channels: 3 } }).png().toFile(F.noise);
await sharp({ create: { width: 640, height: 800, channels: 3, background: { r: 90, g: 130, b: 180 } } }).png().toFile(F.missingImg);
await makeTextPdf(F.pdfManual, 4, 300, 400, 'Manual');
await makeTextPdf(F.pdfContract, 2, 400, 560, 'Contract');
await makeScanPdf(F.pdfScan, 2);
fs.writeFileSync(F.pdfEnc, makeEncryptedPdf({ pages: 2 }));
fs.writeFileSync(F.badPdf, '%PDF-1.4\nthis is broken');
fs.writeFileSync(F.emptyPdf, '');
fs.writeFileSync(F.badJpg, 'this is not an image');
fs.writeFileSync(F.emptyPng, '');
const tinyPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 51, g: 102, b: 153 } } }).png().toBuffer();
for (let i = 1; i <= 1001; i += 1) fs.writeFileSync(path.join(manyDir, `批量图 ${String(i).padStart(4, '0')}.png`), tinyPng);
fs.writeFileSync(path.join(fx, 'pic.png'), tinyPng);
fs.writeFileSync(F.html, `<!doctype html><html><head><meta charset="utf-8"><title>Plain</title><style>body{font-family:sans-serif;padding:24px;} h1{color:#124b43;}</style></head><body><h1>Original Title</h1><p id="para">Hello world editable text</p><img id="pic" src="pic.png" alt="Old alt" width="120" height="80"><a href="https://example.com/">link</a><script>window.__ran=1;document.body.setAttribute('data-script-ran','1');</script></body></html>`);
await makeFormPdf(F.formPdf);
await makeInspectPdf(F.inspectPdf);
fs.writeFileSync(F.csv, '姓名,分数\r\n张三,95\r\n李四,88\r\n');
{
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  ws.addRow(['姓名', '分数']);
  ws.addRow(['张三', 95]);
  ws.addRow(['李四', 88]);
  await wb.xlsx.writeFile(F.xlsx);
}
fs.writeFileSync(F.tidy, '  banana  \n\napple\napple\n  cherry \n');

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
const listFilesRec = (dir) => {
  const out = [];
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) { const p = path.join(d, ent.name); if (ent.isDirectory()) walk(p); else out.push(p); }
  };
  walk(dir);
  return out;
};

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
  // 关闭后台/遮挡节流：测试窗口可能被其他应用遮住，Chromium 会降低 rAF 与定时器频率，导致 CDP 检查偶发超时。
  const child = spawn(appBin, [
    `--remote-debugging-port=${port}`,
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-features=CalculateNativeWinOcclusion',
  ], { env, stdio: 'ignore' });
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
  // 1.2.0 首屏没有 #dropTitle：等应用 boot 完成（ZJApp.state.ready）且工作台渲染出落文件区。
  await waitFor(`window.ZJApp && window.ZJApp.state && window.ZJApp.state.ready && document.querySelector('#homeDropzone') && window.ZJApp.state.route.name === 'workbench'`, 25000);
  await waitFor(`!document.querySelector('#onboarding') || document.querySelector('#onboarding').hidden`, 5000);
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
let checkDeadline = 0;
async function waitFor(expr, ms = 20000) {
  const end = Math.min(Date.now() + ms, checkDeadline || Infinity);
  while (Date.now() < end) { try { if (await evalJS(`!!(${expr})`)) return; } catch {} await sleep(120); }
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
const stateInfo = () => evalJS(`window.zhijian.invoke('state', {})`);
const readConfig = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));

// ---------------- 页面操作（1.2.0 DOM） ----------------
// 工具页下拉/输入/开关统一 data-opt=<key>，change 事件写 state.tool.options。
const setOpt = async (key, value) => {
  const v = typeof value === 'boolean' ? value : String(value);
  const r = await evalJS(`(() => { const el = document.querySelector('#optionsPanel [data-opt=${JSON.stringify(key)}]'); if (!el) return 'missing'; if (el.type === 'checkbox') { el.checked = ${v === true || v === 'true'}; el.dispatchEvent(new Event('change', { bubbles: true })); } else { el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); } return 'ok'; })()`);
  if (r !== 'ok') throw new Error(`找不到选项 ${key}: ${r}`);
  await sleep(60);
};
const clickSel = (sel) => evalJS(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return 'missing'; if (el.disabled) return 'disabled'; el.click(); return 'ok'; })()`);
const textOf = (sel) => evalJS(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? el.textContent.trim() : ''; })()`);
const visible = (sel) => evalJS(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el || el.hidden) return false; const st = getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden' && el.getClientRects().length > 0; })()`);
const appState = (expr) => evalJS(`(() => { const s = window.ZJApp.state; return (${expr}); })()`);

/** 打开设置页并切到指定标签（general/components/privacy/shortcuts/about）。 */
async function openSettings(tab = 'general') {
  await clickSel('#nav-settings');
  await waitFor(`window.ZJApp.state.route.name === 'settings' && !!document.querySelector('.settings-tabs')`, 8000);
  const cap = tab.charAt(0).toUpperCase() + tab.slice(1);
  await clickSel('#settingsTab-' + tab);
  await waitFor(`!!document.querySelector('#settings${cap}')`, 6000);
  await sleep(120);
}
async function gotoWorkbench() {
  await clickSel('#nav-workbench');
  await waitFor(`window.ZJApp.state.route.name === 'workbench' && !!document.querySelector('#homeDropzone')`, 8000);
  await sleep(120);
}
/** 清掉当前工具页的文件 / 结果 / 选项（走界面按钮），让下一次选择与断言从干净状态开始。 */
async function clearTool() {
  if (await appState(`s.tool.files.length > 0`)) {
    await clickSel('#filesPanel [data-act="clear-files"]');
    await waitFor(`window.ZJApp.state.tool.files.length === 0 && document.querySelectorAll('#tool-files .file-row').length === 0`, 6000);
    await sleep(80);
  }
  if (await evalJS(`!!document.querySelector('#resultCard')`)) {
    await clickSel('#resultCard [data-act="result-close"]');
    await waitFor(`!document.querySelector('#resultCard')`, 5000);
    await sleep(80);
  }
  if (await evalJS(`!!document.querySelector('#optionsPanel [data-act="reset-options"]')`)) {
    await clickSel('#optionsPanel [data-act="reset-options"]');
    await sleep(120);
  }
  if (await evalJS(`!!document.querySelector('[data-act="files-dismiss-rejected"]')`)) await clickSel('[data-act="files-dismiss-rejected"]');
}
/** 真实界面切换工具：侧栏「全部工具」→ 清空工具页搜索筛选 → 点工具卡片。 */
const switchTool = async (tool) => {
  const cur = await appState(`s.route.name === 'tool' ? s.tool.id : ''`);
  if (cur === tool) {
    await waitFor(`(document.querySelector('[data-testid="tool-page"]') || {}).dataset && document.querySelector('[data-testid="tool-page"]').dataset.tool === ${JSON.stringify(tool)}`, 6000);
    return;
  }
  await clickSel('#nav-tools');
  await waitFor(`window.ZJApp.state.route.name === 'tools' && !!document.querySelector('[data-testid="tools-page"]') && !!document.querySelector('#tools-q')`, 8000);
  const q = await evalJS(`document.querySelector('#tools-q').value`);
  if (q) {
    await evalJS(`(() => { const el = document.querySelector('#tools-q'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(80);
  }
  await waitFor(`!!document.querySelector('.tool-card[data-id=${JSON.stringify(tool)}]')`, 5000);
  await clickSel(`.tool-card[data-id=${JSON.stringify(tool)}]`);
  await waitFor(`window.ZJApp.state.route.name === 'tool' && window.ZJApp.state.tool.id === ${JSON.stringify(tool)} && (document.querySelector('[data-testid="tool-page"]') || { dataset: {} }).dataset.tool === ${JSON.stringify(tool)}`, 8000);
  await sleep(140);
};
/** 切换到工具并清空该工具上一次留下的文件/选项/结果（草稿仍在内存，这里只清当前视图状态）。 */
const freshTool = async (tool) => { await switchTool(tool); await clearTool(); };
/** 点「添加文件」，等 state.tool.files 出现新文件（测试钩子 ZHIJIAN_TEST_PICK 提供路径）。 */
const pickFiles = async () => {
  const before = await appState(`({ n: s.tool.files.length, rej: (s.tool.rejectedFiles || []).length })`);
  const r = await clickSel('#pick-files-btn');
  if (r !== 'ok') throw new Error('添加文件按钮不可用: ' + r);
  await waitFor(`(() => { const t = window.ZJApp.state.tool; return t.files.length > ${before.n} || (t.rejectedFiles || []).length > ${before.rej}; })()`, 20000);
  const after = await appState(`({ n: s.tool.files.length, rej: (s.tool.rejectedFiles || []).length })`);
  if (after.rej > before.rej) throw new Error(`有文件被拒绝: ${JSON.stringify(await appState(`s.tool.rejectedFiles`))}`);
  // rAF 在窗口被遮挡/锁屏时会被节流：必须等 DOM 也把新增文件画出来（文件行与 state 一致），否则后续读 #run-button 可能读到重绘前的禁用态。
  await waitFor(`(() => { const s = window.ZJApp.state; return document.querySelectorAll('#tool-files .file-row').length === s.tool.files.length && s.tool.files.length > ${before.n}; })()`, 8000);
  await sleep(120);
  return `files=${after.n}`;
};
const readResult = () => evalJS(`(() => {
  const s = window.ZJApp.state;
  const raw = s.tool.result;
  const card = document.querySelector('#resultCard');
  if (!card) return { kind: 'none', state: '', items: [], fails: [], notes: [], outputs: [], core: null, text: '' };
  const st = card.dataset.result || '';
  const kind = (st === 'success' || st === 'partial' || st === 'someFailed') ? 'result' : 'error';
  const items = [...card.querySelectorAll('.output-list .output-row .oname')].map((e) => e.textContent.trim());
  const fails = [...card.querySelectorAll('.fail-list li')].map((e) => e.textContent.trim());
  const notes = [...card.querySelectorAll('.result-notes li')].map((e) => e.textContent.trim());
  const data = (raw && raw.data) || {};
  return {
    kind, state: st, items, fails, notes,
    outputs: Array.isArray(data.outputs) ? data.outputs : [],
    outDir: data.outDir || '',
    core: data.result || null,
    error: (raw && raw.error) || null,
    text: card.innerText.replace(/\\s+/g, ' ').slice(0, 1200),
  };
})()`);
/** 点运行，等这次入队的新任务跑完（按队列长度定位本次条目，不依赖旧结果是否还在）。 */
async function runAndRead() {
  const n0 = await appState(`s.queue.length`);
  // 记录重绘前的结果卡片节点：只有视图重绘后（节点被替换）才认为界面展示了本次结果。
  await evalJS(`(() => { window.__zjQACard = document.querySelector('#resultCard'); return true; })()`);
  const wait = await evalJS(`Math.max(0, 380 - (Date.now() - (window.ZJApp.state.enqueueAt || 0)))`);
  if (wait > 0) await sleep(wait);
  const r = await clickSel('#run-button');
  if (r !== 'ok') {
    const diag = await appState(`({ route: s.route.name + '/' + (s.tool.id || ''), files: s.tool.files.length, min: s.tool.files.length, processing: !!s.processing, modal: !!document.querySelector('#modalRoot .modal'), btn: (() => { const b = document.querySelector('#run-button'); return b ? b.outerHTML.slice(0, 110) : 'missing'; })() })`);
    throw new Error('运行按钮不可用: ' + r + ' ' + JSON.stringify(diag));
  }
  await waitFor(`window.ZJApp.state.queue.length > ${n0}`, 6000);
  await waitFor(`(() => { const s = window.ZJApp.state; if (s.processing) return false; const q = s.queue[s.queue.length - 1]; if (!q || q.status === 'waiting' || q.status === 'running') return false; if (s.tool.result !== q.result) return false; const c = document.querySelector('#resultCard'); return !!c && c !== window.__zjQACard; })()`, 180000);
  await sleep(220);
  return readResult();
}

// ---------------- 用例收集（每项超时保护） ----------------
const results = [];
const CHECK_TIMEOUT_MS = Number(process.env.ZHIJIAN_QA_CHECK_TIMEOUT_MS) || 180000;
async function withTimeout(promise, ms, label) {
  let timer = 0;
  try {
    return await Promise.race([
      promise,
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`check 超时（> ${ms} ms）: ${label}`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function check(group, name, fn) {
  checkDeadline = Date.now() + CHECK_TIMEOUT_MS;
  try {
    const detail = await withTimeout(Promise.resolve().then(fn), CHECK_TIMEOUT_MS, name);
    checkDeadline = 0;
    results.push({ group, name, ok: true, detail: detail === undefined || detail === null ? '' : String(detail) });
    console.log(`  PASS  [${group}] ${name}${detail ? ' — ' + String(detail).slice(0, 170) : ''}`);
  } catch (err) {
    checkDeadline = 0;
    const msg = String(err && err.message || err).replace(/\s+/g, ' ').slice(0, 600);
    let shotPath = '';
    try { shotPath = await shot(`FAIL-${String(results.length + 1).padStart(2, '0')}.png`); } catch {}
    results.push({ group, name, ok: false, detail: msg, shot: shotPath });
    console.log(`  FAIL  [${group}] ${name} — ${msg}`);
  }
}

let appVersion = '?';
const startedAt = Date.now();
async function main() {
  console.log('== 启动打包版:', appBin);
  await launch();

  // ===== A. 启动与中文首屏 =====
  await check('启动', '中文首屏：57 工具、分类 15/22/9/3/1/7、独立 userData', async () => {
    const info = await evalJS(`(() => {
      const s = window.ZJApp.state;
      const cats = s.categories.filter((c) => c.id !== 'all').map((c) => ({ id: c.id, n: s.tools.filter((t) => t.cat === c.id).length }));
      const q = (sel) => { const el = document.querySelector(sel); return el ? el.textContent.trim() : ''; };
      return {
        tools: s.tools.length,
        cats,
        homeCards: document.querySelectorAll('#tool-grid .tool-card').length,
        homeCountText: q('.cat-card[data-cat="image"] .cat-count'),
        allToolsText: q('.cat-card[data-act="goto-tools"] .cat-count'),
        nav: q('#nav-history .nav-label'),
        title: q('.hero h1'),
        brand: q('#brandName'),
      };
    })()`);
    assert.equal(info.tools, 57, '首页/选择器应有 57 个工具');
    assert.deepEqual(info.cats.map((c) => c.n), [15, 22, 9, 3, 1, 7], '分类工具数应为 15/22/9/3/1/7: ' + JSON.stringify(info.cats));
    assert.equal(info.homeCards, 57, '首页应渲染 57 张工具卡片');
    assert.ok(/历史/.test(info.nav), '默认界面应为中文: ' + info.nav);
    assert.ok(/今天想处理/.test(info.title), info.title);
    assert.ok(/57/.test(info.allToolsText), '全部工具入口应写明 57 个工具: ' + info.allToolsText);
    assert.ok(info.brand.length > 0);
    const st = await stateInfo();
    assert.equal(st.ok, true);
    assert.equal(st.data.userData, dataDir, 'userData 必须指向测试临时目录');
    assert.equal(st.data.platform, process.platform);
    assert.equal(st.data.tools.length, 57);
    appVersion = st.data.version;
    assert.equal(appVersion, PKG_VERSION, '打包版版本号应与 package.json 一致');
    await shot('zh-01-首屏.png');
    return `v${appVersion} tools=${info.tools} cats=${info.cats.map((c) => c.id + ':' + c.n).join('/')} nav=${info.nav}`;
  });

  // ===== B. 设置：输出目录 / 英文界面 / 深色主题 =====
  await check('设置', '侧栏设置页打开（5 个标签），版本号正确', async () => {
    await openSettings('general');
    await sleep(200);
    const tabs = await evalJS(`[...document.querySelectorAll('.settings-tab')].map((e) => e.dataset.tab)`);
    assert.deepEqual(tabs, ['general', 'components', 'privacy', 'shortcuts', 'about']);
    const ver = await textOf('#sidebarVersion');
    assert.ok(ver.includes(appVersion), `侧栏版本号应含 ${appVersion}: ${ver}`);
    await shot('zh-02-设置面板.png');
    return `tabs=${tabs.join(',')} ver=${ver}`;
  });
  await check('设置', '选择默认输出目录（中文+空格路径）', async () => {
    setPick({});
    await clickSel('#settingsOutDirChoose');
    await waitFor(`(document.querySelector('#settingsOutDir') || {}).textContent === ${JSON.stringify(outDir)}`, 8000);
    await sleep(200);
    const cfg = readConfig();
    assert.equal(cfg.outputDir, outDir);
    return outDir;
  });
  await check('设置', '切换英文界面（实时重渲染）', async () => {
    const before = await textOf('#nav-history .nav-label');
    await evalJS(`(() => { const el = document.querySelector('#settingLang'); el.value = 'en-US'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`(document.querySelector('#nav-history .nav-label') || {}).textContent.includes('History')`, 6000);
    const nav = await textOf('#nav-history .nav-label');
    assert.notEqual(nav, before);
    await sleep(250);
    await shot('en-01-设置面板英文.png');
    return `nav: ${before} → ${nav}`;
  });
  await check('设置', '切换深色主题', async () => {
    await evalJS(`(() => { const el = document.querySelector('#settingTheme'); el.value = 'dark'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`document.documentElement.dataset.theme === 'dark'`, 6000);
    await sleep(220);
    await shot('en-02-设置面板深色.png');
    return await evalJS(`document.documentElement.dataset.theme`);
  });
  await check('设置', 'config.json 已落盘（语言/主题/输出目录）', async () => {
    await sleep(260);
    const cfg = readConfig();
    assert.equal(cfg.lang, 'en-US');
    assert.equal(cfg.theme, 'dark');
    assert.equal(cfg.outputDir, outDir);
    return JSON.stringify({ lang: cfg.lang, theme: cfg.theme, outputDir: cfg.outputDir });
  });
  await check('设置', '关闭设置回到英文深色工作台', async () => {
    await clickSel('#nav-workbench');
    await waitFor(`window.ZJApp.state.route.name === 'workbench' && !!document.querySelector('#homeDropzone')`, 6000);
    await sleep(250);
    await shot('en-03-英文深色首屏.png');
    const title = await textOf('#pageTitle');
    assert.ok(/Workbench/.test(title), title);
    return title;
  });

  // ===== C. 重启：持久化 =====
  await check('持久化', '重启后保持英文界面、深色主题、输出目录', async () => {
    await closeApp();
    await launch();
    const nav = await textOf('#nav-history .nav-label');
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
  await check('图片压缩', '英文界面：选 2 张图片压缩到 40KB（结果文案为英文）', async () => {
    await freshTool('image-compress');
    assert.equal(await textOf('#toolTitle'), 'Compress images');
    setPick({ images: [F.imgZh, F.imgEn] });
    const count = await pickFiles();
    await setOpt('targetValue', '40');
    await setOpt('targetUnit', 'KB');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success', JSON.stringify(res).slice(0, 400));
    assert.equal(res.items.length, 2, res.items.join(','));
    assert.ok(/Done/.test(res.text), '英文结果应为英文文案: ' + res.text.slice(0, 200));
    assert.ok(!/[\u3400-\u9fff]/.test(res.notes.join(' ')), '英文结果备注不应含中文: ' + res.notes.join(' | '));
    for (const name of res.items) { const p = outFile(name); assert.ok(fs.existsSync(p), 'missing ' + name); assert.ok(fs.statSync(p).size <= 40 * 1024, `${name} 超过 40KB`); }
    await shot('en-05-图片压缩结果.png');
    return `${count} → ${res.items.join(', ')}`;
  });

  // ===== E. 切回中文（设置）=====
  await check('设置', '切回中文界面与浅色主题', async () => {
    await openSettings('general');
    await evalJS(`(() => { const el = document.querySelector('#settingLang'); el.value = 'zh-CN'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`(document.querySelector('#nav-history .nav-label') || {}).textContent.includes('历史')`, 6000);
    await evalJS(`(() => { const el = document.querySelector('#settingTheme'); el.value = 'light'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`document.documentElement.dataset.theme === 'light'`, 6000);
    await sleep(250);
    await shot('zh-03-设置面板恢复中文浅色.png');
    await clickSel('#nav-workbench');
    await waitFor(`window.ZJApp.state.route.name === 'workbench' && !!document.querySelector('#homeDropzone')`, 6000);
    await sleep(250);
    const cfg = readConfig();
    assert.equal(cfg.lang, 'zh-CN');
    assert.equal(cfg.theme, 'light');
    assert.equal(cfg.outputDir, outDir);
    return JSON.stringify({ lang: cfg.lang, theme: cfg.theme, outputDir: cfg.outputDir });
  });

  // ===== F. 图片压缩（中文 + 边界） =====
  await check('图片压缩', '中文界面：2 张图片压缩到 40KB', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.imgZh, F.imgEn] });
    const count = await pickFiles();
    await setOpt('targetValue', '40');
    await setOpt('targetUnit', 'KB');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    assert.equal(res.items.length, 2);
    assert.ok(res.text.includes('处理完成'), res.text.slice(0, 200));
    for (const name of res.items) { const p = outFile(name); assert.ok(fs.existsSync(p), 'missing ' + name); assert.ok(fs.statSync(p).size <= 40 * 1024, `${name} 超过 40KB`); }
    await shot('zh-04-图片压缩结果.png');
    return `${count} → ${res.items.join(', ')}`;
  });
  await check('图片压缩', '重名保护：再次压缩不覆盖，生成 -N 新文件', async () => {
    const existing = new Set(outFiles());
    const before = existing.size;
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.items.length, 2);
    assert.ok(res.items.every((n) => /-\d+\.(jpg|jpeg|png|webp)$/i.test(n)), res.items.join(','));
    assert.ok(res.items.every((n) => !existing.has(n)), '不应覆盖已有输出: ' + res.items.join(','));
    assert.equal(outFiles().length, before + 2);
    return res.items.join(', ');
  });
  await check('打开/文件夹', '结果项的“打开”“所在文件夹”与底部“打开输出文件夹”', async () => {
    const opened = await evalJS(`(() => { const el = document.querySelector('#resultCard .output-list [data-act="open-output"]'); if (!el) return ''; const p = el.dataset.path; el.click(); return p; })()`);
    assert.ok(opened && opened.startsWith(outDir), 'open target=' + opened);
    assert.equal((await waitShell((e) => e.action === 'open' && e.target === opened)).action, 'open');
    const revealed = await evalJS(`(() => { const el = document.querySelector('#resultCard .output-list [data-act="reveal-output"]'); if (!el) return ''; const p = el.dataset.path; el.click(); return p; })()`);
    assert.equal(revealed, opened);
    await waitShell((e) => e.action === 'reveal' && e.target === revealed);
    const folderBtn = await clickSel('#open-out-folder');
    assert.equal(folderBtn, 'ok', '结果卡片应有“打开输出文件夹”按钮');
    await waitShell((e) => e.action === 'open' && e.target === outDir);
    return `open=${path.basename(opened)} reveal=ok folder=ok`;
  });
  await check('图片压缩', '边界：目标不可达 → 写出最小可达结果并明确提示（不报错、不崩溃）', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.noise] });
    await pickFiles();
    await setOpt('targetValue', '1');
    await setOpt('targetUnit', 'KB');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', '目标不可达应写出最小可达结果: ' + JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const it = res.core && Array.isArray(res.core.items) ? res.core.items[0] : null;
    assert.ok(it, 'core.items 应有条目');
    assert.equal(it.unreachable, true, '条目应标记 unreachable');
    assert.ok(Number(it.minBytes) > 0, '条目应给出 minBytes: ' + JSON.stringify(it).slice(0, 200));
    const outPath = res.outputs[0];
    assert.ok(outPath && fs.existsSync(outPath), '应写出最小可达文件: ' + outPath);
    assert.equal(fs.statSync(outPath).size, Number(it.minBytes), '落盘大小应等于 minBytes');
    assert.ok(res.notes.join(' ').includes('最小可达'), '结果应显示“最小可达”提示: ' + res.notes.join(' | '));
    assert.ok(res.text.includes('最小可达'), res.text.slice(0, 300));
    await shot('zh-05-目标不可达最小可达.png');
    return `minBytes=${it.minBytes} out=${path.basename(outPath)} notes=${res.notes.join(' | ').slice(0, 80)}`;
  });
  await check('图片压缩', '边界：目标大小填 0 → 夹紧为最小允许值 1KB 并仍输出（不再报错）', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.imgZh] });
    await pickFiles();
    await setOpt('targetValue', '0');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    const it = res.core && Array.isArray(res.core.items) ? res.core.items[0] : null;
    assert.ok(it, 'core.items 应有条目');
    assert.equal(it.targetBytes, 1024, '0 应被数量输入与核心夹紧为 1KB=1024 字节: ' + JSON.stringify(it).slice(0, 200));
    assert.ok(res.outputs[0] && fs.existsSync(res.outputs[0]), '应写出输出文件');
    return `targetBytes=${it.targetBytes} mode=${it.mode} unreachable=${it.unreachable === true}`;
  });
  await check('图片压缩', '画质模式（只看画质不设目标）可运行并产出', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.noise] });
    await pickFiles();
    await setOpt('targetValue', '1'); // 目标故意设得不可达；画质模式不应受它影响
    await setOpt('qualityMode', true);
    await setOpt('preset', 'clear');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const it = res.core && Array.isArray(res.core.items) ? res.core.items[0] : null;
    assert.ok(it, 'core.items 应有条目');
    assert.equal(it.mode, 'quality', '应为画质模式: ' + JSON.stringify(it).slice(0, 200));
    assert.equal(it.preset, 'clear');
    assert.notEqual(it.unreachable, true, '画质模式不应按目标大小判定不可达');
    const outPath = res.outputs[0];
    assert.ok(outPath && fs.existsSync(outPath), '应产出文件: ' + outPath);
    assert.ok(fs.statSync(outPath).size > 1024, '画质模式输出不应被压缩到 1KB 目标: ' + fs.statSync(outPath).size);
    await shot('zh-05b-图片压缩画质模式.png');
    return `${path.basename(outPath)} ${fs.statSync(outPath).size}B preset=${it.preset}`;
  });
  await check('图片压缩', '边界：损坏图片 → 明确报错且不写入半成品', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.badJpg] });
    await pickFiles();
    await setOpt('targetValue', '40');
    const before = outFiles().length;
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    assert.ok(/损坏|图片|读取|失败/.test(res.text), res.text.slice(0, 200));
    assert.equal(res.items.length, 0, '不应列出输出项');
    assert.equal(outFiles().length, before, '失败不应写入输出文件');
    await shot('zh-06-损坏图片报错.png');
    return res.text.slice(0, 120);
  });

  // ===== G. 图片格式转换 =====
  await check('图片格式转换', 'jpg+png → png（质量 82）', async () => {
    await freshTool('image-convert');
    setPick({ images: [F.imgZh, F.imgEn] });
    const count = await pickFiles();
    await setOpt('format', 'png');
    await setOpt('quality', '82');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    assert.equal(res.items.length, 2);
    assert.ok(res.items.every((n) => /\.png$/i.test(n)), res.items.join(','));
    for (const name of res.items) assert.ok(fs.existsSync(outFile(name)));
    await shot('zh-07-图片格式转换结果.png');
    return `${count} → ${res.items.join(', ')}`;
  });
  await check('图片格式转换', '边界：质量 999 → 夹紧为 100；输出 webp', async () => {
    await freshTool('image-convert');
    setPick({ images: [F.imgZh] });
    await pickFiles();
    await setOpt('format', 'webp');
    await setOpt('quality', '999');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.ok(/\.webp$/i.test(res.items[0]), res.items.join(','));
    assert.ok(fs.existsSync(outFile(res.items[0])));
    const it = res.core && Array.isArray(res.core.items) ? res.core.items[0] : null;
    assert.equal(it && it.quality, 100, '质量应夹紧为 100: ' + JSON.stringify(it).slice(0, 200));
    return `${res.items[0]} quality=${it && it.quality}`;
  });
  await check('图片格式转换', 'AVIF 输出：产出 .avif 文件且魔数为 ftyp/avif', async () => {
    await freshTool('image-convert');
    setPick({ images: [F.imgZh] });
    await pickFiles();
    await setOpt('format', 'avif');
    await setOpt('quality', '82');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const name = res.items[0];
    assert.ok(/\.avif$/i.test(name), res.items.join(','));
    const p = outFile(name);
    assert.ok(fs.existsSync(p), 'missing ' + p);
    const buf = fs.readFileSync(p);
    assert.equal(buf.subarray(4, 8).toString('latin1'), 'ftyp', 'AVIF 魔数 ftyp 不在偏移 4');
    const brand = buf.subarray(8, 12).toString('latin1');
    assert.ok(/^(avif|avis)$/.test(brand), 'AVIF 主品牌应为 avif/avis，实际: ' + brand);
    const meta = await sharp(p).metadata();
    assert.equal(meta.format, 'heif');
    await shot('zh-07b-图片格式转换AVIF.png');
    return `${name} ftyp${brand} ${buf.length}B`;
  });
  await check('图片格式转换', '部分失败：1 好 + 1 坏 → 结果列出失败项并保留成功项', async () => {
    await freshTool('image-convert');
    setPick({ images: [F.badJpg, F.imgZh] });
    await pickFiles();
    await setOpt('format', 'jpeg');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'someFailed', JSON.stringify(res.state));
    assert.equal(res.items.length, 1, '应有 1 个成功项: ' + JSON.stringify(res).slice(0, 300));
    assert.equal(res.fails.length, 1, '应有 1 条失败说明: ' + JSON.stringify(res).slice(0, 300));
    await shot('zh-08-部分失败结果.png');
    return res.fails[0];
  });
  await check('图片格式转换', '全部损坏 / 空文件 → 报错', async () => {
    await freshTool('image-convert');
    setPick({ images: [F.badJpg, F.emptyPng] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    assert.ok(/损坏|图片|失败/.test(res.text), res.text.slice(0, 200));
    return res.text.slice(0, 120);
  });

  // ===== H. 图片转 PDF =====
  await check('图片转 PDF', '2 张图片 → 自定义中文文件名（非法字符替换）', async () => {
    await freshTool('image-to-pdf');
    setPick({ images: [F.imgZh, F.imgEn] });
    await pickFiles();
    await setOpt('filename', '测试 合集:1/2');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.items[0], '测试 合集_1_2.pdf', res.items.join(','));
    assert.equal(await pageCount(outFile('测试 合集_1_2.pdf')), 2);
    await shot('zh-09-图片转PDF结果.png');
    return res.items[0];
  });
  await check('图片转 PDF', '边界：A4 横向 + 页边距 10mm + 默认文件名', async () => {
    await freshTool('image-to-pdf');
    setPick({ images: [F.imgZh, F.imgEn] });
    await pickFiles();
    await setOpt('filename', '');
    await setOpt('pageSize', 'a4');
    await setOpt('orientation', 'landscape');
    await setOpt('marginMm', '10');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.ok(/^图片合集(-\d+)?\.pdf$/.test(res.items[0]), res.items.join(','));
    const file = outFile(res.items[0]);
    assert.equal(await pageCount(file), 2);
    const [w, h] = await pageSize(file);
    assert.ok(w > h && Math.abs(w - 842) <= 1 && Math.abs(h - 595) <= 1, `A4 landscape 期望 842x595 实际 ${w}x${h}`);
    return `${res.items[0]} ${w}x${h}`;
  });
  await check('图片转 PDF', '错误：损坏图片 / 空文件', async () => {
    await freshTool('image-to-pdf');
    setPick({ images: [F.badJpg, F.emptyPng] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    return res.text.slice(0, 120);
  });

  // ===== I. PDF 合并 =====
  await check('PDF 合并', '2 个 PDF → 默认文件名，页数 2+4=6', async () => {
    await freshTool('pdf-merge');
    setPick({ pdfs: [F.pdfContract, F.pdfManual] });
    const count = await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.ok(/^合并文档(-\d+)?\.pdf$/.test(res.items[0]), res.items.join(','));
    assert.equal(await pageCount(outFile(res.items[0])), 6);
    await shot('zh-10-PDF合并结果.png');
    return `${res.items[0]} ${count}`;
  });
  await check('PDF 合并', '自定义文件名（含 / 与空格）', async () => {
    await freshTool('pdf-merge');
    setPick({ pdfs: [F.pdfManual, F.pdfContract] });
    await pickFiles();
    await setOpt('filename', '合集 合同/2026');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.ok(/^合集 合同_2026(-\d+)?\.pdf$/.test(res.items[0]), res.items.join(','));
    assert.equal(await pageCount(outFile(res.items[0])), 6);
    return res.items[0];
  });
  await check('PDF 合并', '错误：加密 PDF 被拒绝并提示', async () => {
    await freshTool('pdf-merge');
    setPick({ pdfs: [F.pdfEnc, F.pdfContract] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    assert.ok(/加密|密码/.test(res.text), res.text.slice(0, 200));
    await shot('zh-11-加密PDF报错.png');
    return res.text.slice(0, 100);
  });
  await check('PDF 合并', '错误：损坏 PDF / 空文件', async () => {
    await freshTool('pdf-merge');
    setPick({ pdfs: [F.badPdf, F.pdfContract] });
    await pickFiles();
    const r1 = await runAndRead();
    assert.equal(r1.kind, 'error', JSON.stringify(r1).slice(0, 300));
    await freshTool('pdf-merge');
    setPick({ pdfs: [F.emptyPdf, F.pdfContract] });
    await pickFiles();
    const r2 = await runAndRead();
    assert.equal(r2.kind, 'error', JSON.stringify(r2).slice(0, 300));
    return `损坏: ${r1.text.slice(0, 50)} | 空: ${r2.text.slice(0, 50)}`;
  });

  // ===== J. PDF 拆分 =====
  await check('PDF 拆分', '每 1 页一个文件（默认 each）→ 4 个文件', async () => {
    await freshTool('pdf-split');
    setPick({ pdfs: [F.pdfManual] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.items.length, 4, res.items.join(','));
    for (let i = 1; i <= 4; i += 1) { const n = `手册 2026-p${i}.pdf`; assert.ok(fs.existsSync(outFile(n)), 'missing ' + n); assert.equal(await pageCount(outFile(n)), 1); }
    await shot('zh-12-PDF拆分结果.png');
    return res.items.join(', ');
  });
  await check('PDF 拆分', '每 2 页一个文件 → 2 个文件（2 页 + 2 页）', async () => {
    await setOpt('mode', 'every');
    await setOpt('every', '2');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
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
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.items.length, 2, res.items.join(','));
    const created = res.items.map((n) => outFile(n));
    assert.equal(await pageCount(created[0]), 2);
    assert.equal(await pageCount(created[1]), 1);
    return res.items.join(', ');
  });
  await check('PDF 拆分', '边界：越界页码范围 9 → 报错（中英文按错误码本地化）', async () => {
    await setOpt('mode', 'ranges');
    await setOpt('ranges', '9');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    assert.ok(/页|范围/.test(res.text), res.text.slice(0, 200));
    return res.text.slice(0, 100);
  });
  await check('PDF 拆分', '边界：非数字范围 abc → 报错', async () => {
    await setOpt('ranges', 'abc');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    assert.ok(res.text.length > 0);
    return res.text.slice(0, 100);
  });
  await check('PDF 拆分', '错误：加密 PDF', async () => {
    await freshTool('pdf-split');
    setPick({ pdfs: [F.pdfEnc] });
    await pickFiles();
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    assert.ok(/加密|密码/.test(res.text), res.text.slice(0, 200));
    return res.text.slice(0, 100);
  });

  // ===== K. PDF 转图片 =====
  await check('PDF 转图片', '手册 → jpg / 72dpi / 第 1-2 页 → 2 张 300x400 图片', async () => {
    await freshTool('pdf-to-images');
    setPick({ pdfs: [F.pdfManual] });
    const count = await pickFiles();
    await setOpt('format', 'jpeg');
    await setOpt('dpi', '72');
    await setOpt('ranges', '1-2');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const imgRows = res.items.filter((n) => /^page-\d+\./.test(n));
    assert.equal(imgRows.length, 2, res.items.join(','));
    assert.deepEqual(imgRows, ['page-001.jpg', 'page-002.jpg']);
    const folder = res.core && res.core.folder ? res.core.folder : path.join(outDir, '手册 2026-images');
    assert.equal(path.basename(folder), '手册 2026-images');
    for (const n of ['page-001.jpg', 'page-002.jpg']) { assert.ok(fs.existsSync(path.join(folder, n)), 'missing ' + n); const [w, h] = await imgSize(path.join(folder, n)); assert.ok(Math.abs(w - 300) <= 1 && Math.abs(h - 400) <= 1, `${n} ${w}x${h}`); }
    await shot('zh-13-PDF转图片结果.png');
    return `${res.items.join(', ')} folder=${path.basename(folder)} ${count}`;
  });
  await check('PDF 转图片', '边界：最高档 300 DPI（下拉上限；9999 夹紧由核心测试覆盖）', async () => {
    await freshTool('pdf-to-images');
    setPick({ pdfs: [F.pdfManual] });
    await pickFiles();
    await setOpt('format', 'png');
    await setOpt('dpi', '300');
    await setOpt('ranges', '1');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    const folder = path.join(outDir, '手册 2026-images-2');
    assert.ok(fs.existsSync(folder), 'folder missing: ' + fs.readdirSync(outDir).join('|'));
    const [w, h] = await imgSize(path.join(folder, 'page-001.png'));
    assert.ok(Math.abs(w - 1250) <= 2 && Math.abs(h - 1667) <= 2, `300dpi 期望 ~1250x1667 实际 ${w}x${h}`);
    return `${w}x${h}`;
  });
  await check('PDF 转图片', 'WebP + 600 DPI：产出 .webp 且首图像素尺寸符合（300×400pt → 2500×3334）', async () => {
    await freshTool('pdf-to-images');
    setPick({ pdfs: [F.pdfManual] });
    await pickFiles();
    await setOpt('format', 'webp');
    await setOpt('dpi', '600');
    await setOpt('ranges', '1');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const out = res.outputs[0];
    assert.ok(out && /\.webp$/i.test(out), '应产出 .webp: ' + out);
    assert.ok(fs.existsSync(out), 'missing ' + out);
    const meta = await sharp(out).metadata();
    assert.equal(meta.format, 'webp');
    const expectW = Math.round(F.pdfManual ? 300 * 600 / 72 : 0);
    const expectH = Math.round(400 * 600 / 72);
    assert.ok(Math.abs(meta.width - expectW) <= 1, `600dpi 宽期望 ${expectW} 实际 ${meta.width}`);
    assert.ok(Math.abs(meta.height - expectH) <= 1, `600dpi 高期望 ${expectH} 实际 ${meta.height}`);
    assert.equal(res.core && res.core.dpi, 600);
    await shot('zh-13b-PDF转图片WebP600.png');
    return `${path.basename(out)} ${meta.width}x${meta.height} webp dpi=${res.core && res.core.dpi}`;
  });
  await check('PDF 转图片', '错误：加密 PDF / 损坏 PDF', async () => {
    await freshTool('pdf-to-images');
    setPick({ pdfs: [F.pdfEnc] });
    await pickFiles();
    const r1 = await runAndRead();
    assert.equal(r1.kind, 'error', JSON.stringify(r1).slice(0, 300));
    assert.ok(/加密|密码/.test(r1.text), r1.text.slice(0, 200));
    await freshTool('pdf-to-images');
    setPick({ pdfs: [F.badPdf] });
    await pickFiles();
    const r2 = await runAndRead();
    assert.equal(r2.kind, 'error', JSON.stringify(r2).slice(0, 300));
    return `加密: ${r1.text.slice(0, 60)} | 损坏: ${r2.text.slice(0, 60)}`;
  });

  // ===== L. 压缩 PDF =====
  await check('压缩 PDF', '四种压缩强度：输出有效 PDF 且体积不大于原文件', async () => {
    const origSize = fs.statSync(F.pdfScan).size;
    const info = [];
    for (const preset of ['light', 'balanced', 'small', 'strong']) {
      await freshTool('pdf-compress');
      setPick({ pdfs: [F.pdfScan] });
      await pickFiles();
      await setOpt('preset', preset);
      const res = await runAndRead();
      assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
      const name = res.items[0];
      assert.ok(new RegExp(`^扫描件 合同-compressed(-\\d+)?\\.pdf$`).test(name), name);
      const file = outFile(name);
      const size = fs.statSync(file).size;
      assert.ok(size <= origSize, `${preset}: ${size} > ${origSize}`);
      assert.ok(await pageCount(file) >= 1);
      info.push(`${preset}=${(size / 1024).toFixed(0)}KB`);
      if (preset === 'balanced') await shot('zh-14-压缩PDF结果.png');
      await sleep(80);
    }
    return `原 ${(origSize / 1024).toFixed(0)}KB → ${info.join(', ')}`;
  });
  await check('压缩 PDF', '错误：损坏 PDF / 空文件 / 加密 PDF', async () => {
    const out = [];
    for (const [label, file] of [['损坏', F.badPdf], ['空', F.emptyPdf], ['加密', F.pdfEnc]]) {
      await freshTool('pdf-compress');
      setPick({ pdfs: [file] });
      await pickFiles();
      const res = await runAndRead();
      assert.equal(res.kind, 'error', `${label}: ${JSON.stringify(res).slice(0, 300)}`);
      assert.ok(/PDF|损坏|加密|密码|页/.test(res.text), `${label}: ${res.text.slice(0, 160)}`);
      out.push(`${label}: ${res.text.slice(0, 32)}`);
    }
    return out.join(' | ');
  });

  // ===== M. 批量上限 1000 =====
  await check('批量上限', '选择含 1001 张图片的文件夹 → 明确提示分批，且不加入任何文件', async () => {
    await freshTool('image-compress');
    await evalJS(`(() => { const t = document.querySelector('#toast'); if (t) { t.hidden = true; t.textContent = ''; } return true; })()`);
    setPick({ folder: manyDir });
    const r = await clickSel('#pick-folder-btn');
    assert.equal(r, 'ok', '添加文件夹按钮不可用');
    await waitFor(`!document.querySelector('#toast').hidden && /太多|分批|1000/.test(document.querySelector('#toast').textContent)`, 20000);
    const text = await textOf('#toast');
    assert.ok(/太多|分批/.test(text), '提示应说明文件太多需分批: ' + text);
    assert.equal(await appState(`s.tool.files.length`), 0, '超限时不应静默加入部分文件');
    assert.equal(await evalJS(`document.querySelectorAll('#tool-files .file-row').length`), 0);
    await shot('zh-15-超过批量上限1000提示.png');
    return text;
  });
  await check('批量上限', '超限后仍可重新选择少量文件继续使用', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.imgZh] });
    const count = await pickFiles();
    await setOpt('targetValue', '40');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    return `count=${count} out=${res.items[0]}`;
  });

  // ===== N. 全部工具 / 切换工具 / 新建任务 / 搜索统一 =====
  await check('新建任务', '侧栏「新建任务」回工作台；全部工具页 57 个工具、6 个分类筛选', async () => {
    await clickSel('#nav-new-task');
    await waitFor(`window.ZJApp.state.route.name === 'workbench' && !!document.querySelector('#homeDropzone')`, 6000);
    const homeCards = await evalJS(`document.querySelectorAll('#tool-grid .tool-card').length`);
    assert.equal(homeCards, 57);
    await clickSel('#nav-tools');
    await waitFor(`window.ZJApp.state.route.name === 'tools' && !!document.querySelector('#toolsBody')`, 6000);
    const info = await evalJS(`({ cards: document.querySelectorAll('#toolsBody .tool-card').length, chips: document.querySelectorAll('#tools-cats .chip').length, count: (document.querySelector('#toolsCount') || {}).textContent || '' })`);
    assert.equal(info.cards, 57, '全部工具页应有 57 个工具');
    assert.equal(info.chips, 7, '分类筛选应为 全部 + 6 分类');
    assert.ok(/57/.test(info.count), info.count);
    await clickSel('#tools-cats [data-testid="cat-filter-pdf"]');
    await waitFor(`document.querySelectorAll('#toolsBody .tool-card').length === 22`, 5000);
    await clickSel('#tools-cats [data-cat="all"]');
    await waitFor(`document.querySelectorAll('#toolsBody .tool-card').length === 57`, 5000);
    assert.ok(await visible('#nav-history'), '左侧历史入口应常驻可见');
    await shot('zh-15b-全部工具页.png');
    return `home=${homeCards} tools=57 chips=${info.chips} pdfCat=22`;
  });
  await check('切换工具', '工具页「返回」回全部工具，可直接换类型；侧栏导航常驻', async () => {
    await clickSel('.tool-card[data-id="pdf-merge"]');
    await waitFor(`(document.querySelector('[data-testid="tool-page"]') || { dataset: {} }).dataset.tool === 'pdf-merge' && document.querySelector('#toolTitle').textContent.includes('合并 PDF')`, 6000);
    assert.ok(await visible('#nav-history'), '工具页左侧历史入口应可见');
    assert.equal(await clickSel('.tool-head .back-btn'), 'ok', '工具页应有返回全部工具的按钮');
    await waitFor(`window.ZJApp.state.route.name === 'tools' && !!document.querySelector('[data-testid="tools-page"]')`, 6000);
    await clickSel('.tool-card[data-id="image-compress"]');
    await waitFor(`(document.querySelector('[data-testid="tool-page"]') || { dataset: {} }).dataset.tool === 'image-compress' && document.querySelector('#toolTitle').textContent.includes('压缩图片')`, 6000);
    return `picker-back → ${await textOf('#toolTitle')}`;
  });
  await check('工具页', '下拉选项标签本地化（不是 none/keep 等原始值）', async () => {
    await freshTool('pdf-split');
    const zhMode = await evalJS(`[...document.querySelectorAll('#opt-pdf-split-mode option')].map((o) => o.textContent.trim())`);
    assert.deepEqual(zhMode, ['每页一个文件', '每 N 页一个', '按页码范围', '按书签拆分'], '中文下拉标签: ' + zhMode.join(' | '));
    await freshTool('pdf-compress');
    const zhPreset = await evalJS(`[...document.querySelectorAll('#opt-pdf-compress-preset option')].map((o) => o.textContent.trim())`);
    assert.deepEqual(zhPreset, ['更清晰', '均衡（推荐）', '更小', '强压缩'], '压缩档位中文标签: ' + zhPreset.join(' | '));
    return `mode=${zhMode.join('/')} preset=${zhPreset.join('/')}`;
  });
  await check('搜索统一', '工具页搜索与 ⌘K 对「转 PDF / 改名 / 表格」结果一致且合理', async () => {
    await gotoWorkbench();
    await clickSel('#nav-tools');
    await waitFor(`window.ZJApp.state.route.name === 'tools' && !!document.querySelector('#tools-q')`, 6000);
    const queries = ['转 PDF', '改名', '表格'];
    const report = [];
    for (const q of queries) {
      await evalJS(`(() => { const el = document.querySelector('#tools-q'); el.value = ${JSON.stringify(q)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(120);
      const pageIds = await evalJS(`[...document.querySelectorAll('#toolsBody .tool-card')].map((e) => e.dataset.id).sort()`);
      const pageCount2 = await textOf('#toolsCount');
      // 打开 ⌘K（顶栏搜索按钮），输入同一查询
      await clickSel('#topSearch');
      await waitFor(`!document.querySelector('#palette').hidden && !!document.querySelector('#palette-input')`, 5000);
      await evalJS(`(() => { const el = document.querySelector('#palette-input'); el.value = ${JSON.stringify(q)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(120);
      const palIds = await evalJS(`[...document.querySelectorAll('#paletteList .palette-item')].map((e) => e.getAttribute('data-testid') || '').filter((v) => !v.startsWith('palette-item-cmd:')).map((v) => v.replace('palette-item-', '')).sort()`);
      assert.deepEqual(palIds, pageIds, `${q}: 工具页与 ⌘K 结果应一致（page=${pageIds.join(',')} / palette=${palIds.join(',')}）`);
      assert.equal(new Set(palIds).size, palIds.length, `${q}: ⌘K 结果不应有重复`);
      assert.ok(pageCount2.includes(String(pageIds.length)), `计数徽标应等于结果数: ${pageCount2} vs ${pageIds.length}`);
      if (q === '转 PDF') {
        assert.ok(pageIds.includes('image-to-pdf') && pageIds.includes('office-to-pdf'), '转 PDF 应命中图片转 PDF / Office 转 PDF: ' + pageIds.join(','));
        assert.ok(!pageIds.includes('pdf-to-word') && !pageIds.includes('pdf-to-images'), '转 PDF 不应命中 PDF 转 Word / PDF 转图片: ' + pageIds.join(','));
      } else if (q === '改名') {
        assert.deepEqual(pageIds, ['batch-rename'], '改名应只命中批量重命名: ' + pageIds.join(','));
      } else if (q === '表格') {
        assert.ok(['pdf-to-excel', 'ocr-table', 'table-convert'].every((id) => pageIds.includes(id)), '表格应命中 PDF 转 Excel / 表格识别 / 表格转换: ' + pageIds.join(','));
        // 2026-12-30：PDF 转 Word/Markdown、Office 转文本、表单批量填写都新增了表格能力，命中“表格”属合理；Excel 压缩仍不应被误命中。
        assert.ok(!pageIds.includes('xlsx-compress'), '表格不应命中 Excel 压缩: ' + pageIds.join(','));
      }
      report.push(`${q}→${pageIds.length}`);
      await clickSel('#paletteClose');
      await waitFor(`document.querySelector('#palette').hidden`, 4000);
      await sleep(80);
    }
    await evalJS(`(() => { const el = document.querySelector('#tools-q'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(80);
    return report.join(' | ');
  });
  await check('搜索统一', '⌘K 空查询与清空后无重复项（57 工具 + 5 快捷入口，各出现一次）', async () => {
    // 键盘 ⌘K 打开
    await evalJS(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`);
    await waitFor(`!document.querySelector('#palette').hidden && !!document.querySelector('#palette-input')`, 5000);
    const readPal = () => evalJS(`(() => { const items = [...document.querySelectorAll('#paletteList .palette-item')]; const tools = items.map((e) => e.getAttribute('data-testid') || '').filter((v) => !v.startsWith('palette-item-cmd:')).map((v) => v.replace('palette-item-', '')); return { total: items.length, tools, cmds: items.length - tools.length }; })()`);
    const empty = await readPal();
    assert.equal(empty.tools.length, 57, '空查询应列出全部 57 个工具: ' + empty.tools.length);
    assert.equal(new Set(empty.tools).size, 57, '空查询工具不应重复');
    assert.equal(empty.total, 62, '空查询 = 57 工具 + 5 快捷入口，实际 ' + empty.total);
    await evalJS(`(() => { const el = document.querySelector('#palette-input'); el.value = '改名'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(120);
    const typed = await readPal();
    assert.deepEqual(typed.tools, ['batch-rename'], '输入改名应只命中批量重命名: ' + typed.tools.join(','));
    await evalJS(`(() => { const el = document.querySelector('#palette-input'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await sleep(120);
    const cleared = await readPal();
    assert.equal(cleared.tools.length, 57, '清空后应回到 57 个工具: ' + cleared.tools.length);
    assert.equal(new Set(cleared.tools).size, 57, '清空后工具不应重复');
    assert.equal(cleared.total, 62, '清空后总数应回到 62，实际 ' + cleared.total);
    await shot('zh-16a-搜索面板空查询.png');
    await evalJS(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`document.querySelector('#palette').hidden`, 4000);
    return `empty=${empty.total}/${new Set(empty.tools).size} typed=${typed.tools.join(',')} cleared=${cleared.total}/${new Set(cleared.tools).size}`;
  });

  // ===== O. 历史任务 =====
  await check('历史任务', '左侧常驻历史：列出刚才的处理记录并截图', async () => {
    await clickSel('#nav-history');
    await waitFor(`window.ZJApp.state.route.name === 'history' && !!document.querySelector('#historyGroups')`, 6000);
    await sleep(250);
    const count = await evalJS(`document.querySelectorAll('#historyGroups .hist-item').length`);
    assert.ok(count >= 10, '历史条数过少: ' + count);
    const groups = await evalJS(`document.querySelectorAll('#historyGroups .hist-group').length`);
    assert.ok(groups >= 1, '历史应按时间分组');
    const first = await textOf('#historyGroups .hist-item');
    await shot('zh-16-历史任务左侧列表.png');
    return `count=${count} groups=${groups} first=${first.replace(/\s+/g, ' ').slice(0, 60)}`;
  });
  await check('历史任务', '点击历史项打开详情弹窗：打开结果 / 所在文件夹（open-path）', async () => {
    const before = readShell().length;
    await evalJS(`document.querySelector('#historyGroups .hist-item').click()`);
    await waitFor(`!!document.querySelector('#modalRoot .modal') && !!document.querySelector('#modalTitle')`, 5000);
    assert.equal(await textOf('#modalTitle'), '任务详情');
    // 输出行里同时有“打开”和“所在文件夹”，两者应指向同一个输出文件。
    const row = await evalJS(`(() => {
      const btn = document.querySelector('.hist-detail .output-row [data-act="open-output"]');
      if (!btn) return null;
      const rowEl = btn.closest('.output-row');
      const rev = rowEl.querySelector('[data-act="reveal-output"]');
      if (!rev) return null;
      const r = { open: btn.dataset.path, reveal: rev.dataset.path };
      btn.click();
      return r;
    })()`);
    assert.ok(row && row.open && row.open.startsWith(outDir), '历史详情打开的目标应在输出目录: ' + JSON.stringify(row));
    const e1 = await waitShell((e) => e.action === 'open' && e.target === row.open);
    assert.equal(row.reveal, row.open, '同一输出行的“打开”与“所在文件夹”应指向同一文件');
    await evalJS(`(() => { const btn = document.querySelector('.hist-detail .output-row [data-act="open-output"]'); if (!btn) return false; const rev = btn.closest('.output-row').querySelector('[data-act="reveal-output"]'); rev.click(); return true; })()`);
    await waitShell((e) => e.action === 'reveal' && e.target === row.open);
    assert.ok(readShell().length > before);
    await shot('zh-16b-历史任务详情.png');
    await clickSel('#history-close');
    await waitFor(`!document.querySelector('#modalRoot .modal')`, 4000);
    return `open=${path.basename(e1.target)} reveal=${path.basename(row.reveal)}`;
  });
  await check('历史任务', '“照这次的设置再做一次”：恢复文件与参数到工具页', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.imgZh, F.imgEn] });
    await pickFiles();
    await setOpt('targetValue', '55');
    await setOpt('outFormat', 'png');
    const r = await runAndRead();
    assert.equal(r.kind, 'result', JSON.stringify(r).slice(0, 300));
    const hid = await appState(`s.history[0] && s.history[0].id`);
    assert.ok(hid, '历史里应有刚完成的记录');
    await clickSel('#nav-history');
    await waitFor(`window.ZJApp.state.route.name === 'history' && !!document.querySelector('#historyGroups .hist-item')`, 6000);
    await sleep(200);
    await clickSel(`#historyGroups .hist-item[data-id="${hid}"]`);
    await waitFor(`!!document.querySelector('#modalRoot .modal') && !!document.querySelector('#history-again')`, 5000);
    await clickSel('#history-again');
    await waitFor(`window.ZJApp.state.route.name === 'tool' && window.ZJApp.state.tool.id === 'image-compress' && window.ZJApp.state.tool.files.length === 2 && (document.querySelector('[data-testid="tool-page"]') || { dataset: {} }).dataset.tool === 'image-compress' && document.querySelectorAll('#tool-files .file-row').length === 2`, 8000);
    await sleep(180);
    const after = await appState(`({ files: [...s.tool.files], target: s.tool.options.targetValue, format: s.tool.options.outFormat, result: !!s.tool.result, uiTarget: (document.querySelector('#opt-image-compress-targetValue') || {}).value, uiFormat: (document.querySelector('#opt-image-compress-outFormat') || {}).value, rows: document.querySelectorAll('#tool-files .file-row').length })`);
    assert.deepEqual(after.files, [F.imgZh, F.imgEn]);
    assert.equal(after.target, 55, JSON.stringify(after));
    assert.equal(after.format, 'png', JSON.stringify(after));
    assert.equal(after.uiTarget, '55');
    assert.equal(after.uiFormat, 'png');
    assert.equal(after.rows, 2);
    assert.equal(after.result, false, '再次处理应进入新的待处理状态，不沿用旧结果');
    await shot('zh-16c-历史再次处理.png');
    return `files=2 target=${after.target} outFormat=${after.format} rows=${after.rows}`;
  });
  await check('历史任务', '历史“再次处理”文件缺失时给出提示（不静默用旧路径）', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.missingImg] });
    await pickFiles();
    await setOpt('targetValue', '40');
    const r = await runAndRead();
    assert.equal(r.kind, 'result', JSON.stringify(r).slice(0, 300));
    const hid = await appState(`s.history[0] && s.history[0].id`);
    assert.ok(hid);
    fs.rmSync(F.missingImg, { force: true }); // 模拟文件被移走/删除
    await clickSel('#nav-history');
    await waitFor(`window.ZJApp.state.route.name === 'history' && !!document.querySelector('#historyGroups .hist-item')`, 6000);
    await sleep(200);
    await clickSel(`#historyGroups .hist-item[data-id="${hid}"]`);
    await waitFor(`!!document.querySelector('#modalRoot .modal') && !!document.querySelector('#history-again')`, 5000);
    await clickSel('#history-again');
    await waitFor(`(document.querySelector('#modalTitle') || {}).textContent === '有文件找不到了'`, 8000);
    const body = await textOf('#modalRoot .modal-body');
    assert.ok(body.includes('待删 图片.png'), '提示里应列出缺失文件名: ' + body.slice(0, 200));
    assert.ok(/移动或删除/.test(body), body.slice(0, 200));
    assert.equal(await appState(`s.route.name`), 'history', '缺失时不应给工具页填入不存在的路径');
    await shot('zh-16d-历史文件缺失提示.png');
    await clickSel('#history-missing-continue');
    await waitFor(`!document.querySelector('#modalRoot .modal')`, 4000);
    return body.replace(/\s+/g, ' ').slice(0, 100);
  });

  // ===== P. 1.2.0 关键路径 =====
  await check('草稿', '选文件+改选项后切换工具再切回：文件与选项仍在（内存草稿）', async () => {
    await freshTool('image-compress');
    setPick({ images: [F.imgZh, F.imgEn] });
    await pickFiles();
    await setOpt('targetValue', '55');
    await setOpt('outFormat', 'png');
    await setOpt('allowResize', false);
    await sleep(600); // 等 400ms 防抖把草稿落到 localStorage
    const before = await appState(`({ files: [...s.tool.files], opts: JSON.parse(JSON.stringify(s.tool.options)) })`);
    await switchTool('pdf-merge');
    await switchTool('image-compress');
    await sleep(180);
    const after = await evalJS(`(() => {
      const s = window.ZJApp.state; const toast = document.querySelector('#toast');
      return {
        files: [...s.tool.files], opts: JSON.parse(JSON.stringify(s.tool.options)),
        uiTarget: (document.querySelector('#opt-image-compress-targetValue') || {}).value,
        uiFormat: (document.querySelector('#opt-image-compress-outFormat') || {}).value,
        rows: document.querySelectorAll('#tool-files .file-row').length,
        toast: toast && !toast.hidden ? toast.innerText : '',
      };
    })()`);
    assert.deepEqual(after.files, before.files, '切回后文件应仍在');
    assert.equal(after.opts.targetValue, 55, JSON.stringify(after.opts));
    assert.equal(after.opts.outFormat, 'png');
    assert.equal(after.opts.allowResize, false);
    assert.equal(after.uiTarget, '55');
    assert.equal(after.uiFormat, 'png');
    assert.equal(after.rows, 2, '切回后文件列表应有 2 行');
    assert.ok(/恢复/.test(after.toast), '应提示草稿已恢复: ' + after.toast);
    const ls = await evalJS(`JSON.parse(localStorage.getItem('zj.toolDrafts.v1') || '{}')`);
    assert.ok(ls['image-compress'] && Array.isArray(ls['image-compress'].files) && ls['image-compress'].files.length === 2, 'localStorage 草稿应含 2 个文件');
    assert.equal(ls['image-compress'].options.targetValue, 55);
    return `files=${after.rows} target=${after.uiTarget} outFormat=${after.uiFormat} allowResize=${after.opts.allowResize}`;
  });
  await check('草稿', '重启后仍在（本机 localStorage 24h 草稿恢复）', async () => {
    await closeApp();
    await launch();
    await switchTool('image-compress');
    await sleep(250);
    const after = await evalJS(`(() => {
      const s = window.ZJApp.state; const toast = document.querySelector('#toast');
      return {
        files: [...s.tool.files], target: s.tool.options.targetValue, format: s.tool.options.outFormat, allowResize: s.tool.options.allowResize,
        rows: document.querySelectorAll('#tool-files .file-row').length,
        uiTarget: (document.querySelector('#opt-image-compress-targetValue') || {}).value,
        toast: toast && !toast.hidden ? toast.innerText : '',
      };
    })()`);
    assert.deepEqual(after.files, [F.imgZh, F.imgEn], '重启后文件应恢复');
    assert.equal(after.target, 55, JSON.stringify(after));
    assert.equal(after.format, 'png');
    assert.equal(after.allowResize, false);
    assert.equal(after.rows, 2);
    assert.equal(after.uiTarget, '55');
    assert.ok(/恢复/.test(after.toast), '重启后应提示草稿已恢复: ' + after.toast);
    return `files=${after.rows} target=${after.uiTarget} format=${after.format} toast=${after.toast.slice(0, 24)}`;
  });

  await check('拼接图片', 'WebP 输出成功（不再报 INVALID_FORMAT）', async () => {
    await freshTool('image-stitch');
    setPick({ images: [F.imgZh, F.imgEn, F.noise] });
    await pickFiles();
    await setOpt('format', 'webp');
    await setOpt('filename', '拼接 WebP');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const p = res.outputs[0];
    assert.ok(p && /\.webp$/i.test(p), '应输出 .webp: ' + p);
    assert.ok(fs.existsSync(p), 'missing ' + p);
    assert.equal((await sharp(p).metadata()).format, 'webp');
    return `${path.basename(p)} ${fs.statSync(p).size}B`;
  });
  await check('拼接图片', '网格模式 cols=2：画布 1800×1200、3 张图各占一格', async () => {
    await freshTool('image-stitch');
    setPick({ images: [F.imgZh, F.imgEn, F.noise] });
    await pickFiles();
    await setOpt('mode', 'grid');
    await setOpt('cols', '2');
    await setOpt('rows', '0');
    await setOpt('gap', '0');
    await setOpt('format', 'png');
    await setOpt('filename', '网格 拼接');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const core = res.core || {};
    assert.equal(core.cols, 2, JSON.stringify(core).slice(0, 200));
    assert.equal(core.rows, 2);
    assert.equal(core.count, 3);
    assert.equal(core.cellWidth, 900);
    assert.equal(core.cellHeight, 600);
    const p = res.outputs[0];
    assert.ok(p && /\.png$/i.test(p), p);
    const [w, h] = await imgSize(p);
    assert.equal(w, 1800, '画布宽');
    assert.equal(h, 1200, '画布高');
    assert.equal(w, core.width);
    assert.equal(h, core.height);
    await shot('zh-16e-拼接图片网格.png');
    return `cols=${core.cols} rows=${core.rows} canvas=${w}x${h} images=${core.count}`;
  });

  await check('新工具 · 文件校验', '1 个文件 + 期望值：正确=matched、错误=mismatched，报告落盘', async () => {
    const good = crypto.createHash('sha256').update(fs.readFileSync(F.imgEn)).digest('hex');
    await freshTool('file-checksum');
    setPick({ any: [F.imgEn] });
    await pickFiles();
    await setOpt('expected', good);
    const r1 = await runAndRead();
    assert.equal(r1.kind, 'result', JSON.stringify(r1).slice(0, 400));
    assert.equal(r1.state, 'success');
    assert.equal(r1.core && r1.core.matched, 1, JSON.stringify(r1.core).slice(0, 300));
    assert.equal(r1.core.items[0].status, 'matched');
    assert.equal(r1.core.items[0].hash, good);
    const report1 = r1.outputs.find((p) => /校验报告.*\.txt$/.test(p));
    assert.ok(report1 && fs.existsSync(report1), '应写出校验报告: ' + r1.outputs.join(','));
    const repText = fs.readFileSync(report1, 'utf8');
    assert.ok(repText.includes(good) && repText.includes('matched'), '报告应含哈希与 matched 状态');
    assert.ok(r1.notes.join(' ').includes('matched 1'), '结果备注应显示 matched 1: ' + r1.notes.join(' | '));
    await freshTool('file-checksum');
    setPick({ any: [F.imgEn] });
    await pickFiles();
    await setOpt('expected', '0'.repeat(64));
    const r2 = await runAndRead();
    assert.equal(r2.kind, 'result', JSON.stringify(r2).slice(0, 400));
    assert.equal(r2.core.mismatched, 1, JSON.stringify(r2.core).slice(0, 300));
    assert.equal(r2.core.items[0].status, 'mismatched');
    assert.ok(r2.notes.join(' ').includes('mismatched 1'), '结果备注应显示 mismatched 1: ' + r2.notes.join(' | '));
    await shot('zh-17-文件校验.png');
    return `matched=${r1.core.matched} hash=${good.slice(0, 12)}… | mismatched=${r2.core.mismatched} report=${path.basename(report1)}`;
  });
  await check('新工具 · 表格转换', 'xlsx→csv 内容正确；csv→xlsx 回读一致', async () => {
    await freshTool('table-convert');
    setPick({ tables: [F.xlsx] });
    await pickFiles();
    await setOpt('to', 'csv');
    const r1 = await runAndRead();
    assert.equal(r1.kind, 'result', JSON.stringify(r1).slice(0, 400));
    assert.equal(r1.state, 'success');
    assert.ok(/\.csv$/i.test(r1.outputs[0] || ''), r1.outputs.join(','));
    const csv = fs.readFileSync(r1.outputs[0], 'utf8');
    assert.ok(csv.includes('姓名,分数\r\n张三,95\r\n李四,88'), '导出的 CSV 内容不对: ' + JSON.stringify(csv.slice(0, 80)));
    await freshTool('table-convert');
    setPick({ tables: [F.csv] });
    await pickFiles();
    await setOpt('to', 'xlsx');
    const r2 = await runAndRead();
    assert.equal(r2.kind, 'result', JSON.stringify(r2).slice(0, 400));
    assert.ok(/\.xlsx$/i.test(r2.outputs[0] || ''), r2.outputs.join(','));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(r2.outputs[0]);
    const ws = wb.worksheets[0];
    assert.equal(ws.getRow(1).getCell(1).text, '姓名');
    assert.equal(ws.getRow(1).getCell(2).text, '分数');
    assert.equal(ws.getRow(2).getCell(1).text, '张三');
    assert.equal(ws.getRow(2).getCell(2).text, '95');
    assert.equal(ws.getRow(3).getCell(2).text, '88');
    await shot('zh-18-表格转换.png');
    return `${path.basename(r1.outputs[0])} → ${path.basename(r2.outputs[0])} rows=3`;
  });
  await check('新工具 · PDF 体检', '含文字+空白页的 PDF 体检出报告（只读，不改原文件）', async () => {
    const srcBefore = fs.readFileSync(F.inspectPdf);
    await freshTool('pdf-inspect');
    setPick({ pdfs: [F.inspectPdf] });
    await pickFiles();
    await setOpt('report', 'json');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const out = res.outputs[0];
    assert.ok(out && /\.report\.json$/i.test(out), '应写出 .report.json: ' + out);
    assert.ok(fs.existsSync(out));
    const rep = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(rep.summary.pages, 2, JSON.stringify(rep.summary).slice(0, 200));
    assert.ok(Array.isArray(rep.summary.blankPages) && rep.summary.blankPages.includes(2), '应识别出第 2 页空白页: ' + JSON.stringify(rep.summary.blankPages));
    assert.equal(rep.summary.readable, true);
    assert.ok(res.notes.join(' ').includes('PDF 体检'), res.notes.join(' | ').slice(0, 160));
    assert.ok(fs.readFileSync(F.inspectPdf).equals(srcBefore), 'PDF 体检不应修改原文件');
    await shot('zh-19-PDF体检.png');
    return `${path.basename(out)} pages=${rep.summary.pages} blank=${JSON.stringify(rep.summary.blankPages)}`;
  });
  await check('新工具 · 证件照排版', '1 张图 / 一寸 / 并列排版：单张 295×413 + 排版图 1200×1800', async () => {
    await freshTool('image-idphoto');
    setPick({ images: [F.imgZh] });
    await pickFiles();
    await setOpt('spec', '1inch');
    await setOpt('dpi', '300');
    await setOpt('layout', 'photo6');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const it = res.core && res.core.items ? res.core.items[0] : null;
    assert.ok(it, 'core.items 应有条目');
    assert.equal(it.width, 295, '一寸 300DPI 宽应为 295 像素');
    assert.equal(it.height, 413);
    assert.ok(it.layout && it.layout.output, '应产出排版图');
    assert.equal(it.layout.width, 1200);
    assert.equal(it.layout.height, 1800);
    assert.ok(it.layout.count > 0);
    assert.equal(res.outputs.length, 2, '应输出单张 + 排版图: ' + res.outputs.join(','));
    const single = outFile('中文 图片-证件照.jpg');
    const layout = outFile('中文 图片-排版.jpg');
    assert.ok(fs.existsSync(single), 'missing ' + single);
    assert.ok(fs.existsSync(layout), 'missing ' + layout);
    assert.deepEqual(await imgSize(single), [295, 413]);
    assert.deepEqual(await imgSize(layout), [1200, 1800]);
    await shot('zh-20-证件照排版.png');
    return `single=${await imgSize(single).then((s) => s.join('x'))} layout=${await imgSize(layout).then((s) => s.join('x'))} count=${it.layout.count}`;
  });
  await check('新工具 · 文本整理', '去重 + 升序排序后输出 txt，统计行数/去重数', async () => {
    await freshTool('text-tidy');
    setPick({ texts: [F.tidy] });
    await pickFiles();
    await setOpt('dedupe', true);
    await setOpt('sort', 'asc');
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const out = res.outputs[0];
    assert.ok(out && /待整理\.tidy\.txt$/.test(out), '输出应为 待整理.tidy.txt: ' + out);
    const txt = fs.readFileSync(out, 'utf8');
    assert.equal(txt, 'apple\nbanana\ncherry\n', '整理结果应为去重后升序: ' + JSON.stringify(txt));
    const stats = res.core && res.core.stats;
    assert.ok(stats, 'core.stats 应存在');
    assert.equal(stats.lines, 3);
    assert.equal(stats.duplicatesRemoved, 1);
    assert.equal(stats.removedEmpty, 1);
    assert.ok(res.notes.join(' ').includes('整理完成'), '结果备注应给出统计: ' + res.notes.join(' | '));
    assert.ok(res.text.includes('3 行'), '界面应展示统计行数: ' + res.text.slice(0, 200));
    await shot('zh-21-文本整理.png');
    return `lines=${stats.lines} dup=${stats.duplicatesRemoved} empty=${stats.removedEmpty} out=${path.basename(out)}`;
  });

  await check('填写表单', '点选字段（文本框/复选框/下拉/只读）→ 填写运行 → pdf-lib 回读值，只读不提交', async () => {
    await freshTool('pdf-fill-form');
    setPick({ pdfs: [F.formPdf] });
    await pickFiles();
    await waitFor(`!!document.querySelector('#formFieldsBox .form-fields')`, 10000);
    const fieldsInfo = await evalJS(`(() => [...document.querySelectorAll('#formFieldsBox [data-field-row]')].map((r) => {
      const c = r.querySelector('[data-field]');
      return { name: r.dataset.fieldRow, readonly: r.classList.contains('is-readonly'), ctrl: c ? c.tagName + ':' + (c.dataset.fieldKind || '') : '' };
    }))()`);
    const by = Object.fromEntries(fieldsInfo.map((f) => [f.name, f]));
    assert.deepEqual(Object.keys(by).sort(), ['agree', 'color', 'fullName', 'locked'], '应读出 4 个字段: ' + JSON.stringify(fieldsInfo));
    assert.equal(by.fullName.ctrl, 'INPUT:text');
    assert.equal(by.agree.ctrl, 'INPUT:checkbox');
    assert.equal(by.color.ctrl, 'SELECT:dropdown');
    assert.equal(by.locked.readonly, true, 'locked 应标记为只读');
    assert.equal(by.locked.ctrl, '', '只读字段不应有可编辑控件');
    assert.ok(/0/.test(await textOf('#formFilledCount')), '初始已填写计数应为 0');
    await evalJS(`(() => {
      const t = document.querySelector('#formFieldsBox [data-field="fullName"]'); t.value = 'Zhang San'; t.dispatchEvent(new Event('change', { bubbles: true }));
      const c = document.querySelector('#formFieldsBox [data-field="agree"]'); c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true }));
      const d = document.querySelector('#formFieldsBox [data-field="color"]'); d.value = 'blue'; d.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await waitFor(`/3/.test((document.querySelector('#formFilledCount') || {}).textContent || '')`, 4000);
    const fv = JSON.parse(await appState(`JSON.stringify(s.tool.formValues || {})`));
    assert.equal(fv.fullName, 'Zhang San');
    assert.equal(fv.agree, true);
    assert.equal(fv.color, 'blue');
    assert.equal(Object.prototype.hasOwnProperty.call(fv, 'locked'), false, '只读字段不应进入表单值: ' + JSON.stringify(fv));
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const outPath = res.outputs[0];
    assert.ok(outPath && /\.pdf$/i.test(outPath) && fs.existsSync(outPath), '应输出填写后的 PDF: ' + outPath);
    const docOut = await PDFDocument.load(fs.readFileSync(outPath));
    const form = docOut.getForm();
    const got = Object.fromEntries(form.getFields().map((f) => [f.getName(), f]));
    assert.equal(got.fullName.getText(), 'Zhang San', 'fullName 回读');
    assert.equal(got.agree.isChecked(), true, 'agree 回读');
    assert.equal(got.color.getSelected()[0], 'blue', 'color 回读');
    assert.ok(got.locked.getText() == null || got.locked.getText() === '', '只读字段 locked 不应被填写: ' + JSON.stringify(got.locked.getText()));
    assert.equal(got.locked.isReadOnly(), true);
    await shot('zh-22-填写表单回读.png');
    return `fields=${fieldsInfo.length} filled=${fv.fullName}/${fv.agree}/${fv.color} out=${path.basename(outPath)}`;
  });

  // ===== Q. 关于 / 更新检查 =====
  await check('更新检查', '关于页：版本号正确、离线检查更新给出失败提示且界面不崩', async () => {
    await openSettings('about');
    await sleep(150);
    const ver = await textOf('.about-ver');
    assert.ok(ver.includes(appVersion), `关于页版本应为 ${appVersion}: ${ver}`);
    await clickSel('#checkUpdate');
    await waitFor(`window.ZJApp.state.updateState && window.ZJApp.state.updateState.status === 'error' && !!document.querySelector('#updateBox')`, 20000);
    await sleep(260);
    const text = await textOf('#updateBox');
    await shot('zh-22-检查更新离线失败提示.png');
    assert.ok(/没有成功|网络|失败/.test(text), '应提示失败: ' + text);
    await clickSel('#nav-tools');
    await waitFor(`window.ZJApp.state.route.name === 'tools' && !!document.querySelector('#toolsBody')`, 6000);
    return `${text.replace(/\s+/g, ' ').slice(0, 70)} | ver=${ver}`;
  });
  await check('关于', '官网 / 问题反馈按钮调用 open-url 且带渠道参数 c=zhijian', async () => {
    await openSettings('about');
    await sleep(150);
    const before = readShell().length;
    const siteSel = '.about-links [data-url*="/app/zhijian"]';
    const fbSel = '.about-links [data-url*="/feedback"]';
    assert.equal(await clickSel(siteSel), 'ok', '关于页应有官网按钮');
    const e1 = await waitShell((e) => e.action === 'open-url' && /\/app\/zhijian\?c=zhijian/.test(e.target));
    assert.equal(await clickSel(fbSel), 'ok', '关于页应有反馈按钮');
    const e2 = await waitShell((e) => e.action === 'open-url' && /\/feedback\?c=zhijian/.test(e.target));
    assert.ok(readShell().length >= before + 2);
    await clickSel('#nav-workbench');
    await waitFor(`window.ZJApp.state.route.name === 'workbench' && !!document.querySelector('#homeDropzone')`, 6000);
    return `${e1.target} | ${e2.target}`;
  });

  // ===== R. 队列 / 历史隐私：pdf-encrypt 密码不入 localStorage / 历史 / 预设 =====
  await check('隐私', 'pdf-encrypt 输入密码运行：队列/草稿/lastOptions/预设与历史文件都不含密码明文', async () => {
    await freshTool('pdf-encrypt');
    setPick({ pdfs: [F.pdfContract] });
    await pickFiles();
    await setOpt('userPassword', SECRET);
    await setOpt('ownerPassword', SECRET + '-owner');
    const pwType = await evalJS(`(document.querySelector('#opt-pdf-encrypt-userPassword') || {}).type`);
    assert.equal(pwType, 'password', '密码选项应渲染为掩码输入');
    // 另存一个预设（保存路径会做脱敏）
    await clickSel('#presetSaveBtn');
    await waitFor(`!!document.querySelector('#prompt-input')`, 4000);
    await evalJS(`(() => { const el = document.querySelector('#prompt-input'); el.value = '加密预设QA'; return true; })()`);
    await clickSel('#modal-confirm');
    await waitFor(`window.ZJApp.state.presets.some((p) => p.name === '加密预设QA' && p.tool === 'pdf-encrypt')`, 6000);
    const res = await runAndRead();
    assert.equal(res.kind, 'result', JSON.stringify(res).slice(0, 400));
    assert.equal(res.state, 'success');
    const outPath = res.outputs[0];
    assert.ok(outPath && fs.existsSync(outPath), '应输出加密 PDF: ' + outPath);
    assert.ok(outPath.includes('-encrypted'), outPath);
    let loadFailed = false;
    try { await PDFDocument.load(fs.readFileSync(outPath)); } catch { loadFailed = true; }
    assert.equal(loadFailed, true, '加密输出无密码应无法被 pdf-lib 打开');
    const opened = await CantooPDFDocument.load(fs.readFileSync(outPath), { password: SECRET });
    assert.equal(opened.getPageCount(), 2);
    await sleep(700); // 等草稿/队列防抖落盘
    const passwdInErr = (res.text || '').includes(SECRET) || res.notes.join(' ').includes(SECRET);
    assert.equal(passwdInErr, false, '结果文案不应回显密码');
    const lsKeys = await evalJS(`Object.keys(localStorage)`);
    for (const k of ['zj.queue.v1', 'zj.toolDrafts.v1', 'zj.lastOptions.v1', 'zj.presetMeta.v1']) assert.ok(lsKeys.includes(k), `localStorage 应存在 ${k}: ${lsKeys.join(',')}`);
    const lsDump = await evalJS(`(() => { const o = {}; for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); } return o; })()`);
    for (const [k, v] of Object.entries(lsDump)) assert.ok(!String(v).includes(SECRET), `localStorage[${k}] 含密码明文`);
    const draft = JSON.parse(lsDump['zj.toolDrafts.v1']);
    assert.ok(draft['pdf-encrypt'] && Array.isArray(draft['pdf-encrypt'].files) && draft['pdf-encrypt'].files.length === 1, '草稿应保留文件');
    assert.equal(Object.prototype.hasOwnProperty.call(draft['pdf-encrypt'].options, 'userPassword'), false, '草稿选项不应含 userPassword 键');
    assert.equal(Object.prototype.hasOwnProperty.call(draft['pdf-encrypt'].options, 'ownerPassword'), false, '草稿选项不应含 ownerPassword 键');
    const last = JSON.parse(lsDump['zj.lastOptions.v1']);
    assert.equal(JSON.stringify(last['pdf-encrypt'] || {}).includes(SECRET), false);
    const queue = JSON.parse(lsDump['zj.queue.v1']);
    assert.equal(JSON.stringify(queue).includes(SECRET), false, 'zj.queue.v1 不应含密码');
    const historyFile = path.join(dataDir, 'history.json');
    const histText = fs.readFileSync(historyFile, 'utf8');
    assert.equal(histText.includes(SECRET), false, 'history.json 不应含密码明文');
    const presetsFile = path.join(dataDir, 'presets.json');
    const presetsText = fs.readFileSync(presetsFile, 'utf8');
    assert.equal(presetsText.includes(SECRET), false, 'presets.json 不应含密码明文');
    const pres = JSON.parse(presetsText).presets.find((p) => p.name === '加密预设QA');
    assert.ok(pres, '预设应已保存');
    assert.equal(Object.prototype.hasOwnProperty.call(pres.options, 'userPassword'), false, '预设选项不应含 userPassword');
    const leaked = listFilesRec(dataDir).filter((f) => { try { return fs.readFileSync(f).includes(SECRET); } catch { return false; } });
    assert.deepEqual(leaked, [], '数据目录中不应有任何文件含密码明文: ' + leaked.join(','));
    await shot('zh-23-加密PDF隐私.png');
    return `out=${path.basename(outPath)} queueEntries=${queue.length} draft=${draft['pdf-encrypt'].files.length}file 预设选项键=${Object.keys(pres.options).join(',')} 明文泄漏=0`;
  });
  await check('隐私', '重启后打开 pdf-encrypt：密码输入为空，草稿文件仍在', async () => {
    await closeApp();
    await launch();
    await switchTool('pdf-encrypt');
    await sleep(220);
    const info = await evalJS(`(() => {
      const s = window.ZJApp.state;
      const u = document.querySelector('#opt-pdf-encrypt-userPassword'); const o = document.querySelector('#opt-pdf-encrypt-ownerPassword');
      return {
        userVal: u ? u.value : '(missing)', ownerVal: o ? o.value : '(missing)', userType: u ? u.type : '',
        optUser: s.tool.options.userPassword, optOwner: s.tool.options.ownerPassword,
        files: s.tool.files.length, preset: s.presets.find((p) => p.name === '加密预设QA') ? true : false,
      };
    })()`);
    assert.equal(info.userVal, '', '重启后打开密码输入应为空');
    assert.equal(info.ownerVal, '', '重启后权限密码输入应为空');
    assert.equal(info.userType, 'password');
    assert.ok(!info.optUser && !info.optOwner, '重启后工具选项不应含密码: ' + JSON.stringify(info));
    assert.equal(info.files, 1, '草稿文件应恢复');
    assert.equal(info.preset, true);
    return `userPassword='' ownerPassword='' files=${info.files}`;
  });

  // ===== S. 英文界面错误文案 =====
  await check('错误文案', '英文界面：非法范围错误提示不含 CJK，下拉标签为英文', async () => {
    await openSettings('general');
    await evalJS(`(() => { const el = document.querySelector('#settingLang'); el.value = 'en-US'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`(document.querySelector('#nav-history .nav-label') || {}).textContent.includes('History')`, 6000);
    await gotoWorkbench();
    await freshTool('pdf-split');
    setPick({ pdfs: [F.pdfManual] });
    await pickFiles();
    await setOpt('mode', 'ranges');
    await setOpt('ranges', 'abc');
    const res = await runAndRead();
    assert.equal(res.kind, 'error', JSON.stringify(res).slice(0, 300));
    const visibleErr = await evalJS(`(() => { const c = document.querySelector('#resultCard'); if (!c) return ''; return ['.result-title', '.result-out', '.fail-list'].map((s) => { const el = c.querySelector(s); return el ? el.innerText : ''; }).join(' | '); })()`);
    assert.ok(visibleErr.length > 0, '应显示错误文案');
    assert.ok(!/[\u3400-\u9fff]/.test(visibleErr), '英文界面可见错误不应含中文: ' + visibleErr);
    assert.ok(/range|page/i.test(visibleErr), visibleErr);
    const labels = await evalJS(`[...document.querySelectorAll('#opt-pdf-split-mode option')].map((o) => o.textContent.trim())`);
    assert.deepEqual(labels, ['One per page', 'Every N pages', 'By ranges', 'By bookmarks'], '英文下拉标签: ' + labels.join(' | '));
    await shot('en-06-错误文案英文.png');
    // 切回中文，后续用例保持中文界面
    await openSettings('general');
    await evalJS(`(() => { const el = document.querySelector('#settingLang'); el.value = 'zh-CN'; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await waitFor(`(document.querySelector('#nav-history .nav-label') || {}).textContent.includes('历史')`, 6000);
    await gotoWorkbench();
    return visibleErr.replace(/\s+/g, ' ').slice(0, 110);
  });

  // ===== T. HTML 轻编辑（1.2.0 编辑器） =====
  const waitFile = async (fp, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fs.existsSync(fp)) return; await sleep(100); } throw new Error('文件未生成: ' + fp); };
  const frameInfo = (expr) => evalJS(`(() => { const d = document.querySelector('#heFrame').contentDocument; return (${expr}); })()`);
  await check('HTML 编辑', '入口打开 HTML：脚本只在隔离窗口预渲染一次，编辑 iframe 不执行脚本、相对图片加载', async () => {
    await gotoWorkbench();
    await clickSel('#nav-tools');
    await waitFor(`window.ZJApp.state.route.name === 'tools' && !!document.querySelector('.tool-card[data-id="html-edit"]')`, 6000);
    await clickSel('.tool-card[data-id="html-edit"]');
    await waitFor(`window.ZJApp.state.route.name === 'tool' && window.ZJApp.state.tool.id === 'html-edit' && !!document.querySelector('#html-open-pick')`, 6000);
    setPick({ html: [F.html] });
    await clickSel('#html-open-pick');
    await waitFor(`!document.querySelector('#htmlEditor').hidden && !!document.querySelector('#heFrame')`, 8000);
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; const img = d && d.querySelector('#pic'); return !!img && img.complete && !!d.querySelector('h1'); })()`, 12000);
    await sleep(350);
    const info = await frameInfo(`({ ran: typeof d.defaultView.__ran, flag: d.body.getAttribute('data-script-ran'), title: d.querySelector('h1').textContent, pic: d.querySelector('#pic').naturalWidth })`);
    // 1.2.0：带脚本的页面会先在隔离隐藏窗口运行一次脚本、把渲染后的 DOM 快照载入编辑器；编辑 iframe 本身仍不执行脚本。
    assert.equal(info.ran, 'undefined', '编辑 iframe 自身不应执行脚本（__ran 只在隔离预渲染窗口里存在）');
    assert.equal(info.flag, '1', '1.2.0 语义：data-script-ran 来自隔离预渲染快照');
    assert.equal(await evalJS(`document.querySelector('#heFrame').getAttribute('sandbox')`), 'allow-same-origin', '编辑 iframe 的 sandbox 不应包含 allow-scripts');
    assert.equal(info.title, 'Original Title');
    assert.ok(info.pic > 0, '相对路径图片应按原目录加载: ' + info.pic);
    const name = await textOf('#heFileName');
    assert.ok(name.includes('sample-editable'), '编辑器应显示文件名: ' + name);
    assert.ok(await visible('#hePanel'), '右侧属性面板应可见');
    await shot('zh-24-HTML编辑器.png');
    return `title=${info.title} picWidth=${info.pic} name=${name}`;
  });
  await check('HTML 编辑', '选中文字编辑、双击块编辑、撤销重做', async () => {
    // 在 iframe 文档里真实点选段落（mousedown → 编辑器选框 → 选区栏「改文字」）
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; const p = d.querySelector('#para'); const r = p.getBoundingClientRect(); p.dispatchEvent(new d.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0, clientX: r.left + 8, clientY: r.top + 8 })); return true; })()`);
    await waitFor(`!document.querySelector('#heSelBar').hidden && !!document.querySelector('#heSelBar [data-he-act="editText"]')`, 5000);
    await clickSel('#heSelBar [data-he-act="editText"]');
    await waitFor(`document.querySelector('#heFrame').contentDocument.querySelector('#para').getAttribute('contenteditable') === 'true'`, 4000);
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; const p = d.querySelector('#para'); p.textContent = 'Modified text'; p.dispatchEvent(new d.defaultView.Event('input', { bubbles: true })); p.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; const p = d.querySelector('#para'); return p && !p.hasAttribute('contenteditable') && p.textContent === 'Modified text'; })()`, 5000);
    await clickSel('#heUndo');
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; return d && d.querySelector('#para').textContent === 'Hello world editable text'; })()`, 5000);
    await clickSel('#heRedo');
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; return d && d.querySelector('#para').textContent === 'Modified text'; })()`, 5000);
    // 双击标题进入原位编辑
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('h1').dispatchEvent(new d.defaultView.MouseEvent('dblclick', { bubbles: true, cancelable: true })); return true; })()`);
    await waitFor(`!!(document.querySelector('#heFrame').contentDocument.querySelector('h1').getAttribute('contenteditable'))`, 4000);
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; const h = d.querySelector('h1'); h.textContent = 'Changed Heading'; h.dispatchEvent(new d.defaultView.Event('input', { bubbles: true })); h.dispatchEvent(new d.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true; })()`);
    await waitFor(`(() => { const d = document.querySelector('#heFrame').contentDocument; const h = d.querySelector('h1'); return h && !h.hasAttribute('contenteditable') && h.textContent === 'Changed Heading'; })()`, 5000);
    return 'edit/undo/redo/dblclick ok';
  });
  await check('HTML 编辑', '图片：改 Alt、替换为内嵌 data URL、删除', async () => {
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('#pic').dispatchEvent(new d.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); return true; })()`);
    await waitFor(`!document.querySelector('#heSelBar').hidden && !!document.querySelector('#heSelBar [data-he-act="alt"]')`, 5000);
    await clickSel('#heSelBar [data-he-act="alt"]');
    await waitFor(`!!document.querySelector('#heAltInput') && !document.querySelector('#heSheetMask').hidden`, 4000);
    await evalJS(`(() => { const el = document.querySelector('#heAltInput'); el.value = 'New alt'; return true; })()`);
    await clickSel('#heAltOk');
    await waitFor(`document.querySelector('#heFrame').contentDocument.querySelector('#pic').alt === 'New alt'`, 5000);
    setPick({ htmlImage: F.imgEn });
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('#pic').dispatchEvent(new d.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); return true; })()`);
    await waitFor(`!document.querySelector('#heSelBar').hidden && !!document.querySelector('#heSelBar [data-he-act="replaceImg"]')`, 5000);
    await clickSel('#heSelBar [data-he-act="replaceImg"]');
    await waitFor(`(document.querySelector('#heFrame').contentDocument.querySelector('#pic').src || '').startsWith('data:image/png;base64,')`, 8000);
    await frameInfo(`(() => { const d = document.querySelector('#heFrame').contentDocument; d.querySelector('#pic').dispatchEvent(new d.defaultView.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); return true; })()`);
    await waitFor(`!document.querySelector('#heSelBar').hidden && !!document.querySelector('#heSelBar [data-he-act="delete"]')`, 5000);
    await clickSel('#heSelBar [data-he-act="delete"]');
    await waitFor(`!document.querySelector('#heFrame').contentDocument.querySelector('#pic')`, 5000);
    return 'alt+replace+delete ok';
  });
  await check('HTML 编辑', '导出 HTML 副本不覆盖原文件、内容正确且不带编辑器内部标记；再次导出到指定位置', async () => {
    const srcBefore = fs.readFileSync(F.html, 'utf8');
    // 1.2.0 导出规则：不能导出到源文件直接所在目录，改到单独的输出目录。
    const edited = path.join(outDir, 'sample-editable-已编辑.html');
    setPick({ htmlExportSave: edited });
    // 导出 HTML 格式
    await clickSel('#heExportBtn');
    await waitFor(`!document.querySelector('#heSheetMask').hidden && !!document.querySelector('#heSheetBody [data-testid="he-export-fmt-html"]')`, 5000);
    assert.equal(await evalJS(`!!document.querySelector('#heSheetBody [data-testid="he-export-dyn-note"]')`), true, '动态预渲染页面应在导出面板提示固定为当前样子');
    await evalJS(`(() => { const el = document.querySelector('#heSheetBody [data-testid="he-export-fmt-html"]'); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(120);
    await clickSel('#heSheetBody [data-testid="he-export-go"]');
    // 导出前检查若提示可处理项，会出现全局确认弹窗
    const needConfirm = await evalJS(`(() => { const m = document.querySelector('#modalRoot .modal'); return !!(m && document.querySelector('#modal-confirm')); })()`);
    if (needConfirm) await clickSel('#modal-confirm');
    await waitFile(edited, 12000);
    await sleep(300);
    await waitFor(`!!document.querySelector('#heSheetBody [data-testid="he-export-open"]')`, 8000);
    assert.equal(fs.readFileSync(F.html, 'utf8'), srcBefore, '原文件不应被改动');
    const out = fs.readFileSync(edited, 'utf8');
    assert.ok(out.includes('Modified text') && out.includes('Changed Heading'), '编辑内容应保存');
    assert.ok(!out.includes('data-zj-id') && !out.includes('data-zj-editing') && !out.includes('contenteditable'), '导出结果不应包含编辑器内部标记');
    assert.ok(!out.includes('zj-he-style') && !out.includes('__zj_he_ui__'), '导出结果不应包含编辑器注入样式');
    assert.ok(!out.includes('data:image/png;base64,'), '已删除的图片不应保留 data URL');
    await shot('zh-25-HTML编辑导出.png');
    assert.equal(fs.readFileSync(F.html, 'utf8'), srcBefore, '第一次导出后原文件仍不应被改动');
    // 再次导出到指定位置
    const saveAs = path.join(outDir, 'html-save-as.html');
    setPick({ htmlExportSave: saveAs });
    await clickSel('#heSheetBody [data-export="again"]');
    await waitFor(`!!document.querySelector('#heSheetBody [data-testid="he-export-fmt-html"]')`, 5000);
    await evalJS(`(() => { const el = document.querySelector('#heSheetBody [data-testid="he-export-fmt-html"]'); el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(120);
    await clickSel('#heSheetBody [data-testid="he-export-go"]');
    const needConfirm2 = await evalJS(`(() => { const m = document.querySelector('#modalRoot .modal'); return !!(m && document.querySelector('#modal-confirm')); })()`);
    if (needConfirm2) await clickSel('#modal-confirm');
    await waitFile(saveAs, 12000);
    await sleep(250);
    assert.ok(fs.readFileSync(saveAs, 'utf8').includes('Changed Heading'));
    await clickSel('#heSheetBody [data-export="close"]');
    await sleep(150);
    return `saved=${path.basename(edited)} saveAs=${path.basename(saveAs)}`;
  });
  await check('HTML 编辑', '关闭编辑器后回到编辑网页入口且不残留；再进入其它工具正常', async () => {
    await clickSel('#heBack');
    await sleep(80);
    const confirmShown = await evalJS(`!!document.querySelector('#modalRoot #modal-confirm')`);
    if (confirmShown) {
      await clickSel('#modal-confirm'); // 草稿会保留，确认关闭编辑
      await waitFor(`!document.querySelector('#modalRoot .modal')`, 5000);
    }
    // 1.2.0 的「返回工作台」实际关闭全屏编辑器并回到「编辑网页」工具入口（route 仍是 tool/html-edit）。
    await waitFor(`document.querySelector('#htmlEditor').hidden && window.ZJApp.state.editor === null && !!document.querySelector('#htmlEntry')`, 8000);
    assert.equal(await textOf('#toolTitle'), '编辑网页');
    await gotoWorkbench();
    await switchTool('image-compress');
    assert.equal(await evalJS(`document.querySelector('#htmlEditor').hidden`), true, '切到其它工具后编辑器不应残留');
    assert.equal(await evalJS(`window.ZJApp.state.editor === null || window.ZJApp.state.editor === undefined`), true, '编辑器状态应已清理');
    return 'editor closed → htmlEntry → image-compress';
  });

  // ===== U. 历史清空（确认弹窗） / 重启仍为空 =====
  await check('历史任务', '清空历史（确认弹窗后清空并持久化，不残留详情）', async () => {
    await clickSel('#nav-history');
    await waitFor(`window.ZJApp.state.route.name === 'history' && !!document.querySelector('#historyClear')`, 6000);
    await clickSel('#historyClear');
    await waitFor(`!!document.querySelector('#modalRoot .modal') && !!document.querySelector('#modal-confirm')`, 4000);
    await clickSel('#modal-confirm');
    await waitFor(`document.querySelectorAll('#historyGroups .hist-item').length === 0`, 6000);
    await sleep(250);
    const hist = JSON.parse(fs.readFileSync(path.join(dataDir, 'history.json'), 'utf8'));
    const arr = Array.isArray(hist) ? hist : (hist.tasks || hist.items || hist.history || []);
    assert.equal(arr.length, 0, 'history.json 应为空');
    assert.equal(await appState(`s.history.length`), 0);
    await shot('zh-26-历史已清空.png');
    return 'cleared';
  });
  await check('历史任务', '清空后重启仍为空（持久化）', async () => {
    await closeApp();
    await launch();
    await sleep(300);
    await clickSel('#nav-history');
    await waitFor(`window.ZJApp.state.route.name === 'history' && !!document.querySelector('#historyGroups')`, 6000);
    await sleep(200);
    const count = await evalJS(`document.querySelectorAll('#historyGroups .hist-item').length`);
    assert.equal(count, 0);
    await shot('zh-27-重启后历史为空.png');
    return 'count=0';
  });

  // ===== V. 最终状态一致性 =====
  await check('收尾', '配置文件与界面状态一致（未污染真实用户目录）', async () => {
    const cfg = readConfig();
    assert.equal(cfg.lang, 'zh-CN');
    assert.equal(cfg.theme, 'light');
    assert.equal(cfg.outputDir, outDir);
    const hist = readShell().filter((e) => e.action === 'open' || e.action === 'reveal');
    assert.ok(hist.length > 0, '应有 open/reveal 记录');
    assert.ok(hist.every((e) => e.target.startsWith(tmp)), '所有被打开/定位的路径都应位于测试临时目录: ' + JSON.stringify(hist.filter((e) => !e.target.startsWith(tmp)).slice(0, 3)));
    const st = await stateInfo();
    assert.equal(st.data.userData, dataDir);
    await gotoWorkbench();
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
  time: new Date().toISOString(), durationMs: Date.now() - startedAt, platform: process.platform, arch: process.arch, appBin, appVersion,
  pass, fail, fatal: fatal ? String(fatal && fatal.message || fatal) : null, results,
};
fs.writeFileSync(path.join(shotsDir, 'qa-packaged-results.json'), JSON.stringify(summary, null, 2));
console.log(`\n== 结果: ${pass} 通过 / ${fail} 失败${fatal ? ' （FATAL: ' + fatal.message + '）' : ''} · 用时 ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
if (fail) for (const r of results.filter((x) => !x.ok)) console.log(`  ✗ [${r.group}] ${r.name}: ${r.detail}`);
console.log('截图与结果 JSON:', shotsDir);
if (fatal || fail) process.exitCode = 1;
