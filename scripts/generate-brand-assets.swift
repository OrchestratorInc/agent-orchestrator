// Regenerates every Orchestrator icon, logo and mascot file from two sources
// (see assets/brand/README.md):
//   the Ruto section below      the mark's geometry and colours, and the
//                               name's outlines; written out as the SVGs in
//                               assets/brand
//   assets/brand/AO.icon/icon.json  the app icon's tile and layout, an Icon Composer document
// Needs macOS 26+ with Xcode 26+ (ictool, actool). Run from anywhere:
//   swift scripts/generate-brand-assets.swift
// Outputs are committed. Never edit one by hand: change a source and rerun.
import AppKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
let fm = FileManager.default
let brand = root.appendingPathComponent("assets/brand")
let iconBundle = brand.appendingPathComponent("AO.icon")
let tmp = fm.temporaryDirectory.appendingPathComponent("ao-brand-\(ProcessInfo.processInfo.processIdentifier)")
try? fm.removeItem(at: tmp)
try fm.createDirectory(at: tmp, withIntermediateDirectories: true)
defer { try? fm.removeItem(at: tmp) }
let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!

// MARK: - Tools

@discardableResult
func run(_ executable: String, _ arguments: [String]) -> String {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: executable)
    process.arguments = arguments
    let pipe = Pipe()
    process.standardOutput = pipe
    process.standardError = pipe
    try! process.run()
    let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    process.waitUntilExit()
    guard process.terminationStatus == 0 else { fatalError("\(executable) \(arguments.joined(separator: " ")) failed:\n\(output)") }
    return output
}

func temporary(_ name: String) -> URL { tmp.appendingPathComponent(name) }

func write(_ data: Data, to relative: String) {
    let url = root.appendingPathComponent(relative)
    try! fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try! data.write(to: url)
    print("wrote \(relative)")
}

// MARK: - Ruto

// Ruto, the mark, drawn flat on a 1024 grid: one Sky body, two Ink eyes and a
// round-capped baton behind the hand. Only the baton changes with the
// background, Ink on light and white on dark. The eyes are never holes on a
// light background. assets/brand/README.md, "Using the mark", has the rules.

let sky = "#43B8F9", ink = "#121111", white = "#f6f5f4"
// Clockwise from the top left corner: the rounded top, the raised arm and
// hand, four legs, the trunk.
let bodyPath = "M295 352a28 28 0 0 1 28-28H663a28 28 0 0 1 28 28V476H727L746 412L808 430L787 529L745 561H691"
    + "V763H628V698H591V763H528V698H458V763H395V698H358V763H295V571H262V661H241L207 627V490Q207 476 221 476H295Z"
let eyes = [CGRect(x: 376, y: 434, width: 48, height: 54), CGRect(x: 562, y: 434, width: 48, height: 54)]
let eyeWidth = 48.0
// Shapes carry a stroke in their own colour, which softens every corner by
// half its width.
let softening = 7.0
let baton = (x1: 772.0, y1: 468.0, x2: 836.0, y2: 240.0, width: 30.0)
// Everything Ruto covers, and the rows the body alone covers, head to feet.
// Boxes and lockups centre on the body, not on everything Ruto covers: the
// baton and the raised arm pull that centre up and to the right, away from
// where the eye puts Ruto.
let markBounds = CGRect(x: 203.5, y: 225, width: 647.5, height: 541.5)
let bodyRows = (top: 320.5, bottom: 766.5)
let bodyMiddle = (x: 493.0, y: (bodyRows.top + bodyRows.bottom) / 2)

