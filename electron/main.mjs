import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compressImages, convertImages, imagesToPdf,
} from '../src/core/image-tools.mjs';
import {
  mergePdfs, splitPdf, pdfToImages, compressPdf,
} from '../src/core/pdf-tools.mjs';
import {
  isImage, isPdf, ensureDir, baseOf, naturalCompare, formatBytes, formatPct, IMAGE_EXTS,
} from '../src/core/files.mjs';
import { toUserError, UserError } from '../src/core/errors.mjs';
import { checkUpdate } from '../src/core/update.mjs';
import { createUsage } from '../src/core/usage.mjs';
import { createHistory } from '../src/core/history.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const __ROOT = path.resolve(__dirname, '..');
const IMAGE_TOOLS = new Set(['image-compress', 'image-convert', 'image-to-pdf']);
const PDF_TOOLS = new Set(['pdf-merge', 'pdf-split', 'pdf-to-images', 'pdf-compress']);
const ALL_TOOLS = new Set([...IMAGE_TOOLS, ...PDF_TOOLS]);
const MAX_FILES = 300;
const WEBSITE_BASE = 'https://www.jianqingteng.com/qingtengfang';

if (process.env.ZHIJIAN_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.ZHIJIAN_DATA_DIR));
}
app.setName('纸间');

let mainWindow = null;
let usage = null;
let settings = { lang: 'system', theme: 'system', outputDir: '' };
let history = null;

function dataPath(...parts) {
  return path.join(app.getPath('userData'), ...parts);
}
const configFile = () => dataPath('config.json');

function loadSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(configFile(), 'utf8'));
    const next = { lang: 'system', theme: 'system', outputDir: '' };
    if (['system', 'zh-CN', 'en-US'].includes(j && j.lang)) next.lang = j.lang;
    if (['system', 'light', 'dark'].includes(j && j.theme)) next.theme = j.theme;
    if (typeof (j && j.outputDir) === 'string') next.outputDir = j.outputDir;
    return next;
  } catch {
    return { lang: 'system', theme: 'system', outputDir: '' };
  }
}
function saveSettings(patch) {
  const next = { ...settings };
  if (patch && ['system', 'zh-CN', 'en-US'].includes(patch.lang)) next.lang = patch.lang;
  if (patch && ['system', 'light', 'dark'].includes(patch.theme)) next.theme = patch.theme;
  if (patch && typeof patch.outputDir === 'string') {
    const d = patch.outputDir.trim();
    if (d) {
      try {
        if (!fs.statSync(d).isDirectory()) throw new Error('not dir');
      } catch {
        throw new UserError('BAD_OUTPUT_DIR', '输出目录不存在或不可用，请重新选择');
      }
    }
    next.outputDir = d;
  }
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  const tmp = configFile() + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, configFile());
  settings = next;
  return settings;
}

function resolvedLang() {
  if (settings.lang === 'system') return String(app.getLocale() || 'zh-CN').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
  return settings.lang;
}

async function walkDir(dir, wantImages, wantPdfs, acc, depth = 0) {
  if (depth > 6 || acc.length >= MAX_FILES) return;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => naturalCompare(a.name, b.name));
  for (const ent of entries) {
    if (acc.length >= MAX_FILES) return;
    if (ent.name.startsWith('.')) continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === '纸间输出' || ent.name === 'Zhijian Output') continue;
      await walkDir(p, wantImages, wantPdfs, acc, depth + 1);
    } else if (ent.isFile()) {
      if ((wantImages && isImage(p)) || (wantPdfs && isPdf(p))) acc.push(p);
    }
  }
}

async function expandInputs(files, wantImages, wantPdfs) {
  const list = Array.isArray(files) ? files.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (!list.length) throw new UserError('NO_FILES', '请先选择或拖入文件');
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const raw of list) {
    const p = path.resolve(raw);
    let st;
    try { st = await fsp.stat(p); } catch { throw new UserError('FILE_NOT_FOUND', `文件不存在：${path.basename(p)}`); }
    if (st.isDirectory()) {
      const found = [];
      await walkDir(p, wantImages, wantPdfs, found, 0);
      for (const f of found) add(f);
    } else if (st.isFile()) {
      const ok = (wantImages && isImage(p)) || (wantPdfs && isPdf(p));
      if (!ok) {
        throw new UserError('UNSUPPORTED_FILE', wantImages ? `不支持的文件：${path.basename(p)}（仅支持常见图片）` : `不支持的文件：${path.basename(p)}（仅支持 PDF）`);
      }
      add(p);
    }
  }
  if (!out.length) throw new UserError('NO_FILES', '这些文件夹里没有找到符合条件的文件');
  if (out.length > MAX_FILES) throw new UserError('TOO_MANY_FILES', `一次最多处理 ${MAX_FILES} 个文件，请分批`);
  return out;
}

