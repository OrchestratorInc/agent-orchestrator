import { infiniteQueryOptions, keepPreviousData, queryOptions } from "@tanstack/react-query";
import { apiErrorMessage } from "./api-client";
import { clientForSessionHost } from "./host-clients";
import { sessionUiKey } from "./hosts";

/** Read-only views of a project's Datashard memory. No function here writes. */
export type MemoryProject = { id: string; hostId?: string };

export type MemoryPage = {
	id: string;
	title: string;
	summary: string;
	scope: string;
	kind: string;
	status: string;
	confidence?: string | null;
	review_after?: string | null;
	tags?: string[];
	needs_review?: boolean;
};
export type MemoryList = { bound: boolean; results: MemoryPage[]; next_offset: number | null };
export type MemoryFilters = { query: string; scope: string; status: string; offset: number };

export type MemoryDocument = {
	metadata: MemoryPage & { related?: string[]; sources?: string[] };
	body: string;
	next_offset: number | null;
	total_chars: number;
	needs_review?: boolean;
	review_reasons?: string[];
};
export type MemoryLink = { id?: string; ref?: string; relation: string; direction: string; title?: string | null; missing?: boolean };

export const MEMORY_PAGE_SIZE = 25;

async function readMemory<T>({ id, hostId }: MemoryProject, query: Record<string, string | number | undefined>): Promise<T> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{projectId}/memory", {
		params: { path: { projectId: id }, query: query as { view: "browse" | "read" | "related" } },
	});
	if (error) throw new Error(apiErrorMessage(error));
	return data?.result as T;
}

export function memoryListOptions(project: MemoryProject, filters: MemoryFilters) {
	return queryOptions({
		queryKey: ["project-memory", sessionUiKey(project.id, project.hostId), "browse", filters],
		retry: false,
		// The list stays on screen while the next search loads.
		placeholderData: keepPreviousData,
		queryFn: () => readMemory<MemoryList>(project, {
			view: "browse", query: filters.query, scope: filters.scope, status: filters.status, limit: MEMORY_PAGE_SIZE, offset: filters.offset,
		}),
	});
}

/** The text of one page, in chunks. `next_offset` names the start of the next chunk. */
export function memoryPageOptions(project: MemoryProject, pageId: string) {
	return infiniteQueryOptions({
		queryKey: ["project-memory", sessionUiKey(project.id, project.hostId), "read", pageId],
		retry: false,
		initialPageParam: 0,
		queryFn: ({ pageParam }) => readMemory<MemoryDocument>(project, { view: "read", id: pageId, offset: pageParam }),
		getNextPageParam: chunk => chunk.next_offset ?? undefined,
	});
}

export function memoryRelatedOptions(project: MemoryProject, pageId: string) {
	return queryOptions({
		queryKey: ["project-memory", sessionUiKey(project.id, project.hostId), "related", pageId],
		retry: false,
		queryFn: async () => (await readMemory<{ results: MemoryLink[]; has_more: boolean }>(project, { view: "related", id: pageId })),
	});
}
