// 指间轻转 · OCR 文字识别、扫描件工作流与表格识别（R01–R03）
//
// 设计要点：
// - macOS 使用系统自带 Vision（resources/ocr-macos.swift 编译的 ocr-macos 助手，本机可离线识别中英文）；
//   Windows 使用系统自带 Windows.Media.Ocr（resources/ocr-win.ps1，需已安装 OCR 语言包）；其他系统报 COMPONENT_MISSING。
// - 图片统一先用 sharp 摆正方向并转成 PNG；PDF 用 pdfjs-dist 渲染为 PNG 后逐页识别。
// - 可搜索 PDF 直接在原 PDF 页面上叠加透明文字层（opacity: 0，可被选中/复制/检索，不改变页面外观）；
//   中文优先嵌入系统单字体 TTF（macOS: Arial Unicode.ttf，Windows: simhei.ttf），嵌入失败时退化为
//   Helvetica 并如实给出 warning（只加入可编码的西文行），不会假装中文文字层已生成。
// - 表格识别是启发式：按行的纵向中心分组，按文本中的多空格与各单元格左边界间隙聚类分列；
//   复杂合并单元格/无框线表格可能不准确，结果供校对。
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';
import sharp from 'sharp';
import JSZip from 'jszip';
import { Document, Packer, Paragraph, TextRun, PageBreak, Tab } from 'docx';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import ExcelJS from 'exceljs';
import { UserError } from './errors.mjs';
import {
  assertFiles, baseOf, ensureDir, isImage, isPdf, parseRanges, safeName, uniquePath,
} from './files.mjs';

const execFileAsync = promisify(execFile);

pdfjsLib.GlobalWorkerOptions.workerSrc = import.meta.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');

let standardFontDataUrl = '';
try {
  const pkgFile = fileURLToPath(import.meta.resolve('pdfjs-dist/package.json'));
  standardFontDataUrl = path.join(path.dirname(pkgFile), 'standard_fonts') + path.sep;
} catch {
  standardFontDataUrl = '';
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RESOURCE_DIR = path.resolve(__dirname, '../../resources');
const OCR_TIMEOUT_MS = Math.max(30000, Number(process.env.ZHIJIAN_OCR_TIMEOUT_MS) || 180000);
const IMAGE_PDF_DPI = 150;

const SUPPORTED_LANGUAGES = [
  'zh-Hans', 'zh-Hant', 'en-US', 'en-GB', 'ja-JP', 'ko-KR',
  'fr-FR', 'de-DE', 'es-ES', 'it-IT', 'pt-BR', 'ru-RU',
];
const LANGUAGE_ALIASES = {
  zh: 'zh-Hans',
  chs: 'zh-Hans',
  'zh-cn': 'zh-Hans',
  'zh-hans-cn': 'zh-Hans',
  cht: 'zh-Hant',
  'zh-tw': 'zh-Hant',
  'zh-hk': 'zh-Hant',
  'zh-hant-tw': 'zh-Hant',
  en: 'en-US',
  eng: 'en-US',
  ja: 'ja-JP',
  jp: 'ja-JP',
  ko: 'ko-KR',
  kr: 'ko-KR',
};

/** 返回 OCR 可选语言（Vision / Windows OCR 常用代码；格式错误或不支持的语言会被助手忽略）。 */
export function listOcrLanguages() {
  return [...SUPPORTED_LANGUAGES];
}

function resolveOcrLanguages(input) {
  let raw = [];
  if (Array.isArray(input)) raw = input;
  else if (typeof input === 'string') raw = input.split(/[,，;；\s]+/);
  const out = [];
  for (const item of raw) {
    const s = String(item || '').trim();
    if (!s) continue;
    const mapped = LANGUAGE_ALIASES[s.toLowerCase()] || s;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out.length ? out : ['zh-Hans', 'en-US'];
}

function toWindowsLanguage(code) {
  if (code === 'zh-Hans') return 'zh-Hans-CN';
  if (code === 'zh-Hant') return 'zh-Hant-TW';
  return code;
}

// ---------------------------------------------------------------------------
// OCR 助手定位（macOS 预编译二进制 / 运行时编译；Windows PowerShell 脚本）
// ---------------------------------------------------------------------------

function isExecutableFile(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resourceRoots() {
  const roots = [];
  if (process.env.ZHIJIAN_RESOURCES) roots.push(process.env.ZHIJIAN_RESOURCES);
  roots.push(RESOURCE_DIR);
  if (process.resourcesPath) {
    roots.push(path.join(process.resourcesPath, 'resources'));
    roots.push(process.resourcesPath);
  }
  return roots;
}

function findResource(rel) {
  for (const root of resourceRoots()) {
    const p = path.join(root, rel);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* 继续找下一个 */ }
  }
  return null;
}

let macCompilePromise = null;

async function findSwiftc() {
  for (const c of ['/usr/bin/swiftc', '/opt/homebrew/bin/swiftc', '/usr/local/bin/swiftc']) {
    if (isExecutableFile(c)) return c;
  }
  try {
    const { stdout } = await execFileAsync('/usr/bin/xcrun', ['-f', 'swiftc'], { timeout: 10000 });
    const p = String(stdout || '').trim();
    if (p && isExecutableFile(p)) return p;
  } catch { /* 没有 Xcode 命令行工具 */ }
  return null;
}

async function compileMacBinary(source, cacheDir, target) {
  const swiftc = await findSwiftc();
  if (!swiftc) {
    throw new UserError('COMPONENT_MISSING', 'OCR 文字识别组件不可用：未找到可执行的 OCR 助手（ocr-macos），且本机没有 swiftc（请安装 Xcode 命令行工具后重试）');
  }
  await fsp.mkdir(cacheDir, { recursive: true });
  const buildDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-ocr-build-'));
  const tmpOut = path.join(buildDir, 'ocr-macos');
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  try {
    await new Promise((resolve, reject) => {
      execFile(
        swiftc,
        ['-O', '-target', `${arch}-apple-macos11.0`, '-o', tmpOut, source],
        { timeout: 240000, maxBuffer: 8 * 1024 * 1024 },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = String(stderr || '').split(/\r?\n/).filter((l) => /error:/i.test(l)).slice(-2).join(' | ')
              || String((err && err.message) || err);
            reject(new UserError('COMPONENT_MISSING', `OCR 文字识别助手编译失败：${detail.slice(0, 300)}`));
          } else {
            resolve();
          }
        },
      );
    });
    try {
      await fsp.rename(tmpOut, target);
    } catch {
      if (!isExecutableFile(target)) {
        await fsp.copyFile(tmpOut, target);
        await fsp.chmod(target, 0o755);
      }
    }
    return target;
  } finally {
    await fsp.rm(buildDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function resolveMacOcrBin() {
  const envBin = process.env.ZHIJIAN_OCR_BIN;
  if (envBin) {
    if (isExecutableFile(envBin)) return envBin;
    throw new UserError('COMPONENT_MISSING', `OCR 文字识别组件不可用：ZHIJIAN_OCR_BIN 指向的助手不存在或不可执行（${envBin}）`);
  }
  for (const rel of ['bin/ocr-macos', 'ocr-macos']) {
    const p = findResource(rel);
    if (p && isExecutableFile(p)) return p;
  }
  // 没有现成助手：尝试用 swiftc 从源码编译，缓存到系统临时目录（按源码内容哈希区分版本）。
  const source = findResource('ocr-macos.swift');
  if (!source) {
    throw new UserError('COMPONENT_MISSING', 'OCR 文字识别组件缺失：找不到 ocr-macos 助手或其源码 ocr-macos.swift');
  }
  const srcBytes = await fsp.readFile(source);
  const key = crypto.createHash('sha1').update(srcBytes).digest('hex').slice(0, 12);
  const cacheDir = path.join(os.tmpdir(), 'zhijian-ocr-bin', key);
  const cached = path.join(cacheDir, 'ocr-macos');
  if (isExecutableFile(cached)) return cached;
  if (!macCompilePromise) {
    macCompilePromise = compileMacBinary(source, cacheDir, cached).finally(() => { macCompilePromise = null; });
  }
  return macCompilePromise;
}

function resolveWinOcrScript() {
  for (const rel of ['ocr-win.ps1', 'resources/ocr-win.ps1']) {
    const p = findResource(rel);
    if (p) return p;
  }
  throw new UserError('COMPONENT_MISSING', 'OCR 文字识别组件缺失：找不到 ocr-win.ps1');
}

async function ensureOcrComponent() {
  const envBin = process.env.ZHIJIAN_OCR_BIN;
  if (envBin && /\.(c|m)?js$/i.test(envBin)) {
    try { await fsp.access(envBin); return; } catch {}
  }
  if (process.platform === 'darwin') {
    await resolveMacOcrBin();
    return;
  }
  if (process.platform === 'win32') {
    resolveWinOcrScript();
    return;
  }
  throw new UserError('COMPONENT_MISSING', 'OCR 文字识别目前仅支持 macOS（Vision）与 Windows（Windows.Media.Ocr），当前系统暂无可用识别组件');
}

async function execCapture(cmd, args, opts = {}) {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: opts.timeout || OCR_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
      env: process.env,
    });
    return String(stdout || '');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new UserError('COMPONENT_MISSING', `OCR 文字识别组件不可用：找不到可执行程序 ${opts.displayName || cmd}`);
    }
    if (err && (err.killed || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT')) {
      throw new UserError('OCR_TIMEOUT', '文字识别超时，请稍后重试或减少页数');
    }
    const stderr = String((err && err.stderr) || '').trim();
    const detail = stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
    throw new UserError('OCR_FAILED', `文字识别失败${detail ? '：' + detail.slice(0, 300) : ''}`);
  }
}

