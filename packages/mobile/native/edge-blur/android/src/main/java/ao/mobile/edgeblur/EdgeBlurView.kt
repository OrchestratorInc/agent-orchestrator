package ao.mobile.edgeblur

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.BlendMode
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.Shader
import android.os.Build
import android.view.View
import androidx.annotation.RequiresApi
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView
import kotlin.math.ceil

/**
 * Its children, with what passes under a clear bar at the top blurred: iOS 26's
 * soft scroll edge, on Android 12 and later. Older versions draw the children
 * alone.
 *
 * The children are recorded once and drawn twice, sharp and then blurred over
 * the top strip. The blurred copy is whole through the bar and fades out over
 * `tail`, so the blur has no edge of its own.
 */
@SuppressLint("ViewConstructor")
class EdgeBlurView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  /** All in pixels. */
  var barHeight = 0f
  var tail = 0f
  var radius = 0f

  /** Behind the children, which are mostly transparent: blurred alone, text would smear into nothing. */
  var pageColor = Color.TRANSPARENT

  private val edge = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Edge() else null

  fun px(dp: Float) = dp * resources.displayMetrics.density

  // A child that redraws updates its own display list and leaves this view's
  // alone. The blurred copy is a second drawing of the same list, which only
  // follows when this view draws again.
  override fun onDescendantInvalidated(child: View, target: View) {
    super.onDescendantInvalidated(child, target)
    if (edge != null) invalidate()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val strip = ceil(barHeight + tail).toInt()
    if (edge != null && canvas.isHardwareAccelerated && barHeight > 0f && radius > 0f && width > 0 && height > 0) {
      edge.draw(canvas, minOf(strip, height)) { super.dispatchDraw(it) }
    } else {
      super.dispatchDraw(canvas)
    }
  }

  @RequiresApi(Build.VERSION_CODES.S)
  private inner class Edge {
    private val content = RenderNode("AOEdgeBlurContent")
    private val blurred = RenderNode("AOEdgeBlurStrip")
    private var effectRadius = 0f
    private var effectStrip = 0
    private var effectBar = 0f

    fun draw(canvas: Canvas, strip: Int, drawChildren: (Canvas) -> Unit) {
      content.setPosition(0, 0, width, height)
      val contentCanvas = content.beginRecording()
      try {
        drawChildren(contentCanvas)
      } finally {
        content.endRecording()
      }
      canvas.drawRenderNode(content)

      if (effectRadius != radius || effectStrip != strip || effectBar != barHeight) {
        blurred.setRenderEffect(blurThenFade(strip))
        effectRadius = radius
        effectStrip = strip
        effectBar = barHeight
      }
      // Taller than the strip by the blur's reach, so its last rows blur what
      // is really below them rather than the clamped edge. The fade leaves
      // nothing of the extra rows.
      val rows = minOf(height.toFloat(), strip + radius * 2)
      blurred.setPosition(0, 0, ceil(width / SHRINK).toInt(), ceil(rows / SHRINK).toInt())
      val blurredCanvas = blurred.beginRecording()
      try {
        blurredCanvas.drawColor(pageColor)
        blurredCanvas.scale(1 / SHRINK, 1 / SHRINK)
        blurredCanvas.drawRenderNode(content)
      } finally {
        blurred.endRecording()
      }

      val saved = canvas.save()
      canvas.scale(SHRINK, SHRINK)
      canvas.drawRenderNode(blurred)
      canvas.restoreToCount(saved)
    }

    /** In the shrunken copy's own pixels, and in one pass rather than faded in a full-size layer. */
    private fun blurThenFade(strip: Int): RenderEffect {
      val blur = RenderEffect.createBlurEffect(radius / SHRINK, radius / SHRINK, Shader.TileMode.CLAMP)
      val fade = RenderEffect.createShaderEffect(fade(strip / SHRINK, barHeight / SHRINK))
      return RenderEffect.createBlendModeEffect(blur, fade, BlendMode.DST_IN)
    }

    /** Whole through the bar, then a smoothstep to nothing, gentle at both ends. */
    private fun fade(strip: Float, bar: Float): Shader {
      val from = (bar / strip).coerceIn(0f, 1f)
      val colors = IntArray(FADE_STEPS + 2)
      val stops = FloatArray(FADE_STEPS + 2)
      colors[0] = Color.BLACK
      stops[0] = 0f
      for (i in 0..FADE_STEPS) {
        val at = i / FADE_STEPS.toFloat()
        val eased = at * at * (3 - 2 * at)
        colors[i + 1] = Color.argb(((1 - eased) * 255).toInt(), 0, 0, 0)
        stops[i + 1] = from + (1 - from) * at
      }
      return LinearGradient(0f, 0f, 0f, strip, colors, stops, Shader.TileMode.CLAMP)
    }
  }

  private companion object {
    const val FADE_STEPS = 10

    /** How far the copy is shrunk before it is blurred. The blur is far wider than what this loses. */
    const val SHRINK = 4f
  }
}
