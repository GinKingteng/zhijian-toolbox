// 指间轻转 · 历史记录（userData/history.json）。上限默认 500 条（最终 PRD），保留旧 key/label 兼容。
// 容错：读到损坏的 JSON（文件存在但解析失败）时，先把坏文件原子重命名为 <file>.corrupt-<timestamp>
// 作为备份，再按空列表加载——下一次写入不会覆盖原数据（旧历史可从备份找回）；
// 若备份失败（权限等），写入时抛 FILE_ACCESS 拒绝覆盖，坏文件原样保留。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { UserError } from './errors.mjs';

export const HISTORY_MAX = 500;

/** 备份文件名：<file>.corrupt-<timestamp>（同目录；毫秒内重名时追加 -2/-3）。 */
function corruptBackupPath(file) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let candidate = `${file}.corrupt-${stamp}`;
  for (let i = 2; fs.existsSync(candidate); i += 1) candidate = `${file}.corrupt-${stamp}-${i}`;
  return candidate;
}

/**
 * 检查 JSON 存储文件并处理损坏：
 *   missing=不存在；ok=合法 JSON（json 为解析结果）；unreadable=读不了（权限等）；
 *   quarantined=JSON 损坏，已原子重命名为 .corrupt-* 备份（原文件已移走，不再重复备份）；
 *   corrupt=JSON 损坏且无法备份（原文件保留原样，调用方写入前必须拒绝覆盖）。
 */
function inspectJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { state: err && err.code === 'ENOENT' ? 'missing' : 'unreadable', error: err };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    try {
      fs.renameSync(file, corruptBackupPath(file));
      return { state: 'quarantined' };
    } catch (err) {
      // rename 报 ENOENT 且原文件已不在 = 已被其它实例备份，按已隔离处理
      if (err && err.code === 'ENOENT' && !fs.existsSync(file)) return { state: 'quarantined' };
      return { state: 'corrupt', error: err };
    }
  }
  return { state: 'ok', json };
}

export function createHistory(dataDir, max = HISTORY_MAX) {
  const file = path.join(dataDir, 'history.json');
  fs.mkdirSync(dataDir, { recursive: true });
  function load() {
    const { state, json } = inspectJsonFile(file);
    // 损坏：inspectJsonFile 已尝试备份并移走坏文件（失败时保留原样，写入会被拒）；本次按空加载
    if (state !== 'ok') return [];
    return Array.isArray(json && json.tasks) ? json.tasks : [];
  }
  function save(tasks) {
    // 写入前再检测：坏文件仍在（备份失败/未 load 过）→ 先备份；备份不了就拒绝覆盖
    const { state, error } = inspectJsonFile(file);
    if (state === 'unreadable' || state === 'corrupt') {
      throw new UserError('FILE_ACCESS', `history.json 内容已损坏且无法备份（${(error && error.code) || 'ERROR'}），已拒绝覆盖以免原历史丢失`);
    }
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ schema: 1, tasks }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }
  function add(entry) {
    const tasks = load();
    const rec = {
      id: randomBytes(6).toString('hex'),
      createdAt: Date.now(),
      ...entry,
    };
    tasks.unshift(rec);
    save(tasks.slice(0, max));
    return rec;
  }
  /** 删除一条；返回是否真的删掉了。 */
  function remove(id) {
    const tasks = load();
    const next = tasks.filter((t) => !t || String(t.id) !== String(id));
    if (next.length === tasks.length) return false;
    save(next);
    return true;
  }
  function clear() {
    save([]);
  }
  return { load, add, remove, delete: remove, clear };
}
