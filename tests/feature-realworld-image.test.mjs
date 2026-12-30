// 第二轮优化 · G4 图像与批量命名（真实场景验收）
// 覆盖：
//   1. compressImages + multiStepImages 的可读性保护（短边下限 480px / 原图较小时不缩图，unreachable 提示）
//   2. watermarkImages 的 marginPct / imageWidthPct（默认与旧版一致，自定义生效）
//   3. makeIdPhotos 的 layoutMode=group + perSheet 多人合版（26 张 → 4 版 8/8/8/2）
//   4. batchRenameFiles 的 cleanSpaces（最终 base 去空白后再 safeName）
// 全部使用 os.tmpdir 临时目录，测试结束清理；不依赖外部样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { compressImages } from '../src/core/image-tools.mjs';
import { multiStepImages, watermarkImages, batchRenameFiles } from '../src/core/media-extra.mjs';
import { makeIdPhotos } from '../src/core/photo-id.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-realworld-image-'));
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'out');
fs.mkdirSync(SRC, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
const P = (name) => path.join(SRC, name);
const O = (name) => path.join(OUT, name);
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

// 噪声图（难压缩）：用来触发目标不可达与缩尺寸下限
async function makeNoiseJpeg(file, w, h) {
  await sharp({ create: { width: w, height: h, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 50 } } })
    .jpeg({ quality: 92 })
    .toFile(file);
}

// ───────────────────────── 1. 压缩可读性保护 ─────────────────────────
// 长截图：1170×5000（短边 1170 ≥ 480），目标 300KB；开启保护后不得缩到短边 480 以下
let longShot;
let smallNoise;
test.before(async () => {
  longShot = P('long-screenshot.jpg');
  await makeNoiseJpeg(longShot, 1170, 5000);
  smallNoise = P('small-noise.jpg');
  await makeNoiseJpeg(smallNoise, 300, 200);
});

test('G4-1 compressImages：长截图目标不可达时短边不低于 480px，并说明为避免看不清已停止缩小', async () => {
  const outDir = O('compress-long');
  const target = 300 * 1024;
  const res = await compressImages([longShot], { outDir, targetBytes: target, outFormat: 'jpeg', allowResize: true });
  const item = res.items[0];
  assert.equal(item.ok, true);
  assert.equal(item.targetBytes, target);
  const meta = await sharp(item.output).metadata();
  assert.ok(Math.min(meta.width, meta.height) >= 480, `短边应 ≥480，实际 ${meta.width}×${meta.height}`);
  assert.notEqual(`${meta.width}x${meta.height}`, '196x1340', '不允许缩到旧版的 196×1340 不可读尺寸');
  assert.ok(Math.min(item.width, item.height) >= 480, `item 尺寸短边应 ≥480，实际 ${item.width}×${item.height}`);
  if (item.unreachable) {
    assert.ok(Number.isFinite(item.minBytes) && item.minBytes > target);
    assert.equal(item.newBytes, item.minBytes);
    assert.match(item.message, /为避免看不清已停止缩小/);
    assert.match(res.summary, /为避免看不清已停止缩小/);
  }
});

test('G4-1 compressImages：原图短边 <480 时默认不缩图；protectReadability=false 才走旧 24px 下限', async () => {
  const outDir = O('compress-small');
  // 默认：原图 300×200，短边 200 < 480 → 不缩图；目标 500B 不可达
  const defRes = await compressImages([smallNoise], { outDir, targetBytes: 500, outFormat: 'jpeg', allowResize: true });
  const defItem = defRes.items[0];
  assert.equal(defItem.ok, true);
  assert.equal(defItem.unreachable, true);
  assert.equal(defItem.scale, 1, '原图短边不足 480 时默认不应缩图');
  assert.equal(defItem.width, 300);
  assert.equal(defItem.height, 200);
  assert.ok(defItem.minBytes > 500);
  assert.match(defItem.message, /为避免看不清已停止缩小/);
  const defMeta = await sharp(defItem.output).metadata();
  assert.equal(defMeta.width, 300);
  assert.equal(defMeta.height, 200);

  // 关闭保护：沿用旧逻辑，允许缩到 24px 下限以内
  const oldRes = await compressImages([smallNoise], {
    outDir, targetBytes: 500, outFormat: 'jpeg', allowResize: true, protectReadability: false,
  });
  const oldItem = oldRes.items[0];
  assert.equal(oldItem.ok, true);
  assert.ok(oldItem.scale < 1, `关闭保护后应缩尺寸，实际 scale=${oldItem.scale}`);
  assert.ok(Math.min(oldItem.width, oldItem.height) < 200, `关闭保护后短边应小于原图，实际 ${oldItem.width}×${oldItem.height}`);
});

