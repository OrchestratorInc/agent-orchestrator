import { LoadingState } from "../../../../lib/LoadingState";
import { Stack, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { getSettings, setOrchestratorNotifications, type OrchestratorNotifications } from "../../../../lib/api";
import { haptics } from "../../../../lib/haptics";
import { hostIdFromMachineRoute } from "../../../../lib/machineRoute";
import { SettingsForm, SettingsSection, SettingsToggleRow } from "../../../../lib/SettingsForm";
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
	const connected = Boolean(cfg);
	const [value, setValue] = useState<OrchestratorNotifications | null | undefined>(undefined);
	// Taps can overlap: saves go one at a time, and the switches follow the machine's answer after the last.
	const latest = useRef(0);
	const saved = useRef<OrchestratorNotifications | null>(null);
	const saves = useRef(Promise.resolve());

	useEffect(() => {
		if (!cfg) return;
		let live = true;
		const run = latest.current;
		setValue((current) => current ?? undefined);
		getSettings(cfg)
			.then((settings) => {
				if (!live || run !== latest.current) return;
				saved.current = settings.orchestratorNotifications ?? null;
				setValue(saved.current);
			})
			.catch(() => { if (live) setValue((current) => current ?? null); });
		return () => { live = false; };
	// eslint-disable-next-line react-hooks/exhaustive-deps -- read each time the machine connects
	}, [hostId, connected]);

	function toggle(key: Key, next: boolean) {
		if (!cfg || !value) return;
		haptics.select();
		const run = ++latest.current;
		setValue({ ...value, [key]: next });
		saves.current = saves.current.then(async () => {
			try {
				saved.current = await setOrchestratorNotifications(cfg, { [key]: next });
			} catch {
				haptics.error();
				toast.show("Couldn't save. Try again.");
			}
			if (run === latest.current) setValue(saved.current);
		});
	}

	const title = <Stack.Screen options={{ title: "Orchestrator notifications" }} />;
	if (value === undefined && connected) {
		return <View style={[styles.screen, styles.center, { backgroundColor: t.bgBase }]}>{title}<LoadingState label="Opening orchestrators" /></View>;
	}
	if (!value) {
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
						onValueChange={(next) => toggle("needsYou", next)}
						testID="orchestrator-notify-needs-you"
					/>
					<SettingsToggleRow
						icon="notifications"
						label="When a routine finishes"
						value={value.routines}
						onValueChange={(next) => toggle("routines", next)}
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
