// 第三轮优化 · C4 图像增强（真实场景补缺口）
// 覆盖：
//   1. makeIdPhotos：roster 仅精确匹配命名（含/不含扩展名，不做子串匹配；非法字符清理、未匹配沿用原名并 notes）、
//      dedupe 内容哈希去重、mirror 水平翻转、autoOrient 横图顺时针转正、cropAnchor 顶部/居中裁剪，
//      以及 per-file / group 排版模式下的命名与去重
//   2. compressImages：platform=taobao（1200×1200 cover）/ xiaohongshu（1080×1440 cover）强制 JPEG，
//      走目标大小 / qualityMode 逻辑，platform=none 旧行为不变
//   3. multiStepImages：rounded 圆角透明遮罩、imagewatermark 图片水印（位置/不透明度/短边百分比），
//      非法参数 INVALID_STEPS
// 临时目录用 os.tmpdir，测试结束清理；不依赖外部样本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { makeIdPhotos } from '../src/core/photo-id.mjs';
import { compressImages } from '../src/core/image-tools.mjs';
import { multiStepImages } from '../src/core/media-extra.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-realworld-image2-'));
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

/** 生成纯色图（默认 PNG）。 */
async function solid(file, w, h, color, format = 'png') {
  const p = sharp({ create: { width: w, height: h, channels: 3, background: color } });
  await (format === 'jpeg' ? p.jpeg({ quality: 95 }) : p.png()).toFile(file);
  return file;
}

/** 生成双色图：vertical=true 时上/下两色，否则左/右两色（raw 写入，边界精确；splitRatio 为第一色占比）。 */
async function splitImage(file, w, h, first, second, vertical = false, splitRatio = 0.5) {
  const buf = Buffer.alloc(w * h * 3);
  const splitX = Math.round(w * splitRatio);
  const splitY = Math.round(h * splitRatio);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const isFirst = vertical ? y < splitY : x < splitX;
      const c = isFirst ? first : second;
      const o = (y * w + x) * 3;
      buf[o] = c[0];
      buf[o + 1] = c[1];
      buf[o + 2] = c[2];
    }
  }
  await sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toFile(file);
  return file;
}

/** 读一个像素的 RGBA。 */
async function pixel(file, x, y) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const o = (y * info.width + x) * 4;
  return [data[o], data[o + 1], data[o + 2], data[o + 3]];
}

const isRed = ([r, g, b]) => r > 200 && g < 80 && b < 80;
const isBlue = ([r, g, b]) => b > 200 && r < 80 && g < 80;
const isBlack = ([r, g, b]) => r < 16 && g < 16 && b < 16;
const isWhite = ([r, g, b]) => r > 240 && g > 240 && b > 240;

// ─────────────────────── 1. 证件照：roster / dedupe / mirror / autoOrient / cropAnchor ───────────────────────

test('C4-1 makeIdPhotos：roster 仅精确匹配（含/不含扩展名，不做子串匹配）命名，非法字符清理，未匹配沿用原名并 notes 汇总', async () => {
  const f1 = await solid(P('张伟.jpg'), 300, 400, '#ff0000', 'jpeg');
  const f2 = await solid(P('李娜 已交.jpg'), 300, 400, '#00ff00', 'jpeg');
  const f3 = await solid(P('photo_王芳_001.jpg'), 300, 400, '#0000ff', 'jpeg');
  const f4 = await solid(P('未登记.jpg'), 300, 400, '#888888', 'jpeg');
  const f5 = await solid(P('IMG_9.jpg'), 300, 400, '#ffff00', 'jpeg');
  const roster = [
    '张伟,E001,张伟',
    '李娜,E002,李/娜',
    '王芳,E003,王芳',
    'IMG_9.jpg,E005,钱七',
    '赵六,E004,赵六',
  ].join('\n');
  const r = await makeIdPhotos([f1, f2, f3, f4, f5], { outDir: O('roster-basic'), spec: '1inch', roster });
  assert.equal(r.ok, true);
  assert.equal(r.failed, 0);
  const names = r.items.map((it) => path.basename(it.output));
  // 第四轮审计 R4C-03：名单只做精确认定——「李娜」「王芳」不再以子串命中「李娜 已交.jpg」「photo_王芳_001.jpg」
  assert.deepEqual(names, ['E001_张伟.jpg', '李娜 已交-证件照.jpg', 'photo_王芳_001-证件照.jpg', '未登记-证件照.jpg', 'E005_钱七.jpg']);
  for (const it of r.items) {
    assert.equal(it.width, 295);
    assert.equal(it.height, 413);
    assert.equal(fs.existsSync(it.output), true);
  }
  assert.equal(r.items[0].roster.matchType, 'exact');
  assert.equal(r.items[4].roster.matchType, 'exact');
  for (const idx of [1, 2, 3]) assert.equal(r.items[idx].roster, undefined, '未精确匹配的项不得带 roster 配对信息');
  assert.ok(
    r.notes.some((n) => n.includes('未精确匹配') && n.includes('未登记.jpg')
      && n.includes('李娜 已交.jpg') && n.includes('photo_王芳_001.jpg')),
    `notes 应逐项写清未精确匹配、沿用原名：${JSON.stringify(r.notes)}`,
  );
});