test('G4-1 multiStepImages：compress 默认同样保护短边，不缩到看不清；protectReadability=false 保留旧行为', async () => {
  const outDir = O('multistep-long');
  const target = 300 * 1024;
  const res = await multiStepImages([longShot], { outDir, steps: [{ op: 'compress', targetBytes: target, allowResize: true }] });
  const item = res.items[0];
  assert.equal(item.ok, true);
  const meta = await sharp(item.output).metadata();
  assert.ok(Math.min(meta.width, meta.height) >= 480, `短边应 ≥480，实际 ${meta.width}×${meta.height}`);
  if (item.unreachable) {
    assert.ok(Number.isFinite(item.minBytes) && item.minBytes > target);
    assert.match(item.message, /为避免看不清已停止缩小/);
    assert.ok((res.warnings || []).some((w) => /为避免看不清已停止缩小/.test(w)));
  }

  // 小图 + 极小目标：默认不缩图并在 item/warnings 里提示；关闭保护后可缩到 24px 下限并成功
  const outDir2 = O('multistep-small');
  const guarded = await multiStepImages([smallNoise], { outDir: outDir2, steps: [{ op: 'compress', targetBytes: 500, allowResize: true }] });
  const gItem = guarded.items[0];
  assert.equal(gItem.ok, true);
  assert.equal(gItem.unreachable, true);
  assert.equal(gItem.width, 300);
  assert.equal(gItem.height, 200);
  assert.ok(Number.isFinite(gItem.minBytes) && gItem.minBytes > 500);
  assert.match(gItem.message, /为避免看不清已停止缩小/);
  assert.ok((guarded.warnings || []).some((w) => /为避免看不清已停止缩小/.test(w)));

  const legacy = await multiStepImages([smallNoise], {
    outDir: outDir2, protectReadability: false,
    steps: [{ op: 'compress', targetBytes: 500, allowResize: true }],
  });
  const lItem = legacy.items[0];
  assert.equal(lItem.ok, true);
  assert.equal(lItem.unreachable, undefined, '关闭保护后旧逻辑仍会继续缩图直到达标');
  assert.ok(lItem.outputBytes <= 500, `关闭保护后应压到 500B 内，实际 ${lItem.outputBytes}`);
  assert.ok(lItem.width < 300 && lItem.height < 200, `关闭保护后应缩小尺寸，实际 ${lItem.width}×${lItem.height}`);
});

// ───────────────────────── 2. 水印边距 / 图片宽度参数化 ─────────────────────────
test('G4-2 watermarkImages：默认 marginPct/imageWidthPct 与旧版一致（短边3%、图片宽度20%、最小边距6px）', async () => {
  const base = P('wm-base.png');
  const logo = P('wm-logo.png');
  await sharp({ create: { width: 1000, height: 600, channels: 3, background: '#204060' } }).png().toFile(base);
  await sharp({ create: { width: 100, height: 100, channels: 3, background: '#ff0000' } }).png().toFile(logo);

  const outDir = O('wm-default');
  // 旧版：margin = max(6, round(min(1000,600)*0.03)) = 18；图片水印宽度 = round(baseW*0.2) = 200
  const img = await watermarkImages([base], {
    outDir, imagePath: logo, position: 'bottom-right', opacity: 1, format: 'png',
  });
  const iIt = img.items[0];
  assert.equal(iIt.ok, true);
  assert.deepEqual(iIt.overlay, { left: 1000 - 200 - 18, top: 600 - 200 - 18, width: 200, height: 200 });

  // 文字水印边距默认同样是 18px
  const txt = await watermarkImages([base], {
    outDir, text: 'G4', position: 'bottom-right', opacity: 0.8, fontSize: 28, color: '#ffffff', format: 'png',
  });
  const tIt = txt.items[0];
  assert.equal(tIt.ok, true);
  assert.equal(tIt.overlay.left, 1000 - tIt.overlay.width - 18);
  assert.equal(tIt.overlay.top, 600 - tIt.overlay.height - 18);
});

