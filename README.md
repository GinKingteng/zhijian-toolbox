# 指间轻转 (Zhijian Qingzhuan)

**Local PDF & image toolbox for macOS and Windows.** Everything runs on your computer; file names and contents are never uploaded.

[简体中文](#简体中文) · [English](#english)

![指间轻转图标](build/icon.png)

## 简体中文

指间轻转把最常用的本地文档与图片处理收在一个离线小工具里：

| 分类 | 工具 |
|---|---|
| 图片 | 压缩到指定大小（KB/MB）、格式转换（JPEG / PNG / WebP）、图片转 PDF |
| PDF | 合并、拆分（逐页 / 每 N 页 / 页码范围）、PDF 转图片、压缩 PDF、PDF 转 Word（.docx） |
| 网页 | HTML 编辑（静态 HTML 所见即所得：改文字、换图片、撤销重做、另存副本，不执行脚本） |
| Office | Word / PowerPoint / Excel 无损压缩（只重打包，不改内容） |

- 全程本地处理，无需登录、不联网（检查更新和匿名使用统计除外）。
- 默认输出到第一个源文件同级的「指间轻转输出」文件夹，不覆盖原文件。
- 支持拖放文件/文件夹、⌘V / Ctrl+V 粘贴文件或截图、批量处理；新建任务时先选择工具，左侧常驻历史任务随时回看结果；中文 / English 界面。
- 设置入口在窗口右上角齿轮；打开后是主区域的独立设置页（不是弹窗），含通用/关于两组，提供默认输出目录、语言、外观与更新。
- 默认输出目录可在「设置 → 通用 → 默认输出文件夹」修改，也可在工具页右上角对单次任务临时更改；压缩默认保留原格式，PDF 转 Word 默认「保留原版式」（逐页高清图片，表格/段落/标题/图片版式一致，页面文字不可编辑），也可选「可编辑文字」（重建段落与标题，复杂表格/分栏可能走样）。
- 目标大小压缩会二分搜索质量，并在允许时缩小尺寸；达不到会明确提示。
- 命令行构建与测试：`npm install`、`npm test`、`npm run dist:mac`、`npm run dist:win`；打包版界面回归：`ZHIJIAN_APP_BIN=<可执行文件> npm run qa:packaged`。

## English

Zhijian Qingzhuan puts everyday local document and image tasks in one offline tool:

| Category | Tools |
|---|---|
| Images | Compress to a target size (KB/MB), format conversion (JPEG / PNG / WebP), images to PDF |
| PDF | Merge, split (every page / every N pages / page ranges), PDF to images, compress PDF, PDF to Word (.docx) |
| Web | Edit HTML (static HTML WYSIWYG: edit text, replace images, undo/redo, save a copy, scripts never run) |
| Office | Lossless compression for Word / PowerPoint / Excel (repack only, content unchanged) |

- Runs locally: no sign-in, no upload. Update checks and anonymous usage counts are the only network calls.
- Output defaults to a `Zhijian Qingzhuan Output` folder next to the first selected file; originals are never overwritten.
- Drag & drop files/folders, paste files or screenshots with ⌘V / Ctrl+V, batch processing; choose a tool when starting a new task, with the history list always in the left sidebar; Chinese / English UI.
- Change the default output folder in Settings → General, or override it for the current task from the top-right control. Image compression keeps the original format by default; PDF to Word defaults to "Keep original layout" (high-resolution page images: tables, paragraphs, headings and images stay exactly as in the PDF; page text is not editable), or choose "Editable text" to rebuild paragraphs and headings (complex tables/columns may differ).
- Build and test: `npm install`, `npm test`, `npm run dist:mac`, `npm run dist:win`.

## Links

- Website: <https://www.jianqingteng.com/qingtengfang/app/zhijian>
- Releases: <https://github.com/GinKingteng/zhijian-toolbox/releases>
- Feedback: <https://www.jianqingteng.com/qingtengfang/feedback?c=zhijian>

## License

The source code in this repository is licensed under the **PolyForm Noncommercial License 1.0.0** (full text in [LICENSE](LICENSE)): free for personal, research and other noncommercial use; **commercial use requires a separate license from the author**. The author reserves the right to grant commercial licenses (paid license, enterprise edition, etc.). Commercial licensing: <verify@jianqingteng.com>.

Third-party components and assets remain under their respective licenses.

Note: releases published previously were distributed under the MIT License; the rights already granted for those releases are not affected.
