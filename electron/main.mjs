import { app, BrowserWindow, dialog, ipcMain, Menu, shell, clipboard, powerMonitor } from 'electron';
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
import { pdfToWord, compressOffice } from '../src/core/doc-tools.mjs';
import { baseOf, extOf } from '../src/core/files.mjs';
import { toUserError, UserError } from '../src/core/errors.mjs';
import { expandInputs, baseOutDir, numOr } from '../src/core/inputs.mjs';
import { loadSettingsFrom, saveSettingsTo, DEFAULT_SETTINGS } from '../src/core/settings.mjs';
import { checkUpdate } from '../src/core/update.mjs';
import { createUsage } from '../src/core/usage.mjs';
import { createHistory } from '../src/core/history.mjs';
import { MAX_HTML_BYTES, MAX_HTML_SAVE_BYTES, MAX_HTML_IMAGE_BYTES, isHtmlFile, decodeHtmlBuffer, encodeHtml, defaultEditedPath, detectScriptHeavy } from '../src/core/html-tools.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const __ROOT = path.resolve(__dirname, '..');
const IMAGE_TOOLS = new Set(['image-compress', 'image-convert', 'image-to-pdf']);
const PDF_TOOLS = new Set(['pdf-merge', 'pdf-split', 'pdf-to-images', 'pdf-compress', 'pdf-to-word']);
const OFFICE_TOOLS = new Map([
  ['docx-compress', { kind: 'docx', exts: ['.docx'] }],
  ['pptx-compress', { kind: 'pptx', exts: ['.pptx'] }],
  ['xlsx-compress', { kind: 'xlsx', exts: ['.xlsx'] }],
]);
const ALL_TOOLS = new Set([...IMAGE_TOOLS, ...PDF_TOOLS, ...OFFICE_TOOLS.keys()]);
const WEBSITE_BASE = 'https://www.jianqingteng.com/qingtengfang';

if (process.env.ZHIJIAN_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.ZHIJIAN_DATA_DIR));
}
app.setName('指间轻转');
// 改名后延续旧版的设置与历史（旧数据目录为「纸间」）；不改 slug / appId / 网站链接。
try {
  if (!process.env.ZHIJIAN_DATA_DIR) {
    const base = app.getPath('appData');
    const next = path.join(base, '指间轻转');
    const old = path.join(base, '纸间');
    if (!fs.existsSync(next) && fs.existsSync(old)) fs.cpSync(old, next, { recursive: true });
  }
} catch {}

let mainWindow = null;
let usage = null;
let settings = { ...DEFAULT_SETTINGS };
let history = null;
let quitting = false;
let quitFlushed = false;

function usageLocked() {
  return process.env.ZHIJIAN_USAGE_DISABLED === '1' || !app.isPackaged;
}

// 活跃区间开始：窗口可见且获得焦点时优先记 foreground。
function usageBeginVisible() {
  if (!usage || !usage.isEnabled()) return;
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible()) return;
  usage.activeStart(mainWindow.isFocused() ? 'foreground' : 'visible');
}
function usageResumeIfVisible() {
  if (!usage || !usage.isEnabled()) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) usageBeginVisible();
}

function loadSettings() {
  return loadSettingsFrom(app.getPath('userData'));
}
function saveSettings(patch) {
  settings = saveSettingsTo(app.getPath('userData'), settings, patch);
  return settings;
}

function resolvedLang() {
  if (settings.lang === 'system') return String(app.getLocale() || 'zh-CN').toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN';
  return settings.lang;
}

