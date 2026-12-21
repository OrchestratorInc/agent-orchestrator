package ao.mobile.edgeblur

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class EdgeBlurModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AOEdgeBlur")

    View(EdgeBlurView::class) {
      Prop("barHeight") { view: EdgeBlurView, dp: Float -> view.barHeight = view.px(dp) }
      Prop("tail") { view: EdgeBlurView, dp: Float -> view.tail = view.px(dp) }
      Prop("radius") { view: EdgeBlurView, dp: Float -> view.radius = view.px(dp) }
      Prop("pageColor") { view: EdgeBlurView, color: Int -> view.pageColor = color }
      OnViewDidUpdateProps { view: EdgeBlurView -> view.invalidate() }
    }
  }
}
