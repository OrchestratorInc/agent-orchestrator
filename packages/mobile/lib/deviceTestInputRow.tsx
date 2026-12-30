import type { ReactElement } from "react";
import { View, type ViewStyle } from "react-native";

export function DeviceTestInputRow({ style, children }: { style?: ViewStyle; children: ReactElement }) {
	return <View style={style}>{children}</View>;
}