test('G4-2 watermarkImages：自定义 marginPct/imageWidthPct 按短边生效，0 边距生效', async () => {
  const base = P('wm-base.png');
  const logo = P('wm-logo.png');
  const outDir = O('wm-custom');
  // 短边 600：marginPct=5 → 30px；imageWidthPct=30 → 180px
  const img = await watermarkImages([base], {
    outDir, imagePath: logo, position: 'bottom-right', opacity: 1, format: 'png',
    marginPct: 5, imageWidthPct: 30,
  });
  const iIt = img.items[0];
  assert.equal(iIt.ok, true);
  assert.deepEqual(iIt.overlay, { left: 1000 - 180 - 30, top: 600 - 180 - 30, width: 180, height: 180 });

  // marginPct=0 → 边距 0（贴边）
  const edge = await watermarkImages([base], {
    outDir, imagePath: logo, position: 'bottom-right', opacity: 1, format: 'png',
    marginPct: 0, imageWidthPct: 30,
  });
  assert.deepEqual(edge.items[0].overlay, { left: 1000 - 180, top: 600 - 180, width: 180, height: 180 });

  // 文字水印自定义边距：短边 600 × 10% = 60px
  const txt = await watermarkImages([base], {
    outDir, text: 'G4', position: 'bottom-right', opacity: 0.8, fontSize: 28, color: '#ffffff', format: 'png', marginPct: 10,
  });
  const tIt = txt.items[0];
  assert.equal(tIt.ok, true);
  assert.equal(tIt.overlay.left, 1000 - tIt.overlay.width - 60);
  assert.equal(tIt.overlay.top, 600 - tIt.overlay.height - 60);

  // 左上角同样受 marginPct 控制
  const tl = await watermarkImages([base], {
    outDir, imagePath: logo, position: 'top-left', opacity: 1, format: 'png', marginPct: 5, imageWidthPct: 30,
  });
  assert.deepEqual(tl.items[0].overlay, { left: 30, top: 30, width: 180, height: 180 });

  // 参数校验
  await rejectsCode(watermarkImages([base], { outDir, text: 'x', marginPct: 31 }), 'INVALID_OPTION');
  await rejectsCode(watermarkImages([base], { outDir, text: 'x', marginPct: -1 }), 'INVALID_OPTION');
  await rejectsCode(watermarkImages([base], { outDir, text: 'x', imageWidthPct: 4 }), 'INVALID_OPTION');
  await rejectsCode(watermarkImages([base], { outDir, text: 'x', imageWidthPct: 101 }), 'INVALID_OPTION');
});