test('C4-1 makeIdPhotos：roster 重复匹配文本取第一行；仅精确匹配（张三丰不配张三）；同一人两张按 -2 防覆盖', async () => {
  const a = await solid(P('张伟冲突.jpg'), 300, 400, '#aa0000', 'jpeg');
  const b = await solid(P('张伟冲突 复件.jpg'), 300, 400, '#aa5500', 'jpeg');
  const c = await solid(P('张三丰.jpg'), 300, 400, '#005500', 'jpeg');
  const d = await solid(P('王芳.jpg'), 300, 400, '#0000aa', 'jpeg');
  const roster = [
    '张伟冲突,E001,张伟',
    '张伟冲突 复件,E001,张伟',
    '张三,A1,张三',
    '三丰,A2,三丰',
    '王芳,E003,王芳',
    '王芳,E009,王芳九',
  ].join('\n');
  const r = await makeIdPhotos([a, b, c, d], { outDir: O('roster-conflict'), spec: '1inch', roster });
  const names = r.items.map((it) => path.basename(it.output));
  assert.deepEqual(names, ['E001_张伟.jpg', 'E001_张伟-2.jpg', '张三丰-证件照.jpg', 'E003_王芳.jpg']);
  assert.ok(fs.existsSync(r.items[0].output));
  assert.ok(fs.existsSync(r.items[1].output));
  assert.ok(
    r.notes.some((n) => n.includes('张三丰.jpg') && n.includes('未精确匹配')),
    `名单「张三」「三丰」都不等于「张三丰」，应按未精确匹配并提示：${JSON.stringify(r.notes)}`,
  );
  assert.ok(
    r.notes.some((n) => n.includes('王芳') && n.includes('出现 2 次')),
    `重复匹配文本应取第一行并提示：${JSON.stringify(r.notes)}`,
  );
});

test('C4-1 makeIdPhotos：roster 非法行报 INVALID_ROSTER；空 roster / 注释行沿用旧行为', async () => {
  const a = await solid(P('默认名.jpg'), 300, 400, '#123456', 'jpeg');
  await rejectsCode(makeIdPhotos([a], { outDir: O('roster-bad1'), roster: '只有一列' }), 'INVALID_ROSTER');
  await rejectsCode(makeIdPhotos([a], { outDir: O('roster-bad2'), roster: '张伟,,张伟' }), 'INVALID_ROSTER');
  await rejectsCode(makeIdPhotos([a], { outDir: O('roster-bad3'), roster: '张伟,E001' }), 'INVALID_ROSTER');
  const empty = await makeIdPhotos([a], { outDir: O('roster-empty'), roster: '  \n# 注释\n' });
  assert.equal(path.basename(empty.items[0].output), '默认名-证件照.jpg');
  const none = await makeIdPhotos([a], { outDir: O('roster-none') });
  assert.equal(path.basename(none.items[0].output), '默认名-证件照.jpg');
});

