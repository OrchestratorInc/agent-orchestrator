import { Stack, useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, StyleSheet, TextInput, View } from "react-native";
import { getDeviceStatus, type DeviceSummary } from "../../../../lib/api";
import { decideDeviceTestRequest, listHostDeviceTestRequests, type DeviceTestRequest } from "../../../../lib/deviceTestRequests";
import { defaultPerRequest, deviceOptionsFor, updateRequestState, type PerRequestState } from "../../../../lib/deviceTestApproval";
import { DeviceTestInputRow } from "../../../../lib/deviceTestInputRow";
import { RefreshSequencer, executeRefresh, submitApproval } from "../../../../lib/deviceTestRefresh";
import { haptics } from "../../../../lib/haptics";
import { hostIdFromMachineRoute } from "../../../../lib/machineRoute";
import { textSelectionColors } from "../../../../lib/textSelection";
import { SettingsButtonRow, SettingsForm, SettingsPickerRow, SettingsSection, SettingsValueRow } from "../../../../lib/SettingsForm";
import { Spinner } from "../../../../lib/Spinner";
import { useApp } from "../../../../lib/store";
import { useTheme } from "../../../../lib/ThemeProvider";
import { Button, EmptyState } from "../../../../lib/ui";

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
	const [perRequest, setPerRequest] = useState<Record<string, PerRequestState>>({});
	const [sequencer] = useState(() => new RefreshSequencer());
	const perRequestRef = useRef(perRequest);
	perRequestRef.current = perRequest;

	function getState(reqId: string): PerRequestState {
		return perRequest[reqId] ?? defaultPerRequest();
	}

	function updateState(reqId: string, patch: Partial<PerRequestState>) {
		setPerRequest((prev) => updateRequestState(prev, reqId, patch));
	}

	const hostIdRef = useRef(hostId);
	useEffect(() => {
		if (hostIdRef.current !== hostId) {
			sequencer.invalidate();
			setRequests(null);
			setDevices([]);
			setPerRequest({});
			setLoadError(null);
			hostIdRef.current = hostId;
		}
	}, [hostId, sequencer]);

	const refresh = useCallback(async () => {
		if (!hostId) {
			sequencer.invalidate();
			setLoading(false);
			setRequests([]);
			setDevices([]);
			setPerRequest({});
			return;
		}
		setLoading(true);
		setLoadError(null);
		const cfg = configForHost(hostId);
		const result = await executeRefresh(hostId, {
			listRequests: (hid) => listHostDeviceTestRequests(hid),
			getDevices: cfg
				? async () => { const s = await getDeviceStatus(cfg); return s.devices ?? []; }
				: async () => [],
		}, sequencer, perRequestRef.current);
		if (!result) return;
		setRequests(result.requests);
		setDevices(result.devices);
		setPerRequest(result.perRequest);
		setLoadError(result.error);
		setLoading(false);
	}, [hostId, configForHost, sequencer]);

	useEffect(() => { void refresh(); }, [refresh]);

	const actionHostRef = useRef(hostId);
	actionHostRef.current = hostId;

	async function doAction(
		req: DeviceTestRequest,
		action: "approve" | "deny" | "revoke",
		options?: { deviceId?: string; durationSeconds?: number },
	) {
		if (!hostId) return;
		const actionHost = hostId;
		setActing(req.id);
		haptics.select();
		try {
			const result = await decideDeviceTestRequest(actionHost, req.id, action, options);
			if (!result && action !== "deny") {
				Alert.alert("Error", `Could not ${action} the request. It may have changed state.`);
			}
			if (actionHostRef.current === actionHost) {
				await refresh();
			}
		} catch {
			Alert.alert("Error", `Could not ${action} the request.`);
		} finally {
			setActing(null);
		}
	}

	function handleApprove(req: DeviceTestRequest) {
		const state = getState(req.id);
		void (async () => {
			setActing(req.id);
			haptics.select();
			try {
				const result = await submitApproval(hostId ?? "", req.id, state, devices, {
					decide: decideDeviceTestRequest,
				});
				if (!result.submitted) {
					if (result.reason === "no_device") {
						Alert.alert("Device ID required", "Enter a device ID in the field below, then approve.");
					} else if (result.reason === "device_unavailable") {
						Alert.alert("Device unavailable", "The selected device is no longer connected. Pick another or enter an ID manually.");
					}
					return;
				}
				if (!result.result) {
					Alert.alert("Error", "Could not approve the request. It may have changed state.");
				}
				if (actionHostRef.current === hostId) {
					await refresh();
				}
			} catch {
				Alert.alert("Error", "Could not approve the request.");
			} finally {
				setActing(null);
			}
		})();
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
					action={<Button title="Retry" icon="refresh" onPress={() => void refresh()} />}
				/>
			) : !requests?.length ? (
				<EmptyState
					title="No pending requests"
					message="Device test requests from Cloud sessions will appear here."
					action={<Button title="Refresh" icon="refresh" onPress={() => void refresh()} />}
				/>
			) : (
				<SettingsForm>
					<SettingsButtonRow icon="refresh" label="Refresh" onPress={() => void refresh()} />
					{requests.map((req) => {
						const state = getState(req.id);
						const opts = deviceOptionsFor(devices, req.platform);
						return (
							<SettingsSection key={req.id} title={`${req.platform.toUpperCase()} \u2014 ${req.status}`}>
								<SettingsValueRow icon="experimental" label="Test plan" value={req.testPlan} wraps />
								{req.buildRef ? <SettingsValueRow icon="github" label="Build" value={req.buildRef} /> : null}
								{req.buildDigest ? <SettingsValueRow icon="checkmark" label="Digest" value={req.buildDigest} wraps /> : null}
								{req.dataCapture ? <SettingsValueRow icon="fileSize" label="Captures" value={req.dataCapture} wraps /> : null}
								<SettingsValueRow icon="organization" label="Session" value={req.sessionId.slice(0, 8)} />
								{req.expiresAt ? <SettingsValueRow icon="waiting" label="Expires" value={new Date(req.expiresAt).toLocaleTimeString()} /> : null}
								{req.status === "pending" && (
									<>
										{opts.length > 0 && (
											<SettingsPickerRow
												icon="device"
												label="Device"
												options={opts}
												selectedValue={state.selectedDevice}
												onValueChange={(v) => updateState(req.id, { selectedDevice: v, manualDeviceId: "", autoSelectDisabled: false })}
											/>
										)}
										<DeviceTestInputRow style={styles.inputRow}>
											<TextInput
												style={[styles.input, { color: t.textPrimary, borderColor: t.borderDefault }]}
												{...textSelectionColors(t)}
												placeholder={opts.length > 0 ? "Or enter device ID manually" : "Device ID (e.g. emulator-5554)"}
												placeholderTextColor={t.textSecondary}
												value={state.manualDeviceId}
												onChangeText={(text) => updateState(req.id, { manualDeviceId: text, selectedDevice: text.trim() ? "" : state.selectedDevice })}
												autoCapitalize="none"
												autoCorrect={false}
											/>
										</DeviceTestInputRow>
										<SettingsPickerRow
											icon="waiting"
											label="Duration"
											options={DURATION_OPTIONS as unknown as { label: string; value: string }[]}
											selectedValue={state.selectedDuration}
											onValueChange={(v) => updateState(req.id, { selectedDuration: v })}
										/>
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
						);
					})}
				</SettingsForm>
			)}
		</View>
	);
}

const styles = StyleSheet.create({
	container: { flex: 1 },
	center: { flex: 1, justifyContent: "center", alignItems: "center" },
	inputRow: { paddingHorizontal: 16, paddingVertical: 8, maxWidth: "100%" },
	input: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
});
