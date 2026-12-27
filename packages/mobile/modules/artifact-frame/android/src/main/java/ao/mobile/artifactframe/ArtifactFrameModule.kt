package ao.mobile.artifactframe

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Picture
import android.graphics.Rect
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.sharedobjects.SharedRef
import expo.modules.kotlin.views.ExpoView
import kotlin.math.sqrt

class ArtifactFrameModule : Module() {
  private val pressure = object : ComponentCallbacks2 {
    override fun onConfigurationChanged(config: Configuration) {}
    override fun onLowMemory() = sendEvent("pressure")
    override fun onTrimMemory(level: Int) = sendEvent("pressure")
  }

  override fun definition() = ModuleDefinition {
    Name("AOArtifactFrame")
    Events("pressure")
    OnCreate { appContext.reactContext?.registerComponentCallbacks(pressure) }
    OnDestroy { appContext.reactContext?.unregisterComponentCallbacks(pressure) }

    Class(PosterFrame::class) {
      Property("uniform") { frame: PosterFrame -> frame.uniform }
      Property("bytes") { frame: PosterFrame -> frame.getAdditionalMemoryPressure() }
    }
    View(ArtifactFrameView::class) {
      GroupView<ArtifactFrameView> {}
      Prop("poster") { view: ArtifactFrameView, frame: PosterFrame? ->
        view.poster = frame
        view.invalidate()
      }
      AsyncFunction("capture") { view: ArtifactFrameView, page: Boolean, promise: Promise ->
        view.capture(page, promise)
      }
    }
  }
}

class PosterFrame(bitmap: Bitmap, val width: Int, val height: Int, val uniform: Boolean) : SharedRef<Bitmap>(bitmap) {
  override fun getAdditionalMemoryPressure() = ref.allocationByteCount
}

private fun View.findPage(): WebView? {
  if (this is WebView) return this
  if (this is ViewGroup) {
    for (i in 0 until childCount) getChildAt(i).findPage()?.let { return it }
  }
  return null
}

class ArtifactFrameView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  var poster: PosterFrame? = null
  private val destination = Rect()

  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    poster?.takeIf { it.width == width && it.height == height }?.let {
      destination.set(0, 0, width, height)
      canvas.drawBitmap(it.ref, null, destination, null)
    }
  }

  fun capture(page: Boolean, promise: Promise) {
    val child = getChildAt(0)
    fun finish() {
      if (!isAttachedToWindow || child == null || child !== getChildAt(0) ||
        width <= 0 || height <= 0) {
        promise.resolve()
        return
      }
      try {
        val scale = minOf(1.0, sqrt(500000.0 / width / height))
        val w = maxOf(1, (width * scale).toInt())
        val h = maxOf(1, (height * scale).toInt())
        fun render(canvas: Canvas) {
          canvas.scale(w.toFloat() / width, h.toFloat() / height)
          child.draw(canvas)
        }
        val bitmap = if (Build.VERSION.SDK_INT >= 28 && !page) {
          val picture = Picture()
          render(picture.beginRecording(w, h))
          picture.endRecording()
          Bitmap.createBitmap(picture, w, h, Bitmap.Config.ARGB_8888)
        } else {
          Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { render(Canvas(it)) }
        }
        val first = bitmap.getPixel(0, 0)
        val uniform = page && (0 until h step maxOf(1, h / 96)).all { y ->
          (0 until w step maxOf(1, w / 96)).all { x -> bitmap.getPixel(x, y) == first }
        }
        promise.resolve(PosterFrame(bitmap, width, height, uniform))
      } catch (_: RuntimeException) {
        promise.resolve()
      }
    }
    val web = if (page) findPage() else null
    if (web == null) postOnAnimation { finish() }
    else web.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
      override fun onComplete(requestId: Long) = finish()
    })
  }
}