// "Orchestrator" in Geist SemiBold with kerning and -0.02em tracking, as
// outlines in font units (1000 to the em) so no output needs the font: the
// baseline is y 0, capitals are 710 tall, lowercase 534, and the ink spans
// x 43 to 5891.
let wordmark = (capHeight: 710.0, xHeight: 534.0, inkLeft: 43.0, inkRight: 5891.0, path: "M381 16Q276 16 200 -29Q124 -74 84 -156Q43 -239 43 -354Q43 -469 84 -552Q124 -636 200 -681Q276 -726 381 -726Q487 -726 563 -681Q639 -636 680 -552Q720 -469 720 -354Q720 -239 680 -156Q639 -74 563 -29Q487 16 381 16ZM381 -97Q478 -97 532 -164Q586 -232 586 -354Q586 -476 532 -544Q478 -613 381 -613Q286 -613 232 -544Q177 -476 177 -354Q177 -232 232 -164Q286 -97 381 -97ZM813 0V-534H933L936 -430Q952 -484 983 -509Q1014 -534 1064 -534H1113V-424H1063Q1002 -424 972 -396Q941 -369 941 -308V0ZM1394 12Q1314 12 1255 -22Q1196 -57 1164 -120Q1131 -183 1131 -267Q1131 -351 1164 -414Q1196 -477 1255 -512Q1314 -546 1394 -546Q1496 -546 1564 -493Q1631 -440 1643 -345L1511 -338Q1503 -389 1472 -416Q1440 -442 1394 -442Q1332 -442 1298 -396Q1264 -350 1264 -267Q1264 -184 1298 -138Q1332 -92 1394 -92Q1441 -92 1472 -119Q1504 -146 1511 -203L1643 -197Q1632 -101 1564 -44Q1497 12 1394 12ZM1712 0V-710H1840V-463Q1862 -505 1902 -526Q1942 -546 1992 -546Q2081 -546 2127 -490Q2173 -433 2173 -343V0H2045V-312Q2045 -442 1954 -442Q1901 -442 1870 -408Q1840 -374 1840 -309V0ZM2511 12Q2431 12 2372 -22Q2313 -57 2281 -120Q2249 -183 2249 -267Q2249 -351 2281 -414Q2313 -477 2372 -512Q2430 -546 2508 -546Q2584 -546 2641 -512Q2698 -478 2730 -414Q2761 -350 2761 -260V-231H2382Q2385 -161 2420 -126Q2455 -90 2512 -90Q2599 -90 2623 -164L2754 -156Q2732 -78 2668 -33Q2603 12 2511 12ZM2382 -317H2629Q2624 -382 2592 -414Q2559 -445 2508 -445Q2456 -445 2423 -412Q2390 -379 2382 -317ZM3058 12Q2936 12 2876 -39Q2816 -90 2810 -168L2941 -174Q2948 -132 2974 -109Q3001 -86 3059 -86Q3104 -86 3128 -100Q3151 -115 3151 -146Q3151 -164 3142 -176Q3134 -188 3110 -197Q3085 -206 3038 -215Q2957 -229 2911 -250Q2865 -270 2846 -301Q2828 -332 2828 -378Q2828 -452 2886 -499Q2943 -546 3054 -546Q3131 -546 3180 -522Q3230 -497 3256 -456Q3281 -416 3285 -366L3155 -360Q3153 -398 3129 -423Q3105 -448 3052 -448Q3007 -448 2984 -430Q2960 -412 2960 -382Q2960 -350 2982 -334Q3005 -319 3065 -309Q3147 -297 3195 -276Q3243 -255 3264 -224Q3284 -192 3284 -148Q3284 -71 3222 -30Q3161 12 3058 12ZM3560 0Q3480 0 3442 -36Q3405 -73 3405 -153V-435H3321V-534H3405V-659H3533V-534H3674V-435H3533V-165Q3533 -127 3550 -113Q3566 -99 3599 -99H3674V0ZM3758 0V-534H3878L3881 -430Q3897 -484 3928 -509Q3959 -534 4009 -534H4058V-424H4008Q3947 -424 3916 -396Q3886 -369 3886 -308V0ZM4266 12Q4182 12 4131 -26Q4080 -64 4080 -134Q4080 -203 4123 -242Q4166 -281 4254 -298L4431 -333Q4431 -447 4328 -447Q4282 -447 4255 -426Q4228 -404 4219 -364L4089 -370Q4105 -454 4167 -500Q4229 -546 4328 -546Q4442 -546 4500 -488Q4559 -431 4559 -324V-130Q4559 -109 4566 -101Q4574 -93 4589 -93H4606V0Q4589 4 4559 4Q4516 4 4486 -14Q4456 -32 4448 -81V-82Q4428 -40 4380 -14Q4331 12 4266 12ZM4292 -81Q4356 -81 4394 -118Q4431 -155 4431 -216V-246L4293 -218Q4250 -209 4232 -192Q4213 -174 4213 -146Q4213 -81 4292 -81ZM4839 0Q4759 0 4722 -36Q4684 -73 4684 -153V-435H4600V-534H4684V-659H4812V-534H4953V-435H4812V-165Q4812 -127 4828 -113Q4845 -99 4878 -99H4953V0ZM5250 12Q5171 12 5112 -22Q5052 -57 5020 -120Q4987 -182 4987 -267Q4987 -352 5020 -414Q5052 -477 5112 -512Q5171 -546 5250 -546Q5329 -546 5388 -512Q5447 -477 5480 -414Q5512 -352 5512 -267Q5512 -182 5480 -120Q5447 -57 5388 -22Q5329 12 5250 12ZM5250 -92Q5311 -92 5345 -138Q5379 -184 5379 -267Q5379 -350 5345 -396Q5311 -442 5250 -442Q5188 -442 5154 -396Q5120 -350 5120 -267Q5120 -184 5154 -138Q5188 -92 5250 -92ZM5591 0V-534H5711L5714 -430Q5730 -484 5761 -509Q5792 -534 5842 -534H5891V-424H5841Q5780 -424 5750 -396Q5719 -369 5719 -308V0Z")

func number(_ value: Double, places: Int = 1) -> String {
    var text = String(format: "%.\(places)f", value)
    while text.contains(".") && (text.hasSuffix("0") || text.hasSuffix(".")) { text.removeLast() }
    return text
}

func batonMarkup(_ colour: String) -> String {
    "<line x1=\"\(number(baton.x1))\" y1=\"\(number(baton.y1))\" x2=\"\(number(baton.x2))\" y2=\"\(number(baton.y2))\""
        + " stroke=\"\(colour)\" stroke-width=\"\(number(baton.width))\" stroke-linecap=\"round\"/>"
}

func shape(_ colour: String, _ data: String, evenOdd: Bool = false) -> String {
    "<path fill=\"\(colour)\" stroke=\"\(colour)\" stroke-width=\"\(number(softening))\" stroke-linejoin=\"round\""
        + (evenOdd ? " fill-rule=\"evenodd\"" : "") + " d=\"\(data)\"/>"
}

let eyesPath = eyes.map { "M\(number($0.minX)) \(number($0.minY))V\(number($0.maxY))H\(number($0.maxX))V\(number($0.minY))Z" }.joined()
let eyesMarkup = "<path fill=\"\(ink)\" d=\"\(eyesPath)\"/>"
let bodyMarkup = shape(sky, bodyPath) + eyesMarkup