// ───────────────────────── 3. 证件照多人合版 ─────────────────────────
test('G4-3 makeIdPhotos：group + perSheet=8，26 张 → 4 版（8/8/8/2），每版 1200×1800，photos 名单正确', async () => {
  const files = [];
  for (let i = 1; i <= 26; i += 1) {
    const f = P(`id-${String(i).padStart(2, '0')}.png`);
    await sharp({ create: { width: 60, height: 80, channels: 3, background: { r: (i * 9) % 256, g: (i * 17) % 256, b: (i * 29) % 256 } } })
      .png().toFile(f);
    files.push(f);
  }
  const outDir = O('id-group');
  const r = await makeIdPhotos(files, {
    outDir, spec: '1inch', dpi: 300, fit: 'cover', layout: 'photo6', layoutMode: 'group', perSheet: 8,
  });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  assert.ok(Array.isArray(r.sheets), 'group 模式应返回 sheets');
  assert.equal(r.sheets.length, 4, '26 张、每版 8 张 → 4 版');
  assert.deepEqual(r.sheets.map((s) => s.photos.length), [8, 8, 8, 2]);
  assert.deepEqual(r.sheets.map((s) => s.count), [8, 8, 8, 2]);
  for (const [idx, s] of r.sheets.entries()) {
    assert.equal(path.basename(s.output), `id-01-排版-${String(idx + 1).padStart(2, '0')}.jpg`);
    assert.equal(s.cols, 3);
    assert.equal(s.rows, 3);
    assert.equal(s.count <= 8, true);
    const meta = await sharp(s.output).metadata();
    assert.equal(meta.width, 1200);
    assert.equal(meta.height, 1800);
    assert.equal(meta.format, 'jpeg');
    assert.equal(meta.density, 300);
    assert.deepEqual(s.photos, files.slice(idx * 8, idx * 8 + 8));
  }
  // items：每张源图都出了单张，并标出所属版号
  assert.equal(r.items.length, 26);
  assert.ok(r.items.every((it) => it.ok === true));
  for (let i = 0; i < 26; i += 1) {
    const it = r.items[i];
    assert.equal(path.basename(it.output), `id-${String(i + 1).padStart(2, '0')}-证件照.jpg`);
    assert.equal(it.sheet, Math.floor(i / 8) + 1);
    assert.equal(it.layout.output, r.sheets[Math.floor(i / 8)].output);
    const meta = await sharp(it.output).metadata();
    assert.equal(meta.width, 295);
    assert.equal(meta.height, 413);
  }
  // outputs = 26 张单张 + 4 张排版图，且互不重复
  assert.equal(r.outputs.length, 30);
  assert.equal(new Set(r.outputs.map((p) => path.resolve(p))).size, 30);
  assert.ok(r.notes.some((n) => /共 4 版/.test(n) && /8\/8\/8\/2/.test(n)), `notes 应说明版数与每版张数：${r.notes.join(' | ')}`);

  // 重复运行不覆盖：uniquePath 追加 -2
  const r2 = await makeIdPhotos(files, {
    outDir, spec: '1inch', dpi: 300, fit: 'cover', layout: 'photo6', layoutMode: 'group', perSheet: 8,
  });
  assert.equal(r2.sheets.length, 4);
  assert.notEqual(r2.sheets[0].output, r.sheets[0].output);
  assert.equal(path.basename(r2.sheets[0].output), 'id-01-排版-01-2.jpg');
  assert.ok(fs.existsSync(r.sheets[0].output) && fs.existsSync(r2.sheets[0].output));
});

