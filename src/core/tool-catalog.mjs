// 指间轻转 · 60 工具统一目录（主进程与渲染层共用）
// 字段：id, cat, num, name/desc (zh/en), kind, multiple, min, options[], component?

const sel = (key, zhLabel, enLabel, choices, def, hint) => ({
  key, type: 'select', label: { zh: zhLabel, en: enLabel },
  choices: choices.map(([value, zh, en]) => ({ value, zh, en })), default: def,
  ...(hint ? { hint } : {}),
});
const num = (key, zhLabel, enLabel, def, unit, min, max) => ({
  key, type: 'number', label: { zh: zhLabel, en: enLabel }, default: def, unit, min, max,
});
const txt = (key, zhLabel, enLabel, def, phZh = '', phEn = '') => ({
  key, type: 'text', label: { zh: zhLabel, en: enLabel }, default: def,
  placeholder: { zh: phZh, en: phEn },
});
const area = (key, zhLabel, enLabel, def, phZh = '', phEn = '') => ({
  key, type: 'textarea', label: { zh: zhLabel, en: enLabel }, default: def,
  placeholder: { zh: phZh, en: phEn },
});
const sw = (key, zhLabel, enLabel, def) => ({
  key, type: 'switch', label: { zh: zhLabel, en: enLabel }, default: def,
});
// 可带单位的文本输入（如裁剪边距）：不设 placeholder，避免渲染层把双语 placeholder 对象直接转字符串。
const lenText = (key, zhLabel, enLabel, def = '0') => ({
  key, type: 'text', label: { zh: zhLabel, en: enLabel }, default: def,
  hint: {
    zh: '支持百分比（如 10%）、像素（如 200px）或纯数字（按像素）',
    en: 'Accepts percent (e.g. 10%), pixels (e.g. 200px), or a plain number (pixels)',
  },
});
// PDF 输入密码（可选）：key 含 password，界面自动渲染为掩码；历史/队列/预设不落盘。
const pw = () => txt('password', '打开密码（可选）', 'Open password (optional)', '', '仅用于打开加密 PDF', 'Only used to open encrypted PDFs');

const C = (id, cat, numId, nameZh, nameEn, kind, multiple, labels = {}) => ({
  id, cat, num: numId, kind, multiple,
  min: labels.min ?? 1,
  name: { zh: nameZh, en: nameEn },
  desc: { zh: labels.d || '', en: labels.ed || '' },
  options: labels.options || [],
  component: labels.component || null,
  order: labels.order === true,
  editor: labels.editor || null,
});

export const CATEGORIES = [
  { id: 'all', name: { zh: '全部工具', en: 'All tools' } },
  { id: 'image', name: { zh: '图片', en: 'Images' } },
  { id: 'pdf', name: { zh: 'PDF', en: 'PDF' } },
  { id: 'office', name: { zh: 'Office', en: 'Office' } },
  { id: 'ocr', name: { zh: '文字识别', en: 'OCR' } },
  { id: 'web', name: { zh: '网页', en: 'Web' } },
  { id: 'file', name: { zh: '文件整理', en: 'Files' } },
];

