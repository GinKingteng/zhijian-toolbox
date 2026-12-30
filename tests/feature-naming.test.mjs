// S7：全局输出命名模板 + 批量重命名撤销。只用 os.tmpdir() 临时目录，不碰正式 userData。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyOutputNameTemplate,
  renameOutputs,
  recordRenameUndo,
  undoLastRename,
} from '../src/core/naming.mjs';

function tmp(t, prefix = 'zj-naming-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(dir, name, content = 'x') {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

function undoFileOf(userDataDir) {
  return path.join(userDataDir, 'rename-undo.json');
}

function readUndoFile(userDataDir) {
  const p = undoFileOf(userDataDir);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError');
    assert.equal(err.code, code);
    return true;
  });
}

test('模板渲染：{tool}-{date}-{index}-{name}，name 只去掉最后一层扩展名，自动补 ext', (t) => {
  const dir = tmp(t);
  const a = write(dir, 'photo.png', 'A');
  const b = write(dir, 'report.final.pdf', 'B');
  const plan = applyOutputNameTemplate([a, b], '{tool}-{date}-{index}-{name}', {
    toolId: 'image-compress', date: '2026-12-30', start: 3,
  });
  assert.deepEqual(plan, [
    { from: a, to: path.join(dir, 'image-compress-20261230-3-photo.png') },
    { from: b, to: path.join(dir, 'image-compress-20261230-4-report.final.pdf') },
  ]);
  // 只算计划：原文件不动，目标文件不产生
  assert.equal(fs.readFileSync(a, 'utf8'), 'A');
  assert.equal(fs.existsSync(path.join(dir, 'image-compress-20261230-3-photo.png')), false);
});

test('模板渲染：{ext} 不带点、{date} 支持 Date/缺省今天、{index} 默认从 1 起、无扩展名文件', (t) => {
  const dir = tmp(t);
  const a = write(dir, 'photo.png', 'A');
  const noExt = write(dir, 'README', 'R');

  // 模板里显式写 {ext}（没有点）→ 仍追加 .ext
  const p1 = applyOutputNameTemplate([a], '{name}_{ext}', { toolId: 'x', date: new Date(2026, 11, 30) });
  assert.equal(p1[0].to, path.join(dir, 'photo_png.png'));

  // 模板已经以 .{ext} 结尾时不重复追加
  const p2 = applyOutputNameTemplate([a], '{name}.{ext}', { toolId: 'x', date: '20261230' });
  assert.equal(p2[0].to, a);

  // 无扩展名：不加结尾的点
  const p3 = applyOutputNameTemplate([noExt], '{tool}-{name}-{index}', { toolId: 'docs', date: '20261230' });
  assert.equal(p3[0].to, path.join(dir, 'docs-README-1'));

  // 缺省日期 = 今天 YYYYMMDD，缺省 index 从 1 起
  const today = new Date();
  const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
  const p4 = applyOutputNameTemplate([a, noExt], '{date}-{index}-{name}', { toolId: 'x' });
  assert.deepEqual(p4.map((x) => path.basename(x.to)), [`${stamp}-1-photo.png`, `${stamp}-2-README`]);
});

test('空模板 = 关闭（返回空计划）；不支持的占位符/花括号一律 INVALID_TEMPLATE', (t) => {
  const dir = tmp(t);
  const a = write(dir, 'a.txt', 'A');
  assert.deepEqual(applyOutputNameTemplate([a], '', { toolId: 'x' }), []);
  assert.deepEqual(applyOutputNameTemplate([a], '   ', { toolId: 'x' }), []);
  for (const tpl of ['{name}-{bogus}', '{name', 'name}', '{{name}}', '{name:3}', '{NAME}', '{}', '{name}-{index}-{tool}-{date}-{parent}']) {
    assert.throws(
      () => applyOutputNameTemplate([a], tpl, { toolId: 'x' }),
      (err) => err.name === 'UserError' && err.code === 'INVALID_TEMPLATE',
      tpl,
    );
  }
  // 模板里的路径分隔符被清洗，不会写到输出目录之外
  const plan = applyOutputNameTemplate([a], '../evil-{name}', { toolId: 'x' });
  assert.equal(path.dirname(plan[0].to), dir);
  assert.equal(path.basename(plan[0].to), '.._evil-a.txt');
  assert.equal(path.resolve(plan[0].to).startsWith(path.resolve(dir) + path.sep), true);
});