test('C4-1 makeIdPhotos：dedupe 按内容哈希只留第一张，其余跳过并写 notes，failed 不计跳过', async () => {
  const a = await solid(P('重复A.jpg'), 300, 400, '#336699');
  const dup = P('重复B.jpg');
  fs.copyFileSync(a, dup);
  const c = await solid(P('不同.jpg'), 300, 400, '#996633');
  const out = O('dedupe');
  const r = await makeIdPhotos([a, dup, c], { outDir: out, spec: '1inch', dedupe: true });
  assert.equal(r.items.length, 3);
  assert.equal(r.items[0].ok, true);
  assert.equal(r.items[1].ok, false);
  assert.equal(r.items[1].skipped, true);
  assert.equal(r.items[1].code, 'DUPLICATE');
  assert.equal(r.items[1].duplicateOf, a);
  assert.equal(r.items[2].ok, true);
  assert.equal(r.failed, 0);
  assert.equal(r.skipped, 1);
  assert.equal(r.outputs.length, 2);
  assert.deepEqual(fs.readdirSync(out).sort(), ['不同-证件照.jpg', '重复A-证件照.jpg'].sort());
  assert.ok(
    r.notes.some((n) => n.includes('去重') && n.includes('重复B.jpg')),
    `notes 应汇总被跳过的重复文件：${JSON.stringify(r.notes)}`,
  );
  // dedupe 默认关闭：三张都处理
  const r0 = await makeIdPhotos([a, dup, c], { outDir: O('dedupe-off'), spec: '1inch' });
  assert.equal(r0.items.filter((it) => it.ok).length, 3);
});

test('C4-1 makeIdPhotos：mirror 水平翻转（左右像素互换）', async () => {
  const src = await splitImage(P('mirror-src.png'), 200, 200, [255, 0, 0], [0, 0, 255]);
  const plain = await makeIdPhotos([src], { outDir: O('mirror-off'), spec: '1inch', fit: 'cover' });
  const flip = await makeIdPhotos([src], { outDir: O('mirror-on'), spec: '1inch', fit: 'cover', mirror: true });
  const p0 = await pixel(plain.items[0].output, 20, 206);
  const p1 = await pixel(flip.items[0].output, 20, 206);
  assert.ok(isRed(p0), `mirror 关闭时左侧应为红：${p0}`);
  assert.ok(isBlue(p1), `mirror 开启时左侧应为蓝：${p1}`);
  const q0 = await pixel(plain.items[0].output, 274, 206);
  const q1 = await pixel(flip.items[0].output, 274, 206);
  assert.ok(isBlue(q0), `mirror 关闭时右侧应为蓝：${q0}`);
  assert.ok(isRed(q1), `mirror 开启时右侧应为红：${q1}`);
});

test('C4-1 makeIdPhotos：autoOrient 宽图顺时针转 90° 成竖图；不开启保持旧行为', async () => {
  const src = await splitImage(P('wide.png'), 200, 100, [255, 0, 0], [0, 0, 255]);
  const off = await makeIdPhotos([src], { outDir: O('orient-off'), spec: '1inch', fit: 'cover' });
  const on = await makeIdPhotos([src], { outDir: O('orient-on'), spec: '1inch', fit: 'cover', autoOrient: true });
  assert.equal(on.items[0].width, 295);
  assert.equal(on.items[0].height, 413);
  // 不开 autoOrient：原图左红右蓝 → 输出左红右蓝（顶部左右两个角颜色不同）
  const offTopLeft = await pixel(off.items[0].output, 10, 10);
  const offTopRight = await pixel(off.items[0].output, 284, 10);
  assert.ok(isRed(offTopLeft), `autoOrient 关闭时左上应红：${offTopLeft}`);
  assert.ok(isBlue(offTopRight), `autoOrient 关闭时右上应蓝：${offTopRight}`);
  // 开 autoOrient：顺时针 90° 后原左半红变上半 → 输出上红下蓝（左右同色，上下不同）
  const onTopLeft = await pixel(on.items[0].output, 10, 5);
  const onTopRight = await pixel(on.items[0].output, 284, 5);
  const onBottomLeft = await pixel(on.items[0].output, 10, 407);
  const onBottomRight = await pixel(on.items[0].output, 284, 407);
  assert.ok(isRed(onTopLeft), `autoOrient 开启时左上应红：${onTopLeft}`);
  assert.ok(isRed(onTopRight), `autoOrient 开启时右上应红：${onTopRight}`);
  assert.ok(isBlue(onBottomLeft), `autoOrient 开启时左下应蓝：${onBottomLeft}`);
  assert.ok(isBlue(onBottomRight), `autoOrient 开启时右下应蓝：${onBottomRight}`);
});

