# 指间轻转 · Windows 本机 OCR 助手（Windows.Media.Ocr，WinRT）
#
# 用法（Windows PowerShell 5.1 / PowerShell 7）：
#   powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ocr-win.ps1 <图片路径> [JSON 选项]
#   JSON 选项：{"languages":"zh-Hans,en-US"}（Windows 语言标签，需系统已安装对应 OCR 语言包）
# 输出（stdout，UTF-8 JSON，结构与 macOS 助手一致）：
#   {"text":"...","lines":[{"text":"...","confidence":null,"x":0.1,"y":0.8,"w":0.5,"h":0.05}]}
# 坐标说明：x / y / w / h 为 0..1 归一化值，原点在【左下角】；y = 1 - (top + height)。
# Windows OCR 不提供逐行置信度，confidence 固定为 null。
# 已知限制：Windows 10/11 专用；依赖系统已安装的 OCR 语言包（设置 → 时间和语言 → 语言 → 添加语言时启用“光学字符识别”）。
# 本脚本在 macOS 上编写，未在 Windows 实机执行验证。

param(
  [Parameter(Mandatory = $true)][string]$ImagePath,
  [string]$OptionsJson = '{}'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Write-Fail([string]$Message) {
  [Console]::Error.WriteLine("ocr-win: $Message")
  exit 1
}

try {
  $options = if ([string]::IsNullOrWhiteSpace($OptionsJson)) { $null } else { $OptionsJson | ConvertFrom-Json }
} catch {
  Write-Fail "invalid options json"
}

$languages = @()
if ($null -ne $options -and $null -ne $options.languages) {
  if ($options.languages -is [string]) {
    $languages = @($options.languages.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  } elseif ($options.languages -is [array]) {
    $languages = @($options.languages)
  }
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapTransform, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapAlphaMode, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.ExifOrientationMode, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.ColorManagementMode, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
  $null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

  # WinRT 的 IAsyncOperation<T> 需要转成 .NET Task 才能同步等待。
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  function Await($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
  }

  $fullPath = [System.IO.Path]::GetFullPath($ImagePath)
  if (-not [System.IO.File]::Exists($fullPath)) { Write-Fail "file not found: $fullPath" }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($fullPath)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])

  # 超过 OcrEngine.MaxImageDimension 的图片先等比缩小，否则 RecognizeAsync 会直接失败。
  $maxDim = [int][Windows.Media.Ocr.OcrEngine]::MaxImageDimension
  $rawW = [double]$decoder.PixelWidth
  $rawH = [double]$decoder.PixelHeight
  $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
  $longSide = [Math]::Max($rawW, $rawH)
  if ($maxDim -gt 0 -and $longSide -gt $maxDim) {
    $ratio = $maxDim / $longSide
    $transform.ScaledWidth = [uint32][Math]::Max(1, [Math]::Floor($rawW * $ratio))
    $transform.ScaledHeight = [uint32][Math]::Max(1, [Math]::Floor($rawH * $ratio))
  }

  $bitmap = Await ($decoder.GetSoftwareBitmapAsync(
      [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,
      [Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied,
      $transform,
      [Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,
      [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
  )) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $pixelW = [double]$bitmap.PixelWidth
  $pixelH = [double]$bitmap.PixelHeight
  if ($pixelW -le 0 -or $pixelH -le 0) { Write-Fail "invalid image size" }

  $engine = $null
  foreach ($lang in $languages) {
    try {
      $language = New-Object Windows.Globalization.Language($lang)
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
      if ($null -ne $engine) { break }
    } catch {
      # 该语言包未安装，尝试下一个
    }
  }
  if ($null -eq $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
  if ($null -eq $engine) {
    Write-Fail "no OCR language pack is installed (add a Windows language with OCR support in Settings > Time & Language > Language)"
  }

  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])

  $lines = New-Object System.Collections.ArrayList
  foreach ($line in $result.Lines) {
    $words = @($line.Words)
    if ($words.Count -eq 0) { continue }
    $text = [string]$line.Text
    if ([string]::IsNullOrWhiteSpace($text)) { continue }

    $minX = [double]::MaxValue
    $minY = [double]::MaxValue
    $maxX = [double]::MinValue
    $maxY = [double]::MinValue
    foreach ($word in $words) {
      $r = $word.BoundingRect
      if ($r.X -lt $minX) { $minX = $r.X }
      if ($r.Y -lt $minY) { $minY = $r.Y }
      if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
      if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
    }

    $x = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $minX / $pixelW)), 6)
    $w = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, ($maxX - $minX) / $pixelW)), 6)
    $h = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, ($maxY - $minY) / $pixelH)), 6)
    # Windows 的 BoundingRect 原点在左上角（y 向下），换算成与 macOS 一致的左下角原点。
    $y = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, 1.0 - ($maxY / $pixelH))), 6)

    $null = $lines.Add([ordered]@{
      text = $text
      confidence = $null
      x = $x
      y = $y
      w = $w
      h = $h
    })
  }

  $textAll = (@($lines | ForEach-Object { $_.text }) -join "`n")
  $out = [ordered]@{
    text = $textAll
    lines = @($lines)
  }
  $json = ConvertTo-Json -InputObject $out -Depth 6 -Compress
  [Console]::Out.WriteLine($json)
} catch {
  Write-Fail $_.Exception.Message
}