test('renameOutputs：目标已存在加 -2 不覆盖，多个输出撞名依次 -2/-3', async (t) => {
  const dir = tmp(t);
  const f1 = write(dir, 'a.txt', 'A');
  const blocker = write(dir, 'renamed.txt', 'BLOCK');
  const r = await renameOutputs([f1], 'renamed', { toolId: 't', date: '20261230' });
  const expected = path.join(dir, 'renamed-2.txt');
  assert.equal(r.failed, 0);
  assert.equal(r.renamed, 1);
  assert.deepEqual(r.items, [{ from: f1, to: expected, ok: true }]);
  assert.equal(fs.existsSync(f1), false);
  assert.equal(fs.readFileSync(expected, 'utf8'), 'A');
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'BLOCK');

  const c = write(dir, 'c.txt', 'C');
  const d = write(dir, 'd.txt', 'D');
  const r2 = await renameOutputs([c, d], 'same-{index}', { toolId: 't', date: '20261230' });
  assert.equal(r2.renamed, 2);
  assert.deepEqual(r2.items.map((x) => path.basename(x.to)), ['same-1.txt', 'same-2.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'same-1.txt'), 'utf8'), 'C');
  assert.equal(fs.readFileSync(path.join(dir, 'same-2.txt'), 'utf8'), 'D');

  // 名称未变：不当成失败，也不计 renamed
  const same = await renameOutputs([path.join(dir, 'same-1.txt')], '{name}', { toolId: 't' });
  assert.equal(same.renamed, 0);
  assert.equal(same.failed, 0);
  assert.equal(same.items[0].ok, true);
  assert.equal(same.items[0].skipped, true);
  assert.equal(fs.existsSync(path.join(dir, 'same-1.txt')), true);
});

test('renameOutputs：部分失败保留原名并报告，不抛整体错误；全部失败才抛', async (t) => {
  const dir = tmp(t);
  const ok = write(dir, 'ok.txt', 'OK');
  const missing = path.join(dir, 'missing.txt');
  const r = await renameOutputs([missing, ok], 'x-{name}', { toolId: 't' });
  assert.equal(r.failed, 1);
  assert.equal(r.renamed, 1);
  assert.equal(r.items[0].ok, false);
  assert.equal(r.items[0].from, missing);
  assert.equal(r.items[0].to, path.join(dir, 'x-missing.txt'));
  assert.equal(r.items[1].ok, true);
  assert.equal(r.items[1].to, path.join(dir, 'x-ok.txt'));
  assert.equal(fs.existsSync(ok), false);
  assert.equal(fs.readFileSync(path.join(dir, 'x-ok.txt'), 'utf8'), 'OK');
  assert.equal(fs.existsSync(missing), false);

  await rejectsCode(
    renameOutputs([path.join(dir, 'nope1.txt'), path.join(dir, 'nope2.txt')], 'z-{name}', { toolId: 't' }),
    'FILE_NOT_FOUND',
  );
});

test('撤销往返：recordRenameUndo → undoLastRename 恢复原文件名与原内容，并移除该记录', async (t) => {
  const dir = tmp(t);
  const userDataDir = tmp(t, 'zj-userdata-');
  const a = write(dir, 'a.txt', 'AAA');
  const b = write(dir, 'b.txt', 'BBB');
  const r = await renameOutputs([a, b], 'r-{index}-{name}', { toolId: 'batch-rename', date: '20261230' });
  assert.equal(r.renamed, 2);
  const items = r.items.map((it) => ({ from: it.from, to: it.to }));
  const rec = await recordRenameUndo({ time: 1700000000000, mode: 'in-place', items }, { userDataDir });
  assert.equal(rec.ok, true);
  assert.equal(rec.recorded, true);
  const list = readUndoFile(userDataDir);
  assert.equal(list.length, 1);
  assert.equal(list[0].time, 1700000000000);
  assert.equal(list[0].mode, 'in-place');
  assert.deepEqual(list[0].items, items);

  const u = await undoLastRename({ userDataDir });
  assert.equal(u.ok, true);
  assert.equal(u.restored, 2);
  assert.equal(u.skipped, 0);
  // 反向恢复：原文件名回来、内容一致、改名后的产物不再存在
  assert.equal(fs.readFileSync(a, 'utf8'), 'AAA');
  assert.equal(fs.readFileSync(b, 'utf8'), 'BBB');
  assert.equal(fs.existsSync(items[0].to), false);
  assert.equal(fs.existsSync(items[1].to), false);
  assert.equal(readUndoFile(userDataDir).length, 0);
  // 记录已消费：再撤销无事发生
  const u2 = await undoLastRename({ userDataDir });
  assert.equal(u2.restored, 0);
  assert.equal(u2.skipped, 0);
  assert.deepEqual(u2.items, []);
});

test('recordRenameUndo 守卫：空 userDataDir / 非 in-place / 无真实 rename 不写；不持久化密码等多余字段', async (t) => {
  const dir = tmp(t);
  const userDataDir = tmp(t, 'zj-userdata-');
  const a = write(dir, 'a.txt', 'A');
  const b = write(dir, 'b.txt', 'B');

  assert.equal(await recordRenameUndo({ mode: 'in-place', items: [{ from: a, to: b }] }, { userDataDir: '' }).then((r) => r.recorded), false);
  assert.equal(fs.existsSync(undoFileOf(userDataDir)), false);

  await recordRenameUndo({ mode: 'copy', items: [{ from: a, to: b }] }, { userDataDir });
  await recordRenameUndo({ mode: 'preview', items: [{ from: a, to: b }] }, { userDataDir });
  await recordRenameUndo({ mode: 'in-place', items: [] }, { userDataDir });
  await recordRenameUndo({ mode: 'in-place', items: [{ from: a, to: a }] }, { userDataDir });
  await recordRenameUndo({ mode: 'in-place', items: [{ from: a, to: b, ok: false }] }, { userDataDir });
  assert.equal(fs.existsSync(undoFileOf(userDataDir)), false);

  // 兼容 batchRenameFiles 的 { input, output } 形态，并剔除无关/敏感字段
  await recordRenameUndo({
    time: 123,
    mode: 'in-place',
    items: [{ input: a, output: b }, { from: a, to: b, ok: false }],
    password: 'secret-password',
    options: { password: 'secret-password' },
  }, { userDataDir });
  const rawText = fs.readFileSync(undoFileOf(userDataDir), 'utf8');
  assert.equal(rawText.includes('secret-password'), false);
  const stored = JSON.parse(rawText);
  assert.equal(stored.length, 1);
  assert.deepEqual(Object.keys(stored[0]).sort(), ['items', 'mode', 'time']);
  assert.deepEqual(stored[0].items, [{ from: a, to: b }]);
  assert.equal(stored[0].time, 123);
});

test('undoLastRename：目标已存在 → 跳过并写原因，不覆盖、不删任何文件；源不在 → 跳过', async (t) => {
  const dir = tmp(t);
  const userDataDir = tmp(t, 'zj-userdata-');

  // 场景 1：原文件名被新文件占用
  const a = write(dir, 'a.txt', 'A');
  const r = await renameOutputs([a], 'renamed-{name}', { toolId: 'batch-rename' });
  const newPath = r.items[0].to;
  await recordRenameUndo({ time: 1, mode: 'in-place', items: [{ from: a, to: newPath }] }, { userDataDir });
  const blocker = write(dir, 'a.txt', 'BLOCK');
  const u = await undoLastRename({ userDataDir });
  assert.equal(u.restored, 0);
  assert.equal(u.skipped, 1);
  assert.equal(u.items[0].skipped, true);
  assert.equal(u.items[0].ok, true);
  assert.match(u.items[0].reason, /目标已存在/);
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'BLOCK');
  assert.equal(fs.readFileSync(newPath, 'utf8'), 'A');
  assert.equal(fs.existsSync(newPath), true);

  // 场景 2：源（改名后的文件）不在了
  const a2 = write(dir, 'c.txt', 'C');
  const r2 = await renameOutputs([a2], 'renamed-{name}', { toolId: 'batch-rename' });
  const newPath2 = r2.items[0].to;
  await recordRenameUndo({ time: 2, mode: 'in-place', items: [{ from: a2, to: newPath2 }] }, { userDataDir });
  fs.rmSync(newPath2, { force: true });
  const u2 = await undoLastRename({ userDataDir });
  assert.equal(u2.restored, 0);
  assert.equal(u2.skipped, 1);
  assert.equal(u2.items[0].skipped, true);
  assert.match(u2.items[0].reason, /源文件不存在/);
  assert.equal(fs.existsSync(a2), false);
  assert.equal(fs.existsSync(newPath2), false);
});

