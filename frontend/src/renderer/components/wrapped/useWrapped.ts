import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import type { WrappedStats } from "../../../shared/wrapped";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import type { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { clientForHost } from "../../lib/host-clients";
import { useShellMaybe } from "../../lib/shell-context";
import { deadline, type ElsewhereSession, fromHost, readCloudSessions, withElsewhere } from "./elsewhere";

const YEAR = 2026;
/** How long the background read waits for a machine to connect, and then for every source to answer. */
const PATIENCE = 10_000;
/** How long a read of the other machines and Orchestrator Cloud is kept before it is read again. */
const FRESH = 60_000;
/** Nothing was found, but somewhere could not be read, so the year may not be empty. */
export const WRAPPED_UNREACHED = "WRAPPED_UNREACHED";

/** What the other machines and Orchestrator Cloud said last time, so the page never waits for them. */
type Elsewhere = { at: number; sessions: ElsewhereSession[]; moved: [string, number][]; unreached: boolean };

const savedKey = (userId: string) => `ao.wrapped.elsewhere.${YEAR}.${userId}`;

function readSaved(userId: string): Elsewhere | undefined {
	try {
		const saved = JSON.parse(localStorage.getItem(savedKey(userId)) ?? "null") as Partial<Elsewhere> | null;
		if (!saved || !Number.isFinite(saved.at) || !Array.isArray(saved.sessions) || !Array.isArray(saved.moved)) return undefined;
		return saved as Elsewhere;
	} catch {
		return undefined;
	}
}

function save(userId: string, elsewhere: Elsewhere) {
	try {
		localStorage.setItem(savedKey(userId), JSON.stringify(elsewhere));
	} catch { /* Next time reads them again. */ }
}

async function listSessions(client: Pick<typeof apiClient, "GET">) {
	const { data, error } = await client.GET("/api/v1/sessions");
	if (error) throw error;
	return data?.sessions ?? [];
}

/**
 * The person's year on this computer, their other machines and Orchestrator
 * Cloud. It shows as soon as this computer's numbers are in, with what the
 * other places said last time; they are read again in the background for the
 * next open, as a new answer would restart the show.
 */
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
	const account = cloud.userId;

	const local = useQuery({
		queryKey: ["wrapped", "local"],
		staleTime: Infinity,
		gcTime: 0,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		queryFn: () => aoBridge.wrapped.stats(),
	});

	const elsewhere = useQuery({
		// Keyed by account, but not by what is connected: a machine that comes or goes is read next time.
		queryKey: ["wrapped", "elsewhere", account],
		enabled: account !== "" && (waited || !settling),
		staleTime: FRESH,
		gcTime: Infinity,
		retry: false,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		initialData: () => readSaved(account),
		initialDataUpdatedAt: () => readSaved(account)?.at,
		queryFn: async (): Promise<Elsewhere> => {
			const at = Date.now();
			const inTime = deadline(PATIENCE);
			const [cloudRead, ...hosts] = await Promise.allSettled([
				cloud.ready ? readCloudSessions(cloud.client, inTime) : Promise.resolve({ sessions: [], unreached: false }),
				...connected.map((hostId) => inTime(listSessions(clientForHost(hostId))).then((sessions) => ({ hostId, sessions }))),
			]);
			const answered = hosts.flatMap((host) => (host.status === "fulfilled" ? [host.value] : []));
			// A moved session is still listed where it started; it counts once, there.
			const moved: [string, number][] = [];
			for (const { hostId, sessions } of answered) for (const session of sessions) {
				if (session.movedTo) moved.push([`${session.movedTo.orgId}/${session.movedTo.sessionId}`, fromHost(hostId, session, YEAR).artifacts]);
			}
			const inCloud = cloudRead.status === "fulfilled" ? cloudRead.value : { sessions: [], unreached: true };
			const offline = saved?.some((host) => !answered.some(({ hostId }) => hostId === host.hostId)) ?? false;
			const read: Elsewhere = {
				at,
				sessions: [...answered.flatMap(({ hostId, sessions }) => sessions.map((session) => fromHost(hostId, session, YEAR))), ...inCloud.sessions],
				moved,
				unreached: settling || inCloud.unreached || offline || answered.length < hosts.length,
			};
			save(account, read);
			return read;
		},
	});

	const [frozen, setShown] = useState<{ account: string; year: WrappedStats | null } | null>(null);
	// Another account's year is never shown, so signing out or switching builds it again.
	const shown = frozen?.account === account ? frozen : null;
	const known = elsewhere.data;
	const answered = elsewhere.isError || (known !== undefined && !elsewhere.isFetching && (Date.now() - elsewhere.dataUpdatedAt < FRESH || elsewhere.isFetchedAfterMount));
	// With nothing on this computer, the whole year is elsewhere, so it is worth waiting for.
	const waitForElsewhere = local.data === null && account !== "" && !answered;
	if (!shown && local.isSuccess && !local.isFetching && (account !== "" || !cloud.loading || waited) && !waitForElsewhere) {
		const moved = new Map([...(local.data?.links?.moved ?? []), ...(known?.moved ?? [])]);
		const unreached = account !== "" && (known?.unreached ?? true);
		setShown({ account, year: withElsewhere(local.data, known?.sessions ?? [], YEAR, unreached, moved) });
	}

	const unreachedEmpty = shown !== null && !shown.year && Boolean(account) && (known?.unreached ?? true);
	const error = local.error ?? (unreachedEmpty ? new AoError(WRAPPED_UNREACHED, "Some machines or Orchestrator Cloud could not be read.") : null);
	return {
		data: error ? undefined : shown?.year,
		error,
		isError: error !== null,
		isPending: !error && shown === null,
		isSuccess: !error && shown !== null,
		refetch: async () => {
			setShown(null);
			await Promise.all([local.refetch(), account ? elsewhere.refetch() : undefined]);
		},
	};
}
