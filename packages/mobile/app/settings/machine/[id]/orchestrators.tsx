import { Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { getSettings, setOrchestratorNotifications, type OrchestratorNotifications } from "../../../../lib/api";
import { haptics } from "../../../../lib/haptics";
import { hostIdFromMachineRoute } from "../../../../lib/machineRoute";
import { SettingsForm, SettingsSection, SettingsToggleRow } from "../../../../lib/SettingsForm";
import { Spinner } from "../../../../lib/Spinner";
import { useApp } from "../../../../lib/store";
import { useTheme } from "../../../../lib/ThemeProvider";
import { ToastHost } from "../../../../lib/Toast";
import { EmptyState } from "../../../../lib/ui";
import { useToast } from "../../../../lib/useToast";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

type Key = keyof OrchestratorNotifications;

/**
 * What a V2 machine's orchestrators notify about. The machine keeps the
 * choice, so it holds for its desktop app and every paired phone; each message
 * reaches the chat either way.
 */
export default function OrchestratorNotificationsScreen() {
	const { id: segment } = useLocalSearchParams<{ id: string }>();
	const hostId = hostIdFromMachineRoute(segment);
	const t = useTheme();
	const toast = useToast();
	const { configForHost } = useApp();
	const cfg = hostId ? configForHost(hostId) : null;
	const [value, setValue] = useState<OrchestratorNotifications | null | undefined>(undefined);
	// Taps can overlap: only the latest may set the switches from its answer.
	const latest = useRef(0);

	useEffect(() => {
		if (!cfg) { setValue(null); return; }
		let live = true;
		getSettings(cfg)
			.then((settings) => { if (live) setValue(settings.orchestratorNotifications ?? null); })
			.catch(() => { if (live) setValue(null); });
		return () => { live = false; };
	// eslint-disable-next-line react-hooks/exhaustive-deps -- read once per machine
	}, [hostId]);

	async function toggle(key: Key, next: boolean) {
		if (!cfg || !value) return;
		haptics.select();
		const before = value;
		const run = ++latest.current;
		setValue({ ...value, [key]: next });
		try {
			const saved = await setOrchestratorNotifications(cfg, { [key]: next });
			if (run === latest.current) setValue(saved);
		} catch {
			haptics.error();
			if (run === latest.current) setValue(before);
			toast.show("Couldn't save. Try again.");
		}
	}

	const title = <Stack.Screen options={{ title: "Orchestrator notifications" }} />;
	if (value === undefined) {
		return <View style={[styles.screen, styles.center, { backgroundColor: t.bgBase }]}>{title}<Spinner size="large" accessibilityLabel="Loading" /></View>;
	}
	if (value === null) {
		return (
			<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
				{title}
				<EmptyState icon="disconnected" title="Couldn't load" message="Connect to this machine and try again." />
			</View>
		);
	}
	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			{title}
			<SettingsForm testID="orchestrator-notifications">
				<SettingsSection title="Notify me" footer="Saved on this machine, for its desktop app too.">
					<SettingsToggleRow
						icon="notifications"
						label="When it needs you"
						value={value.needsYou}
						onValueChange={(next) => void toggle("needsYou", next)}
						testID="orchestrator-notify-needs-you"
					/>
					<SettingsToggleRow
						icon="notifications"
						label="When a routine finishes"
						value={value.routines}
						onValueChange={(next) => void toggle("routines", next)}
						testID="orchestrator-notify-routines"
					/>
				</SettingsSection>
			</SettingsForm>
			<ToastHost toast={toast} />
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
	center: { alignItems: "center", justifyContent: "center" },
});