/// The colour mark, in two groups so a reader can move the baton on its own.
func colourMark(baton colour: String) -> String {
    "<g id=\"baton\">" + batonMarkup(colour) + "</g><g id=\"body\">" + bodyMarkup + "</g>"
}

/// A document on the 1024 grid, or on a view box of its own.
func svg(_ content: String, viewBox: String? = nil) -> String {
    "<svg xmlns=\"http://www.w3.org/2000/svg\"" + (viewBox.map { " viewBox=\"\($0)\"" } ?? " width=\"1024\" height=\"1024\" viewBox=\"0 0 1024 1024\"")
        + ">" + content + "</svg>"
}

/// A square view box in which Ruto takes `fill` of the width and the body is
/// centred top to bottom, with the baton in the space above it.
func crop(fill: Double) -> String {
    let side = Double(markBounds.width) / fill
    return [Double(markBounds.midX) - side / 2, bodyMiddle.y - side / 2, side, side].map { number($0, places: 2) }.joined(separator: " ")
}

let colourOnLight = colourMark(baton: ink), colourOnDark = colourMark(baton: white)
// One colour, with the eyes as holes: for dark backgrounds only. There is no
// one-colour mark for light backgrounds.
func solid(_ colour: String) -> String { batonMarkup(colour) + shape(colour, bodyPath + eyesPath, evenOdd: true) }
// Template, monochrome and notification icons, which the system tints.
let silhouette = svg(solid("#000"))

// The app icon, and nothing else, gives Ruto depth, as if lit from the top
// left: the face shades from light to deep Sky, the top and left edges carry a
// lit rim and the bottom and right a shaded one, and the eyes sit in a recess.
// The outline is the flat drawing's and the eyes stay solid Ink.
let iconRuto: String = {
    let rim = number(7), recess = 6.0, lit = "#86D5FE", shaded = "#1785CE"
    let slope = "x1=\"300\" y1=\"330\" x2=\"640\" y2=\"770\" gradientUnits=\"userSpaceOnUse\""
    let stop = { (offset: String, colour: String) in "<stop offset=\"\(offset)\" stop-color=\"\(colour)\"/>" }
    let whole = "width=\"1024\" height=\"1024\""
    let defs = "<defs><path id=\"ruto\" d=\"\(bodyPath)\"/><clipPath id=\"ruto-clip\"><use href=\"#ruto\"/></clipPath>"
        + "<clipPath id=\"ruto-inset\"><use href=\"#ruto\" transform=\"translate(\(rim) \(rim))\"/></clipPath>"
        + "<linearGradient id=\"ruto-face\" \(slope)>" + stop("0", "#74CEFD") + stop(".45", sky) + stop("1", "#2CA4EE") + "</linearGradient>"
        + "<linearGradient id=\"ruto-edge\" \(slope)>" + stop("0", lit) + stop("1", shaded) + "</linearGradient>"
        + "<radialGradient id=\"ruto-glow\" cx=\"312\" cy=\"342\" r=\"190\" gradientUnits=\"userSpaceOnUse\">"
        + "<stop offset=\"0\" stop-color=\"#fff\" stop-opacity=\".28\"/><stop offset=\"1\" stop-color=\"#fff\" stop-opacity=\"0\"/></radialGradient></defs>"
    let body = shape("url(#ruto-edge)", bodyPath) + "<g clip-path=\"url(#ruto-clip)\"><rect \(whole) fill=\"\(lit)\"/>"
        + "<use href=\"#ruto\" transform=\"translate(\(rim) \(rim))\" fill=\"\(shaded)\"/>"
        + "<g clip-path=\"url(#ruto-inset)\"><use href=\"#ruto\" transform=\"translate(-\(rim) -\(rim))\" fill=\"url(#ruto-face)\"/>"
        + "<rect \(whole) fill=\"url(#ruto-glow)\"/></g></g>"
    let recesses = eyes.map { eye -> String in
        let outer = eye.insetBy(dx: -recess, dy: -recess)
        let corner = { (x: CGFloat, y: CGFloat) in number(x) + " " + number(y) }
        return "<path fill=\"\(shaded)\" d=\"M" + corner(outer.minX, outer.minY) + "H\(number(outer.maxX))L" + corner(eye.maxX, eye.minY)
            + "H\(number(eye.minX))V\(number(eye.maxY))L" + corner(outer.minX, outer.maxY) + "Z\"/>"
            + "<path fill=\"#8AD6FE\" d=\"M" + corner(outer.maxX, outer.maxY) + "H\(number(outer.minX))L" + corner(eye.minX, eye.maxY)
            + "H\(number(eye.maxX))V\(number(eye.minY))L" + corner(outer.maxX, outer.minY) + "Z\"/>"
    }.joined()
    return defs + body + recesses + eyesMarkup
}()