test('recordRenameUndo：只保留最近 20 条（旧记录被丢弃），undo 取最新一条', async (t) => {
  const dir = tmp(t);
  const userDataDir = tmp(t, 'zj-userdata-');
  for (let i = 0; i < 25; i += 1) {
    write(dir, `b-${String(i).padStart(2, '0')}.txt`, `B${i}`);
    await recordRenameUndo({
      time: 1000 + i,
      mode: 'in-place',
      items: [{ from: path.join(dir, `a-${String(i).padStart(2, '0')}.txt`), to: path.join(dir, `b-${String(i).padStart(2, '0')}.txt`) }],
    }, { userDataDir });
  }
  const list = readUndoFile(userDataDir);
  assert.equal(list.length, 20);
  assert.equal(list[0].time, 1005);
  assert.equal(list[19].time, 1024);

  const u = await undoLastRename({ userDataDir });
  assert.equal(u.restored, 1);
  assert.equal(u.skipped, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'a-24.txt'), 'utf8'), 'B24');
  assert.equal(fs.existsSync(path.join(dir, 'b-24.txt')), false);
  const after = readUndoFile(userDataDir);
  assert.equal(after.length, 19);
  assert.equal(after[18].time, 1023);
});

test('undoLastRename：空 userDataDir / 文件缺失或损坏时安全返回，不抛错不写文件', async (t) => {
  const empty = await undoLastRename({ userDataDir: '' });
  assert.deepEqual({ ok: empty.ok, restored: empty.restored, skipped: empty.skipped, items: empty.items }, { ok: true, restored: 0, skipped: 0, items: [] });

  const userDataDir = tmp(t, 'zj-userdata-');
  const missing = await undoLastRename({ userDataDir });
  assert.equal(missing.restored, 0);
  assert.equal(missing.skipped, 0);
  assert.equal(missing.ok, true);
  assert.equal(fs.existsSync(undoFileOf(userDataDir)), false);

  fs.writeFileSync(undoFileOf(userDataDir), '{broken json');
  const broken = await undoLastRename({ userDataDir });
  assert.equal(broken.ok, true);
  assert.equal(broken.restored, 0);
  assert.equal(broken.skipped, 0);
});
