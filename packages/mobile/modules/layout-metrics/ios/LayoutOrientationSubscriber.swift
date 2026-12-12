import ExpoModulesCore
import UIKit

/// UIKit takes this mask in place of Info.plist's: a hinged window turns, other iPhones and iPad keep their lists.
public final class LayoutOrientationSubscriber: ExpoAppDelegateSubscriber {
  private static let hingedWindows = NSHashTable<UIWindow>.weakObjects()

  static func allowRotation(in window: UIWindow) {
    guard !hingedWindows.contains(window) else { return }
    hingedWindows.add(window)
    window.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
  }

  public func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
    if UIDevice.current.userInterfaceIdiom == .pad {
      return Self.listed("UISupportedInterfaceOrientations~ipad") ?? Self.listed("UISupportedInterfaceOrientations") ?? .all
    }
    if let window, Self.hingedWindows.contains(window) {
      return .allButUpsideDown
    }
    return Self.listed("UISupportedInterfaceOrientations") ?? .portrait
  }

  private static func listed(_ key: String) -> UIInterfaceOrientationMask? {
    let names = Bundle.main.object(forInfoDictionaryKey: key) as? [String] ?? []
    let mask = names.reduce(into: UIInterfaceOrientationMask()) { mask, name in
      switch name {
      case "UIInterfaceOrientationPortrait": mask.insert(.portrait)
      case "UIInterfaceOrientationPortraitUpsideDown": mask.insert(.portraitUpsideDown)
      case "UIInterfaceOrientationLandscapeLeft": mask.insert(.landscapeLeft)
      case "UIInterfaceOrientationLandscapeRight": mask.insert(.landscapeRight)
      default: break
      }
    }
    return mask.isEmpty ? nil : mask
  }
}
