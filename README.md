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
| Office | Word / PowerPoint / Excel 无损压缩（只重打包，不改内容） |

- 全程本地处理，无需登录、不联网（检查更新和匿名使用统计除外）。
- 默认输出到第一个源文件同级的「指间轻转输出」文件夹，不覆盖原文件。
- 支持拖放文件/文件夹、批量处理、历史记录、中文 / English 界面。
- 目标大小压缩会二分搜索质量，并在允许时缩小尺寸；达不到会明确提示。
- 命令行构建与测试：`npm install`、`npm test`、`npm run dist:mac`、`npm run dist:win`；打包版界面回归：`ZHIJIAN_APP_BIN=<可执行文件> npm run qa:packaged`。

## English

Zhijian Qingzhuan puts everyday local document and image tasks in one offline tool:

| Category | Tools |
|---|---|
| Images | Compress to a target size (KB/MB), format conversion (JPEG / PNG / WebP), images to PDF |
| PDF | Merge, split (every page / every N pages / page ranges), PDF to images, compress PDF, PDF to Word (.docx) |
| Office | Lossless compression for Word / PowerPoint / Excel (repack only, content unchanged) |

- Runs locally: no sign-in, no upload. Update checks and anonymous usage counts are the only network calls.
- Output defaults to a `Zhijian Qingzhuan Output` folder next to the first selected file; originals are never overwritten.
- Drag & drop files/folders, batch processing, history, Chinese / English UI.
- Build and test: `npm install`, `npm test`, `npm run dist:mac`, `npm run dist:win`.

## Links

- Website: <https://www.jianqingteng.com/qingtengfang/app/zhijian>
- Releases: <https://github.com/GinKingteng/zhijian-toolbox/releases>
- Feedback: <https://www.jianqingteng.com/qingtengfang/feedback?c=zhijian>
