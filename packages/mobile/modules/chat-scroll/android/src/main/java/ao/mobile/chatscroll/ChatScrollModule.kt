package ao.mobile.chatscroll

import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class ChatScrollModule : Module() {
  // By the view tag JS asked to follow, so the same list is never listened to twice.
  private val follows = HashMap<Int, ChatFollow>()

  override fun definition() = ModuleDefinition {
    Name("AOChatScroll")

    // Whether native code now follows for the list: false when it could not take it.
    AsyncFunction("setFollowing") { viewTag: Int, following: Boolean, glides: Boolean ->
      setFollowing(viewTag, following, glides)
    }.runOnQueue(Queues.MAIN)

    // JS wants the list at its end now (a follow it would have made): false when this does not follow it.
    AsyncFunction("catchUp") { viewTag: Int ->
      follows[viewTag]?.catchUpNow() != null
    }.runOnQueue(Queues.MAIN)

    OnDestroy {
      follows.values.forEach { it.stop() }
      follows.clear()
    }
  }

  private fun setFollowing(viewTag: Int, following: Boolean, glides: Boolean): Boolean {
    if (!following) {
      follows.remove(viewTag)?.stop()
      return false
    }
    follows[viewTag]?.let {
      it.glides = glides
      return true
    }
    val context = appContext.reactContext as? ReactContext ?: return false
    val uiManager = UIManagerHelper.getUIManager(context, UIManagerType.FABRIC) ?: return false
    // The list may already be gone (the chat closed while the call crossed over).
    val view = runCatching { uiManager.resolveView(viewTag) }.getOrNull() ?: return false
    val scrollView = findScrollView(view) ?: return false
    follows[viewTag] = ChatFollow(scrollView, uiManager).also {
      it.glides = glides
      it.start()
    }
    return true
  }

  // The tag can name a wrapper around the scroll view (keyboard-controller's decorator).
  private fun findScrollView(view: View): ScrollView? {
    if (view is ScrollView) return view
    if (view !is ViewGroup) return null
    for (index in 0 until view.childCount) {
      findScrollView(view.getChildAt(index))?.let { return it }
    }
    return null
  }
}
