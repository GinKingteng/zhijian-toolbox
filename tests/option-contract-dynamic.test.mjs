// 选项契约动态门禁（2026-12-31 新增）：
// 1) normalizeOptions 对全部 60 个工具 / 全部目录选项做动态往返（number/switch/select/text 哨兵值 + 夹值/字符串归一）；
// 2) 核心行为探针：用 os.tmpdir 合成最小样本，验证关键选项“改值会改变实际输出或产生明确错误”。
// 运行：cd zhijian && "$DSH_NODE_EXECUTABLE" --test --test-timeout=120000 tests/option-contract-dynamic.test.mjs
// 夹具全部在 os.tmpdir 下，测试结束清理；不写正式数据/配置，不启动 Electron。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import ExcelJS from 'exceljs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { TOOLS, TOOL_COUNT, defaultOptions } from '../src/core/tool-catalog.mjs';
import { normalizeOptions } from '../src/core/run-utils.mjs';
import { mergeTables } from '../src/core/table-merge.mjs';
import { batchRenameFiles, resizeImages, watermarkImages } from '../src/core/media-extra.mjs';
import { organizeFiles, findDuplicates } from '../src/core/file-more.mjs';
import { compressImages, convertImages, imagesToPdf } from '../src/core/image-tools.mjs';
import { mergePdfs, splitPdf, pdfToImages } from '../src/core/pdf-tools.mjs';
import { encryptPdf, extractPdfText } from '../src/core/pdf-extra.mjs';
import { extractFieldsFromText } from '../src/core/ocr-extract.mjs';
import { verifyFiles, tidyTexts } from '../src/core/file-tools.mjs';
import { qrCode } from '../src/core/image-extras.mjs';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zhijian-option-dynamic-'));
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
function tmpDir(name) {
  seq += 1;
  const dir = path.join(ROOT, `${String(seq).padStart(2, '0')}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function rejectsCode(promise, expected) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'UserError', `期望 UserError，实际：${err && err.stack}`);
    if (Array.isArray(expected)) {
      assert.ok(expected.includes(err.code), `期望错误码 ${expected.join('/')}，实际 ${err.code}（${err.message}）`);
    } else {
      assert.equal(err.code, expected, `期望错误码 ${expected}，实际 ${err.code}（${err.message}）`);
    }
    return true;
  });
}

async function writeXlsx(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  for (const r of rows) ws.addRow(r);
  await wb.xlsx.writeFile(file);
  return file;
}

async function readXlsxRows(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  const ws = wb.worksheets[0];
  assert.ok(ws, `工作簿里缺工作表：${file}`);
  const rows = [];
  for (let r = 1; r <= ws.rowCount; r += 1) {
    const row = [];
    for (let c = 1; c <= ws.columnCount; c += 1) {
      const v = ws.getRow(r).getCell(c).value;
      row.push(v === null || v === undefined ? '' : v);
    }
    rows.push(row);
  }
  return rows;
}

async function makeTextPdf(file, texts, { width = 300, height = 200 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const t of texts) {
    const page = doc.addPage([width, height]);
    page.drawText(t, { x: 20, y: Math.max(20, height - 60), size: 14, font });
  }
  await fsp.writeFile(file, await doc.save());
  return file;
}

/** 用 pdfjs 读回输出 PDF 的顶层大纲条目（验证书签实际写进了文件，而不只看返回值）。 */
async function outlineTop(file) {
  const bytes = await fsp.readFile(file);
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), verbosity: 0, useWorkerFetch: false,
    isEvalSupported: false, useSystemFonts: false, disableFontFace: true,
  });
  const pdf = await task.promise;
  try {
    const outline = (await pdf.getOutline()) || [];
    const out = [];
    for (const it of outline) {
      let page = 0;
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (Array.isArray(dest) && dest.length) {
          page = typeof dest[0] === 'number' ? dest[0] + 1 : (await pdf.getPageIndex(dest[0])) + 1;
        }
      } catch { page = 0; }
      out.push({ title: it.title, page });
    }
    return out;
  } finally {
    await task.destroy();
  }
}

// ───────────────────────── 1. normalizeOptions 动态往返 ─────────────────────────

/** 按目录类型给一个“合法且非默认”的哨兵值；无法构造时直接报错，避免静默跳过选项。 */
function sentinelFor(opt) {
  if (opt.type === 'number') {
    const def = Number(opt.default);
    const min = Number.isFinite(opt.min) ? opt.min : undefined;
    const max = Number.isFinite(opt.max) ? opt.max : undefined;
    const candidates = [];
    if (min !== undefined) candidates.push(min);
    if (max !== undefined) candidates.push(max);
    candidates.push(Number.isFinite(def) ? def + 1 : 1, Number.isFinite(def) ? def - 1 : 0);
    for (const c of candidates) {
      if (!Number.isFinite(c)) continue;
      if (c === def) continue;
      if (min !== undefined && c < min) continue;
      if (max !== undefined && c > max) continue;
      return c;
    }
    throw new Error(`无法为 ${opt.key} 构造非默认 number 哨兵（default=${opt.default}, min=${opt.min}, max=${opt.max}）`);
  }
  if (opt.type === 'switch') return !(opt.default === true || opt.default === 'true' || opt.default === 1);
  if (opt.type === 'select') {
    const choice = (opt.choices || []).find((c) => c.value !== opt.default);
    if (!choice) throw new Error(`select ${opt.key} 没有非默认 choice（default=${opt.default}）`);
    return choice.value;
  }
  // text / textarea：非空字符串，且不等于默认值
  const def = opt.default === undefined || opt.default === null ? '' : String(opt.default);
  let s = 'sentinel-值-123';
  if (s === def) s = `${s}-x`;
  return s;
}

test('normalizeOptions 动态往返：全部工具 / 全部目录选项（哨兵保留 + 类型归一 + 夹值）', () => {
  assert.equal(TOOL_COUNT, 60, '工具总数应为 60');
  let checked = 0;
  for (const tool of TOOLS) {
    assert.deepEqual(normalizeOptions(tool.id, {}), defaultOptions(tool), `${tool.id}：空输入应回填目录默认值`);
    const defs = defaultOptions(tool);
    for (const opt of tool.options || []) {
      const sentinel = sentinelFor(opt);
      const normalized = normalizeOptions(tool.id, { [opt.key]: sentinel });
      assert.deepEqual(
        normalized[opt.key],
        sentinel,
        `${tool.id}.${opt.key}（${opt.type}）：非默认哨兵应原样保留`,
      );
      // 同一工具的其它选项不受影响，仍是各自默认值
      for (const other of tool.options || []) {
        if (other.key === opt.key) continue;
        assert.deepEqual(normalized[other.key], defs[other.key], `${tool.id}.${other.key} 不应被 ${opt.key} 影响`);
      }

      if (opt.type === 'number') {
        assert.ok(sentinel >= opt.min && sentinel <= opt.max, `${tool.id}.${opt.key} 哨兵应在 [${opt.min}, ${opt.max}] 内`);
        assert.notEqual(sentinel, opt.default, `${tool.id}.${opt.key} 哨兵不应等于默认值`);
        const fromString = normalizeOptions(tool.id, { [opt.key]: String(sentinel) })[opt.key];
        assert.equal(typeof fromString, 'number', `${tool.id}.${opt.key}：数字字符串应归一为 number`);
        assert.equal(fromString, sentinel, `${tool.id}.${opt.key}：数字字符串应保留数值`);
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: opt.min - 1000 })[opt.key],
          opt.min,
          `${tool.id}.${opt.key}：低于 min 应夹到 min`,
        );
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: opt.max + 1000 })[opt.key],
          opt.max,
          `${tool.id}.${opt.key}：高于 max 应夹到 max`,
        );
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: 'not-a-number' })[opt.key],
          opt.default,
          `${tool.id}.${opt.key}：非法数字应回退默认值`,
        );
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: null })[opt.key],
          opt.default,
          `${tool.id}.${opt.key}：null 应回退默认值`,
        );
      } else if (opt.type === 'switch') {
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: sentinel ? 'true' : 'false' })[opt.key],
          sentinel,
          `${tool.id}.${opt.key}：字符串 true/false 应归一为布尔哨兵`,
        );
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: sentinel ? 'yes' : 'no' })[opt.key],
          sentinel,
          `${tool.id}.${opt.key}：字符串 yes/no 应归一为布尔哨兵`,
        );
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: null })[opt.key],
          opt.default,
          `${tool.id}.${opt.key}：null 应回退默认值`,
        );
      } else {
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: null })[opt.key],
          opt.default,
          `${tool.id}.${opt.key}：null 应回退默认值`,
        );
        assert.equal(
          normalizeOptions(tool.id, { [opt.key]: undefined })[opt.key],
          opt.default,
          `${tool.id}.${opt.key}：undefined 应回退默认值`,
        );
      }
      checked += 1;
    }
  }
  const catalogCount = TOOLS.reduce((n, t) => n + (t.options || []).length, 0);
  assert.equal(checked, catalogCount, '应逐个覆盖全部目录选项');
  assert.ok(checked >= 253, `目录选项数量异常偏少：${checked}`);
});

test('normalizeOptions 动态往返：未知工具明确报 BAD_TOOL（不静默返回）', () => {
  assert.throws(
    () => normalizeOptions('__no_such_tool__', {}),
    (err) => err && err.code === 'BAD_TOOL',
  );
});

// ───────────────────────── 2. 核心行为探针 ─────────────────────────

test('行为探针 table-merge.skipRows：xlsx 跳过标题行后表头/数据发生变化', async () => {
  const dir = tmpDir('tm-skip');
  const src = await writeXlsx(path.join(dir, 'src.xlsx'), [
    ['2026年成绩汇总表'],
    ['学号', '姓名', '分数'],
    ['0301', '张三', 95],
    ['0302', '李四', 88],
  ]);
  const r0 = await mergeTables([src], { outDir: tmpDir('tm-skip-0'), action: 'append' });
  const r1 = await mergeTables([src], { outDir: tmpDir('tm-skip-1'), action: 'append', skipRows: 1 });
  const rows0 = await readXlsxRows(r0.output);
  const rows1 = await readXlsxRows(r1.output);
  assert.notDeepEqual(rows0, rows1, 'skipRows 应改变输出表格内容');
  assert.equal(rows0[0][0], '2026年成绩汇总表', 'skipRows=0 时首行标题被当作表头');
  assert.deepEqual(rows1[0], ['学号', '姓名', '分数'], 'skipRows=1 后第二行成为表头');
  assert.deepEqual(rows1[1], ['0301', '张三', 95], '数据行随表头正确前移且前导零保留');
  assert.deepEqual(rows1[2], ['0302', '李四', 88]);
  assert.ok((r1.notes || []).some((n) => n.includes('skipRows')), '应说明跳过了标题行');
  await rejectsCode(
    mergeTables([src], { outDir: tmpDir('tm-skip-bad'), action: 'append', skipRows: -1 }),
    'INVALID_SKIP_ROWS',
  );
});

test('行为探针 table-merge.maskMode：不同脱敏方式改变输出单元格', async () => {
  const dir = tmpDir('tm-mask');
  const src = await writeXlsx(path.join(dir, 'src.xlsx'), [['姓名', '电话'], ['张三', '13812341234']]);
  const rPhone = await mergeTables([src], { outDir: tmpDir('tm-mask-phone'), action: 'mask', maskColumns: '电话', maskMode: 'phone' });
  const rFull = await mergeTables([src], { outDir: tmpDir('tm-mask-full'), action: 'mask', maskColumns: '电话', maskMode: 'full' });
  const rowsPhone = await readXlsxRows(rPhone.output);
  const rowsFull = await readXlsxRows(rFull.output);
  assert.equal(rowsPhone[1][1], '138****1234', 'phone 模式保留前后段');
  assert.equal(rowsFull[1][1], '***', 'full 模式整格替换');
  assert.notEqual(rowsPhone[1][1], rowsFull[1][1], 'maskMode 应改变输出');
  assert.equal(rowsPhone[1][0], '张三', '未选中的列不变');
  assert.equal(rowsFull[1][0], '张三');
  await rejectsCode(
    mergeTables([src], { outDir: tmpDir('tm-mask-bad'), action: 'mask', maskColumns: '电话', maskMode: 'blur' }),
    'INVALID_MASK_MODE',
  );
});

test('行为探针 batch-rename.inPlace：默认复制保留源文件 vs 原地改名', async () => {
  const dir = tmpDir('rename-inplace');
  const copySrc = write(path.join(dir, 'copy', 'a.txt'), 'hello');
  const copyOut = path.join(dir, 'copy-out');
  const rCopy = await batchRenameFiles([copySrc], { outDir: copyOut, pattern: '{name}_copy' });
  assert.equal(rCopy.mode, 'copy');
  assert.equal(rCopy.copied, 1);
  assert.equal(rCopy.renamed, 0);
  assert.ok(fs.existsSync(copySrc), '非原地模式保留源文件');
  assert.equal(fs.readFileSync(path.join(copyOut, 'a_copy.txt'), 'utf8'), 'hello');

  const inSrc = write(path.join(dir, 'inplace', 'b.txt'), 'world');
  const rIn = await batchRenameFiles([inSrc], { inPlace: true, pattern: '{name}_in' });
  assert.equal(rIn.mode, 'in-place');
  assert.equal(rIn.renamed, 1);
  assert.equal(rIn.copied, 0);
  assert.ok(!fs.existsSync(inSrc), 'inPlace 后旧名不存在（真实改名）');
  const renamed = path.join(path.dirname(inSrc), 'b_in.txt');
  assert.ok(fs.existsSync(renamed), 'inPlace 后新名文件存在');
  assert.equal(fs.readFileSync(renamed, 'utf8'), 'world');
});

test('行为探针 batch-rename.conflictPolicy：skip 保留既有目标，suffix 追加序号且不覆盖', async () => {
  const dir = tmpDir('rename-conflict');
  const src = write(path.join(dir, 'x.txt'), 'NEW');
  const outSkip = path.join(dir, 'out-skip');
  const outSuffix = path.join(dir, 'out-suffix');
  write(path.join(outSkip, 'same.txt'), 'OLD');
  write(path.join(outSuffix, 'same.txt'), 'OLD');

  const skip = await batchRenameFiles([src], { outDir: outSkip, pattern: 'same', conflictPolicy: 'skip' });
  assert.equal(skip.copied, 0);
  assert.equal(skip.skipped, 1);
  assert.equal(fs.readFileSync(path.join(outSkip, 'same.txt'), 'utf8'), 'OLD', 'skip 不覆盖既有文件');
  assert.ok(!fs.existsSync(path.join(outSkip, 'same-2.txt')), 'skip 不产生新文件');

  const suffix = await batchRenameFiles([src], { outDir: outSuffix, pattern: 'same', conflictPolicy: 'suffix' });
  assert.equal(suffix.copied, 1);
  assert.equal(fs.readFileSync(path.join(outSuffix, 'same.txt'), 'utf8'), 'OLD', '既有文件仍不被覆盖');
  assert.equal(fs.readFileSync(path.join(outSuffix, 'same-2.txt'), 'utf8'), 'NEW', 'suffix 模式下新文件带 -2');

  await rejectsCode(
    batchRenameFiles([src], { outDir: outSkip, pattern: 'same', conflictPolicy: 'overwrite' }),
    'INVALID_CONFLICT_POLICY',
  );
});

test('行为探针 batch-rename.cleanSpaces：清理空格改变输出文件名', async () => {
  const dir = tmpDir('rename-spaces');
  const src = write(path.join(dir, 'My File.txt'), 'x');
  const keep = await batchRenameFiles([src], { outDir: tmpDir('rename-spaces-keep'), pattern: '{name}_1' });
  const clean = await batchRenameFiles([src], {
    outDir: tmpDir('rename-spaces-clean'), pattern: '{name}_1', cleanSpaces: true,
  });
  assert.equal(path.basename(keep.items[0].output), 'My File_1.txt');
  assert.equal(path.basename(clean.items[0].output), 'MyFile_1.txt');
  assert.notEqual(path.basename(keep.items[0].output), path.basename(clean.items[0].output));
});

test('行为探针 file-organize.dryRun：true 只预览不动文件，false 实际移动', async () => {
  const dir = tmpDir('organize-dry');
  const src = write(path.join(dir, 'in', 'note.txt'), 'hello');
  const outDry = path.join(dir, 'out-dry');
  const dry = await organizeFiles([src], { outDir: outDry, layout: 'ext', dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.deepEqual(dry.outputs, [], 'dryRun 不产生已移动输出');
  assert.equal(dry.plan.length, 1);
  assert.ok(fs.existsSync(src), 'dryRun 不移动源文件');
  assert.ok(!fs.existsSync(outDry), 'dryRun 不创建输出目录');

  const outMove = path.join(dir, 'out-move');
  const moved = await organizeFiles([src], { outDir: outMove, layout: 'ext', dryRun: false });
  assert.equal(moved.dryRun, false);
  assert.equal(moved.outputs.length, 1);
  assert.ok(!fs.existsSync(src), 'dryRun=false 后源文件被移走');
  const target = path.join(outMove, 'txt', 'note.txt');
  assert.ok(fs.existsSync(target), '文件已移动到按扩展名分类的目录');
  assert.equal(fs.readFileSync(target, 'utf8'), 'hello');
});

test('行为探针 file-organize.layout + rules：ext 与 custom 规则产生不同归类结果', async () => {
  const dir = tmpDir('organize-layout');
  const f1 = write(path.join(dir, 'in', '问卷_新生.docx'), 'a');
  const f2 = write(path.join(dir, 'in', 'data.bin'), 'b');
  const ext = await organizeFiles([f1, f2], { outDir: path.join(dir, 'out-ext'), layout: 'ext', dryRun: true });
  const custom = await organizeFiles([f1, f2], {
    outDir: path.join(dir, 'out-custom'),
    layout: 'custom',
    rules: '01_问卷: 问卷, *.docx\n02_数据: *.bin',
    dryRun: true,
  });
  const cats = (r) => r.plan.map((p) => p.category);
  assert.deepEqual(cats(ext), ['docx', 'bin']);
  assert.deepEqual(cats(custom), ['01_问卷', '02_数据']);
  assert.notDeepEqual(cats(ext), cats(custom), 'layout 改变归类目标');
  assert.ok(custom.plan[0].to.includes(path.join('01_问卷', '问卷_新生.docx')), '自定义文件夹进入计划落点');
  await rejectsCode(
    organizeFiles([f1], { outDir: path.join(dir, 'out-bad'), layout: 'bogus', dryRun: true }),
    'INVALID_LAYOUT',
  );
});

test('行为探针 file-duplicates.action：report 不移动；move 移动多余副本；similar+move 被禁止', async () => {
  const dir = tmpDir('dups-action');
  const a = write(path.join(dir, 'in', 'a.txt'), 'same-content');
  const b = write(path.join(dir, 'in', 'b.txt'), 'same-content');
  const c = write(path.join(dir, 'in', 'c.txt'), 'other-content');

  const report = await findDuplicates([a, b, c], { outDir: path.join(dir, 'report-out'), action: 'report' });
  assert.equal(report.action, 'report');
  assert.equal(report.movedCount, 0);
  assert.equal(report.groups.length, 1);
  assert.ok(fs.existsSync(a) && fs.existsSync(b) && fs.existsSync(c), 'report 不移动任何文件');
  assert.ok(fs.existsSync(report.report), 'report 生成报告文件');
  assert.ok(!fs.existsSync(path.join(dir, 'move-dir')), 'report 不创建 moveDir');

  const moveDir = path.join(dir, 'move-dir');
  const move = await findDuplicates([a, b, c], { outDir: path.join(dir, 'move-out'), action: 'move', moveDir });
  assert.equal(move.action, 'move');
  assert.equal(move.movedCount, 1);
  assert.equal(move.moved[0].from, b, '默认 keepBy=first 保留输入顺序第一个 a，移动 b');
  assert.ok(fs.existsSync(a), '保留件仍留在原处');
  assert.ok(!fs.existsSync(b), '多余副本已离开原目录');
  assert.ok(fs.existsSync(move.moved[0].to), '多余副本已到 moveDir');
  assert.ok(fs.existsSync(c), '非重复文件不动');

  // 近似图片只允许报告，不允许自动移动：相似图 + move 必须报错且不动文件
  const img1 = path.join(dir, 'img1.png');
  const img2 = path.join(dir, 'img2.png');
  await sharp({ create: { width: 32, height: 32, channels: 3, background: '#ff0000' } }).png().toFile(img1);
  fs.copyFileSync(img1, img2);
  await rejectsCode(
    findDuplicates([img1, img2], {
      outDir: path.join(dir, 'similar-out'),
      action: 'move',
      moveDir: path.join(dir, 'similar-move'),
      match: 'similar',
    }),
    'SIMILAR_MOVE_NOT_ALLOWED',
  );
  assert.ok(fs.existsSync(img1) && fs.existsSync(img2), '被拒绝的 similar+move 不移动文件');
  await rejectsCode(
    findDuplicates([a], { outDir: path.join(dir, 'move-out2'), action: 'move' }),
    'MOVE_DIR_REQUIRED',
  );
});

test('行为探针 file-duplicates.keepBy：first / newest / oldest 改变保留件', async () => {
  const dir = tmpDir('dups-keepby');
  const older = write(path.join(dir, 'older.txt'), 'dupduplicate');
  const newer = write(path.join(dir, 'newer.txt'), 'dupduplicate');
  const t1 = new Date('2026-01-01T00:00:00Z');
  const t2 = new Date('2026-06-01T00:00:00Z');
  fs.utimesSync(older, t1, t1);
  fs.utimesSync(newer, t2, t2);
  const rFirst = await findDuplicates([older, newer], { outDir: tmpDir('dups-keepby-1'), keepBy: 'first' });
  const rNewest = await findDuplicates([older, newer], { outDir: tmpDir('dups-keepby-2'), keepBy: 'newest' });
  const rOldest = await findDuplicates([older, newer], { outDir: tmpDir('dups-keepby-3'), keepBy: 'oldest' });
  assert.equal(rFirst.groups[0].keep, older, 'first 保留输入顺序第一个');
  assert.equal(rNewest.groups[0].keep, newer, 'newest 保留 mtime 最新');
  assert.equal(rOldest.groups[0].keep, older, 'oldest 保留 mtime 最早');
  assert.notEqual(rFirst.groups[0].keep, rNewest.groups[0].keep, 'keepBy 改变保留件');
  await rejectsCode(
    findDuplicates([older, newer], { outDir: tmpDir('dups-keepby-4'), keepBy: 'random' }),
    'INVALID_KEEP_BY',
  );
});

test('行为探针 image-resize.width：输出像素尺寸随 width 改变', async () => {
  const dir = tmpDir('img-resize');
  const src = path.join(dir, 'in.png');
  await sharp({ create: { width: 200, height: 100, channels: 3, background: '#336699' } }).png().toFile(src);
  const r1 = await resizeImages([src], { outDir: tmpDir('img-resize-1'), width: 50, mode: 'fit' });
  const r2 = await resizeImages([src], { outDir: tmpDir('img-resize-2'), width: 120, mode: 'fit' });
  assert.equal(r1.items[0].ok, true);
  assert.equal(r2.items[0].ok, true);
  const m1 = await sharp(r1.items[0].output).metadata();
  const m2 = await sharp(r2.items[0].output).metadata();
  assert.deepEqual([m1.width, m1.height], [50, 25]);
  assert.deepEqual([m2.width, m2.height], [120, 60]);
  assert.notDeepEqual([m1.width, m1.height], [m2.width, m2.height]);
});

test('行为探针 image-convert.format：输出格式/扩展名随 format 改变', async () => {
  const dir = tmpDir('img-convert');
  const src = path.join(dir, 'in.png');
  await sharp({ create: { width: 40, height: 30, channels: 3, background: '#cc3300' } }).png().toFile(src);
  const rJpeg = await convertImages([src], { outDir: tmpDir('img-convert-jpeg'), format: 'jpeg' });
  const rWebp = await convertImages([src], { outDir: tmpDir('img-convert-webp'), format: 'webp' });
  const jOut = rJpeg.items[0].output;
  const wOut = rWebp.items[0].output;
  assert.ok(/\.(jpg|jpeg)$/i.test(jOut), `JPEG 输出扩展名异常：${jOut}`);
  assert.ok(/\.webp$/i.test(wOut), `WebP 输出扩展名异常：${wOut}`);
  assert.equal((await sharp(jOut).metadata()).format, 'jpeg');
  assert.equal((await sharp(wOut).metadata()).format, 'webp');
  await rejectsCode(
    convertImages([src], { outDir: tmpDir('img-convert-bad'), format: 'bmp' }),
    'INVALID_FORMAT',
  );
});

test('行为探针 image-compress.qualityMode + preset：缺目标大小仅画质模式可用，preset 改变输出大小', async () => {
  const dir = tmpDir('img-compress');
  const src = path.join(dir, 'noise.jpg');
  await sharp({ create: { width: 240, height: 180, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 50 } } })
    .jpeg({ quality: 92 }).toFile(src);
  // 目标模式（qualityMode 默认 false）未给 targetBytes → 明确报错
  await rejectsCode(compressImages([src], { outDir: tmpDir('img-compress-target') }), 'INVALID_TARGET');
  const small = await compressImages([src], { outDir: tmpDir('img-compress-small'), qualityMode: true, preset: 'small' });
  const max = await compressImages([src], { outDir: tmpDir('img-compress-max'), qualityMode: true, preset: 'max' });
  assert.equal(small.items[0].mode, 'quality');
  assert.equal(max.items[0].mode, 'quality');
  assert.equal(small.items[0].preset, 'small');
  assert.equal(max.items[0].preset, 'max');
  assert.ok(fs.existsSync(small.items[0].output) && fs.existsSync(max.items[0].output));
  assert.ok(
    small.items[0].newBytes < max.items[0].newBytes,
    `preset 应改变输出大小：small=${small.items[0].newBytes}, max=${max.items[0].newBytes}`,
  );
  await rejectsCode(
    compressImages([src], { outDir: tmpDir('img-compress-bad'), qualityMode: true, platform: 'bogus' }),
    'INVALID_PLATFORM',
  );
});

test('行为探针 image-watermark.position：不同水印位置产生不同输出像素', async () => {
  const dir = tmpDir('img-watermark');
  const src = path.join(dir, 'base.png');
  await sharp({ create: { width: 240, height: 120, channels: 3, background: '#ffffff' } }).png().toFile(src);
  const common = { text: 'WM', format: 'png', opacity: 1, fontSize: 24, color: '#ff0000' };
  const br = await watermarkImages([src], { ...common, position: 'bottom-right', outDir: tmpDir('wm-br') });
  const tl = await watermarkImages([src], { ...common, position: 'top-left', outDir: tmpDir('wm-tl') });
  assert.equal(br.items[0].ok, true);
  assert.equal(tl.items[0].ok, true);
  assert.notEqual(sha(br.items[0].output), sha(tl.items[0].output), '不同位置应输出不同文件');
  const rawBr = await sharp(br.items[0].output).raw().toBuffer();
  const rawTl = await sharp(tl.items[0].output).raw().toBuffer();
  assert.equal(rawBr.length, rawTl.length);
  assert.notEqual(Buffer.compare(rawBr, rawTl), 0, '不同水印位置应产生不同像素');
});

test('行为探针 pdf-merge.addBookmarks：书签开关改变输出 PDF 大纲', async () => {
  const dir = tmpDir('pdf-merge');
  const a = await makeTextPdf(path.join(dir, 'a.pdf'), ['A1']);
  const b = await makeTextPdf(path.join(dir, 'b.pdf'), ['B1']);
  const withBm = await mergePdfs([a, b], { outDir: tmpDir('pdf-merge-with'), filename: 'with' });
  const noBm = await mergePdfs([a, b], {
    outDir: tmpDir('pdf-merge-without'),
    filename: 'without',
    addBookmarks: false,
    keepSourceBookmarks: false,
  });
  assert.equal(withBm.addBookmarks, true);
  assert.equal(withBm.bookmarks, 2);
  assert.equal(noBm.bookmarks, 0);
  assert.deepEqual((await outlineTop(withBm.output)).map((x) => x.title), ['a', 'b']);
  assert.deepEqual(await outlineTop(noBm.output), [], '关闭书签后输出 PDF 应无大纲');
});

test('行为探针 pdf-encrypt.userPassword：密码改变加密 PDF 的可打开性与提取结果', async () => {
  const dir = tmpDir('pdf-encrypt');
  const src = await makeTextPdf(path.join(dir, 'plain.pdf'), ['Open sesame 42']);
  const enc = await encryptPdf(src, { outDir: tmpDir('pdf-encrypt-out'), userPassword: 'open-sesame-123' });
  assert.equal(enc.encrypted, true);
  assert.equal(enc.hasUserPassword, true);
  const encFile = enc.output;
  await rejectsCode(extractPdfText(encFile, { outDir: tmpDir('pdf-open-none') }), ['ENCRYPTED_PDF', 'BAD_PASSWORD']);
  await rejectsCode(
    extractPdfText(encFile, { outDir: tmpDir('pdf-open-wrong'), password: 'wrong-password' }),
    'BAD_PASSWORD',
  );
  const ok = await extractPdfText(encFile, { outDir: tmpDir('pdf-open-ok'), password: 'open-sesame-123' });
  assert.ok(fs.readFileSync(ok.output, 'utf8').includes('Open sesame 42'), '正确密码应能提取原文');
  const plain = await extractPdfText(src, { outDir: tmpDir('pdf-open-plain') });
  assert.ok(fs.readFileSync(plain.output, 'utf8').includes('Open sesame 42'));
  await rejectsCode(encryptPdf(src, { outDir: tmpDir('pdf-encrypt-none') }), 'PASSWORD_REQUIRED');
});

test('行为探针 pdf-split.mode：each 与 every 产生不同分片数与每片页数', async () => {
  const dir = tmpDir('pdf-split');
  const src = await makeTextPdf(path.join(dir, 'three.pdf'), ['P1', 'P2', 'P3']);
  const each = await splitPdf(src, { outDir: tmpDir('pdf-split-each'), mode: 'each' });
  const every = await splitPdf(src, { outDir: tmpDir('pdf-split-every'), mode: 'every', every: 2 });
  assert.equal(each.mode, 'each');
  assert.equal(each.files.length, 3);
  assert.deepEqual(each.files.map((f) => f.pages), [1, 1, 1]);
  assert.equal(every.mode, 'every');
  assert.equal(every.files.length, 2);
  assert.deepEqual(every.files.map((f) => f.pages), [2, 1]);
  for (const f of [...each.files, ...every.files]) assert.ok(fs.existsSync(f.output), `分片应存在：${f.output}`);
});

test('行为探针 pdf-to-images.dpi：输出图片像素尺寸随 dpi 改变', async () => {
  const dir = tmpDir('pdf2img');
  const src = await makeTextPdf(path.join(dir, 'page.pdf'), ['DPI test'], { width: 200, height: 100 });
  const r72 = await pdfToImages(src, { outDir: tmpDir('pdf2img-72'), format: 'png', dpi: 72 });
  const r144 = await pdfToImages(src, { outDir: tmpDir('pdf2img-144'), format: 'png', dpi: 144 });
  assert.equal(r72.dpi, 72);
  assert.equal(r144.dpi, 144);
  const m72 = await sharp(r72.images[0].output).metadata();
  const m144 = await sharp(r144.images[0].output).metadata();
  assert.deepEqual([m72.width, m72.height], [200, 100]);
  assert.deepEqual([m144.width, m144.height], [400, 200]);
  assert.notDeepEqual([m72.width, m72.height], [m144.width, m144.height]);
});

test('行为探针 ocr-extract.types：抽取字段列表改变输出列与值（纯函数，不依赖本机 OCR）', () => {
  const text = '订单号：A123456789\n运单号：SF12345678\n金额：¥1,234.50\n发票号码：87654321';
  const f1 = extractFieldsFromText(text, '订单号,金额');
  const f2 = extractFieldsFromText(text, '运单号,发票号码');
  assert.deepEqual(Object.keys(f1), ['订单号', '金额']);
  assert.deepEqual(Object.keys(f2), ['运单号', '发票号码']);
  assert.equal(f1['订单号'], 'A123456789');
  assert.equal(f1['金额'], '1234.50');
  assert.equal(f2['运单号'], 'SF12345678');
  assert.equal(f2['发票号码'], '87654321');
  assert.notDeepEqual(Object.keys(f1), Object.keys(f2), 'types 应改变抽取结果列');
  assert.throws(
    () => extractFieldsFromText(text, '订单号,不存在类型'),
    (err) => err && err.code === 'INVALID_TYPES',
  );
});

test('行为探针 file-checksum.algo + report：算法改变哈希值/长度，report 开关改变报告输出', async () => {
  const dir = tmpDir('checksum');
  const src = write(path.join(dir, 'hello.txt'), 'abc');
  const r256 = await verifyFiles([src], { outDir: tmpDir('checksum-256'), algo: 'sha256' });
  const rMd5 = await verifyFiles([src], { outDir: tmpDir('checksum-md5'), algo: 'md5', report: false });
  const expect256 = crypto.createHash('sha256').update('abc').digest('hex');
  const expectMd5 = crypto.createHash('md5').update('abc').digest('hex');
  assert.equal(r256.items[0].hash, expect256);
  assert.equal(r256.items[0].hash.length, 64);
  assert.equal(rMd5.items[0].hash, expectMd5);
  assert.equal(rMd5.items[0].hash.length, 32);
  assert.notEqual(r256.items[0].hash, rMd5.items[0].hash, 'algo 应改变校验值');
  assert.ok(fs.existsSync(r256.output), '默认 report=true 写校验报告');
  assert.equal(rMd5.output || '', '', 'report=false 不写校验报告');
  await rejectsCode(
    verifyFiles([src], { outDir: tmpDir('checksum-bad'), algo: 'sha999' }),
    'INVALID_ALGO',
  );
});

test('行为探针 text-tidy.case：大小写选项改变输出文本', async () => {
  const dir = tmpDir('tidy-case');
  const src = write(path.join(dir, 'in.txt'), 'Hello World\nSecond Line\n');
  const upper = await tidyTexts([src], { outDir: tmpDir('tidy-upper'), case: 'upper' });
  const lower = await tidyTexts([src], { outDir: tmpDir('tidy-lower'), case: 'lower' });
  const upText = fs.readFileSync(upper.items[0].output, 'utf8');
  const lowText = fs.readFileSync(lower.items[0].output, 'utf8');
  assert.equal(upText.trim(), 'HELLO WORLD\nSECOND LINE');
  assert.equal(lowText.trim(), 'hello world\nsecond line');
  assert.notEqual(upText, lowText);
  await rejectsCode(tidyTexts([src], { outDir: tmpDir('tidy-bad'), case: 'camel' }), 'INVALID_CASE');
});

test('行为探针 qr-code.size：输出二维码图片尺寸随 size 改变', async () => {
  const dir = tmpDir('qr');
  const r64 = await qrCode([], { outDir: tmpDir('qr-64'), action: 'generate', text: 'hello-option', size: 64 });
  const r128 = await qrCode([], { outDir: tmpDir('qr-128'), action: 'generate', text: 'hello-option', size: 128 });
  assert.equal(r64.size, 64);
  assert.equal(r128.size, 128);
  const m64 = await sharp(r64.output).metadata();
  const m128 = await sharp(r128.output).metadata();
  assert.deepEqual([m64.width, m64.height], [64, 64]);
  assert.deepEqual([m128.width, m128.height], [128, 128]);
  assert.notDeepEqual([m64.width, m64.height], [m128.width, m128.height]);
  await rejectsCode(
    qrCode([], { outDir: tmpDir('qr-bad'), action: 'generate', text: 'hello', size: 10 }),
    'INVALID_OPTION',
  );
});
test('行为探针 image-to-pdf.pageNumberFormat：不同样式真实写入 PDF 文本（复核 R5B-05）', async () => {
  const dir = tmpDir('img2pdf-fmt');
  const imgs = [];
  for (let i = 0; i < 2; i += 1) {
    const f = path.join(dir, `p${i}.png`);
    await sharp({ create: { width: 240, height: 180, channels: 3, background: '#224466' } }).png().toFile(f);
    imgs.push(f);
  }
  const readPage1 = async (file) => {
    const task = pdfjs.getDocument({ data: new Uint8Array(await fsp.readFile(file)), verbosity: 0, useWorkerFetch: false, isEvalSupported: false, useSystemFonts: false, disableFontFace: true });
    const pdf = await task.promise;
    try { const tc = await (await pdf.getPage(1)).getTextContent(); return (tc.items || []).map((x) => x.str || '').join('').trim(); }
    finally { await task.destroy(); }
  };
  const rN = await imagesToPdf(imgs, { outDir: path.join(dir, 'o1'), filename: 'n', pageSize: 'a4', pageNumbers: true, pageNumberFormat: 'n' });
  const rEN = await imagesToPdf(imgs, { outDir: path.join(dir, 'o2'), filename: 'en', pageSize: 'a4', pageNumbers: true, pageNumberFormat: 'en' });
  const rZHN = await imagesToPdf(imgs, { outDir: path.join(dir, 'o3'), filename: 'zhn', pageSize: 'a4', pageNumbers: true, pageNumberFormat: 'zhN' });
  assert.equal(await readPage1(rN.output), '1');
  assert.equal(await readPage1(rEN.output), 'Page 1 of 2');
  assert.equal(await readPage1(rZHN.output), '第 1 页 / 共 2 页');
});
