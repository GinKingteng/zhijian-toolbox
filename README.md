# 指间轻转 (Zhijian Qingzhuan)

**本地文档与图片工具箱 / Local PDF, image, Office, OCR and web toolbox for macOS and Windows.** Everything runs on your computer; file names and contents are never uploaded.

[官网下载（macOS / Windows）](https://www.jianqingteng.com/qingtengfang/app/zhijian?c=gh) · [全部 45 个工具与截图](https://www.jianqingteng.com/qingtengfang/app/zhijian?c=gh) · [使用指南](https://www.jianqingteng.com/qingtengfang/guides/zhijian-40-tools?c=gh)

[简体中文](#简体中文) · [English](#english)

![指间轻转图标](build/icon.png)

## 简体中文

指间轻转把最常用的本地文档、图片、表格与网页处理收在一个离线小工具里，共 6 大类 60 个工具：

| 分类 | 工具 |
|---|---|
| 图片（15） | 压缩图片（目标大小 / 只看画质 / 平台规格：淘宝主图 1200×1200、小红书 1080×1440）、格式转换、改尺寸、裁剪与旋转、加水印（边距与图片水印宽度可调）、标注打码、拼接图片（含网格 / 九宫格）、动图处理、证件照排版（一寸 / 大一寸 / 二寸 / 小二寸 / 自定义像素，可排 6 寸 / 5 寸相纸；多张合排一版、名单命名/去重/镜像/自动转正/顶部裁剪）、图片转 PDF（每页 1/2/4/6/9 张，可加页码）、PDF 转图片、照片信息、多步处理（可视化步骤构建器 + 文本语法高级模式；高级模式还支持圆角与图片水印）、ICO 图标（多尺寸 PNG 内嵌）、圆角与阴影（圆角 / 阴影 / 边框批处理） |
| PDF（23） | PDF 转 Word / Excel / PPT、提取文字、提取 PDF 图片、合并（可按源文件加书签）、拆分（每页 / 每 N 页 / 范围 / 按书签）、页面整理、页面可视化整理（缩略图工作台：排序 / 旋转 / 删除 / 切分 / 合并）、压缩（目标大小 / 保留文字层）、加密、解除密码与限制、加水印、加页码、编辑文件信息、修复（逐页可读性 / 只保留可读页）、填写表单（可读取字段点选填写）、表单批量填写（CSV/Excel 一行一份）、批注与签名、PDF 体检（页数 / 尺寸 / 字体嵌入 / 书签 / 表单 / 空白页等只读报告）、PDF 转 Markdown、PDF 书签（提取 JSON/TXT、用 JSON 编辑写回）、无框表单套打（无表单框 PDF 按坐标批量套打 + 坐标网格辅助） |
| Office（10） | Word / PPT / Excel 压缩（仅重打包或连内嵌图片一起压）、Office 转 PDF、旧版 Office 转换（同类型新版格式或 PDF）、演示文稿整理、表格转换（Excel ↔ CSV / TSV，数值恢复/跳过行/强制文本列）、Office 转图片（经 PDF 逐页导出）、Office 转文本（.docx 直接解析段落与表格）、跨表合并/对账/脱敏（纵向拼接 / 按关键列合并 / 对账差异清单 / 按列脱敏） |
| 文字识别（4） | 文字识别、扫描件工作流（可搜索 PDF 或文本；支持页码范围、跳过已有文字层的页面、多语言；TXT/Word 结果可在结果区校对并保存）、表格识别为 Excel（图片或扫描件 PDF；启发式，合并单元格/多表头尽力而为，结果请核对）、字段抽取（订单号/运单号/金额/发票号码/日期/销售方→Excel 汇总，启发式请核对） |
| 网页（1） | 编辑网页：可视化编辑本地 HTML、文件夹、ZIP 或网址打开的网页；改文字、换图、调样式、模板与主题、表格批量改文案；导出网站 / 单个网页 / ZIP / PDF（可选纸张与横向）/ PNG（超长页有截断提示） |
| 文件整理（7） | 批量重命名（命名规则实时预览、去空格、原地重命名可撤销上一次）、文件校验（SHA-256 / SHA-1 / MD5，可对比期望值）、文本整理（去空白 / 删空行 / 去重 / 排序 / 大小写 / 换行 / Markdown 表格转 Excel，带字数统计）、ZIP 压缩与解压（仅 ZIP，防路径越界）、重复文件查找（SHA-256 完全查重或 dHash 近似图片——近似模式只报告不移动、防止同版式页面误判；可标低清晰度，可选保留最新/最早）、二维码（生成 PNG / CSV 批量生成 / 从图片识别并输出汇总）、按规则归类（扩展名、修改时间或自定义规则，支持多级目录，默认只预览） |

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

### 已知边界与使用说明（如实）
- 2026-12-30 第二轮（以真实场景核对为准）的可靠性与可用性改进：批量表单的输出文件名支持多列模板（如 `{工号}_{姓名}_入职登记表`）；数据列「是否同意」这类值可自动勾选 PDF 里成对的「是/否」复选框；内置字体缺少生僻字字形时会明确报错，不再静默印成方框。CSV/TSV → Excel 会把 95、88.5 这类纯数字写成数值（可求和），`0301` 这类前导零编号与超过 15 位的号码保持文本，并新增「跳过前 N 行」「强制文本列」。PDF 合并保留源文件书签（嵌套在文件名书签下），拆分与页面整理也保留书签；压缩开启「保留文字层」时会重编码内嵌 JPEG 与 8 位 Flate 图像（不支持的图保持原样，绝不把整页栅格化）；编辑文件信息会清除 XMP、可先清空原有信息；加密会保留原元数据；页码可选「第 X 页 / 共 M 页」并可指定页码范围；PDF 体检能识别纯图空白页。图片压缩默认不把短边缩到 480px 以下（可关），避免长截图被压到看不清；水印边距与图片水印宽度可调；证件照可选「多张合排一版」并按每版张数自动分版。批量重命名可去掉文件名里的空格；按规则归类支持自定义规则（每行「目标文件夹: 关键词, *.扩展名」）；一次最多处理文件数提高到 1000。
- 2026-12-30 第三轮（继续补真实场景缺口）：无表单框 PDF 坐标套打 + 坐标网格辅助；跨表合并/对账差异/列脱敏（纵向拼接、按关键列 join/diff、手机/姓名/地址/邮箱/身份证脱敏）；OCR 字段抽取（订单号/运单号/金额/发票号/日期/销售方→Excel）；证件照名单命名/去重/镜像/自动转正/顶部对齐；图像平台规格（淘宝/小红书）；多步高级文本支持圆角与图片水印；重复文件的近似图片（dHash）/低清晰度标记/保留最新或最早；自定义归类多级目录；二维码 CSV 批量生成与识别汇总。
- 仍未实现（如实）：证件照换底色/抠图/美颜/人脸对齐、人脸自动打码、倾斜/透视纠偏与去阴影、手写识别、Office 音频转码、按内容自动分类、按学号内容排序、Excel 驱动命名、问卷数据清洗、跨页表格结构重建（合并单元格/多行表头）；Windows 真机、WPS/Office、LibreOffice 实机未验证。
- 限制：多步处理可视化构建器支持 9 类步骤（改尺寸/裁剪/旋转/翻转/水印/压缩/转换/去信息），不含标注打码与图片水印/圆角（后两者可在高级文本模式写 `imagewatermark,…`、`rounded,…` 步骤；标注打码用独立工具）；OCR「整理」只做 90° 旋转与对比度，不会拉直倾斜/去阴影；「打开密码」留空按未提供处理（仅所有者限制、打开密码为空的 PDF 请用「解除密码与限制」）；「无框表单套打」的坐标要先量（用坐标网格），空值不画；字段抽取/表格识别/OCR 均为启发式，请核对。

## English

Zhijian Qingzhuan puts everyday local document, image, spreadsheet and web tasks in one offline tool: 6 categories, 60 tools.

| Category | Tools |
|---|---|
| Images (15) | Compress (target size, quality only, or platform specs: Taobao 1200×1200 / Xiaohongshu 1080×1440), convert, resize, crop & rotate, watermark (margin and image width adjustable), annotate/redact, stitch (incl. grid / 3×3), animated GIF, ID photo layout (1-inch / big 1-inch / 2-inch / small 2-inch / custom px, optional 6×4 in / 5×3.5 in sheet; multi-photo sheets, roster naming / dedupe / mirror / auto-rotate / top crop anchor), images to PDF (1/2/4/6/9 per page, optional page numbers), PDF to images, photo info, multi-step pipeline (visual steps builder + text syntax advanced mode; advanced mode also supports rounded corners and image watermarks), ICO icons (multi-size PNG-embedded), rounded corners & shadow (rounded corners / shadow / border batch) |
| PDF (23) | PDF to Word / Excel / PPT, extract text, extract images, merge (optional bookmark per source), split (per page / every N / ranges / by bookmarks), organize pages, visual page organizer (thumbnail workbench: reorder / rotate / delete / split / merge), compress (target size / keep text layer), encrypt, remove password & restrictions, watermark, page numbers, metadata, repair (per-page readability / keep readable pages), fill form (read fields and pick them), fill form from table (CSV/Excel, one PDF per row), annotate & sign, inspect PDF (pages / sizes / embedded fonts / bookmarks / forms / blank pages — read-only report), PDF to Markdown, PDF bookmarks (extract JSON/TXT, edit and write back from JSON), stamp at fixed positions (batch-stamp non-form PDFs by coordinates + coordinate grid helper) |
| Office (10) | Compress Word / PPT / Excel (repack only, or recompress embedded images too), Office to PDF, legacy Office conversion (same-type modern format or PDF), rearrange presentations, convert spreadsheets (Excel ↔ CSV / TSV; numeric restore / skip rows / force text columns), Office to images (via PDF, page by page), Office to text (.docx paragraphs and tables parsed directly), merge/compare/mask tables (append rows / join by key / diff by key / mask columns) |
| OCR (4) | Recognize text, scanned-document workflow (searchable PDF or text; page range, skip pages that already have a text layer, multiple languages; TXT/Word results can be proofread and saved in the result area), table recognition to Excel (images or scanned PDFs; heuristic — merged cells and multi-row headers are best effort; verify the output), field extraction (order/tracking no., amount, invoice no., date, seller → Excel summary; heuristic, verify) |
| Web (1) | Edit web pages: local HTML, folders, ZIP or URL; edit text, images, styles, templates and themes, batch table edits; export site / single page / ZIP / PDF (paper size and landscape) / PNG (long-page truncation is reported) |
| Files (7) | Batch rename (live naming-pattern preview, remove spaces, undo the last in-place rename), checksum (SHA-256 / SHA-1 / MD5 with expected-value matching), tidy text (trim / drop empty lines / dedupe / sort / case / line endings / Markdown table to Excel with character stats), ZIP pack & extract (ZIP only, guards against path escapes), find duplicate files (exact SHA-256 or similar images by dHash — similar mode is report-only to avoid moving same-layout pages; optional blur flag; keep first/newest/oldest), QR code (generate PNG / batch from CSV / decode images with a summary), organize into folders (extension, modified date or custom rules; nested folders; preview by default) |

- Runs locally: no sign-in, no upload. Update checks and anonymous usage counts are the only network calls. Every PDF tool has an optional "Open password"; passwords are masked in the UI, used for the current task only and are never written to history, presets, drafts or the task queue.
- Settings → General has an "Output name template" (`{name}` `{date}` `{index}` `{tool}` `{ext}`) applied to output file names across tools.
- Output defaults to a `Zhijian Qingzhuan Output` folder next to the first selected file; originals are never overwritten.
- Drag & drop files/folders, paste files or screenshots with ⌘V / Ctrl+V, batch processing. Each tool keeps its draft and last-used options when switching tools; history entries can be processed again.
- The queue is saved and restored after restart; progress updates keep keyboard focus; shortcuts (⌘K search, ⌘↵ start, Esc cancel) work in their scope.
- Chinese / English UI (errors are in English in the English UI); light / dark theme; settings open as a page in the main area.
- Change the default output folder in Settings → General, or override it for the current task from the top-right control. Target-size compression searches quality and resizes when allowed, and reports the smallest reachable size. PDF to Word defaults to "Keep original layout" (high-resolution page images; page text is not editable) or choose "Editable text" (scanned pages are OCR'd back in, images are kept and simple tables become Word tables; each page is reported as editable / image / recognized; complex tables and columns may shift).
- Build and test: `npm install`, `npm test`, `npm run dist:mac`, `npm run dist:win`; packaged UI regression: `ZHIJIAN_APP_BIN=<exe> npm run qa:packaged`.

### Known limits and notes
- 2026-12-30 second pass (driven by the real-scenario review): batch form output names accept multi-column templates like `{id}_{name}_form`; a data column of yes/no values auto-ticks paired checkbox fields; a rare character the embedded PDF font cannot render now fails loudly instead of printing a box. CSV/TSV → Excel restores numeric cells (95, 88.5) while keeping leading-zero IDs like `0301` and numbers longer than 15 digits as text, with "Skip first N rows" and "Force text columns". PDF merge keeps nested source bookmarks; split and page organizing preserve bookmarks; "keep text layer" compression also re-encodes embedded 8-bit Flate images (pages are never rasterised); metadata editing removes XMP and offers "clear existing metadata first"; encryption preserves metadata; page numbers gain "第 X 页 / 共 M 页" (zhN) and page ranges; PDF inspection detects image-only blank pages. Image compression keeps a 480 px short-side floor by default (can be turned off); watermark margin and image width are adjustable; ID photo layout can group multiple photos per sheet. Batch rename can strip spaces; folder organizing supports custom rules; the batch limit is now 1000 files.
- 2026-12-30 third pass (continuing the real-scenario gaps): coordinate-based stamping of non-form PDFs + a coordinate grid helper; cross-table merge / diff / column masking (append, join/diff by key, phone/name/address/email/ID masking); OCR field extraction (order/tracking no., amount, invoice no., date, seller → Excel); ID-photo roster naming / dedupe / mirror / auto-rotate / top crop anchor; image platform specs (Taobao/Xiaohongshu); advanced text steps for rounded corners and image watermarks; similar-image duplicates by dHash / low-clarity flag / keep newest or oldest; nested folders for custom organize rules; CSV batch QR generation and recognition summary.
- Still not implemented: ID-photo background replacement / cut-out / retouching / face alignment, automatic face redaction, deskew/shadow/perspective correction, handwriting OCR, Office audio transcoding, content-based auto classification, sorting by student-number content, Excel-driven naming, survey data cleaning, cross-page table structure recovery (merged cells/multi-row headers); Windows, WPS/Office and LibreOffice were not tested for real.
- Limits: the visual multi-step builder covers 9 step types (no annotate; image watermarks and rounded corners are available as advanced text steps `imagewatermark,…` and `rounded,…` — annotate stays a separate tool); OCR "Enhance" only rotates 90° and adjusts contrast; a blank open password counts as not provided; "Stamp at fixed positions" needs coordinates measured with the grid helper and leaves empty values untouched; field extraction, table OCR and OCR are heuristic — verify.

## License

The source is available under **PolyForm Noncommercial License 1.0.0** (see [LICENSE](LICENSE)): free for personal study, research, hobby and other noncommercial use; commercial use requires a separate license from the author (<verify@jianqingteng.com>).

Note: releases published previously were distributed under the MIT License; the rights already granted for those releases are not affected. Third-party components and assets remain under their respective licenses.

## Links

- Website: <https://www.jianqingteng.com/qingtengfang/app/zhijian?c=gh>
- Releases: <https://github.com/GinKingteng/zhijian-toolbox/releases>
- Feedback: <https://www.jianqingteng.com/qingtengfang/feedback?c=zhijian>

