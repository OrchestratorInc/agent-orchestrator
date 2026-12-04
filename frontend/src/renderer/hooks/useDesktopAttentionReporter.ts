import { useEffect } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { startAttentionReporter, type AttentionTarget } from "../lib/desktop-attention-reporter";
import { baseUrlForHost, clientForHost, connectedHosts, subscribeConnectedHosts } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";

// One per app load: a reload starts a new lease, and the old one ends when the
// page goes away (or runs out).
const clientId = crypto.randomUUID();
const path = "/api/v1/attention/{clientId}" as const;
const params = { path: { clientId } };

type AttentionClient = Pick<typeof apiClient, "PUT" | "DELETE">;

function targetFor(key: string, client: () => AttentionClient): AttentionTarget {
	return {
		key,
		report: async (body) => (await client().PUT(path, { params, body })).response.status,
		forget: () => client().DELETE(path, { params }),
	};
}

function attentionTargets(): AttentionTarget[] {
	const targets = [targetFor("local", () => apiClient)];
	for (const hostId of connectedHosts()) {
		targets.push(targetFor(`${hostId}|${baseUrlForHost(hostId) ?? ""}`, () => clientForHost(hostId as HostId)));
	}
	return targets;
}

/**
 * Reports whether the person is using this desktop to this computer's daemon
 * and to every connected remote host, which hold back phone pushes meanwhile.
 */
export function useDesktopAttentionReporter(): void {
	useEffect(() => {
		const stop = startAttentionReporter({
			getAttended: () => aoBridge.attention.get(),
			onAttendedChange: (listener) => aoBridge.attention.onChange(listener),
			targets: attentionTargets,
			onTargetsChange: subscribeConnectedHosts,
		});
		window.addEventListener("pagehide", stop);
		return () => {
			window.removeEventListener("pagehide", stop);
			stop();
		};
	}, []);
}