test('C4-1 makeIdPhotos：cropAnchor=top 保留顶部，center/默认顶部像素不同；非法值报错', async () => {
  // 上红下蓝：顶部 60px 红、其余蓝。100×300 cover 到 295×413（按宽放大 2.95 倍再裁高），
  // center 取原 y≈80..220（全蓝）；top 取原 y≈0..140（顶部红、底部蓝）。
  const src = await splitImage(P('tall.png'), 100, 300, [255, 0, 0], [0, 0, 255], true, 0.2);
  const center = await makeIdPhotos([src], { outDir: O('anchor-center'), spec: '1inch', fit: 'cover' });
  const top = await makeIdPhotos([src], { outDir: O('anchor-top'), spec: '1inch', fit: 'cover', cropAnchor: 'top' });
  const def = await makeIdPhotos([src], { outDir: O('anchor-default'), spec: '1inch', fit: 'cover' });
  const pc = await pixel(center.items[0].output, 147, 5);
  const pt = await pixel(top.items[0].output, 147, 5);
  const pd = await pixel(def.items[0].output, 147, 5);
  assert.ok(isBlue(pc), `cropAnchor=center 顶部应裁到下方蓝色：${pc}`);
  assert.ok(isRed(pt), `cropAnchor=top 顶部应保留红色：${pt}`);
  assert.ok(isBlue(pd), `cropAnchor 缺省应与 center 一致：${pd}`);
  const pb = await pixel(top.items[0].output, 147, 407);
  assert.ok(isBlue(pb), `cropAnchor=top 底部仍为蓝色：${pb}`);
  await rejectsCode(makeIdPhotos([src], { outDir: O('anchor-bad'), cropAnchor: 'bottom' }), 'INVALID_CROP');
});

test('C4-1 makeIdPhotos：roster 用于 per-file 排版输出名，未匹配沿用原名', async () => {
  const a = await solid(P('排版甲.jpg'), 300, 400, '#cc3300', 'jpeg');
  const b = await solid(P('排版乙.jpg'), 300, 400, '#0033cc', 'jpeg');
  const roster = '排版甲,E101,甲\n';
  const r = await makeIdPhotos([a, b], {
    outDir: O('roster-perfile'), spec: '1inch', layout: 'photo6', layoutMode: 'per-file', roster,
  });
  assert.equal(r.items.length, 2);
  assert.equal(path.basename(r.items[0].output), 'E101_甲.jpg');
  assert.equal(path.basename(r.items[0].layout.output), 'E101_甲-排版.jpg');
  assert.equal(path.basename(r.items[1].output), '排版乙-证件照.jpg');
  assert.equal(path.basename(r.items[1].layout.output), '排版乙-排版.jpg');
  assert.equal(r.outputs.length, 4);
});

test('C4-1 makeIdPhotos：group 排版使用去重后的照片与 roster 匹配后的首图名', async () => {
  const a = await solid(P('合排张伟.jpg'), 300, 400, '#aa0000', 'jpeg');
  const dup = P('合排张伟-副本.jpg');
  fs.copyFileSync(a, dup);
  const b = await solid(P('合排李娜 已交.jpg'), 300, 400, '#0000aa', 'jpeg');
  const roster = '合排张伟,E001,张伟\n李娜,E002,李娜\n';
  const r = await makeIdPhotos([a, dup, b], {
    outDir: O('roster-group'), spec: '1inch', layout: 'photo6', layoutMode: 'group', perSheet: 8, dedupe: true, roster,
  });
  assert.equal(r.items.filter((it) => it.skipped).length, 1);
  assert.equal(r.sheets.length, 1);
  assert.equal(r.sheets[0].count, 2);
  assert.deepEqual(r.sheets[0].photos, [a, b]);
  assert.equal(path.basename(r.sheets[0].output), 'E001_张伟-排版-01.jpg');
  const singleNames = r.items.filter((it) => it.ok).map((it) => path.basename(it.output)).sort();
  // R4C-03：「李娜」不再子串命中「合排李娜 已交.jpg」→ 未精确匹配，沿用原名
  assert.deepEqual(singleNames, ['E001_张伟.jpg', '合排李娜 已交-证件照.jpg'].sort());
  assert.equal(r.outputs.length, 3); // 2 单张 + 1 版
});

// ─────────────────────── 2. image-compress：平台预设 ───────────────────────

