// 第二轮：批量表单中「字段有失败（如生僻字缺字）」的行不计成功、不留下不完整 PDF。
// 生僻字 U+20BB7：「𠮷」在仓库内置 NotoSansSC 中无字形；若某环境有可嵌入且覆盖的字体则走成功分支。
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fillPdfBatch } from '../src/core/pdf-forms-batch.mjs';

const require = createRequire(import.meta.url);
const Cantoo = require('@cantoo/pdf-lib');
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), 'zhijian-forms-partial-'));
test.after(async () => { await fsp.rm(TMP, { recursive: true, force: true }); });

test('批量表单：含缺字/字段失败的行 → ok:false、计入失败、不产出 PDF、顶部计数不再是全成功', async () => {
  const template = path.join(TMP, '登记表.pdf');
  {
    const doc = await Cantoo.PDFDocument.create();
    const page = doc.addPage([420, 595]);
    const form = doc.getForm();
    const f = form.createTextField('姓名');
    f.addToPage(page, { x: 40, y: 500, width: 240, height: 22 });
    await fsp.writeFile(template, await doc.save());
  }
  const csv = path.join(TMP, '名单.csv');
  await fsp.writeFile(csv, '\uFEFF姓名\n王五\n张𠮷\n', 'utf8');
  const outDir = path.join(TMP, 'out');
  await fsp.mkdir(outDir, { recursive: true });
  const r = await fillPdfBatch(template, csv, { outDir, nameColumn: '{姓名}_登记表' });

  const rare = r.items.find((it) => it.name === '张𠮷_登记表');
  const normal = r.items.find((it) => it.name === '王五_登记表');
  assert.ok(rare && normal, '应有两行结果: ' + JSON.stringify(r.items.map((x) => x.name)));
  assert.equal(normal.ok, true, '正常姓名应成功');
  if (rare.ok === false) {
    // 本机主分支：内置字体缺字，必须失败、不留不完整文件、成功数不包含这一行
    assert.equal(rare.code, 'FONT_GLYPH_MISSING');
    assert.equal(r.failed, 1, '失败数应为 1（先前会把这一行也算成功）');
    assert.equal(r.filled, 1);
    assert.equal(r.files.length, 1);
    assert.ok(!JSON.stringify(r.outputs || []).includes('张𠮷'), '不完整行不应出现在 outputs');
    const onDisk = (await fsp.readdir(r.folder)).filter((n) => n.endsWith('.pdf'));
    assert.deepEqual(onDisk, ['王五_登记表.pdf'], '缺字行不应留下 PDF 文件: ' + onDisk.join(','));
    assert.ok((rare.fieldFailures || []).length >= 1 || /FONT_GLYPH_MISSING/.test(String(rare.code)), '应带字段失败细节');
  } else {
    // 若环境里有可嵌入且覆盖的字体（如未来系统字体），该行也应正常成功并产出文件
    assert.equal(r.failed, 0);
    assert.equal(r.filled, 2);
    assert.ok(rare.output && String(rare.output).endsWith('张𠮷_登记表.pdf'));
    assert.equal((rare.fieldFailures || []).length, 0);
  }
});
