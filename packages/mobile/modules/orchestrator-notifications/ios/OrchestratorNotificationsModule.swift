import ExpoModulesCore
import Intents

public final class OrchestratorNotificationsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AOOrchestratorNotifications")

    // The messages plugins/orchestrator-notifications/NotificationService.swift donated for a machine's orchestrators.
    AsyncFunction("forgetMachine") { (hostId: String, promise: Promise) in
      INInteraction.delete(with: "orchestrator:\(hostId)") { error in
        if let error {
          promise.reject("ERR_FORGET_MACHINE", error.localizedDescription)
        } else {
          promise.resolve()
        }
      }
    }
  }
}
