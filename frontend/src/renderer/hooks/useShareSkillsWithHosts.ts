import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { HostId } from "../lib/hosts";
import { hostMayHoldSkills, readLocalSkills, shareSkillsWithHost, takeSkillsBackFromHost, type HostSkillSync } from "../lib/shared-host-skills";
import { useUiStore } from "../stores/ui-store";
import { useConnectedHosts } from "./useHostConnection";

const SYNC_INTERVAL_MS = 10 * 60_000;
const LOCAL_SKILLS_FRESH_MS = 60_000;

export interface HostSkillSharing {
	hostId: HostId;
	sync?: HostSkillSync;
	failed: boolean;
}

/**
 * Keeps this computer's skills on every connected remote host while the person
 * shares them, when a host connects and every ten minutes. While they do not,
 * it takes back what a host still holds. The shell runs it; Settings reads the
 * same queries for what was left out.
 */
export function useShareSkillsWithHosts(): HostSkillSharing[] {
	const sharing = useUiStore((state) => state.shareSkillsWithRemoteHosts);
	const connected = useConnectedHosts();
	const queryClient = useQueryClient();
	// One reading of this computer's skills serves every host.
	const readLocal = () => queryClient.fetchQuery({ queryKey: ["local-skills"], queryFn: ({ signal }) => readLocalSkills(signal), staleTime: LOCAL_SKILLS_FRESH_MS, retry: false });
	const hosts = connected.filter((hostId) => sharing || hostMayHoldSkills(hostId));
	const results = useQueries({
		queries: hosts.map((hostId) => ({
			queryKey: ["share-skills-with-host", hostId, sharing],
			queryFn: async ({ signal }: { signal: AbortSignal }): Promise<HostSkillSync | null> => {
				if (sharing) return shareSkillsWithHost(hostId, readLocal, signal);
				await takeSkillsBackFromHost(hostId, readLocal, signal);
				return null;
			},
			refetchInterval: SYNC_INTERVAL_MS,
			refetchOnWindowFocus: false,
			retry: false,
			staleTime: SYNC_INTERVAL_MS,
			// A host that connects again, or a switch turned back on, starts over.
			gcTime: 0,
		})),
	});
	return hosts.map((hostId, index) => ({ hostId, sync: results[index]?.data ?? undefined, failed: Boolean(results[index]?.error) }));
}