function normalizeLine(raw) {
  if (!raw) return null;
  const text = String(raw.text ?? '').replace(/\r/g, '').trim();
  if (!text) return null;
  const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const clamp = (v) => Math.min(1, Math.max(0, v));
  const confidence = Number.isFinite(Number(raw.confidence)) ? clamp(Number(raw.confidence)) : null;
  return {
    text,
    confidence,
    x: clamp(num(raw.x)),
    y: clamp(num(raw.y)),
    w: clamp(num(raw.w)),
    h: clamp(num(raw.h)),
  };
}

function parseOcrJson(stdout) {
  const text = String(stdout || '').trim();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    try {
      data = start >= 0 && end > start ? JSON.parse(text.slice(start, end + 1)) : null;
    } catch {
      data = null;
    }
  }
  if (!data || !Array.isArray(data.lines)) {
    throw new UserError('OCR_FAILED', '文字识别组件返回的结果格式不正确');
  }
  const lines = data.lines.map(normalizeLine).filter(Boolean);
  return { text: lines.map((l) => l.text).join('\n'), lines };
}

function avgConfidence(lines) {
  const vals = (lines || []).map((l) => l.confidence).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!vals.length) return null;
  return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10000) / 10000;
}

function avgOf(vals) {
  const list = vals.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (!list.length) return null;
  return Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10000) / 10000;
}

async function runOcrHelper(imagePath, languages) {
  // 测试助手：跨平台可注入 .js/.mjs/.cjs 脚本（用当前 Node/Electron 运行时执行），避免依赖 shell。
  const envBin = process.env.ZHIJIAN_OCR_BIN;
  if (envBin && /\.(c|m)?js$/i.test(envBin)) {
    const stdout = await execCapture(process.execPath, [envBin, imagePath, JSON.stringify({ languages: languages.join(',') })], {
      displayName: 'ocr-test-helper',
    });
    return parseOcrJson(stdout);
  }
  if (process.platform === 'darwin') {
    const bin = await resolveMacOcrBin();
    const stdout = await execCapture(bin, [imagePath, JSON.stringify({ languages: languages.join(',') })], {
      displayName: 'ocr-macos',
    });
    return parseOcrJson(stdout);
  }
  if (envBin) {
    const stdout = await execCapture(envBin, [imagePath, JSON.stringify({ languages: languages.join(',') })], {
      displayName: 'ocr-test-helper',
    });
    return parseOcrJson(stdout);
  }
  if (process.platform === 'win32') {
    const script = resolveWinOcrScript();
    const winLangs = languages.map(toWindowsLanguage).join(',');
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
      imagePath, JSON.stringify({ languages: winLangs }),
    ];
    try {
      const stdout = await execCapture('powershell.exe', args, { displayName: 'powershell.exe' });
      return parseOcrJson(stdout);
    } catch (err) {
      // 极少数环境只有 PowerShell 7（pwsh.exe）
      if (err instanceof UserError && err.code === 'COMPONENT_MISSING') {
        const stdout = await execCapture('pwsh.exe', args, { displayName: 'pwsh.exe' });
        return parseOcrJson(stdout);
      }
      throw err;
    }
  }
  throw new UserError('COMPONENT_MISSING', 'OCR 文字识别目前仅支持 macOS（Vision）与 Windows（Windows.Media.Ocr），当前系统暂无可用识别组件');
}

// ---------------------------------------------------------------------------
// PDF 渲染 / 图片预处理
// ---------------------------------------------------------------------------

