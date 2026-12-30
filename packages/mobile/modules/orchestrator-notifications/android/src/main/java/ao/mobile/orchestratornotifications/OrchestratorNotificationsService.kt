package ao.mobile.orchestratornotifications

import android.app.Notification
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import expo.modules.notifications.notifications.interfaces.INotificationContent
import expo.modules.notifications.notifications.model.NotificationBehaviorRecord
import expo.modules.notifications.service.NotificationsService
import expo.modules.notifications.service.delegates.ExpoPresentationDelegate
import expo.modules.notifications.notifications.model.Notification as ExpoNotification

/** What the ids of a machine's orchestrators start with. */
internal fun machineSenders(hostId: String) = "orchestrator:$hostId:"

/** Shows an orchestrator's push as a message from it, with its face. Every other push stays expo-notifications' own. */
class OrchestratorNotificationsService : NotificationsService() {
  override fun getPresentationDelegate(context: Context) = OrchestratorPresentationDelegate(context)
}

class OrchestratorPresentationDelegate(context: Context) : ExpoPresentationDelegate(context) {
  override suspend fun createNotification(notification: ExpoNotification, notificationBehavior: NotificationBehaviorRecord?): Notification {
    val plain = super.createNotification(notification, notificationBehavior)
    val content = notification.notificationRequest.content
    val sender = Sender.of(context, content) ?: return plain
    return runCatching { asMessage(plain, content, sender) }
      .onFailure { Log.w("ao-notifications", "Could not show the orchestrator's face", it) }
      .getOrDefault(plain)
  }

  private fun asMessage(plain: Notification, content: INotificationContent, sender: Sender): Notification {
    val person = Person.Builder().setKey(sender.id).setName(sender.name).setIcon(sender.face).build()
    val shortcut = ShortcutInfoCompat.Builder(context, sender.id)
      .setShortLabel(sender.name)
      .setIcon(sender.face)
      .setPerson(person)
      .setLongLived(true)
      .setIntent(Intent(Intent.ACTION_VIEW, sender.chat).setPackage(context.packageName))
      .build()
    // Android draws a sender's face only for one with a published shortcut.
    ShortcutManagerCompat.pushDynamicShortcut(context, shortcut)
    val message = NotificationCompat.MessagingStyle(Person.Builder().setName(context.applicationInfo.loadLabel(context.packageManager)).build())
      .addMessage(content.text, plain.`when`, person)
    return NotificationCompat.Builder(context, plain)
      .setStyle(message)
      .setShortcutInfo(shortcut)
      .setCategory(NotificationCompat.CATEGORY_MESSAGE)
      .build()
  }
}

private class Sender(val id: String, val name: String, val face: IconCompat, val chat: Uri) {
  companion object {
    fun of(context: Context, content: INotificationContent): Sender? {
      val data = content.body ?: return null
      val name = data.optString("orchestratorName")
      val session = data.optString("ownerSessionId")
      val host = data.optString("hostId")
      // "Reply not sent" carries the push's data, but it is the app's own notice.
      if (name.isEmpty() || session.isEmpty() || data.optBoolean("replyNotSent")) return null
      val look = data.optString("orchestratorLook").split(".", limit = 2)
      val face = face(context, look[0], look.getOrNull(1)) ?: return null
      val chat = Uri.Builder().scheme("aomobile").authority("session").appendPath(session).appendQueryParameter("hostId", host).build()
      return Sender(machineSenders(host) + session, name, face, chat)
    }

    /** An unknown character is the conductor, as in packages/shared/orchestrator/bot-look.ts. An unknown colour has no face. */
    private fun face(context: Context, color: String, character: String?): IconCompat? =
      listOfNotNull(character, "conductor").firstNotNullOfOrNull {
        val id = context.resources.getIdentifier("orchestrator_face_${color}_$it", "drawable", context.packageName)
        if (id == 0) null else IconCompat.createWithBitmap(BitmapFactory.decodeResource(context.resources, id))
      }
  }
}
