import { sessionWorkspaceSearchQueryOptions } from "../hooks/useSessionWorkspaceFiles";
import { cloudHostId } from "./hosts";

export const COMPOSER_FILE_LIMIT = 100;

export type ComposerFileList = {
	paths: string[];
	truncated: boolean;
	query?: string;
	complete?: boolean;
	fetchedAt?: number;
};

export async function searchComposerFiles(orgId: string, sessionId: string, query: string, signal?: AbortSignal): Promise<ComposerFileList> {
	const found = await sessionWorkspaceSearchQueryOptions(sessionId, query, undefined, cloudHostId(orgId), COMPOSER_FILE_LIMIT).queryFn({ signal });
	const truncated = found.truncated || Boolean(found.nextCursor);
	return { paths: found.results.filter((result) => !result.binary && !inSiblingRepository(result.path)).map((result) => result.path), truncated, query, complete: !truncated, fetchedAt: Date.now() };
}

export const inSiblingRepository = (path: string) => path.startsWith("../");

export function narrowComposerFiles(earlier: ComposerFileList | undefined, query: string, maxAgeMs: number, now = Date.now()): ComposerFileList | undefined {
	if (!earlier?.complete || !earlier.query || earlier.fetchedAt === undefined || now - earlier.fetchedAt > maxAgeMs) return undefined;
	const needle = query.toLowerCase();
	if (!needle.startsWith(earlier.query.toLowerCase())) return undefined;
	return { paths: earlier.paths.filter((path) => path.toLowerCase().includes(needle)), truncated: false, query, complete: true, fetchedAt: earlier.fetchedAt };
}
