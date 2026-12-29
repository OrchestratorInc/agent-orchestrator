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

	invalidate(): void {
		this.seq++;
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

export type SubmitDeps = {
	decide: (
		hostId: string,
		requestId: string,
		action: "approve" | "deny" | "revoke",
		options?: { deviceId?: string; durationSeconds?: number },
	) => Promise<DeviceTestRequest | null>;
};

export async function submitApproval(
	hostId: string,
	requestId: string,
	state: PerRequestState,
	devices: DeviceSummary[],
	deps: SubmitDeps,
): Promise<{ submitted: true; result: DeviceTestRequest | null } | { submitted: false; reason: "no_device" | "device_unavailable" | "no_host" }> {
	if (!hostId) return { submitted: false, reason: "no_host" };
	const approval = validateApproval(state, devices);
	if (!approval.ok) return { submitted: false, reason: approval.reason };
	const result = await deps.decide(hostId, requestId, "approve", {
		deviceId: approval.deviceId,
		durationSeconds: approval.durationSeconds,
	});
	return { submitted: true, result };
}
