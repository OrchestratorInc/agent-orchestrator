import ExpoModulesCore
import UIKit

public final class LayoutMetricsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AOLayoutMetrics")

    View(LayoutMetricsView.self) {
      Events("onMetricsChange")
    }
  }
}

/// Reports this view's size, side safe area and fold crease in its own coordinates.
final class LayoutMetricsView: ExpoView {
  let onMetricsChange = EventDispatcher()
  private var hasHinge = false
  private var lastMetrics: NSDictionary?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    if #available(iOS 17.0, *) {
      registerForTraitChanges([UITraitHorizontalSizeClass.self]) { (view: LayoutMetricsView, _: UITraitCollection) in
        view.publish()
      }
    }
    // The hinge API ships in the iOS 27.1 SDK (UIKit 9127.0.85); Xcode 27.0 already has Swift 6.4 but not the API.
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      addInteraction(UIHingeInteraction { [weak self] _, update in
        guard let self else { return }
        // Only a hinged device sends updates; it stays hinged while folded.
        if update.hinge != nil { self.hasHinge = true }
        self.publish()
      })
    }
    #endif
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    lastMetrics = nil
    publish()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    publish()
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    publish()
  }

  private func publish() {
    guard let window, bounds.width > 0, bounds.height > 0 else { return }
    if hasHinge {
      LayoutOrientationSubscriber.allowRotation(in: window)
    }
    var divisions: [[String: CGFloat]] = []
    #if canImport(UIKit, _version: 9127.0.85)
    if #available(iOS 27.1, *) {
      for region in reservedRegions(kind: UIView.ReservedRegion.Kind.division) where region.isActive {
        let frame = region.frame.intersection(bounds)
        guard !frame.isNull, !frame.isEmpty else { continue }
        divisions.append(["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height])
      }
    }
    #endif
    let metrics: [String: Any] = [
      "width": bounds.width,
      "height": bounds.height,
      "hasHinge": hasHinge,
      "horizontalSizeClass": traitCollection.horizontalSizeClass == .regular ? "regular" : "compact",
      "safeArea": ["left": safeAreaInsets.left, "right": safeAreaInsets.right],
      "divisions": divisions,
    ]
    let next = metrics as NSDictionary
    guard lastMetrics?.isEqual(next) != true else { return }
    lastMetrics = next
    onMetricsChange(metrics)
  }
}
