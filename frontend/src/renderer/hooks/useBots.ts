/**
 * The bots API (`/api/v1/bots`) and a bot's sessions, for every bot surface.
 *
 * Bots are local and have no project. Their data changes through these
 * mutations or through the bot itself (the sessions it starts), so lists poll
 * on a short interval and every mutation refetches what it changed.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiClient, apiErrorCode } from "../lib/api-client";
import { forgetBotSetup } from "../lib/bot-setup";
import { latestBotMessagePreview, type BotMessagePreview } from "../lib/bot-message-preview";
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
const BOT_LAST_MESSAGE_REFETCH_MS = 10_000;
/** Enough of the chat's tail that hidden reports rarely push every shown message out. */
const BOT_LAST_MESSAGE_TAIL = 20;
/** The daemon's smallest command-output cap: the preview reads messages, never tool output. */
const BOT_LAST_MESSAGE_OUTPUT_LIMIT = 64;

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

export const botLastMessageQueryKey = (homeSessionId: string) => ["bots", "last-message", homeSessionId] as const;

/**
 * The newest message a bot's chat shows, for its sidebar row: a short tail of
 * the home session's conversation reduced by {@link latestBotMessagePreview}.
 * Null while the chat has nothing to show.
 */
/** The last-message query, for callers that read it outside a component (the bot page's loader). */
export const botLastMessageQueryOptions = (homeSessionId: string) => ({
	queryKey: botLastMessageQueryKey(homeSessionId),
	queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<BotMessagePreview | null> => {
		const { data, error } = await apiClient.GET("/api/v1/sessions/{sessionId}/conversation", {
			params: { path: { sessionId: homeSessionId }, query: { limit: BOT_LAST_MESSAGE_TAIL, outputLimit: BOT_LAST_MESSAGE_OUTPUT_LIMIT } },
			signal,
		});
		if (error) throw error;
		return latestBotMessagePreview(data?.messages ?? []) ?? null;
	},
});

export function useBotLastMessage(homeSessionId: string | undefined) {
	return useQuery({
		...botLastMessageQueryOptions(homeSessionId ?? ""),
		enabled: Boolean(homeSessionId),
		refetchInterval: homeSessionId ? BOT_LAST_MESSAGE_REFETCH_MS : false,
	});
}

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

export type BotRepoCheck = components["schemas"]["BotRepoCheck"];
export type BotRepoPlan = components["schemas"]["BotRepoPlan"];
export type BotRepoSetupInput = components["schemas"]["BotRepoSetupInput"];
export type BotRepoSetupResult = components["schemas"]["BotRepoSetupResult"];

/**
 * Whether a picked folder can join a bot as it is: a Git repo with an origin.
 * One that isn't comes with its gaps and the ways to fix them; one that never
 * can (inside another repo, holding repos) is an error.
 */
export async function checkBotRepo(path: string): Promise<BotRepoCheck> {
	const { data, error } = await apiClient.POST("/api/v1/bots/repos/check", { body: { path } });
	if (error) throw error;
	return data.check;
}

/** Previews a setup option for a folder (the first commit, what it leaves out). Changes nothing. */
export function useBotRepoPlan(input: BotRepoSetupInput, enabled: boolean) {
	return useQuery({
		queryKey: ["bots", "repo-plan", input] as const,
		queryFn: async ({ signal }) => {
			const { data, error } = await apiClient.POST("/api/v1/bots/repos/plan", { body: input, signal });
			if (error) throw error;
			return data.plan;
		},
		enabled,
		retry: false,
		placeholderData: (previous) => previous,
	});
}

export type BotRepoSetupProgress = components["schemas"]["BotRepoSetupProgress"];
type BotRepoSetupStreamEvent = components["schemas"]["BotRepoSetupStreamEvent"];

/**
 * Runs a setup option (git init, first commit, GitHub repo, push) and checks
 * the folder again, calling `onProgress` as each step starts and finishes.
 * A daemon without the streaming route runs it in one call, with no progress.
 */
export async function applyBotRepoSetup(
	input: BotRepoSetupInput,
	onProgress: (progress: BotRepoSetupProgress) => void,
): Promise<BotRepoSetupResult> {
	const { data: stream, error, response } = await apiClient.POST("/api/v1/bots/repos/apply/stream", { body: input, parseAs: "stream" });
	if (!response || response.status === 404 || response.status === 405 || !(stream instanceof ReadableStream)) {
		if (error && response && response.status !== 404 && response.status !== 405) throw error;
		const { data, error: applyError } = await apiClient.POST("/api/v1/bots/repos/apply", { body: input });
		if (applyError) throw applyError;
		return data.result;
	}
	if (error) throw error;
	const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
	let buffered = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffered += value;
			let boundary = buffered.indexOf("\n\n");
			while (boundary >= 0) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				boundary = buffered.indexOf("\n\n");
				const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
				if (!data) continue;
				const event = JSON.parse(data) as BotRepoSetupStreamEvent;
				if (event.error) throw event.error;
				if (event.result) return event.result;
				if (event.progress) onProgress(event.progress);
			}
		}
	} finally {
		void reader.cancel().catch(() => undefined);
	}
	throw new AoError("BOT_REPO_SETUP_NO_RESULT", "The setup ended without a result");
}
