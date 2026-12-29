import type { DeviceSummary } from "./api";
import type { DeviceTestRequest } from "./deviceTestRequests";

export type PerRequestState = {
	selectedDevice: string;
	manualDeviceId: string;
	selectedDuration: string;
};

export function defaultPerRequest(): PerRequestState {
	return { selectedDevice: "", manualDeviceId: "", selectedDuration: "300" };
}

export function resolveDeviceId(state: PerRequestState): string {
	return state.selectedDevice || state.manualDeviceId.trim();
}

export function autoSelectDevices(
	requests: DeviceTestRequest[],
	devices: DeviceSummary[],
	current: Record<string, PerRequestState>,
): Record<string, PerRequestState> {
	const next = { ...current };
	for (const req of requests) {
		if (req.status !== "pending") continue;
		const state = next[req.id] ?? defaultPerRequest();
		if (!state.selectedDevice) {
			const match = devices.find((d) => d.platform === req.platform);
			if (match) {
				next[req.id] = { ...state, selectedDevice: match.id };
			} else {
				next[req.id] = state;
			}
		}
	}
	return next;
}

export function deviceOptionsFor(devices: DeviceSummary[], platform: string): { label: string; value: string }[] {
	return devices
		.filter((d) => d.platform === platform)
		.map((d) => ({
			label: `${d.name} (${d.platform})`,
			value: d.id,
		}));
}

export function updateRequestState(
	current: Record<string, PerRequestState>,
	reqId: string,
	patch: Partial<PerRequestState>,
): Record<string, PerRequestState> {
	return {
		...current,
		[reqId]: { ...(current[reqId] ?? defaultPerRequest()), ...patch },
	};
}