export const TOOLS = [
  // ───────── 图片 13 ─────────
  C('image-compress', 'image', 'I01', '压缩图片', 'Compress images', 'images', true, {
    d: '在尽量保持清晰的前提下，把每张图压到目标大小以内；原图不动。开启「保证不缩到看不清」时短边不会低于 480px（原图更小则不缩图），达不到目标会如实报告最小可达大小。可选平台规格（淘宝主图 1200×1200 / 小红书 1080×1440）先自动裁剪为 JPEG 再按目标大小/画质压缩。',
    ed: 'Compress each image to a target size without touching the original. With "Keep it readable" on, the short side never drops below 480 px (smaller originals are not resized); when the target is unreachable the smallest reachable size is reported. Optional platform specs (Taobao 1200×1200 / Xiaohongshu 1080×1440) crop to JPEG first, then compress to the target size/quality.',
    options: [
      num('targetValue', '目标大小', 'Target size', 500, 'KB/MB 数值', 1, 100000),
      sel('targetUnit', '单位', 'Unit', [['KB', 'KB', 'KB'], ['MB', 'MB', 'MB']], 'KB'),
      sel('outFormat', '输出格式', 'Output format', [['keep', '保持原格式', 'Keep original'], ['jpeg', 'JPEG', 'JPEG'], ['png', 'PNG', 'PNG'], ['webp', 'WebP', 'WebP']], 'keep'),
      sw('allowResize', '必要时缩小尺寸', 'Allow resizing if needed', true),
      sw('protectReadability', '保证不缩到看不清（短边不低于 480px）', 'Keep it readable (short side at least 480 px)', true),
      sw('qualityMode', '只看画质不设目标', 'Use quality mode instead of target', false),
      sel('preset', '画质档位', 'Quality preset', [['small', '省空间', 'Smaller'], ['balanced', '均衡（推荐）', 'Balanced'], ['clear', '更清晰', 'Clearer'], ['max', '最高画质', 'Maximum']], 'balanced'),
      sel('platform', '平台规格（自动裁剪尺寸，输出 JPEG）', 'Platform spec (crop to size, output JPEG)', [['none', '不套用', 'None'], ['taobao', '淘宝主图 1200×1200', 'Taobao main image 1200×1200'], ['xiaohongshu', '小红书 1080×1440', 'Xiaohongshu 1080×1440']], 'none'),
    ],
  }),
  C('image-convert', 'image', 'I02', '格式转换', 'Convert images', 'images', true, {
    d: '在支持范围内互转图片格式，输出为另存副本。',
    ed: 'Convert images between supported formats into new copies.',
    options: [
      sel('format', '目标格式', 'Target format', [['jpeg', 'JPEG', 'JPEG'], ['png', 'PNG', 'PNG'], ['webp', 'WebP', 'WebP'], ['avif', 'AVIF', 'AVIF'], ['tiff', 'TIFF', 'TIFF'], ['gif', 'GIF（单帧）', 'GIF (single frame)']], 'webp'),
      num('quality', '画质（有损格式）', 'Quality (lossy)', 82, '1–100', 40, 100),
      sw('stripMeta', '删除照片信息', 'Remove photo metadata', false),
    ],
  }),
  C('image-resize', 'image', 'I03', '改尺寸', 'Resize images', 'images', true, {
    d: '只改像素尺寸，可按宽高、长边或百分比缩放，默认不放大。',
    ed: 'Change pixel dimensions by width/height, long edge or percent.',
    options: [
      num('width', '宽（像素）', 'Width (px)', 1024, 'px', 0, 30000),
      num('height', '高（像素）', 'Height (px)', 0, 'px', 0, 30000),
      sel('mode', '方式', 'Mode', [['fit', '保持比例适应', 'Fit'], ['fill', '保持比例铺满', 'Fill'], ['stretch', '拉伸', 'Stretch'], ['percent', '按百分比', 'Percent']], 'fit'),
      num('percent', '缩放百分比', 'Scale percent', 100, '%', 1, 1000),
      sw('allowEnlarge', '允许放大', 'Allow enlarge', false),
      sel('format', '输出格式', 'Output format', [['keep', '保持原格式', 'Keep original'], ['jpeg', 'JPEG', 'JPEG'], ['png', 'PNG', 'PNG'], ['webp', 'WebP', 'WebP']], 'keep'),
      num('quality', '画质', 'Quality', 85, '1–100', 40, 100),
    ],
  }),
  C('image-crop-rotate', 'image', 'I04', '裁剪与旋转', 'Crop & rotate', 'images', true, {
    d: '裁剪、旋转、翻转、拉直图片；原图只读。',
    ed: 'Crop, rotate and flip images without changing originals.',
    options: [
      lenText('left', '左裁剪（% 或 px）', 'Left crop (% or px)'),
      lenText('top', '上裁剪（% 或 px）', 'Top crop (% or px)'),
      lenText('right', '右裁剪（% 或 px）', 'Right crop (% or px)'),
      lenText('bottom', '下裁剪（% 或 px）', 'Bottom crop (% or px)'),
      sel('rotate', '旋转', 'Rotate', [['0', '不旋转', 'None'], ['90', '顺时针 90°', '90° CW'], ['180', '180°', '180°'], ['270', '逆时针 90°', '90° CCW']], '0'),
      sw('flipH', '左右翻转', 'Flip horizontal', false),
      sw('flipV', '上下翻转', 'Flip vertical', false),
      sel('format', '输出格式', 'Output format', [['keep', '保持原格式', 'Keep original'], ['jpeg', 'JPEG', 'JPEG'], ['png', 'PNG', 'PNG'], ['webp', 'WebP', 'WebP']], 'keep'),
      num('quality', '画质', 'Quality', 88, '1–100', 40, 100),
    ],
  }),
  C('image-watermark', 'image', 'I05', '加水印', 'Watermark images', 'images', true, {
    d: '把文字或图片水印画到导出图上，批量同设置；原图不变。',
    ed: 'Draw a text or image watermark on exported copies.',
    options: [
      txt('text', '水印文字', 'Watermark text', '', '版权文字', 'Copyright text'),
      sel('position', '位置', 'Position', [['bottom-right', '右下角', 'Bottom right'], ['bottom-left', '左下角', 'Bottom left'], ['top-right', '右上角', 'Top right'], ['top-left', '左上角', 'Top left'], ['center', '居中', 'Center']], 'bottom-right'),
      num('opacity', '不透明度（0–1）', 'Opacity (0–1)', 0.55, '', 0.05, 1),
      num('fontSize', '字号（像素）', 'Font size (px)', 28, 'px', 8, 300),
      txt('color', '颜色', 'Color', '#ffffff', '#ffffff', '#ffffff'),
      txt('imagePath', '图片水印路径（可选）', 'Image watermark path (optional)', '', '', ''),
      num('marginPct', '水印边距（占图片短边 %）', 'Watermark margin (% of short side)', 3, '%', 0, 30),
      num('imageWidthPct', '图片水印宽度（占短边 %）', 'Image watermark width (% of short side)', 20, '%', 5, 100),
    ],
  }),
  C('image-annotate', 'image', 'I06', '标注打码', 'Annotate & redact', 'images', true, {
    d: '给图片加矩形遮挡或文字标注（坐标 0–1 归一化）。',
    ed: 'Add redaction rectangles or text labels (normalized 0–1).',
    options: [
      area('shapes', '标注列表（每行一个）', 'Shapes (one per line)', '', 'rect,0.1,0.1,0.4,0.2,#000000,1\ntext,0.1,0.5,汉字,#ffffff', 'rect,0.1,0.1,0.4,0.2,#000000,1\ntext,0.1,0.5,Text,#ffffff'),
    ],
  }),
  C('image-stitch', 'image', 'I07', '拼接图片', 'Stitch images', 'images', true, {
    d: '把多张图片按顺序拼成一张长图（自动），或按网格/九宫格拼图（每格等比缩放居中、不足填底色；九宫格固定 3×3，空位保留底色）。支持 PNG / JPEG / WebP 输出。',
    ed: 'Combine images in order into one long image (classic), or into a grid / 3×3 grid collage (each image scaled to fit and centred in its cell, with background fill; 3×3 keeps empty cells in the background colour). PNG / JPEG / WebP output.',
    options: [
      sel('direction', '方向', 'Direction', [['vertical', '纵向长图', 'Vertical'], ['horizontal', '横向长图', 'Horizontal']], 'vertical'),
      sel('mode', '拼接方式', 'Mode', [['auto', '自动长图（原逻辑）', 'Long image (classic)'], ['grid', '网格拼图', 'Grid'], ['nine', '九宫格（3×3）', '3×3 grid']], 'auto'),
      num('cols', '网格列数', 'Grid columns', 3, '', 1, 12),
      num('rows', '网格行数（0 = 自动）', 'Grid rows (0 = auto)', 0, '', 0, 50),
      num('gap', '间距（像素）', 'Gap (px)', 0, 'px', 0, 200),
      txt('background', '长图背景色（自动模式）', 'Background (classic)', '#ffffff', '#ffffff', '#ffffff'),
      txt('bg', '网格底色', 'Grid background', '#ffffff', '#ffffff', '#ffffff'),
      txt('filename', '输出文件名', 'Output name', '拼接图', '拼接图', 'stitched'),
      sel('format', '输出格式', 'Output format', [['png', 'PNG', 'PNG'], ['jpeg', 'JPEG', 'JPEG'], ['webp', 'WebP', 'WebP']], 'png'),
    ],
  }),
  C('image-gif', 'image', 'I08', '动图处理', 'Animated images', 'images', true, {
    d: '拆帧、压缩或转换动图。', ed: 'Split frames, compress or convert animated images.',
    options: [
      sel('mode', '操作', 'Action', [['resize', '压缩/改尺寸', 'Resize'], ['convert', '转为 WebP/GIF', 'Convert'], ['extract', '拆出全部帧', 'Extract frames']], 'resize'),
      num('width', '新宽度（像素）', 'New width (px)', 1024, 'px', 1, 10000),
      sel('format', '输出格式', 'Format', [['webp', 'WebP（保留动画）', 'WebP (animated)'], ['gif', 'GIF', 'GIF']], 'webp'),
      num('quality', '画质', 'Quality', 80, '1–100', 40, 100),
    ],
  }),
  C('image-to-pdf', 'image', 'I09', '图片转 PDF', 'Images to PDF', 'images', true, {
    d: '把多张图片按顺序合成一份 PDF；可选每页排 2/4/6/9 张，并可加页码（页码样式可选：纯数字、1/N、第 X 页、第 X 页 / 共 M 页、Page X of Y）。', ed: 'Combine images in order into one PDF; optionally place 2/4/6/9 images per page and add page numbers (styles: plain number, 1/N, 第 X 页, 第 X 页 / 共 M 页, Page X of Y).',
    options: [
      txt('filename', '输出文件名', 'Output name', '图片合集', '图片合集', 'image-collection'),
      sel('pageSize', '页面大小', 'Page size', [['auto', '跟随图片', 'Match image'], ['a4', 'A4', 'A4']], 'auto'),
      sel('orientation', '方向', 'Orientation', [['auto', '自动', 'Auto'], ['portrait', '竖向', 'Portrait'], ['landscape', '横向', 'Landscape']], 'auto'),
      num('marginMm', '页边距（毫米）', 'Margin (mm)', 0, 'mm', 0, 60),
      num('quality', '画质', 'Quality', 86, '1–100', 40, 100),
      sel('perPage', '每页张数', 'Images per page', [['1', '1 张', '1'], ['2', '2 张', '2'], ['4', '4 张（2×2）', '4 (2×2)'], ['6', '6 张（2×3）', '6 (2×3)'], ['9', '9 张（3×3）', '9 (3×3)']], '1'),
      sw('pageNumbers', '每页加页码', 'Add page numbers', false),
      sel('pageNumberFormat', '页码样式', 'Page number style', [['n', '1, 2, 3', '1, 2, 3'], ['n/N', '1 / N', '1 / N'], ['zh', '第 X 页', 'Page X (zh)'], ['zhN', '第 X 页 / 共 M 页', 'Page X of M (zh)'], ['en', 'Page X of Y', 'Page X of Y']], 'n', {
        zh: '只在开启「每页加页码」时生效。中文样式会自动嵌入中文字体；默认「1, 2, 3」与旧版一致。',
        en: 'Only applies when "Add page numbers" is on. Chinese styles embed a Chinese font automatically; the default "1, 2, 3" matches the previous behavior.',
      }),
    ], order: true,
  }),
  C('pdf-to-images', 'image', 'I10', 'PDF 转图片', 'PDF to images', 'pdfs', false, {
    d: '把 PDF 每页导出为图片。', ed: 'Export each PDF page as an image.',
    options: [
      sel('format', '格式', 'Format', [['png', 'PNG', 'PNG'], ['jpeg', 'JPEG', 'JPEG'], ['webp', 'WebP', 'WebP']], 'png'),
      num('dpi', '清晰度（DPI）', 'Resolution (DPI)', 150, '72–600', 72, 600),
      txt('ranges', '页码范围（如 1-3,5）', 'Pages (e.g. 1-3,5)', '', '', ''),
      pw(),
    ],
  }),
  C('image-info', 'image', 'I11', '照片信息', 'Photo info', 'images', true, {
    d: '查看照片的拍摄与位置信息，并可清除隐私信息另存。', ed: 'View EXIF and location info; optionally strip metadata into copies.',
    options: [
      sw('stripMetadata', '清除照片信息并另存', 'Strip metadata to copies', false),
    ],
  }),
  C('image-pipeline', 'image', 'I12', '多步处理', 'Multi-step images', 'images', true, {
    d: '把改尺寸、裁剪、水印、压缩、转格式、去信息串起来一次跑完。', ed: 'Chain resize, crop, watermark, compress, convert and strip metadata.',
    options: [
      sel('stepsMode', '步骤编辑方式', 'Step editor', [['visual', '可视化步骤', 'Visual steps'], ['advanced', '高级：文本语法', 'Advanced: text syntax']], 'visual'),
      area('steps', '步骤（每行一个，如 resize 800 fit / watermark 文字 / convert webp）', 'Steps (one per line)', 'resize,1024,fit\nconvert,webp,80', '', ''),
    ],
  }),
  C('image-idphoto', 'image', 'I13', '证件照排版', 'ID photo layout', 'images', false, {
    d: '按一寸/二寸等规格裁剪证件照，可选相纸排版（6 寸 4×6in=1200×1800、5 寸 3.5×5in=1050×1500 画布）。像素 = 物理尺寸(mm)/25.4×DPI 四舍五入（自定义像素时 DPI 只写入元数据）；居中裁剪填满，或留白完整保留（透明底仅 PNG，此时输出 PNG）；排版按相纸 300DPI、证件照按所选 DPI 铺满，留边与间隔各 3mm。排版方式「多张合排一版」会把多张照片按顺序排到相纸上，可用「每版张数」控制每版几张（0=排满自动网格，多余位置留白）。不做换底、抠图、美颜，裁剪不保证人脸合规，请自行对照办理要求核对。',
    ed: 'Crop ID photos to 1-inch / 2-inch specs and optionally lay them out on 6-inch (4×6in = 1200×1800) or 5-inch (3.5×5in = 1050×1500) paper. Pixels = mm / 25.4 × DPI, rounded (with custom pixels DPI is metadata only). Cover does a centre crop; contain keeps the whole image with padding (transparent padding is PNG only and writes PNG). Layout fills the 300-DPI paper with photos at the chosen DPI, with 3mm margins and gaps. \"Group photos on one sheet\" arranges multiple photos in input order onto the paper; \"Photos per sheet\" controls how many per sheet (0 = fill the auto grid, spare cells stay blank). No background replacement, cut-out or retouching; cropping does not guarantee ID compliance — check official requirements yourself.',
    options: [
      sel('spec', '规格', 'Spec', [['1inch', '一寸 25×35mm', '1 inch 25×35mm'], ['big1inch', '大一寸 33×48mm', 'Big 1 inch 33×48mm'], ['2inch', '二寸 35×49mm', '2 inch 35×49mm'], ['small2inch', '小二寸 35×45mm', 'Small 2 inch 35×45mm'], ['custom', '自定义像素', 'Custom pixels']], '1inch'),
      num('dpi', '清晰度（DPI）', 'Resolution (DPI)', 300, 'DPI', 150, 600),
      txt('custom', '自定义尺寸（宽x高，像素）', 'Custom size (width x height, px)', '', '宽x高，如 600x800', 'width x height, e.g. 600x800'),
      sel('fit', '适配方式', 'Fit', [['cover', '裁剪填满（居中裁剪）', 'Cover (centre crop)'], ['contain', '留白完整保留', 'Contain (keep full image)']], 'cover'),
      sel('pad', '留白颜色（仅留白方式）', 'Padding colour (contain only)', [['white', '白色', 'White'], ['transparent', '透明（仅 PNG）', 'Transparent (PNG only)']], 'white'),
      sel('layout', '排版', 'Layout', [['single', '只输出单张', 'Single photo only'], ['photo6', '6 寸相纸排版（4×6 英寸）', '6-inch paper (4×6 in)'], ['photo5', '5 寸相纸排版（3.5×5 英寸）', '5-inch paper (3.5×5 in)']], 'single'),
      sel('layoutMode', '排版方式', 'Sheet arrangement', [['per-file', '每张照片各出一版（原行为）', 'One sheet per photo (original behaviour)'], ['group', '多张照片合排一版', 'Group photos on one sheet']], 'per-file'),
      num('perSheet', '每版张数（0=排满自动网格）', 'Photos per sheet (0 = auto grid)', 0, '张', 0, 50),
      area('roster', '名单匹配（每行：匹配文本,工号,姓名；匹配文本需等于原文件名或去扩展名的文件名——不做模糊/包含匹配；未匹配的沿用原名并在结果里汇总）', 'Roster (one per line: match text, ID, name; the match text must equal the file name or its stem — no fuzzy/substring matching; unmatched photos keep their original names and are listed in the result)', '', '张伟,WH2026001,张伟', 'Zhang Wei,WH2026001,Zhang Wei'),
      sw('dedupe', '重复照片只保留第一张', 'Keep only the first of identical photos', false),
      sw('mirror', '自拍水平翻转', 'Mirror selfies horizontally', false),
      sw('autoOrient', '横拍照片自动转正（宽>高 时顺时针 90°）', 'Auto-rotate landscape photos (clockwise 90° when wider than tall)', false),
      sel('cropAnchor', '裁剪对齐（cover 时）', 'Crop anchor (cover)', [['center', '居中', 'Centre'], ['top', '保留顶部（头顶）', 'Keep top']], 'center'),
    ],
  }),
  C('image-ico', 'image', 'I14', 'ICO 图标', 'ICO icons', 'images', true, {
    d: '把图片做成 Windows 图标（.ico），每个尺寸以 PNG 内嵌；默认 16/32/48/64/128/256。', ed: 'Turn images into Windows icons (.ico) with PNG-embedded sizes; default 16/32/48/64/128/256.',
    options: [
      txt('sizes', '尺寸列表（像素，逗号分隔）', 'Sizes (px, comma separated)', '16,32,48,64,128,256', '', ''),
      sel('square', '非正方形图片', 'Non-square images', [['pad', '补透明边成方形', 'Pad to square (transparent)'], ['stretch', '直接拉伸成方形', 'Stretch to square']], 'pad'),
    ],
  }),
  C('image-effects', 'image', 'I15', '圆角与阴影', 'Rounded corners & shadow', 'images', true, {
    d: '批量为图片加圆角、阴影和边框，输出新文件；默认透明背景 PNG。', ed: 'Batch add rounded corners, a shadow and a border, saving new files; default is a transparent PNG.',
    options: [
      num('radius', '圆角半径', 'Corner radius', 24, 'px', 0, 500),
      sw('shadow', '加阴影', 'Add shadow', false),
      num('shadowBlur', '阴影模糊', 'Shadow blur', 12, 'px', 0, 100),
      num('shadowOpacity', '阴影不透明度', 'Shadow opacity', 30, '%', 0, 100),
      num('shadowOffsetY', '阴影下移', 'Shadow offset Y', 4, 'px', 0, 200),
      num('borderWidth', '边框宽度（0=无）', 'Border width (0 = none)', 0, 'px', 0, 100),
      txt('borderColor', '边框颜色', 'Border colour', '#000000', '#000000', '#000000'),
      sel('format', '输出格式', 'Output format', [['png', 'PNG', 'PNG'], ['jpeg', 'JPEG', 'JPEG'], ['webp', 'WebP', 'WebP']], 'png'),
    ],
  }),
  // ───────── PDF 22 ─────────
  C('pdf-to-word', 'pdf', 'P01', 'PDF 转 Word', 'PDF to Word', 'pdfs', false, {
    d: '保留原版式（整页图片）或可编辑文字：可编辑模式逐页说明（可编辑页/图片页/识别页），扫描页走 OCR 回填，保留图片，简单表格尽量转成 Word 表格。', ed: 'Keep the original layout (page images) or editable text: editable mode reports each page (editable / image / recognized), OCRs scanned pages, keeps images and turns simple tables into Word tables where possible.',
    options: [
      sel('mode', '方式', 'Mode', [['layout', '保留原版式（整页图片）', 'Keep layout (page images)'], ['editable', '可编辑文字', 'Editable text']], 'layout'),
      pw(),
    ],
  }),
  C('pdf-to-excel', 'pdf', 'P02', 'PDF 转 Excel', 'PDF to Excel', 'pdfs', false, {
    d: '把 PDF 中的表格/文字按行提取到 Excel。', ed: 'Extract PDF tables/text rows into Excel.',
    options: [
      sel('mode', '模式', 'Mode', [['table', '表格提取（推荐）', 'Table (recommended)'], ['layout', '保留分行', 'Keep lines']], 'table'),
      txt('pages', '页码（留空全部）', 'Pages (blank all)', '', '1-3,5', '1-3,5'),
      pw(),
    ],
  }),
  C('pdf-to-ppt', 'pdf', 'P03', 'PDF 转 PPT', 'PDF to PowerPoint', 'pdfs', false, {
    d: 'PDF 每页转成一页幻灯片（整页高清图）。', ed: 'Turn each PDF page into a slide image.',
    options: [
      txt('pages', '页码（留空全部）', 'Pages (blank all)', '', '1-3,5', '1-3,5'),
      num('dpi', '图片清晰度（DPI）', 'Image DPI', 150, '72–300', 72, 300),
      pw(),
    ],
  }),
  C('pdf-extract-text', 'pdf', 'P04', '提取文字', 'Extract text', 'pdfs', false, {
    d: '把 PDF 中的文字提取为 TXT。', ed: 'Extract PDF text to a TXT file.',
    options: [
      txt('pages', '页码（留空全部）', 'Pages (blank all)', '', '1-3,5', '1-3,5'),
      sw('merge', '连起来读更顺', 'Read continuously', true),
      pw(),
    ],
  }),
  C('pdf-extract-images', 'pdf', 'P05', '提取 PDF 图片', 'Extract images', 'pdfs', false, {
    d: '提取 PDF 内嵌图片；无内嵌图时明确提示。', ed: 'Extract embedded PDF images; falls back to page renders with a warning.',
    options: [
      txt('pages', '页码（留空全部）', 'Pages (blank all)', '', '1-3,5', '1-3,5'),
      sw('pageRenders', '整页截图（不提取内嵌图）', 'Render full pages instead', false),
      pw(),
    ],
  }),
  C('pdf-merge', 'pdf', 'P06', '合并 PDF', 'Merge PDFs', 'pdfs', true, {
    d: '把多个 PDF 按顺序合成一个，并可为每个源文件加顶级书签。', ed: 'Merge PDFs in the listed order and optionally add a top-level bookmark per source file.',
    options: [
      txt('filename', '输出文件名', 'Output name', '合并文档', '合并文档', 'merged'),
      sw('addBookmarks', '按源文件加书签', 'Add bookmarks per source file', true),
      sw('keepSourceBookmarks', '保留源文件原有书签（嵌套在文件名书签下）', 'Keep source bookmarks (nested under each file)', true),
      pw(),
    ], order: true,
  }),
  C('pdf-split', 'pdf', 'P07', '拆分 PDF', 'Split PDF', 'pdfs', false, {
    d: '按页、每 N 页、页码范围或按书签拆分成多个文件。', ed: 'Split by page, every N pages, ranges or bookmarks.',
    options: [
      sel('mode', '方式', 'Mode', [['each', '每页一个文件', 'One per page'], ['every', '每 N 页一个', 'Every N pages'], ['ranges', '按页码范围', 'By ranges'], ['bookmarks', '按书签拆分', 'By bookmarks']], 'each'),
      num('every', '每 N 页', 'Every N pages', 2, '', 1, 1000),
      txt('ranges', '页码范围（逗号分隔）', 'Ranges (comma separated)', '', '1-3,5', '1-3,5'),
      pw(),
    ],
  }),
  C('pdf-organize', 'pdf', 'P08', '页面整理', 'Organize pages', 'pdfs', false, {
    d: '重排、删除、旋转、提取 PDF 页面，另存副本。', ed: 'Reorder, delete, rotate and extract PDF pages.',
    options: [
      txt('order', '页面顺序（如 3,1,2-4）', 'Page order (e.g. 3,1,2-4)', '', '', ''),
      txt('deletePages', '删除页码（如 2,5-6）', 'Delete pages (e.g. 2,5-6)', '', '', ''),
      num('rotate', '旋转度数（0/90/180/270）', 'Rotate degrees', 0, '', 0, 270),
      txt('filename', '输出文件名', 'Output name', '', '', ''),
      pw(),
    ],
  }),
  C('pdf-compress', 'pdf', 'P09', '压缩 PDF', 'Compress PDF', 'pdfs', false, {
    d: '把 PDF 压到更小：可选目标大小与是否保留文字层。保留文字层时只重编码图片、不把页面转成图片；关掉后强压可能栅格化（不可搜索/复制，结果里会说明）。本身已经很小会提示无需压缩。', ed: 'Shrink a PDF: optionally set a target size and choose whether to keep the text layer. When keeping it, only images are re-encoded — pages are not rasterised; turning it off may rasterise (the text becomes unsearchable/unselectable and the result says so). A PDF that is already small reports that no compression was needed.',
    options: [
      sel('preset', '压缩档位', 'Preset', [['light', '更清晰', 'Clearer'], ['balanced', '均衡（推荐）', 'Balanced'], ['small', '更小', 'Smaller'], ['strong', '强压缩', 'Strong']], 'balanced'),
      num('targetSize', '目标大小（KB，0=不设目标）', 'Target size (KB, 0 = no target)', 0, 'KB', 0, 1000000),
      sw('keepTextLayer', '保留文字层（不栅格化页面）', 'Keep the text layer (never rasterise pages)', true),
      pw(),
    ],
  }),
  C('pdf-encrypt', 'pdf', 'P10', '加密 PDF', 'Encrypt PDF', 'pdfs', true, {
    d: '给 PDF 加打开密码与使用限制；源文件已加密时可在「打开密码」填写，密码不记录。', ed: 'Add an open password and permissions; use "Open password" if the source is already encrypted. Passwords are never stored.',
    options: [
      txt('userPassword', '打开密码', 'Open password', '', '至少 8 位', '8+ characters'),
      txt('ownerPassword', '权限密码（可选）', 'Owner password (optional)', '', '', ''),
      sw('allowPrinting', '允许打印', 'Allow printing', true),
      sw('allowCopying', '允许复制文字', 'Allow copying', true),
      sw('allowEditing', '允许编辑与批注', 'Allow editing', true),
      pw(),
    ],
  }),
  C('pdf-remove-password', 'pdf', 'P11', '解除密码与限制', 'Remove password', 'pdfs', true, {
    d: '已知密码时移除打开密码与限制，不破解。', ed: 'Remove the open password/permissions with the known password; no guessing.',
    options: [txt('password', '当前打开密码', 'Current open password', '', '', '')],
  }),
  C('pdf-watermark', 'pdf', 'P12', 'PDF 加水印', 'Watermark PDF', 'pdfs', true, {
    d: '给 PDF 页加文字水印，另存副本。', ed: 'Add a text watermark to PDF pages.',
    options: [
      txt('text', '水印文字', 'Watermark text', '仅供内部使用', '水印文字', 'Watermark'),
      num('opacity', '不透明度（0–1）', 'Opacity (0–1)', 0.15, '', 0.02, 1),
      num('fontSize', '字号', 'Font size', 48, 'pt', 8, 200),
      txt('color', '颜色', 'Color', '#888888', '#888888', '#888888'),
      sel('position', '位置', 'Position', [['center', '居中', 'Center'], ['tile', '平铺', 'Tile']], 'center'),
      num('rotation', '角度', 'Rotation', 45, '°', -90, 90),
      pw(),
    ],
  }),
  C('pdf-page-numbers', 'pdf', 'P13', '加页码', 'Add page numbers', 'pdfs', false, {
    d: '给 PDF 添加页码，另存副本；可指定页码范围（如 2-48，封面不编号）。', ed: 'Add page numbers to a PDF copy; optionally limit the page range (e.g. 2-48 to leave the cover unnumbered).',
    options: [
      sel('format', '样式', 'Style', [['n', '1, 2, 3', '1, 2, 3'], ['n/N', '1 / N', '1 / N'], ['zh', '第 X 页', 'Page X (zh)'], ['zhN', '第 X 页 / 共 M 页', 'Page X of M (zh)'], ['en', 'Page X of Y', 'Page X of Y']], 'n/N'),
      txt('pages', '页码范围（留空全部，如 2-48）', 'Page range (blank = all, e.g. 2-48)', '', '1-3,5', '1-3,5'),
      num('start', '起始编号', 'Start number', 1, '', 0, 100000),
      sel('position', '位置', 'Position', [['bottom-center', '底部居中', 'Bottom center'], ['bottom-right', '底部右侧', 'Bottom right'], ['top-center', '顶部居中', 'Top center']], 'bottom-center'),
      num('fontSize', '字号', 'Font size', 10, 'pt', 6, 48),
      pw(),
    ],
  }),
  C('pdf-metadata', 'pdf', 'P14', '编辑文件信息', 'Edit metadata', 'pdfs', true, {
    d: '修改 PDF 的标题、作者等信息，不改页面内容。编辑时会移除 XMP 元数据（避免残留旧电脑名）；开启「先清空原有信息」可把创建工具/生成器等一并清掉再写入。对已加密 PDF 编辑后输出不保留加密（结果里会提示，请重新加密）。', ed: 'Edit PDF metadata without changing page content. Editing removes XMP metadata (avoiding stale computer names); turn on "Clear existing metadata first" to wipe creator/producer and the rest before writing. Editing an encrypted PDF produces an unencrypted copy (the result says so — re-encrypt afterwards).',
    options: [
      txt('title', '标题', 'Title', '', '', ''),
      txt('author', '作者', 'Author', '', '', ''),
      txt('subject', '主题', 'Subject', '', '', ''),
      txt('keywords', '关键词', 'Keywords', '', '', ''),
      sw('clearAll', '先清空原有信息（含创建工具/生成器），再写入下面填写的内容', 'Clear existing metadata first (including creator/producer), then apply the values below', false),
      pw(),
    ],
  }),
  C('pdf-repair', 'pdf', 'P15', '修复 PDF', 'Repair PDF', 'pdfs', true, {
    d: '检查并尽量修复结构损坏的 PDF：逐页判断可读性；可选择只保留可读页后另存。原文件不动。', ed: 'Inspect and try to salvage a damaged PDF: checks readability page by page and can keep only readable pages in a new copy. The original stays untouched.',
    options: [
      sel('mode', '方式', 'Mode', [['repair', '尽量修复全部页面', 'Repair all pages where possible'], ['keepReadable', '只保留可读页', 'Keep readable pages only']], 'repair'),
      pw(),
    ],
  }),
  C('pdf-fill-form', 'pdf', 'P16', '填写表单', 'Fill form', 'pdfs', false, {
    d: '填写 PDF 表单域，另存可继续编辑或固定内容副本。', ed: 'Fill PDF form fields and save a new copy.',
    options: [
      area('fields', '字段（每行 字段名=值）', 'Fields (one per line name=value)', '', '姓名=张三\n日期=2026-01-01', 'name=value'),
      sw('flatten', '固定内容（不再可填）', 'Flatten form', false),
      pw(),
    ],
  }),
  C('pdf-annotate', 'pdf', 'P17', '批注与签名', 'Annotate & sign', 'pdfs', false, {
    d: '在高亮/批注文本框/签名图（可选）后另存副本。', ed: 'Add highlights, note boxes and an optional signature image.',
    options: [
      area('notes', '文本框（每行：页, x, y, 文字；x/y 为 0–1 归一化）', 'Text notes (page,x,y,text; x/y 0–1)', '', '1,0.1,0.1,已阅', '1,0.1,0.1,Reviewed'),
      txt('signatureImage', '签名图片路径（PNG，可选）', 'Signature image path (PNG, optional)', '', '', ''),
      pw(),
    ],
  }),
  C('pdf-inspect', 'pdf', 'P18', 'PDF 体检', 'Inspect PDF', 'pdfs', true, {
    d: '只读体检、不修改原文件：页数与页面尺寸（pt/mm、尺寸分布、混合尺寸标记）、是否加密与能否打开、元数据、书签数量与层级、表单字段、图片数量、字体嵌入、链接注释与空白页（保守规则）。报告写 <原名>.report.md|txt|json，判定口径写在报告里；加密 PDF 无密码时只报加密与无法打开，不猜测内容。',
    ed: 'Read-only inspection that never modifies the original: pages and page sizes (pt/mm, size distribution, mixed-size flag), encryption and whether it opens, metadata, bookmark count and depth, form fields, image count, font embedding, link annotations and blank pages (conservative rules). Writes <name>.report.md|txt|json with the rules documented in the report; an encrypted PDF without a password is reported as encrypted and unreadable, without guessing.',
    options: [
      sel('report', '报告格式', 'Report format', [['md', 'Markdown', 'Markdown'], ['txt', 'TXT 文本', 'TXT'], ['json', 'JSON', 'JSON']], 'md'),
      txt('password', '打开密码（可选）', 'Open password (optional)', '', '仅用于打开加密 PDF，不会写入报告', 'Only used to open encrypted PDFs; never written to the report'),
    ],
  }),
  C('pdf-to-markdown', 'pdf', 'P19', 'PDF 转 Markdown', 'PDF to Markdown', 'pdfs', true, {
    d: '把文字型 PDF 转成 Markdown（标题/段落/列表/表格尽力而为）。扫描页没有文字层时，可开启「扫描页先 OCR」（需要文字识别组件）；输出为 <原名>.md。', ed: 'Convert a text-based PDF to Markdown (headings, paragraphs, lists and tables are best effort). For scanned pages without a text layer, turn on "OCR scanned pages" (requires the OCR component). Output: <name>.md.',
    options: [
      sw('ocrScanned', '扫描页先 OCR（需要文字识别组件）', 'OCR scanned pages (needs OCR component)', false),
      sw('mergeParagraphs', '按行距合并段落', 'Merge paragraphs by line spacing', true),
      pw(),
    ],
  }),
  C('pdf-bookmarks', 'pdf', 'P20', 'PDF 书签', 'PDF bookmarks', 'pdfs', false, {
    d: '提取 PDF 书签为 JSON/TXT；用 JSON 编辑书签并另存带书签的副本（层级/页码从 1 起）。合并 PDF 可在「合并 PDF」勾选带书签，按书签拆分用「拆分 PDF」的「按书签」方式。', ed: 'Extract PDF bookmarks to JSON/TXT, or edit them from JSON and save a new copy with bookmarks (levels and pages start at 1). Turn on bookmarks in "Merge PDFs", and use "By bookmarks" in "Split PDF".',
    options: [
      sel('action', '操作', 'Action', [['extract', '提取书签', 'Extract'], ['edit', '编辑并写回书签', 'Edit and write back']], 'extract'),
      sel('format', '提取格式', 'Extract format', [['json', 'JSON', 'JSON'], ['txt', 'TXT 文本', 'TXT']], 'json'),
      area('bookmarks', '书签（JSON：title/page/level，页码与层级从 1 起）', 'Bookmarks (JSON: title/page/level, 1-based)', '', '[{"title":"第一章","page":1,"level":1}]', '[{"title":"Chapter 1","page":1,"level":1}]'),
      pw(),
    ],
  }),
  C('pdf-fill-batch', 'pdf', 'P21', '表单批量填写', 'Fill form from table', 'any', true, {
    d: '用 CSV/Excel 批量填写同一份 PDF 表单：表头按字段名匹配，一行生成一份 PDF，并输出字段匹配报告。把模板 PDF 与数据表（CSV/XLSX）一起选入即可，第一份 PDF 为模板、第一份表格为数据。', ed: 'Fill one PDF form from a CSV/Excel table: column headers match field names, one row produces one PDF, and a field-matching report is written. Select the template PDF together with the data table (CSV/XLSX); the first PDF is the template and the first spreadsheet the data.',
    options: [
      txt('nameColumn', '输出文件名取哪一列（留空自动）', 'Column for output file name (blank = auto)', '', '留空自动找 文件名/name/filename', 'blank = look for name/filename'),
      sw('flatten', '固定内容（不再可填）', 'Flatten form', false),
      sw('matchLoose', '宽松匹配字段名（忽略空格/大小写）', 'Loose field-name matching (ignore spaces/case)', true),
      pw(),
    ],
  }),
  C('pdf-visual-organize', 'pdf', 'P22', '页面可视化整理', 'Visual page organizer', 'pdfs', true, {
    d: '缩略图工作台：拖拽/按钮调整页面顺序、旋转、删除、切分，也可把多个 PDF 合并/插入后另存（不覆盖原文件）。缩略图上限 300 页。', ed: 'Thumbnail workbench: reorder pages by drag or buttons, rotate, delete and split; merge/insert multiple PDFs and save a new copy (originals untouched). Up to 300 pages.',
    options: [
      area('plan', '页面计划（由工作台写入的 JSON）', 'Page plan (JSON written by the workbench)', '', '{"pages":[{"source":0,"page":1,"rotate":0}],"splits":[2]}', '{"pages":[{"source":0,"page":1,"rotate":0}],"splits":[2]}'),
      pw(),
    ],
  }),
  C('pdf-stamp-batch', 'pdf', 'P23', '无框表单套打（按坐标）', 'Stamp at fixed positions', 'any', true, {
    d: '给没有表单框的 PDF 模板按坐标批量套打（如家长通知书、编号签收页）：模板 PDF + 数据表（CSV/Excel）+ 位置模板 JSON。先用「生成坐标网格」量好坐标：x/y 单位 mm，原点为页面左上角；空值不画、保持模板原样；输出每行一份可搜索 PDF + 套打报告。适合没有 AcroForm 的模板。', ed: 'Batch-stamp a PDF template that has no form fields at fixed coordinates (e.g. parent notices, numbered receipt pages): template PDF + data table (CSV/Excel) + layout JSON. Measure coordinates first with the grid action: x/y are mm from the top-left corner; empty values are left untouched; one searchable PDF per row plus a stamping report. For templates without AcroForm fields.',
    options: [
      sel('action', '操作', 'Action', [['stamp', '批量套打', 'Stamp rows'], ['grid', '生成坐标网格（量坐标用，只需 PDF）', 'Create coordinate grid (PDF only)']], 'stamp'),
      area('layout', '位置模板（JSON：fields 数组，column/page/x/y/size/align；x,y 为 mm，原点左上）', 'Layout (JSON: fields array with column/page/x/y/size/align; x,y in mm from top-left)', '', '{"fields":[{"column":"姓名","page":1,"x":20,"y":30,"size":14},{"column":"分数","page":1,"x":20,"y":45,"size":12}]}', '{"fields":[{"column":"Name","page":1,"x":20,"y":30,"size":14}]}'),
      txt('nameColumn', '输出文件名模板（可用 {列名}，留空自动找 文件名/name/filename 列，否则 行N）', 'Output name template (use {column}; blank = auto 文件名/name/filename, else RowN)', '', '例：{班级}-{学号}-{姓名}-家长通知书', 'e.g. {Class}-{ID}-{Name}-notice'),
      pw(),
    ],
  }),
  // ───────── Office 10 ─────────
  C('docx-compress', 'office', 'O01', 'Word 压缩', 'Compress Word', 'docx', true, {
    d: '重新打包 Word 文件，或连同内嵌图片一起压缩；原文件不动。', ed: 'Repack a Word document, or also compress embedded images; your original stays untouched.',
    options: [
      sel('mode', '压缩方式', 'Mode', [['repack', '仅重新打包（无损）', 'Repack only (lossless)'], ['images', '同时压缩内嵌图片', 'Also compress embedded images']], 'repack'),
    ],
  }),
  C('pptx-compress', 'office', 'O02', 'PPT 压缩', 'Compress PowerPoint', 'pptx', true, {
    d: '重新打包 PPT 文件（保留备注、动画与母版），或连同内嵌图片一起压缩。', ed: 'Repack a PowerPoint file (keeps notes, animations and masters), or also compress embedded images.',
    options: [
      sel('mode', '压缩方式', 'Mode', [['repack', '仅重新打包（无损）', 'Repack only (lossless)'], ['images', '同时压缩内嵌图片', 'Also compress embedded images']], 'repack'),
    ],
  }),
  C('xlsx-compress', 'office', 'O03', 'Excel 压缩', 'Compress Excel', 'xlsx', true, {
    d: '重新打包 Excel 工作簿（不改里面的数据），或连同内嵌图片一起压缩。', ed: 'Repack an Excel workbook without touching your data, or also compress embedded images.',
    options: [
      sel('mode', '压缩方式', 'Mode', [['repack', '仅重新打包（无损）', 'Repack only (lossless)'], ['images', '同时压缩内嵌图片', 'Also compress embedded images']], 'repack'),
    ],
  }),
  C('office-to-pdf', 'office', 'O04', 'Office 转 PDF', 'Office to PDF', 'office', true, {
    d: '把 Word/Excel/PPT 转成 PDF。', ed: 'Convert Office files to PDF.',
    component: 'C2', options: [],
  }),
  C('office-legacy-convert', 'office', 'O05', '旧版 Office 转换', 'Convert legacy Office', 'office-legacy', true, {
    d: '把 .doc/.xls/.ppt 转成新格式或 PDF。', ed: 'Convert legacy Office formats to new formats or PDF.',
    component: 'C2',
    options: [sel('target', '目标格式', 'Target', [['same', '同类型新版格式（推荐）', 'Same-type modern format'], ['pdf', 'PDF', 'PDF']], 'same')],
  }),
  C('pptx-organize', 'office', 'O06', '演示文稿整理', 'Organize slides', 'pptx', false, {
    d: '重排、提取、拆分演示文稿幻灯片，另存副本。', ed: 'Reorder, extract and split PowerPoint slides.',
    options: [
      sel('mode', '操作', 'Mode', [['reorder', '重排', 'Reorder'], ['extract', '提取为新文件', 'Extract'], ['split', '拆分', 'Split']], 'extract'),
      txt('order', '顺序（如 2,1,3 或 3-5）', 'Order (e.g. 2,1,3 or 3-5)', '', '', ''),
    ],
  }),
  C('table-convert', 'office', 'O07', '表格转换', 'Convert tables', 'tables', true, {
    d: 'Excel（.xlsx）↔ CSV / TSV 互转；输入编码自动识别（UTF-8 / UTF-16LE / GB18030），输出 UTF-8。默认把 Excel 导出为 CSV；CSV/TSV 选 xlsx 则转成 Excel（不产生公式）。CSV 只保留纯数据，不保留颜色、合并单元格与公式；Excel 公式单元格取其计算结果（无缓存结果时留空并提示）。CSV 用「CSV 分隔符」选项、行尾 CRLF 并可按开关写 BOM；TSV 固定制表符、行尾 LF、不带 BOM。导出 CSV/TSV 时开启「公式注入防护」会给以 = + - @ 或制表符/回车开头的文本前加单引号（纯数字如 -5 除外）；写入 Excel 时不做改写。 CSV/TSV 转 Excel 时：像 95、88.5 这样的纯数字、以及 ¥/￥ 前缀或带千分位逗号的金额（¥1,286,450.30、1,234.56）会写成数值（可求和/平均，不保留原格式）；带前导零的 0301、超过 15 位的号码（身份证/电话）或「—」保持文本；可用「跳过前 N 行」去掉标题行，用「强制文本列」保护学号、身份证等列（填列名或从 1 起的列号，逗号分隔）。空工作簿/空文件会明确提示。',
    ed: 'Convert Excel (.xlsx) ↔ CSV / TSV. Input encoding is auto-detected (UTF-8 / UTF-16LE / GB18030); output is UTF-8. Default exports Excel to CSV; choose xlsx for CSV/TSV input (no formulas). In CSV/TSV → Excel, plain numbers like 95 or 88.5 and amounts with a ¥/￥ prefix or thousands separators (¥1,286,450.30, 1,234.56) become real numeric cells (summable; original formatting is not kept); leading-zero IDs like 0301, numbers longer than 15 digits (ID/phone) and dashes like — stay text. Use "Skip first N rows" to drop title rows and "Force text columns" to protect student IDs etc. (column names or 1-based indexes, comma separated). CSV keeps plain data only (no styles, merged cells or formulas); Excel formulas use the cached result (empty with a warning when none). CSV uses the CSV separator option, CRLF line endings and an optional BOM; TSV always uses tabs, LF endings and no BOM. With formula-injection protection on, exported CSV/TSV text starting with = + - @ or tab/CR gets a leading apostrophe (plain numbers like -5 stay); cells written to Excel are never rewritten. Empty workbooks/files are reported clearly.',
    options: [
      sel('to', '目标格式', 'Target format', [['csv', 'CSV（Excel → CSV）', 'CSV (Excel → CSV)'], ['tsv', 'TSV（制表符分隔）', 'TSV (tab separated)'], ['xlsx', 'Excel（.xlsx）', 'Excel (.xlsx)']], 'csv'),
      sel('sheet', '工作表（仅 Excel 转出时生效）', 'Worksheet (Excel → CSV/TSV only)', [['all', '全部工作表（每表一个文件）', 'All sheets (one file each)'], ['first', '只导出第一个工作表', 'First sheet only']], 'all'),
      sel('sep', 'CSV 分隔符', 'CSV separator', [['comma', '逗号 ,', 'Comma ,'], ['tab', '制表符', 'Tab'], ['semicolon', '分号 ;', 'Semicolon ;']], 'comma'),
      sw('bom', 'CSV 带 BOM（Excel 打开更友好）', 'Add BOM to CSV (friendlier in Excel)', true),
      sw('safe', '公式注入防护（导出 CSV/TSV 时）', 'Formula-injection protection (CSV/TSV export)', true),
      num('skipRows', '跳过前 N 行（CSV/TSV 与 xlsx 输入均生效）', 'Skip first N rows (CSV/TSV and xlsx input)', 0, '行', 0, 1000),
      txt('textColumns', '强制文本列（列名或 1 起列号，逗号分隔；CSV/TSV→Excel）', 'Force text columns (names or 1-based indexes, comma separated; CSV/TSV → Excel)', '', '例：学号,身份证,4', 'e.g. StudentID, 4'),
    ],
  }),
  C('office-to-image', 'office', 'O08', 'Office 转图片', 'Office to images', 'office', true, {
    d: '把 Word/PPT/Excel 先转成 PDF 再逐页导出图片（需要已安装 Office 转换组件）。', ed: 'Convert Word/PPT/Excel to PDF first, then export each page as an image (requires the Office conversion component).',
    component: 'C2',
    options: [
      sel('format', '图片格式', 'Image format', [['png', 'PNG', 'PNG'], ['jpeg', 'JPEG', 'JPEG']], 'png'),
      num('dpi', '清晰度（DPI）', 'Resolution (DPI)', 150, '72–300', 72, 300),
    ],
  }),
  C('office-to-text', 'office', 'O09', 'Office 转文本', 'Office to text', 'office', true, {
    d: '提取 Office 文本：.docx 直接解析段落与表格；其他格式经 Office 转换组件转 PDF 后提取文字（图片/公式/批注可能丢失）。', ed: 'Extract Office text: .docx is parsed directly (paragraphs and tables); other formats go through the Office conversion component to PDF and then to text (images/formulas/comments may be lost).',
    options: [
      sw('tabular', '表格用制表符分行', 'Tables as tab-separated rows', true),
    ],
  }),
  C('table-merge', 'office', 'O10', '跨表合并/对账/脱敏', 'Merge, compare & mask tables', 'tables', true, {
    d: '把多张 Excel/CSV 合在一起：纵向拼接（append）、按关键列带出另一张表的列（join）、按关键列对比两表生成对账差异清单（diff：输出 仅在主表 / 仅在附表 / 不一致 三个工作表）、按列脱敏（mask：手机号/姓名/地址/邮箱/身份证/银行卡/全部）。保留 0301 前导零与长号码文本；append/join 会把 ≤9 位有效数字的金额（含 ¥ 与千分位）恢复为可求和的数值，diff 按数值等价（100=100.00、¥120.50=120.5）；合并单元格只取左上主格；xlsx 可用「跳过前 N 行」跳过标题行；不修改原文件。', ed: 'Combine Excel/CSV files: append rows; join columns from another table by a key; diff two tables by key into three sheets (only in main / only in other / mismatched) with numeric equivalence (100 = 100.00, ¥120.50 = 120.5) and duplicate keys paired in order (no rows dropped); mask columns (phone/name/address/email/ID/bank card/all). Leading-zero IDs and long numbers stay text; append/join restore amounts up to 9 significant digits (incl. ¥ and thousands separators) as numbers; merged cells keep only the top-left value; xlsx input can skip leading title rows; originals untouched.',
    options: [
      sel('action', '操作', 'Action', [['append', '纵向拼接（多表合一）', 'Append rows'], ['join', '按关键列合并（带出附表列）', 'Join by key'], ['diff', '按关键列对账（差异清单）', 'Diff by key'], ['mask', '按列脱敏', 'Mask columns']], 'append'),
      txt('keyColumn', '关键列（join/diff 必填，如 学号、运单号）', 'Key column (required for join/diff, e.g. StudentID, tracking no.)', '', '', ''),
      txt('valueColumns', '附加/比对列（join=附表要带入的列；diff=要比对的列；逗号分隔，留空=自动）', 'Value columns (join = columns from the other table; diff = columns to compare; comma separated, blank = auto)', '', '', ''),
      txt('maskColumns', '要脱敏的列（mask 必填，逗号分隔）', 'Columns to mask (required for mask, comma separated)', '', '', ''),
      sel('maskMode', '脱敏方式（mask）', 'Mask mode (mask)', [['auto', '自动识别（手机号/姓名/地址/邮箱/身份证/银行卡）', 'Auto-detect'], ['phone', '手机号', 'Phone'], ['name', '姓名', 'Name'], ['address', '地址', 'Address'], ['email', '邮箱', 'Email'], ['idcard', '身份证', 'ID number'], ['bankcard', '银行卡号', 'Bank card'], ['full', '全部 ***', 'All ***']], 'auto'),
      txt('outputName', '输出文件名（可留空）', 'Output name (optional)', '', '', ''),
      num('skipRows', '跳过前 N 行（仅 xlsx 输入，配合多行表头）', 'Skip first N rows (xlsx input only; for multi-row headers)', 0, '行', 0, 1000),
    ],
  }),
  // ───────── OCR 4 ─────────
  C('ocr-recognize', 'ocr', 'R01', '文字识别', 'Recognize text', 'images-pdf', true, {
    d: '使用本机系统识别把图片/扫描 PDF 转成 TXT、Word 或可搜索 PDF；运行后可在结果区对 TXT/Word 做校对（可搜索 PDF 暂不支持文字回写）。', ed: 'Use system OCR to convert images/scanned PDFs to TXT, Word or searchable PDF; after the run, TXT/Word results can be proofread in the result area (searchable PDF text is not rewritten yet).',
    options: [
      sel('format', '输出', 'Output', [['txt', 'TXT 文本', 'TXT'], ['docx', 'Word 文档', 'Word'], ['pdf', '可搜索 PDF', 'Searchable PDF']], 'txt'),
      txt('languages', '语言（逗号分隔，可多选）', 'Languages (comma separated, multiple allowed)', 'zh-Hans,en-US', '', ''),
      txt('pages', '页码范围（PDF，留空全部）', 'Pages (PDF, blank for all)', '', '1-3,5', '1-3,5'),
      sw('skipTextPages', '跳过已有文字层的页面', 'Skip pages that already have a text layer', true),
      pw(),
    ],
  }),
  C('ocr-scan', 'ocr', 'R02', '扫描件工作流', 'Scan workflow', 'images-pdf', true, {
    d: '整理、识别并输出可搜索 PDF 或文本；「整理」只做 90° 旋转与对比度增强，不会自动拉直倾斜/去阴影。运行后可在结果区对 TXT/Word 做校对。', ed: 'Enhance, recognize and produce a searchable PDF/text. "Enhance" only does 90° rotation and contrast; it does not deskew tilted scans or remove shadows. TXT/Word results can be proofread in the result area.',
    options: [
      sel('format', '输出', 'Output', [['pdf', '可搜索 PDF', 'Searchable PDF'], ['txt', 'TXT 文本', 'TXT'], ['docx', 'Word 文档', 'Word']], 'pdf'),
      txt('languages', '语言（逗号分隔，可多选）', 'Languages (comma separated, multiple allowed)', 'zh-Hans,en-US', '', ''),
      txt('pages', '页码范围（PDF，留空全部）', 'Pages (PDF, blank for all)', '', '1-3,5', '1-3,5'),
      sw('skipTextPages', '跳过已有文字层的页面', 'Skip pages that already have a text layer', true),
      sw('enhance', '整理（旋转 90° 摆正 / 增强对比，不自动纠偏）', 'Enhance (rotate 90° / contrast; no auto-deskew)', true),
      pw(),
    ],
  }),
  C('ocr-table', 'ocr', 'R03', '表格识别', 'Table OCR', 'images-pdf', true, {
    d: '把图片/扫描件 PDF 里的表格识别为 Excel（启发式：合并单元格/多表头尽力而为，结果请核对；每页一个工作表）。', ed: 'Recognize tables from images/scanned PDFs into Excel (heuristic: merged cells and multi-row headers are best effort — verify the output; one sheet per page).',
    options: [txt('languages', '语言（逗号分隔）', 'Languages', 'zh-Hans,en-US', '', ''), txt('pages', '页码范围（PDF，留空全部）', 'Pages (PDF, blank for all)', '', '1-3,5', '1-3,5'), pw()],
  }),
  C('ocr-extract', 'ocr', 'R04', '字段抽取（订单/发票）', 'Extract fields (orders/invoices)', 'images-pdf', true, {
    d: '从图片/扫描件 PDF 里识别文字并按规则抽取订单号、运单号、金额、税额、价税合计、发票号码、开票日期、销售方、购买方，汇总成 Excel（启发式，请核对；需要系统文字识别组件）。「金额」优先取价税合计（含税），其次合计/金额/¥；中英文标签均可识别，抽不到留空并在结果里标注。', ed: 'OCR images/scanned PDFs and extract order no., tracking no., amount, tax, total-with-tax, invoice no., date and seller/buyer into an Excel summary (heuristic — verify; uses the system OCR component). "Amount" prefers the total including tax, then total/amount/currency amounts. Chinese/English labels are recognized; missing values stay empty and are flagged in the result.',
    options: [
      txt('types', '抽取字段（逗号分隔：订单号,运单号,金额,税额,价税合计,发票号码,开票日期,销售方,购买方）', 'Fields (comma separated: 订单号,运单号,金额,税额,价税合计,发票号码,开票日期,销售方,购买方)', '订单号,运单号,金额', '', ''),
      txt('languages', '语言（逗号分隔）', 'Languages', 'zh-Hans,en-US', '', ''),
      txt('pages', '页码范围（PDF，留空全部）', 'Pages (PDF, blank all)', '', '1-3,5', '1-3,5'),
      pw(),
    ],
  }),
  // ───────── Web 1 ─────────
  C('html-edit', 'web', 'W01', '编辑网页', 'Edit webpage', 'html', false, {
    d: '可视化编辑本地网页、文件夹或压缩包：改文字、换图、调样式后另存新文件；原文件不动。', ed: 'Visually edit a local page, folder or archive: change text, images and styles, then save a new copy. Your original stays untouched.',
    editor: 'html',
  }),
  // ───────── File 7 ─────────
  C('batch-rename', 'file', 'F01', '批量重命名', 'Batch rename', 'any', true, {
    d: '按查找替换/命名规则/前缀后缀/序号批量重命名，先预览；默认不覆盖，重名时可选择自动加序号或跳过。命名规则可用 {name} {index} {date} {parent} {ext}；原地重命名可在结果区撤销上一次；开启「去掉文件名里的空格」可一步清掉名字中的空格。', ed: 'Batch rename by find/replace, naming pattern, prefix/suffix and numbering with preview; never overwrites, and name conflicts can auto-number or be skipped. Patterns support {name} {index} {date} {parent} {ext}; an in-place rename can be undone once from the result area; "Remove spaces" strips spaces from the final name in the same step.',
    options: [
      txt('pattern', '命名规则（如 {name}_{index}、{date}_{name}；留空用下面规则）', 'Naming pattern (e.g. {name}_{index}, {date}_{name}; blank uses the rules below)', '', '可用：{name} {index} {index:3} {date} {parent} {ext}', 'Available: {name} {index} {index:3} {date} {parent} {ext}'),
      sw('cleanSpaces', '去掉文件名里的空格', 'Remove spaces from file names', false),
      txt('find', '查找', 'Find', '', '', ''),
      txt('replace', '替换为', 'Replace with', '', '', ''),
      txt('prefix', '前缀', 'Prefix', '', '', ''),
      txt('suffix', '后缀', 'Suffix', '', '', ''),
      num('start', '序号起始', 'Start number', 1, '', 0, 100000),
      num('step', '序号步长', 'Step', 1, '', 1, 1000),
      sw('useIndex', '加入序号', 'Add numbering', false),
      sw('dryRun', '仅预览（不改名）', 'Preview only', true),
      sw('inPlace', '原地重命名（不复制）', 'Rename in place', false),
      sel('conflictPolicy', '重名处理', 'On name conflict', [['suffix', '重名自动加序号', 'Auto-number duplicates'], ['skip', '重名跳过', 'Skip duplicates']], 'suffix', {
        zh: '目标位置已有同名文件时：自动加序号会另存为「名称-2」等且不覆盖；跳过则保留已有文件不动。',
        en: 'When the target already exists: auto-number saves as "name-2" etc. without overwriting; skip leaves the existing file untouched.',
      }),
    ],
  }),
  C('file-checksum', 'file', 'F02', '文件校验', 'File checksum', 'any', true, {
    d: '计算文件的 SHA-256 / SHA-1 / MD5 校验值（分块流式计算，只读、不改原文件），可与期望值比对并输出「校验报告.txt」。期望值每行一个：单文件可只填一个哈希；多文件请写「哈希 文件名」（空格分隔，按文件名匹配、不区分大小写、忽略目录），只写哈希的行在多文件时不参与比对（标记 unchecked 并提示）。期望值里的哈希长度必须与所选算法一致（SHA-256=64 位、SHA-1=40 位、MD5=32 位），长度不符的行会被忽略并提示。不填期望值只计算不比对。状态：matched（一致）/ mismatched（不一致）/ unchecked（未比对或未匹配）。',
    ed: 'Compute SHA-256 / SHA-1 / MD5 checksums (streamed in chunks, read-only, originals untouched), optionally compare with expected values, and write 校验报告.txt. One value per line: a single file may use a bare hash; for several files write "hash filename" (space separated, matched by file name, case-insensitive, directory ignored). Bare-hash lines are not used for multiple files (marked unchecked with a notice). Expected hashes must match the selected algorithm length (SHA-256=64, SHA-1=40, MD5=32) or the line is ignored with a notice. Empty expected values only compute. Status: matched / mismatched / unchecked.',
    options: [
      sel('algo', '校验算法', 'Algorithm', [['sha256', 'SHA-256（推荐）', 'SHA-256 (recommended)'], ['sha1', 'SHA-1（旧版校验）', 'SHA-1 (legacy)'], ['md5', 'MD5（仅兼容旧值，不安全）', 'MD5 (legacy, not secure)']], 'sha256'),
      area('expected', '期望值（可选，每行一个哈希，或「哈希 文件名」）', 'Expected values (optional: hash, or hash + filename per line)', '', '只填哈希（单文件）\n哈希 文件名（多文件）', 'hash only (single file)\nhash  filename (multiple files)'),
      sw('report', '输出校验报告 TXT', 'Write a summary TXT report', true),
    ],
  }),
  C('text-tidy', 'file', 'F03', '文本整理', 'Tidy text', 'texts', true, {
    d: '整理文本并另存 <原名>.tidy.txt（不覆盖原文件）：去行首尾空白、删空行、去重（保留首次）、排序、大小写、换行风格与统计；输入编码自动识别（UTF-8 / UTF-16LE / GB18030），输出 UTF-8。固定顺序：去空白 → 删空行 → 去重 → 排序（数字排序按行首数值升序，非数字行排在最后）→ 大小写（title 按空白分词、每词首字母大写）→ 换行（keep 保留原换行风格）。开启「Markdown 表格转 Excel」时：识别连续的 | 行且第二行为 --- 分隔行的表格块，每张表一个工作表写入 <原名>.xlsx（识别到表格时文本整理选项不生效）；没有表格则照常输出文本并说明。单文件上限 50 MB。',
    ed: 'Clean text and save a new <name>.tidy.txt (originals untouched): trim, remove blank lines, de-duplicate (keep first), sort, change case, line endings and stats; input encoding is auto-detected (UTF-8 / UTF-16LE / GB18030), output is UTF-8. Order: trim → drop empty → dedupe → sort (numeric uses the leading number, ascending, non-numeric lines last) → case (title capitalises each whitespace-separated word) → line endings (keep preserves the original style). With Markdown tables to Excel on: consecutive | rows whose second row is a --- separator become worksheets in <name>.xlsx (text options do not apply when tables are found); without tables it writes text as usual and says so. 50 MB per-file limit.',
    options: [
      sw('trim', '去行首尾空白', 'Trim each line', true),
      sw('dropEmpty', '删空行', 'Remove empty lines', true),
      sw('dedupe', '去重（保留首次）', 'Remove duplicates (keep first)', false),
      sel('sort', '排序', 'Sort', [['none', '不排序', 'None'], ['asc', '升序', 'Ascending'], ['desc', '降序', 'Descending'], ['num', '按数值升序', 'Numeric ascending']], 'none'),
      sel('case', '大小写', 'Case', [['none', '不变', 'Keep'], ['lower', '全小写', 'lowercase'], ['upper', '全大写', 'UPPERCASE'], ['title', '首字母大写', 'Title Case']], 'none'),
      sel('eol', '换行符', 'Line endings', [['keep', '保持原样', 'Keep original'], ['lf', 'LF（Unix）', 'LF (Unix)'], ['crlf', 'CRLF（Windows）', 'CRLF (Windows)']], 'keep'),
      sw('mdTable', 'Markdown 表格转 Excel（.xlsx）', 'Markdown tables to Excel (.xlsx)', false),
      sw('bom', '文本输出带 BOM', 'Add BOM to text output', false),
      sw('stats', '结果里给出行数 / 字符数 / 去重统计', 'Report line / character / dedupe stats', true),
    ],
  }),
  C('zip-tool', 'file', 'F04', 'ZIP 压缩与解压', 'ZIP pack & extract', 'any', true, {
    d: '打包文件/文件夹为 ZIP，或解压 ZIP（仅 ZIP：不支持加密与分卷，会明确报错；解压前校验路径，拒绝越界条目）。', ed: 'Pack files/folders into a ZIP, or extract a ZIP (ZIP only: encrypted and multi-volume archives are rejected with a clear error; extraction validates paths and rejects entries escaping the target).',
    options: [
      sel('action', '操作', 'Action', [['pack', '打包为 ZIP', 'Pack to ZIP'], ['unpack', '解压 ZIP', 'Extract ZIP']], 'pack'),
      txt('filename', '压缩包名称（打包时）', 'Archive name (packing)', '压缩包', '压缩包', 'archive'),
    ],
  }),
  C('file-duplicates', 'file', 'F05', '重复文件查找', 'Find duplicate files', 'any', true, {
    d: '找重复文件：默认按文件大小分组后再流式计算 SHA-256（完全相同）；可选「近似图片（dHash）」按汉明距离分组（近似模式只出报告、不移动——版式相同但内容不同的页面可能被误判），并可同时标出低清晰度图片。只报告或把多余副本移到指定文件夹，不删除；「每组保留哪一份」可选 输入顺序第一个 / 最新修改 / 最早修改。', ed: 'Find duplicate files: by default group by size then stream SHA-256 (exact copies); optionally group similar images by dHash Hamming distance (similar mode is report-only and never moves files — same-layout pages with different content can be false positives) and flag blurry images. Report only or move extra copies to a folder, never delete; choose which copy to keep: first in input order / newest / oldest.',
    options: [
      sel('action', '操作', 'Action', [['report', '只生成报告', 'Report only'], ['move', '把多余副本移到文件夹', 'Move extra copies']], 'report'),
      txt('moveDir', '移动目标文件夹（移动时必填）', 'Destination folder (required when moving)', '', '', ''),
      sel('match', '查重方式', 'Match mode', [['exact', '完全相同（SHA-256）', 'Exact (SHA-256)'], ['similar', '近似图片（dHash）', 'Similar images (dHash)']], 'exact'),
      num('threshold', '近似阈值（汉明距离 0–32，越大越宽松）', 'Similarity threshold (Hamming 0–32, larger = looser)', 8, '', 0, 32),
      sw('blurDetect', '同时标出低清晰度图片', 'Also flag blurry images', false),
      sel('keepBy', '每组保留哪一份', 'Which copy to keep', [['first', '输入顺序第一个', 'First in input order'], ['newest', '最新修改的', 'Newest'], ['oldest', '最早修改的', 'Oldest']], 'first'),
    ],
  }),
  C('qr-code', 'file', 'F06', '二维码', 'QR code', 'any', true, {
    d: '生成二维码 PNG（内容必填；把 CSV/Excel 一起选入则按表批量生成，每行一张并输出二维码汇总.txt），或从图片识别二维码并输出文本与识别汇总.txt。只识别单码、正对、清晰的图片，不识别条形码。', ed: 'Generate a QR code PNG from text (or select a CSV/Excel to batch-generate one PNG per row plus a QR summary.txt), or decode QR codes from images into text with a recognition summary.txt. Decoding supports a single, sharp, straight-on code; 1D barcodes are not supported.',
    min: 0,
    options: [
      sel('action', '操作', 'Action', [['generate', '生成二维码', 'Generate'], ['decode', '识别二维码', 'Decode']], 'generate'),
      area('text', '二维码内容（生成时必填）', 'QR content (required to generate)', '', '要写进二维码的文字或网址', 'Text or URL to encode'),
      num('size', '图片边长（像素）', 'Image size (px)', 256, 'px', 64, 2048),
      sel('level', '容错级别', 'Error correction', [['L', 'L（低，约 7%）', 'L (low, ~7%)'], ['M', 'M（中，约 15%，推荐）', 'M (medium, ~15%, recommended)'], ['Q', 'Q（较高，约 25%）', 'Q (quartile, ~25%)'], ['H', 'H（高，约 30%）', 'H (high, ~30%)']], 'M'),
      txt('contentColumn', '批量生成：内容列（留空自动找 内容/链接/url 列，否则第一列）', 'Batch generate: content column (blank = auto 内容/链接/url, else first column)', '', '', ''),
      txt('nameColumn', '批量生成：文件名列（留空自动找 文件名/name/编号 列，否则 qr-001…）', 'Batch generate: file name column (blank = auto 文件名/name/编号, else qr-001…)', '', '', ''),
    ],
  }),
  C('file-organize', 'file', 'F07', '按规则归类', 'Organize into folders', 'any', true, {
    d: '按规则把文件归到子文件夹：按扩展名、按修改时间的年/月，或自定义规则；先预览（默认只预览），开启移动后才移动，不删除。自定义规则每行「目标文件夹: 关键词, *.扩展名」，按文件名（含扩展名）从上到下第一条命中，未命中归入「未分类」；目标文件夹可用 `/` 建多级目录（如 财务/2026-11/发票）。', ed: 'File files into subfolders by extension, by modified date (year/month), or with custom rules. Preview by default; files move only when preview is off, and nothing is deleted. Custom rules: one per line, "Folder: keyword, *.ext"; the first match against the file name (with extension) wins, unmatched files go to "未分类". Target folders may be nested with / (e.g. Finance/2026-11/Invoices).',
    options: [
      sel('layout', '归类方式', 'Group by', [['ext', '按扩展名', 'Extension'], ['date', '按修改时间（年/月）', 'Modified date (year/month)'], ['custom', '自定义规则', 'Custom rules']], 'ext'),
      area('rules', '自定义规则（每行：目标文件夹: 关键词1, 关键词2, *.扩展名）', 'Custom rules (one per line: Folder: keyword1, keyword2, *.ext)', '', '01_问卷: 问卷, *.docx\n02_访谈: 访谈, *.txt', '01_Survey: survey, *.docx\n02_Interview: interview, *.txt'),
      sw('dryRun', '只预览（不移动，推荐先看）', 'Preview only (do not move)', true),
    ],
  }),
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
export const TOOL_COUNT = TOOLS.length;
export function getTool(id) { return TOOL_MAP[id] || null; }
export function defaultOptions(tool) {
  const def = {};
  for (const o of (tool.options || [])) def[o.key] = o.default;
  return def;
}
