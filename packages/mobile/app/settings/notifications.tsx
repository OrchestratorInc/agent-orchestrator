import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { MACHINE_NOTIFICATION_KINDS, type MachineNotificationKindId } from "../../../shared/notifications/kinds";
import { useAccountState } from "../../lib/account";
import { useCloud } from "../../lib/cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../../lib/cloud/mapping";
import { haptics } from "../../lib/haptics";
import { loadHosts, type Host as PairedHost } from "../../lib/hosts";
import { machineAppearance, machineSymbolNames } from "../../lib/machineAppearance";
import { loadNotificationPreferences, setHostMuted, setKindMuted, useNotificationPreferences } from "../../lib/notificationPreferences";
import { SettingsForm, SettingsSection, SettingsToggleRow, type SettingsIconName } from "../../lib/SettingsForm";
import { useTheme } from "../../lib/ThemeProvider";

export { RouteErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

/** Each kind's glyph, from the ones every settings row can already draw. */
const KIND_ICONS: Record<MachineNotificationKindId, SettingsIconName> = {
	needs_input: "chat",
	turn_finished: "checkmark",
	review_completed: "review",
	review_changes: "edit",
	ready_to_merge: "status",
	pr_merged: "checkmark",
	pr_closed: "cancel",
	other: "notifications",
};

/**
 * What this phone is pushed: each paired machine and Orchestrator Cloud can be
 * muted, and so can each kind a machine sends. These are the phone's own
 * settings; a desktop keeps its own. Machines learn the choice the next time
 * the phone registers with them, at once for the connected ones.
 */
export default function NotificationSettingsScreen() {
	const t = useTheme();
	const preferences = useNotificationPreferences();
	const accountState = useAccountState();
	const cloud = useCloud();
	const [hosts, setHosts] = useState<PairedHost[]>([]);
	const signedIn = (accountState.kind === "signed-in" || accountState.kind === "refreshing") && cloud.status !== "signed-out";

	useEffect(() => {
		let current = true;
		void loadNotificationPreferences();
		void loadHosts().then((loaded) => {
			// A machine without an id yet (migrated, not connected since) can't
			// carry a choice; it gets its switch once it adopts one.
			if (current) setHosts(loaded.filter((host) => host.id));
		}).catch(() => {});
		return () => {
			current = false;
		};
	}, []);

	function muteHost(hostId: string, on: boolean) {
		haptics.select();
		setHostMuted(hostId, !on);
	}

	function muteKind(kind: MachineNotificationKindId, on: boolean) {
		haptics.select();
		setKindMuted(kind, !on);
	}

	return (
		<View style={[styles.screen, { backgroundColor: t.bgBase }]}>
			<SettingsForm testID="settings-notifications-list">
				{hosts.length > 0 || signedIn ? (
					<SettingsSection title="Machines">
						{hosts.map((host) => (
							<SettingsToggleRow
								key={host.id}
								icon={machineSymbolNames[machineAppearance(host).symbol]}
								label={host.name}
								value={!preferences.mutedHosts.includes(host.id)}
								onValueChange={(on) => muteHost(host.id, on)}
								testID={`settings-notifications-machine-${host.id}`}
							/>
						))}
						{signedIn ? (
							<SettingsToggleRow
								icon="cloud"
								label="Orchestrator Cloud"
								value={!preferences.mutedHosts.includes(CLOUD_HOST_ID)}
								onValueChange={(on) => muteHost(CLOUD_HOST_ID, on)}
								testID="settings-notifications-cloud"
							/>
						) : null}
					</SettingsSection>
				) : null}
				<SettingsSection title="From your machines">
					{MACHINE_NOTIFICATION_KINDS.map((kind) => (
						<SettingsToggleRow
							key={kind.id}
							icon={KIND_ICONS[kind.id]}
							label={kind.label}
							value={!preferences.mutedKinds.includes(kind.id)}
							onValueChange={(on) => muteKind(kind.id, on)}
							testID={`settings-notifications-kind-${kind.id}`}
						/>
					))}
				</SettingsSection>
			</SettingsForm>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
});
