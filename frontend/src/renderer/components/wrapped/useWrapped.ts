import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import type { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { clientForHost } from "../../lib/host-clients";
import { useShellMaybe } from "../../lib/shell-context";
import { deadline, fromHost, readCloudSessions, withElsewhere } from "./elsewhere";

const YEAR = 2026;
/** How long the page waits for a machine to connect, and then for every source to answer. */
const PATIENCE = 10_000;
/** Nothing was found, but somewhere could not be read, so the year may not be empty. */
export const WRAPPED_UNREACHED = "WRAPPED_UNREACHED";

async function listSessions(client: Pick<typeof apiClient, "GET">) {
	const { data, error } = await client.GET("/api/v1/sessions");
	if (error) throw error;
	return data?.sessions ?? [];
}

/** The person's year on this computer, their other machines and Orchestrator Cloud. */
export function useWrapped() {
	const cloud = useCloudCp(true, { bindAccount: true });
	const connected = useConnectedHosts();
	const shell = useShellMaybe();
	const saved = shell?.remoteHosts;
	const [waited, setWaited] = useState(false);
	useEffect(() => {
		const timer = setTimeout(() => setWaited(true), PATIENCE);
		return () => clearTimeout(timer);
	}, []);
	const settling = cloud.loading || shell?.remoteHostsSettled === false || Boolean(saved?.some((host) => host.status === "connecting"));

	return useQuery({
		// Keyed by account, but not by what is connected: a machine that comes or goes must not restart the show.
		queryKey: ["wrapped", cloud.userId],
		enabled: waited || !settling,
		staleTime: Infinity,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		queryFn: async () => {
			const inTime = deadline(PATIENCE);
			const [stats, cloudRead, ...hosts] = await Promise.allSettled([
				aoBridge.wrapped.stats(),
				cloud.ready ? readCloudSessions(cloud.client, inTime) : Promise.resolve({ sessions: [], unreached: false }),
				...connected.map((hostId) => inTime(listSessions(clientForHost(hostId))).then((sessions) => ({ hostId, sessions }))),
			]);
			if (stats.status === "rejected") throw stats.reason;
			const answered = hosts.flatMap((host) => (host.status === "fulfilled" ? [host.value] : []));
			// A moved session is still listed where it started; it counts once, there.
			const moved = new Map(stats.value?.links?.moved);
			for (const { hostId, sessions } of answered) for (const session of sessions) {
				if (session.movedTo) moved.set(`${session.movedTo.orgId}/${session.movedTo.sessionId}`, fromHost(hostId, session, YEAR).artifacts);
			}
			const inCloud = cloudRead.status === "fulfilled" ? cloudRead.value : { sessions: [], unreached: true };
			const elsewhere = [...answered.flatMap(({ hostId, sessions }) => sessions.map((session) => fromHost(hostId, session, YEAR))), ...inCloud.sessions];
			const offline = saved?.some((host) => !answered.some(({ hostId }) => hostId === host.hostId)) ?? false;
			const unreached = settling || inCloud.unreached || offline || answered.length < hosts.length;
			const year = withElsewhere(stats.value, elsewhere, YEAR, unreached, moved);
			if (!year && unreached) throw new AoError(WRAPPED_UNREACHED, "Some machines or Orchestrator Cloud could not be read.");
			return year;
		},
	});
}
