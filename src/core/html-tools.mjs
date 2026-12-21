// 指间轻转 · HTML 轻编辑的核心纯函数（编码读取、副本命名、静态提示等）。
import path from 'node:path';
import { baseOf } from './files.mjs';

export const MAX_HTML_BYTES = 8 * 1024 * 1024;
export const MAX_HTML_SAVE_BYTES = 64 * 1024 * 1024;
export const MAX_HTML_IMAGE_BYTES = 5 * 1024 * 1024;

export function isHtmlFile(p) {
  return ['.html', '.htm'].includes(path.extname(String(p || '')).toLowerCase());
}

export function decodeHtmlBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  let head = '';
  try { head = b.subarray(0, 4096).toString('latin1'); } catch {}
  if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(b.subarray(3));
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(b.subarray(2));
  }
  if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(b.subarray(2));
  }
  let label = 'utf-8';
  const m1 = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_-]+)/i.exec(head);
  const m2 = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([a-z0-9_-]+)/i.exec(head);
  const raw = ((m1 && m1[1]) || (m2 && m2[1]) || '').toLowerCase();
  if (raw && raw !== 'utf8') label = raw === 'gb2312' || raw === 'gbk' ? 'gbk' : raw;
  try { return new TextDecoder(label).decode(b); } catch { return new TextDecoder('utf-8').decode(b); }
}

export function encodeHtml(text) {
  return Buffer.from(String(text ?? ''), 'utf8');
}

export function escapeAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** 注入仅供首次解析相对资源用的 <base data-zhijian-base>；加载后渲染层会立刻移除，保存时不带它。 */
export function injectBase(html, baseHref) {
  const s = String(html ?? '');
  const tag = `<base href="${escapeAttr(baseHref)}" data-zhijian-base="1">`;
  if (/<head\b[^>]*>/i.test(s)) return s.replace(/<head\b[^>]*>/i, (m) => m + tag);
  if (/<html\b[^>]*>/i.test(s)) return s.replace(/<html\b[^>]*>/i, (m) => m + '<head>' + tag + '</head>');
  return tag + s;
}

export function defaultEditedPath(sourcePath, existsFn = () => false) {
  const src = String(sourcePath || '');
  const dir = path.dirname(src);
  const ext = path.extname(src) || '.html';
  const base = baseOf(src);
  let candidate = path.join(dir, `${base}-已编辑${ext}`);
  let i = 2;
  while (existsFn(candidate)) {
    candidate = path.join(dir, `${base}-已编辑-${i}${ext}`);
    i += 1;
  }
  return candidate;
}

export function detectScriptHeavy(html) {
  const s = String(html ?? '');
  if (!/<script\b/i.test(s)) return false;
  let body = '';
  const m = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(s);
  body = m ? m[1] : s;
  body = body.replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  if (/<noscript\b/i.test(s) && body.length < 200) return true;
  return body.length < 30;
}
