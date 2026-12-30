// 2026-12-30 第二轮优化（真实场景验收）· G5 自定义归类规则
// 对应真实场景：D5（217 个“最终版”文件归类到 01_问卷/02_访谈/03_数据/04_报告）、C3（按供应商/类型归档入口）
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test tests/feature-realworld-organize.test.mjs
// 只使用 os.tmpdir 下的临时目录，测试结束清理；不写任何正式数据/历史。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { organizeFiles } from '../src/core/file-more.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-realworld-organize-'));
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
async function rejectsCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code}（${err.message}）`);
    return true;
  });
}

// 验收用的 4 条规则（D5 场景：01_问卷/02_访谈/03_数据/04_报告）
const RULES = [
  '01_问卷: 问卷, *.docx',
  '02_访谈: 访谈',
  '03_数据: 数据, *.xlsx',
  '04_报告: 报告',
].join('\n');

test('custom：4 条规则归类正确（子串/*.扩展名、大小写不敏感、第一条命中优先）、未命中→未分类、dryRun 默认不移动不建目录', async () => {
  const base = tmp('g5-dry');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'not-yet-out'); // 刻意设为尚不存在
  const inputs = [
    // 期望 01_问卷
    write(path.join(src, '问卷_初稿.docx'), 'q1'), // 规则1 “问卷” 子串
    write(path.join(src, '新增材料.DOCX'), 'q2'), // 规则1 *.docx 扩展名（大写也命中）
    write(path.join(src, '问卷汇总.xlsx'), 'q3'), // 规则1 “问卷” 先于规则3 *.xlsx → 第一条命中优先
    // 期望 02_访谈
    write(path.join(src, '访谈-张老师.pdf'), 'i1'),
    write(path.join(src, '访谈记录.TXT'), 'i2'), // 大小写不敏感
    // 期望 03_数据
    write(path.join(src, '数据汇总.xlsx'), 'd1'),
    write(path.join(src, '销售明细.XLSX'), 'd2'), // 规则3 *.xlsx（大写扩展名）
    // 期望 04_报告
    write(path.join(src, '项目报告.pdf'), 'r1'),
    write(path.join(src, '报告-年度.txt'), 'r2'),
    // 期望 未分类
    write(path.join(src, '总结.txt'), 'u1'),
    write(path.join(src, 'Readme'), 'u2'), // 无扩展名且不含任何关键词
  ];
  const expectCategory = {
    '问卷_初稿.docx': '01_问卷',
    '新增材料.DOCX': '01_问卷',
    '问卷汇总.xlsx': '01_问卷',
    '访谈-张老师.pdf': '02_访谈',
    '访谈记录.TXT': '02_访谈',
    '数据汇总.xlsx': '03_数据',
    '销售明细.XLSX': '03_数据',
    '项目报告.pdf': '04_报告',
    '报告-年度.txt': '04_报告',
    '总结.txt': '未分类',
    'Readme': '未分类',
  };

  const r = await organizeFiles(inputs, { outDir, layout: 'custom', rules: RULES });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, true, 'dryRun 默认 true');
  assert.equal(r.layout, 'custom');
  assert.equal(r.plan.length, inputs.length);
  for (const input of inputs) {
    const baseName = path.basename(input);
    const p = r.plan.find((x) => x.from === input);
    assert.ok(p, `计划里应有 ${baseName}`);
    assert.equal(p.category, expectCategory[baseName], `${baseName} 应归入 ${expectCategory[baseName]}`);
    assert.equal(p.to, path.join(outDir, expectCategory[baseName], baseName), `${baseName} 目标路径`);
  }
  // dryRun：不动文件、不创建输出目录（包括任何分类子目录）
  for (const f of inputs) assert.ok(fs.existsSync(f), `dryRun 不得移动 ${f}`);
  assert.ok(!fs.existsSync(outDir), 'dryRun 不得创建输出目录');
  assert.deepEqual(r.outputs, []);
  assert.equal(r.failed, 0);
  assert.ok(r.items.every((it) => it.ok === true));
  assert.ok(r.items.find((it) => it.input === inputs[0]).output === r.plan[0].to);
});

test('custom：dryRun=false 实际移动（不删除）、组内重名与磁盘已有文件冲突均加 -2 序号不覆盖、内容不变', async () => {
  const base = tmp('g5-move');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  // 磁盘上已存在同名文件：不得覆盖
  const existing = write(path.join(outDir, '01_问卷', '问卷_初稿.docx'), 'existing-content');
  const q = write(path.join(src, '问卷_初稿.docx'), 'incoming-content');
  const i1 = write(path.join(src, 'a', '访谈-张老师.pdf'), 'interview-A');
  const i2 = write(path.join(src, 'b', '访谈-张老师.pdf'), 'interview-B'); // 与 i1 同名，分属不同源目录
  const d = write(path.join(src, '数据汇总.xlsx'), 'data');
  const rep = write(path.join(src, '项目报告.pdf'), 'report');
  const other = write(path.join(src, '杂项.txt'), 'misc');
  const inputs = [q, i1, i2, d, rep, other];

  const r = await organizeFiles(inputs, { outDir, layout: 'custom', rules: RULES, dryRun: false });
  assert.equal(r.ok, true);
  assert.equal(r.dryRun, false);
  assert.equal(r.layout, 'custom');
  assert.equal(r.failed, 0);
  const toOf = Object.fromEntries(r.plan.map((p) => [p.from, p.to]));
  // 磁盘已有 问卷_初稿.docx → 新文件落到 问卷_初稿-2.docx，已有文件保持原内容
  assert.equal(toOf[q], path.join(outDir, '01_问卷', '问卷_初稿-2.docx'));
  assert.equal(fs.readFileSync(existing, 'utf8'), 'existing-content', '已有文件不得被覆盖');
  assert.equal(fs.readFileSync(toOf[q], 'utf8'), 'incoming-content');
  // 两个同名访谈文件 → 张老师.pdf 与 张老师-2.pdf
  assert.equal(toOf[i1], path.join(outDir, '02_访谈', '访谈-张老师.pdf'));
  assert.equal(toOf[i2], path.join(outDir, '02_访谈', '访谈-张老师-2.pdf'));
  assert.equal(fs.readFileSync(toOf[i1], 'utf8'), 'interview-A');
  assert.equal(fs.readFileSync(toOf[i2], 'utf8'), 'interview-B');
  // 其余规则与未命中
  assert.equal(toOf[d], path.join(outDir, '03_数据', '数据汇总.xlsx'));
  assert.equal(toOf[rep], path.join(outDir, '04_报告', '项目报告.pdf'));
  assert.equal(toOf[other], path.join(outDir, '未分类', '杂项.txt'));
  assert.equal(fs.readFileSync(toOf[d], 'utf8'), 'data');
  assert.equal(fs.readFileSync(toOf[rep], 'utf8'), 'report');
  assert.equal(fs.readFileSync(toOf[other], 'utf8'), 'misc');
  // 源文件都已移走；输出文件都在；只移动不删除（文件总数守恒：6 个输入 → 6 个目标 + 1 个已有 = 7）
  for (const f of inputs) assert.ok(!fs.existsSync(f), `源文件应已移走 ${f}`);
  assert.equal(r.outputs.length, inputs.length);
  for (const o of r.outputs) assert.ok(fs.existsSync(o), `输出应存在 ${o}`);
  const outFiles = [];
  (function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p); else outFiles.push(p);
    }
  })(outDir);
  assert.equal(outFiles.length, inputs.length + 1, '移动不删除：原有 1 个 + 移入 6 个');
  assert.ok(r.items.every((it) => it.ok === true && fs.existsSync(it.output)));
});

test('custom：非法规则抛 UserError(INVALID_RULES) 且不创建目录；空行忽略、中英文冒号均可用', async () => {
  const base = tmp('g5-invalid');
  const src = path.join(base, 'src');
  const f = write(path.join(src, '问卷_初稿.docx'), 'x');
  const outDir = path.join(base, 'never-created');

  // 无冒号
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '01_问卷 问卷, *.docx' }),
    'INVALID_RULES',
  );
  // 目标文件夹为空（英文冒号 / 中文冒号）
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: ': 问卷' }),
    'INVALID_RULES',
  );
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '　：问卷' }), // 全角空格 + 中文冒号
    'INVALID_RULES',
  );
  // 没有匹配项（冒号后为空 / 只有逗号）
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '01_问卷:' }),
    'INVALID_RULES',
  );
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '01_问卷: , ,' }),
    'INVALID_RULES',
  );
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '01_问卷：，' }),
    'INVALID_RULES',
  );
  // 空 rules / 只有空行
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '' }),
    'INVALID_RULES',
  );
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom' }),
    'INVALID_RULES',
  );
  await rejectsCode(
    organizeFiles([f], { outDir, layout: 'custom', rules: '\n   \n\t\n' }),
    'INVALID_RULES',
  );
  // 非法规则不得创建输出目录、不得移动文件
  assert.ok(!fs.existsSync(outDir), '非法规则不得创建输出目录');
  assert.ok(fs.existsSync(f));

  // 空行忽略；中文冒号、中文逗号、纯空白行都能解析
  const ok = await organizeFiles([f], {
    outDir,
    layout: 'custom',
    rules: '\n  01_问卷：问卷，*.docx\n\n\t02_访谈: 访谈\n',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.plan[0].category, '01_问卷');
  assert.ok(!fs.existsSync(outDir), 'dryRun 仍不得创建输出目录');
});

test('custom：目标文件夹名经 safeName 清洗，同一文件夹名的多条规则合并；嵌套目标按多级目录处理', async () => {
  const base = tmp('g5-folder');
  const src = path.join(base, 'src');
  const outDir = path.join(base, 'out');
  const a = write(path.join(src, '问卷_一.docx'), 'a');
  const b = write(path.join(src, '名单.csv'), 'b');
  const c = write(path.join(src, '报告.md'), 'c');
  const e = write(path.join(src, '发票_12.pdf'), 'e');
  const rules = [
    '01_问卷: 问卷',
    '01_问卷: *.csv', // 与上一条同一文件夹 → 合并
    '02_报告?: 报告', // ? 非法字符 → safeName 清洗为 02_报告_
    '财务/2026-11/发票: 发票', // / 作为嵌套分隔符 → 多级目录
  ].join('\n');
  const r = await organizeFiles([a, b, c, e], { outDir, layout: 'custom', rules });
  const cat = Object.fromEntries(r.plan.map((p) => [p.from, p.category]));
  assert.equal(cat[a], '01_问卷');
  assert.equal(cat[b], '01_问卷', '同一文件夹名的两条规则合并');
  assert.equal(cat[c], '02_报告_', '? 被 safeName 清洗为 _');
  assert.equal(cat[e], '财务/2026-11/发票', '/ 作为嵌套分隔符');
  assert.equal(r.plan.find((p) => p.from === a).to, path.join(outDir, '01_问卷', '问卷_一.docx'));
  assert.equal(r.plan.find((p) => p.from === b).to, path.join(outDir, '01_问卷', '名单.csv'));
  assert.equal(r.plan.find((p) => p.from === c).to, path.join(outDir, '02_报告_', '报告.md'));
  assert.equal(r.plan.find((p) => p.from === e).to, path.join(outDir, '财务', '2026-11', '发票', '发票_12.pdf'));
});

test('layout 为 ext/date 时忽略 rules（非法规则也不报错），旧行为不回归', async () => {
  const base = tmp('g5-legacy');
  const outDir = path.join(base, 'out');
  const f = write(path.join(base, 'src', 'note.txt'), 'note');
  const outExt = path.join(base, 'out-ext');
  const outDate = path.join(base, 'out-date');
  const outExtMove = path.join(base, 'out-ext-move');
  const outDateMove = path.join(base, 'out-date-move');
  const t = new Date(2024, 10, 30, 23, 30, 0); // 2024-11-30 本地 → 2024/2024-11
  fs.utimesSync(f, t, t);
  const badRules = '这不是合法规则（无冒号）\n: 空目标';

  // ext：即使 rules 非法也被忽略
  const rExt = await organizeFiles([f], { outDir: outExt, layout: 'ext', rules: badRules });
  assert.equal(rExt.ok, true);
  assert.equal(rExt.dryRun, true);
  assert.equal(rExt.layout, 'ext');
  assert.deepEqual(rExt.plan, [{ from: f, to: path.join(outExt, 'txt', 'note.txt'), category: 'txt' }]);
  assert.ok(!fs.existsSync(outExt));

  // date：即使 rules 非法也被忽略
  const rDate = await organizeFiles([f], { outDir: outDate, layout: 'date', rules: badRules });
  assert.equal(rDate.ok, true);
  assert.equal(rDate.layout, 'date');
  assert.deepEqual(rDate.plan, [{ from: f, to: path.join(outDate, '2024', '2024-11', 'note.txt'), category: '2024/2024-11' }]);
  assert.ok(!fs.existsSync(outDate));

  // ext 实际移动旧行为不变
  const rExtMove = await organizeFiles([f], { outDir: outExtMove, layout: 'ext', dryRun: false, rules: badRules });
  assert.equal(rExtMove.ok, true);
  assert.equal(fs.readFileSync(path.join(outExtMove, 'txt', 'note.txt'), 'utf8'), 'note');
  assert.ok(!fs.existsSync(f));

  // date 实际移动旧行为不变
  const f2 = write(path.join(base, 'src', 'two.txt'), 'two');
  fs.utimesSync(f2, t, t);
  const rDateMove = await organizeFiles([f2], { outDir: outDateMove, layout: 'date', dryRun: false, rules: badRules });
  assert.equal(rDateMove.ok, true);
  assert.equal(fs.readFileSync(path.join(outDateMove, '2024', '2024-11', 'two.txt'), 'utf8'), 'two');
  assert.ok(!fs.existsSync(f2));
});
