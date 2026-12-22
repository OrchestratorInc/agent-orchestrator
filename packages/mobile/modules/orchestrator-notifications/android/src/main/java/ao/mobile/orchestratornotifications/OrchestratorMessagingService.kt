package ao.mobile.orchestratornotifications

import android.content.Intent
import android.util.Log
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import expo.modules.notifications.service.delegates.ExpoHandlingDelegate
import org.json.JSONObject

/**
 * While the app is closed, Firebase draws a push itself and the app never sees it. An orchestrator's push is made a
 * data message first, which Firebase hands over, so OrchestratorNotificationsService can draw it with a face.
 */
class OrchestratorMessagingService : ExpoFirebaseMessagingService() {
  override fun handleIntent(intent: Intent) {
    if (!ExpoHandlingDelegate(this).isAppInForeground()) {
      runCatching { keepFromFirebase(intent) }.onFailure { Log.w("ao-notifications", "Could not take over an orchestrator's push", it) }
    }
    super.handleIntent(intent)
  }

  private fun keepFromFirebase(intent: Intent) {
    val extras = intent.extras ?: return
    val shown = RemoteMessage(extras).notification ?: return
    val data = JSONObject(extras.getString("body") ?: return)
    if (data.optString("orchestratorName").isEmpty()) return
    // The names expo-notifications reads from a data message.
    intent.putExtra("title", shown.title)
    intent.putExtra("message", shown.body)
    shown.channelId?.let { intent.putExtra("channelId", it) }
    shown.tag?.let { intent.putExtra("tag", it) }
    shown.sound?.let { intent.putExtra("sound", it) }
    extras.keySet().filter { it.startsWith("gcm.n.") || it.startsWith("gcm.notification.") }.forEach(intent::removeExtra)
  }
}
