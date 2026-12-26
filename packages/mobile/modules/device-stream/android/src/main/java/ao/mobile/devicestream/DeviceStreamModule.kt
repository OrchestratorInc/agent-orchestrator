package ao.mobile.devicestream

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class DeviceStreamModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AODeviceStream")

    // This build draws the picture turned by the turn prop.
    Constant("turns") { true }

    View(DeviceStreamView::class) {
      Events("onState", "onSize", "onStats")

      Prop("mode") { view: DeviceStreamView, value: String? -> view.mode = value ?: "h264" }
      Prop("url") { view: DeviceStreamView, value: String? -> view.url = value }
      Prop("turn") { view: DeviceStreamView, value: Int? -> view.turn = value ?: 0 }
      Prop("headers") { view: DeviceStreamView, value: Map<String, String>? -> view.headers = value ?: emptyMap() }
    }
  }
}
