package ao.mobile.chatscroll

import android.view.Choreographer
import android.view.View
import android.view.ViewGroup
import android.widget.ScrollView
import com.facebook.react.bridge.UIManager
import com.facebook.react.bridge.UIManagerListener
import com.facebook.react.common.annotations.UnstableReactNativeAPI
import com.facebook.react.views.scroll.ReactScrollViewHelper.HasScrollEventThrottle
import java.lang.ref.WeakReference
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.roundToInt
import kotlin.math.sign

/**
 * Moves a chat's list for it while it follows the newest message, as the one
 * thing that does, in the frame each layout change lands.
 *
 * It holds what is on screen still: a chat at its newest message jumped down
 * and back when a row of the last turn, above the screen, shrank and grew back
 * on a refresh. `maintainVisibleContentPosition` cannot help (on Android it
 * anchors to the first partly visible child, which is that same turn), and a
 * correction from JS came frames late. Before each batch of mounts this notes
 * the view two thirds down the screen, with its ancestors in case the batch
 * replaces it; right after the batch (after React Native's own position
 * helper, which listens the same way and was registered first), if the
 * deepest of them still in the list moved, the scroll moves with it. Every
 * batch, as that helper does: Fabric also mounts outside a frame's dispatch
 * (a scroll view's state update), and pairing a dispatch's first and last
 * calls instead missed those. A batch can also shrink the content and grow it
 * back (the row's two renders mounted together): no view moves in the end,
 * but the list's end clamped it in between, so a clamp seen during the batch
 * is undone too.
 *
 * And it follows output: it is on only while the timeline follows the newest
 * message, so whenever the list is short of its end (output came in below, the
 * list is still opening, following was just turned on) it goes there, gliding
 * on the UI thread as the JS follow glide does (useFollowGlide, same curve) but
 * from where the list really is each frame. With the glide in JS a second mover, each undid the other's moves
 * from offsets that scroll events, throttled, had not reported yet.
 *
 * Anything else that moves the list (a finger, the keyboard, a scroll of the
 * screen's own) stops the glide, and until the list is back at its end it is
 * left where that put it (the screen still held through resizes). JS turns the
 * whole thing off for a drag; this covers the frames before it does. Without `glides` (Reduce Motion, or a list still
 * opening) it goes straight to the end instead, as the JS follow does.
 */
@OptIn(UnstableReactNativeAPI::class)
internal class ChatFollow(scrollView: ScrollView, private val uiManager: UIManager) : UIManagerListener {
  private val scrollViewRef = WeakReference(scrollView)
  private val density = scrollView.resources.displayMetrics.density

