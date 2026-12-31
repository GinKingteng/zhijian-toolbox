import { app, BrowserWindow, dialog, ipcMain, Menu, shell, clipboard, powerMonitor, net, session, nativeTheme } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import {
  compressImages, convertImages, imagesToPdf,
} from '../src/core/image-tools.mjs';
import {
  mergePdfs, splitPdf, pdfToImages, compressPdf,
} from '../src/core/pdf-tools.mjs';
import { pdfToWord, compressOffice } from '../src/core/doc-tools.mjs';
import * as mediaExtra from '../src/core/media-extra.mjs';
import * as pdfExtra from '../src/core/pdf-extra.mjs';
import * as officeExtra from '../src/core/office-extra.mjs';
import * as ocrTools from '../src/core/ocr-tools.mjs';
import * as fileTools from '../src/core/file-tools.mjs';
import * as tableTools from '../src/core/table-tools.mjs';
import * as pdfInspect from '../src/core/pdf-inspect.mjs';
import * as photoId from '../src/core/photo-id.mjs';
import { baseOf, extOf, IMAGE_EXTS } from '../src/core/files.mjs';
import { toUserError, errorCodeOf, UserError } from '../src/core/errors.mjs';
import { expandInputs, numOr, OUTPUT_FOLDERS, MAX_FILES } from '../src/core/inputs.mjs';
import { loadSettingsFrom, saveSettingsTo, DEFAULT_SETTINGS, usageAllowed } from '../src/core/settings.mjs';
import { checkUpdate } from '../src/core/update.mjs';
import { createUsage } from '../src/core/usage.mjs';
import { createHistory, HISTORY_MAX } from '../src/core/history.mjs';
import { createPresets, PRESET_IMPORT_MAX_BYTES } from '../src/core/presets.mjs';
import { installOfficeComponent, officeExecutableIn } from '../src/core/component-install.mjs';
import { TOOLS, CATEGORIES, TOOL_MAP } from '../src/core/tool-catalog.mjs';
import { resolveTitlebarTone, titleBarOverlayForTone, windowChromeOptions, shouldInstallAppMenu } from '../src/core/window-chrome.mjs';
import { normalizeOptions, normalizeResult, statusOf, buildHistoryRecord } from '../src/core/run-utils.mjs';
import { MAX_HTML_BYTES, MAX_HTML_SAVE_BYTES, MAX_HTML_IMAGE_BYTES, isHtmlFile, decodeHtmlBuffer, encodeHtml, defaultEditedPath, detectScriptHeavy } from '../src/core/html-tools.mjs';
import {
  readTable, defaultExportPath, ensureExportExtension, assertExportTarget,
  exportHtmlFile, exportFolder, exportZip, exportPng, exportPdf,
  openUrlHtml, createHtmlTemplate, loadHtmlEntry, inlineHtmlLocalAssets, EXPORT_FORMATS,
} from './html-export.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const __ROOT = path.resolve(__dirname, '..');
const requireFromRoot = createRequire(path.join(__ROOT, 'package.json'));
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
let presets = null;
let quitting = false;
let quitFlushed = false;

// 任务运行：主进程全局同时只跑 1 个 run（FIFO）；taskKey → 运行状态（含取消标志与 AbortController）。
const activeRuns = new Map();
let runQueue = Promise.resolve();
// 正在进行的可选组件安装（目前只有 C2）：id → { controller, sender }
const componentInstalls = new Map();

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

