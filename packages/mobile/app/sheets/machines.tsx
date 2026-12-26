import { Stack, useRouter } from "expo-router";
import { Platform, StyleSheet, View } from "react-native";
import { backOr } from "../../lib/backNavigation";
import { MachineList } from "../../lib/MachineList";
import { ScreenHost } from "../../lib/native-host";
import { useThemeState } from "../../lib/ThemeProvider";
import { ToastHost } from "../../lib/Toast";
import { toolbarIcon } from "../../lib/toolbarIcon";
import { SheetHeader } from "../../lib/ui";
import { useMachineList } from "../../lib/useMachineList";
import { useToast } from "../../lib/useToast";

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

export default function MachinesSheetRoute() {
	const router = useRouter();
	const { scheme } = useThemeState();
	const toast = useToast();
	const list = useMachineList(toast.show);
	if (Platform.OS === "android") {
		return (
			<View style={styles.fill}>
				<MachineList {...list} header={<SheetHeader title="Machines" />} />
				<ToastHost toast={toast} />
			</View>
		);
	}
	return (
		<>
			<Stack.Toolbar placement="right">
				<Stack.Toolbar.Button icon={toolbarIcon({ ios: "checkmark", android: "check" })} accessibilityLabel="Done" onPress={() => backOr(router)} />
			</Stack.Toolbar>
			<ScreenHost style={styles.fill} colorScheme={scheme}>
				<MachineList {...list} />
			</ScreenHost>
			<ToastHost toast={toast} />
		</>
	);
}

const styles = StyleSheet.create({
	fill: { flex: 1 },
});
