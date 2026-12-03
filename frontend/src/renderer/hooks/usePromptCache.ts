import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import type { components } from "../../api/schema";
import { clientForSessionHost } from "../lib/host-clients";

export type PromptCacheStatus = components["schemas"]["ControllersConversationPromptCacheResponse"];

// setTimeout fires at once past this many milliseconds.
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The agent's prompt cache for a live chat, as the daemon reads it from the
 * agent's transcript. It is read again whenever `refreshKey` changes and once
 * the cache lapses, which nothing else announces.
 */
export function usePromptCache(sessionId: string, hostId: string | undefined, enabled: boolean, refreshKey: string): PromptCacheStatus | undefined {
	const query = useQuery({
		queryKey: ["conversation-prompt-cache", hostId ?? "local", sessionId, refreshKey],
		enabled,
		retry: false,
		staleTime: Infinity,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET(
				"/api/v1/sessions/{sessionId}/conversation/prompt-cache",
				{ params: { path: { sessionId } } },
			);
			if (error) throw error;
			return data;
		},
	});
	const { data, refetch } = query;
	const expiresAt = data && !data.expired ? data.expiresAt : undefined;
	useEffect(() => {
		if (!enabled || !expiresAt) return;
		const delay = Date.parse(expiresAt) - Date.now() + 1_000;
		if (!Number.isFinite(delay) || delay > MAX_TIMER_MS) return;
		const timer = window.setTimeout(() => void refetch(), Math.max(0, delay));
		return () => window.clearTimeout(timer);
	}, [enabled, expiresAt, refetch]);
	return enabled ? data : undefined;
}