async function runTool(payload, event) {
  const tool = payload && payload.tool;
  if (!ALL_TOOLS.has(tool)) throw new UserError('BAD_TOOL', '未知的工具');
  const rawFiles = Array.isArray(payload.files) ? payload.files : [];
  const wantImages = IMAGE_TOOLS.has(tool);
  const wantPdfs = PDF_TOOLS.has(tool);
  const officeSpec = OFFICE_TOOLS.get(tool);
  const files = await expandInputs(rawFiles, wantImages, wantPdfs, officeSpec ? { officeExts: officeSpec.exts } : undefined);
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
  const outDir = baseOutDir(options, files, resolvedLang());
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
  } else if (tool === 'pdf-to-word') {
    result = await pdfToWord(files[0], { ...ctx });
  } else if (officeSpec) {
    result = await compressOffice(files, { ...ctx, kind: officeSpec.kind });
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
  const title = tool === 'pdf-merge' ? `${files.length} 个 PDF 合并`
    : tool === 'pdf-to-word' ? `${firstBase} 转 Word`
    : tool === 'image-to-pdf' ? `${files.length} 张图片转 PDF`
    : officeSpec ? `${files.length} 个 ${officeSpec.kind.toUpperCase()} 无损压缩`
    : firstBase;
  const notes = Array.isArray(result.warnings) ? result.warnings : [];
  const summary = `${files.length} 个文件 · 输出 ${outputs.length} 个${failed ? ` · 失败 ${failed}` : ''}`;
  let hist = null;
  if (history) {
    try {
      hist = history.add({
        tool, title, base: firstBase, summary, outputs, outDir,
        inputs: total, failed,
        inputCount: total, outputCount: outputs.length,
      });
    } catch {}
  }
  return { ok: true, tool, outDir, files, total, failed, outputs, result, historyItem: hist, notes };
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
        { role: 'about', label: zh ? '关于指间轻转' : 'About Zhijian Qingzhuan' },
        { type: 'separator' },
        { role: 'hide', label: zh ? '隐藏指间轻转' : 'Hide Zhijian Qingzhuan' },
        { role: 'hideOthers', label: zh ? '隐藏其他' : 'Hide Others' },
        { role: 'unhide', label: zh ? '全部显示' : 'Show All' },
        { type: 'separator' },
        { role: 'quit', label: zh ? '退出指间轻转' : 'Quit Zhijian Qingzhuan' },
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
  // 统计活跃区间：窗口可见才计入；隐藏/最小化/关窗只结束活跃，不产生 exit。
  mainWindow.on('show', () => usageBeginVisible());
  mainWindow.on('focus', () => usageBeginVisible());
  mainWindow.on('blur', () => { if (usage) usage.activeEnd('other'); });
  mainWindow.on('hide', () => { if (usage) usage.activeEnd('hidden'); });
  mainWindow.on('minimize', () => { if (usage) usage.activeEnd('minimized'); });
  mainWindow.on('restore', () => usageResumeIfVisible());
  mainWindow.on('close', () => { if (usage) usage.activeEnd('window_closed'); });
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (mod && !input.alt && !input.shift && (input.key || '').toLowerCase() === 'v') {
      event.preventDefault();
      try { mainWindow.webContents.send('zhijian:paste-clipboard'); } catch {}
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\/(www\.)?jianqingteng\.com\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });
  mainWindow.loadFile(path.join(__ROOT, 'src', 'renderer', 'index.html'));
  mainWindow.on('closed', () => {
    if (usage) usage.activeEnd('window_closed');
    mainWindow = null;
  });
}

function filtersFor(kind) {
  if (kind === 'images') return [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'tif', 'tiff', 'avif'] }];
  if (kind === 'pdfs') return [{ name: 'PDF', extensions: ['pdf'] }];
  if (kind === 'docx') return [{ name: 'Word 文档', extensions: ['docx'] }];
  if (kind === 'pptx') return [{ name: 'PowerPoint 演示文稿', extensions: ['pptx'] }];
  if (kind === 'xlsx') return [{ name: 'Excel 工作簿', extensions: ['xlsx'] }];
  if (kind === 'html') return [{ name: 'HTML 网页', extensions: ['html', 'htm'] }];
  return [];
}

// 测试钩子：ZHIJIAN_TEST_SHELL_LOG 指向文件时，把“打开结果/打开文件夹/打开官网”记录到该文件，不拉起系统窗口。
function testShellLog(entry) {
  const logFile = process.env.ZHIJIAN_TEST_SHELL_LOG;
  if (!logFile) return false;
  try { fs.appendFileSync(logFile, JSON.stringify({ ...entry, t: Date.now() }) + '\n'); } catch {}
  return true;
}