test('C4-2 compressImages：platform=taobao 先 cover 裁成 1200×1200 JPEG（忽略 outFormat），走目标大小逻辑', async () => {
  const src = await splitImage(P('taobao-src.png'), 1600, 900, [200, 30, 30], [30, 30, 200]);
  const res = await compressImages([src], {
    outDir: O('platform-taobao'), targetBytes: 800 * 1024, outFormat: 'png', platform: 'taobao',
  });
  const it = res.items[0];
  assert.equal(it.ok, true);
  assert.equal(path.extname(it.output).toLowerCase(), '.jpg');
  assert.equal(it.platform, 'taobao');
  assert.equal(it.width, 1200);
  assert.equal(it.height, 1200);
  assert.ok(it.newBytes <= 800 * 1024);
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 1200);
  assert.equal(meta.height, 1200);
});

test('C4-2 compressImages：platform=xiaohongshu 规格 1080×1440 JPEG，qualityMode 同样按平台规格', async () => {
  const src = await solid(P('xhs-src.png'), 2000, 3000, '#4488cc');
  const res = await compressImages([src], {
    outDir: O('platform-xhs'), qualityMode: true, preset: 'balanced', outFormat: 'keep', platform: 'xiaohongshu',
  });
  const it = res.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.mode, 'quality');
  assert.equal(it.platform, 'xiaohongshu');
  assert.equal(it.width, 1080);
  assert.equal(it.height, 1440);
  assert.equal(path.extname(it.output).toLowerCase(), '.jpg');
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 1080);
  assert.equal(meta.height, 1440);
});

test('C4-2 compressImages：platform=none（及未传）保持旧行为，不改尺寸、不强制 JPEG；非法平台报错', async () => {
  const src = await solid(P('plain-src.png'), 1600, 900, '#4488cc');
  const res = await compressImages([src], {
    outDir: O('platform-none'), qualityMode: true, preset: 'balanced', outFormat: 'png', platform: 'none',
  });
  const it = res.items[0];
  assert.equal(path.extname(it.output).toLowerCase(), '.png');
  assert.equal(it.width, 1600);
  assert.equal(it.height, 900);
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 900);
  const res2 = await compressImages([src], { outDir: O('platform-nospec'), qualityMode: true, outFormat: 'png' });
  assert.equal(res2.items[0].width, 1600);
  assert.equal(res2.items[0].height, 900);
  await rejectsCode(
    compressImages([src], { outDir: O('platform-bad'), qualityMode: true, platform: 'jd' }),
    'INVALID_PLATFORM',
  );
});

// ─────────────────────── 3. 多步处理：rounded / imagewatermark ───────────────────────

test('C4-3 multiStepImages：rounded,24 圆角遮罩（PNG 四角透明、中心不透明）；转 JPEG 透明铺白', async () => {
  const src = await solid(P('round-src.png'), 200, 120, '#cc2222');
  const r = await multiStepImages([src], { outDir: O('step-rounded'), steps: 'rounded,24\nconvert,png' });
  const it = r.items[0];
  assert.equal(it.ok, true);
  const meta = await sharp(it.output).metadata();
  assert.equal(meta.format, 'png');
  assert.equal(meta.width, 200);
  assert.equal(meta.height, 120);
  for (const [x, y] of [[0, 0], [199, 0], [0, 119], [199, 119]]) {
    const p = await pixel(it.output, x, y);
    assert.equal(p[3], 0, `角 (${x},${y}) 应透明，实际 alpha=${p[3]}`);
  }
  const center = await pixel(it.output, 100, 60);
  assert.equal(center[3], 255);
  assert.ok(center[0] > 180 && center[1] < 80, `中心应保持原色且不透明：${center}`);
  const topCenter = await pixel(it.output, 100, 0);
  assert.equal(topCenter[3], 255, '顶部中间非圆角区域应不透明');
  // 同一流水线转 JPEG：透明铺白
  const r2 = await multiStepImages([src], {
    outDir: O('step-rounded-jpg'),
    steps: [{ op: 'rounded', radius: 24 }, { op: 'convert', format: 'jpeg' }],
  });
  const jpg = r2.items[0].output;
  assert.equal((await sharp(jpg).metadata()).format, 'jpeg');
  const corner = await pixel(jpg, 0, 0);
  assert.ok(isWhite(corner), `JPEG 圆角透明处应铺白，实际 ${corner}`);
});

