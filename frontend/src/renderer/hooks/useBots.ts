/**
 * The bots API (`/api/v1/bots`) and a bot's sessions, for every bot surface.
 *
 * Bots are local and have no project. Their data changes through these
 * mutations or through the bot itself (the sessions it starts), so lists poll
 * on a short interval and every mutation refetches what it changed.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient, apiErrorCode } from "../lib/api-client";
import { forgetBotSetup } from "../lib/bot-setup";
import { clearBotDeleting, isBotDeleting, markBotDeleting } from "../stores/bot-pending-store";

export type Bot = components["schemas"]["BotResponse"];
export type BotRepo = components["schemas"]["BotRepoResponse"];
export type BotRepoInput = components["schemas"]["BotRepoRequest"];
export type BotSettings = components["schemas"]["BotSettings"];
export type CreateBotInput = components["schemas"]["CreateBotRequest"];
export type UpdateBotInput = components["schemas"]["UpdateBotRequest"];
export type BotSession = components["schemas"]["ControllersSessionView"];

export const botsQueryKey = ["bots"] as const;
export const botQueryKey = (botId: string) => ["bots", botId] as const;
export const botSessionsQueryKey = (botId: string, parentSessionId?: string) =>
	["bots", botId, "sessions", parentSessionId ?? ""] as const;

const BOTS_REFETCH_MS = 15_000;
const BOT_SESSIONS_REFETCH_MS = 5_000;

async function listBots(signal?: AbortSignal): Promise<Bot[]> {
	const { data, error } = await apiClient.GET("/api/v1/bots", { signal });
	if (error) throw error;
	return data?.bots ?? [];
}

async function getBot(botId: string, signal?: AbortSignal): Promise<Bot> {
	const { data, error } = await apiClient.GET("/api/v1/bots/{botId}", { params: { path: { botId } }, signal });
	if (error) throw error;
	return data.bot;
}

/** The bots list query, for callers that fetch it outside a component (quick create). */
export const botsQueryOptions = {
	queryKey: botsQueryKey,
	queryFn: ({ signal }: { signal?: AbortSignal }) => listBots(signal),
};

/** Every bot, oldest first as the daemon lists them. */
export function useBots(enabled = true) {
	return useQuery({
		...botsQueryOptions,
		enabled,
		refetchInterval: enabled ? BOTS_REFETCH_MS : false,
	});
}

/** One bot with its repos. Seeded from the list when it is already loaded. */
/** Whether an API error says the bot does not exist (deleted, or a stale link). */
export function isBotNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "BOT_NOT_FOUND";
}

/** One bot's query, for callers that read it outside a component (the bot page's loader). */
export const botQueryOptions = (botId: string) => ({
	queryKey: botQueryKey(botId),
	queryFn: ({ signal }: { signal?: AbortSignal }) => getBot(botId, signal),
});

export function useBot(botId: string | undefined) {
	const queryClient = useQueryClient();
	return useQuery({
		...botQueryOptions(botId ?? ""),
		enabled: Boolean(botId),
		refetchInterval: botId ? BOTS_REFETCH_MS : false,
		initialData: () => queryClient.getQueryData<Bot[]>(botsQueryKey)?.find((bot) => bot.id === botId),
		retry: (failures, error) => !isBotNotFound(error) && failures < 3,
	});
}

/**
 * The sessions a bot started, from `GET /sessions?botId=&parentSessionId=`,
 * with the daemon's derived status. With parentSessionId only the sessions
 * that session started; the bot's home session is never included.
 */
export function useBotSessions(botId: string | undefined, parentSessionId?: string) {
	return useQuery({
		queryKey: botSessionsQueryKey(botId ?? "", parentSessionId),
		queryFn: async ({ signal }) => {
			const { data, error } = await apiClient.GET("/api/v1/sessions", {
				params: { query: { botId: botId as string, ...(parentSessionId ? { parentSessionId } : {}) } },
				signal,
			});
			if (error) throw error;
			return (data?.sessions ?? []).filter((session) => session.kind !== "bot");
		},
		enabled: Boolean(botId),
		refetchInterval: botId ? BOT_SESSIONS_REFETCH_MS : false,
	});
}

export { botLastMessageQueryKey, botLastMessageQueryOptions, useBotLastMessage } from "./useBotLastMessage";

function useBotMutation<TInput>(mutationFn: (input: TInput) => Promise<Bot>) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn,
		onSuccess: (bot) => {
			queryClient.setQueryData(botQueryKey(bot.id), bot);
			queryClient.setQueryData<Bot[]>(botsQueryKey, (bots) =>
				bots ? (bots.some((item) => item.id === bot.id) ? bots.map((item) => (item.id === bot.id ? bot : item)) : [...bots, bot]) : bots,
			);
			return queryClient.invalidateQueries({ queryKey: botsQueryKey });
		},
	});
}