async function openPdfjs(file, password) {
  const bytes = await fsp.readFile(file);
  const params = {
    data: new Uint8Array(bytes),
    standardFontDataUrl,
    useWorkerFetch: false,
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  };
  const provided = typeof password === 'string' && password.length > 0;
  if (provided) params.password = password;
  let task;
  try {
    task = pdfjsLib.getDocument(params);
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch { /* ignore */ }
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    const code = err && err.code;
    const isPw = (err && err.name === 'PasswordException') || code === 1 || code === 2
      || /password/i.test(msg) || /encrypt/i.test(msg);
    if (isPw) {
      if (code === 2 || /incorrect password|invalid password|password incorrect/i.test(msg)) {
        throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      }
      if (provided) throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码保护，请输入打开密码后重试');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

function enhanceSharp(input) {
  // 扫描件增强：自动摆正（rotate）、灰度、对比度归一化、轻度锐化。不改尺寸。
  let p = sharp(input, { failOn: 'none' }).rotate();
  p = p.greyscale().normalise().sharpen({ sigma: 0.8 });
  return p.png({ compressionLevel: 6 });
}

async function pdfPageHasText(pdf, pn) {
  const page = await pdf.getPage(pn);
  try {
    const tc = await page.getTextContent();
    const text = (tc.items || []).map((it) => (typeof it.str === 'string' ? it.str : '')).join('');
    return text.replace(/\s+/g, '').length > 0;
  } finally {
    try { page.cleanup(); } catch { /* ignore */ }
  }
}

/**
 * 把输入（图片或 PDF）准备成待识别的 PNG 页。
 * 返回页元数据：{page, imagePath, width, height, sourceKind}。
 */
async function preparePages(file, workDir, opts = {}) {
  const requestedDpi = Math.min(400, Math.max(96, Math.round(Number(opts.dpi) || 200)));
  const maxDim = 4200;
  const warnings = opts.warnings || [];
  const pages = [];

  if (isPdf(file)) {
    const { pdf, task } = await openPdfjs(file, opts.password);
    try {
      const total = pdf.numPages;
      let pageList = Array.from({ length: total }, (_, i) => i + 1);
      // pages：页码范围（如 "2-3" / "1,3-4"）；留空/未给 = 全部页。仅 PDF 生效。
      if (opts.pages !== undefined && opts.pages !== null && String(opts.pages).trim() !== '') {
        pageList = [];
        for (const [a, b] of parseRanges(opts.pages, total)) {
          for (let p = a; p <= b; p += 1) if (!pageList.includes(p)) pageList.push(p);
        }
      }
      // skipTextPages：先用 pdfjs 判断页面已有文字层（去空白后非空），有则该页不参与 OCR，并记入 skippedTextPages。
      if (opts.skipTextPages) {
        const kept = [];
        for (const pn of pageList) {
          if (await pdfPageHasText(pdf, pn)) {
            if (Array.isArray(opts.skippedTextPages)) opts.skippedTextPages.push(pn);
          } else {
            kept.push(pn);
          }
        }
        pageList = kept;
      }
      for (let pi = 0; pi < pageList.length; pi += 1) {
        const pn = pageList[pi];
        const page = await pdf.getPage(pn);
        const base = page.getViewport({ scale: 1 });
        let scale = requestedDpi / 72;
        const biggest = Math.max(base.width, base.height);
        if (biggest > 0 && biggest * scale > maxDim) scale = maxDim / biggest;
        const vp = page.getViewport({ scale });
        const canvas = createCanvas(Math.max(1, Math.ceil(vp.width)), Math.max(1, Math.ceil(vp.height)));
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
        const rawPng = canvas.toBuffer('image/png');
        const imagePath = path.join(workDir, `page-${String(pn).padStart(4, '0')}.png`);
        let width = canvas.width;
        let height = canvas.height;
        if (opts.enhance) {
          try {
            const info = await enhanceSharp(rawPng).toFile(imagePath);
            width = info.width;
            height = info.height;
          } catch {
            await fsp.writeFile(imagePath, rawPng);
            warnings.push({ code: 'ENHANCE_SKIPPED', page: pn, message: '该页图像增强未成功，已使用未增强的原始渲染结果识别' });
          }
        } else {
          await fsp.writeFile(imagePath, rawPng);
        }
        pages.push({ page: pn, imagePath, width, height, sourceKind: 'pdf' });
      }
    } finally {
      try { await pdf.destroy(); } catch { /* ignore */ }
      try { await task.destroy(); } catch { /* ignore */ }
    }
    return pages;
  }

  // 图片：先用 sharp 摆正 EXIF 方向并转成 PNG（Vision 对 webp/avif 等格式支持不稳定）。
  const imagePath = path.join(workDir, 'image-0001.png');
  let info = null;
  if (opts.enhance) {
    try {
      info = await enhanceSharp(file).toFile(imagePath);
    } catch {
      info = null;
      warnings.push({ code: 'ENHANCE_SKIPPED', page: 1, message: '图像增强未成功，已使用未增强的原图识别' });
    }
  }
  if (!info) {
    try {
      let p = sharp(file, { failOn: 'none' }).rotate();
      info = await p.png({ compressionLevel: 6 }).toFile(imagePath);
    } catch {
      throw new UserError('IMAGE_CORRUPT', `无法读取图片：${path.basename(file)}`);
    }
  }
  pages.push({ page: 1, imagePath, width: info.width, height: info.height, sourceKind: 'image' });
  return pages;
}

async function ocrInputFile(file, workDir, opts) {
  const warnings = opts.warnings || [];
  const skippedTextPages = [];
  const prepared = await preparePages(file, workDir, {
    dpi: opts.dpi, enhance: opts.enhance, warnings,
    pages: opts.pages,
    password: opts.password,
    skipTextPages: opts.skipTextPages === true,
    skippedTextPages,
  });
  const pages = [];
  for (let i = 0; i < prepared.length; i += 1) {
    const p = prepared[i];
    if (opts.onProgress) {
      opts.onProgress({ current: i + 1, total: prepared.length, page: p.page, pageTotal: prepared.length });
    }
    const res = await runOcrHelper(p.imagePath, opts.languages);
    pages.push({
      ...p,
      page: p.page,
      text: res.text,
      lines: res.lines,
      confidenceAvg: avgConfidence(res.lines),
    });
  }
  const text = pages.map((p) => p.text).filter((t) => t !== '').join('\n\n');
  if (prepared.length === 0 && skippedTextPages.length > 0) {
    warnings.push({
      code: 'ALL_PAGES_SKIPPED',
      pages: skippedTextPages.slice(),
      message: `所有待处理页面都已有文字层，已跳过文字识别（共 ${skippedTextPages.length} 页）`,
    });
  }
  return {
    pages, text, confidenceAvg: avgOf(pages.map((p) => p.confidenceAvg)), warnings,
    skippedTextPages,
  };
}

function previewText(text, max = 180) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max) + '…';
}

// ---------------------------------------------------------------------------
// 可搜索 PDF：原页面 + 不可见文字层
// ---------------------------------------------------------------------------

const NON_WINANSI_RE = /[^\u0000-\u007f\u00a0-\u00ff\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178]/g;

function isWinAnsiText(text) {
  NON_WINANSI_RE.lastIndex = 0;
  return !NON_WINANSI_RE.test(text);
}

function cjkFontCandidates() {
  const list = [];
  if (process.env.ZHIJIAN_CJK_FONT) list.push(process.env.ZHIJIAN_CJK_FONT);
  const bundled = findResource('fonts/NotoSansSC-Regular.otf');
  if (bundled) list.push(bundled);
  if (process.platform === 'darwin') {
    list.push('/System/Library/Fonts/Supplemental/Arial Unicode.ttf');
    list.push('/Library/Fonts/Arial Unicode.ttf');
    list.push('/System/Library/Fonts/Supplemental/Songti.ttf');
  } else if (process.platform === 'win32') {
    const winDir = process.env.WINDIR || 'C:\\Windows';
    list.push(path.join(winDir, 'Fonts', 'simhei.ttf'));
    list.push(path.join(winDir, 'Fonts', 'simsun.ttc'));
    list.push(path.join(winDir, 'Fonts', 'msyh.ttc'));
  } else {
    list.push('/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc');
    list.push('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc');
  }
  return list;
}

async function loadPdfLibForEdit(file, password) {
  const bytes = await fsp.readFile(file);
  try {
    const loadOpts = { updateMetadata: false };
    if (typeof password === 'string') loadOpts.password = password;
    const doc = await PDFDocument.load(bytes, loadOpts);
    if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return doc;
  } catch (err) {
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/Password incorrect|incorrect password/i.test(msg)) {
      throw new UserError('BAD_PASSWORD', 'PDF 密码不正确，请检查后重试');
    }
    if (/encrypt/i.test(msg) || (err && err.name === 'EncryptedPDFError')) {
      throw new UserError('ENCRYPTED_PDF', '这个 PDF 有密码或加密保护：无法在保留原页面的同时生成可搜索 PDF（可改用 txt / docx 输出）');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

/**
 * 生成可搜索 PDF。
 * pages 为 ocrInputFile 的结果页（含 lines 与归一化坐标，原点左下）。
 * 返回 {bytes, drawnLines, skippedLines, fontMode, warnings}。
 */
async function writeSearchablePdf(sourceFile, pages, outPath, password) {
  const warnings = [];
  const sourceIsPdf = isPdf(sourceFile);
  const doc = sourceIsPdf ? await loadPdfLibForEdit(sourceFile, password) : await PDFDocument.create();
  if (!sourceIsPdf) {
    doc.setProducer('Zhijian Qingzhuan (指间轻转)');
    doc.setCreator('Zhijian Qingzhuan (指间轻转)');
  }

  doc.registerFontkit(fontkit);
  const helvetica = await doc.embedFont(StandardFonts.Helvetica);
  let cjkFont = null;
  let cjkTried = false;
  let cjkEmbedError = null;

  async function getCjkFont() {
    if (cjkTried) return cjkFont;
    cjkTried = true;
    for (const fontPath of cjkFontCandidates()) {
      try {
        if (!fs.existsSync(fontPath)) continue;
        if (/\.ttc$/i.test(fontPath)) continue; // pdf-lib 的 fontkit 嵌入对字体集合（TTC）支持不稳定，优先用单字体 TTF
        const bytes = await fsp.readFile(fontPath);
        cjkFont = await doc.embedFont(bytes, { subset: true });
        break;
      } catch (err) {
        cjkEmbedError = String((err && err.message) || err);
        cjkFont = null;
      }
    }
    return cjkFont;
  }

  let drawnLines = 0;
  let skippedLines = 0;
  let partialLines = 0;
  let cjkUsed = false;

  for (let i = 0; i < pages.length; i += 1) {
    const src = pages[i];
    let page;
    if (sourceIsPdf) {
      // 识别页可能只是原 PDF 的子集（页码范围/跳过已有文字层页）：按原始页码把文字层叠加到对应页，
      // 未识别的页保留原样。缺 page 字段时退回按顺序映射。
      const pn = Number.isInteger(src.page) && src.page >= 1 && src.page <= doc.getPageCount() ? src.page : i + 1;
      page = doc.getPage(pn - 1);
    } else {
      // 图片输入：新建页面，图片铺满整页（150 DPI → pt）。
      const pw = Math.max(72, src.width * 72 / IMAGE_PDF_DPI);
      const ph = Math.max(72, src.height * 72 / IMAGE_PDF_DPI);
      page = doc.addPage([pw, ph]);
      const pngBytes = await fsp.readFile(src.imagePath);
      const img = await doc.embedPng(pngBytes);
      page.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
    }

    // 页面旋转与裁剪框（pdf-lib 坐标基于 MediaBox，未应用 /Rotate）。
    const rawRot = page.getRotation().angle;
    const rotation = ((Math.round(Number(rawRot) || 0) % 360) + 360) % 360;
    const box = typeof page.getCropBox === 'function' ? page.getCropBox() : page.getMediaBox();
    const cw = box.width;
    const ch = box.height;
    const ox = box.x || 0;
    const oy = box.y || 0;
    const rotated = rotation === 90 || rotation === 270;
    const Wd = rotated ? ch : cw; // 显示方向页宽（pt）
    const Hd = rotated ? cw : ch; // 显示方向页高（pt）

    for (const line of (src.lines || [])) {
      const raw = String(line.text || '').replace(/[\u0000-\u001f]/g, ' ').trim();
      if (!raw) continue;
      let text = raw;
      let font = helvetica;
      if (!isWinAnsiText(raw)) {
        const cjk = await getCjkFont();
        if (cjk) {
          font = cjk;
          cjkUsed = true;
        } else {
          // 没有可嵌入的中文字体：只保留能用 Helvetica 编码的字符，并如实告警。
          NON_WINANSI_RE.lastIndex = 0;
          const cleaned = raw.replace(NON_WINANSI_RE, '').replace(/\s+/g, ' ').trim();
          if (!cleaned) { skippedLines += 1; continue; }
          text = cleaned;
          partialLines += 1;
        }
      }
      if (!text) { skippedLines += 1; continue; }

      const h = Math.max(0.004, Number(line.h) || 0.02);
      const w = Math.max(0.004, Number(line.w) || 0.02);
      let size = Math.max(2, h * Hd * 0.86);
      try {
        const widthAt1 = font.widthOfTextAtSize(text, 1);
        if (widthAt1 > 0) {
          const byWidth = (w * Wd * 0.98) / widthAt1;
          if (byWidth > 0 && byWidth < size) size = Math.max(1.5, byWidth);
        }
      } catch { /* 宽度估算失败不影响绘制 */ }

      // 显示坐标（左下原点）→ 页面内容坐标（按 /Rotate 逆变换），再叠加裁剪框偏移。
      const dx = Math.min(1, Math.max(0, Number(line.x) || 0)) * Wd;
      const dy = (Math.min(1, Math.max(0, Number(line.y) || 0)) + h * 0.16) * Hd;
      let x; let y;
      if (rotation === 90) { x = cw - dy; y = dx; }
      else if (rotation === 180) { x = cw - dx; y = ch - dy; }
      else if (rotation === 270) { x = dy; y = ch - dx; }
      else { x = dx; y = dy; }
      x += ox; y += oy;

      try {
        page.drawText(text, {
          x, y, size, font, color: rgb(0, 0, 0), opacity: 0, rotate: degrees(rotation),
        });
        drawnLines += 1;
      } catch {
        skippedLines += 1;
      }
    }
  }

  if (partialLines > 0) {
    warnings.push({
      code: 'TEXT_LAYER_CJK_SKIPPED',
      count: partialLines,
      message: `未找到可嵌入的中文字体（可设置 ZHIJIAN_CJK_FONT 指向 .ttf/.otf 字体），${partialLines} 行文字中的非拉丁字符未加入 PDF 文字层；原页面图像仍完整保留`,
    });
  }
  if (skippedLines > 0) {
    warnings.push({
      code: 'TEXT_LAYER_LINES_SKIPPED',
      count: skippedLines,
      message: `${skippedLines} 行文字未能加入 PDF 文字层（字符无法编码或绘制失败），原页面图像仍完整保留`,
    });
  }
  if (cjkTried && !cjkFont) {
    warnings.push({
      code: 'CJK_FONT_UNAVAILABLE',
      message: `未找到可嵌入的中文字体${cjkEmbedError ? '（' + String(cjkEmbedError).slice(0, 120) + '）' : ''}，PDF 文字层仅包含西文/拉丁字符`,
    });
  }

  const bytes = await doc.save({ useObjectStreams: true });
  await fsp.writeFile(outPath, bytes);
  return {
    bytes: bytes.length, drawnLines, skippedLines,
    fontMode: cjkUsed ? 'cjk' : 'standard', warnings,
  };
}

// ---------------------------------------------------------------------------
// 导出：R01 文字识别（图片 / PDF 扫描件 → txt / docx / 可搜索 PDF）
// ---------------------------------------------------------------------------

function normalizeRecognizeFormat(format) {
  const f = String(format || 'txt').toLowerCase();
  if (f === 'text' || f === 'txt') return 'txt';
  if (f === 'docx') return 'docx';
  if (f === 'pdf') return 'pdf';
  throw new UserError('INVALID_FORMAT', `不支持的输出格式：${format}（可选 txt / docx / pdf）`);
}

/** 把各页 lines 展平成 [{page, text, confidence, x, y, w, h}]（逐行置信度可能为 null）。 */
function flattenOcrLines(pages) {
  const out = [];
  for (const pg of (pages || [])) {
    for (const line of (pg.lines || [])) {
      out.push({
        page: pg.page,
        text: line.text,
        confidence: typeof line.confidence === 'number' && Number.isFinite(line.confidence) ? line.confidence : null,
        x: line.x, y: line.y, w: line.w, h: line.h,
      });
    }
  }
  return out;
}

/** 是否拿到了逐行置信度；拿不到时补一条如实的 warning（整页平均置信度仍保留在 confidenceAvg）。 */
function lineConfidenceInfo(lines, warnings) {
  const available = (lines || []).some((l) => typeof l.confidence === 'number' && Number.isFinite(l.confidence));
  if (lines && lines.length > 0 && !available) {
    warnings.push({
      code: 'NO_LINE_CONFIDENCE',
      message: '当前系统 OCR 未提供逐行置信度，只有整页平均置信度可参考（可能为空）',
    });
  }
  return available;
}

async function writeTextFile(outPath, ocrResult) {
  const text = ocrResult.text ? ocrResult.text.replace(/\n*$/, '\n') : '';
  await fsp.writeFile(outPath, text, 'utf8');
}

async function writeDocxFile(outPath, ocrResult) {
  const children = [];
  ocrResult.pages.forEach((pg, idx) => {
    if (idx > 0) children.push(new Paragraph({ children: [new PageBreak()] }));
    const lines = pg.text ? pg.text.split('\n') : [''];
    for (const line of lines) {
      children.push(new Paragraph({
        children: [new TextRun({ text: line, size: 22 })],
        spacing: { after: 60 },
      }));
    }
  });
  if (!children.length) children.push(new Paragraph({ text: '' }));
  const doc = new Document({
    creator: 'Zhijian Qingzhuan (指间轻转)',
    title: 'OCR 识别结果',
    sections: [{ children }],
  });
  const buf = await Packer.toBuffer(doc);
  await fsp.writeFile(outPath, buf);
  return buf.length;
}

// ---------------------------------------------------------------------------
// OCR 校对：读取/写回 OCR 输出（仅 .txt / .docx；可搜索 PDF 的文字层不支持回写）
// ---------------------------------------------------------------------------

const PROOF_UNSUPPORTED_MESSAGE = 'OCR 校对只支持 .txt 与 .docx 输出；可搜索 PDF 的文字层不支持回写，请重新生成 txt / docx 后校对';

function decodeXmlText(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return String(s || '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, ent) => {
    if (ent.charAt(0) === '#') {
      const cp = ent.charAt(1).toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return Object.prototype.hasOwnProperty.call(named, ent) ? named[ent] : m;
  });
}

/** 从 word/document.xml 提取纯文本：每个 w:p 一行，w:t 文本、w:tab → \t、w:br/w:cr → \n。 */
function docxXmlToText(xml) {
  const src = String(xml || '');
  const bodyMatch = /<w:body(?:\s[^>]*)?>([\s\S]*)<\/w:body>/.exec(src);
  const body = bodyMatch ? bodyMatch[1] : src;
  const paraRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>|<w:p(?:\s[^>]*)?\/>/g;
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab(?:\s[^>]*)?\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>/g;
  const out = [];
  let m;
  while ((m = paraRe.exec(body))) {
    if (/\/>\s*$/.test(m[0]) && m[1] === undefined) {
      out.push('');
      continue;
    }
    const inner = m[1] || '';
    let text = '';
    let tm;
    tokenRe.lastIndex = 0;
    while ((tm = tokenRe.exec(inner))) {
      if (tm[1] !== undefined) text += decodeXmlText(tm[1]);
      else if (tm[0].startsWith('<w:tab')) text += '\t';
      else text += '\n';
    }
    out.push(text);
  }
  return out.join('\n');
}

function paragraphFromProofLine(line) {
  const parts = String(line ?? '').split('\t');
  const runs = [];
  parts.forEach((part, i) => {
    if (i > 0) runs.push(new Tab());
    if (part) runs.push(new TextRun({ text: part, size: 22 }));
  });
  if (!runs.length) runs.push(new TextRun({ text: '', size: 22 }));
  return new Paragraph({ children: runs, spacing: { after: 60 } });
}

/**
 * 读取 OCR 输出的可校对文本。
 * .txt：UTF-8 原文（去 BOM）；.docx：解析 word/document.xml 的段落文本。
 * 其他格式（含可搜索 PDF）→ UserError('OCR_PROOF_UNSUPPORTED')。
 * 返回 { ok:true, path, format:'txt'|'docx', text }
 */
export async function readOcrProof(file) {
  await assertFiles([file], null, PROOF_UNSUPPORTED_MESSAGE);
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.txt') {
    let text = await fsp.readFile(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return { ok: true, path: file, format: 'txt', text };
  }
  if (ext === '.docx') {
    let xml;
    try {
      const zip = await JSZip.loadAsync(await fsp.readFile(file));
      const part = zip.file('word/document.xml');
      if (!part) throw new Error('missing word/document.xml');
      xml = await part.async('string');
    } catch {
      throw new UserError('OCR_PROOF_UNSUPPORTED', `无法读取 Word 文件（文件可能已损坏或不是有效的 .docx）：${path.basename(file)}`);
    }
    return { ok: true, path: file, format: 'docx', text: docxXmlToText(xml) };
  }
  throw new UserError('OCR_PROOF_UNSUPPORTED', PROOF_UNSUPPORTED_MESSAGE);
}

/**
 * 把校对后的文本写回 OCR 输出。
 * .txt：UTF-8 覆盖写入；.docx：用 docx 生成器重建（每行一个段落，\t 写为制表符）。
 * 其他格式（含可搜索 PDF）→ UserError('OCR_PROOF_UNSUPPORTED')；不新建、不删除文件。
 * 返回 { ok:true, path, format:'txt'|'docx', bytes }
 */
export async function saveOcrProof(file, text) {
  await assertFiles([file], null, PROOF_UNSUPPORTED_MESSAGE);
  const ext = path.extname(String(file || '')).toLowerCase();
  const value = String(text ?? '');
  if (ext === '.txt') {
    await fsp.writeFile(file, value, 'utf8');
    const st = await fsp.stat(file);
    return { ok: true, path: file, format: 'txt', bytes: st.size };
  }
  if (ext === '.docx') {
    const lines = value.replace(/\r\n?/g, '\n').split('\n');
    const children = lines.map(paragraphFromProofLine);
    if (!children.length) children.push(paragraphFromProofLine(''));
    const doc = new Document({
      creator: 'Zhijian Qingzhuan (指间轻转)',
      title: 'OCR 校对结果',
      sections: [{ children }],
    });
    const buf = await Packer.toBuffer(doc);
    await fsp.writeFile(file, buf);
    return { ok: true, path: file, format: 'docx', bytes: buf.length };
  }
  throw new UserError('OCR_PROOF_UNSUPPORTED', PROOF_UNSUPPORTED_MESSAGE);
}

/**
 * R01 文字识别：对每份图片 / PDF 做 OCR，输出 .txt / .docx / 可搜索 PDF。
 * opts: { outDir, format: 'txt'|'docx'|'pdf'|'text', languages, dpi, pages, password, onProgress }
 * 返回 { ok, items:[{input, output, ok, text, lines:[{page,text,confidence,x,y,w,h}], confidenceAvailable,
 *   textPreview, pages, confidenceAvg, ...}], okCount, folder }
 * 逐行置信度：系统 OCR 提供时 confidence 为 0..1，不可得时为 null 并附 NO_LINE_CONFIDENCE warning。
 */
export async function recognizeFiles(files, opts = {}) {
  await assertFiles(files, (f) => isImage(f) || isPdf(f), '文字识别只能处理常见图片（PNG/JPG/WebP 等）或 PDF 文件');
  const format = normalizeRecognizeFormat(opts.format);
  const outDir = ensureDir(String(opts.outDir || ''));
  const languages = resolveOcrLanguages(opts.languages);
  await ensureOcrComponent();

  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: 'ocr' });
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-ocr-'));
    try {
      const result = await ocrInputFile(file, workDir, {
        languages,
        dpi: opts.dpi,
        enhance: false,
        pages: opts.pages,
        password: opts.password,
        skipTextPages: opts.skipTextPages === true,
        onProgress: (pg) => {
          if (opts.onProgress) {
            opts.onProgress({
              current: i + 1, total: files.length, file: path.basename(file), stage: 'ocr',
              page: pg.page, pageTotal: pg.pageTotal,
            });
          }
        },
      });
      const base = safeName(baseOf(file), 'ocr');
      const warnings = [...result.warnings];
      if (!String(result.text || '').trim()) warnings.push({ code: 'OCR_EMPTY', message: '未识别到任何文字（结果为空），请检查图片是否清晰、语言设置是否正确' });
      let output;
      if (format === 'txt') {
        output = uniquePath(outDir, base, '.txt');
        await writeTextFile(output, result);
      } else if (format === 'docx') {
        output = uniquePath(outDir, base, '.docx');
        await writeDocxFile(output, result);
      } else {
        output = uniquePath(outDir, `${base}-ocr`, '.pdf');
        const info = await writeSearchablePdf(file, result.pages, output, opts.password);
        warnings.push(...info.warnings);
      }
      const allLines = flattenOcrLines(result.pages);
      const confidenceAvailable = lineConfidenceInfo(allLines, warnings);
      const size = (await fsp.stat(output)).size;
      items.push({
        input: file, output, ok: true, format,
        text: result.text,
        lines: allLines,
        confidenceAvailable,
        textPreview: previewText(result.text),
        pages: result.pages.length,
        skippedTextPages: result.skippedTextPages,
        confidenceAvg: result.confidenceAvg,
        size,
        ...(warnings.length ? { warnings } : {}),
      });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('OCR_FAILED', String((err && err.message) || err));
      items.push({
        input: file, ok: false, code: u.code || 'OCR_FAILED', error: u.message || String(err),
      });
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  const okCount = items.filter((x) => x.ok).length;
  const emptyCount = items.filter((x) => x.ok && Array.isArray(x.warnings) && x.warnings.some((w) => w && w.code === 'OCR_EMPTY')).length;
  return { ok: true, items, okCount, folder: outDir, format, ...(emptyCount ? { warnings: [{ code: 'OCR_EMPTY', message: `有 ${emptyCount} 个文件未识别到任何文字（结果为空），请核对图片清晰度与语言设置` }] } : {}) };
}

// ---------------------------------------------------------------------------
// 导出：R02 扫描件工作流（增强 → OCR → 可搜索 PDF / txt / docx）
// ---------------------------------------------------------------------------

/**
 * R02 扫描件工作流。
 * opts: { outDir, languages, output: 'searchable-pdf'|'txt'|'docx', enhance (默认 true), dpi, onProgress }
 * 返回 { ok, items, okCount, folder, output }
 */
export async function scanWorkflow(files, opts = {}) {
  await assertFiles(files, (f) => isImage(f) || isPdf(f), '扫描件工作流只能处理常见图片或 PDF 文件');
  const outputMode = ['searchable-pdf', 'txt', 'docx'].includes(opts.output) ? opts.output : 'searchable-pdf';
  const enhance = opts.enhance !== false;
  const outDir = ensureDir(String(opts.outDir || ''));
  const languages = resolveOcrLanguages(opts.languages);
  await ensureOcrComponent();
  const dpi = opts.dpi || (enhance ? 220 : 200);

  const items = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (opts.onProgress) opts.onProgress({ current: i + 1, total: files.length, file: path.basename(file), stage: 'scan-workflow' });
    const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-scan-'));
    try {
      const warnings = [];
      const result = await ocrInputFile(file, workDir, {
        languages, dpi, enhance, warnings,
        pages: opts.pages,
        password: opts.password,
        skipTextPages: opts.skipTextPages === true,
        onProgress: (pg) => {
          if (opts.onProgress) {
            opts.onProgress({
              current: i + 1, total: files.length, file: path.basename(file), stage: 'scan-workflow',
              page: pg.page, pageTotal: pg.pageTotal,
            });
          }
        },
      });
      if (!String(result.text || '').trim()) warnings.push({ code: 'OCR_EMPTY', message: '未识别到任何文字（结果为空），请检查图片是否清晰、语言设置是否正确' });
      const base = safeName(baseOf(file), 'scan');
      let output;
      if (outputMode === 'txt') {
        output = uniquePath(outDir, base, '.txt');
        await writeTextFile(output, result);
      } else if (outputMode === 'docx') {
        output = uniquePath(outDir, base + '-ocr', '.docx');
        await writeDocxFile(output, result);
      } else {
        output = uniquePath(outDir, base + '-searchable', '.pdf');
        const info = await writeSearchablePdf(file, result.pages, output, opts.password);
        warnings.push(...info.warnings);
      }
      const allLines = flattenOcrLines(result.pages);
      const confidenceAvailable = lineConfidenceInfo(allLines, warnings);
      const size = (await fsp.stat(output)).size;
      items.push({
        input: file, output, ok: true, format: outputMode, enhanced: enhance,
        text: result.text,
        lines: allLines,
        confidenceAvailable,
        textPreview: previewText(result.text),
        pages: result.pages.length,
        skippedTextPages: result.skippedTextPages,
        confidenceAvg: result.confidenceAvg,
        size,
        ...(warnings.length ? { warnings } : {}),
      });
    } catch (err) {
      const u = err instanceof UserError ? err : new UserError('OCR_FAILED', String((err && err.message) || err));
      items.push({
        input: file, ok: false, code: u.code || 'OCR_FAILED', error: u.message || String(err),
      });
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  const okCount = items.filter((x) => x.ok).length;
  const emptyCount = items.filter((x) => x.ok && Array.isArray(x.warnings) && x.warnings.some((w) => w && w.code === 'OCR_EMPTY')).length;
  return { ok: true, items, okCount, folder: outDir, output: outputMode, ...(emptyCount ? { warnings: [{ code: 'OCR_EMPTY', message: `有 ${emptyCount} 个文件未识别到任何文字（结果为空），请核对图片清晰度与语言设置` }] } : {}) };
}

// ---------------------------------------------------------------------------
// 导出：R03 表格识别（Vision 行框 → 启发式行列 → Excel）
// ---------------------------------------------------------------------------

/** 把一行识别文本按 2 个及以上连续空格拆成多个候选单元格，并按字符占比估算 x 位置。 */
function splitLineCells(line) {
  const raw = String(line.text || '').replace(/\t/g, '  ').replace(/\u00a0/g, ' ').trim();
  if (!raw) return [];
  const x = Number(line.x) || 0;
  const w = Math.max(0.001, Number(line.w) || 0.001);
  const h = Math.max(0.001, Number(line.h) || 0.02);
  const parts = raw.split(/\s{2,}/).filter(Boolean);
  if (parts.length <= 1) {
    return [{ text: raw.replace(/\s+/g, ' '), x, right: x + w, h }];
  }
  const total = raw.length || 1;
  const cells = [];
  let cursor = 0;
  for (const part of parts) {
    const idx = raw.indexOf(part, cursor);
    if (idx < 0) continue;
    cursor = idx + part.length;
    const startFrac = idx / total;
    const endFrac = cursor / total;
    cells.push({
      text: part.replace(/\s+/g, ' '),
      x: x + startFrac * w,
      right: x + endFrac * w,
      h,
    });
  }
  return cells;
}

function groupLinesIntoRows(lines) {
  const items = (lines || []).map((l) => ({
    ...l,
    cy: 1 - (Number(l.y) + Number(l.h) / 2),
    hh: Math.max(0.004, Number(l.h) || 0.02),
  }));
  items.sort((a, b) => (a.cy - b.cy) || (a.x - b.x));
  const rows = [];
  for (const it of items) {
    const tol = Math.max(0.008, Math.min(0.035, it.hh * 0.6));
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.cy - it.cy) <= Math.max(tol, last.avgH * 0.6)) {
      last.items.push(it);
      last.cy = last.items.reduce((s, x) => s + x.cy, 0) / last.items.length;
      last.avgH = last.items.reduce((s, x) => s + x.hh, 0) / last.items.length;
    } else {
      rows.push({ cy: it.cy, avgH: it.hh, items: [it] });
    }
  }
  return rows.map((r) => r.items.sort((a, b) => a.x - b.x));
}

/** 启发式表格：按行中心分组 → 单元格拆分 → 左边界聚类成列。返回二维数组。 */
export function linesToTableRows(lines) {
  const rows = groupLinesIntoRows(lines);
  const rowCells = rows.map((row) => row.flatMap((line) => splitLineCells(line)));
  const all = rowCells.flat();
  if (!all.length) return [];
  const xs = all.map((c) => c.x).sort((a, b) => a - b);
  const hs = all.map((c) => c.h).sort((a, b) => a - b);
  const medianH = hs[Math.floor(hs.length / 2)] || 0.02;
  const tol = Math.max(0.012, medianH * 0.7);
  const anchors = [];
  for (const x of xs) {
    const last = anchors[anchors.length - 1];
    if (last && x - last.sum / last.count <= tol) {
      last.sum += x;
      last.count += 1;
    } else {
      anchors.push({ sum: x, count: 1 });
    }
  }
  const anchorXs = anchors.map((a) => a.sum / a.count);
  const bounds = anchorXs.slice(1).map((x, i) => (x + anchorXs[i]) / 2);
  const matrix = rowCells.map((cells) => {
    const row = new Array(anchorXs.length).fill('');
    for (const cell of cells.slice().sort((a, b) => a.x - b.x)) {
      let col = 0;
      while (col < bounds.length && cell.x > bounds[col]) col += 1;
      row[col] = row[col] ? `${row[col]} ${cell.text}` : cell.text;
    }
    return row;
  });
  // 去掉全空列和全空行
  const keepCols = [];
  for (let c = 0; c < anchorXs.length; c += 1) {
    if (matrix.some((r) => r[c] !== '')) keepCols.push(c);
  }
  return matrix
    .map((r) => keepCols.map((c) => r[c]))
    .filter((r) => r.some((v) => v !== ''));
}

// ---------------------------------------------------------------------------
// 表格/段落共用的版式分析：视觉行聚类 → 单元格拆分 → 简单表格块（Word/Excel 共用）
// 坐标既可能是 OCR 的 0..1 归一化值，也可能是 PDF 的 pt；容差全部按行高比例计算。
// ---------------------------------------------------------------------------

const CJK_CHAR_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

function joinTwoTexts(a, b) {
  if (!a) return b;
  if (!b) return a;
  const last = a.slice(-1);
  const first = b.slice(0, 1);
  if (CJK_CHAR_RE.test(last) || CJK_CHAR_RE.test(first) || /[，。；：、！？）》】”’]/.test(first)) return a + b;
  return a + ' ' + b;
}

function joinItemTexts(items) {
  let text = '';
  let prevRight = null;
  for (const s of items) {
    const t = String(s.text || '').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    const h = Math.max(0.0005, Number(s.h) || 0.02);
    if (text && prevRight !== null) {
      const gap = Number(s.x) - prevRight;
      if (gap > Math.max(0.0005, h * 0.22)) {
        const last = text.slice(-1);
        const first = t.slice(0, 1);
        if (!(CJK_CHAR_RE.test(last) || CJK_CHAR_RE.test(first) || /^[，。；：、！？）》】”’]/.test(first))) text += ' ';
      }
    }
    text += t;
    prevRight = Math.max(prevRight ?? -Infinity, Number(s.x) + (Number(s.width) || 0));
  }
  return text.replace(/\s+/g, ' ').trim();
}

/** 按纵向中心（cy = 1 - (y + h/2)，随 y 增大而减小）聚类成视觉行。 */
function groupLineRows(lines) {
  const items = (lines || [])
    .filter((l) => l && String(l.text ?? '').trim() !== '')
    .map((l) => {
      const hh = Math.max(0.0005, Number(l.h) || 0.02);
      return { ...l, h: hh, hh, cy: 1 - ((Number(l.y) || 0) + hh / 2) };
    });
  items.sort((a, b) => (a.cy - b.cy) || ((Number(a.x) || 0) - (Number(b.x) || 0)));
  const rows = [];
  for (const it of items) {
    const tol = Math.max(0.0005, it.hh * 0.6);
    const last = rows[rows.length - 1];
    if (last && Math.abs(last.cy - it.cy) <= Math.max(tol, last.avgH * 0.6)) {
      last.lines.push(it);
      last.cy = last.lines.reduce((s, x) => s + x.cy, 0) / last.lines.length;
      last.avgH = last.lines.reduce((s, x) => s + x.hh, 0) / last.lines.length;
    } else {
      rows.push({ cy: it.cy, avgH: it.hh, lines: [it] });
    }
  }
  return rows;
}

/** 同行内的文本片段 → 单元格：先按多空格拆，再按 x 间隙合并相邻片段。 */
function rowCellsFromItems(items, rowH, body) {
  const parts = [];
  for (const it of (items || [])) {
    const raw = String(it.text ?? '').replace(/\u00a0/g, ' ').replace(/\t/g, '  ').trim();
    if (!raw) continue;
    const baseX = Number(it.x) || 0;
    const baseW = Math.max(0, Number(it.width ?? it.w) || 0);
    const baseH = Math.max(0.0005, Number(it.h) || rowH || 0.02);
    const pieces = raw.split(/\s{2,}/).filter(Boolean);
    if (pieces.length <= 1) {
      parts.push({ text: raw.replace(/\s+/g, ' '), x: baseX, right: baseX + baseW, h: baseH });
    } else {
      const total = raw.length || 1;
      let cursor = 0;
      for (const piece of pieces) {
        const idx = raw.indexOf(piece, cursor);
        if (idx < 0) continue;
        cursor = idx + piece.length;
        parts.push({
          text: piece.replace(/\s+/g, ' '),
          x: baseX + (idx / total) * baseW,
          right: baseX + (cursor / total) * baseW,
          h: baseH,
        });
      }
    }
  }
  parts.sort((a, b) => (a.x - b.x));
  const gapTol = Math.max(body * 0.9, (rowH || body) * 0.8, 0.0005);
  const cells = [];
  for (const p of parts) {
    const last = cells[cells.length - 1];
    if (last && p.x - last.right <= gapTol) {
      last.text = joinTwoTexts(last.text, p.text);
      last.right = Math.max(last.right, p.right);
    } else {
      cells.push({ ...p });
    }
  }
  return cells;
}

function clusterColumnAnchors(xs, body) {
  const sorted = xs.slice().sort((a, b) => a - b);
  const tol = Math.max(0.012, (body || 0.02) * 0.7);
  const anchors = [];
  for (const x of sorted) {
    const last = anchors[anchors.length - 1];
    if (last && x - last.sum / last.count <= tol) {
      last.sum += x;
      last.count += 1;
    } else {
      anchors.push({ sum: x, count: 1 });
    }
  }
  return anchors.map((a) => a.sum / a.count);
}

function tableMatrixFromRows(blockRows, anchors, body) {
  const cols = anchors.length;
  const bounds = anchors.slice(1).map((x, i) => (x + anchors[i]) / 2);
  const colOf = (x) => {
    let c = 0;
    while (c < bounds.length && x > bounds[c]) c += 1;
    return c;
  };
  const matrix = [];
  const spans = [];
  blockRows.forEach((r, ri) => {
    const arr = new Array(cols).fill('');
    if (r.cells.length === 1) {
      const c = r.cells[0];
      const startCol = colOf(c.x);
      const endCol = colOf(Math.max(c.x, c.right - Math.max(body * 0.1, 0.0005)));
      const span = Math.min(Math.max(0, cols - startCol), Math.max(1, endCol - startCol + 1));
      if (startCol < cols) arr[startCol] = c.text;
      if (span > 1) spans.push({ row: ri, col: startCol, span });
    } else {
      for (const c of r.cells.slice().sort((a, b) => a.x - b.x)) {
        const col = colOf(c.x);
        if (col >= cols) continue;
        arr[col] = arr[col] ? joinTwoTexts(arr[col], c.text) : c.text;
      }
    }
    matrix.push(arr);
  });
  return { matrix, spans };
}

function findTableBlocks(rows, body) {
  const blocks = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].cells.length < 2) { i += 1; continue; }
    let j = i;
    while (j < rows.length && rows[j].cells.length >= 2) j += 1;
    let start = i;
    let end = j;
    const runRows = rows.slice(start, end);
    let anchors = clusterColumnAnchors(runRows.flatMap((r) => r.cells.map((c) => c.x)), body);
    if (anchors.length >= 2 && anchors.length <= 16) {
      const baseGaps = [];
      for (let k = start + 1; k < end; k += 1) baseGaps.push(rows[k].cy - rows[k - 1].cy);
      const sortedGaps = baseGaps.filter((g) => g > 0).sort((a, b) => a - b);
      const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)] || body;
      const gapLimit = Math.max(medianGap * 2.2, body * 1.6);
      const tolX = Math.max(body * 0.8, 0.012);
      const canExtend = (row, tableRows, gap) => {
        if (!row || row.cells.length !== 1) return false;
        const c = row.cells[0];
        if (!c || String(c.text).length > 40) return false;
        if (!(gap > 0) || gap > gapLimit) return false;
        const maxRight = Math.max(...tableRows.flatMap((r) => r.cells.map((x) => x.right)));
        const first = anchors[0];
        const tableW = Math.max(0.0001, maxRight - first);
        const spanW = c.right - c.x;
        return Math.abs(c.x - first) <= tolX && spanW >= tableW * 0.5;
      };
      // 相邻的单格行若像“跨列表头”（窄文本、宽度覆盖半张表、紧贴表格）→ 并入表格作为跨列单元格
      while (start > 0 && canExtend(rows[start - 1], rows.slice(start, end), rows[start].cy - rows[start - 1].cy)) start -= 1;
      while (end < rows.length && canExtend(rows[end], rows.slice(start, end), rows[end].cy - rows[end - 1].cy)) end += 1;
      const blockRows = rows.slice(start, end);
      anchors = clusterColumnAnchors(blockRows.flatMap((r) => r.cells.map((c) => c.x)), body);
      const strongRows = blockRows.filter((r) => r.cells.length >= 2);
      const allCells = blockRows.flatMap((r) => r.cells);
      const avgLen = allCells.reduce((s, c) => s + c.text.length, 0) / Math.max(1, allCells.length);
      const shortShare = allCells.filter((c) => c.text.length <= 30).length / Math.max(1, allCells.length);
      if (strongRows.length >= 2 && anchors.length >= 2 && anchors.length <= 16
        && shortShare >= 0.6 && avgLen <= 40) {
        const { matrix, spans } = tableMatrixFromRows(blockRows, anchors, body);
        blocks.push({ start, end, columns: anchors.length, matrix, spans });
        i = end;
        continue;
      }
    }
    i = end;
  }
  return blocks;
}