function documentsDir() {
  try { return app.getPath('documents') || app.getPath('home'); } catch { return app.getPath('home'); }
}
function defaultOutDir() {
  return path.join(documentsDir(), resolvedLang() === 'en-US' ? OUTPUT_FOLDERS.en : OUTPUT_FOLDERS.zh);
}
function expandHome(dir) {
  if (typeof dir !== 'string') return '';
  let d = dir.trim();
  if (!d) return '';
  if (d === '~') d = app.getPath('home');
  else if (d.startsWith('~/') || d.startsWith('~\\')) d = path.join(app.getPath('home'), d.slice(2));
  return d;
}
/** 输出目录：options.outDir、设置里的 outputDir；都未指定时用第一个源文件同级的「指间轻转输出」。 */
function resolveOutDir(options, files) {
  const chosen = expandHome(options && typeof options.outDir === 'string' ? options.outDir : '');
  const configured = expandHome(settings && typeof settings.outputDir === 'string' ? settings.outputDir : '');
  let dir;
  if (chosen || configured) dir = path.resolve(chosen || configured);
  else {
    const pick = readTestPick();
    const picked = pick && typeof pick.outDir === 'string' ? pick.outDir : '';
    const first = Array.isArray(files) && typeof files[0] === 'string' ? files[0] : '';
    const baseDir = first && path.isAbsolute(first) ? path.dirname(first) : '';
    const folder = resolvedLang() === 'en-US' ? OUTPUT_FOLDERS.en : OUTPUT_FOLDERS.zh;
    dir = path.resolve(picked || path.join(baseDir || documentsDir(), folder));
  }
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

/** 只读地推算输出目录（用于预览等场景，不创建目录）。与 resolveOutDir 的取值规则一致。 */
function suggestedOutDir(options, files) {
  const chosen = expandHome(options && typeof options.outDir === 'string' ? options.outDir : '');
  const configured = expandHome(settings && typeof settings.outputDir === 'string' ? settings.outputDir : '');
  if (chosen || configured) return path.resolve(chosen || configured);
  const first = Array.isArray(files) && typeof files[0] === 'string' ? files[0] : '';
  const baseDir = first && path.isAbsolute(first) ? path.dirname(first) : '';
  const folder = resolvedLang() === 'en-US' ? OUTPUT_FOLDERS.en : OUTPUT_FOLDERS.zh;
  return path.resolve(path.join(baseDir || documentsDir(), folder));
}

// ───────────────────────────── 组件检测 ─────────────────────────────

function findResource(relPaths) {
  const roots = [];
  const push = (r) => { if (r && !roots.includes(r)) roots.push(r); };
  if (process.env.ZHIJIAN_RESOURCES) push(path.resolve(process.env.ZHIJIAN_RESOURCES));
  push(path.join(__ROOT, 'resources'));
  if (process.resourcesPath) {
    push(path.join(process.resourcesPath, 'resources'));
    push(process.resourcesPath);
    push(path.join(process.resourcesPath, 'app.asar.unpacked', 'resources'));
    push(path.join(process.resourcesPath, 'app', 'resources'));
  }
  for (const root of roots) {
    for (const rel of relPaths) {
      const p = path.join(root, rel);
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return '';
}
function isExecutableFile(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}
function hasSwiftc() {
  return isExecutableFile('/usr/bin/swiftc') || isExecutableFile('/usr/local/bin/swiftc');
}
function canResolveModule(id) {
  try { requireFromRoot.resolve(id); return true; } catch { return false; }
}

function componentRoot() {
  return path.join(app.getPath('userData'), 'components');
}
/** 把已装在用户数据目录里的组件接入当前进程（设置 ZHIJIAN_LIBREOFFICE），重启后也能直接用。 */
function activateInstalledComponents() {
  try {
    const exe = officeExecutableIn(componentRoot(), process.platform);
    if (exe) { try { fs.accessSync(exe); process.env.ZHIJIAN_LIBREOFFICE = exe; } catch {} }
  } catch {}
}

export function detectComponents() {
  const list = [];
  const isMac = process.platform === 'darwin';
  const isWin = process.platform === 'win32';

  // C1 OCR：macOS 内置 Vision 助手（resources/bin/ocr-macos 或 ocr-macos.swift）；Windows 系统 OCR 脚本。
  if (isMac) {
    const bin = findResource(['bin/ocr-macos', 'ocr-macos']);
    const swift = findResource(['ocr-macos.swift', 'bin/ocr-macos.swift']);
    if ((bin && isExecutableFile(bin)) || (swift && hasSwiftc())) {
      list.push({ id: 'C1', name: '文字识别（OCR）', status: 'ready', installable: false, detail: '使用 macOS 内置 Vision 识别（本机处理，离线可用）' });
    } else {
      list.push({ id: 'C1', name: '文字识别（OCR）', status: 'missing', installable: false, detail: '当前客户端缺少文字识别能力，请重新安装应用' });
    }
  } else if (isWin) {
    const ps1 = findResource(['ocr-win.ps1', 'bin/ocr-win.ps1']);
    if (ps1) {
      list.push({ id: 'C1', name: '文字识别（OCR）', status: 'ready', installable: false, detail: '使用 Windows 系统内置 OCR（本机处理，离线可用）' });
    } else {
      list.push({ id: 'C1', name: '文字识别（OCR）', status: 'missing', installable: false, detail: '当前客户端缺少文字识别能力，请重新安装应用' });
    }
  } else {
    list.push({ id: 'C1', name: '文字识别（OCR）', status: 'missing', installable: false, detail: '当前系统暂不支持文字识别' });
  }

  // C2 Office 转换（LibreOffice）。
  let lo = '';
  try { lo = officeExtra.detectLibreOffice() || ''; } catch {}
  if (lo) list.push({ id: 'C2', name: 'Office 转换', status: 'ready', installable: true, detail: '已安装，可用于 Office 转 PDF 与旧版文档转换' });
  else list.push({ id: 'C2', name: 'Office 转换', status: 'missing', installable: true, detail: '还没安装：用于把 Office 文件转成 PDF，以及转换旧版 .doc / .xls / .ppt 文件。' });

  // C3 高清文档渲染：内置 pdfjs + @napi-rs/canvas + sharp。
  const c3deps = ['pdfjs-dist', '@napi-rs/canvas', 'sharp'];
  const c3missing = c3deps.filter((d) => !canResolveModule(d));
  if (c3missing.length === 0) {
    list.push({ id: 'C3', name: '高清文档渲染', status: 'ready', installable: false, detail: '已随应用提供' });
  } else {
    list.push({ id: 'C3', name: '高清文档渲染', status: 'missing', installable: false, detail: '当前客户端缺少高清文档渲染能力，请重新安装应用' });
  }

  // C4 图片格式扩展：内置 sharp 的 HEIF / AVIF / TIFF / GIF 解码能力。
  let c4 = { status: 'missing', detail: '当前客户端缺少扩展图片格式能力，请重新安装应用' };
  try {
    const sharp = requireFromRoot('sharp');
    const fmts = (sharp && sharp.format) || {};
    // sharp 里 AVIF 是 HEIF 的别名（sharp.format.avif 为 undefined，sharp.format.heif.output.alias 含 avif）。
    const want = [['heif', 'HEIF/AVIF'], ['tiff', 'TIFF'], ['gif', 'GIF']];
    const missing = want.filter(([k]) => !(fmts[k] && fmts[k].input && (fmts[k].input.buffer || fmts[k].input.file))).map(([, label]) => label);
    const heifAlias = fmts.heif && fmts.heif.output && Array.isArray(fmts.heif.output.alias) ? fmts.heif.output.alias : [];
    if (!missing.includes('HEIF/AVIF') && !heifAlias.includes('avif')) missing.push('AVIF');
    if (missing.length === 0) c4 = { status: 'ready', detail: '内置 sharp 支持 AVIF / TIFF / GIF，已随应用提供（HEIC 未内置）' };
    else c4 = { status: 'missing', detail: '当前客户端缺少可用的图片扩展格式，请重新安装应用' };
  } catch {}
  list.push({ id: 'C4', name: '图片格式扩展', status: c4.status, installable: false, detail: c4.detail });

  // C5 字体资源包：使用系统字体，无需额外安装。
  list.push({ id: 'C5', name: '字体资源包', status: 'ready', installable: false, detail: '使用系统自带字体，无需额外安装' });

  return list;
}

// ───────────────────────────── 输入选择/展开 ─────────────────────────────

const KIND_SPECS = {
  images: { wantImages: true },
  pdfs: { wantPdfs: true },
  docx: { officeExts: ['.docx'] },
  pptx: { officeExts: ['.pptx'] },
  xlsx: { officeExts: ['.xlsx'] },
  office: { officeExts: ['.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt'] },
  'office-legacy': { officeExts: ['.doc', '.xls', '.ppt'] },
  'images-pdf': { wantImages: true, wantPdfs: true },
  any: { wantAll: true },
  html: { html: true },
  tables: { officeExts: ['.xlsx', '.csv', '.tsv'] },
  texts: { officeExts: ['.txt', '.md', '.csv', '.tsv', '.json', '.log', '.markdown'] },
};
const KIND_KEYS = Object.keys(KIND_SPECS);
function kindOf(kind) { return KIND_KEYS.includes(kind) ? kind : 'images'; }

function filtersFor(kind) {
  // 选择器白名单与 files.mjs 的 isImage / 目录 kind 同源，避免三处漂移。
  const IMG = [...IMAGE_EXTS].map((e) => e.replace(/^\./, ''));
  switch (kind) {
    case 'images': return [{ name: '图片', extensions: IMG }];
    case 'pdfs': return [{ name: 'PDF', extensions: ['pdf'] }];
    case 'docx': return [{ name: 'Word 文档', extensions: ['docx'] }];
    case 'pptx': return [{ name: 'PowerPoint 演示文稿', extensions: ['pptx'] }];
    case 'xlsx': return [{ name: 'Excel 工作簿', extensions: ['xlsx'] }];
    case 'office': return [{ name: 'Office 文档', extensions: ['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt'] }];
    case 'office-legacy': return [{ name: '旧版 Office 文档', extensions: ['doc', 'xls', 'ppt'] }];
    case 'images-pdf': return [{ name: '图片与 PDF', extensions: [...IMG, 'pdf'] }];
    case 'html': return [{ name: '网页与压缩包', extensions: ['html', 'htm', 'zip'] }];
    case 'tables': return [{ name: '表格', extensions: ['xlsx', 'csv', 'tsv'] }];
    case 'texts': return [{ name: '文本', extensions: ['txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'log'] }];
    case 'any': return [{ name: '所有文件', extensions: ['*'] }];
    default: return [{ name: '图片', extensions: IMG }];
  }
}
function pickTitleFor(kind) {
  switch (kind) {
    case 'pdfs': return '选择 PDF 文件';
    case 'docx': return '选择 Word 文档';
    case 'pptx': return '选择 PPT 文件';
    case 'xlsx': return '选择 Excel 文件';
    case 'office': return '选择 Office 文档';
    case 'office-legacy': return '选择旧版 Office 文档';
    case 'images-pdf': return '选择图片或 PDF 文件';
    case 'html': return '选择网页文件或压缩包';
    case 'tables': return '选择表格文件';
    case 'texts': return '选择文本文件';
    case 'any': return '选择文件';
    default: return '选择图片';
  }
}

function readTestPick() {
  const file = process.env.ZHIJIAN_TEST_PICK;
  if (!file) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch { return null; }
}

/** 测试钩子里取导出位置：可以是字符串，也可以是 {folder, file, <format>: ...} 对象；返回 undefined 表示没有指定。 */
function pickExportValue(raw, format) {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const keys = format === 'folder'
      ? ['folder', 'dir', 'directory', format, 'file', 'path', 'output']
      : [format, 'file', 'path', 'output', 'folder'];
    for (const key of keys) if (typeof raw[key] === 'string') return raw[key];
  }
  return undefined;
}

/** 测试钩子 ZHIJIAN_TEST_PICK：按 kind 键取路径；images-pdf / office 等复合类型在缺键时合并基础键。原样返回路径。 */
function testPickFor(kind) {
  const pick = readTestPick();
  if (!pick) return null;
  if (Array.isArray(pick[kind])) return pick[kind];
  const arr = (...keys) => keys.flatMap((k) => (Array.isArray(pick[k]) ? pick[k] : []));
  if (kind === 'images-pdf') return arr('images', 'pdfs');
  if (kind === 'office') return arr('office', 'docx', 'pptx', 'xlsx', 'office-legacy', 'doc', 'ppt', 'xls');
  if (kind === 'office-legacy') return arr('office-legacy', 'legacy');
  if (kind === 'tables') return arr('tables', 'xlsx', 'csv', 'tsv');
  if (kind === 'texts') return arr('texts', 'txt', 'md', 'csv', 'tsv', 'json', 'log');
  if (kind === 'any') return arr('any', 'files');
  return [];
}

/** 展开/过滤输入：html 只取一个；其余按 kind 递归展开文件夹（最多 300 个）。 */
async function expandFilesForKind(kind, rawPaths, opts = {}) {
  const k = kindOf(kind);
  const paths = Array.isArray(rawPaths) ? rawPaths.filter((x) => typeof x === 'string' && x.trim()) : [];
  if (k === 'html') {
    const files = [];
    for (const fp of paths) {
      try {
        const st = await fsp.stat(fp);
        if (st.isDirectory() || /\.zip$/i.test(fp) || (st.isFile() && isHtmlFile(fp))) files.push(fp);
      } catch {}
    }
    return files.slice(0, 1);
  }
  if (!paths.length) {
    if (opts.allowEmpty) return [];
    throw new UserError('NO_FILES', '请先选择或拖入文件');
  }
  const spec = KIND_SPECS[k];
  return expandInputs(paths, spec.wantImages === true, spec.wantPdfs === true, {
    officeExts: spec.officeExts,
    wantAll: spec.wantAll === true,
    maxFiles: MAX_FILES,
    signal: opts.signal,
    isCancelled: opts.isCancelled,
  });
}

// ───────────────────────────── 40 工具核心分派 ─────────────────────────────

function need(mod, name, label) {
  const fn = mod && mod[name];
  if (typeof fn !== 'function') throw new UserError('NOT_READY', `${label} 暂不可用：核心模块尚未就绪`);
  return fn;
}

/** 调用核心工具；opts 统一含 outDir / onProgress / signal。返回值交由 normalizeResult 归一。 */
async function callCore(toolId, files, o, ctx) {
  const { outDir, onProgress, signal } = ctx;
  const base = { outDir, onProgress, signal };
  const file = files[0];
  const pick = (...keys) => { const r = {}; for (const k of keys) r[k] = o[k]; return r; };

  switch (toolId) {
    // ── 图片 ──
    case 'image-compress': {
      const qualityMode = o.qualityMode === true;
      const outFormat = String(o.outFormat === undefined || o.outFormat === null ? 'keep' : o.outFormat);
      const preset = ['small', 'balanced', 'clear', 'max'].includes(o.preset) ? o.preset : 'balanced';
      if (qualityMode) {
        // 画质模式：按 preset 编码，不设目标、不缩尺寸，因此不校验 targetValue。
        return compressImages(files, { ...base, isCancelled: ctx.isCancelled, qualityMode: true, preset, outFormat, protectReadability: o.protectReadability !== false, platform: o.platform || 'none' });
      }
      let targetBytes = Number(o.targetBytes);
      if (!Number.isFinite(targetBytes) || targetBytes <= 0) {
        const unit = String(o.targetUnit || 'KB').toUpperCase() === 'MB' ? 1048576 : 1024;
        targetBytes = Math.round(Number(o.targetValue) * unit);
      }
      if (!Number.isFinite(targetBytes) || targetBytes < 1024) throw new UserError('BAD_TARGET', '请填写目标大小（至少 1 KB）');
      return compressImages(files, {
        ...base, isCancelled: ctx.isCancelled, targetBytes, outFormat,
        allowResize: o.allowResize !== false, preset, qualityMode: false, protectReadability: o.protectReadability !== false, platform: o.platform || 'none',
      });
    }
    case 'image-convert': {
      // 不在 main 里静默回退：未知格式交给核心统一抛 INVALID_FORMAT（与目录选项对齐）。
      const format = String(o.format === undefined || o.format === null ? 'webp' : o.format).trim().toLowerCase() || 'webp';
      const quality = Math.round(numOr(o.quality, 82, 40, 100));
      return convertImages(files, { ...base, format, quality, stripMeta: o.stripMeta === true });
    }
    case 'image-resize': {
      // 目录里 0 表示“不指定”（自动按比例）；核心模块要求 >0，这里把 0 归一为 undefined。
      const pos = (v) => (Number(v) > 0 ? Number(v) : undefined);
      const opts = { ...base, ...pick('mode', 'percent', 'allowEnlarge', 'format', 'quality'), width: pos(o.width), height: pos(o.height) };
      return need(mediaExtra, 'resizeImages', '图片改尺寸')(files, opts);
    }
    case 'image-crop-rotate':
      return need(mediaExtra, 'cropRotateImages', '裁剪与旋转')(files, {
        ...base, ...pick('left', 'top', 'right', 'bottom', 'flipH', 'flipV', 'format', 'quality'),
        rotate: Number(o.rotate) || 0,
      });
    case 'image-watermark':
      return need(mediaExtra, 'watermarkImages', '加水印')(files, {
        ...base, ...pick('text', 'imagePath', 'position', 'opacity', 'fontSize', 'color', 'format', 'quality', 'marginPct', 'imageWidthPct'),
      });
    case 'image-annotate':
      return need(mediaExtra, 'annotateImages', '标注打码')(files, { ...base, shapes: o.shapes, ...pick('format', 'quality') });
    case 'image-stitch':
      return need(mediaExtra, 'stitchImages', '拼接图片')(files, {
        ...base, ...pick('direction', 'gap', 'background', 'filename', 'format', 'quality', 'mode', 'cols', 'rows', 'bg'),
      });
    case 'image-gif': {
      const pos = (v) => (Number(v) > 0 ? Number(v) : undefined);
      return need(mediaExtra, 'processGifs', '动图处理')(files, {
        ...base, ...pick('mode', 'resizeMode', 'percent', 'allowEnlarge', 'format', 'quality'),
        width: pos(o.width),
      });
    }
    case 'image-to-pdf': {
      const filename = String(o.filename || '图片合集').trim() || '图片合集';
      const pageSize = o.pageSize === 'a4' ? 'a4' : 'auto';
      const orientation = ['portrait', 'landscape'].includes(o.orientation) ? o.orientation : 'auto';
      const marginMm = numOr(o.marginMm, 0, 0, 40);
      const quality = Math.round(numOr(o.quality, 86, 40, 100));
      return imagesToPdf(files, {
        ...base, filename, pageSize, orientation, marginMm, quality,
        perPage: String(o.perPage || '1'), pageNumbers: o.pageNumbers === true,
        // 页码格式白名单透传（目录与核心实现由开发包 E 补齐）；非法/缺省回退 n。
        pageNumberFormat: ['n', 'n/N', 'zh', 'zhN', 'en'].includes(o.pageNumberFormat) ? o.pageNumberFormat : 'n',
      });
    }
    case 'image-info':
      return need(mediaExtra, 'readImageInfo', '照片信息')(files, { ...base, stripMetadata: o.stripMetadata === true });
    case 'image-pipeline':
      return need(mediaExtra, 'multiStepImages', '多步处理')(files, { ...base, steps: o.steps, ...pick('format', 'quality') });

    // ── PDF ──
    case 'pdf-to-images': {
      // 支持 png / jpeg / webp；DPI 上限与目录一致为 600。未知格式由核心抛 INVALID_FORMAT。
      const rawFormat = String(o.format === undefined || o.format === null ? 'png' : o.format).trim().toLowerCase() || 'png';
      const format = rawFormat === 'jpg' ? 'jpeg' : rawFormat;
      const dpi = Math.round(numOr(o.dpi, 150, 72, 600));
      return pdfToImages(file, { ...base, format, dpi, ranges: String(o.ranges || ''), ...pick('password') });
    }
    case 'pdf-to-word':
      return pdfToWord(file, { ...base, mode: o.mode === 'editable' ? 'editable' : 'layout', ...pick('password') });
    case 'pdf-to-excel':
      return need(pdfExtra, 'pdfToExcel', 'PDF 转 Excel')(file, { ...o, ...base });
    case 'pdf-to-ppt':
      return need(pdfExtra, 'pdfToPpt', 'PDF 转 PPT')(file, { ...o, ...base });
    case 'pdf-extract-text':
      return need(pdfExtra, 'extractPdfText', '提取文字')(file, { ...o, ...base });
    case 'pdf-extract-images':
      return need(pdfExtra, 'extractPdfImages', '提取 PDF 图片')(file, { ...o, ...base });
    case 'pdf-merge': {
      if (files.length < 2) throw new UserError('NEED_TWO', '合并至少需要 2 个 PDF 文件');
      const filename = String(o.filename || '合并文档').trim() || '合并文档';
      return mergePdfs(files, { ...base, filename, ...pick('addBookmarks', 'keepSourceBookmarks', 'password') });
    }
    case 'pdf-split': {
      const mode = ['each', 'every', 'ranges', 'bookmarks'].includes(o.mode) ? o.mode : 'each';
      const every = Math.round(numOr(o.every, 2, 1, 10000));
      return splitPdf(file, { ...base, mode, every, ranges: String(o.ranges || ''), ...pick('password') });
    }
    case 'pdf-organize':
      return need(pdfExtra, 'organizePdf', '页面整理')(file, { ...o, ...base });
    case 'pdf-compress': {
      const preset = ['light', 'balanced', 'small', 'strong'].includes(o.preset) ? o.preset : 'balanced';
      return compressPdf(file, { ...base, preset, ...pick('targetSize', 'keepTextLayer', 'password') });
    }
    case 'pdf-encrypt': {
      const allowPrinting = o.allowPrinting !== false;
      const allowCopying = o.allowCopying !== false;
      const allowEditing = o.allowEditing !== false;
      const allowAll = allowPrinting && allowCopying && allowEditing;
      const permissions = allowAll ? undefined : {
        printing: allowPrinting ? 'highResolution' : false,
        copying: allowCopying,
        modifying: allowEditing,
        annotating: allowEditing,
        fillingForms: allowEditing,
      };
      return need(pdfExtra, 'encryptPdf', '加密 PDF')(file, { ...o, ...base, permissions });
    }
    case 'pdf-remove-password':
      return need(pdfExtra, 'removePdfPassword', '解除密码与限制')(file, { ...o, ...base });
    case 'pdf-watermark':
      return need(pdfExtra, 'watermarkPdf', 'PDF 加水印')(file, { ...o, ...base });
    case 'pdf-page-numbers':
      return need(pdfExtra, 'addPageNumbers', '加页码')(file, { ...o, ...base });
    case 'pdf-metadata':
      return need(pdfExtra, 'editPdfMetadata', '编辑文件信息')(file, { ...o, ...base });
    case 'pdf-repair':
      return need(await import('../src/core/pdf-enhance.mjs'), 'repairPdfEnhanced', '修复 PDF')(file, { ...o, ...base });
    case 'pdf-fill-form':
      return need(pdfExtra, 'fillPdfForm', '填写表单')(file, { ...o, ...base });
    case 'pdf-annotate':
      return need(pdfExtra, 'annotatePdf', '批注与签名')(file, { ...o, ...base });

    // ── Office ──
    case 'docx-compress':
    case 'pptx-compress':
    case 'xlsx-compress': {
      const kind = toolId.split('-')[0];
      const mode = o.mode === 'images' ? 'images' : 'repack';
      return need(officeExtra, 'compressOfficeWithMode', 'Office 压缩')(files, { ...base, kind, mode });
    }
    case 'office-to-pdf':
      return need(officeExtra, 'officeToPdf', 'Office 转 PDF')(files, { ...base, ...pick('timeoutMs', 'password') });
    case 'office-legacy-convert':
      return need(officeExtra, 'legacyOfficeConvert', '旧版 Office 转换')(files, { ...base, target: o.target || 'same', ...pick('timeoutMs', 'password') });
    case 'pptx-organize': {
      const mode = ['split', 'extract', 'reorder'].includes(o.mode) ? o.mode : 'extract';
      const opt = { ...base, ...pick('pages'), mode };
      if (mode === 'split') opt.ranges = o.order;
      else if (mode === 'extract') opt.pages = o.order;
      else opt.order = o.order;
      return need(officeExtra, 'organizePresentation', '演示文稿整理')(file, opt);
    }

    // ── OCR ──
    case 'ocr-recognize':
      return need(ocrTools, 'recognizeFiles', '文字识别')(files, { ...base, ...pick('format', 'languages', 'dpi', 'pages', 'skipTextPages', 'password') });
    case 'ocr-scan': {
      const map = { pdf: 'searchable-pdf', 'searchable-pdf': 'searchable-pdf', txt: 'txt', text: 'txt', docx: 'docx' };
      const output = map[String(o.format || 'pdf').toLowerCase()] || 'searchable-pdf';
      return need(ocrTools, 'scanWorkflow', '扫描件工作流')(files, { ...base, ...pick('languages', 'enhance', 'dpi', 'pages', 'skipTextPages', 'password'), output });
    }
    case 'ocr-table': {
      const recognizeTable = need(ocrTools, 'recognizeTable', '表格识别');
      const items = [];
      const outputs = [];
      const warnings = [];
      let failed = 0;
      for (let i = 0; i < files.length; i += 1) {
        if (ctx.isCancelled()) throw new UserError('CANCELLED', '已取消');
        const input = files[i];
        const r = await recognizeTable(input, {
          ...base, ...pick('languages', 'dpi', 'pages', 'password'),
          onProgress: (info = {}) => onProgress({ ...info, current: i + 1, total: files.length, file: path.basename(input), stage: info.stage || 'ocr-table' }),
        });
        for (const it of (Array.isArray(r.items) ? r.items : [])) {
          items.push(it);
          if (it && it.ok === false) failed += 1;
          else if (it && it.output) outputs.push(it.output);
        }
        if (r.output && !outputs.includes(r.output)) outputs.push(r.output);
        if (Array.isArray(r.warnings)) warnings.push(...r.warnings);
      }
      if (items.length && items.every((it) => it && it.ok === false)) {
        const first = items[0];
        throw new UserError(first.code || 'OCR_FAILED', first.error || '表格识别失败');
      }
      if (failed > 0) {
        const errors = items.filter((it) => it && it.ok === false).map((it) => it.error || '');
        const firstErr = errors.find(Boolean);
        if (firstErr) warnings.push(firstErr);
      }
      return { ok: true, items, outputs, warnings, failed };
    }

    // ── 文件整理 ──
    case 'batch-rename': {
      const opts = {
        ...base,
        ...pick('find', 'replace', 'prefix', 'suffix', 'start', 'step', 'useIndex', 'dryRun', 'inPlace', 'cleanSpaces'),
        conflictPolicy: ['skip', 'suffix'].includes(o.conflictPolicy) ? o.conflictPolicy : 'suffix',
        pattern: typeof o.pattern === 'string' ? o.pattern : undefined,
      };
      // 原地重命名优先：只要明确开启 inPlace 就忽略 outDir（无论是否选了输出目录），
      // 与 rename-preview 分支同一规则，保证预览的 to 与运行的 to 完全一致；outDir 只用于非 inPlace。
      if (o.inPlace === true) delete opts.outDir;
      return need(mediaExtra, 'batchRenameFiles', '批量重命名')(files, opts);
    }

    // ── 1.2.0 新增工具（A1/A6/A2/A5/A4） ──
    case 'file-checksum':
      return need(fileTools, 'verifyFiles', '文件校验')(files, {
        ...base, ...pick('algo', 'expected', 'report'),
      });
    case 'table-convert':
      return need(tableTools, 'convertTables', '表格转换')(files, {
        ...base, ...pick('to', 'sheet', 'sep', 'bom', 'safe', 'skipRows', 'textColumns'),
      });
    case 'pdf-inspect':
      return need(pdfInspect, 'inspectPdfs', 'PDF 体检')(files, {
        ...base, ...pick('report', 'password'),
      });
    case 'image-idphoto':
      return need(photoId, 'makeIdPhotos', '证件照排版')(files, {
        ...base, ...pick('spec', 'dpi', 'custom', 'fit', 'pad', 'layout', 'layoutMode', 'perSheet', 'roster', 'dedupe', 'mirror', 'autoOrient', 'cropAnchor'),
      });
    case 'text-tidy':
      return need(fileTools, 'tidyTexts', '文本整理')(files, {
        ...base, ...pick('trim', 'dropEmpty', 'dedupe', 'sort', 'case', 'eol', 'mdTable', 'bom', 'stats'),
      });

    // ── 2026-12-30 核心迭代新增工具（M1/M2/M4）──
    case 'pdf-to-markdown':
      return need(await import('../src/core/pdf-markdown.mjs'), 'pdfToMarkdown', 'PDF 转 Markdown')(file, { ...o, ...base });
    case 'pdf-bookmarks': {
      const bookmarksMod = await import('../src/core/pdf-bookmarks.mjs');
      if (o.action === 'edit') return need(bookmarksMod, 'writeBookmarks', '编辑书签')(file, { ...o, ...base });
      return need(bookmarksMod, 'extractBookmarks', '提取书签')(file, { ...o, ...base });
    }
    case 'zip-tool': {
      const fileMore = await import('../src/core/file-more.mjs');
      if (o.action === 'unpack') return need(fileMore, 'zipUnpack', '解压 ZIP')(files, { ...o, ...base });
      return need(fileMore, 'zipPack', '打包 ZIP')(files, { ...o, ...base });
    }
    case 'pdf-fill-batch': {
      const mod = await import('../src/core/pdf-forms-batch.mjs');
      const pdfFile = files.find((f) => /\.pdf$/i.test(f));
      const dataFile = files.find((f) => /\.(csv|xlsx|xls)$/i.test(f));
      if (!pdfFile) throw new UserError('NO_PDF_TEMPLATE', '请把要填写的 PDF 表单模板一起选入');
      if (!dataFile) throw new UserError('NO_DATA_TABLE', '请把 CSV 或 Excel 数据表一起选入');
      return need(mod, 'fillPdfBatch', '表单批量填写')(pdfFile, dataFile, { ...o, ...base });
    }
    case 'pdf-visual-organize':
      return need(await import('../src/core/pdf-enhance.mjs'), 'applyPdfPlan', '页面可视化整理')(files, { ...o, ...base });
    case 'file-duplicates':
      return need(await import('../src/core/file-more.mjs'), 'findDuplicates', '重复文件查找')(files, { ...o, ...base });
    case 'qr-code':
      return need(await import('../src/core/image-extras.mjs'), 'qrCode', '二维码')(files, { ...o, ...base });
    case 'image-ico':
      return need(await import('../src/core/image-extras.mjs'), 'makeIcoImages', 'ICO 图标')(files, { ...o, ...base });
    case 'image-effects':
      return need(await import('../src/core/image-extras.mjs'), 'applyImageEffects', '圆角与阴影')(files, { ...o, ...base });
    case 'office-to-image':
      return need(await import('../src/core/image-extras.mjs'), 'officeToImages', 'Office 转图片')(files, { ...o, ...base });
    case 'office-to-text':
      return need(await import('../src/core/image-extras.mjs'), 'officeToTexts', 'Office 转文本')(files, { ...o, ...base });
    case 'file-organize':
      return need(await import('../src/core/file-more.mjs'), 'organizeFiles', '按规则归类')(files, { ...o, ...base });
    case 'pdf-stamp-batch': {
      const mod = await import('../src/core/pdf-stamp.mjs');
      const pdfFile = files.find((f) => /\.pdf$/i.test(f));
      if (!pdfFile) throw new UserError('NO_PDF_TEMPLATE', '请把要套打的 PDF 模板一起选入');
      const action = o.action === 'grid' ? 'grid' : 'stamp';
      if (action === 'grid') return need(mod, 'stampGrid', '生成坐标网格')(pdfFile, { ...o, ...base });
      const dataFile = files.find((f) => /\.(csv|xlsx|xls)$/i.test(f));
      if (!dataFile) throw new UserError('NO_DATA_TABLE', '请把 CSV 或 Excel 数据表一起选入');
      return need(mod, 'stampPdfBatch', '无框表单套打')(pdfFile, dataFile, { ...o, ...base });
    }
    case 'table-merge':
      return need(await import('../src/core/table-merge.mjs'), 'mergeTables', '跨表合并/对账/脱敏')(files, {
        ...base, ...pick('action', 'keyColumn', 'valueColumns', 'maskColumns', 'maskMode', 'outputName', 'skipRows'),
      });
    case 'ocr-extract':
      return need(await import('../src/core/ocr-extract.mjs'), 'extractFields', '字段抽取')(files, {
        ...base, ...pick('types', 'languages', 'pages', 'password'),
      });
    default:
      throw new UserError('BAD_TOOL', '未知的工具');
  }
}

// ───────────────────────────── 运行/取消/进度 ─────────────────────────────

function cancelledError() {
  return new UserError('CANCELLED', '已取消');
}

function sendProgress(runState, msg) {
  try {
    const event = runState.event;
    if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('zhijian:progress', msg);
  } catch {}
}

function makeOnProgress(runState, toolId, fileCount) {
  const count = Math.max(1, fileCount);
  return function onProgress(info = {}) {
    if (runState.cancelled || runState.cancelHit) {
      runState.cancelHit = true;
      throw cancelledError();
    }
    const num = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    const ic = num(info.current);
    const it = num(info.total);
    let current;
    let total;
    if (it !== null && it !== count && count > 1) {
      // 多文件工具内部的页级/步骤进度：不改变文件级进度条
      current = Math.min(count, Math.max(1, runState.lastCurrent || ic || 1));
      total = count;
    } else {
      total = it !== null && it > 0 ? it : count;
      current = ic !== null ? ic : (runState.lastCurrent || 1);
    }
    current = Math.min(total, Math.max(0, current));
    if (total === count) runState.lastCurrent = Math.max(runState.lastCurrent || 0, Math.min(current, count));
    if (info.file) runState.currentFile = path.basename(String(info.file));
    const above = num(info.page);
    const aboveTotal = num(info.pageTotal);
    sendProgress(runState, {
      taskKey: runState.taskKey,
      tool: toolId,
      total,
      current,
      file: runState.currentFile || '',
      stage: String(info.stage || toolId),
      ...(above !== null && aboveTotal !== null ? { page: above, pageTotal: aboveTotal } : {}),
    });
  };
}

/** 单任务主流程：展开输入 → 归一选项 → 核心执行 → 归一结果 → 写历史。 */
async function runTool(payload, runState) {
  const toolId = typeof payload.tool === 'string' ? payload.tool : '';
  const tool = TOOL_MAP[toolId];
  if (!tool || toolId === 'html-edit') throw new UserError('BAD_TOOL', '未知的工具');
  const startedAt = Date.now();
  const rawOptions = payload.options && typeof payload.options === 'object' && !Array.isArray(payload.options) ? payload.options : {};
  const options = normalizeOptions(toolId, rawOptions);
  // 密码留空视为“未提供”：加密 PDF 明确提示需要输入密码，而不是悄悄用空密码打开。
  // （核心层显式传 password:'' 时仍可按空密码打开，只有 main 层做这个归一。）
  if (options.password === '') options.password = undefined;
  // 输出目录：按契约取 options.outDir；同时兼容渲染层把 outDir 放在 payload 顶层的写法。
  if ((typeof options.outDir !== 'string' || !options.outDir.trim()) && typeof payload.outDir === 'string' && payload.outDir.trim()) {
    options.outDir = payload.outDir;
  }

  const rawFiles = Array.isArray(payload.files) ? payload.files.filter((x) => typeof x === 'string' && x.trim()) : [];
  // qr-code 生成模式不需要输入文件；其余工具至少一个输入。
  const allowEmpty = toolId === 'qr-code' && (options.action || 'generate') === 'generate';
  if (!rawFiles.length && !allowEmpty) throw new UserError('NO_FILES', '请先选择或拖入文件');
  // zip-tool 需要保留目录结构（打包文件夹），不展开成文件列表。
  let files = toolId === 'zip-tool' ? rawFiles.slice() : await expandFilesForKind(tool.kind, rawFiles, {
    allowEmpty,
    // 展开大目录时也能被任务的取消按钮中断（核心 expandInputs/scanDir 已支持 signal/isCancelled）。
    signal: runState.controller ? runState.controller.signal : undefined,
    isCancelled: () => Boolean(runState.cancelled || runState.cancelHit),
  });
  if (tool.multiple === false) files = files.slice(0, 1);
  if (toolId === 'pdf-merge' && files.length < 2) throw new UserError('NEED_TWO', '合并至少需要 2 个 PDF 文件');

  if (runState.cancelled || runState.cancelHit) {
    runState.cancelHit = true;
    throw cancelledError();
  }

  const total = files.length;
  runState.total = total;
  runState.lastCurrent = 0;
  runState.currentFile = '';
  const outDir = resolveOutDir(options, files);
  const onProgress = makeOnProgress(runState, toolId, total);
  const ctx = {
    outDir,
    onProgress,
    signal: runState.controller ? runState.controller.signal : undefined,
    isCancelled: () => Boolean(runState.cancelled || runState.cancelHit),
  };
  sendProgress(runState, { taskKey: runState.taskKey, tool: toolId, total, current: 0, file: '', stage: 'start' });

  let result;
  try {
    result = await callCore(toolId, files, options, ctx);
    // 批量重命名预览：计划改名目标还没产生，不能进入 outputs（复核 R5P-12）。
    if (toolId === 'batch-rename' && result && result.dryRun === true) {
      result.preview = true;
      result.items = (Array.isArray(result.items) ? result.items : []).map((it) => (it && typeof it === 'object' ? { ...it, planned: it.output, output: undefined } : it));
    }
    // 按规则归类：预览模式（默认）不能把“计划落点”当成已产生的输出，改成一条可读的预览摘要。
    if (toolId === 'file-organize' && result && result.dryRun === true) {
      const plan = Array.isArray(result.plan) ? result.plan : [];
      result.preview = true;
      result.items = (Array.isArray(result.items) ? result.items : []).map((it) => (it && typeof it === 'object' ? { ...it, planned: it.output, output: undefined } : it));
      const head = resolvedLang() === 'en-US' ? `Preview only, no files moved (${plan.length}):` : `仅预览，未移动任何文件（${plan.length} 个）：`;
      const lines = plan.slice(0, 20).map((x) => `${x.from} -> ${x.to}`);
      if (plan.length > 20) lines.push(resolvedLang() === 'en-US' ? `... and ${plan.length - 20} more` : `……其余 ${plan.length - 20} 个已省略`);
      result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), head + (lines.length ? '\n' + lines.join('\n') : '')];
    }
    if (runState.cancelled || runState.cancelHit) {
      runState.cancelHit = true;
      throw cancelledError();
    }
  } catch (err) {
    let hist = null;
    let errorMessage = '';
    try {
      const code = errorCodeOf(err);
      const isCancel = code === 'CANCELLED' || runState.cancelled || runState.cancelHit;
      const u = toUserError(err);
      errorMessage = isCancel ? '已取消' : (u.message || '处理失败');
      const status = isCancel ? 'cancelled' : 'failed';
      if (history) {
        try {
          const rec = buildHistoryRecord({
            toolId, files, outputs: [], failed: total, outDir,
            durationMs: Date.now() - startedAt, status, errorMessage,
            // 历史不落盘敏感自由文本（如 qr-code 的二维码内容），当次任务用的仍是原 options。
            options: mediaExtra.historyOptionsFor(toolId, options),
          });
          hist = history.add(rec);
        } catch {}
      }
    } catch {}
    sendProgress(runState, { taskKey: runState.taskKey, tool: toolId, total, current: runState.lastCurrent || 0, file: runState.currentFile || '', stage: 'error' });
    if (errorCodeOf(err) === 'CANCELLED' || runState.cancelled || runState.cancelHit) {
      const e = cancelledError();
      e.historyItem = hist;
      throw e;
    }
    err.historyItem = hist;
    throw err;
  }

  let { outputs, failed, notes, warnings, summary } = normalizeResult(result);
  // 全局输出命名模板（设置里可关；空=不改名）。改名失败只记提示，不丢已有输出。
  const tpl = settings && typeof settings.outputNameTemplate === 'string' ? settings.outputNameTemplate.trim() : '';
  if (tpl && outputs.length > 0) {
    try {
      const naming = await import('../src/core/naming.mjs');
      const applied = await naming.renameOutputs(outputs, tpl, { toolId, outDir });
      if (applied && Array.isArray(applied.items)) {
        const map = new Map();
        for (const it of applied.items) {
          // 已跳过（名称未变）的条目 from === to，也放进 map，保证结果里的旧路径统一指向同一处。
          if (it && it.ok && it.from && it.to) map.set(path.resolve(it.from), it.to);
        }
        outputs = outputs.map((p) => {
          if (typeof p !== 'string') return p;
          const hit = map.get(path.resolve(p));
          return hit === undefined ? p : hit;
        });
        // 深度回填结果对象里所有指向旧输出路径的字段（result.files/report/sheets/layout/pages/items[].layout 等）。
        // 只替换与 map 中旧输出路径精确相等的字符串；输入路径不在 map 中，不会误改。
        if (result && typeof result === 'object') {
          const remapped = mediaExtra.remapOutputPaths(result, map);
          if (remapped && typeof remapped === 'object') result = remapped;
        }
      }
    } catch (e) {
      notes.push({ code: 'NAME_TEMPLATE_FAILED', message: `输出命名模板未生效：${(e && e.message) || e}` });
    }
  }
  const status = statusOf({ failed, outputs });
  // 全部失败：只有没有任何成功输出且核心给出了失败计数时才视为彻底失败；抛错也要能写历史。
  if (status === 'failed') {
    sendProgress(runState, { taskKey: runState.taskKey, tool: toolId, total, current: runState.lastCurrent || total, file: runState.currentFile || '', stage: 'error' });
    const errorMessage = notes.length ? String((notes[0] && notes[0].message) || (notes[0] && notes[0].error) || notes[0]) : '处理失败';
    let hist = null;
    if (history) {
      try {
        hist = history.add(buildHistoryRecord({ toolId, files, outputs, failed, outDir, durationMs: Date.now() - startedAt, status: 'failed', errorMessage, options: mediaExtra.historyOptionsFor(toolId, options) }));
      } catch {}
    }
    const e = new UserError('ALL_FAILED', errorMessage || '处理失败');
    e.historyItem = hist;
    throw e;
  }

  // 批量重命名（原地）成功后记录映射，供“撤销上一次重命名”使用（只记映射，不删原文件）。
  if (toolId === 'batch-rename' && result && result.mode === 'in-place' && result.dryRun !== true) {
    try {
      const naming = await import('../src/core/naming.mjs');
      const items = (Array.isArray(result.items) ? result.items : [])
        .filter((it) => it && it.ok && !it.skipped && typeof it.input === 'string' && typeof it.output === 'string' && path.resolve(it.input) !== path.resolve(it.output))
        .map((it) => ({ from: it.input, to: it.output }));
      if (items.length) await naming.recordRenameUndo({ time: Date.now(), mode: 'in-place', items }, { userDataDir: app.getPath('userData') });
    } catch {}
  }

  sendProgress(runState, { taskKey: runState.taskKey, tool: toolId, total, current: total, file: '', stage: 'done' });
  let hist = null;
  if (history) {
    try {
      hist = history.add(buildHistoryRecord({ toolId, files, outputs, failed, outDir, durationMs: Date.now() - startedAt, status, options: mediaExtra.historyOptionsFor(toolId, options) }));
    } catch {}
  }
  const resultObj = result && typeof result === 'object' ? result : {};
  return {
    ok: true, tool: toolId, outDir, files, total, failed, outputs, result: resultObj, historyItem: hist, notes, status, warnings, summary,
  };
}

// ───────────────────────────── 菜单 / 窗口 / 测试钩子 ─────────────────────────────

function buildMenu() {
  // Windows / Linux：不要系统菜单栏（编辑 / 视图 / 窗口等），所有功能都在界面里。
  if (!shouldInstallAppMenu(process.platform)) { Menu.setApplicationMenu(null); return; }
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

function currentTitlebarTone() {
  return resolveTitlebarTone(settings.theme, nativeTheme.shouldUseDarkColors);
}

// Windows：让原生窗口控制按钮的底色/图标色跟随当前主题（与 .topbar / .he-top 的 --panel 一致）。
function applyWindowChrome(tone) {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed()) return;
  const useTone = tone === 'dark' || tone === 'light' ? tone : currentTitlebarTone();
  try { mainWindow.setTitleBarOverlay(titleBarOverlayForTone(useTone)); } catch {}
  try { mainWindow.setBackgroundColor(windowChromeOptions('win32', useTone).backgroundColor); } catch {}
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1260,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    show: false,
    ...windowChromeOptions(process.platform, currentTitlebarTone()),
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
      // 只有剪贴板里有文件/图片时才拦截，普通文本粘贴照常走菜单角色。
      let hasFileOrImage = false;
      try {
        for (const fmt of ['public.file-url', 'text/uri-list', 'Files']) {
          const v = clipboard.read(fmt);
          if (v) { hasFileOrImage = true; break; }
        }
        if (!hasFileOrImage) {
          const img = clipboard.readImage();
          if (img && !img.isEmpty()) hasFileOrImage = true;
        }
      } catch {}
      if (!hasFileOrImage) return;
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

// 测试钩子：ZHIJIAN_TEST_SHELL_LOG 指向文件时，把“打开结果/打开文件夹/打开官网”记录到该文件，不拉起系统窗口。
function testShellLog(entry) {
  const logFile = process.env.ZHIJIAN_TEST_SHELL_LOG;
  if (!logFile) return false;
  try { fs.appendFileSync(logFile, JSON.stringify({ ...entry, t: Date.now() }) + '\n'); } catch {}
  return true;
}

// 渲染层主动请求粘贴（preload.sendPaste → 'zhijian:request-paste'）：把粘贴事件回发给同一个窗口。
ipcMain.on('zhijian:request-paste', (event) => {
  try { if (event && event.sender && !event.sender.isDestroyed()) event.sender.send('zhijian:paste-clipboard'); } catch {}
});


  const RENDER_TIMEOUT = (ms) => new Promise((_, rej) => setTimeout(() => rej(new Error('渲染超时')), ms));
  /** 在独立、隐藏、无网络的浏览器窗口中运行原网页脚本一次，抓取渲染后的 DOM，供编辑器所见即所得使用。
   *  只允许本地文件/内联资源；原页面脚本不会获得 Node/Electron 权限，也不阻塞主界面。 */
  async function renderHtmlWithScripts(html, dir) {
    const tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'zj-html-render-'));
    const file = path.join(tmp, 'page.html');
    const part = 'zj-render-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    let win = null;
    let ses = null;
    try {
      let clean = String(html || '').replace(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/gi, '');
      // 隐藏窗口里也不允许 meta refresh 自动刷新，否则会拍到被重定向/刷新后的页面。
      clean = clean.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh\b[^>]*>/gi, '');
      if (dir) {
        const base = `<base data-zj-render-base="1" href="${pathToFileURL(path.resolve(dir) + path.sep).href}">`;
        if (/<head\b[^>]*>/i.test(clean)) clean = clean.replace(/<head\b[^>]*>/i, (m) => m + base);
        else clean = base + clean;
      }
      fs.writeFileSync(file, clean, 'utf8');
      ses = session.fromPartition(part, { cache: false });
      ses.webRequest.onBeforeRequest((details, cb) => {
        const u = String(details.url || '');
        cb({ cancel: !/^(file|data|blob|about):/i.test(u) });
      });
      win = new BrowserWindow({
        show: false, width: 1280, height: 900,
        webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false },
      });
      const wc = win.webContents;
      const target = pathToFileURL(file).href;
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (event, url) => { if (url !== target) event.preventDefault(); });
      await Promise.race([win.loadFile(file), RENDER_TIMEOUT(7000)]);
      let last = '';
      let out = '';
      for (let i = 0; i < 14; i++) {
        await new Promise((r) => setTimeout(r, 300));
        let h = '';
        try { h = await Promise.race([wc.executeJavaScript('document.documentElement.outerHTML', true), RENDER_TIMEOUT(900)]); } catch { break; }
        if (typeof h !== 'string' || !h) break;
        out = h;
        if (h === last) break;
        last = h;
      }
      if (!out) throw new Error('未取到渲染后的页面');
      out = out.replace(/<base\b[^>]*data-zj-render-base="1"[^>]*>/gi, '');
      return '<!DOCTYPE html>\n' + out;
    } finally {
      try { if (win) win.destroy(); } catch {}
      try { if (ses && ses.webRequest && ses.webRequest.onBeforeRequest) ses.webRequest.onBeforeRequest(null); } catch {}
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    }
  }

