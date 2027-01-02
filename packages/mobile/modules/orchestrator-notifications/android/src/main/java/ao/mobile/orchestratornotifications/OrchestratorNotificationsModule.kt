package ao.mobile.orchestratornotifications

import androidx.core.content.pm.ShortcutManagerCompat
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class OrchestratorNotificationsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AOOrchestratorNotifications")

    // The shortcuts OrchestratorNotificationsService published for a machine's orchestrators.
    AsyncFunction("forgetMachine") { hostId: String ->
      val context = appContext.reactContext ?: throw Exceptions.ReactContextLost()
      val published = ShortcutManagerCompat.getShortcuts(context, ShortcutManagerCompat.FLAG_MATCH_DYNAMIC or ShortcutManagerCompat.FLAG_MATCH_CACHED)
      val senders = published.map { it.id }.filter { it.startsWith(machineSenders(hostId)) }
      if (senders.isNotEmpty()) ShortcutManagerCompat.removeLongLivedShortcuts(context, senders)
    }
  }
}
