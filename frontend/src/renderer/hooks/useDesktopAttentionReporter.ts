import { useEffect } from "react";
import { apiClient } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { startAttentionReporter, withAttentionDeadline, type AttentionTarget } from "../lib/desktop-attention-reporter";
import { baseUrlForHost, clientForHost, connectedHosts, subscribeConnectedHosts } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";

const path = "/api/v1/attention/{clientId}" as const;

type AttentionClient = Pick<typeof apiClient, "PUT" | "DELETE">;

function targetFor(clientId: string, key: string, client: () => AttentionClient): AttentionTarget {
	const params = { path: { clientId } };
	return {
		key,
		report: async (body) => (await withAttentionDeadline((signal) => client().PUT(path, { params, body, signal }))).response.status,
		forget: () => withAttentionDeadline((signal) => client().DELETE(path, { params, signal })),
	};
}

function attentionTargets(clientId: string): AttentionTarget[] {
	const targets = [targetFor(clientId, "local", () => apiClient)];
	for (const hostId of connectedHosts()) {
		targets.push(targetFor(clientId, `${hostId}|${baseUrlForHost(hostId) ?? ""}`, () => clientForHost(hostId as HostId)));
	}
	return targets;
}

/**
 * Reports whether the person is using this desktop to this computer's daemon
 * and to every connected remote host, which hold back phone pushes meanwhile.
 */
export function useDesktopAttentionReporter(): void {
	useEffect(() => {
		// Each reporter holds its own lease, so a stopped one's DELETE can never
		// end the lease of the one that replaced it (a remount, a reload).
		const clientId = crypto.randomUUID();
		const stop = startAttentionReporter({
			getAttended: () => aoBridge.attention.get(),
			onAttendedChange: (listener) => aoBridge.attention.onChange(listener),
			targets: () => attentionTargets(clientId),
			onTargetsChange: subscribeConnectedHosts,
		});
		window.addEventListener("pagehide", stop);
		return () => {
			window.removeEventListener("pagehide", stop);
			stop();
		};
	}, []);
}
