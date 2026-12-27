import ExpoModulesCore
import UIKit
import WebKit

public final class ArtifactFrameModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AOArtifactFrame")

    Class(PosterFrame.self) {
      Property("uniform", \.uniform)
      Property("bytes") { (frame: PosterFrame) in frame.getAdditionalMemoryPressure() }
    }
    View(ArtifactFrameView.self) {
      Prop("poster") { (view, frame: PosterFrame?) in
        view.poster = frame
      }
      AsyncFunction("capture") { (view: ArtifactFrameView, page: Bool, promise: Promise) in
        view.capture(page: page, promise: promise)
      }
    }
  }
}

private final class PosterFrame: SharedRef<UIImage> {
  var uniform = false
  var viewport = CGSize.zero

  override func getAdditionalMemoryPressure() -> Int {
    guard let image = ref.cgImage else { return 0 }
    return image.bytesPerRow * image.height
  }
}

private extension UIView {
  var pageView: WKWebView? {
    if let page = self as? WKWebView { return page }
    for child in subviews {
      if let page = child.pageView { return page }
    }
    return nil
  }
}

private final class ArtifactFrameView: ExpoView {
  private let cover = CALayer()
  var poster: PosterFrame? {
    didSet { updateCover() }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    updateCover()
  }

  private func updateCover() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if cover.superlayer == nil {
      cover.zPosition = 1
      layer.addSublayer(cover)
    }
    cover.frame = bounds
    cover.contents = poster?.viewport == bounds.size ? poster?.ref.cgImage : nil
    CATransaction.commit()
  }

  func capture(page: Bool, promise: Promise) {
    let size = bounds.size
    let displayScale = max(1, traitCollection.displayScale)
    guard let child = subviews.first, window != nil, size.width > 0, size.height > 0 else {
      promise.resolve(nil)
      return
    }
    func finish(_ image: UIImage?) {
      guard let image, let cg = image.cgImage,
            let context = CGContext(data: nil, width: 96, height: 96, bitsPerComponent: 8,
                                    bytesPerRow: 384, space: CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
            let pixels = context.data?.assumingMemoryBound(to: UInt32.self) else {
        promise.resolve(nil)
        return
      }
      context.draw(cg, in: CGRect(x: 0, y: 0, width: 96, height: 96))
      let frame = PosterFrame(image)
      frame.viewport = size
      frame.uniform = page && (1..<9216).allSatisfy { pixels[$0] == pixels[0] }
      promise.resolve(frame)
    }
    let format = UIGraphicsImageRendererFormat()
    format.preferredRange = .standard
    format.scale = min(displayScale, sqrt(480000 / size.width / size.height))
    let renderer = UIGraphicsImageRenderer(size: size, format: format)
    if page {
      guard let web = child.pageView else { return finish(nil) }
      let config = WKSnapshotConfiguration()
      config.snapshotWidth = NSNumber(value: Double(size.width * format.scale / displayScale))
      config.afterScreenUpdates = true
      web.takeSnapshot(with: config) { image, _ in
        guard let image else { return finish(nil) }
        finish(renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: size)) })
      }
    } else {
      var drawn = false
      let image = renderer.image { _ in
        drawn = child.drawHierarchy(in: child.bounds, afterScreenUpdates: true)
      }
      finish(drawn ? image : nil)
    }
  }
}
