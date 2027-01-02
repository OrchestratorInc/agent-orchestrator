import { Group, Spacer } from "@expo/ui/swift-ui";
import { frame } from "@expo/ui/swift-ui/modifiers";
import { Platform, StyleSheet, View } from "react-native";
import { glassPanel } from "../glass";
import { InlineHost } from "../native-host";
import { onCamera } from "../tokens";
import { controlDisc } from "./control-glass.styles";

// Liquid Glass arrived in iOS 26; earlier versions draw the glass modifier as
// nothing, so they keep the plain disc.
const glassSupported = parseInt(String(Platform.Version), 10) >= 26;

/**
 * The Liquid Glass behind an attach panel's control (Close, the "⋯" menu, All
 * Photos), as ChatGPT's camera draws its buttons: the system material,
 * darkened a little so the white mark reads over a bright photo as well as a
 * black preview.
 *
 * Only the material comes from SwiftUI. The touch stays on the React Native
 * control above it (a Pressable, or the menu's trigger), so the glass is not
 * interactive and never takes a touch. It is drawn dark whatever the app's
 * theme, as the panel always is.
 */
export function ControlGlass({ radius }: { radius: number }) {
	if (!glassSupported) return <View pointerEvents="none" style={[controlDisc.disc, { borderRadius: radius }]} />;
	return (
		<View pointerEvents="none" style={StyleSheet.absoluteFill}>
			<InlineHost style={StyleSheet.absoluteFill} colorScheme="dark">
				{/* The host fills the control, and the unbounded frame fills the host:
				    the spacer gives SwiftUI something to lay out. */}
				<Group modifiers={[frame({ maxWidth: 2000, maxHeight: 2000 }), glassPanel(radius, onCamera.controlGlassTint, false)]}>
					<Spacer />
				</Group>
			</InlineHost>
		</View>
	);
}