// Icon Composer layers. The tile is dark in light and in dark mode, so the
// baton is always white. Glass clips the round caps of a stroke, so the baton
// layer is the same shape as a filled outline.
let rutoLayer = svg(iconRuto)
let batonLayer: String = {
    let dx = baton.x2 - baton.x1, dy = baton.y2 - baton.y1, radius = baton.width / 2
    let length = (dx * dx + dy * dy).squareRoot(), nx = -dy / length * radius, ny = dx / length * radius
    let point = { (x: Double, y: Double) in number(x, places: 2) + " " + number(y, places: 2) }
    let cap = "A\(number(radius)) \(number(radius)) 0 0 0 "
    return svg("<path fill=\"\(white)\" d=\"M" + point(baton.x1 + nx, baton.y1 + ny) + "L" + point(baton.x2 + nx, baton.y2 + ny)
        + cap + point(baton.x2 - nx, baton.y2 - ny) + "L" + point(baton.x1 - nx, baton.y1 - ny) + cap + point(baton.x1 + nx, baton.y1 + ny) + "Z\"/>")
}()

// The marks to place by hand: Ruto as wide as the box.
let markBox = crop(fill: 1)
// For pages that follow the system appearance: the baton switches with it.
let adaptiveMark = "<style>@media (prefers-color-scheme:dark){#baton line{stroke:\(white)}}</style>" + colourOnLight
// Flat logo for docs and the site.
let flatLogo = svg(adaptiveMark, viewBox: crop(fill: 0.92))
let flatLogoOnDark = svg(colourOnDark, viewBox: crop(fill: 0.92))
let favicon = svg(adaptiveMark, viewBox: markBox)
// The app's mascot slot (sidebar brand, startup, first run): Ruto fills 80% of
// the width, the optical size the brand row was designed around.
let appMascot = svg(colourOnLight, viewBox: crop(fill: 0.8))
let appMascotOnDark = svg(colourOnDark, viewBox: crop(fill: 0.8))

/// Ruto with the name, in units where the mark is `markWidth` wide, inside
/// the clear space of two eye-widths. Side by side, the name's optical centre,
/// halfway between the middle of its capitals and of its lowercase, meets the
/// middle of the body, which is also the middle of the box. Stacked, the name
/// is centred under the body, which is also the middle of the box.
func lockup(markWidth: Double, textSize: Double, gap: Double, stacked: Bool, dark: Bool) -> String {
    let scale = markWidth / Double(markBounds.width), text = textSize / 1000
    let clear = 2 * eyeWidth * scale
    let markHeight = Double(markBounds.height) * scale, inkWidth = (wordmark.inkRight - wordmark.inkLeft) * text
    let bodyTop = (bodyRows.top - Double(markBounds.minY)) * scale
    let bodyLeft = (bodyMiddle.x - Double(markBounds.minX)) * scale
    let width = stacked ? 2 * max(inkWidth / 2, bodyLeft, markWidth - bodyLeft) : markWidth + gap + wordmark.inkRight * text
    let markLeft = stacked ? width / 2 - bodyLeft : 0
    let textLeft = stacked ? (width - inkWidth) / 2 - wordmark.inkLeft * text : markWidth + gap
    let baseline = stacked ? markHeight + gap + wordmark.capHeight * text
        : (bodyMiddle.y - Double(markBounds.minY)) * scale + (wordmark.capHeight + wordmark.xHeight) / 4 * text
    let height = stacked ? baseline : markHeight + bodyTop
    let colour = dark ? white : ink
    return svg("<g transform=\"translate(\(number(clear + markLeft - Double(markBounds.minX) * scale, places: 2)) \(number(clear - Double(markBounds.minY) * scale, places: 2))) scale(\(number(scale, places: 5)))\">"
        + batonMarkup(colour) + bodyMarkup + "</g>"
        + "<path fill=\"\(colour)\" transform=\"translate(\(number(clear + textLeft, places: 2)) \(number(clear + baseline, places: 2))) scale(\(number(text, places: 3)))\" d=\"\(wordmark.path)\"/>",
        viewBox: "0 0 \(number(width + 2 * clear, places: 2)) \(number(height + 2 * clear, places: 2))")
}

// MARK: - Drawing

func canvas(_ width: Int, _ height: Int, opaque: Bool = false) -> CGContext {
    let alpha = opaque ? CGImageAlphaInfo.noneSkipLast : CGImageAlphaInfo.premultipliedLast
    let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                            space: sRGB, bitmapInfo: alpha.rawValue)!
    context.interpolationQuality = .high
    return context
}

/// Draws an SVG document into a rect given in top-left coordinates.
func draw(svg: String, in context: CGContext, rect: CGRect) {
    let file = temporary("\(UUID().uuidString).svg")
    try! svg.write(to: file, atomically: true, encoding: .utf8)
    let image = NSImage(contentsOf: file)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    image.draw(in: NSRect(x: rect.minX, y: CGFloat(context.height) - rect.maxY, width: rect.width, height: rect.height))
    NSGraphicsContext.restoreGraphicsState()
}

/// Draws an image into a rect given in top-left coordinates.
func draw(_ image: CGImage, in context: CGContext, rect: CGRect) {
    context.draw(image, in: CGRect(x: rect.minX, y: CGFloat(context.height) - rect.maxY, width: rect.width, height: rect.height))
}

func load(_ url: URL) -> CGImage {
    let image = CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithURL(url as CFURL, nil)!, 0, nil)!
    let context = canvas(image.width, image.height)
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    return context.makeImage()!
}