/**
 * 把行（PDF 文本行 pageLines 或 OCR 行；items 可省略）整理成视觉行，并找出“简单表格”块。
 * 返回 { rows:[{cy,y,h,text,items,cells}], body, blocks:[{start,end,columns,matrix,spans}] }；
 * blocks 的 start/end 是 rows 的下标（end 不含），matrix 为字符串二维数组，
 * spans 为跨列单元格 [{row,col,span}]（row 相对块首行，0 起）。
 */
export function layoutLinesWithTables(lines) {
  const grouped = groupLineRows(lines || []);
  const rows = [];
  for (const g of grouped) {
    const sourceLines = g.lines.map((l) => {
      const x = Number(l.x) || 0;
      const hh = Math.max(0.0005, Number(l.h) || g.avgH || 0.02);
      const ww = Math.max(0, Number(l.w ?? l.width) || 0);
      const items = Array.isArray(l.items) && l.items.length
        ? l.items.map((it) => ({
          text: String(it.text ?? ''),
          x: Number(it.x) || 0,
          y: Number(it.y) || 0,
          h: Math.max(0.0005, Number(it.h) || hh),
          width: Number(it.width ?? it.w) || 0,
        }))
        : [{ text: String(l.text ?? ''), x, y: Number(l.y) || 0, h: hh, width: ww }];
      return { line: l, items };
    });
    const items = sourceLines.flatMap((s) => s.items)
      .filter((it) => it.text.trim() !== '')
      .sort((a, b) => a.x - b.x);
    if (!items.length) continue;
    let text;
    if (sourceLines.length === 1 && String(sourceLines[0].line.text ?? '').trim()) {
      text = String(sourceLines[0].line.text).replace(/\s+/g, ' ').trim();
    } else {
      text = joinItemTexts(items);
    }
    const yAvg = g.lines.reduce((s, l) => s + (Number(l.y) || 0), 0) / Math.max(1, g.lines.length);
    rows.push({ cy: g.cy, y: yAvg, h: g.avgH, text, items, cells: [] });
  }
  const hs = rows.map((r) => r.h).sort((a, b) => a - b);
  const body = hs[Math.floor(hs.length / 2)] || 0.02;
  for (const r of rows) r.cells = rowCellsFromItems(r.items, r.h, body);
  const blocks = findTableBlocks(rows, body);
  return { rows, body, blocks };
}

