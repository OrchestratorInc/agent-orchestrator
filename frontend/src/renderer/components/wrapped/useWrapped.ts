import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { clientForHost } from "../../lib/host-clients";
import { useShellMaybe } from "../../lib/shell-context";
import { fromHost, readCloudSessions, withElsewhere, type ElsewhereSession } from "./elsewhere";

const YEAR = 2026;
/** How long the page waits for a machine to connect, and then for each source to answer. */
const PATIENCE = 10_000;

const inTime = <T>(work: Promise<T>): Promise<T> =>
	Promise.race([work, new Promise<never>((_, reject) => { setTimeout(() => reject(new DOMException("No answer in time", "TimeoutError")), PATIENCE); })]);

async function listSessions(client: Pick<typeof apiClient, "GET">) {
	const { data, error } = await client.GET("/api/v1/sessions");
	if (error) throw error;
	return data?.sessions ?? [];
}

/** The person's year on this computer, their other machines and Orchestrator Cloud. */
export function useWrapped() {
	const cloud = useCloudCp();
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
		// Not keyed by what is connected: a machine that comes or goes must not restart the show.
		queryKey: ["wrapped"],
		enabled: waited || !settling,
		staleTime: Infinity,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		queryFn: async () => {
			const [stats, here, cloudRead, ...hosts] = await Promise.allSettled([
				aoBridge.wrapped.stats(),
				inTime(listSessions(apiClient)),
				cloud.ready ? inTime(readCloudSessions(cloud.client)) : Promise.resolve({ sessions: [], unreached: false }),
				...connected.map((hostId) => inTime(listSessions(clientForHost(hostId))).then((sessions) => ({ hostId, sessions }))),
			]);
			if (stats.status === "rejected") throw stats.reason;
			const answered = hosts.flatMap((host) => (host.status === "fulfilled" ? [host.value] : []));
			// A session moved to Cloud is still listed where it started; it counts once, there.
			const moved = new Set([...(here.status === "fulfilled" ? here.value : []), ...answered.flatMap((host) => host.sessions)].flatMap((session) => (session.movedTo ? [session.movedTo.sessionId] : [])));
			const inCloud = cloudRead.status === "fulfilled" ? cloudRead.value : { sessions: [], unreached: true };
			const elsewhere: ElsewhereSession[] = [
				...answered.flatMap(({ hostId, sessions }) => sessions.map((session) => fromHost(hostId, session))),
				...inCloud.sessions.filter((session) => !moved.has(session.id)),
			];
			const offline = saved?.some((host) => !answered.some(({ hostId }) => hostId === host.hostId)) ?? false;
			return withElsewhere(stats.value, elsewhere, YEAR, inCloud.unreached || offline || answered.length < hosts.length);
		},
	});
}