/// Downscales in halving steps so small sizes stay sharp instead of aliased.
func resized(_ image: CGImage, _ width: Int, _ height: Int) -> CGImage {
    var current = image
    while current.width >= width * 4 && current.height >= height * 4 {
        let context = canvas(current.width / 2, current.height / 2)
        context.draw(current, in: CGRect(x: 0, y: 0, width: context.width, height: context.height))
        current = context.makeImage()!
    }
    let context = canvas(width, height)
    context.draw(current, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage()!
}

func pixels(_ image: CGImage) -> [UInt8] {
    let context = canvas(image.width, image.height)
    context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
    let data = context.data!.assumingMemoryBound(to: UInt8.self)
    return Array(UnsafeBufferPointer(start: data, count: image.width * image.height * 4))
}

func image(from bytes: [UInt8], _ width: Int, _ height: Int) -> CGImage {
    var bytes = bytes
    return bytes.withUnsafeMutableBytes { buffer in
        CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                  space: sRGB, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!.makeImage()!
    }
}

/// Bounds of the pixels at or above an alpha, in top-left coordinates.
func opaqueBounds(_ image: CGImage, threshold: UInt8 = 8) -> CGRect {
    let data = pixels(image)
    var minX = image.width, minY = image.height, maxX = -1, maxY = -1
    for y in 0..<image.height {
        for x in 0..<image.width where data[(y * image.width + x) * 4 + 3] >= threshold {
            minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
        }
    }
    return CGRect(x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1)
}

/// Crops to the opaque pixels and centers them, aspect kept, in a box.
func fitted(_ image: CGImage, width: Int, height: Int, box: CGSize, threshold: UInt8 = 8) -> CGImage {
    let crop = image.cropping(to: opaqueBounds(image, threshold: threshold))!
    let scale = min(box.width / CGFloat(crop.width), box.height / CGFloat(crop.height))
    let size = CGSize(width: CGFloat(crop.width) * scale, height: CGFloat(crop.height) * scale)
    let context = canvas(width, height)
    draw(resized(crop, Int(size.width.rounded()), Int(size.height.rounded())), in: context,
         rect: CGRect(x: ((CGFloat(width) - size.width) / 2).rounded(), y: ((CGFloat(height) - size.height) / 2).rounded(),
                      width: size.width.rounded(), height: size.height.rounded()))
    return context.makeImage()!
}

func tinted(_ image: CGImage, _ color: CGColor) -> CGImage {
    let context = canvas(image.width, image.height)
    let rect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    context.draw(image, in: rect)
    context.setBlendMode(.sourceIn)
    context.setFillColor(color)
    context.fill(rect)
    return context.makeImage()!
}

func png(_ image: CGImage) -> Data {
    let data = NSMutableData()
    let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, image, nil)
    CGImageDestinationFinalize(destination)
    return data as Data
}

func writePNG(_ image: CGImage, _ relative: String) { write(png(image), to: relative) }

// MARK: - Icon Composer

let document = try JSONSerialization.jsonObject(with: Data(contentsOf: iconBundle.appendingPathComponent("icon.json"))) as! [String: Any]
// One icon: the same tile in light and in dark mode, and no layer that
// changes with the appearance.
do {
    let tiles = (document["fill-specializations"] as! [[String: Any]]).map { $0["value"] as! NSDictionary }
    let layers = (document["groups"] as! [[String: Any]]).flatMap { $0["layers"] as! [[String: Any]] }
    precondition(Set(tiles).count == 1 && layers.allSatisfy { $0["fill-specializations"] == nil },
                 "icon.json must describe one icon: the same tile for every appearance and no fill that changes with it")
}

// The layer placement Icon Composer applies, shared by both layers.
let position: (scale: CGFloat, x: CGFloat, y: CGFloat) = {
    let groups = document["groups"] as! [[String: Any]]
    let layer = (groups[0]["layers"] as! [[String: Any]])[0]
    let position = layer["position"] as? [String: Any] ?? [:]
    let translation = position["translation-in-points"] as? [Double] ?? [0, 0]
    return (CGFloat(position["scale"] as? Double ?? 1), CGFloat(translation[0]), CGFloat(translation[1]))
}()

func color(_ value: String) -> CGColor {
    let parts = value.split(separator: ":")
    let components = parts[1].split(separator: ",").map { CGFloat(Double($0)!) }
    switch parts[0] {
    case "srgb", "extended-srgb": return CGColor(colorSpace: sRGB, components: components)!
    case "gray", "extended-gray": return CGColor(gray: components[0], alpha: components[1])
    default: fatalError("unsupported icon.json colour \(value)")
    }
}

