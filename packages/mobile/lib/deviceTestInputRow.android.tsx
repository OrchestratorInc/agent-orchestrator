import { RNHostView } from "@expo/ui/jetpack-compose";
import type { ReactElement } from "react";
import { View, type ViewStyle } from "react-native";

export function DeviceTestInputRow({ style, children }: { style?: ViewStyle; children: ReactElement }) {
	return (
		<RNHostView matchContents={{ vertical: true }}>
			<View style={style}>{children}</View>
		</RNHostView>
	);
}
