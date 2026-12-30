# 指间轻转 (Zhijian Qingzhuan)

**本地文档与图片工具箱 / Local PDF, image, Office, OCR and web toolbox for macOS and Windows.** Everything runs on your computer; file names and contents are never uploaded.

[官网下载（macOS / Windows）](https://www.jianqingteng.com/qingtengfang/app/zhijian?c=gh) · [全部 45 个工具与截图](https://www.jianqingteng.com/qingtengfang/app/zhijian?c=gh) · [使用指南](https://www.jianqingteng.com/qingtengfang/guides/zhijian-40-tools?c=gh)

[简体中文](#简体中文) · [English](#english)

![指间轻转图标](build/icon.png)

## 简体中文

指间轻转把最常用的本地文档、图片、表格与网页处理收在一个离线小工具里，共 6 大类 57 个工具：

| 分类 | 工具 |
|---|---|
| 图片（15） | 压缩图片（目标大小 / 只看画质）、格式转换、改尺寸、裁剪与旋转、加水印、标注打码、拼接图片（含网格 / 九宫格）、动图处理、证件照排版（一寸 / 大一寸 / 二寸 / 小二寸 / 自定义像素，可排 6 寸 / 5 寸相纸）、图片转 PDF（每页 1/2/4/6/9 张，可加页码）、PDF 转图片、照片信息、多步处理（可视化步骤构建器 + 文本语法高级模式）、ICO 图标（多尺寸 PNG 内嵌）、圆角与阴影（圆角 / 阴影 / 边框批处理） |
| PDF（22） | PDF 转 Word / Excel / PPT、提取文字、提取 PDF 图片、合并（可按源文件加书签）、拆分（每页 / 每 N 页 / 范围 / 按书签）、页面整理、页面可视化整理（缩略图工作台：排序 / 旋转 / 删除 / 切分 / 合并）、压缩（目标大小 / 保留文字层）、加密、解除密码与限制、加水印、加页码、编辑文件信息、修复（逐页可读性 / 只保留可读页）、填写表单（可读取字段点选填写）、表单批量填写（CSV/Excel 一行一份）、批注与签名、PDF 体检（页数 / 尺寸 / 字体嵌入 / 书签 / 表单 / 空白页等只读报告）、PDF 转 Markdown、PDF 书签（提取 JSON/TXT、用 JSON 编辑写回） |
| Office（9） | Word / PPT / Excel 压缩（仅重打包或连内嵌图片一起压）、Office 转 PDF、旧版 Office 转换（同类型新版格式或 PDF）、演示文稿整理、表格转换（Excel ↔ CSV / TSV）、Office 转图片（经 PDF 逐页导出）、Office 转文本（.docx 直接解析段落与表格） |
| 文字识别（3） | 文字识别、扫描件工作流（可搜索 PDF 或文本；支持页码范围、跳过已有文字层的页面、多语言；TXT/Word 结果可在结果区校对并保存）、表格识别为 Excel（图片或扫描件 PDF；启发式，合并单元格/多表头尽力而为，结果请核对） |
| 网页（1） | 编辑网页：可视化编辑本地 HTML、文件夹、ZIP 或网址打开的网页；改文字、换图、调样式、模板与主题、表格批量改文案；导出网站 / 单个网页 / ZIP / PDF（可选纸张与横向）/ PNG（超长页有截断提示） |
| 文件整理（7） | 批量重命名（命名规则实时预览，原地重命名可撤销上一次）、文件校验（SHA-256 / SHA-1 / MD5，可对比期望值）、文本整理（去空白 / 删空行 / 去重 / 排序 / 大小写 / 换行 / Markdown 表格转 Excel，带字数统计）、ZIP 压缩与解压（仅 ZIP，防路径越界）、重复文件查找（先按大小分组再流式哈希，只报告或移动）、二维码（生成 PNG / 从图片识别）、按规则归类（扩展名或修改时间，默认只预览） |

- 全程本地处理，无需登录、不联网（检查更新和匿名使用统计除外）。
- 所有处理 PDF 的工具都有「打开密码（可选）」；密码只用于当次任务，界面掩码显示，不写入历史、预设、草稿与任务队列。
- 设置 → 通用可填「输出命名模板」（`{name}` `{date}` `{index}` `{tool}` `{ext}`），统一决定各工具输出文件名。
- 默认输出到第一个源文件同级的「指间轻转输出」文件夹，不覆盖原文件；密码只用于当次任务，不写入历史、预设与任务队列。
- 支持拖放文件/文件夹、⌘V / Ctrl+V 粘贴文件或截图、批量处理；工具页可保留各工具的草稿与上次参数，切换工具不丢内容；历史记录可「再次处理」。
- 任务队列自动保存，重启后恢复；进度更新不打断焦点；快捷键（⌘K 搜索、⌘↵ 开始处理、Esc 取消当前任务）在对应页面生效。
- 新建任务时先选择工具；左侧常驻历史任务；中文 / English 界面（英文界面报错为英文）；浅色 / 深色主题跟随系统或手动切换；设置是主区域独立页面。
- 默认输出目录可在「设置 → 通用 → 默认输出文件夹」修改，也可在工具页右上角对单次任务临时更改。
- 目标大小压缩会二分搜索质量，并在允许时缩小尺寸；达不到会提示最小可达大小。PDF 转 Word 默认「保留原版式」（逐页高清图片，表格/段落/标题/图片版式一致，页面文字不可编辑），也可选「可编辑文字」（重建段落与标题，扫描页走系统 OCR 回填、保留图片、简单表格转 Word 表格；逐页说明可编辑页/图片页/识别页，复杂表格/分栏可能走样）。
- 命令行构建与测试：`npm install`、`npm test`、`npm run dist:mac`、`npm run dist:win`；打包版界面回归：`ZHIJIAN_APP_BIN=<可执行文件> npm run qa:packaged`。

## English

Zhijian Qingzhuan puts everyday local document, image, spreadsheet and web tasks in one offline tool: 6 categories, 57 tools.

| Category | Tools |
|---|---|
| Images (15) | Compress (target size or quality only), convert, resize, crop & rotate, watermark, annotate/redact, stitch (incl. grid / 3×3), animated GIF, ID photo layout (1-inch / big 1-inch / 2-inch / small 2-inch / custom px, optional 6×4 in / 5×3.5 in sheet), images to PDF (1/2/4/6/9 per page, optional page numbers), PDF to images, photo info, multi-step pipeline (visual steps builder + text syntax advanced mode), ICO icons (multi-size PNG-embedded), rounded corners & shadow (rounded corners / shadow / border batch) |
| PDF (22) | PDF to Word / Excel / PPT, extract text, extract images, merge (optional bookmark per source), split (per page / every N / ranges / by bookmarks), organize pages, visual page organizer (thumbnail workbench: reorder / rotate / delete / split / merge), compress (target size / keep text layer), encrypt, remove password & restrictions, watermark, page numbers, metadata, repair (per-page readability / keep readable pages), fill form (read fields and pick them), fill form from table (CSV/Excel, one PDF per row), annotate & sign, inspect PDF (pages / sizes / embedded fonts / bookmarks / forms / blank pages — read-only report), PDF to Markdown, PDF bookmarks (extract JSON/TXT, edit and write back from JSON) |
| Office (9) | Compress Word / PPT / Excel (repack only, or recompress embedded images too), Office to PDF, legacy Office conversion (same-type modern format or PDF), rearrange presentations, convert spreadsheets (Excel ↔ CSV / TSV), Office to images (via PDF, page by page), Office to text (.docx paragraphs and tables parsed directly) |
| OCR (3) | Recognize text, scanned-document workflow (searchable PDF or text; page range, skip pages that already have a text layer, multiple languages; TXT/Word results can be proofread and saved in the result area), table recognition to Excel (images or scanned PDFs; heuristic — merged cells and multi-row headers are best effort; verify the output) |
| Web (1) | Edit web pages: local HTML, folders, ZIP or URL; edit text, images, styles, templates and themes, batch table edits; export site / single page / ZIP / PDF (paper size and landscape) / PNG (long-page truncation is reported) |
| Files (7) | Batch rename (live naming-pattern preview, undo the last in-place rename), checksum (SHA-256 / SHA-1 / MD5 with expected-value matching), tidy text (trim / drop empty lines / dedupe / sort / case / line endings / Markdown table to Excel with character stats), ZIP pack & extract (ZIP only, guards against path escapes), find duplicate files (size grouping then streamed hashing; report or move only), QR code (generate PNG / decode from images), organize into folders (by extension or modified date; preview by default) |

- Runs locally: no sign-in, no upload. Update checks and anonymous usage counts are the only network calls. Every PDF tool has an optional "Open password"; passwords are masked in the UI, used for the current task only and are never written to history, presets, drafts or the task queue.
- Settings → General has an "Output name template" (`{name}` `{date}` `{index}` `{tool}` `{ext}`) applied to output file names across tools.
- Output defaults to a `Zhijian Qingzhuan Output` folder next to the first selected file; originals are never overwritten.
- Drag & drop files/folders, paste files or screenshots with ⌘V / Ctrl+V, batch processing. Each tool keeps its draft and last-used options when switching tools; history entries can be processed again.
- The queue is saved and restored after restart; progress updates keep keyboard focus; shortcuts (⌘K search, ⌘↵ start, Esc cancel) work in their scope.
- Chinese / English UI (errors are in English in the English UI); light / dark theme; settings open as a page in the main area.
- Change the default output folder in Settings → General, or override it for the current task from the top-right control. Target-size compression searches quality and resizes when allowed, and reports the smallest reachable size. PDF to Word defaults to "Keep original layout" (high-resolution page images; page text is not editable) or choose "Editable text" (scanned pages are OCR'd back in, images are kept and simple tables become Word tables; each page is reported as editable / image / recognized; complex tables and columns may shift).
- Build and test: `npm install`, `npm test`, `npm run dist:mac`, `npm run dist:win`; packaged UI regression: `ZHIJIAN_APP_BIN=<exe> npm run qa:packaged`.

## License

The source is available under **PolyForm Noncommercial License 1.0.0** (see [LICENSE](LICENSE)): free for personal study, research, hobby and other noncommercial use; commercial use requires a separate license from the author (<verify@jianqingteng.com>).

Note: releases published previously were distributed under the MIT License; the rights already granted for those releases are not affected. Third-party components and assets remain under their respective licenses.

## Links

- Website: <https://www.jianqingteng.com/qingtengfang/app/zhijian?c=gh>
- Releases: <https://github.com/GinKingteng/zhijian-toolbox/releases>
- Feedback: <https://www.jianqingteng.com/qingtengfang/feedback?c=zhijian>