/** 相邻行间距明显大于中位行距 → 视为两张表（用于 Excel 多 sheet）。 */
function splitBlockRowsByGaps(rows) {
  if (rows.length <= 2) return [rows];
  const gaps = [];
  for (let i = 1; i < rows.length; i += 1) gaps.push(rows[i].cy - rows[i - 1].cy);
  const positive = gaps.filter((g) => g > 0).sort((a, b) => a - b);
  const median = positive[Math.floor(positive.length / 2)] || 0.05;
  const threshold = Math.max(median * 2.2, 0.05);
  const groups = [];
  let cur = [rows[0]];
  for (let i = 1; i < rows.length; i += 1) {
    if (gaps[i - 1] > threshold) {
      groups.push(cur);
      cur = [rows[i]];
    } else {
      cur.push(rows[i]);
    }
  }
  groups.push(cur);
  return groups;
}

/**
 * 表格识别写 xlsx 的单元格规则（与 table-merge 的写回规则一致）：
 * 纯数字、无前导零、有效数字 ≤9 位 → number（分数/金额，便于求和）；
 * 其余一律保持文本（numFmt '@'）：前导零学号（0301）、10 位及以上编号、11 位手机号、
 * 18 位身份证、19 位银行卡号、带字母/连字符编号、千分位、带空格/单位等，避免转 number 丢精度。
 */