/// The tile from icon.json, full-bleed (no squircle). icon.json gives the
/// same tile twice, as the default and for the dark appearance: with only a
/// default, the system derives a greyer tile in dark mode.
func background(_ size: Int) -> CGImage {
    let context = canvas(size, size, opaque: true)
    let fills = document["fill-specializations"] as! [[String: Any]]
    let fill = fills.first { $0["appearance"] as? String == "dark" }!["value"] as! [String: Any]
    let s = CGFloat(size)
    if let solid = fill["solid"] as? String {
        context.setFillColor(color(solid))
        context.fill(CGRect(x: 0, y: 0, width: s, height: s))
    } else if let stops = fill["linear-gradient"] as? [String], let orientation = fill["orientation"] as? [String: [String: Double]] {
        let gradient = CGGradient(colorsSpace: sRGB, colors: stops.map(color) as CFArray, locations: nil)!
        let point = { (key: String) in CGPoint(x: orientation[key]!["x"]! * s, y: s - orientation[key]!["y"]! * s) }
        context.drawLinearGradient(gradient, start: point("start"), end: point("stop"), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
    } else {
        fatalError("unsupported icon.json fill \(fill)")
    }
    return context.makeImage()!
}

// Icon Composer's renderer. `xcrun ictool` is a different, asset catalog tool.
let iconComposerTool = URL(fileURLWithPath: run("/usr/bin/xcode-select", ["-p"]).trimmingCharacters(in: .whitespacesAndNewlines))
    .deletingLastPathComponent().appendingPathComponent("Applications/Icon Composer.app/Contents/Executables/ictool").path

/// A real Icon Composer render (squircle mask applied by ictool).
func ictool(platform: String, size: Int) -> CGImage {
    let output = temporary("\(UUID().uuidString).png")
    run(iconComposerTool, [iconBundle.path, "--export-image", "--output-file", output.path, "--platform", platform,
                           "--rendition", "Dark", "--width", "\(size)", "--height", "\(size)", "--scale", "1"])
    return load(output)
}

/// An SVG document drawn on a 1024 canvas.
func rendered(_ svg: String) -> CGImage {
    let context = canvas(1024, 1024)
    draw(svg: svg, in: context, rect: CGRect(x: 0, y: 0, width: 1024, height: 1024))
    return context.makeImage()!
}

/// An SVG drawn where Icon Composer places a layer, on a 1024 canvas.
func placed(_ svg: String) -> CGImage {
    let context = canvas(1024, 1024)
    let side = 1024 * position.scale
    draw(svg: svg, in: context, rect: CGRect(x: 512 - side / 2 + position.x, y: 512 - side / 2 + position.y, width: side, height: side))
    return context.makeImage()!
}

func ico(_ images: [CGImage]) -> Data {
    var header = Data([0, 0, 1, 0, UInt8(images.count), 0])
    var body = Data()
    let offset = 6 + 16 * images.count
    for image in images {
        let data = png(image)
        var entry = Data([UInt8(image.width % 256), UInt8(image.height % 256), 0, 0, 1, 0, 32, 0])
        withUnsafeBytes(of: UInt32(data.count).littleEndian) { entry.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt32(offset + body.count).littleEndian) { entry.append(contentsOf: $0) }
        header.append(entry)
        body.append(data)
    }
    return header + body
}

// MARK: - Icon Composer bundle

write(Data(svg(colourOnLight, viewBox: markBox).utf8), to: "assets/brand/ruto.svg")
write(Data(svg(colourOnDark, viewBox: markBox).utf8), to: "assets/brand/ruto-on-dark.svg")
write(Data(svg(solid(white), viewBox: markBox).utf8), to: "assets/brand/ruto-one-colour-on-dark.svg")
for dark in [false, true] {
    let suffix = dark ? "dark" : "light"
    write(Data(lockup(markWidth: 96, textSize: 50, gap: 18, stacked: false, dark: dark).utf8), to: "assets/brand/lockup-horizontal-on-\(suffix).svg")
    write(Data(lockup(markWidth: 120, textSize: 40, gap: 26, stacked: true, dark: dark).utf8), to: "assets/brand/lockup-stacked-on-\(suffix).svg")
}
write(Data(favicon.utf8), to: "assets/brand/favicon.svg")
write(Data(rutoLayer.utf8), to: "assets/brand/AO.icon/Assets/ruto.svg")
write(Data(batonLayer.utf8), to: "assets/brand/AO.icon/Assets/baton.svg")

// Expo builds the iOS icon from its own copy of the bundle.
let mobileIcon = root.appendingPathComponent("packages/mobile/assets/AO.icon")
try? fm.removeItem(at: mobileIcon)
try fm.copyItem(at: iconBundle, to: mobileIcon)
print("wrote packages/mobile/assets/AO.icon")

// macOS 26+: the compiled asset catalog the packaged app names in
// CFBundleIconName. Compiled here, not at package time, because actool's
// .icon support needs macOS 26 and release builds also run on older hosts.
// actool output differs byte-for-byte on every run, so it is only rebuilt
// when the bundle changes; Assets.car.sha256 records the bundle it came from.
do {
    let inputs = ["icon.json", "Assets/ruto.svg", "Assets/baton.svg"]
    let digest = inputs.map { input in
        String(run("/usr/bin/shasum", ["-a", "256", iconBundle.appendingPathComponent(input).path]).prefix(64)) + "  " + input + "\n"
    }.joined()
    let stamp = root.appendingPathComponent("frontend/assets/Assets.car.sha256")
    let car = root.appendingPathComponent("frontend/assets/Assets.car")
    if (try? String(contentsOf: stamp, encoding: .utf8)) == digest && fm.fileExists(atPath: car.path) {
        print("kept frontend/assets/Assets.car (AO.icon unchanged)")
    } else {
        let compileInput = temporary("AppIcon.icon")
        try fm.copyItem(at: iconBundle, to: compileInput)
        let compiled = temporary("compiled")
        try fm.createDirectory(at: compiled, withIntermediateDirectories: true)
        run("/usr/bin/xcrun", ["actool", compileInput.path, "--compile", compiled.path, "--output-format", "human-readable-text",
                               "--notices", "--warnings", "--output-partial-info-plist", temporary("partial.plist").path,
                               "--app-icon", "AppIcon", "--include-all-app-icons", "--enable-on-demand-resources", "NO",
                               "--development-region", "en", "--target-device", "mac", "--minimum-deployment-target", "26.0",
                               "--platform", "macosx"])
        write(try Data(contentsOf: compiled.appendingPathComponent("Assets.car")), to: "frontend/assets/Assets.car")
        write(Data(digest.utf8), to: "frontend/assets/Assets.car.sha256")
    }
}

// MARK: - Desktop

// macOS before 26 and every other platform get a pre-rendered icon: the
// Icon Composer render of the dark tile at the 824 pt macOS icon body,
// centered on the 1024 canvas with the standard drop shadow (mask baked in).
let desktop: CGImage = {
    let context = canvas(1024, 1024)
    context.setShadow(offset: CGSize(width: 0, height: -12), blur: 24, color: CGColor(gray: 0, alpha: 0.35))
    draw(ictool(platform: "macOS", size: 824), in: context, rect: CGRect(x: 100, y: 100, width: 824, height: 824))
    return context.makeImage()!
}()
writePNG(desktop, "frontend/assets/icon.png")

func writeICNS(_ image: CGImage, _ relative: String) throws {
    let iconset = temporary("\(UUID().uuidString).iconset")
    try fm.createDirectory(at: iconset, withIntermediateDirectories: true)
    for points in [16, 32, 128, 256, 512] {
        for scale in [1, 2] {
            let name = scale == 1 ? "icon_\(points)x\(points).png" : "icon_\(points)x\(points)@2x.png"
            try png(resized(image, points * scale, points * scale)).write(to: iconset.appendingPathComponent(name))
        }
    }
    run("/usr/bin/iconutil", ["-c", "icns", iconset.path, "-o", root.appendingPathComponent(relative).path])
    print("wrote \(relative)")
}

try writeICNS(desktop, "frontend/assets/icon.icns")

write(ico([16, 24, 32, 48, 64, 72, 96, 128, 256].map { resized(desktop, $0, $0) }), to: "frontend/assets/icon.ico")

// Unpackaged runs show an orange Ruto with a DEV badge so they never pass for the app,
// even at Dock size. Swapping red and blue turns the Sky body orange and leaves greys alone.
do {
    var bytes = pixels(desktop)
    for i in stride(from: 0, to: bytes.count, by: 4) { bytes.swapAt(i, i + 2) }
    let context = canvas(1024, 1024)
    draw(image(from: bytes, desktop.width, desktop.height), in: context, rect: CGRect(x: 0, y: 0, width: 1024, height: 1024))
    let badge = CGRect(x: 352, y: 798, width: 320, height: 124)
    context.setShadow(offset: CGSize(width: 0, height: -4), blur: 12, color: CGColor(gray: 0, alpha: 0.35))
    context.setFillColor(CGColor(srgbRed: 1, green: 0.66, blue: 0.13, alpha: 1))
    context.addPath(CGPath(roundedRect: CGRect(x: badge.minX, y: 1024 - badge.maxY, width: badge.width, height: badge.height),
                           cornerWidth: 28, cornerHeight: 28, transform: nil))
    context.fillPath()
    context.setShadow(offset: .zero, blur: 0, color: nil)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
    let text = NSAttributedString(string: "DEV", attributes: [
        .font: NSFont.systemFont(ofSize: 92, weight: .black),
        .foregroundColor: NSColor(srgbRed: 0.08, green: 0.06, blue: 0.02, alpha: 1),
        .kern: 4,
    ])
    let size = text.size()
    text.draw(at: NSPoint(x: badge.midX - size.width / 2, y: 1024 - badge.midY - size.height / 2))
    NSGraphicsContext.restoreGraphicsState()
    let dev = context.makeImage()!
    writePNG(dev, "frontend/assets/icon-dev.png")
    try writeICNS(dev, "frontend/assets/icon-dev.icns")
}

// Browser Bridge extension. Chrome draws the toolbar icon (16 px, 32 px on
// Retina) in a 16 dp slot beside other extensions' glyphs, where the tile's
// margin and dark plate left Ruto a few pixels wide: those sizes are the flat
// mark as wide as the square. The extensions page (48) and store (128) keep the tile.
do {
    let mark = rendered(svg(colourOnLight, viewBox: markBox))
    for size in [16, 32] {
        writePNG(resized(mark, size, size), "frontend/src/browser-extension/icons/icon-\(size).png")
    }
}
for size in [48, 128] {
    writePNG(resized(desktop, size, size), "frontend/src/browser-extension/icons/icon-\(size).png")
}

// The flat logo: the sign-in page, the manual's header and the site's copy
// (assets/ao-logo.svg, mirrored to orchestrator.inc by hand). The manual's
// Open Graph images are dark, so they take the on-dark file. The app UI uses
// ao-mascot.svg, and ao-mascot-on-dark.svg in dark themes.
write(Data(flatLogo.utf8), to: "frontend/assets/ao-logo.svg")
write(Data(flatLogo.utf8), to: "assets/ao-logo.svg")
write(Data(flatLogo.utf8), to: "frontend/src/docs/public/docs/ao-logo.svg")
write(Data(flatLogoOnDark.utf8), to: "frontend/assets/ao-logo-on-dark.svg")
write(Data(appMascot.utf8), to: "frontend/assets/ao-mascot.svg")
write(Data(appMascotOnDark.utf8), to: "frontend/assets/ao-mascot-on-dark.svg")

// QR code centre: drawn on white paper, so the flat mark without a tile.
do {
    let logo = rendered(svg(colourOnLight))
    let bounds = opaqueBounds(logo)
    let height = Int((160 * bounds.height / bounds.width).rounded())
    writePNG(fitted(logo, width: 160, height: height, box: CGSize(width: 160, height: height)), "frontend/src/renderer/assets/ao-qr-logo.png")
}

// Menu bar template icons, built by their own script from the silhouette.
do {
    let file = temporary("silhouette.png")
    try png(rendered(silhouette)).write(to: file)
    print(run("/usr/bin/xcrun", ["swift", root.appendingPathComponent("frontend/scripts/generate-awake-tray-icon.swift").path,
                                 root.appendingPathComponent("frontend/assets").path, file.path]), terminator: "")
    print("wrote frontend/assets/tray*Template*.png")
}

// MARK: - README

writePNG(resized(ictool(platform: "macOS", size: 1024), 192, 192), "docs/assets/readme/logo.png")

// MARK: - Mobile

// Ruto alone on transparency, where the icon places it, for dark surfaces:
// with the icon's depth for the icons, flat for the splash screen.
let foreground = placed(svg(batonMarkup(white) + iconRuto))
let pureWhite = CGColor(gray: 1, alpha: 1)

// iOS uses AO.icon; this full-bleed square (no rounding, no alpha) is Expo's
// fallback icon. The system applies its own mask.
do {
    let context = canvas(1024, 1024, opaque: true)
    draw(background(1024), in: context, rect: CGRect(x: 0, y: 0, width: 1024, height: 1024))
    draw(foreground, in: context, rect: CGRect(x: 0, y: 0, width: 1024, height: 1024))
    writePNG(context.makeImage()!, "packages/mobile/assets/icon.png")
}

// Android adaptive icon: 108 dp layers, masked to any shape that keeps a
// centred 66 dp circle. Ruto is scaled down from the iOS layout until its
// farthest pixel sits 32 dp from the centre.
func farthest(_ image: CGImage) -> CGFloat {
    let data = pixels(image)
    var radius: CGFloat = 0
    for y in 0..<image.height {
        for x in 0..<image.width where data[(y * image.width + x) * 4 + 3] >= 128 {
            radius = max(radius, hypot(CGFloat(x) + 0.5 - CGFloat(image.width) / 2, CGFloat(y) + 0.5 - CGFloat(image.height) / 2))
        }
    }
    return radius
}
let adaptive = min(72.0 / 108.0, 32.0 / 108.0 * 1024 / max(farthest(foreground), farthest(placed(silhouette))))
let adaptiveRect = CGRect(x: 512 - 512 * adaptive, y: 512 - 512 * adaptive, width: 1024 * adaptive, height: 1024 * adaptive)
writePNG(background(1024), "packages/mobile/assets/android-icon-background.png")
do {
    let context = canvas(1024, 1024)
    draw(foreground, in: context, rect: adaptiveRect)
    writePNG(context.makeImage()!, "packages/mobile/assets/android-icon-foreground.png")
}
do {
    let context = canvas(1024, 1024)
    draw(tinted(placed(silhouette), pureWhite), in: context, rect: adaptiveRect)
    writePNG(context.makeImage()!, "packages/mobile/assets/android-icon-monochrome.png")
}

// Android status bar: white silhouette on transparency, 96 px (xxxhdpi 24 dp).
writePNG(fitted(tinted(placed(silhouette), pureWhite), width: 96, height: 96, box: CGSize(width: 84, height: 84)), "packages/mobile/assets/notification-icon.png")

writePNG(fitted(placed(svg(colourOnDark)), width: 1024, height: 1024, box: CGSize(width: 760, height: 760)), "packages/mobile/assets/splash-icon.png")
writePNG(resized(ictool(platform: "iOS", size: 1024), 256, 256), "packages/mobile/assets/favicon.png")
// The in-app mascot, one pair of files per kind of theme. mascot-tight is
// cropped to Ruto, for a slot with text right under his feet: lib/ui.tsx
// MASCOT_ASPECT is its 200 / 256, and WAND_TIP_X/Y there locate the baton tip
// in it. mascot is the square to centre beside text or in a tile, with Ruto
// as large as in the tight file at the same width.
let mascotFill = 200 / Double(markBounds.height) * Double(markBounds.width) / 256
for (mark, suffix) in [(colourOnLight, ""), (colourOnDark, "-on-dark")] {
    writePNG(fitted(rendered(svg(mark)), width: 256, height: 200, box: CGSize(width: 256, height: 200), threshold: 128), "packages/mobile/assets/mascot-tight\(suffix).png")
    writePNG(resized(rendered(svg(mark, viewBox: crop(fill: mascotFill))), 256, 256), "packages/mobile/assets/mascot\(suffix).png")
}

// MARK: - Social

// Profile picture: the app icon's Ruto on its tile, full-bleed, for a round
// crop. The baton's tip, the farthest point from the middle, sits at 86% of
// the circle's radius.
do {
    let side = 1254, whole = CGRect(x: 0, y: 0, width: 1254, height: 1254)
    let reach = hypot(baton.x2 - Double(markBounds.midX), baton.y2 - bodyMiddle.y) + baton.width / 2
    let context = canvas(side, side, opaque: true)
    draw(background(side), in: context, rect: whole)
    draw(svg: svg(batonMarkup(white) + iconRuto, viewBox: crop(fill: Double(markBounds.width) * 0.86 / (2 * reach))), in: context, rect: whole)
    writePNG(context.makeImage()!, "assets/social/ruto-twitter-avatar.png")
}
