import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { hostNeedsOrchestratorMode, noteOrchestratorModeChanged, sendOrchestratorMode, type HostOrchestratorMode } from "../lib/orchestrator-mode-hosts";
import { isWebApp } from "../lib/web-app";
import { useConnectedHosts } from "./useHostConnection";
import { useSettings } from "./useSettings";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

const RETRY_MS = 30_000;

/**
 * Keeps every connected self-hosted machine in this desktop's Orchestrator
 * mode: each daemon applies its own saved mode to its orchestrators, so the
 * switch has to reach all of them. An offline machine gets the latest choice
 * when it connects, and one that could not save it is tried again. Mounted
 * once, by the shell. The web app always shows V2 and leaves every machine in
 * the mode it was given.
 */
export function useOrchestratorModeHostSync(): void {
	const queryClient = useQueryClient();
	const hosts = useConnectedHosts();
	const mode = useSettings().settings?.orchestratorMode;
	const latest = useRef<{ hosts: readonly string[]; mode?: HostOrchestratorMode }>({ hosts });
	latest.current = { hosts, mode };
	const sending = useRef(new Set<string>());
	const lastMode = useRef<HostOrchestratorMode>(undefined);

	useEffect(() => {
		if (!mode || isWebApp) return;
		if (lastMode.current && lastMode.current !== mode) noteOrchestratorModeChanged();
		lastMode.current = mode;
		const send = async (hostId: string) => {
			// One save at a time per host; after it, the mode may have changed again.
			if (sending.current.has(hostId)) return;
			sending.current.add(hostId);
			try {
				for (;;) {
					const wanted = latest.current.mode;
					if (!wanted || !latest.current.hosts.includes(hostId) || !hostNeedsOrchestratorMode(hostId, wanted)) return;
					if (await sendOrchestratorMode(hostId, wanted)) {
						void queryClient.invalidateQueries({ queryKey: ["settings", hostId] });
						void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
					}
					if (latest.current.mode === wanted) return;
				}
			} catch {
				// The host dropped or refused; the timer or its next connection tries again.
			} finally {
				sending.current.delete(hostId);
			}
		};
		const sendAll = () => {
			for (const hostId of hosts) if (hostNeedsOrchestratorMode(hostId, mode)) void send(hostId);
		};
		sendAll();
		const timer = setInterval(sendAll, RETRY_MS);
		return () => clearInterval(timer);
	}, [hosts, mode, queryClient]);
}
