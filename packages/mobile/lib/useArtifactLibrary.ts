import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CLOUD_ARTIFACT_LIST_CONCURRENCY, cloudArtifactListVersion } from "../../shared/artifacts/library";
import { allArtifacts, type ArtifactEntry } from "./allArtifacts";
import { getArtifactLibrary, type DashboardSession, type KeptArtifactSet } from "./api";
import { parseArtifacts, sortArtifacts, type SessionArtifact } from "./artifacts";
import { useCloud } from "./cloud/CloudProvider";
import { CLOUD_HOST_ID } from "./cloud/mapping";
import type { ServerConfig } from "./config";
import { sessionHostId } from "./hostedRows";
import { useApp } from "./store";

type Library = { sessions: DashboardSession[]; kept: KeptArtifactSet[] };
type CloudFiles = { version: string; files: SessionArtifact[] };

/** Runs `read` on each item, `limit` at a time. */
async function eachAtMost<T>(items: readonly T[], limit: number, read: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const worker = async () => { while (next < items.length) await read(items[next++]); };
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** A config's reach: what is read from a machine is read again when it changes, not when a poll rebuilds the same config. */
export const configReachKey = (config: ServerConfig) => [config.host, config.httpPort, config.secure ? "s" : "", config.password].join("\n");

/**
 * The sidebar's Artifacts: every paired machine's library, read as desktop
 * reads it (see getArtifactLibrary), with the board's live rows on top, and
 * Cloud's sessions with the files each lists. Cloud's session list carries
 * only a count, so as on desktop each session with files is read on its own,
 * a few at a time, and again only when its files change. A machine not read yet, or that failed to answer, lists
 * what its board has; one read once keeps that list through a failed reread.
 */
export function useArtifactLibrary(): { entries: ArtifactEntry[]; loading: boolean; refresh(): Promise<void> } {
	const { hostStates, allSessions } = useApp();
	const [libraries, setLibraries] = useState<ReadonlyMap<string, Library>>(() => new Map());
	const [loading, setLoading] = useState(true);
	const machines = useMemo(() => hostStates.flatMap((host) => host.config ? [{ hostId: host.hostId, config: host.config }] : []), [hostStates]);
	const machinesRef = useRef(machines);
	machinesRef.current = machines;
	const machinesKey = machines.map((machine) => `${machine.hostId}\n${configReachKey(machine.config)}`).join("\n\n");

	const read = useCallback(async (signal?: AbortSignal) => {
		await Promise.all(machinesRef.current.map(async ({ hostId, config }) => {
			try {
				const library = await getArtifactLibrary(config, { signal });
				if (!signal?.aborted) setLibraries((current) => new Map(current).set(hostId, library));
			} catch {
				// The board's rows stand in, or the last list read.
			}
		}));
	}, []);

	useEffect(() => {
		const controller = new AbortController();
		setLoading(true);
		void read(controller.signal).finally(() => { if (!controller.signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [machinesKey, read]);

	// Cloud: each session with files, read when its version is new to this page.
	const { client, org, me, status, sessions: cloudSessions } = useCloud();
	const orgId = status === "ready" && (org?.offering ?? me?.offering)?.artifacts ? org?.id : undefined;
	const [cloudFiles, setCloudFiles] = useState<ReadonlyMap<string, CloudFiles>>(() => new Map());
	const cloudFilesRef = useRef(cloudFiles);
	cloudFilesRef.current = cloudFiles;
	const withFiles = useMemo(() => orgId ? cloudSessions.filter((session) => (session.artifactCount ?? 0) > 0) : [], [cloudSessions, orgId]);
	const withFilesRef = useRef(withFiles);
	withFilesRef.current = withFiles;
	const cloudKey = withFiles.map((session) => `${session.id}\n${cloudArtifactListVersion(session)}`).join("\n\n");
	const readCloud = useCallback(async (signal: AbortSignal | undefined, all: boolean) => {
		if (!orgId) return;
		const stale = withFilesRef.current.filter((session) => all || cloudFilesRef.current.get(session.id)?.version !== cloudArtifactListVersion(session));
		await eachAtMost(stale, CLOUD_ARTIFACT_LIST_CONCURRENCY, async (session) => {
			try {
				const { artifacts } = await client.listSessionArtifacts(orgId, session.id, signal);
				const files = sortArtifacts(parseArtifacts(artifacts));
				if (!signal?.aborted) setCloudFiles((current) => new Map(current).set(session.id, { version: cloudArtifactListVersion(session), files }));
			} catch {
				// Its last list stays, or none.
			}
		});
	}, [client, orgId]);
	useEffect(() => {
		const controller = new AbortController();
		void readCloud(controller.signal, false);
		return () => controller.abort();
	}, [cloudKey, readCloud]);

	const entries = useMemo(() => allArtifacts([
		...hostStates.map((host) => ({ hostId: host.hostId, library: libraries.get(host.hostId)?.sessions, kept: libraries.get(host.hostId)?.kept, live: host.sessions })),
		{
			hostId: CLOUD_HOST_ID,
			live: allSessions
				.filter((session) => sessionHostId(session) === CLOUD_HOST_ID)
				.map((session) => { const read = cloudFiles.get(session.id); return read ? { ...session, artifacts: read.files } : session; }),
		},
	]), [allSessions, cloudFiles, hostStates, libraries]);

	const refresh = useCallback(async () => { await Promise.all([read(), readCloud(undefined, true)]); }, [read, readCloud]);
	return { entries, loading, refresh };
}
