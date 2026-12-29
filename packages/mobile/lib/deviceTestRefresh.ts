import type { DeviceSummary } from "./api";
import type { DeviceTestRequest } from "./deviceTestRequests";
import { autoSelectDevices, resolveDeviceId, type PerRequestState } from "./deviceTestApproval";

export type RefreshDeps = {
	listRequests: (hostId: string) => Promise<DeviceTestRequest[]>;
	getDevices: () => Promise<DeviceSummary[]>;
};

export type RefreshResult = {
	requests: DeviceTestRequest[];
	devices: DeviceSummary[];
	perRequest: Record<string, PerRequestState>;
	error: string | null;
};

export class RefreshSequencer {
	private seq = 0;

	next(): number {
		return ++this.seq;
	}

	isCurrent(ticket: number): boolean {
		return ticket === this.seq;
	}
}

export async function executeRefresh(
	hostId: string,
	deps: RefreshDeps,
	sequencer: RefreshSequencer,
	prevPerRequest: Record<string, PerRequestState>,
): Promise<RefreshResult | null> {
	const ticket = sequencer.next();
	let requests: DeviceTestRequest[] = [];
	let error: string | null = null;

	try {
		requests = await deps.listRequests(hostId);
		if (!sequencer.isCurrent(ticket)) return null;
	} catch {
		if (!sequencer.isCurrent(ticket)) return null;
		requests = [];
		error = "Could not load device test requests.";
	}

	let devices: DeviceSummary[] = [];
	try {
		devices = await deps.getDevices();
		if (!sequencer.isCurrent(ticket)) return null;
	} catch {
		if (!sequencer.isCurrent(ticket)) return null;
	}

	const perRequest = autoSelectDevices(requests, devices, prevPerRequest);
	return { requests, devices, perRequest, error };
}

export type ApprovalResult =
	| { ok: true; deviceId: string; durationSeconds: number }
	| { ok: false; reason: "no_device" | "device_unavailable" };

export function validateApproval(
	state: PerRequestState,
	devices: DeviceSummary[],
): ApprovalResult {
	const deviceId = resolveDeviceId(state);
	if (!deviceId) return { ok: false, reason: "no_device" };
	if (state.selectedDevice && !devices.some((d) => d.id === state.selectedDevice)) {
		return { ok: false, reason: "device_unavailable" };
	}
	return { ok: true, deviceId, durationSeconds: Number(state.selectedDuration) };
}
