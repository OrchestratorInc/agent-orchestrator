import { Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Platform, StyleSheet, TextInput, View } from "react-native";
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
	const [loadError, setLoadError] = useState<string | null>(null);
	const [acting, setActing] = useState<string | null>(null);
	const [selectedDevice, setSelectedDevice] = useState<string>("");
	const [selectedDuration, setSelectedDuration] = useState<string>("300");
	const [manualDeviceId, setManualDeviceId] = useState("");
	const deviceSetRef = useRef(false);
	const lastPlatformRef = useRef<string | undefined>(undefined);
	const refreshSeqRef = useRef(0);

	const refresh = useCallback(async () => {
		if (!hostId) {
			setLoading(false);
			setRequests([]);
			return;
		}
		const seq = ++refreshSeqRef.current;
		setLoading(true);
		setLoadError(null);
		try {
			const items = await listHostDeviceTestRequests(hostId);
			if (seq !== refreshSeqRef.current) return;
			setRequests(items);
		} catch {
			if (seq !== refreshSeqRef.current) return;
			setRequests([]);
			setLoadError("Could not load device test requests.");
		}
		const cfg = configForHost(hostId);
		if (cfg) {
			try {
				const status = await getDeviceStatus(cfg);
				if (seq !== refreshSeqRef.current) return;
				const deviceList = status.devices ?? [];
				setDevices(deviceList);
				if (deviceList.length && !deviceSetRef.current) {
					setSelectedDevice(deviceList[0].id);
					deviceSetRef.current = true;
				}
			} catch {
				// Host unreachable; owner types the device ID.
			}
		}
		if (seq !== refreshSeqRef.current) return;
		setLoading(false);
	}, [hostId, configForHost]);

	useEffect(() => { void refresh(); }, [refresh]);

	const pendingPlatform = requests?.find((r) => r.status === "pending")?.platform;

	useEffect(() => {
		if (pendingPlatform && pendingPlatform !== lastPlatformRef.current) {
			lastPlatformRef.current = pendingPlatform;
			setSelectedDevice("");
			setManualDeviceId("");
			deviceSetRef.current = false;
			const match = devices.find((d) => d.platform === pendingPlatform);
			if (match) {
				setSelectedDevice(match.id);
				deviceSetRef.current = true;
			}
		}
	}, [pendingPlatform, devices]);

	const deviceOptions = devices
		.filter((d) => !pendingPlatform || d.platform === pendingPlatform)
		.map((d) => ({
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
			const result = await decideDeviceTestRequest(hostId, req.id, action, options);
			if (!result && action !== "deny") {
				Alert.alert("Error", `Could not ${action} the request. It may have changed state.`);
			}
			await refresh();
		} catch {
			Alert.alert("Error", `Could not ${action} the request.`);
		} finally {
			setActing(null);
		}
	}

	function handleApprove(req: DeviceTestRequest) {
		const deviceId = selectedDevice || manualDeviceId.trim();
		const duration = Number(selectedDuration);
		if (!deviceId) {
			if (Platform.OS === "ios") {
				Alert.prompt(
					"Approve device test",
					`Enter device ID for ${req.platform} test:`,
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
			} else {
				Alert.alert("Device ID required", "Enter a device ID in the text field above, then approve.");
			}
			return;
		}
		void doAction(req, "approve", { deviceId, durationSeconds: duration });
	}

	return (
		<View style={[styles.container, { backgroundColor: t.bgBase }]}>
			<Stack.Screen options={{ title: "Device Test Requests" }} />
			{loading ? (
				<View style={styles.center}><Spinner /></View>
			) : loadError ? (
				<EmptyState
					title="Load failed"
					message={loadError}
					action={<SettingsButtonRow icon="refresh" label="Retry" onPress={() => void refresh()} />}
				/>
			) : !requests?.length ? (
				<EmptyState
					title="No pending requests"
					message="Device test requests from Cloud sessions will appear here."
					action={<SettingsButtonRow icon="refresh" label="Refresh" onPress={() => void refresh()} />}
				/>
			) : (
				<SettingsForm>
					<SettingsSection title="Device &amp; Duration">
						{deviceOptions.length > 0 ? (
							<SettingsPickerRow
								icon="device"
								label="Device"
								options={deviceOptions}
								selectedValue={selectedDevice}
								onValueChange={setSelectedDevice}
							/>
						) : (
							<View style={styles.inputRow}>
								<TextInput
									style={[styles.input, { color: t.textPrimary, borderColor: t.borderDefault }]}
									placeholder="Device ID (e.g. emulator-5554)"
									placeholderTextColor={t.textSecondary}
									value={manualDeviceId}
									onChangeText={setManualDeviceId}
									autoCapitalize="none"
									autoCorrect={false}
								/>
							</View>
						)}
						<SettingsPickerRow
							icon="waiting"
							label="Duration"
							options={DURATION_OPTIONS as unknown as { label: string; value: string }[]}
							selectedValue={selectedDuration}
							onValueChange={setSelectedDuration}
						/>
					</SettingsSection>
					<SettingsButtonRow icon="refresh" label="Refresh" onPress={() => void refresh()} />
					{requests.map((req) => (
						<SettingsSection key={req.id} title={`${req.platform.toUpperCase()} \u2014 ${req.status}`}>
							<SettingsValueRow icon="experimental" label="Test plan" value={req.testPlan} wraps />
							{req.buildRef ? <SettingsValueRow icon="github" label="Build" value={req.buildRef} /> : null}
							{req.buildDigest ? <SettingsValueRow icon="checkmark" label="Digest" value={req.buildDigest} wraps /> : null}
							{req.dataCapture ? <SettingsValueRow icon="fileSize" label="Captures" value={req.dataCapture} wraps /> : null}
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
							{(req.status === "approved" || req.status === "running") && (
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
							{req.status === "revoked" && req.cancelState && (
								<>
									<SettingsValueRow
										icon={req.cancelState === "confirmed" ? "checkmark" : "status"}
										label="Cancel state"
										value={req.cancelState === "confirmed" ? "Host confirmed stop" : req.cancelState === "stopping" ? "Stopping\u2026" : "Unknown (host may be offline)"}
									/>
									{(req.cancelState === "unknown" || req.cancelState === "stopping") && (
										<SettingsButtonRow
											icon="refresh"
											label="Retry stop"
											loading={acting === req.id}
											onPress={() => doAction(req, "revoke")}
										/>
									)}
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
	inputRow: { paddingHorizontal: 16, paddingVertical: 8 },
	input: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
});