test('G4-3 makeIdPhotos：perSheet=0 自动排满（9 张/版）；per-file 旧行为不变；single 忽略 group', async () => {
  const files = [];
  for (let i = 1; i <= 26; i += 1) {
    const f = P(`id-${String(i).padStart(2, '0')}.png`);
    files.push(f);
  }
  const outDir = O('id-group-auto');
  const auto = await makeIdPhotos(files, {
    outDir, spec: '1inch', dpi: 300, fit: 'cover', layout: 'photo6', layoutMode: 'group', perSheet: 0,
  });
  assert.deepEqual(auto.sheets.map((s) => s.photos.length), [9, 9, 8]);
  assert.equal(auto.sheets[0].cols * auto.sheets[0].rows, 9);

  // per-file（默认）：每张源图各自一版 3×3=9 张同一人，没有 sheets 字段
  const perFileDir = O('id-perfile');
  const per = await makeIdPhotos(files.slice(0, 2), { outDir: perFileDir, spec: '1inch', dpi: 300, fit: 'cover', layout: 'photo6' });
  assert.equal(per.sheets, undefined);
  assert.equal(per.items.length, 2);
  assert.equal(per.items[0].layout.count, 9);
  assert.equal(per.items[1].layout.count, 9);
  assert.equal(per.items[0].layout.photos, 9);
  assert.equal(per.outputs.length, 4);
  assert.equal(path.basename(per.items[0].layout.output), 'id-01-排版.jpg');
  assert.equal(path.basename(per.items[1].layout.output), 'id-02-排版.jpg');

  // single 布局：即使传 layoutMode=group 也只出单张，忽略分版
  const singleOut = O('id-single');
  const single = await makeIdPhotos(files.slice(0, 3), { outDir: singleOut, spec: '1inch', layout: 'single', layoutMode: 'group', perSheet: 8 });
  assert.equal(single.sheets, undefined);
  assert.equal(single.items.length, 3);
  assert.ok(single.items.every((it) => it.layout === undefined));
  assert.equal(single.outputs.length, 3);

  // 参数校验
  await rejectsCode(makeIdPhotos(files.slice(0, 1), { outDir: O('id-bad'), layout: 'photo6', layoutMode: 'multi' }), 'INVALID_LAYOUT');
  await rejectsCode(makeIdPhotos(files.slice(0, 1), { outDir: O('id-bad'), layout: 'photo6', layoutMode: 'group', perSheet: 51 }), 'INVALID_OPTION');
  await rejectsCode(makeIdPhotos(files.slice(0, 1), { outDir: O('id-bad'), layout: 'photo6', layoutMode: 'group', perSheet: -1 }), 'INVALID_OPTION');
});

// ───────────────────────── 4. 批量重命名去空格 ─────────────────────────
test('G4-4 batchRenameFiles：cleanSpaces 去掉空格/全角空格/制表符后再 safeName，{index} 补零不变', async () => {
  const d = path.join(SRC, 'rename');
  fs.mkdirSync(d, { recursive: true });
  const f1 = path.join(d, 'My File (1).png');
  // Windows 文件名不允许制表符（控制字符）：该平台只测全角空格，制表符清理在 macOS/Linux 上用真实文件覆盖
  const f2 = process.platform === 'win32' ? null : path.join(d, 'Tab\tName.png');
  const f3 = path.join(d, 'Full\u3000Width.png');
  fs.writeFileSync(f1, 'one');
  if (f2) fs.writeFileSync(f2, 'two');
  fs.writeFileSync(f3, 'three');

  // 预览同样应用 cleanSpaces
  const dryOut = O('rename-dry');
  const dry = await batchRenameFiles([f1], { outDir: dryOut, pattern: '{name}_{index:2}', cleanSpaces: true, dryRun: true });
  assert.equal(dry.preview[0].to, path.join(dryOut, 'MyFile(1)_01.png'));

  const outDir = O('rename');
  const r = await batchRenameFiles([f1], { outDir, pattern: '{name}_{index:2}', cleanSpaces: true });
  assert.equal(r.ok, true);
  assert.equal(path.basename(r.items[0].output), 'MyFile(1)_01.png');
  assert.ok(fs.existsSync(path.join(outDir, 'MyFile(1)_01.png')));
  assert.equal(fs.readFileSync(path.join(outDir, 'MyFile(1)_01.png'), 'utf8'), 'one');
  // 原文件保留（复制模式）
  assert.equal(fs.readFileSync(f1, 'utf8'), 'one');

  // 制表符 / 全角空格都去掉
  const r2 = await batchRenameFiles(f2 ? [f2, f3] : [f3], { outDir, pattern: '{name}_{index:2}', cleanSpaces: true, start: 1 });
  assert.deepEqual(
    r2.items.map((it) => path.basename(it.output)).sort(),
    (f2 ? ['FullWidth_01.png', 'TabName_02.png'] : ['FullWidth_01.png']).sort(),
  );

  // 默认 cleanSpaces=false：保留单个空格（旧行为）
  const r3 = await batchRenameFiles([f1], { outDir, pattern: '{name}_{index:2}', start: 3 });
  assert.equal(path.basename(r3.items[0].output), 'My File (1)_03.png');
});