ipcMain.handle('zhijian:invoke', async (event, action, payload) => {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};
    if (action === 'state') {
      return {
        ok: true, data: {
          version: app.getVersion(), platform: process.platform, isMac: process.platform === 'darwin',
          settings, userData: app.getPath('userData'), defaultOutHint: path.join(app.getPath('documents') || app.getPath('home'), resolvedLang() === 'en-US' ? 'Zhijian Qingzhuan Output' : '指间轻转输出'),
          usageLocked: usageLocked(),
        },
      };
    }
    if (action === 'choose-files') {
      const kind = ['pdfs', 'docx', 'pptx', 'xlsx', 'html'].includes(p.kind) ? p.kind : 'images';
      if (process.env.ZHIJIAN_TEST_PICK) {
        try {
          const pick = JSON.parse(fs.readFileSync(process.env.ZHIJIAN_TEST_PICK, 'utf8'));
          const arr = Array.isArray(pick[kind]) ? pick[kind] : [];
          return { ok: true, data: p.multiple === false ? arr.slice(0, 1) : arr };
        } catch {}
      }
      const multiple = p.multiple !== false;
      const r = await dialog.showOpenDialog(mainWindow || undefined, {
        title: kind === 'pdfs' ? '选择 PDF 文件' : kind === 'docx' ? '选择 Word 文档' : kind === 'pptx' ? '选择 PPT 文件' : kind === 'xlsx' ? '选择 Excel 文件' : kind === 'html' ? '选择 HTML 文件' : '选择图片',
        buttonLabel: '选择',
        properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        filters: filtersFor(kind),
      });
      return { ok: true, data: r.canceled ? [] : r.filePaths };
    }
    if (action === 'expand') {
      const kind = ['pdfs', 'docx', 'pptx', 'xlsx', 'html'].includes(p.kind) ? p.kind : 'images';
      const paths = Array.isArray(p.paths) ? p.paths : [];
      if (kind === 'html') {
        const files = [];
        for (const fp of paths) {
          try {
            const st = await fsp.stat(fp);
            if (st.isFile() && isHtmlFile(fp)) files.push(fp);
          } catch {}
        }
        return { ok: true, data: files.slice(0, 1) };
      }
      const officeExts = kind === 'docx' ? ['.docx'] : kind === 'pptx' ? ['.pptx'] : kind === 'xlsx' ? ['.xlsx'] : undefined;
      const files = await expandInputs(paths, kind === 'images', kind === 'pdfs', officeExts ? { officeExts } : undefined);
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
    if (action === 'import-clipboard') {
      const out = [];
      const seen = new Set();
      const addUri = (raw) => {
        const s = String(raw || '').trim();
        if (!s) return;
        for (const line of s.split(/\r?\n/)) {
          const t = line.trim();
          if (!t || t.startsWith('#')) continue;
          try {
            const u = new URL(t);
            if (u.protocol !== 'file:') continue;
            let fp = decodeURIComponent(u.pathname);
            if (/^\/[A-Za-z]:/.test(fp)) fp = fp.slice(1);
            if (fp && !seen.has(fp) && fs.existsSync(fp)) { seen.add(fp); out.push(fp); }
          } catch {}
        }
      };
      for (const fmt of ['public.file-url', 'text/uri-list']) {
        try { addUri(clipboard.read(fmt)); } catch {}
      }
      if (!out.length) {
        try {
          const img = clipboard.readImage();
          if (img && !img.isEmpty()) {
            const dir = path.join(app.getPath('temp'), 'zhijian-paste');
            await fsp.mkdir(dir, { recursive: true });
            const file = path.join(dir, `pasted-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`);
            await fsp.writeFile(file, img.toPNG());
            out.push(file);
          }
        } catch {}
      }
      return { ok: true, data: out };
    }
    if (action === 'save-settings') {
      const prevUsage = settings.usage;
      const next = saveSettings(p.patch || {});
      if (usage && typeof p.patch === 'object' && p.patch && typeof p.patch.usage === 'boolean' && next.usage !== prevUsage) {
        usage.setEnabled(next.usage);
        if (next.usage) usage.start();
      }
      buildMenu();
      return { ok: true, data: next };
    }
    if (action === 'html-load') {
      const target = typeof p.path === 'string' ? p.path : '';
      if (!target || !isHtmlFile(target)) throw new UserError('BAD_HTML', '请选择 .html 或 .htm 文件');
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new UserError('OPEN_FAILED', '文件不存在或已被移动');
      const st = fs.statSync(target);
      if (st.size > MAX_HTML_BYTES) throw new UserError('TOO_LARGE', 'HTML 文件超过 8 MB，暂时无法编辑');
      const buf = fs.readFileSync(target);
      const html = decodeHtmlBuffer(buf);
      return { ok: true, data: { path: target, dir: path.dirname(target), name: baseOf(target), html, size: st.size, scriptHeavy: detectScriptHeavy(html) } };
    }
    if (action === 'html-pick-image') {
      let file = '';
      if (process.env.ZHIJIAN_TEST_PICK) {
        try {
          const pick = JSON.parse(fs.readFileSync(process.env.ZHIJIAN_TEST_PICK, 'utf8'));
          if (typeof pick.htmlImage === 'string') file = pick.htmlImage;
        } catch {}
      }
      if (!file) {
        const r = await dialog.showOpenDialog(mainWindow || undefined, { title: '选择替换图片', buttonLabel: '选择', properties: ['openFile'], filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg'] }] });
        file = r.canceled ? '' : (r.filePaths[0] || '');
      }
      if (!file) return { ok: true, data: null };
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new UserError('OPEN_FAILED', '图片不存在');
      const st = fs.statSync(file);
      if (st.size > MAX_HTML_IMAGE_BYTES) throw new UserError('TOO_LARGE', '图片超过 5 MB，请先压缩后再替换');
      const ext = extOf(file);
      const mime = ({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' })[ext] || 'image/png';
      const dataUrl = `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`;
      return { ok: true, data: { dataUrl, name: baseOf(file), size: st.size } };
    }
    if (action === 'html-choose-save') {
      const source = typeof p.source === 'string' ? p.source : '';
      const suggested = source ? defaultEditedPath(source, (f) => fs.existsSync(f)) : path.join(app.getPath('documents') || app.getPath('home'), 'edited.html');
      if (process.env.ZHIJIAN_TEST_PICK) {
        try {
          const pick = JSON.parse(fs.readFileSync(process.env.ZHIJIAN_TEST_PICK, 'utf8'));
          if (typeof pick.htmlSave === 'string') return { ok: true, data: pick.htmlSave };
        } catch {}
      }
      const r = await dialog.showSaveDialog(mainWindow || undefined, { title: '另存为 HTML', buttonLabel: '保存', defaultPath: suggested, filters: [{ name: 'HTML 网页', extensions: ['html', 'htm'] }] });
      return { ok: true, data: r.canceled ? '' : (r.filePath || '') };
    }
    if (action === 'html-save') {
      const source = typeof p.source === 'string' ? p.source : '';
      const html = typeof p.html === 'string' ? p.html : '';
      let out = typeof p.outputPath === 'string' && p.outputPath ? p.outputPath : '';
      if (!out) {
        if (!source) throw new UserError('BAD_PATH', '缺少源文件路径');
        out = defaultEditedPath(source, (f) => fs.existsSync(f));
      }
      if (source && path.resolve(out) === path.resolve(source) && p.confirmOverwrite !== true) {
        throw new UserError('OVERWRITE_SOURCE', '不能直接覆盖原文件，请另存一份或二次确认');
      }
      const bytes = encodeHtml(html);
      if (bytes.length > MAX_HTML_SAVE_BYTES) throw new UserError('TOO_LARGE', '编辑后的 HTML 超过 64 MB，无法保存');
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.writeFile(out, bytes);
      let hist = null;
      if (history) {
        try {
          hist = history.add({
            tool: 'html-edit', title: baseOf(source || out), base: baseOf(out),
            summary: '1 个文件 · 输出 1 个', outputs: [out], outDir: path.dirname(out),
            inputs: 1, failed: 0, inputCount: 1, outputCount: 1,
          });
      } catch {}
      }
      if (usage) usage.action('save_result', { tool: 'html-edit', ok: true });
      return { ok: true, data: { path: out, outDir: path.dirname(out), name: baseOf(out), size: bytes.length, historyItem: hist } };
    }
    if (action === 'run') {
      const toolName = typeof p.tool === 'string' && /^[a-z0-9-]{1,32}$/.test(p.tool) ? p.tool : 'unknown';
      try {
        const data = await runTool(p, event);
        if (usage) usage.action('run_tool', { tool: toolName, ok: true });
        return { ok: true, data };
      } catch (err) {
        if (usage) usage.action('run_tool', { tool: toolName, ok: false });
        throw err;
      }
    }
    if (action === 'open-path') {
      if (typeof p.target !== 'string' || !p.target) throw new UserError('BAD_PATH', '路径为空');
      if (!fs.existsSync(p.target)) throw new UserError('OPEN_FAILED', `无法打开：路径不存在（可能已被移动或删除）`);
      const logged = testShellLog({ action: p.mode === 'reveal' ? 'reveal' : 'open', target: p.target });
      if (p.mode === 'reveal') {
        if (!logged) shell.showItemInFolder(p.target);
      } else {
        if (!logged) {
          const err = await shell.openPath(p.target);
          if (err) throw new UserError('OPEN_FAILED', `无法打开：${err}`);
        }
      }
      return { ok: true, data: null };
    }
    if (action === 'history-list') return { ok: true, data: history ? history.load() : [] };
    if (action === 'history-clear') { if (history) history.clear(); return { ok: true, data: null }; }
    if (action === 'check-update') {
      // 测试钩子：ZHIJIAN_TEST_OFFLINE=1 时让更新检查走真实的“网络失败”分支，便于离线环境验证界面不崩。
      const offline = process.env.ZHIJIAN_TEST_OFFLINE === '1';
      const r = await checkUpdate({
        current: app.getVersion(),
        platform: process.platform,
        ...(offline ? { fetchImpl: async () => { throw new Error('offline (test hook)'); } } : {}),
      });
      return { ok: true, data: r };
    }
    if (action === 'open-url') {
      const url = String(p.url || '');
      if (!/^https:\/\/(www\.)?jianqingteng\.com\//.test(url)) throw new UserError('BAD_URL', '只能打开青藤坊官网链接');
      if (!testShellLog({ action: 'open-url', target: url })) await shell.openExternal(url);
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
    disabled: usageLocked(),
    enabled: settings.usage !== false,
  });
  usage.start();
  // 系统休眠/锁屏/关机：结束当前活跃区间；恢复时若窗口可见重新开始。
  try {
    powerMonitor.on('suspend', () => { if (usage) usage.activeEnd('suspend'); });
    powerMonitor.on('lock-screen', () => { if (usage) usage.activeEnd('lock'); });
    powerMonitor.on('resume', () => usageResumeIfVisible());
    powerMonitor.on('unlock-screen', () => usageResumeIfVisible());
    powerMonitor.on('shutdown', (event) => {
      if (!usage || !usage.isEnabled() || quitting) return;
      try { if (event && typeof event.preventDefault === 'function') event.preventDefault(); } catch {}
      quitting = true;
      usage.shutdown({ reason: 'quit', timeoutMs: 800 }).catch(() => {}).finally(() => {
        quitting = false;
        quitFlushed = true;
        app.quit();
      });
    });
  } catch {}
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// 退出前尽力 flush（限时，不阻塞退出）：preventDefault 等 shutdown 完成后再真正退出。
app.on('before-quit', (event) => {
  if (quitFlushed || quitting) return;
  if (!usage || !usage.isEnabled()) return;
  event.preventDefault();
  quitting = true;
  const finish = () => {
    quitting = false;
    quitFlushed = true;
    app.quit();
  };
  usage.shutdown({ reason: 'quit', timeoutMs: 1500 }).catch(() => {}).finally(finish);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