/** Creates a bot and its home session. */
export function useCreateBot() {
	const queryClient = useQueryClient();
	return useBotMutation(async (input: CreateBotInput) => {
		const { data, error } = await apiClient.POST("/api/v1/bots", { body: input });
		if (error) {
			// The bot exists without a home session: list it so it can be deleted.
			if (apiErrorCode(error) === "BOT_CREATE_INCOMPLETE") void queryClient.invalidateQueries({ queryKey: botsQueryKey });
			throw error;
		}
		return data.bot;
	});
}

/** Changes a bot's name, colour or settings. Omitted fields stay. */
export function useUpdateBot() {
	return useBotMutation(async ({ botId, ...body }: UpdateBotInput & { botId: string }) => {
		const { data, error } = await apiClient.PATCH("/api/v1/bots/{botId}", { params: { path: { botId } }, body });
		if (error) throw error;
		return data.bot;
	});
}

/**
 * Sets a bot's objective alone ("" goes back to the default), so saving it can
 * never write back other settings this client read earlier.
 */
export function useSetBotObjective() {
	return useBotMutation(async ({ botId, objective }: { botId: string; objective: string }) => {
		const { data, error } = await apiClient.PUT("/api/v1/bots/{botId}/objective", { params: { path: { botId } }, body: { objective } });
		if (error) throw error;
		return data.bot;
	});
}

/** Replaces a bot's repos as a whole. A repo kept by name keeps its id. */
export function useReplaceBotRepos() {
	return useBotMutation(async ({ botId, repos }: { botId: string; repos: BotRepoInput[] }) => {
		const { data, error } = await apiClient.PUT("/api/v1/bots/{botId}/repos", { params: { path: { botId } }, body: { repos } });
		if (error) throw error;
		return data.bot;
	});
}

/** How often a bot whose delete was accepted is checked until the delete ends. Tests shorten it. */
export const botDeleteWatch = { intervalMs: 3_000 };

/**
 * Waits for a delete the daemon accepted to end. The daemon ends the bot's
 * sessions and removes its folder in the background, answering
 * BOT_DELETING meanwhile; then the bot is gone (BOT_NOT_FOUND), or it is
 * back because the delete gave up. Any other answer (the daemon restarting,
 * say) is waited out.
 */
async function waitForBotDelete(botId: string): Promise<"gone" | "back"> {
	for (;;) {
		await new Promise((resolve) => setTimeout(resolve, botDeleteWatch.intervalMs));
		try {
			const { error } = await apiClient.GET("/api/v1/bots/{botId}", { params: { path: { botId } } });
			if (!error) return "back";
			if (apiErrorCode(error) === "BOT_NOT_FOUND") return "gone";
		} catch {
			// Unreachable for now: try again.
		}
	}
}

/**
 * Deletes a bot without making the user wait: its row shows Deleting… at once
 * and goes when the API accepts the delete (every session stops, its folder
 * and row go in the background; sessions stay in history). A refused delete
 * brings the row back and calls `onFailed` with the error. The bot's setup
 * history is kept until the daemon confirms the bot is gone: a delete that
 * gives up brings the bot back with it, and calls `onFailed` too. Safe to call
 * from a component that unmounts.
 */
export function useDeleteBotInBackground() {
	const queryClient = useQueryClient();
	return (botId: string, onFailed: (error: unknown) => void) => {
		if (isBotDeleting(botId)) return;
		markBotDeleting(botId);
		void (async () => {
			try {
				const { error } = await apiClient.DELETE("/api/v1/bots/{botId}", { params: { path: { botId } } });
				if (error) throw error;
			} catch (error) {
				clearBotDeleting(botId);
				onFailed(error);
				return;
			}
			queryClient.setQueryData<Bot[]>(botsQueryKey, (bots) => bots?.filter((bot) => bot.id !== botId));
			queryClient.removeQueries({ queryKey: botQueryKey(botId) });
			clearBotDeleting(botId);
			void queryClient.invalidateQueries({ queryKey: botsQueryKey });
			if ((await waitForBotDelete(botId)) === "gone") {
				forgetBotSetup(botId);
				return;
			}
			void queryClient.invalidateQueries({ queryKey: botsQueryKey });
			onFailed({ code: "BOT_DELETE_FAILED" });
		})();
	};
}

/** A bot's repos as the PUT body expects them, keeping each repo's name and setup. */
export function botRepoInputs(repos: readonly BotRepo[]): BotRepoInput[] {
	return repos.map((repo) => ({ name: repo.name, path: repo.path, setup: repo.setup }));
}

// Folder setup is shared with projects (hooks/useRepoSetup); bots use it under their old names.
export {
	applyRepoSetup as applyBotRepoSetup,
	checkRepo as checkBotRepo,
	useRepoPlan as useBotRepoPlan,
	type RepoCheck as BotRepoCheck,
	type RepoPlan as BotRepoPlan,
	type RepoSetupInput as BotRepoSetupInput,
	type RepoSetupProgress as BotRepoSetupProgress,
	type RepoSetupResult as BotRepoSetupResult,
} from "./useRepoSetup";
