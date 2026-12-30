import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import { itemsBeforeMove } from "../lib/bot-chat";
import { CloudCpError } from "../lib/cloud-cp";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";
import type { ConversationItem } from "../types/conversation";
import { toSnapshot } from "./useConversation";

export type SavedTerminal = components["schemas"]["SavedTerminalResponse"];

const NOTHING_SAVED: SavedTerminal = { kept: false };

/** The terminal chat a session had before it moved to Chat. A daemon or control plane that predates it has none. */
export function useSavedTerminal(sessionId: string | undefined, { hostId, cloudOrgId, output = false }: { hostId?: string; cloudOrgId?: string; output?: boolean }) {
	const { client: cloud } = useCloudCp(Boolean(cloudOrgId));
	return useQuery({
		queryKey: ["saved-terminal", cloudOrgId ? `cloud:${cloudOrgId}` : hostId ?? "local", sessionId, output],
		queryFn: async ({ signal }): Promise<SavedTerminal> => {
			const id = sessionId as string;
			if (cloudOrgId) {
				return cloud.getSavedTerminal(cloudOrgId, id, output, { signal }).catch((error: unknown) => {
					if (error instanceof CloudCpError && error.status === 404) return NOTHING_SAVED;
					throw error;
				});
			}
			const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/saved-terminal", {
				params: { path: { sessionId: id }, query: output ? { output } : {} },
				signal,
			});
			if (data) return data;
			if (response.status === 501 || (response.status === 404 && apiErrorCode(error) !== "SESSION_NOT_FOUND")) return NOTHING_SAVED;
			throw error;
		},
		enabled: Boolean(sessionId),
		retry: 1,
		staleTime: output ? Infinity : 0,
		gcTime: output ? 0 : undefined,
		refetchOnWindowFocus: false,
	});
}

export type TerminalLine = { key: string; kind: "user" | "agent" | "tool"; text: string; failed?: boolean };

const CONVERSATION_PAGE = 200;
const HISTORY_PAGE = 50;
const OUTPUT_LIMIT = 64;
type TranscriptPage = { items?: ConversationItem[]; lines?: TerminalLine[]; next?: number };

async function conversationPage(sessionId: string, hostId: string | undefined, before: number, signal: AbortSignal): Promise<TranscriptPage> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
		params: { path: { sessionId }, query: { limit: CONVERSATION_PAGE, outputLimit: OUTPUT_LIMIT, ...(before ? { beforeSequence: before } : {}) } },
		signal,
	});
	if (error) throw error;
	const page = toSnapshot(data as Parameters<typeof toSnapshot>[0]);
	return { items: page.items, next: page.hasMoreBefore ? page.oldestSequence : undefined };
}

function terminalLine(item: ConversationItem): TerminalLine[] {
	if (item.kind === "message") return item.text.trim() ? [{ key: item.id, kind: item.role === "user" ? "user" : "agent", text: item.text.trim() }] : [];
	return item.activityKind === "command" || item.activityKind === "file_change" || item.activityKind === "mcp_tool"
		? [{ key: item.id, kind: "tool", text: item.activityKind === "command" ? `$ ${item.summary}` : item.summary, failed: item.status === "failed" }] : [];
}

async function historyPage(sessionId: string, hostId: string | undefined, offset: number, signal: AbortSignal): Promise<TranscriptPage> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/history", {
		params: { path: { sessionId }, query: { offset, limit: HISTORY_PAGE } },
		signal,
	});
	if (error) throw error;
	const read = offset + data.turns.length;
	return {
		lines: [...data.turns].reverse().flatMap((turn, index): TerminalLine[] => [
			...(turn.userRequest ? [{ key: `${offset}:${index}:user`, kind: "user" as const, text: turn.userRequest }] : []),
			...(turn.agentResponse ? [{ key: `${offset}:${index}:agent`, kind: "agent" as const, text: turn.agentResponse }] : []),
		]),
		next: data.turns.length > 0 && read < data.total ? read : undefined,
	};
}

/**
 * What was said and run in a terminal, read back from the conversation: all of it, where the terminal keeps only a
 * full-screen agent's last screen. `continued` is a chat that went on in Chat, so only what came before the move is read.
 */
export function useTerminalTranscript(sessionId: string, { hostId, movedAt, continued, enabled }: { hostId?: string; movedAt?: string; continued: boolean; enabled: boolean }) {
	const query = useInfiniteQuery({
		queryKey: ["saved-terminal-transcript", hostId ?? "local", sessionId, movedAt, continued],
		queryFn: ({ pageParam, signal }) => (continued ? conversationPage(sessionId, hostId, pageParam, signal) : historyPage(sessionId, hostId, pageParam, signal)),
		initialPageParam: 0,
		getNextPageParam: (page) => page.next,
		enabled,
		refetchOnWindowFocus: false,
	});
	const lines = useMemo(() => {
		const pages = [...(query.data?.pages ?? [])].reverse();
		return continued && movedAt ? itemsBeforeMove(pages.flatMap((page) => page.items ?? []), movedAt).flatMap(terminalLine) : pages.flatMap((page) => page.lines ?? []);
	}, [continued, movedAt, query.data]);
	const { hasNextPage, isFetching, isError, fetchNextPage } = query;
	const reading = enabled && !isError && (query.isPending || (lines.length === 0 && hasNextPage));
	useEffect(() => {
		// The newest page may hold only what came after the move.
		if (reading && hasNextPage && !isFetching) void fetchNextPage();
	}, [fetchNextPage, hasNextPage, isFetching, reading]);
	return { lines, reading, error: query.error, retry: query.refetch, loadEarlier: hasNextPage ? () => void fetchNextPage() : undefined, loadingEarlier: query.isFetchingNextPage };
}
