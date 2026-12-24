// 指间轻转 · macOS 本机 OCR 助手（Vision VNRecognizeTextRequest）
//
// 用法：ocr-macos <图片路径> [JSON 选项]
//   JSON 选项：{"languages":"zh-Hans,en-US"}（逗号分隔的 Vision 语言代码，可省略）
// 输出（stdout，UTF-8 JSON）：
//   {"text":"整段文字（各行以 \n 连接）","lines":[{"text":"行文字","confidence":0.98,"x":0.1,"y":0.8,"w":0.5,"h":0.05}]}
//
// 坐标说明：x / y / w / h 均为相对整幅图像（已按 EXIF 方向摆正）的 0..1 归一化值，
// 原点在【左下角】（Vision boundingBox 的坐标系，y 向上）。调用方若使用左上角原点，
// 请换算：top = 1 - (y + h)。confidence 为 0..1。

import Foundation
import Vision
import ImageIO
import CoreGraphics

struct Options: Decodable {
    let languages: String?
}

struct OutputLine: Encodable {
    let text: String
    let confidence: Float
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct Output: Encodable {
    let text: String
    let lines: [OutputLine]
}

func fail(_ message: String, code: Int32 = 1) -> Never {
    let line = "ocr-macos: " + message + "\n"
    FileHandle.standardError.write(line.data(using: .utf8)!)
    exit(code)
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    fail("usage: ocr-macos <image-path> [options-json]")
}
let imagePath = args[1]

var options = Options(languages: nil)
if args.count >= 3, let data = args[2].data(using: .utf8) {
    do {
        options = try JSONDecoder().decode(Options.self, from: data)
    } catch {
        fail("invalid options json: \(error.localizedDescription)")
    }
}

let url = URL(fileURLWithPath: imagePath)
guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else {
    fail("cannot open image: \(imagePath)")
}
guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
    fail("cannot decode image: \(imagePath)")
}

// 读取 EXIF 方向并交给 Vision，避免手机拍摄的旋转照片被横着识别。
var orientation: CGImagePropertyOrientation = .up
if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
   let raw = props[kCGImagePropertyOrientation] as? UInt32,
   let decoded = CGImagePropertyOrientation(rawValue: raw) {
    orientation = decoded
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.minimumTextHeight = 0.0

if let rawLangs = options.languages {
    let langs = rawLangs
        .split(separator: ",")
        .map { String($0).trimmingCharacters(in: .whitespaces) }
        .filter { !$0.isEmpty }
    if !langs.isEmpty {
        var chosen = langs
        // 过滤掉当前系统不支持的代码，否则整个识别请求可能直接抛错。
        if #available(macOS 11.0, *) {
            if let supported = try? VNRecognizeTextRequest.supportedRecognitionLanguages(
                for: .accurate, revision: request.revision
            ) {
                let known = Set(supported.map { $0.lowercased() })
                let filtered = langs.filter { known.contains($0.lowercased()) }
                if !filtered.isEmpty { chosen = filtered }
            }
        }
        request.recognitionLanguages = chosen
    }
}

let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:])
do {
    try handler.perform([request])
} catch {
    fail("vision request failed: \(error.localizedDescription)")
}

var lines: [OutputLine] = []
for obs in (request.results ?? []) {
    guard let top = obs.topCandidates(1).first else { continue }
    let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { continue }
    let bb = obs.boundingBox
    lines.append(OutputLine(
        text: text,
        confidence: Float(top.confidence),
        x: Double(bb.origin.x),
        y: Double(bb.origin.y),
        w: Double(bb.size.width),
        h: Double(bb.size.height)
    ))
}

// 按从上到下、同一行内从左到右排序（top = 1 - (y + h)）。
lines.sort { a, b in
    let ta = 1.0 - (a.y + a.h)
    let tb = 1.0 - (b.y + b.h)
    if abs(ta - tb) > 0.004 { return ta < tb }
    return a.x < b.x
}

let output = Output(text: lines.map { $0.text }.joined(separator: "\n"), lines: lines)
let encoder = JSONEncoder()
encoder.outputFormatting = [.withoutEscapingSlashes]
do {
    let data = try encoder.encode(output)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
} catch {
    fail("encode failed: \(error.localizedDescription)")
}
