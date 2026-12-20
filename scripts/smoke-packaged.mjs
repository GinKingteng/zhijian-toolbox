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
  await waitFor(`document.querySelector('#btnPick')`);
  // 等 boot() 完成（renderTool 填好标题）再点，否则页面 DOM 已就绪但事件尚未绑定
  await waitFor(`document.querySelector('#dropTitle').textContent.trim().length > 0`, 15000);
  await evalJS(`document.querySelector('#btnPick').click()`);
  try {
    await waitFor(`!document.querySelector('#filePanel').hidden || !document.querySelector('#errorBox').hidden`, 15000);
  } catch (e) {
    const diag = await evalJS(`JSON.stringify({api: typeof window.zhijian, err: document.querySelector('#errorBox')?.textContent || '', body: document.body.innerText.slice(0,300)})`).catch(() => 'diag failed');
    throw new Error((e && e.message || e) + ' diag=' + diag);
  }
  const pickErr = await evalJS(`document.querySelector('#errorBox').hidden ? '' : document.querySelector('#errorBox').textContent`);
  if (pickErr) throw new Error('pick error: ' + pickErr);
  const files = await evalJS(`document.querySelector('#fileCount').textContent`);
  console.log('picked:', files);
  await evalJS(`(()=>{const el=document.querySelector('[data-opt="targetValue"]'); if(el){el.value='60'; el.dispatchEvent(new Event('input',{bubbles:true}));}})()`);
  await evalJS(`document.querySelector('#btnRun').click()`);
  await waitFor(`!document.querySelector('#resultBox').hidden || !document.querySelector('#errorBox').hidden`, 60000);
  const err = await evalJS(`document.querySelector('#errorBox').hidden ? '' : document.querySelector('#errorBox').textContent`);
  if (err) throw new Error('compress error: ' + err);
  await evalJS(`document.querySelector('.tool-btn[data-tool="pdf-merge"]').click()`);
  await sleep(300);
  await evalJS(`document.querySelector('#btnPick').click()`);
  await waitFor(`!document.querySelector('#filePanel').hidden`);
  await evalJS(`document.querySelector('#btnRun').click()`);
  await waitFor(`!document.querySelector('#resultBox').hidden || !document.querySelector('#errorBox').hidden`, 60000);
  const err2 = await evalJS(`document.querySelector('#errorBox').hidden ? '' : document.querySelector('#errorBox').textContent`);
  if (err2) throw new Error('merge error: ' + err2);
  const candidates = [pick.outDir, path.join(dir, '指间轻转输出'), path.join(dir, 'Zhijian Qingzhuan Output')];
  let filesOut = [];
  for (const d of candidates) if (fs.existsSync(d)) filesOut = filesOut.concat(fs.readdirSync(d));
  console.log('outputs:', filesOut.join(', '));
  if (!filesOut.some((f) => /\.(jpg|png|webp)$/i.test(f))) throw new Error('no compressed image output');
  if (!filesOut.some((f) => /\.pdf$/i.test(f))) throw new Error('no merged pdf output');
  console.log('PACKAGED SMOKE OK');
} catch (e) {
  console.error('SMOKE FAILED:', e && e.message || e);
  process.exitCode = 1;
} finally {
  cleanup();
  await sleep(200);
  process.exit(process.exitCode || 0);
}
