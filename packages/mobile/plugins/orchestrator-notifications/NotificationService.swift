import Intents
import UserNotifications

/// Shows an orchestrator's push as a message from it, with its face. The daemon sends only those through here.
final class NotificationService: UNNotificationServiceExtension {
  private var deliver: ((UNNotificationContent) -> Void)?
  private var received: UNNotificationContent?

  override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
    deliver = contentHandler
    received = request.content
    contentHandler(asMessage(request.content) ?? request.content)
  }

  override func serviceExtensionTimeWillExpire() {
    if let deliver, let received { deliver(received) }
  }

  private func asMessage(_ content: UNNotificationContent) -> UNNotificationContent? {
    guard let data = content.userInfo["body"] as? [String: Any],
      let name = data["orchestratorName"] as? String, !name.isEmpty,
      let session = data["ownerSessionId"] as? String, !session.isEmpty,
      let face = face(data["orchestratorLook"] as? String ?? "")
    else { return nil }
    let machine = "orchestrator:\(data["hostId"] as? String ?? "")"
    let id = "\(machine):\(session)"
    let sender = INPerson(
      personHandle: INPersonHandle(value: id, type: .unknown),
      nameComponents: nil,
      displayName: name,
      image: face,
      contactIdentifier: nil,
      customIdentifier: id
    )
    let intent = INSendMessageIntent(
      recipients: nil,
      outgoingMessageType: .outgoingMessageText,
      content: content.body,
      speakableGroupName: nil,
      conversationIdentifier: id,
      serviceName: nil,
      sender: sender,
      attachments: nil
    )
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    interaction.groupIdentifier = machine
    interaction.donate(completion: nil)
    return try? content.updating(from: intent)
  }

  /// An unknown character is the conductor, as in packages/shared/orchestrator/bot-look.ts. An unknown colour has no face.
  private func face(_ look: String) -> INImage? {
    let parts = look.split(separator: ".", maxSplits: 1).map(String.init)
    guard let color = parts.first else { return nil }
    for character in [parts.count > 1 ? parts[1] : nil, "conductor"].compactMap({ $0 }) {
      if let url = Bundle.main.url(forResource: "orchestrator_face_\(color)_\(character)", withExtension: "png", subdirectory: "faces"),
        let data = try? Data(contentsOf: url) {
        return INImage(imageData: data)
      }
    }
    return nil
  }
}
