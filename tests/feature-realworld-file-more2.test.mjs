// 2026-12-30 第三轮优化（真实场景补缺口）· C5 文件整理增强
// 对应真实场景：B5（近似重片/糊片）、C3（查重保留件策略、嵌套归类）
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test tests/feature-realworld-file-more2.test.mjs
// 只使用 os.tmpdir 下的临时目录，测试结束清理；不写任何正式数据/历史。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import sharp from 'sharp';
import {
  findDuplicates, organizeFiles, DUPLICATE_BLUR_VARIANCE_THRESHOLD,
} from '../src/core/file-more.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-realworld-file-more2-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function tmp(name) {
  seq += 1;
  const d = path.join(ROOT, `${String(seq).padStart(2, '0')}-${name}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// 合成图片（B5 场景）：平滑大色块/软边渐变 + JPEG，近似重编码/轻微缩放后 dHash 稳定；
// 高频条纹图在 JPEG 重编码后 dHash 会大幅漂移，不能代表真实“连拍/重编码近似重片”。
// ---------------------------------------------------------------------------
const IMG_W = 400;
const IMG_H = 300;
function sceneBuffer(kind) {
  const buf = Buffer.alloc(IMG_W * IMG_H * 3);
  for (let y = 0; y < IMG_H; y += 1) {
    for (let x = 0; x < IMG_W; x += 1) {
      let v = 235;
      if (kind === 'a') {
        const d = Math.hypot(x - 130, y - 110);
        v = d < 80 ? 25 : (d < 100 ? 25 + ((d - 80) / 20) * 210 : 235);
        if (x > 300) v = 60;
      } else if (kind === 'b') {
        const d = Math.hypot(x - 300, y - 200);
        v = d < 90 ? 30 : 235;
      }
      const i = (y * IMG_W + x) * 3;
      buf[i] = v;
      buf[i + 1] = v;
      buf[i + 2] = v;
    }
  }
  return buf;
}
async function makeJpeg(file, kind, opts = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let p = sharp(sceneBuffer(kind), { raw: { width: IMG_W, height: IMG_H, channels: 3 } });
  if (opts.blur) p = p.blur(opts.blur);
  if (opts.resize) p = p.resize(opts.resize[0], opts.resize[1]);
  if (opts.brightness) p = p.modulate({ brightness: opts.brightness });
  await p.jpeg({ quality: opts.quality ?? 80 }).toFile(file);
  return file;
}

// ===========================================================================
// findDuplicates：exact 旧行为不变 + 新选项默认值
// ===========================================================================
test('findDuplicates exact：旧行为不变（大小分组+SHA-256、默认保留输入第一个、报告仍写 SHA-256），新选项默认值正确', async () => {
  const base = tmp('dup-exact');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const a = write(path.join(src, 'a.bin'), 'AAAA');
  const b = write(path.join(src, 'b.bin'), 'AAAA');
  const c = write(path.join(src, 'c.bin'), 'BBBB');
  const d = write(path.join(src, 'd.txt'), 'different-size');

  const r = await findDuplicates([a, b, c, d], { outDir });
  assert.equal(r.ok, true);
  assert.equal(r.action, 'report');
  assert.equal(r.match, 'exact', 'match 默认 exact');
  assert.equal(r.threshold, 8, 'threshold 默认 8');
  assert.equal(r.keepBy, 'first', 'keepBy 默认 first');
  assert.equal(r.blurDetect, false, 'blurDetect 默认 false');
  assert.equal(r.hashType, 'sha256');
  assert.deepEqual(r.lowClarity, []);
  assert.deepEqual(r.skipped, []);

  assert.equal(r.groups.length, 1);
  const g = r.groups[0];
  assert.equal(g.size, 4);
  assert.equal(g.hash, sha256('AAAA'));
  assert.equal(g.keep, a);
  assert.deepEqual(g.files, [a, b]);
  assert.deepEqual(g.duplicates, [b]);
  assert.equal(g.duplicateCount, 1);
  const byInput = Object.fromEntries(r.items.map((it) => [it.input, it]));
  assert.equal(byInput[a].ok, true);
  assert.equal(byInput[a].keep, true);
  assert.equal(byInput[a].hash, sha256('AAAA'));
  assert.equal(byInput[b].keep, false);
  assert.equal(byInput[b].duplicateOf, a);
  assert.equal(byInput[c].group, null);
  assert.equal(byInput[c].hash, sha256('BBBB'));
  assert.equal(byInput[d].hash, null, '大小唯一的文件不做哈希');

  // 报告文件名、内容、不移动文件
  assert.equal(path.basename(r.report), '重复文件报告.txt');
  const text = fs.readFileSync(r.report, 'utf8');
  assert.ok(text.includes('SHA-256'));
  assert.ok(text.includes(g.hash));
  assert.ok(text.includes('exact'));
  assert.ok(text.includes('keepBy=first'));
  for (const f of [a, b, c, d]) {
    assert.ok(fs.existsSync(f), `report 模式不得移动 ${f}`);
  }
  assert.deepEqual(r.moved, []);

  // 显式 match:'exact' 与默认一致；第二次报告不覆盖
  const r2 = await findDuplicates([a, b], { outDir, match: 'exact' });
  assert.equal(path.basename(r2.report), '重复文件报告-2.txt');
  assert.equal(r2.groups.length, 1);
  assert.equal(r2.groups[0].keep, a);

  // 新选项非法值
  const badOut = path.join(base, 'bad-out');
  await rejectsCode(findDuplicates([a], { outDir: badOut, match: 'bogus' }), 'INVALID_MATCH');
  await rejectsCode(findDuplicates([a], { outDir: badOut, threshold: 33 }), 'INVALID_THRESHOLD');
  await rejectsCode(findDuplicates([a], { outDir: badOut, threshold: -1 }), 'INVALID_THRESHOLD');
  await rejectsCode(findDuplicates([a], { outDir: badOut, threshold: 'abc' }), 'INVALID_THRESHOLD');
  await rejectsCode(findDuplicates([a], { outDir: badOut, threshold: 1.5 }), 'INVALID_THRESHOLD');
  await rejectsCode(findDuplicates([a], { outDir: badOut, keepBy: 'bogus' }), 'INVALID_KEEP_BY');
  assert.ok(!fs.existsSync(badOut), '参数非法不得创建输出目录');
});

// ===========================================================================
// findDuplicates：keepBy（first/newest/oldest）
// ===========================================================================
test('findDuplicates keepBy：newest 保留 mtime 最新、oldest 保留最早（平局取输入顺序第一个），move 只移非保留件', async () => {
  const base = tmp('dup-keepby');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const oldF = write(path.join(src, 'old.bin'), 'V');
  const newestF = write(path.join(src, 'new.bin'), 'V');
  const midF = write(path.join(src, 'mid.bin'), 'V');
  const tOld = new Date('2024-01-01T00:00:00Z');
  const tMid = new Date('2025-01-01T00:00:00Z');
  const tNew = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(oldF, tOld, tOld);
  fs.utimesSync(midF, tMid, tMid);
  fs.utimesSync(newestF, tNew, tNew);

  // keepBy=newest：保留 b（最新），即使它不是第一个输入
  const rNew = await findDuplicates([oldF, newestF, midF], { outDir, keepBy: 'newest' });
  assert.equal(rNew.keepBy, 'newest');
  assert.equal(rNew.groups.length, 1);
  assert.equal(rNew.groups[0].keep, newestF);
  assert.deepEqual(rNew.groups[0].files, [oldF, newestF, midF], 'files 仍按输入顺序');
  assert.deepEqual(rNew.groups[0].duplicates, [oldF, midF], 'duplicates = 除保留件外的文件');
  const byNew = Object.fromEntries(rNew.items.map((it) => [it.input, it]));
  assert.equal(byNew[newestF].keep, true);
  assert.equal(byNew[oldF].keep, false);
  assert.equal(byNew[oldF].duplicateOf, newestF);
  assert.equal(byNew[midF].duplicateOf, newestF);
  assert.ok(fs.readFileSync(rNew.report, 'utf8').includes('keepBy=newest'));

  // keepBy=oldest：保留 a（最早）
  const rOld = await findDuplicates([newestF, oldF, midF], { outDir, keepBy: 'oldest' });
  assert.equal(rOld.groups[0].keep, oldF);
  assert.deepEqual(rOld.groups[0].duplicates, [newestF, midF]);

  // 默认 first：输入顺序第一个
  const rFirst = await findDuplicates([newestF, oldF, midF], { outDir });
  assert.equal(rFirst.groups[0].keep, newestF);

  // mtime 相同（平局）→ 输入顺序第一个
  const tieA = write(path.join(base, 'tie', 'tieA.bin'), 'T');
  const tieB = write(path.join(base, 'tie', 'tieB.bin'), 'T');
  const tTie = new Date('2025-06-01T00:00:00Z');
  fs.utimesSync(tieA, tTie, tTie);
  fs.utimesSync(tieB, tTie, tTie);
  const rTie = await findDuplicates([tieB, tieA], { outDir, keepBy: 'newest' });
  assert.equal(rTie.groups[0].keep, tieB, 'mtime 相同取输入顺序第一个');

  // move + keepBy=newest：最新保留，其余移入 moveDir，不删除
  const moveDir = path.join(base, 'moved');
  const rMove = await findDuplicates([oldF, newestF, midF], { outDir, action: 'move', moveDir, keepBy: 'newest' });
  assert.equal(rMove.movedCount, 2);
  assert.ok(fs.existsSync(newestF), '最新文件留在原位');
  assert.ok(!fs.existsSync(oldF) && !fs.existsSync(midF), '非保留件已移走');
  assert.equal(fs.readFileSync(path.join(moveDir, 'old.bin'), 'utf8'), 'V');
  assert.equal(fs.readFileSync(path.join(moveDir, 'mid.bin'), 'utf8'), 'V');
  assert.equal(rMove.groups[0].keep, newestF);
  assert.ok(rMove.outputs.includes(rMove.report));
  assert.ok(rMove.outputs.includes(path.join(moveDir, 'old.bin')));
});

// ===========================================================================
// findDuplicates：similar（dHash + 并查集）
// ===========================================================================
test('findDuplicates similar：dHash 近似图成组（默认阈值 8）、不近似不成组、非图片跳过并写入 notes，报告写明方法与阈值', async () => {
  const base = tmp('dup-similar');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const near1 = await makeJpeg(path.join(src, 'near1.jpg'), 'a');
  const near2 = await makeJpeg(path.join(src, 'near2.jpg'), 'a', { quality: 30 }); // 重编码近似
  const near3 = await makeJpeg(path.join(src, 'near3.jpg'), 'a', { resize: [200, 150] }); // 轻微缩放近似
  const far = await makeJpeg(path.join(src, 'far.jpg'), 'b'); // 构图不同
  const note = write(path.join(src, 'note.txt'), 'not an image');

  const r = await findDuplicates([near1, near2, far, note, near3], { outDir, match: 'similar' });
  assert.equal(r.ok, true);
  assert.equal(r.match, 'similar');
  assert.equal(r.threshold, 8);
  assert.equal(r.hashType, 'dhash');
  assert.equal(r.groups.length, 1);
  const g = r.groups[0];
  assert.deepEqual(g.files, [near1, near2, near3], '近似图成组（并查集），按输入顺序');
  assert.equal(g.keep, near1);
  assert.deepEqual(g.duplicates, [near2, near3]);
  assert.equal(g.duplicateCount, 2);
  assert.match(g.dhash, /^[0-9a-f]{16}$/, '保留件 dHash 为 16 位 hex');
  assert.ok(g.maxDistance <= 8, `组内最大汉明距离 ${g.maxDistance} 应 ≤ 8`);
  assert.ok(g.similarity >= 87.5, `组内相似度 ${g.similarity} 应 ≥ 87.5%（最弱一对距离 ≤ 8）`);
  assert.equal(g.similarity, Math.round((1 - g.maxDistance / 64) * 1000) / 10);
  assert.equal(g.minDistance, 0);
  assert.equal(g.hashes.length, 3);
  assert.ok(g.hashes.every((h) => /^[0-9a-f]{16}$/.test(h.dhash)));

  const byInput = Object.fromEntries(r.items.map((it) => [it.input, it]));
  assert.equal(byInput[far].group, null, '不近似图不成组');
  assert.equal(byInput[note].ok, true, '非图片不是失败项');
  assert.equal(byInput[note].group, null);
  assert.equal(byInput[note].skipReason, 'not-image');
  assert.equal(byInput[near1].keep, true);
  assert.equal(byInput[near2].keep, false);
  assert.equal(byInput[near2].duplicateOf, near1);
  assert.equal(byInput[near1].distance, 0);
  assert.ok(byInput[near2].distance <= 8);
  assert.equal(byInput[far].distance, undefined);

  // notes 说明跳过的非图片
  const notes = (r.notes || []).join('\n');
  assert.ok(notes.includes('非图片'), `notes 应说明非图片跳过：${notes}`);
  assert.ok(notes.includes(note), 'notes 应含跳过的文件路径');
  assert.ok(notes.includes('dHash'));

  // 报告写明方法/阈值/每组相似度
  const text = fs.readFileSync(r.report, 'utf8');
  assert.ok(text.includes('dHash'));
  assert.ok(text.includes('汉明距离'));
  assert.ok(text.includes('阈值'));
  assert.ok(text.includes('阈值 8') || text.includes('≤ 8'));
  assert.ok(text.includes('相似度'));
  assert.ok(text.includes(String(g.similarity)), '报告含每组相似度数值');
  assert.ok(text.includes(near1) && text.includes(near2) && text.includes(near3));
  assert.ok(!text.includes(far), '不近似图不出现在相似组里');

  // threshold 选项被读取：阈值 32 时构图不同的 far（dHash 距离约 30）也进组
  const out32 = path.join(base, 'out-threshold');
  const r32 = await findDuplicates([near1, near2, far], { outDir: out32, match: 'similar', threshold: 32 });
  assert.equal(r32.threshold, 32);
  assert.equal(r32.groups.length, 1);
  assert.deepEqual(r32.groups[0].files, [near1, near2, far]);
  assert.ok(r32.groups[0].maxDistance <= 32);
  assert.ok(fs.readFileSync(r32.report, 'utf8').includes('≤ 32'), '报告写明所用阈值');

  // 近似报告不移动任何文件
  for (const f of [near1, near2, near3, far, note]) assert.ok(fs.existsSync(f));
  assert.deepEqual(r.moved, []);
});

test('findDuplicates similar + move：移走非保留件、保留件在原位，报告与 outputs 沿用', async () => {
  const base = tmp('dup-similar-move');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const moveDir = path.join(base, 'moved');
  const a = await makeJpeg(path.join(src, 'a.jpg'), 'a');
  const b = await makeJpeg(path.join(src, 'b.jpg'), 'a', { quality: 25 });
  const c = await makeJpeg(path.join(src, 'c.jpg'), 'b');
  const bBytes = fs.readFileSync(b);
  const r = await findDuplicates([a, b, c], { outDir, action: 'move', moveDir, match: 'similar' });
  assert.equal(r.ok, true);
  assert.equal(r.groups.length, 1);
  assert.equal(r.groups[0].keep, a);
  assert.equal(r.movedCount, 1);
  assert.ok(fs.existsSync(a), '保留件在原位');
  assert.ok(!fs.existsSync(b), '非保留近似件已移走');
  const to = r.moved[0].to;
  assert.equal(to, path.join(moveDir, 'b.jpg'));
  assert.deepEqual(fs.readFileSync(to), bBytes, '移动后字节不变');
  assert.ok(fs.existsSync(c), '不近似图片不移动');
  assert.equal(path.basename(r.report), '重复文件报告.txt');
  assert.ok(r.outputs.includes(r.report));
  assert.ok(r.outputs.includes(to));
  const text = fs.readFileSync(r.report, 'utf8');
  assert.ok(text.includes('已移动至'), '报告标明移动去向');
  assert.ok(text.includes(to));
});

// ===========================================================================
// findDuplicates：blurDetect（拉普拉斯方差 < 50 低清晰度）
// ===========================================================================
test('findDuplicates blurDetect：方差 < 50 标出模糊图、不误标清晰图；仅提示，不移动不删除', async () => {
  const base = tmp('dup-blur');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const clear = await makeJpeg(path.join(src, 'clear.jpg'), 'a');
  const blurry = await makeJpeg(path.join(src, 'blurry.jpg'), 'a', { blur: 2 });
  const txt = write(path.join(src, 'readme.txt'), 'not image');
  const clearBytes = fs.readFileSync(clear);
  const blurBytes = fs.readFileSync(blurry);
  assert.equal(DUPLICATE_BLUR_VARIANCE_THRESHOLD, 50, '清晰度阈值硬编码 50，报告写明');

  const r = await findDuplicates([clear, blurry, txt], { outDir, blurDetect: true });
  assert.equal(r.blurDetect, true);
  assert.equal(r.blurThreshold, 50);
  assert.equal(r.lowClarity.length, 1, '只标出模糊图');
  assert.equal(r.lowClarity[0].file, blurry);
  assert.ok(r.lowClarity[0].variance < 50, `模糊图方差 ${r.lowClarity[0].variance} 应 < 50`);
  assert.equal(r.lowClarity[0].threshold, 50);
  assert.ok(!r.lowClarity.some((x) => x.file === clear), '清晰图不得被误标低清晰度');

  // 默认 exact：清晰图与模糊图字节不同，不构成重复组
  assert.equal(r.groups.length, 0);
  assert.deepEqual(r.moved, []);
  const text = fs.readFileSync(r.report, 'utf8');
  assert.ok(text.includes('低清晰度'));
  assert.ok(text.includes('拉普拉斯'));
  assert.ok(text.includes(blurry), '报告列出低清晰度文件路径');
  assert.ok(text.includes(String(r.lowClarity[0].variance)), '报告列出方差');
  assert.ok(!text.includes(clear), '清晰图不出现在低清晰度列表');
  const notes = (r.notes || []).join('\n');
  assert.ok(notes.includes('低清晰度'));
  assert.ok(notes.includes(blurry), 'notes 列出低清晰度文件路径');

  // 不移动不删除、内容不变
  assert.deepEqual(fs.readFileSync(clear), clearBytes);
  assert.deepEqual(fs.readFileSync(blurry), blurBytes);
  assert.ok(fs.existsSync(txt));

  // blurDetect 默认 false：不计算、列表为空、报告不出现低清晰度段
  const rOff = await findDuplicates([clear, blurry], { outDir });
  assert.equal(rOff.blurDetect, false);
  assert.deepEqual(rOff.lowClarity, []);
  assert.ok(!fs.readFileSync(rOff.report, 'utf8').includes('低清晰度'));
});

test('findDuplicates similar + blurDetect 同时开启：近似图成组、低清晰度单独列出，互不干扰', async () => {
  const base = tmp('dup-similar-blur');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const near1 = await makeJpeg(path.join(src, 'near1.jpg'), 'a');
  const near2 = await makeJpeg(path.join(src, 'near2.jpg'), 'a', { quality: 30 });
  const blurryFar = await makeJpeg(path.join(src, 'blurry-far.jpg'), 'b', { blur: 8 }); // 构图不同且糊
  const r = await findDuplicates([near1, near2, blurryFar], { outDir, match: 'similar', blurDetect: true });
  assert.equal(r.groups.length, 1);
  assert.deepEqual(r.groups[0].files, [near1, near2]);
  assert.equal(r.lowClarity.length, 1);
  assert.equal(r.lowClarity[0].file, blurryFar);
  assert.ok(r.lowClarity[0].variance < 50);
  assert.ok(!r.groups[0].files.includes(blurryFar), '模糊且构图不同的图不进相似组');
});

// ===========================================================================
// organizeFiles custom：嵌套目标文件夹
// ===========================================================================
test('organizeFiles custom：目标文件夹支持嵌套（逐段 safeName、实际创建多级目录），重名冲突沿用加序号不覆盖', async () => {
  const base = tmp('org-nested');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const invoice = write(path.join(src, '发票-12月.pdf'), 'invoice-12');
  const contract = write(path.join(src, '合同-采购.docx'), 'contract');
  const report = write(path.join(src, '报告-年度.pdf'), 'report');
  const rules = [
    '财务/2026-11/发票: 发票',
    '财务/2026-11/合同: 合同',
    '归档?/2026 报告?: 报告', // 每段都要经 safeName 清洗：? → _
  ].join('\n');

  // dryRun（默认）：计划为多级路径，且不创建任何目录
  const dry = await organizeFiles([invoice, contract, report], { outDir, layout: 'custom', rules });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.failed, 0);
  const byFromDry = Object.fromEntries(dry.plan.map((p) => [p.from, p]));
  assert.equal(byFromDry[invoice].category, '财务/2026-11/发票');
  assert.equal(byFromDry[invoice].to, path.join(outDir, '财务', '2026-11', '发票', '发票-12月.pdf'));
  assert.equal(byFromDry[contract].category, '财务/2026-11/合同');
  assert.equal(byFromDry[contract].to, path.join(outDir, '财务', '2026-11', '合同', '合同-采购.docx'));
  assert.equal(byFromDry[report].category, '归档_/2026 报告_', '逐段 safeName 清洗');
  assert.equal(byFromDry[report].to, path.join(outDir, '归档_', '2026 报告_', '报告-年度.pdf'));
  assert.ok(!fs.existsSync(outDir), 'dryRun 不得创建多级目录');
  for (const f of [invoice, contract, report]) assert.ok(fs.existsSync(f), 'dryRun 不得移动文件');

  // 预置同名文件：嵌套目录里已有 发票-12月.pdf → 新文件为 发票-12月-2.pdf，不覆盖
  const existing = write(path.join(outDir, '财务', '2026-11', '发票', '发票-12月.pdf'), 'existing');
  const real = await organizeFiles([invoice, contract, report], { outDir, layout: 'custom', rules, dryRun: false });
  assert.equal(real.ok, true);
  assert.equal(real.dryRun, false);
  assert.equal(real.failed, 0);
  const byFrom = Object.fromEntries(real.plan.map((p) => [p.from, p]));
  assert.equal(byFrom[invoice].to, path.join(outDir, '财务', '2026-11', '发票', '发票-12月-2.pdf'));
  assert.equal(fs.readFileSync(existing, 'utf8'), 'existing', '已有文件不得被覆盖');
  assert.equal(fs.readFileSync(byFrom[invoice].to, 'utf8'), 'invoice-12');
  assert.ok(fs.statSync(path.join(outDir, '财务', '2026-11', '发票')).isDirectory(), '多级目录实际创建');
  assert.ok(fs.statSync(path.join(outDir, '财务', '2026-11', '合同')).isDirectory());
  assert.ok(fs.statSync(path.join(outDir, '归档_', '2026 报告_')).isDirectory());
  assert.equal(fs.readFileSync(byFrom[contract].to, 'utf8'), 'contract');
  assert.equal(fs.readFileSync(byFrom[report].to, 'utf8'), 'report');
  for (const f of [invoice, contract, report]) assert.ok(!fs.existsSync(f), `源文件已移走 ${f}`);
  assert.equal(real.outputs.length, 3);
  assert.ok(real.outputs.every((o) => fs.existsSync(o)));
  assert.ok(real.outputs.every((o) => o.startsWith(outDir + path.sep)), '所有落点都在输出目录内');
});

test('organizeFiles custom：嵌套目标含 .. 或绝对路径 → INVALID_RULES，且不创建目录、不移动文件', async () => {
  const base = tmp('org-nested-bad');
  const src = path.join(base, 'src');
  const f = write(path.join(src, '发票.pdf'), 'x');
  const badRules = [
    '../x: 发票',
    '财务/../发票: 发票',
    '财务/..发票: 发票',
    '/财务/发票: 发票',
    '\\财务\\发票: 发票',
    'C:/财务/发票: 发票',
    'C:\\财务\\发票: 发票',
    '//server/share: 发票',
  ];
  for (let i = 0; i < badRules.length; i += 1) {
    const outDir = path.join(base, `never-${i}`);
    await rejectsCode(
      organizeFiles([f], { outDir, layout: 'custom', rules: badRules[i], dryRun: false }),
      'INVALID_RULES',
    );
    assert.ok(!fs.existsSync(outDir), `非法规则不得创建目录：${badRules[i]}`);
    assert.ok(fs.existsSync(f), `非法规则不得移动文件：${badRules[i]}`);
  }
});

test('organizeFiles custom：单级旧规则语义不回归（中英文冒号/逗号、*.扩展名、大小写不敏感、第一条命中、未命中→未分类、safeName 清洗 ?）', async () => {
  const base = tmp('org-legacy2');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const f1 = write(path.join(src, '销售明细.XLSX'), 'data-extension');
  const f2 = write(path.join(src, '访谈-张老师.DOCX'), 'interview');
  const f3 = write(path.join(src, '问卷_访谈.docx'), 'questionnaire-first-match');
  const f4 = write(path.join(src, '报告.pdf'), 'report');
  const f5 = write(path.join(src, '杂项.txt'), 'misc');
  const f6 = write(path.join(src, '清单.csv'), 'list-clean-name');
  const rules = [
    '',
    '01_问卷：问卷, *.docx', // 中文冒号/逗号；*.docx 在 02_访谈 之前 → 第一条命中优先
    '02_访谈: 访谈',
    '03_数据: 数据, *.xlsx',
    '04_报告: 报告',
    '05_清单?: *.csv', // ? 经 safeName 清洗为 _
  ].join('\n');

  const dry = await organizeFiles([f1, f2, f3, f4, f5, f6], { outDir, layout: 'custom', rules });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.failed, 0);
  const cat = Object.fromEntries(dry.plan.map((p) => [p.from, p.category]));
  assert.equal(cat[f1], '03_数据', '*.xlsx 扩展名匹配（大写扩展名也命中）');
  assert.equal(cat[f2], '01_问卷', '*.docx 第一条命中优先（旧语义不回归）');
  assert.equal(cat[f3], '01_问卷', '问答关键词先命中');
  assert.equal(cat[f4], '04_报告');
  assert.equal(cat[f5], '未分类');
  assert.equal(cat[f6], '05_清单_', '? 被 safeName 清洗为 _');
  assert.equal(dry.plan.find((p) => p.from === f1).to, path.join(outDir, '03_数据', '销售明细.XLSX'));
  assert.ok(!fs.existsSync(outDir), 'dryRun 不创建目录');

  // 真实移动：单级目录落点不变
  const real = await organizeFiles([f1, f2, f3, f4, f5, f6], { outDir, layout: 'custom', rules, dryRun: false });
  assert.equal(real.failed, 0);
  for (const f of [f1, f2, f3, f4, f5, f6]) {
    const p = real.plan.find((x) => x.from === f);
    assert.ok(p && fs.existsSync(p.to), `落点存在：${p && p.to}`);
    assert.ok(!fs.existsSync(f), `源文件已移走：${f}`);
  }
  assert.equal(fs.readFileSync(path.join(outDir, '03_数据', '销售明细.XLSX'), 'utf8'), 'data-extension');
  assert.equal(fs.readFileSync(path.join(outDir, '未分类', '杂项.txt'), 'utf8'), 'misc');
  assert.equal(fs.readFileSync(path.join(outDir, '05_清单_', '清单.csv'), 'utf8'), 'list-clean-name');
});
