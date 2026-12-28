import { Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";
import { getDeviceStatus, type DeviceSummary } from "../../../../lib/api";
import { decideDeviceTestRequest, listHostDeviceTestRequests, type DeviceTestRequest } from "../../../../lib/deviceTestRequests";
import { haptics } from "../../../../lib/haptics";
import { hostIdFromMachineRoute } from "../../../../lib/machineRoute";
import { SettingsButtonRow, SettingsForm, SettingsPickerRow, SettingsSection, SettingsValueRow } from "../../../../lib/SettingsForm";
import { Spinner } from "../../../../lib/Spinner";
import { useApp } from "../../../../lib/store";
import { useTheme } from "../../../../lib/ThemeProvider";
import { EmptyState } from "../../../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../../../lib/RouteErrorBoundary";

const DURATION_OPTIONS = [
	{ label: "5 min", value: "300" },
	{ label: "15 min", value: "900" },
	{ label: "30 min", value: "1800" },
	{ label: "60 min", value: "3600" },
] as const;

export default function DeviceTestRequestsScreen() {
	const { id: segment } = useLocalSearchParams<{ id: string }>();
	const hostId = hostIdFromMachineRoute(segment);
	const t = useTheme();
	const { configForHost } = useApp();
	const [requests, setRequests] = useState<DeviceTestRequest[] | null>(null);
	const [devices, setDevices] = useState<DeviceSummary[]>([]);
	const [loading, setLoading] = useState(true);
	const [acting, setActing] = useState<string | null>(null);
	const [selectedDevice, setSelectedDevice] = useState<string>("");
	const [selectedDuration, setSelectedDuration] = useState<string>("300");

	const refresh = useCallback(async () => {
		if (!hostId) return;
		setLoading(true);
		try {
			const items = await listHostDeviceTestRequests(hostId);
			setRequests(items);
		} catch {
			setRequests([]);
		}
		const cfg = configForHost(hostId);
		if (cfg) {
			try {
				const status = await getDeviceStatus(cfg);
				setDevices(status.devices ?? []);
				if (status.devices?.length && !selectedDevice) {
					setSelectedDevice(status.devices[0].id);
				}
			} catch {
				// Host unreachable; owner types the device ID.
			}
		}
		setLoading(false);
	}, [hostId, configForHost, selectedDevice]);

	useEffect(() => { void refresh(); }, [refresh]);

	const deviceOptions = devices.map((d) => ({
		label: `${d.name} (${d.platform})`,
		value: d.id,
	}));

	async function doAction(
		req: DeviceTestRequest,
		action: "approve" | "deny" | "revoke",
		options?: { deviceId?: string; durationSeconds?: number },
	) {
		if (!hostId) return;
		setActing(req.id);
		haptics.select();
		try {
			await decideDeviceTestRequest(hostId, req.id, action, options);
			await refresh();
		} catch {
			Alert.alert("Error", `Could not ${action} the request.`);
		} finally {
			setActing(null);
		}
	}

	function handleApprove(req: DeviceTestRequest) {
		const deviceId = selectedDevice;
		const duration = Number(selectedDuration);
		if (!deviceId) {
			Alert.prompt(
				"Approve device test",
				`Allow ${req.platform} test on this host?\n\nTest: ${req.testPlan}\n\nEnter device ID:`,
				[
					{ text: "Cancel", style: "cancel" },
					{
						text: "Approve",
						onPress: async (typed) => {
							if (!typed?.trim()) return;
							await doAction(req, "approve", { deviceId: typed.trim(), durationSeconds: duration });
						},
					},
				],
				"plain-text",
			);
			return;
		}
		void doAction(req, "approve", { deviceId, durationSeconds: duration });
	}

	return (
		<View style={[styles.container, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: "Device Test Requests" }} />
			{loading ? (
				<View style={styles.center}><Spinner /></View>
			) : !requests?.length ? (
				<EmptyState title="No pending requests" message="Device test requests from Cloud sessions will appear here." />
			) : (
				<SettingsForm>
					{deviceOptions.length > 0 && (
						<SettingsSection title="Device &amp; Duration">
							<SettingsPickerRow
								icon="device"
								label="Device"
								options={deviceOptions}
								selectedValue={selectedDevice}
								onValueChange={setSelectedDevice}
							/>
							<SettingsPickerRow
								icon="waiting"
								label="Duration"
								options={DURATION_OPTIONS as unknown as { label: string; value: string }[]}
								selectedValue={selectedDuration}
								onValueChange={setSelectedDuration}
							/>
						</SettingsSection>
					)}
					{requests.map((req) => (
						<SettingsSection key={req.id} title={`${req.platform.toUpperCase()} \u2014 ${req.status}`}>
							<SettingsValueRow icon="experimental" label="Test plan" value={req.testPlan} wraps />
							{req.buildRef ? <SettingsValueRow icon="github" label="Build" value={req.buildRef} /> : null}
							{req.dataCapture ? <SettingsValueRow icon="fileSize" label="Captures" value={req.dataCapture} /> : null}
							<SettingsValueRow icon="organization" label="Session" value={req.sessionId.slice(0, 8)} />
							{req.expiresAt ? <SettingsValueRow icon="waiting" label="Expires" value={new Date(req.expiresAt).toLocaleTimeString()} /> : null}
							{req.status === "pending" && (
								<>
									<SettingsButtonRow
										icon="checkmark"
										label="Approve"
										loading={acting === req.id}
										onPress={() => handleApprove(req)}
									/>
									<SettingsButtonRow
										icon="cancel"
										label="Deny"
										destructive
										loading={acting === req.id}
										onPress={() => doAction(req, "deny")}
									/>
								</>
							)}
							{req.status === "approved" && (
								<>
									<SettingsValueRow icon="device" label="Device" value={req.deviceId ?? "\u2014"} />
									<SettingsButtonRow
										icon="cancel"
										label="Revoke"
										destructive
										loading={acting === req.id}
										onPress={() => doAction(req, "revoke")}
									/>
								</>
							)}
						</SettingsSection>
					))}
				</SettingsForm>
			)}
		</View>
	);
}

const styles = StyleSheet.create({
	container: { flex: 1 },
	center: { flex: 1, justifyContent: "center", alignItems: "center" },
});
