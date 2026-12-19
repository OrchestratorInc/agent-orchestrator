import { View } from "react-native";
import { controlDisc } from "./control-glass.styles";

/**
 * The surface behind an attach panel's control (Close, the "⋯" menu, All
 * Photos) where Liquid Glass doesn't draw (`control-glass.ios` draws it on
 * iOS 26): a dark disc with a light rim, so the control shows over a bright
 * photo and a black preview alike. It sits behind the control's content and
 * never takes a touch.
 */
export function ControlGlass({ radius }: { radius: number }) {
	return <View pointerEvents="none" style={[controlDisc.disc, { borderRadius: radius }]} />;
}