  // The hold: the view on screen and its ancestors, deepest first, with where each sat.
  private var anchors: List<Anchor> = emptyList()
  private var scrollBefore = 0
  // Whether `willMountItems` noted the batch now mounting (an anchor or not).
  private var inBatch = false
  // Where this last left the list (-1 before it has), and whether something
  // else has since moved it away from its end (see `noteMoves`).
  private var lastKnown = -1
  private var away = false
  // The lowest end the content reached during the batch (see `watchContent`), or -1 outside one.
  private var lowestEnd = -1
  // Weakly: a list removed without JS letting go must not keep its content alive.
  private var watched: WeakReference<View>? = null
  private val contentLayout = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ ->
    val scrollView = scrollViewRef.get()
    if (lowestEnd >= 0 && scrollView != null) lowestEnd = minOf(lowestEnd, maxScrollY(scrollView))
  }

  // The glide: where it has put the list (fractional), the frame it last stepped, and the keyboard's room then.
  private var gliding = false
  private var position = 0f
  private var lastFrameNanos = 0L
  private var paddingBottom = 0

  private val frame = Choreographer.FrameCallback { now -> step(now) }

  // Off under Reduce Motion: the list goes to its end at once.
  var glides = true
    set(value) {
      if (field == value) return
      field = value
      if (value || !started) return
      // A glide under way finishes at once, if it still owns the list.
      val wasGliding = gliding
      stopGlide()
      val scrollView = scrollViewRef.get() ?: return
      if (!wasGliding) return
      if (movedByOther(scrollView)) noteMoves(scrollView, true) else catchUp(scrollView)
    }
  private var started = false

  fun start() {
    started = true
    uiManager.addUIManagerEventListener(this)
    scrollViewRef.get()?.let {
      lastKnown = it.scrollY
      catchUp(it)
    }
  }

  fun stop() {
    started = false
    uiManager.removeUIManagerEventListener(this)
    watched?.get()?.removeOnLayoutChangeListener(contentLayout)
    watched = null
    stopGlide()
  }

  // Listens to the content's layouts after ReactScrollView, whose own listener clamps the scroll.
  private fun watchContent(content: View) {
    if (watched?.get() === content) return
    watched?.get()?.removeOnLayoutChangeListener(contentLayout)
    content.addOnLayoutChangeListener(contentLayout)
    watched = WeakReference(content)
  }

  override fun willMountItems(uiManager: UIManager) {
    anchors = emptyList()
    lowestEnd = -1
    inBatch = false
    val scrollView = scrollViewRef.get() ?: return
    val content = scrollView.getChildAt(0) as? ViewGroup ?: return
    watchContent(content)
    noteMoves(scrollView, scrollView.scrollY != lastKnown && lastKnown >= 0)
    scrollBefore = scrollView.scrollY
    lowestEnd = maxScrollY(scrollView)
    inBatch = true
    // No view on screen to hold (content shorter than the screen, a list not laid out yet): only the follow runs.
    val visibleHeight = scrollView.height - scrollView.paddingTop - scrollView.paddingBottom
    if (visibleHeight <= 0) return
    val chain = ArrayList<Anchor>()
    var view: View? = deepestAt(content, scrollView.scrollY + visibleHeight * 2 / 3)
    while (view != null && view !== content) {
      val top = topIn(view, content) ?: break
      chain.add(Anchor(WeakReference(view), view.id, top))
      view = view.parent as? View
    }
    anchors = chain
  }

  override fun didMountItems(uiManager: UIManager) {
    if (!inBatch) return
    inBatch = false
    val scrollView = scrollViewRef.get() ?: return
    val content = scrollView.getChildAt(0) as? ViewGroup ?: return
    val chain = anchors
    anchors = emptyList()
    val clamped = lowestEnd in 0 until scrollBefore
    lowestEnd = -1
    val held = chain.isNotEmpty() && hold(scrollView, content, chain, clamped)
    // A scroll in the batch that no resize explains came from a command (a
    // scroll of the screen's own, the JS glide): someone else moved the list.
    noteMoves(scrollView, !held && !clamped && scrollView.scrollY != scrollBefore)
    // A glide under way takes in what the batch moved (the hold, the end's
    // clamp, React Native's own helper), so its next step does not read that
    // as someone else's scroll. A finger's move came before the batch and is
    // not taken in.
    if (gliding) position += scrollView.scrollY - scrollBefore
    catchUp(scrollView)
  }

  // JS would have moved the list to its end here (its follow resumed, a send's
  // scroll ended short of output that came in meanwhile): whatever moved it
  // away, it goes there now.
  fun catchUpNow() {
    val scrollView = scrollViewRef.get() ?: return
    away = false
    lastKnown = scrollView.scrollY
    // A glide under way may be stepping from where it last put the list, which
    // something else has since moved: a new one starts from where it is.
    stopGlide()
    catchUp(scrollView)
  }

  // Short of the end (output below the screen, a list still opening): go there.
  private fun catchUp(scrollView: ScrollView) {
    val end = maxScrollY(scrollView)
    if (away || end - scrollView.scrollY <= END_SLOP_PX) return
    if (glides) startGlide(scrollView) else moveTo(scrollView, end)
  }

  // Whether a view on screen moved (and the scroll followed it, here or already).
  private fun hold(scrollView: ScrollView, content: View, chain: List<Anchor>, clamped: Boolean): Boolean {
    // The deepest one the mount kept in the list: a row that drew again can
    // replace its inner views. Kept means the same view for the same tag:
    // Fabric recycles views, and one taken for another row elsewhere moved
    // the list there.
    var shift: Int? = null
    for (anchor in chain) {
      val view = anchor.view.get() ?: continue
      if (view.id != anchor.tag) continue
      val top = topIn(view, content) ?: continue
      shift = top - anchor.top
      break
    }
    // Nothing moved on screen, unless the end clamped the list during the batch.
    if (shift == null || (shift == 0 && !clamped)) return false
    // The screen as it was before the dispatch. A scroll the dispatch already
    // made for the same shift (the end's clamp, React Native's own helper)
    // counts toward it rather than adding to it.
    val target = (scrollBefore + shift).coerceIn(0, maxScrollY(scrollView))
    if (target != scrollView.scrollY) moveTo(scrollView, target)
    return shift != 0
  }

  // Something other than this moved the list since it last did (`moved`): it
  // is left there, away from its end, until it is at its end again.
  private fun noteMoves(scrollView: ScrollView, moved: Boolean) {
    if (moved) away = true
    if (maxScrollY(scrollView) - scrollView.scrollY <= END_SLOP_PX) away = false
    lastKnown = scrollView.scrollY
  }

  private fun startGlide(scrollView: ScrollView) {
    if (gliding) return
    gliding = true
    position = scrollView.scrollY.toFloat()
    paddingBottom = scrollView.paddingBottom
    lastFrameNanos = 0L
    Choreographer.getInstance().postFrameCallback(frame)
  }

  private fun stopGlide() {
    if (!gliding) return
    gliding = false
    Choreographer.getInstance().removeFrameCallback(frame)
  }

  private fun step(nowNanos: Long) {
    if (!gliding) return
    val scrollView = scrollViewRef.get() ?: return stopGlide()
    if (movedByOther(scrollView)) {
      noteMoves(scrollView, true)
      return stopGlide()
    }
    // The first step of a glide (and of one restarted by a catch-up) takes one
    // frame of the display: a fixed 16 ms doubled it on a 120 Hz screen.
    val elapsedMs = if (lastFrameNanos == 0L) framePeriodMs(scrollView) else (nowNanos - lastFrameNanos) / 1_000_000f
    lastFrameNanos = nowNanos
    val target = maxScrollY(scrollView).toFloat()
    val visibleHeight = (scrollView.height - scrollView.paddingTop - scrollView.paddingBottom).toFloat()
    val next = glideStep(position, target, elapsedMs, visibleHeight)
    if (next == position) return stopGlide()
    position = next
    moveTo(scrollView, next.roundToInt())
    Choreographer.getInstance().postFrameCallback(frame)
  }

  private fun framePeriodMs(scrollView: ScrollView): Float {
    val hz = scrollView.display?.refreshRate ?: 60f
    return if (hz > 0f) 1000f / hz else 16f
  }

  // Moved by something else since the glide's last step (a finger, a scroll of
  // the screen's own), or the keyboard changing the list's room: it owns the list.
  private fun movedByOther(scrollView: ScrollView) =
    abs(scrollView.scrollY - position.roundToInt()) > 1 || scrollView.paddingBottom != paddingBottom

  // useFollowGlide's step (timelineScroll.glideStep), in pixels.
  private fun glideStep(from: Float, to: Float, elapsedMs: Float, reach: Float): Float {
    var start = from
    if (reach > 0 && abs(to - start) > reach) start = to - sign(to - start) * reach
    val gap = to - start
    if (abs(gap) < 0.5f * density) return to
    val elapsed = elapsedMs.coerceIn(1f, 48f)
    val eased = abs(gap) * (1 - exp(-elapsed / GLIDE_TAU_MS))
    val distance = minOf(maxOf(eased, GLIDE_MIN_SPEED * density * elapsed), GLIDE_MAX_SPEED * density * elapsed, abs(gap))
    return start + sign(gap) * distance
  }

  private fun moveTo(scrollView: ScrollView, y: Int) {
    // The scroll event goes out even inside the list's throttle window, so JS
    // (its end detection, the jump to the newest message) hears every move.
    (scrollView as? HasScrollEventThrottle)?.lastScrollDispatchTime = 0
    scrollView.scrollTo(scrollView.scrollX, y)
    lastKnown = scrollView.scrollY
  }

  override fun willDispatchViewUpdates(uiManager: UIManager) = Unit

  override fun didDispatchMountItems(uiManager: UIManager) = Unit

  override fun didScheduleMountItems(uiManager: UIManager) = Unit

  /** A view noted before a batch: the React tag it then had, and where its top sat in the content. */
  private class Anchor(val view: WeakReference<View>, val tag: Int, val top: Int)

  companion object {
    // Rounding between layout and scroll positions; not a reader's drag.
    private const val END_SLOP_PX = 2
    // timelineScroll's GLIDE_TAU_MS, GLIDE_MIN_SPEED and GLIDE_MAX_SPEED (points per millisecond).
    private const val GLIDE_TAU_MS = 140f
    private const val GLIDE_MIN_SPEED = 0.2f
    private const val GLIDE_MAX_SPEED = 3f

    // ReactScrollView's own end (its getMaxScrollY): the keyboard's room arrives as bottom padding.
    fun maxScrollY(view: ScrollView): Int {
      val content = view.getChildAt(0) ?: return 0
      return maxOf(0, content.height - (view.height - view.paddingTop - view.paddingBottom))
    }

    // The innermost shown view under a point of the content (y in the content's coordinates).
    private fun deepestAt(content: ViewGroup, y: Int): View? {
      var group: ViewGroup = content
      var localY = y
      var found: View? = null
      while (true) {
        var next: View? = null
        for (index in group.childCount - 1 downTo 0) {
          val child = group.getChildAt(index)
          if (child.visibility == View.VISIBLE && child.height > 0 && localY >= child.top && localY < child.bottom) {
            next = child
            break
          }
        }
        if (next == null) return found
        found = next
        localY -= next.top
        group = next as? ViewGroup ?: return found
      }
    }

    // Where a view's top sits in the content, or null once it is no longer inside it.
    private fun topIn(view: View, content: View): Int? {
      var top = 0
      var current: View = view
      while (current !== content) {
        top += current.top
        current = current.parent as? View ?: return null
      }
      return top
    }
  }
}