function within(list, all) {
  return all.includes(list);
}

function baseOutDir(options, files, lang) {
  const chosen = options && typeof options.outDir === 'string' ? options.outDir.trim() : '';
  if (chosen) return ensureDir(chosen);
  const first = files[0];
  const folder = lang === 'en-US' ? 'Zhijian Output' : '纸间输出';
  return ensureDir(path.join(path.dirname(first), folder));
}

function numOr(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

async function runTool(payload, event) {
  const tool = payload && payload.tool;
  if (!ALL_TOOLS.has(tool)) throw new UserError('BAD_TOOL', '未知的工具');
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];
  const wantImages = IMAGE_TOOLS.has(tool);
  const wantPdfs = PDF_TOOLS.has(tool);
  const files = await expandInputs(rawFiles, wantImages, wantPdfs);
  const total = files.length;
  let done = 0;
  const emit = (extra) => {
    if (event && event.sender && !event.sender.isDestroyed()) {
      event.sender.send('zhijian:progress', { tool, total, ...extra });
    }
  };
  const onProgress = (info = {}) => {
    if (Number.isFinite(info.current) && !info.total) {
      done = info.current;
      emit({ current: info.current, total: info.total || total, stage: info.stage || tool, file: info.file || '' });
    } else if (info.current) {
      emit({ ...info });
    }
  };
  const options = payload.options && typeof payload.options === 'object' ? payload.options : {};
  const outDir = baseOutDir(options, files, settings.lang);
  const ctx = { outDir, onProgress };
  let result;

  if (tool === 'image-compress') {
    const targetBytes = Math.round(Number(options.targetBytes));
    if (!Number.isFinite(targetBytes) || targetBytes < 1024) throw new UserError('BAD_TARGET', '请填写目标大小（至少 1 KB）');
    const outFormat = ['keep', 'jpeg', 'png', 'webp'].includes(options.outFormat) ? options.outFormat : 'keep';
    result = await compressImages(files, {
      ...ctx, targetBytes, outFormat, allowResize: options.allowResize !== false,
    });
  } else if (tool === 'image-convert') {
    const format = ['jpeg', 'png', 'webp'].includes(options.format) ? options.format : 'webp';
    const quality = Math.round(numOr(options.quality, 82, 40, 100));
    result = await convertImages(files, { ...ctx, format, quality });
  } else if (tool === 'image-to-pdf') {
    const filename = String(options.filename || '图片合集').trim() || '图片合集';
    const pageSize = options.pageSize === 'a4' ? 'a4' : 'auto';
    const orientation = ['portrait', 'landscape'].includes(options.orientation) ? options.orientation : 'auto';
    const marginMm = numOr(options.marginMm, 0, 0, 40);
    const quality = Math.round(numOr(options.quality, 86, 40, 100));
    result = await imagesToPdf(files, { ...ctx, filename, pageSize, orientation, marginMm, quality });
  } else if (tool === 'pdf-merge') {
    if (files.length < 2) throw new UserError('NEED_TWO', '合并至少需要 2 个 PDF 文件');
    const filename = String(options.filename || '合并文档').trim() || '合并文档';
    result = await mergePdfs(files, { ...ctx, filename });
  } else if (tool === 'pdf-split') {
    const mode = ['each', 'every', 'ranges'].includes(options.mode) ? options.mode : 'each';
    const every = Math.round(numOr(options.every, 2, 1, 10000));
    result = await splitPdf(files[0], { ...ctx, mode, every, ranges: String(options.ranges || '') });
  } else if (tool === 'pdf-to-images') {
    const format = options.format === 'jpeg' ? 'jpeg' : 'png';
    const dpi = Math.round(numOr(options.dpi, 150, 72, 300));
    result = await pdfToImages(files[0], { ...ctx, format, dpi, ranges: String(options.ranges || '') });
  } else if (tool === 'pdf-compress') {
    const preset = ['light', 'balanced', 'small', 'strong'].includes(options.preset) ? options.preset : 'balanced';
    result = await compressPdf(files[0], { ...ctx, preset });
  }

  emit({ current: total, total, stage: 'done' });
  const outputs = [];
  if (Array.isArray(result.items)) {
    for (const it of result.items) if (it && it.ok && it.output) outputs.push(it.output);
  }
  if (Array.isArray(result.files)) for (const it of result.files) if (it && it.output) outputs.push(it.output);
  if (Array.isArray(result.images)) for (const it of result.images) if (it && it.output) outputs.push(it.output);
  if (result.output && !outputs.includes(result.output)) outputs.unshift(result.output);
  const failed = Array.isArray(result.items) ? result.items.filter((x) => x && !x.ok).length : 0;
  const firstBase = baseOf(files[0]);
  const title = tool === 'pdf-merge' ? `${files.length} 个 PDF 合并` : tool === 'image-to-pdf' ? `${files.length} 张图片转 PDF` : firstBase;
  const summary = `${files.length} 个文件 · 输出 ${outputs.length} 个${failed ? ` · 失败 ${failed}` : ''}`;
  let hist = null;
  if (history) {
    try {
      hist = history.add({
        tool, title, summary, outputs, outDir,
        inputs: total, failed,
        inputCount: total, outputCount: outputs.length,
      });
    } catch {}
  }
  return { ok: true, tool, outDir, files, total, failed, outputs, result, historyItem: hist };
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const zh = resolvedLang() !== 'en-US';
  const editLabel = zh ? '编辑' : 'Edit';
  const windowLabel = zh ? '窗口' : 'Window';
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about', label: zh ? '关于纸间' : 'About Zhijian' },
        { type: 'separator' },
        { role: 'hide', label: zh ? '隐藏纸间' : 'Hide Zhijian' },
        { role: 'hideOthers', label: zh ? '隐藏其他' : 'Hide Others' },
        { role: 'unhide', label: zh ? '全部显示' : 'Show All' },
        { type: 'separator' },
        { role: 'quit', label: zh ? '退出纸间' : 'Quit Zhijian' },
      ],
    }] : []),
    {
      label: editLabel,
      submenu: [
        { role: 'undo', label: zh ? '撤销' : 'Undo' },
        { role: 'redo', label: zh ? '重做' : 'Redo' },
        { type: 'separator' },
        { role: 'cut', label: zh ? '剪切' : 'Cut' },
        { role: 'copy', label: zh ? '复制' : 'Copy' },
        { role: 'paste', label: zh ? '粘贴' : 'Paste' },
        { role: 'selectAll', label: zh ? '全选' : 'Select All' },
      ],
    },
    {
      label: windowLabel,
      submenu: [
        { role: 'minimize', label: zh ? '最小化' : 'Minimize' },
        { role: 'close', label: zh ? '关闭窗口' : 'Close Window' },
        ...(isMac ? [{ role: 'zoom', label: zh ? '缩放' : 'Zoom' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 820,
    minWidth: 980,
    minHeight: 660,
    show: false,
    backgroundColor: '#f3f7f6',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 18, y: 20 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/(www\.)?jianqingteng\.com\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
  mainWindow.loadFile(path.join(__ROOT, 'src', 'renderer', 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

function filtersFor(kind) {
  if (kind === 'images') return [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'tif', 'tiff', 'avif'] }];
  if (kind === 'pdfs') return [{ name: 'PDF', extensions: ['pdf'] }];
  return [];
}

ipcMain.handle('zhijian:invoke', async (event, action, payload) => {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (action === 'state') {
      return {
        ok: true, data: {
          version: app.getVersion(), platform: process.platform, isMac: process.platform === 'darwin',
          settings, userData: app.getPath('userData'), defaultOutHint: path.join(app.getPath('documents') || app.getPath('home'), settings.lang === 'en-US' ? 'Zhijian Output' : '纸间输出'),
        },
      };
    }
    if (action === 'choose-files') {
      const kind = p.kind === 'pdfs' ? 'pdfs' : 'images';
      if (process.env.ZHIJIAN_TEST_PICK) {
        try {
          const pick = JSON.parse(fs.readFileSync(process.env.ZHIJIAN_TEST_PICK, 'utf8'));
          const arr = Array.isArray(pick[kind]) ? pick[kind] : [];
          return { ok: true, data: p.multiple === false ? arr.slice(0, 1) : arr };
        } catch {}
      }
      const multiple = p.multiple !== false;
      const r = await dialog.showOpenDialog(mainWindow || undefined, {
        title: kind === 'pdfs' ? '选择 PDF 文件' : '选择图片',
        buttonLabel: '选择',
        properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: filtersFor(kind),
      });
      return { ok: true, data: r.canceled ? [] : r.filePaths };
    }
    if (action === 'expand') {
      const kind = p.kind === 'pdfs' ? 'pdfs' : 'images';
      const paths = Array.isArray(p.paths) ? p.paths : [];
      const files = await expandInputs(paths, kind === 'images', kind === 'pdfs');
      return { ok: true, data: files };
    }
    if (action === 'choose-folder') {
      if (process.env.ZHIJIAN_TEST_PICK) {
        try {
          const pick = JSON.parse(fs.readFileSync(process.env.ZHIJIAN_TEST_PICK, 'utf8'));
          if (pick.folder) return { ok: true, data: pick.folder };
        } catch {}
      }
      const r = await dialog.showOpenDialog(mainWindow || undefined, {
        title: p.title || '选择文件夹',
        buttonLabel: '选择',
        properties: ['openDirectory'],
        defaultPath: typeof p.current === 'string' && p.current ? p.current : undefined,
      });
      return { ok: true, data: r.canceled ? '' : r.filePaths[0] || '' };
    }
    if (action === 'choose-out-dir') {
      if (process.env.ZHIJIAN_TEST_PICK) {
        try {
          const pick = JSON.parse(fs.readFileSync(process.env.ZHIJIAN_TEST_PICK, 'utf8'));
          if (pick.outDir) return { ok: true, data: pick.outDir };
        } catch {}
      }
      const r = await dialog.showOpenDialog(mainWindow || undefined, {
        title: '选择输出文件夹',
        buttonLabel: '选择',
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: typeof p.current === 'string' && p.current ? p.current : undefined,
      });
      return { ok: true, data: r.canceled ? '' : r.filePaths[0] || '' };
    }
    if (action === 'save-settings') {
      const next = saveSettings(p.patch || {});
      buildMenu();
      return { ok: true, data: next };
    }
    if (action === 'run') {
      const data = await runTool(p, event);
      return { ok: true, data };
    }
    if (action === 'open-path') {
      if (typeof p.target !== 'string' || !p.target) throw new UserError('BAD_PATH', '路径为空');
      if (p.mode === 'reveal') {
        shell.showItemInFolder(p.target);
      } else {
        const err = await shell.openPath(p.target);
        if (err) throw new UserError('OPEN_FAILED', `无法打开：${err}`);
      }
      return { ok: true, data: null };
    }
    if (action === 'history-list') return { ok: true, data: history ? history.load() : [] };
    if (action === 'history-clear') { if (history) history.clear(); return { ok: true, data: null }; }
    if (action === 'check-update') {
      const r = await checkUpdate({ current: app.getVersion(), platform: process.platform });
      return { ok: true, data: r };
    }
    if (action === 'open-url') {
      const url = String(p.url || '');
      if (!/^https:\/\/(www\.)?jianqingteng\.com\//.test(url)) throw new UserError('BAD_URL', '只能打开青藤坊官网链接');
      await shell.openExternal(url);
      return { ok: true, data: null };
    }
    throw new UserError('BAD_ACTION', '未知操作');
  } catch (err) {
    const u = toUserError(err);
    return { ok: false, error: { code: u.code || 'ERROR', message: u.message || '操作失败', detail: u.detail ? String(u.detail) : undefined } };
  }
});

app.whenReady().then(() => {
  settings = loadSettings();
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  history = createHistory(app.getPath('userData'), 80);
  usage = createUsage({
    dataDir: app.getPath('userData'),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    getLocale: () => resolvedLang(),
    disabled: process.env.ZHIJIAN_USAGE_DISABLED === '1' || !app.isPackaged,
  });
  usage.start();
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  try {
    if (usage) {
      usage.stop();
      usage.flush();
    }
  } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