function tableXlsxCellOf(raw) {
  const s = String(raw ?? '');
  if (s === '') return { value: '', text: false };
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const digits = s.replace(/^-/, '').replace('.', '').replace(/^0+/, '');
    if (digits.length <= 9) {
      const n = Number(s);
      if (Number.isFinite(n)) return { value: n, text: false };
    }
  }
  return { value: s, text: true };
}

/**
 * R03 表格识别：图片 / PDF → Excel（.xlsx）。
 * opts: { outDir, languages, onProgress, dpi, enhance, pages, password }
 * 返回 { ok, items:[{input, output, ok, rows, columns, sheets, ...}], okCount, folder, output? }
 */
export async function recognizeTable(file, opts = {}) {
  await assertFiles([file], (f) => isImage(f) || isPdf(f), '表格识别只能处理常见图片或 PDF 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const languages = resolveOcrLanguages(opts.languages);
  await ensureOcrComponent();
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-table-'));
  const checkWarning = {
    code: 'TABLE_CHECK_REQUIRED',
    message: '表格识别为启发式重建，可能有错列、漏字，多表头/合并单元格仅能尽力还原，请核对：原始图片或扫描件为准，请逐格核对后再使用',
  };
  try {
    const result = await ocrInputFile(file, workDir, {
      languages,
      dpi: opts.dpi || 220,
      enhance: opts.enhance === true,
      pages: opts.pages,
      password: opts.password,
      onProgress: (pg) => {
        if (opts.onProgress) {
          opts.onProgress({
            current: pg.current, total: pg.total, page: pg.page, pageTotal: pg.pageTotal,
            file: path.basename(file), stage: 'ocr-table',
          });
        }
      },
    });
    const warnings = [...result.warnings, checkWarning];

    // 每页：版式分析 → 表格块 → 大行距处分表 → 每个表一个 sheet
    const sheetModels = [];
    for (const p of result.pages) {
      const layout = layoutLinesWithTables(p.lines || []);
      for (const block of layout.blocks) {
        const blockRows = layout.rows.slice(block.start, block.end);
        const groups = splitBlockRowsByGaps(blockRows);
        let offset = 0;
        for (const grp of groups) {
          const matrix = block.matrix.slice(offset, offset + grp.length);
          const spans = block.spans
            .filter((s) => s.row >= offset && s.row < offset + grp.length)
            .map((s) => ({ row: s.row - offset, col: s.col, span: s.span }));
          sheetModels.push({ page: p.page, matrix, spans });
          offset += grp.length;
        }
      }
    }
    const totalRows = sheetModels.reduce((s, sh) => s + sh.matrix.length, 0);
    if (totalRows === 0) {
      return {
        ok: true, okCount: 0, folder: outDir, warnings,
        items: [{
          input: file, ok: false, code: 'OCR_EMPTY', error: '没有识别到可用于生成表格的文字',
          pages: result.pages.length, confidenceAvg: result.confidenceAvg,
          warnings,
        }],
      };
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Zhijian Qingzhuan (指间轻转)';
    workbook.created = new Date();
    const summary = [];
    const pageTableCount = new Map();
    for (let idx = 0; idx < sheetModels.length; idx += 1) {
      const sh = sheetModels[idx];
      const name = `Sheet${idx + 1}`;
      const ws = workbook.addWorksheet(name);
      const maxCols = sh.matrix.reduce((m, r) => Math.max(m, r.length), 0);
      for (let r = 0; r < sh.matrix.length; r += 1) {
        for (let c = 0; c < sh.matrix[r].length; c += 1) {
          const cell = ws.getCell(r + 1, c + 1);
          const v = String(sh.matrix[r][c] ?? '');
          // 纯数字、无前导零、有效数字 ≤9 位写成数值；身份证/手机号/银行卡号/前导零学号/带字母编号/千分位保持文本。
          const tv = tableXlsxCellOf(v);
          cell.value = tv.value;
          if (tv.text) cell.numFmt = '@';
          cell.alignment = { vertical: 'top', wrapText: true };
        }
      }
      // 合并单元格（单格行覆盖多列时）与首行加粗
      for (const sp of sh.spans) {
        if (sp.span > 1) {
          try { ws.mergeCells(sp.row + 1, sp.col + 1, sp.row + 1, sp.col + sp.span); } catch { /* ignore */ }
        }
      }
      for (let c = 1; c <= Math.max(1, maxCols); c += 1) {
        const hc = ws.getCell(1, c);
        if (hc.value !== null && hc.value !== undefined && hc.value !== '') hc.font = { bold: true };
      }
      for (let c = 1; c <= Math.max(1, maxCols); c += 1) {
        let longest = 0;
        for (let r = 0; r < sh.matrix.length; r += 1) {
          const v = sh.matrix[r][c - 1] || '';
          // 中文按 2 个字符宽度估算列宽
          const len = [...String(v)].reduce((s, ch) => s + (/[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
          if (len > longest) longest = len;
        }
        ws.getColumn(c).width = Math.min(60, Math.max(8, longest + 2));
      }
      const tableNo = (pageTableCount.get(sh.page) || 0) + 1;
      pageTableCount.set(sh.page, tableNo);
      summary.push({ page: sh.page, table: tableNo, name, rows: sh.matrix.length, columns: maxCols });
    }
    const buf = await workbook.xlsx.writeBuffer();
    const output = uniquePath(outDir, `${safeName(baseOf(file), 'table')}-table`, '.xlsx');
    await fsp.writeFile(output, Buffer.from(buf));
    const totalCols = Math.max(...summary.map((s) => s.columns));
    return {
      ok: true, okCount: 1, folder: outDir, output, warnings,
      items: [{
        input: file, output, ok: true,
        rows: totalRows, columns: totalCols, sheets: summary,
        pages: result.pages.length,
        confidenceAvg: result.confidenceAvg,
        size: buf.byteLength || buf.length,
        warnings,
      }],
    };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 导出：单文件 OCR（图片 / PDF → {ok, pages:[{page,text,lines}], text}）
// ---------------------------------------------------------------------------

/**
 * 对单份图片或 PDF 做 OCR。
 * opts: { languages, dpi, pages, password, onProgress }
 * 返回 { ok: true, pages: [{ page, text, lines:[{text,confidence,x,y,w,h}], confidenceAvg, width, height }], text, confidenceAvg }
 * 坐标：x/y/w/h 为 0..1 归一化值，原点【左下角】；PDF 页为渲染时显示方向（已应用 /Rotate）的归一化坐标。
 */
export async function ocrImageToResult(file, opts = {}) {
  await assertFiles([file], (f) => isImage(f) || isPdf(f), 'OCR 只能处理常见图片或 PDF 文件');
  const languages = resolveOcrLanguages(opts.languages);
  await ensureOcrComponent();
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-ocr-'));
  try {
    const result = await ocrInputFile(file, workDir, {
      languages,
      dpi: opts.dpi,
      enhance: false,
      pages: opts.pages,
      password: opts.password,
      onProgress: (pg) => {
        if (opts.onProgress) {
          opts.onProgress({
            current: pg.current, total: pg.total, file: path.basename(file), stage: 'ocr',
            page: pg.page, pageTotal: pg.pageTotal,
          });
        }
      },
    });
    const pages = result.pages.map((p) => ({
      page: p.page,
      text: p.text,
      lines: p.lines,
      confidenceAvg: p.confidenceAvg,
      width: p.width,
      height: p.height,
    }));
    return { ok: true, pages, text: result.text, confidenceAvg: result.confidenceAvg };
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
