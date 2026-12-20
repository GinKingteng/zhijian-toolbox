import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function createHistory(dataDir, max = 50) {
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
  function clear() {
    save([]);
  }
  return { load, add, clear };
}
