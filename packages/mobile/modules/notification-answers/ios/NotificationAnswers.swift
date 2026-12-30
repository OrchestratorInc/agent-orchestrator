import ExpoModulesCore
import ExpoNotifications
import UIKit
import UserNotifications

public final class NotificationAnswersModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AONotificationAnswers")

    AsyncFunction("settled") { (identifier: String) in
      NotificationAnswers.shared.settled(identifier)
    }.runOnQueue(.main)
  }
}

public final class NotificationAnswersSubscriber: ExpoAppDelegateSubscriber {
  public func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    NotificationCenterManager.shared.addDelegate(NotificationAnswers.shared)
    return true
  }
}

/// expo-notifications tells iOS a reply is handled as soon as it arrives, so iOS could suspend the app before it is sent.
final class NotificationAnswers: NotificationDelegate {
  static let shared = NotificationAnswers()
  private var held: [String: UIBackgroundTaskIdentifier] = [:]

  func didReceive(_ response: UNNotificationResponse, completionHandler: @escaping () -> Void) -> Bool {
    if let reply = response as? UNTextInputNotificationResponse {
      hold(reply)
    }
    return false
  }

  func settled(_ identifier: String) {
    if let task = held.removeValue(forKey: identifier) {
      UIApplication.shared.endBackgroundTask(task)
    }
  }

  private func hold(_ response: UNTextInputNotificationResponse) {
    let request = response.notification.request
    settled(request.identifier)
    held[request.identifier] = UIApplication.shared.beginBackgroundTask(withName: "Notification reply") { [weak self] in
      let content = UNMutableNotificationContent()
      content.title = "Reply may not have been sent"
      content.body = "Check the chat.\n“\(response.userText)”"
      content.userInfo = request.content.userInfo
      UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: request.identifier, content: content, trigger: nil)) { _ in
        DispatchQueue.main.async { self?.settled(request.identifier) }
      }
    }
  }
}
