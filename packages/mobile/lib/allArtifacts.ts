import { artifactNewestFirst, artifactSearchNeedle, artifactType, isArchivedSession, isOrchestratorSession, libraryArtifacts, matchesArtifactSearch, type ArtifactSource, type ArtifactType, type KeptReason } from "../../shared/artifacts/library";
import type { DashboardSession, KeptArtifactSet } from "./api";
import type { SessionArtifact } from "./artifacts";
import { sessionTitle } from "./sessionStatus";

/** One machine's (or Cloud's) part of the Artifacts page. */
export type MachineArtifacts = {
	hostId?: string;
	/** Every session the machine lists, as its Artifacts read them; absent until read. */
	library?: readonly DashboardSession[];
	/** The board's live rows, fresher than the library between reads. */
	live?: readonly DashboardSession[];
	kept?: readonly KeptArtifactSet[];
};

export type ArtifactEntry = {
	key: string;
	hostId?: string;
	sessionId: string;
	/** Where it came from: the worker's title, "Orchestrator", or a kept set's. */
	title: string;
	artifact: SessionArtifact;
	/** Every file its session lists, the artifact's neighbours (a markdown page's pictures). */
	files: readonly SessionArtifact[];
	/** View only: its session is archived, or gone with the file kept. */
	archived?: boolean;
	kept?: KeptReason;
};

/**
 * Every artifact on the paired machines and Cloud, newest first, by the
 * rules desktop's Artifacts page follows (packages/shared/artifacts/library):
 * workers', orchestrators' and archived sessions' deliverables, and the files
 * kept from deleted sessions. A machine's board rows stand in for its library
 * until that is read, and replace its rows after, being polled more often.
 */
export function allArtifacts(machines: readonly MachineArtifacts[], orchestratorTitle = "Orchestrator"): ArtifactEntry[] {
	return machines
		.flatMap((machine) => {
			const sessions = new Map<string, DashboardSession>();
			for (const session of machine.library ?? []) sessions.set(session.id, session);
			for (const session of machine.live ?? []) sessions.set(session.id, session);
			const sources: ArtifactSource<SessionArtifact>[] = [
				...[...sessions.values()].map((session) => ({
					sessionId: session.id,
					title: isOrchestratorSession(session) ? orchestratorTitle : sessionTitle(session),
					files: session.artifacts ?? [],
					archived: isArchivedSession(session),
				})),
				// A kept set the machine still lists as a session is that session's own.
				...(machine.kept ?? []).filter((set) => !sessions.has(set.sessionId)).map((set) => ({
					sessionId: set.sessionId,
					title: set.title,
					files: set.artifacts,
					kept: set.sessionDeleted ? "session-deleted" as const : "project-removed" as const,
				})),
			];
			const filesOf = new Map(sources.map((source) => [source.sessionId, source.files]));
			return libraryArtifacts(sources).map((item): ArtifactEntry => ({
				key: JSON.stringify([machine.hostId ?? "", item.sessionId, item.artifact.path]),
				...(machine.hostId ? { hostId: machine.hostId } : {}),
				sessionId: item.sessionId,
				title: item.title,
				artifact: item.artifact,
				files: filesOf.get(item.sessionId) ?? [],
				...(item.archived ? { archived: true } : {}),
				...(item.kept ? { kept: item.kept } : {}),
			}));
		})
		.sort((left, right) => artifactNewestFirst(left.artifact, right.artifact));
}

/** The page's filters: a search, a file type, and a machine (or Cloud); each unset keeps every file. */
export type ArtifactFilter = { query: string; type?: ArtifactType; hostId?: string };

/**
 * The files the filters keep, in order: by type and machine, and by a search
 * in the file's name or where it came from, as desktop's page matches them.
 */
export function filterArtifacts(entries: readonly ArtifactEntry[], filter: ArtifactFilter): ArtifactEntry[] {
	const needle = artifactSearchNeedle(filter.query);
	return entries.filter((entry) =>
		(!filter.type || artifactType(entry.artifact) === filter.type)
		&& (!filter.hostId || entry.hostId === filter.hostId)
		&& matchesArtifactSearch(needle, entry.artifact.name, entry.title));
}
