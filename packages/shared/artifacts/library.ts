import { fileMediaKind, isSvgPath } from "../files/file-formats";
import { deliverableArtifacts, type ArtifactFacts, type Deliverable } from "./deliverables";

/**
 * The Artifacts page's listing rules, which desktop and the phone both
 * follow: every session's deliverables, orchestrators' and archived
 * sessions' included, and the files kept from deleted sessions, newest
 * first.
 */

/** Why a listed file has no session any more: it was deleted with its files kept, or its project was removed. */
export type KeptReason = "session-deleted" | "project-removed";

/** One session's files, or the files kept from one, as the page reads them. */
export type ArtifactSource<F extends ArtifactFacts> = {
	sessionId: string;
	/** The name the page shows for where the file came from. */
	title: string;
	files: readonly F[];
	/** The session is archived: its files are view only. */
	archived?: boolean;
	/** Set on files kept after their session or project went away; view only too. */
	kept?: KeptReason;
};

/** One listed artifact, with where it came from. */
export type LibraryArtifact<F extends ArtifactFacts> = {
	sessionId: string;
	title: string;
	artifact: Deliverable<F>;
	archived?: boolean;
	kept?: KeptReason;
};

/** A session the daemon lists, as far as these rules read it. */
export type LibrarySession = {
	id: string;
	kind?: string | null;
	status?: string | null;
	isTerminated?: boolean | null;
	kanbanColumn?: string | null;
};

/** The daemon's orchestrator sessions: by kind, or by the id rows from before kinds carry. */
export function isOrchestratorSession(session: Pick<LibrarySession, "id" | "kind">): boolean {
	return session.kind === "orchestrator" || session.id.endsWith("-orchestrator");
}

/**
 * A session the archive holds: the daemon's own archive column, or one that
 * ended. It stays listed; its files are view only.
 */
export function isArchivedSession(session: Pick<LibrarySession, "kanbanColumn" | "isTerminated" | "status">): boolean {
	return session.kanbanColumn === "archive" || session.isTerminated === true || session.status === "terminated";
}

/** Newest first by `updatedAt`; an unreadable time sorts as the oldest. */
export function artifactNewestFirst(left: { updatedAt: string }, right: { updatedAt: string }): number {
	return timeOf(right.updatedAt) - timeOf(left.updatedAt);
}

/**
 * A kept set's files in the order its deliverables are chosen from: newest
 * first, then by path. The daemon lists them as stored; this order makes the
 * file a bundle stands for the same on every reader.
 */
export function keptArtifactFiles<F extends ArtifactFacts>(files: readonly F[]): F[] {
	return [...files].sort((left, right) => artifactNewestFirst(left, right) || left.path.localeCompare(right.path));
}

/**
 * Every source's deliverables in one list, newest first. A kept source's
 * files are put in kept order first (see keptArtifactFiles).
 */
export function libraryArtifacts<F extends ArtifactFacts>(sources: readonly ArtifactSource<F>[]): LibraryArtifact<F>[] {
	return sources
		.flatMap((source) =>
			deliverableArtifacts(source.kept ? keptArtifactFiles(source.files) : source.files).map((artifact): LibraryArtifact<F> => ({
				sessionId: source.sessionId,
				title: source.title,
				artifact,
				...(source.archived || source.kept ? { archived: true } : {}),
				...(source.kept ? { kept: source.kept } : {}),
			})),
		)
		.sort((left, right) => artifactNewestFirst(left.artifact, right.artifact));
}

/**
 * A Cloud session's artifact version: its file count and their last change.
 * The session list carries only these; a session's files are read again when
 * they change.
 */
export function cloudArtifactListVersion(session: { artifactCount?: number | null; artifactsUpdatedAt?: string | null; updatedAt: string }): string {
	return `${session.artifactCount ?? 0}:${session.artifactsUpdatedAt ?? session.updatedAt}`;
}

/** At most this many Cloud sessions' file lists are read at once. */
export const CLOUD_ARTIFACT_LIST_CONCURRENCY = 4;

/** The file type the Artifacts page filters by; pages, Markdown, PDFs and other files are documents. */
export type ArtifactType = "image" | "video" | "document";

export const ARTIFACT_TYPES: readonly ArtifactType[] = ["image", "video", "document"];

/** An artifact's file type, from its extension. */
export function artifactType(file: { path: string }): ArtifactType {
	const media = fileMediaKind(file.path);
	if (media === "image" || isSvgPath(file.path)) return "image";
	if (media === "video") return "video";
	return "document";
}

/** A search as the page matches it: trimmed and case-folded; empty matches everything. */
export function artifactSearchNeedle(query: string): string {
	return query.trim().toLocaleLowerCase();
}

/** Whether any of a listed file's texts (its name, where it came from) contains the search. */
export function matchesArtifactSearch(needle: string, ...texts: readonly (string | undefined)[]): boolean {
	return !needle || texts.some((text) => text?.toLocaleLowerCase().includes(needle));
}

function timeOf(value: string): number {
	const time = Date.parse(value);
	return Number.isNaN(time) ? 0 : time;
}