test('C4-3 multiStepImages：imagewatermark 按位置/不透明度/短边百分比盖图，水印区变化且其它区不变', async () => {
  const base = await solid(P('wm-base.png'), 400, 300, '#000000');
  const logo = await solid(P('logo.png'), 60, 60, '#ff0000');
  const r = await multiStepImages([base], {
    outDir: O('step-imagewatermark'), steps: `imagewatermark,${logo},center,0.8,20\nconvert,png`,
  });
  const it = r.items[0];
  assert.equal(it.ok, true);
  assert.equal(it.width, 400);
  assert.equal(it.height, 300);
  const center = await pixel(it.output, 200, 150);
  assert.ok(center[0] > 170 && center[1] < 60 && center[2] < 60, `中心应被红色水印覆盖：${center}`);
  assert.ok(center[0] < 230, `0.8 不透明度应透出底色（约 204）：${center}`);
  const inside = await pixel(it.output, 175, 125);
  assert.ok(inside[0] > 170, `水印区域应覆盖：${inside}`);
  // 短边 300×20% = 60 → 中心水印 left=170；左侧 5px 处在水印外，应保持黑色
  const outsideLeft = await pixel(it.output, 165, 125);
  assert.ok(isBlack(outsideLeft), `水印左外侧应保持黑色（证明按短边 20% 而非宽度）：${outsideLeft}`);
  const farCorner = await pixel(it.output, 10, 10);
  assert.ok(isBlack(farCorner), `水印区域外应保持不变：${farCorner}`);
});

test('C4-3 multiStepImages：imagewatermark 缺省位置/不透明度/宽度（bottom-right、0.5、短边 20%）', async () => {
  const base = await solid(P('wm-base2.png'), 400, 300, '#000000');
  const logo = await solid(P('logo2.png'), 60, 60, '#ff0000');
  const r = await multiStepImages([base], {
    outDir: O('step-imagewatermark-default'), steps: `imagewatermark,${logo}\nconvert,png`,
  });
  const out = r.items[0].output;
  // 短边 300×20% = 60；边距 max(6, round(300×3%)) = 9 → left=331, top=231，中心 (361,261)
  const center = await pixel(out, 361, 261);
  assert.ok(center[0] > 80 && center[0] < 180, `缺省不透明度 0.5 应约 128：${center}`);
  assert.ok(isBlack(await pixel(out, 200, 150)), '缺省位置应在右下角而不是中心');
  assert.ok(isBlack(await pixel(out, 5, 5)), '左上角不应被水印覆盖');
});

test('C4-3 multiStepImages：rounded / imagewatermark 非法参数报 INVALID_STEPS，水印图缺失报 WATERMARK_IMAGE_MISSING', async () => {
  const base = await solid(P('bad-base.png'), 100, 80, '#ffffff');
  const logo = await solid(P('bad-logo.png'), 20, 20, '#ff0000');
  const outDir = O('step-bad');
  const bad = [
    'rounded',
    'rounded,-1',
    'rounded,abc',
    'rounded,24,extra',
    'imagewatermark',
    `imagewatermark,${logo},nowhere,0.5,20`,
    `imagewatermark,${logo},center,1.5,20`,
    `imagewatermark,${logo},center,abc,20`,
    `imagewatermark,${logo},center,0.5,abc`,
    `imagewatermark,${logo},center,0.5,0`,
    `imagewatermark,${logo},center,0.5,120`,
    `imagewatermark,${logo},center,0.5,20,extra`,
  ];
  for (const steps of bad) {
    await rejectsCode(multiStepImages([base], { outDir, steps }), 'INVALID_STEPS');
  }
  const badArrays = [
    [{ op: 'rounded' }],
    [{ op: 'rounded', radius: -5 }],
    [{ op: 'imagewatermark' }],
    [{ op: 'imagewatermark', imagePath: logo, position: 'nowhere' }],
    [{ op: 'imagewatermark', imagePath: logo, opacity: 2 }],
    [{ op: 'imagewatermark', imagePath: logo, imageWidthPct: 0 }],
  ];
  for (const steps of badArrays) {
    await rejectsCode(multiStepImages([base], { outDir, steps }), 'INVALID_STEPS');
  }
  await rejectsCode(
    multiStepImages([base], { outDir, steps: `imagewatermark,${P('no-such-logo.png')},center,0.5,20` }),
    'WATERMARK_IMAGE_MISSING',
  );
  assert.equal(fs.existsSync(outDir) ? fs.readdirSync(outDir).length : 0, 0, '非法参数不应写出任何成品');
});