// 互动浏览文档写入系统临时目录，用 file:// 地址加载：srcdoc 会继承编辑器页面的 CSP（script-src 'self'），
// 导致原网页脚本被拦；独立文档不受它约束，只受本次注入的沙箱策略约束。
const iaTempFiles = new Set();
function writeInteractiveDoc(html, key) {
  const safe = String(key || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `t${Date.now().toString(36)}`;
  const file = path.join(app.getPath('temp'), `zj-html-interactive-${process.pid}-${safe}.html`);
  fs.writeFileSync(file, String(html), 'utf8');
  iaTempFiles.add(file);
  return file;
}
function cleanupInteractiveDocs(keep) {
  for (const f of Array.from(iaTempFiles)) {
    if (keep && f === keep) continue;
    try { fs.rmSync(f, { force: true }); iaTempFiles.delete(f); } catch { /* ignore */ }
  }
}

ipcMain.handle('zhijian:invoke', async (event, action, payload) => {
  try {
    const p = payload && typeof payload === 'object' ? payload : {};

    if (action === 'state') {
      let components = [];
      try { components = detectComponents(); } catch {}
      return {
        ok: true, data: {
          version: app.getVersion(), platform: process.platform, isMac: process.platform === 'darwin', isWin: process.platform === 'win32',
          settings, categories: CATEGORIES, tools: TOOLS, presets: presets ? presets.load() : [],
          userData: app.getPath('userData'),
          defaultOutHint: settings.outputDir || defaultOutDir(),
          usageLocked: usageLocked(),
          usageEnabled: usage ? Boolean(usage.isEnabled()) : false,
          components,
        },
      };
    }

    if (action === 'set-titlebar-theme') {
      // 渲染层 applyTheme 后同步（Windows 原生的最小化/最大化/关闭按钮区域底色）。
      applyWindowChrome(p.theme === 'dark' ? 'dark' : (p.theme === 'light' ? 'light' : currentTitlebarTone()));
      return { ok: true, data: { theme: p.theme } };
    }

    if (action === 'choose-files') {
      const kind = kindOf(p.kind);
      const single = p.multiple === false || kind === 'html';
      const hook = testPickFor(kind);
      if (hook) return { ok: true, data: single ? hook.slice(0, 1) : hook.slice() };
      if (readTestPick()) return { ok: true, data: [] };
      const r = await dialog.showOpenDialog(mainWindow || undefined, {
        title: pickTitleFor(kind),
        buttonLabel: '选择',
        properties: single ? ['openFile'] : ['openFile', 'multiSelections'],
        filters: filtersFor(kind),
      });
      return { ok: true, data: r.canceled ? [] : r.filePaths };
    }

    if (action === 'expand') {
      const kind = kindOf(p.kind);
      const paths = Array.isArray(p.paths) ? p.paths : [];
      if (!paths.length) return { ok: true, data: [] };
      const files = await expandFilesForKind(kind, paths);
      return { ok: true, data: files };
    }

    if (action === 'choose-folder') {
      const pick = readTestPick();
      if (pick) {
        if (typeof pick.folder === 'string') return { ok: true, data: pick.folder };
        if (pick.folder === '') return { ok: true, data: '' };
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
      const pick = readTestPick();
      if (pick) {
        if (typeof pick.outDir === 'string') return { ok: true, data: pick.outDir };
        if (pick.outDir === '') return { ok: true, data: '' };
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
      const patch = p.patch && typeof p.patch === 'object' && !Array.isArray(p.patch) ? p.patch : {};
      const next = saveSettings(patch);
      // usage 开关：仅当 usageConsent === 'granted' 且未锁定（dev / ZHIJIAN_USAGE_DISABLED）时启用。
      const want = usageAllowed(next, usageLocked());
      if (usage && typeof usage.isEnabled === 'function') {
        try {
          if (usage.isEnabled() !== want) {
            usage.setEnabled(want);
            if (want) usage.start();
          }
        } catch {}
      }
      buildMenu();
      applyWindowChrome(currentTitlebarTone());
      return { ok: true, data: next };
    }

    if (action === 'preset-list') return { ok: true, data: presets ? presets.load() : [] };
    if (action === 'preset-save') {
      if (!presets) return { ok: true, data: [] };
      const list = presets.save({ id: typeof p.id === 'string' ? p.id : undefined, name: p.name, tool: p.tool, options: p.options });
      return { ok: true, data: list };
    }
    if (action === 'preset-delete') {
      if (!presets) return { ok: true, data: [] };
      const list = presets.remove(typeof p.id === 'string' ? p.id : '');
      return { ok: true, data: list };
    }
    if (action === 'preset-export') {
      if (!presets) throw new UserError('NOT_READY', '预设还没有准备好，请稍后再试');
      const text = presets.exportJson();
      const now = new Date();
      const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
      const r = await dialog.showSaveDialog(mainWindow || undefined, {
        title: '导出预设', buttonLabel: '导出',
        defaultPath: path.join(documentsDir(), `zhijian-presets-${stamp}.json`),
        filters: [{ name: 'JSON 预设文件', extensions: ['json'] }],
      });
      if (r.canceled || !r.filePath) return { ok: true, data: { canceled: true } };
      const file = path.resolve(r.filePath);
      await fsp.writeFile(file, text, 'utf8');
      let count = 0;
      try { count = JSON.parse(text).presets.length; } catch {}
      return { ok: true, data: { canceled: false, path: file, count } };
    }
    if (action === 'preset-import') {
      if (!presets) throw new UserError('NOT_READY', '预设还没有准备好，请稍后再试');
      const r = await dialog.showOpenDialog(mainWindow || undefined, {
        title: '导入预设', buttonLabel: '导入', properties: ['openFile'],
        filters: [{ name: 'JSON 预设文件', extensions: ['json'] }],
      });
      const file = r && !r.canceled && Array.isArray(r.filePaths) ? r.filePaths[0] : '';
      if (!file) return { ok: true, data: { canceled: true } };
      // 先看文件大小再决定是否读取，避免把超大 JSON 读进内存。
      const st = await fsp.stat(file);
      if (st.size > PRESET_IMPORT_MAX_BYTES) {
        throw new UserError('PRESET_IMPORT_INVALID', `预设文件太大（超过 ${Math.round(PRESET_IMPORT_MAX_BYTES / 1048576)} MB），无法导入。请选择由「指间轻转」导出的预设文件。`);
      }
      const text = await fsp.readFile(file, 'utf8');
      const result = presets.importJson(text);
      return { ok: true, data: { canceled: false, ...result } };
    }

    if (action === 'html-load') {
      const target = typeof p.path === 'string' ? p.path.trim() : '';
      if (!target) throw new UserError('BAD_HTML', '请选择网页文件、文件夹或压缩包');
      const data = await loadHtmlEntry(target, { tempRoot: app.getPath('temp') });
      return { ok: true, data };
    }
    if (action === 'html-interactive-open') {
      const html = typeof p.html === 'string' ? p.html : '';
      if (!html) throw new UserError('BAD_HTML', '没有可预览的网页内容');
      if (html.length > 128 * 1024 * 1024) throw new UserError('TOO_LARGE', '网页内容过大，暂时无法互动浏览');
      const file = writeInteractiveDoc(html, p.key);
      cleanupInteractiveDocs(file);
      return { ok: true, data: { url: pathToFileURL(file).href } };
    }
    if (action === 'html-inline-assets') {
      // 互动浏览前把本地图片/样式/脚本内联，使隔离沙箱里的页面（不联网）也能正常运行/显示。
      const html = typeof p.html === 'string' ? p.html : '';
      const source = typeof p.sourcePath === 'string' ? p.sourcePath : '';
      if (!html || !source) return { ok: true, data: { html, inlined: false } };
      try {
        const inlined = await inlineHtmlLocalAssets(html, source, documentsDir());
        // 防超大内联结果拖垮渲染层内存：超过 64 MB 退回原文（外部相对资源将由 CSP 拦下并提示）。
        if (inlined.length > 64 * 1024 * 1024) return { ok: true, data: { html, inlined: false, reason: 'TOO_LARGE' } };
        return { ok: true, data: { html: inlined, inlined: inlined !== html } };
      } catch {
        return { ok: true, data: { html, inlined: false } };
      }
    }
    if (action === 'html-render-dynamic') {
      const html = typeof p.html === 'string' ? p.html : '';
      if (!html) return { ok: true, data: { html: '' } };
      const dir = typeof p.dir === 'string' ? p.dir : '';
      try {
        const rendered = await renderHtmlWithScripts(html, dir);
        return { ok: true, data: { html: rendered, rendered: true } };
      } catch {
        return { ok: true, data: { html: '', rendered: false } };
      }
    }
    if (action === 'html-pick-image') {
      let file = '';
      const pick = readTestPick();
      if (pick && typeof pick.htmlImage === 'string') file = pick.htmlImage;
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
      const suggested = source ? defaultEditedPath(source, (f) => fs.existsSync(f)) : path.join(documentsDir(), 'edited.html');
      const pick = readTestPick();
      if (pick && typeof pick.htmlSave === 'string') return { ok: true, data: pick.htmlSave };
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
            inputs: 1, failed: 0, inputCount: 1, outputCount: 1, durationMs: 0, status: 'success',
          });
        } catch {}
      }
      if (usage) usage.action('save_result', { tool: 'html-edit', ok: true });
      return { ok: true, data: { path: out, outDir: path.dirname(out), name: baseOf(out), size: bytes.length, historyItem: hist } };
    }
    if (action === 'html-choose-export') {
      const format = typeof p.format === 'string' ? p.format : '';
      if (!EXPORT_FORMATS.includes(format)) throw new UserError('BAD_FORMAT', '不支持的导出格式');
      const source = typeof p.sourcePath === 'string' ? p.sourcePath : '';
      const suggested = typeof p.suggestedName === 'string' ? p.suggestedName : '';
      const pick = readTestPick();
      if (pick) {
        for (const key of ['htmlExportSave', 'htmlSave']) {
          if (pick[key] === undefined || pick[key] === null) continue;
          const val = pickExportValue(pick[key], format);
          if (val !== undefined) { const r = val ? path.resolve(val) : ''; return { ok: true, data: r && format !== 'folder' ? ensureExportExtension(r, format) : r }; }
        }
      }
      const fallbackPath = defaultExportPath({
        format, sourcePath: source, suggestedName: suggested, documentsDir: documentsDir(),
        exists: (f) => fs.existsSync(f),
      });
      if (format === 'folder') {
        const outRoot = path.dirname(fallbackPath);
        let createdRoot = false;
        let createdTarget = false;
        let chosen = '';
        try {
          if (!fs.existsSync(outRoot)) { await fsp.mkdir(outRoot, { recursive: true }); createdRoot = true; }
          if (!fs.existsSync(fallbackPath)) { await fsp.mkdir(fallbackPath); createdTarget = true; }
        } catch {
          throw new UserError('EXPORT_FAILED', '无法创建导出文件夹，请检查磁盘空间或写入权限');
        }
        try {
          const r = await dialog.showOpenDialog(mainWindow || undefined, {
            title: '选择导出文件夹', buttonLabel: '选择', defaultPath: fallbackPath,
            properties: ['openDirectory', 'createDirectory'],
          });
          chosen = r.canceled ? '' : path.resolve(r.filePaths[0] || '');
        } finally {
          if (chosen !== path.resolve(fallbackPath)) {
            // 取消或改了位置：清掉预先建出来的空目录，不留垃圾。
            try { if (createdTarget) await fsp.rmdir(fallbackPath); } catch {}
            try { if (createdRoot) await fsp.rmdir(outRoot); } catch {}
          }
        }
        return { ok: true, data: chosen };
      }
      const filters = {
        html: { name: 'HTML 网页', extensions: ['html', 'htm'] },
        zip: { name: 'ZIP 压缩包', extensions: ['zip'] },
        pdf: { name: 'PDF 文档', extensions: ['pdf'] },
        png: { name: 'PNG 图片', extensions: ['png'] },
      };
      const titles = { html: '导出为网页', zip: '导出为 ZIP 压缩包', pdf: '导出为 PDF', png: '导出为 PNG 图片' };
      const r = await dialog.showSaveDialog(mainWindow || undefined, {
        title: titles[format], buttonLabel: '导出', defaultPath: fallbackPath,
        filters: [{ name: filters[format].name, extensions: filters[format].extensions }],
      });
      if (r.canceled || !r.filePath) return { ok: true, data: '' };
      return { ok: true, data: path.resolve(ensureExportExtension(r.filePath, format)) };
    }
    if (action === 'read-table') {
      const data = await readTable(typeof p.path === 'string' ? p.path : '');
      return { ok: true, data };
    }
    if (action === 'html-new') {
      const data = createHtmlTemplate(typeof p.template === 'string' ? p.template : '');
      return { ok: true, data };
    }
    if (action === 'html-open-url') {
      const data = await openUrlHtml(typeof p.url === 'string' ? p.url : '', {
        fetchImpl: (url, init) => net.fetch(url, init),
      });
      return { ok: true, data };
    }
    if (action === 'html-export') {
      const format = typeof p.format === 'string' ? p.format : '';
      if (!EXPORT_FORMATS.includes(format)) throw new UserError('BAD_FORMAT', '不支持的导出格式');
      const source = typeof p.sourcePath === 'string' ? p.sourcePath : '';
      const html = typeof p.html === 'string' ? p.html : '';
      const rawOut = typeof p.outputPath === 'string' ? p.outputPath : '';
      if (!rawOut.trim()) throw new UserError('BAD_PATH', '缺少导出位置');
      const out = assertExportTarget({
        format, sourcePath: source, outputPath: rawOut,
        confirmOverwrite: p.confirmOverwrite === true,
      });
      const docs = documentsDir();
      let data;
      if (format === 'html') data = await exportHtmlFile({ html, outputPath: out, sourcePath: source, documentsDir: docs });
      else if (format === 'folder') data = await exportFolder({ html, sourcePath: source, outputPath: out, documentsDir: docs });
      else if (format === 'zip') data = await exportZip({ html, sourcePath: source, outputPath: out, documentsDir: docs });
      else if (format === 'png') data = await exportPng({ html, sourcePath: source, outputPath: out, width: p.width, height: p.height, BrowserWindow });
      else data = await exportPdf({ html, sourcePath: source, outputPath: out, width: p.width, height: p.height, landscape: p.landscape, pageSize: p.pageSize, BrowserWindow });
      const fileCount = Math.max(1, Number(data && data.files) || 1);
      let hist = null;
      if (history) {
        try {
          hist = history.add({
            tool: 'html-edit',
            title: (typeof p.title === 'string' && p.title.trim()) ? p.title.trim() : baseOf(source || data.path),
            base: baseOf(data.name || data.path),
            summary: `导出 ${format.toUpperCase()} · ${fileCount} 个文件`,
            outputs: [data.path], outDir: data.outDir,
            inputs: 1, failed: 0, inputCount: 1, outputCount: fileCount, durationMs: 0, status: 'success',
          });
        } catch {}
      }
      if (usage) usage.action('save_result', { tool: 'html-edit', ok: true });
      return { ok: true, data: { ...data, historyItem: hist } };
    }

    // P0-4：只读读取 PDF 表单字段（返回锁定形状 { ok, fields, count } 或 { ok:false, error:{code,message} }，不抛到外层）。
    if (action === 'form-fields') {
      const file = typeof p.path === 'string' ? p.path.trim() : '';
      if (!file) return { ok: true, data: { ok: false, error: { code: 'BAD_PATH', message: '缺少 PDF 文件路径' } } };
      const r = await need(pdfExtra, 'readPdfFormFields', '读取表单字段')(file, {
        password: typeof p.password === 'string' ? p.password : undefined,
      });
      return { ok: true, data: r };
    }

    // 批量重命名：实时预览（dry-run，不写文件、不写历史）。
    if (action === 'rename-preview') {
      const list = Array.isArray(p.files) ? p.files.filter((x) => typeof x === 'string' && x.trim()) : [];
      if (!list.length) return { ok: true, data: { preview: [] } };
      const opts = normalizeOptions('batch-rename', p.options && typeof p.options === 'object' ? p.options : {});
      const callOpts = {
        ...opts,
        dryRun: true,
        // 与 callCore 的 batch-rename 使用同一默认冲突策略（suffix）；否则目标已存在时
        // 预览显示 skip、实跑却加 -2 后缀，预览的 to 与运行的 to 仍会不一致。
        conflictPolicy: ['skip', 'suffix'].includes(opts.conflictPolicy) ? opts.conflictPolicy : 'suffix',
      };
      if (opts.inPlace === true) delete callOpts.outDir;
      else callOpts.outDir = suggestedOutDir(opts, list);
      const r = await need(mediaExtra, 'batchRenameFiles', '预览重命名')(list, callOpts);
      return { ok: true, data: { preview: Array.isArray(r.preview) ? r.preview : [] } };
    }

    // 批量重命名：撤销上一次原地重命名（只按映射反向改名，不删文件）。
    if (action === 'rename-undo') {
      const naming = await import('../src/core/naming.mjs');
      const r = await need(naming, 'undoLastRename', '撤销重命名')({ userDataDir: app.getPath('userData') });
      return { ok: true, data: r };
    }

    // PDF 页面可视化整理：生成缩略图（只读，不写文件）。
    if (action === 'pdf-thumbs') {
      const file = typeof p.path === 'string' ? p.path.trim() : '';
      if (!file) throw new UserError('NO_FILES', '请先选择 PDF 文件');
      const mod = await import('../src/core/pdf-enhance.mjs');
      const r = await need(mod, 'renderPdfThumbs', '生成缩略图')([file], {
        password: typeof p.password === 'string' ? p.password : undefined,
      });
      return { ok: true, data: r };
    }

    // PDF 修复：逐页可读性检查（只读，不写文件）。
    if (action === 'pdf-repair-pages') {
      const file = typeof p.path === 'string' ? p.path.trim() : '';
      if (!file) throw new UserError('NO_FILES', '请先选择 PDF 文件');
      const mod = await import('../src/core/pdf-enhance.mjs');
      const r = await need(mod, 'probePdfPages', '检查 PDF 页面')(file, {
        password: typeof p.password === 'string' ? p.password : undefined,
      });
      return { ok: true, data: r };
    }

    // OCR 校对：读取识别输出文本 / 保存编辑后的文本。
    if (action === 'ocr-proof-read') {
      const file = typeof p.path === 'string' ? p.path.trim() : '';
      if (!file) throw new UserError('BAD_PATH', '缺少文件路径');
      const r = await need(ocrTools, 'readOcrProof', '读取识别文本')(file);
      return { ok: true, data: r };
    }
    if (action === 'ocr-proof-save') {
      const file = typeof p.path === 'string' ? p.path.trim() : '';
      if (!file) throw new UserError('BAD_PATH', '缺少文件路径');
      const text = typeof p.text === 'string' ? p.text : '';
      const r = await need(ocrTools, 'saveOcrProof', '保存校对文本')(file, text);
      return { ok: true, data: r };
    }

    // 多步处理：用当前步骤对第一张图片试跑一次，返回预览图 dataURL（临时目录，随后清理，不写历史）。
    if (action === 'pipeline-preview') {
      const list = Array.isArray(p.files) ? p.files.filter((x) => typeof x === 'string' && x.trim()) : [];
      const first = list[0] || '';
      if (!first) throw new UserError('NO_FILES', '请先选择图片');
      const o = p.options && typeof p.options === 'object' ? p.options : {};
      const tmpRoot = app.getPath('temp');
      const tmpDir = await fsp.mkdtemp(path.join(tmpRoot, 'zj-pipeline-preview-'));
      try {
        const r = await need(mediaExtra, 'multiStepImages', '预览多步处理')([first], {
          outDir: tmpDir,
          steps: o.steps,
          format: o.format,
          quality: o.quality,
        });
        const item = (Array.isArray(r.items) ? r.items : []).find((it) => it && it.ok && it.output) || null;
        if (!item) throw new UserError('PREVIEW_FAILED', '预览失败：没有生成图片');
        const buf = await fsp.readFile(item.output);
        const ext = path.extname(item.output).toLowerCase();
        const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
        return { ok: true, data: { dataUrl: `data:${mime};base64,${buf.toString('base64')}`, width: item.width, height: item.height, outputBytes: buf.length, format: item.format } };
      } finally {
        await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (action === 'stat-paths') {
      const want = Array.isArray(p.paths) ? p.paths.filter((x) => typeof x === 'string' && x.trim()).slice(0, 500) : [];
      const arr = [];
      for (const fp of want) {
        try {
          const st = await fs.promises.stat(fp);
          arr.push({ path: fp, size: st.isFile() ? st.size : null, ext: String(path.extname(fp) || '').replace(/^\./, '').toLowerCase() });
        } catch {
          arr.push({ path: fp, size: null, ext: String(path.extname(fp) || '').replace(/^\./, '').toLowerCase() });
        }
      }
      return { ok: true, data: arr };
    }
    if (action === 'run') {
      const toolName = typeof p.tool === 'string' && /^[a-z0-9-]{1,32}$/.test(p.tool) ? p.tool : 'unknown';
      const taskKey = typeof p.taskKey === 'string' && p.taskKey.trim()
        ? p.taskKey.trim().slice(0, 120)
        : `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let controller = null;
      try { controller = new AbortController(); } catch {}
      const runState = {
        taskKey, tool: toolName, event, cancelled: false, cancelHit: false, controller,
        total: 0, lastCurrent: 0, currentFile: '', startedAt: Date.now(),
      };
      activeRuns.set(taskKey, runState);
      // 主进程一次只跑 1 个 run（FIFO）。渲染层的等待队列取消等待任务时，任务还没进这里；这里再兜底处理已入队即取消的情况。
      const task = runQueue.then(() => runTool(p, runState));
      runQueue = task.then(() => {}, () => {});
      let data;
      try {
        data = await task;
      } catch (err) {
        if (usage) { try { usage.action('run_tool', { tool: toolName, ok: false }); } catch {} }
        throw err;
      } finally {
        if (activeRuns.get(taskKey) === runState) activeRuns.delete(taskKey);
      }
      if (usage) { try { usage.action('run_tool', { tool: toolName, ok: true }); } catch {} }
      return { ok: true, data: { ...data, taskKey } };
    }

    if (action === 'task-cancel') {
      const key = typeof p.taskKey === 'string' ? p.taskKey : '';
      let hit = false;
      if (key) {
        const st = activeRuns.get(key);
        if (st) {
          st.cancelled = true;
          st.cancelHit = true;
          try { if (st.controller) st.controller.abort(); } catch {}
          hit = true;
        }
      } else {
        // 未带 taskKey：取消当前所有登记中的任务（渲染层应始终带 taskKey）。
        for (const st of activeRuns.values()) {
          st.cancelled = true;
          st.cancelHit = true;
          try { if (st.controller) st.controller.abort(); } catch {}
          hit = true;
        }
      }
      return { ok: true, data: { taskKey: key, cancelled: true, active: hit } };
    }

    if (action === 'history-list') return { ok: true, data: history ? history.load() : [] };
    if (action === 'history-clear') { if (history) history.clear(); return { ok: true, data: null }; }
    if (action === 'history-delete') {
      if (history) history.remove(typeof p.id === 'string' ? p.id : String(p.id ?? ''));
      return { ok: true, data: null };
    }

    if (action === 'components') {
      let components = [];
      try { components = detectComponents(); } catch {}
      return { ok: true, data: components };
    }
    if (action === 'component-install') {
      const id = String(p.id || '');
      if (id !== 'C2') throw new UserError('COMPONENT_NOT_INSTALLABLE', '这项能力已随应用提供，不需要单独安装');
      if (componentInstalls.has(id)) throw new UserError('COMPONENT_INSTALLING', '正在安装，请稍候');
      const sender = event && event.sender;
      const controller = new AbortController();
      componentInstalls.set(id, { controller, sender });
      const emit = (ev) => {
        try { if (sender && !sender.isDestroyed()) sender.send('zhijian:component-progress', { id, ...ev }); } catch {}
      };
      try {
        const r = await installOfficeComponent({
          root: componentRoot(),
          platform: process.platform,
          arch: process.arch,
          signal: controller.signal,
          onProgress: emit,
        });
        activateInstalledComponents();
        return { ok: true, data: { id, status: 'ready', version: r && r.version } };
      } finally {
        componentInstalls.delete(id);
      }
    }
    if (action === 'component-cancel') {
      const id = String(p.id || '');
      const st = componentInstalls.get(id);
      if (!st) return { ok: true, data: { id, cancelled: false } };
      try { st.controller.abort(); } catch {}
      return { ok: true, data: { id, cancelled: true } };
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
    const out = { ok: false, error: { code: u.code || 'ERROR', message: u.message || '操作失败', detail: u.detail ? String(u.detail) : undefined } };
    // 让渲染层在 run 失败/取消后也能拿到已写入的历史条目（非契约必需，多给不破坏兼容）。
    if (err && err.historyItem) out.error.historyItem = err.historyItem;
    return out;
  }
});

app.whenReady().then(() => {
  settings = loadSettings();
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  activateInstalledComponents();
  history = createHistory(app.getPath('userData'), HISTORY_MAX);
  presets = createPresets(app.getPath('userData'));
  usage = createUsage({
    dataDir: app.getPath('userData'),
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    getLocale: () => resolvedLang(),
    disabled: usageLocked(),
    enabled: usageAllowed(settings, usageLocked()),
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
  try {
    // Windows：系统深浅色切换且应用主题为“跟随系统”时，同步标题栏按钮区域颜色。
    nativeTheme.on('updated', () => {
      try { if ((settings.theme || 'system') === 'system') applyWindowChrome(currentTitlebarTone()); } catch {}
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

app.on('will-quit', () => { cleanupInteractiveDocs(''); });
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
