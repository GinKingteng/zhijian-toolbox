export const UPDATE_BASE = 'https://www.jianqingteng.com/qingtengfang';
export const APP_SLUG = 'zhijian';

export function parseSemver(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v || '').trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : [] };
}

export function compareVersions(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return 0;
  for (const k of ['major', 'minor', 'patch']) {
    if (x[k] !== y[k]) return x[k] > y[k] ? 1 : -1;
  }
  if (!x.pre.length && !y.pre.length) return 0;
  if (!x.pre.length) return 1;
  if (!y.pre.length) return -1;
  const len = Math.max(x.pre.length, y.pre.length);
  for (let i = 0; i < len; i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) > Number(q) ? 1 : -1;
    } else if (pn !== qn) {
      return pn ? -1 : 1;
    } else if (p !== q) {
      return p > q ? 1 : -1;
    }
  }
  return 0;
}

export function platformKey(platform) {
  return platform === 'win32' || platform === 'windows' ? 'windows' : 'macos';
}

export async function checkUpdate({ current, platform, fetchImpl = fetch, base = UPDATE_BASE, slug = APP_SLUG }) {
  const p = platformKey(platform);
  const page = `${base}/app/${slug}?c=${slug}`;
  const changelog = `${base}/${p === 'windows' ? '' : ''}changelog?c=${slug}`;
  if (!parseSemver(current)) {
    return { ok: false, current, latest: '', newer: false, platform: p, pageUrl: page, changelogUrl: changelog, error: 'INVALID_VERSION' };
  }
  const apiUrl = `${base}/api/apps?slug=${encodeURIComponent(slug)}&platform=${encodeURIComponent(p)}`;
  let data = null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetchImpl(apiUrl, { headers: { Accept: 'application/json', 'User-Agent': `zhijian/${current} (${platform})` }, signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await res.json();
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return { ok: false, current, latest: '', newer: false, platform: p, pageUrl: page, changelogUrl: changelog, error: 'NETWORK' };
  }
  const app = (Array.isArray(data && data.apps) ? data.apps : []).find((a) => a && a.slug === slug);
  if (!app) {
    return { ok: false, current, latest: '', newer: false, platform: p, pageUrl: page, changelogUrl: changelog, error: 'NOT_FOUND' };
  }
  const versions = app.versions;
  let cand = null;
  if (versions && !Array.isArray(versions) && typeof versions === 'object') {
    const g = versions[p];
    if (Array.isArray(g)) {
      for (const v of g) if (v && v.version && (!cand || compareVersions(v.version, cand.version) > 0)) cand = v;
    } else if (g && typeof g === 'object') cand = g;
  } else if (Array.isArray(versions)) {
    for (const v of versions) {
      if (v && (!v.platform || platformKey(v.platform) === p) && v.version && (!cand || compareVersions(v.version, cand.version) > 0)) cand = v;
    }
  }
  if (!cand) cand = { version: app.version || '' };
  const latest = String(cand.version || '');
  if (!parseSemver(latest)) {
    return { ok: false, current, latest, newer: false, platform: p, pageUrl: page, changelogUrl: changelog, error: 'INVALID_REMOTE_VERSION' };
  }
  return {
    ok: true, current, latest, newer: compareVersions(latest, current) > 0, platform: p,
    size: cand.size || 0, sha256: cand.sha256 || '', downloadUrl: cand.url || cand.file || '',
    notes: cand.notes || '', notesEn: cand.notes_en || '',
    pageUrl: cand.page || page, changelogUrl: changelog,
  };
}
