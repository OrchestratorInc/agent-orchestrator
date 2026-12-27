package ao.mobile.artifactframe

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Picture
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
      Property("bytes") { frame: PosterFrame -> frame.getAdditionalMemoryPressure() }
    }
    View(ArtifactFrameView::class) {
      GroupView<ArtifactFrameView> {}
      Prop("poster") { view: ArtifactFrameView, frame: PosterFrame? ->
        view.poster = frame?.ref
        view.invalidate()
      }
      AsyncFunction("capture") { view: ArtifactFrameView, page: Boolean, promise: Promise ->
        view.capture(page, promise)
      }
    }
  }
}

class PosterFrame(bitmap: Bitmap) : SharedRef<Bitmap>(bitmap) {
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
  var poster: Bitmap? = null

  override fun dispatchDraw(canvas: Canvas) {
    super.dispatchDraw(canvas)
    poster?.takeIf { it.width == width && it.height == height }?.let {
      canvas.drawBitmap(it, 0f, 0f, null)
    }
  }

  fun capture(page: Boolean, promise: Promise) {
    val child = getChildAt(0)
    fun finish() {
      if (!isAttachedToWindow || child == null || child !== getChildAt(0) ||
        width <= 0 || height <= 0 || width.toLong() * height > 524288) {
        promise.resolve()
        return
      }
      try {
        val bitmap = if (Build.VERSION.SDK_INT >= 28 && !page) {
          val picture = Picture()
          child.draw(picture.beginRecording(width, height))
          picture.endRecording()
          Bitmap.createBitmap(picture, width, height, Bitmap.Config.ARGB_8888)
        } else {
          Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { child.draw(Canvas(it)) }
        }
        val first = bitmap.getPixel(0, 0)
        val painted = (0 until height step 3).any { y ->
          (0 until width step 3).any { x -> bitmap.getPixel(x, y) != first }
        }
        promise.resolve(if (painted) PosterFrame(bitmap) else null)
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
