// A Cloud chat's "@" asks the session's worker for files as the user types.
// Each answer used to be a full search of the workspace, paths and file text,
// on every pause in typing. Now it is a path search (the worker ranks file
// names, as a local chat does, and reads no file), and a query that only
// extends one already answered in full is narrowed here without asking.

import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpClient } from "./cloud-cp";

export const COMPOSER_FILE_LIMIT = 100;

export type ComposerFileList = {
	paths: string[];
	truncated: boolean;
	/** The query these paths answer ("" for the top level). */
	query?: string;
	/** True when the paths are every non-binary file whose path contains query, and only those. */
	complete?: boolean;
};

// A control plane that predates path search refuses it (400 naming the mode);
// that client is asked the general search from then on.
const pathSearchRefused = new WeakSet<CloudCpClient>();

export async function searchComposerFiles(client: CloudCpClient, orgId: string, sessionId: string, query: string, signal?: AbortSignal): Promise<ComposerFileList> {
	if (!pathSearchRefused.has(client)) {
		try {
			const found = await client.searchWorkspaceReview(orgId, sessionId, { query, limit: COMPOSER_FILE_LIMIT, mode: "path" }, { signal });
			const truncated = found.truncated || Boolean(found.nextCursor);
			return { paths: found.results.filter((result) => !result.binary).map((result) => result.path), truncated, query, complete: !truncated };
		} catch (error) {
			if (!(error instanceof CloudCpError && error.status === 400 && /\bmode\b/i.test(error.message))) throw error;
			pathSearchRefused.add(client);
		}
	}
	const found = await client.searchWorkspaceReview(orgId, sessionId, { query, limit: COMPOSER_FILE_LIMIT }, { signal });
	// The general search also lists files whose text matches: never narrowed.
	return { paths: found.results.filter((result) => !result.binary).map((result) => result.path), truncated: found.truncated || Boolean(found.nextCursor), query };
}

/**
 * The answer to query from an earlier complete answer to a query it extends
 * (typing "chatc" after "chat"): those paths that contain query, as the worker
 * would answer. Undefined when no such answer is at hand.
 */
export function narrowComposerFiles(earlier: ComposerFileList | undefined, query: string): ComposerFileList | undefined {
	if (!earlier?.complete || !earlier.query) return undefined;
	const needle = query.toLowerCase();
	if (!needle.startsWith(earlier.query.toLowerCase())) return undefined;
	return { paths: earlier.paths.filter((path) => path.toLowerCase().includes(needle)), truncated: false, query, complete: true };
}

/** For tests: forget which control planes refused path search. */
export function resetComposerFileSearchForTests(client: CloudCpClient): void {
	pathSearchRefused.delete(client);
}
