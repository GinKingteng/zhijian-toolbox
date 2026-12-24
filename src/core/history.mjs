// 指间轻转 · 历史记录（userData/history.json）。上限默认 500 条（最终 PRD），保留旧 key/label 兼容。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const HISTORY_MAX = 500;

export function createHistory(dataDir, max = HISTORY_MAX) {
  const file = path.join(dataDir, 'history.json');
  fs.mkdirSync(dataDir, { recursive: true });
  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(j && j.tasks) ? j.tasks : [];
    } catch {
      return [];
    }
  }
  function save(tasks) {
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
