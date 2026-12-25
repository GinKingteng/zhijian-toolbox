// Smoke test for the packaged app: creates temp fixtures, launches the app with a
// test file picker hook, drives two tools over CDP, and verifies real output files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';

const appBin = process.env.ZHIJIAN_APP_BIN || '';
if (!appBin) { console.error('ZHIJIAN_APP_BIN not set'); process.exit(1); }
const port = 9321 + Math.floor(Math.random() * 300);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-smoke-'));
const dataDir = path.join(dir, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const svg = (w, h, color, text) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="${color}"/><text x="40" y="120" font-size="64" fill="#fff">${text}</text></svg>`;
await sharp(Buffer.from(svg(900, 600, '#23635a', 'Smoke A'))).jpeg().toFile(path.join(dir, 'a.jpg'));
await sharp(Buffer.from(svg(800, 500, '#3b6fa1', 'Smoke B'))).png().toFile(path.join(dir, 'b.png'));
for (const [name, pages] of [['one.pdf', 2], ['two.pdf', 3]]) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) doc.addPage([420, 595]);
  fs.writeFileSync(path.join(dir, name), await doc.save());
}
const pick = {
  images: [path.join(dir, 'a.jpg'), path.join(dir, 'b.png')],
  pdfs: [path.join(dir, 'one.pdf'), path.join(dir, 'two.pdf')],
  folder: dir,
  outDir: path.join(dir, 'out'),
};
const pickPath = path.join(dir, 'pick.json');
fs.writeFileSync(pickPath, JSON.stringify(pick));
const env = { ...process.env, ZHIJIAN_DATA_DIR: dataDir, ZHIJIAN_USAGE_DISABLED: '1', ZHIJIAN_TEST_PICK: pickPath };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(appBin, [`--remote-debugging-port=${port}`], { env, stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanup = () => {
  try { if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']); else child.kill('SIGTERM'); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
};
process.on('exit', cleanup);
let ws = null, nextId = 1; const pending = new Map();
try {
  let target = null;
  for (let i = 0; i < 90 && !target; i++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((x) => x.type === 'page' && x.url.includes('index.html')) || null;
    } catch {}
  }
  if (!target) throw new Error('app CDP page did not appear');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = nextId++; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const evalJS = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const waitFor = async (expr, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await evalJS(`!!(${expr})`)) return; } catch {} await sleep(200); } throw new Error('timeout: ' + expr); };
  await send('Runtime.enable');
  await waitFor(`document.querySelector('#topSearch')`, 20000);
  if (process.platform === 'win32') {
    // Windows 外观：无系统菜单栏（标题栏 Overlay 让出右侧按钮区）并在渲染层打上 is-win。
    await waitFor(`document.body.classList.contains('is-win')`, 15000);
    const chrome = await evalJS(`(()=>{const t=document.getElementById('topbar');const r=t.getBoundingClientRect();return {isWin:document.body.classList.contains('is-win'),topbarH:Math.round(r.height),paddingRight:getComputedStyle(t).paddingRight,outerH:window.outerHeight,innerH:window.innerHeight};})()`);
    console.log('window chrome:', JSON.stringify(chrome));
    if (!chrome.isWin) throw new Error('Windows 未启用 is-win 外观');
    if (chrome.paddingRight !== '148px') throw new Error('Windows 顶栏没有为系统窗口按钮预留 148px: ' + chrome.paddingRight);
    if (chrome.outerH - chrome.innerH > 60) throw new Error('Windows 窗口仍像带系统标题栏/菜单栏：outer-inner=' + (chrome.outerH - chrome.innerH));
  }
  await evalJS(`(()=>{const b=document.getElementById('onboardConfirm'); if (b) b.click(); return true})()`);
  try { await waitFor(`document.getElementById('onboarding').hidden`, 8000); } catch { /* 已有设置时本来就没有欢迎页 */ }
  await sleep(700);
  const outDir = pick.outDir;
  const openViaSearch = async (query, toolId) => {
    await evalJS(`document.getElementById('topSearch').click()`);
    await waitFor(`!document.getElementById('palette').hidden`, 5000);
    await evalJS(`(()=>{const i=document.getElementById('palette-input'); i.value=${JSON.stringify(query)}; i.dispatchEvent(new Event('input',{bubbles:true})); return true})()`);
    await waitFor(`document.querySelector('[data-testid="palette-item-${toolId}"]')`, 5000);
    await evalJS(`document.querySelector('[data-testid="palette-item-${toolId}"]').click()`);
    await sleep(350);
  };
  const waitFiles = async (min) => {
    await waitFor(`document.querySelector('#filesPanel') && document.querySelectorAll('#filesPanel .fi-name').length >= ${min}`, 20000);
  };
  const waitOut = async (re, ms = 90000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (fs.existsSync(outDir)) {
        const files = fs.readdirSync(outDir);
        if (files.some((f) => re.test(f))) return files;
      }
      await sleep(400);
    }
    const toast = await evalJS(`document.getElementById('toast')?.innerText || ''`).catch(() => '');
    throw new Error(`timeout waiting output ${re}; toast=${toast}`);
  };
  await openViaSearch('压缩图片', 'image-compress');
  await waitFor(`!!document.getElementById('pick-files-btn') && document.getElementById('toolTitle').textContent.trim().length > 0`, 15000);
  await evalJS(`document.getElementById('pick-files-btn').click()`);
  await waitFiles(2);
  await waitFor(`document.querySelector('[data-opt="targetValue"]')`, 5000);
  await evalJS(`(()=>{const el=document.querySelector('[data-opt="targetValue"]'); el.value='60'; el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await evalJS(`document.getElementById('run-button').click()`);
  const f1 = await waitOut(/\.(jpg|png|webp)$/i);
  console.log('image outputs:', f1.join(', '));
  await openViaSearch('合并 PDF', 'pdf-merge');
  await waitFor(`!!document.getElementById('pick-files-btn')`, 15000);
  await evalJS(`document.getElementById('pick-files-btn').click()`);
  await waitFiles(2);
  await evalJS(`document.getElementById('run-button').click()`);
  const f2 = await waitOut(/\.pdf$/i);
  console.log('pdf outputs:', f2.join(', '));
  console.log('PACKAGED SMOKE OK');
} catch (e) {
  console.error('SMOKE FAILED:', e && e.message || e);
  process.exitCode = 1;
} finally {
  cleanup();
  await sleep(200);
  process.exit(process.exitCode || 0);
}
