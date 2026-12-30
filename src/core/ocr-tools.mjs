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
import { Document, Packer, Paragraph, TextRun, PageBreak } from 'docx';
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

async function openPdfjs(file) {
  const bytes = await fsp.readFile(file);
  let task;
  try {
    task = pdfjsLib.getDocument({
      data: new Uint8Array(bytes),
      standardFontDataUrl,
      useWorkerFetch: false,
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      verbosity: 0,
    });
    const pdf = await task.promise;
    if (!pdf || pdf.numPages === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return { pdf, task };
  } catch (err) {
    try { if (task) await task.destroy(); } catch { /* ignore */ }
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/password|encrypt/i.test(msg)) throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，暂不支持处理');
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
    const { pdf, task } = await openPdfjs(file);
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

async function loadPdfLibForEdit(file) {
  const bytes = await fsp.readFile(file);
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    if (doc.getPageCount() === 0) throw new UserError('PDF_EMPTY', '这个 PDF 没有任何页面，无法处理');
    return doc;
  } catch (err) {
    if (err instanceof UserError) throw err;
    const msg = String((err && err.message) || err);
    if (/encrypt/i.test(msg) || (err && err.name === 'EncryptedPDFError')) {
      throw new UserError('ENCRYPTED_PDF', '该 PDF 有密码或加密保护，暂不支持处理');
    }
    throw new UserError('PDF_CORRUPT', `无法读取 PDF：${path.basename(file)}`);
  }
}

/**
 * 生成可搜索 PDF。
 * pages 为 ocrInputFile 的结果页（含 lines 与归一化坐标，原点左下）。
 * 返回 {bytes, drawnLines, skippedLines, fontMode, warnings}。
 */
async function writeSearchablePdf(sourceFile, pages, outPath) {
  const warnings = [];
  const sourceIsPdf = isPdf(sourceFile);
  const doc = sourceIsPdf ? await loadPdfLibForEdit(sourceFile) : await PDFDocument.create();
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

/**
 * R01 文字识别：对每份图片 / PDF 做 OCR，输出 .txt / .docx / 可搜索 PDF。
 * opts: { outDir, format: 'txt'|'docx'|'pdf'|'text', languages, dpi, onProgress }
 * 返回 { ok, items:[{input, output, ok, textPreview, pages, confidenceAvg, ...}], okCount, folder }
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
      let output;
      if (format === 'txt') {
        output = uniquePath(outDir, base, '.txt');
        await writeTextFile(output, result);
      } else if (format === 'docx') {
        output = uniquePath(outDir, base, '.docx');
        await writeDocxFile(output, result);
      } else {
        output = uniquePath(outDir, `${base}-ocr`, '.pdf');
        const info = await writeSearchablePdf(file, result.pages, output);
        warnings.push(...info.warnings);
      }
      const size = (await fsp.stat(output)).size;
      items.push({
        input: file, output, ok: true, format,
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
  return { ok: true, items, okCount, folder: outDir, format };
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
        const info = await writeSearchablePdf(file, result.pages, output);
        warnings.push(...info.warnings);
      }
      const size = (await fsp.stat(output)).size;
      items.push({
        input: file, output, ok: true, format: outputMode, enhanced: enhance,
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
  return { ok: true, items, okCount, folder: outDir, output: outputMode };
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

/**
 * R03 表格识别：图片 / PDF → Excel（.xlsx）。
 * opts: { outDir, languages, onProgress, dpi, enhance }
 * 返回 { ok, items:[{input, output, ok, rows, columns, sheets, ...}], okCount, folder, output? }
 */
export async function recognizeTable(file, opts = {}) {
  await assertFiles([file], (f) => isImage(f) || isPdf(f), '表格识别只能处理常见图片或 PDF 文件');
  const outDir = ensureDir(String(opts.outDir || ''));
  const languages = resolveOcrLanguages(opts.languages);
  await ensureOcrComponent();
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'zj-table-'));
  try {
    const result = await ocrInputFile(file, workDir, {
      languages,
      dpi: opts.dpi || 220,
      enhance: opts.enhance === true,
      onProgress: (pg) => {
        if (opts.onProgress) {
          opts.onProgress({
            current: pg.current, total: pg.total, page: pg.page, pageTotal: pg.pageTotal,
            file: path.basename(file), stage: 'ocr-table',
          });
        }
      },
    });

    const sheets = result.pages.map((p, idx) => ({
      page: p.page,
      name: `Sheet${idx + 1}`,
      rows: linesToTableRows(p.lines),
    }));
    const totalRows = sheets.reduce((s, sh) => s + sh.rows.length, 0);
    if (totalRows === 0) {
      return {
        ok: true, okCount: 0, folder: outDir,
        items: [{
          input: file, ok: false, code: 'OCR_EMPTY', error: '没有识别到可用于生成表格的文字',
          pages: result.pages.length, confidenceAvg: result.confidenceAvg,
          ...(result.warnings.length ? { warnings: result.warnings } : {}),
        }],
      };
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Zhijian Qingzhuan (指间轻转)';
    workbook.created = new Date();
    const summary = [];
    for (const sh of sheets) {
      const ws = workbook.addWorksheet(sh.name);
      const maxCols = sh.rows.reduce((m, r) => Math.max(m, r.length), 0);
      for (let r = 0; r < sh.rows.length; r += 1) {
        for (let c = 0; c < sh.rows[r].length; c += 1) {
          const cell = ws.getCell(r + 1, c + 1);
          const v = sh.rows[r][c];
          // 纯数字（含千分位/负号/小数）写成数值，便于后续计算；其他保持文本。
          if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(v)) cell.value = Number(v.replace(/,/g, ''));
          else if (/^-?\d+(\.\d+)?$/.test(v)) cell.value = Number(v);
          else cell.value = v;
          cell.alignment = { vertical: 'top', wrapText: true };
        }
      }
      for (let c = 1; c <= Math.max(1, maxCols); c += 1) {
        let longest = 0;
        for (let r = 0; r < sh.rows.length; r += 1) {
          const v = sh.rows[r][c - 1] || '';
          // 中文按 2 个字符宽度估算列宽
          const len = [...String(v)].reduce((s, ch) => s + (/[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
          if (len > longest) longest = len;
        }
        ws.getColumn(c).width = Math.min(60, Math.max(8, longest + 2));
      }
      summary.push({ page: sh.page, name: sh.name, rows: sh.rows.length, columns: maxCols });
    }
    const buf = await workbook.xlsx.writeBuffer();
    const output = uniquePath(outDir, `${safeName(baseOf(file), 'table')}-table`, '.xlsx');
    await fsp.writeFile(output, Buffer.from(buf));
    const totalCols = Math.max(...summary.map((s) => s.columns));
    return {
      ok: true, okCount: 1, folder: outDir, output,
      items: [{
        input: file, output, ok: true,
        rows: totalRows, columns: totalCols, sheets: summary,
        pages: result.pages.length,
        confidenceAvg: result.confidenceAvg,
        size: buf.byteLength || buf.length,
        ...(result.warnings.length ? { warnings: result.warnings } : {}),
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
 * opts: { languages, dpi, onProgress }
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
