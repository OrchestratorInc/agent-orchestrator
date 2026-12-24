import { CloudCpError } from "./cloud-cp/errors";
import type { CloudCpClient } from "./cloud-cp";

export const COMPOSER_FILE_LIMIT = 100;

export type ComposerFileList = {
	paths: string[];
	truncated: boolean;
	query?: string;
	complete?: boolean;
	fetchedAt?: number;
};

export const PATH_SEARCH_RETRY_MS = 10 * 60_000;

// Not for good: during a rolling deploy one old replica may refuse it.
const pathSearchRefusedUntil = new WeakMap<CloudCpClient, number>();

export async function searchComposerFiles(client: CloudCpClient, orgId: string, sessionId: string, query: string, signal?: AbortSignal): Promise<ComposerFileList> {
	if ((pathSearchRefusedUntil.get(client) ?? 0) <= Date.now()) {
		try {
			const found = await client.searchWorkspaceReview(orgId, sessionId, { query, limit: COMPOSER_FILE_LIMIT, mode: "path" }, { signal });
			const truncated = found.truncated || Boolean(found.nextCursor);
			return { paths: found.results.filter((result) => !result.binary).map((result) => result.path), truncated, query, complete: !truncated, fetchedAt: Date.now() };
		} catch (error) {
			if (!(error instanceof CloudCpError && error.status === 400 && /\bmode\b/i.test(error.message))) throw error;
			pathSearchRefusedUntil.set(client, Date.now() + PATH_SEARCH_RETRY_MS);
		}
	}
	const found = await client.searchWorkspaceReview(orgId, sessionId, { query, limit: COMPOSER_FILE_LIMIT }, { signal });
	return { paths: found.results.filter((result) => !result.binary).map((result) => result.path), truncated: found.truncated || Boolean(found.nextCursor), query };
}

export function narrowComposerFiles(earlier: ComposerFileList | undefined, query: string, maxAgeMs: number, now = Date.now()): ComposerFileList | undefined {
	if (!earlier?.complete || !earlier.query || earlier.fetchedAt === undefined || now - earlier.fetchedAt > maxAgeMs) return undefined;
	const needle = query.toLowerCase();
	if (!needle.startsWith(earlier.query.toLowerCase())) return undefined;
	return { paths: earlier.paths.filter((path) => path.toLowerCase().includes(needle)), truncated: false, query, complete: true, fetchedAt: earlier.fetchedAt };
}

export function resetComposerFileSearchForTests(client: CloudCpClient): void {
	pathSearchRefusedUntil.delete(client);
}
