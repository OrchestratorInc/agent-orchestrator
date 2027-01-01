/**
 * Daemon-owned user preferences.
 *
 * Read from and written to the daemon rather than held in the renderer, because
 * `ao spawn`, mobile, and headless spawns resolve the same value. A preference
 * kept in one client would look correct in Settings and disagree with the others.
 */

import { type Query, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { useEffect } from "react";
import { apiClient, apiErrorMessage, hasTrustedApiBaseUrl, subscribeApiBaseUrl } from "../lib/api-client";
import { getEventsConnectionState } from "../lib/events-connection";
import { backgroundCIClient, clientForHost } from "../lib/host-clients";
import { setArchiveOnMergeSnapshot } from "../lib/archive-on-merge-snapshot";
import { setOrchestratorModeSnapshot } from "../lib/orchestrator-mode-snapshot";
import { captureRendererEvent, type ArchiveOnMergeChangeSource } from "../lib/telemetry";
import type { SessionMode } from "../types/workspace";

/**
 * `disabledModels` lists the models pickers leave out; empty or unset means every catalog model.
 * `permissions` is the mode new sessions start in when nothing closer sets one.
 * `defaultModel` and `defaultEffort` are what a session on the agent starts with when neither the
 * composer nor the project role names one.
 */
export type HarnessDefault = Pick<components["schemas"]["HarnessDefault"], "disabledModels" | "permissions" | "defaultModel" | "defaultEffort">;

/** The agent, model and effort a session without a project starts with; an empty agent keeps the last one used. */
export type StandaloneDefault = Pick<components["schemas"]["StandaloneDefault"], "agent" | "model" | "effort">;

export const settingsQueryKey = ["settings"] as const;

export interface Settings {
	harnessDefaults?: Record<string, HarnessDefault>;
	standaloneDefault?: StandaloneDefault;
	/** Applies to sessions created from now on; never to an existing one. */
	defaultSessionMode: SessionMode;
	/** Agents that can run in chat mode today. Empty means chat is unavailable. */
	chatHarnesses: string[];
	/** Deployment client identity (AO_CLIENT); empty when unset. */
	client: string;
	/** Whether the local offering is available on this daemon. */
	localEnabled: boolean;
	/** Whether the cloud offering is available: on for everyone with a configured control plane. */
	cloudEnabled: boolean;
	/** Cloud control plane base URL; empty when cloud is not configured. */
	cloudControlPlaneUrl: string;
	/** Whether the daemon's AO_TRACKER_INTAKE gate is on. Off hides intake controls. */
	trackerIntakeEnabled: boolean;
	/** Idle open sessions move to a harness release installed while they ran. */
	versionRefresh?: boolean;
	/** New chat sessions get tools to drive desktop apps through Cua Driver. */
	computerUse?: boolean;
	/** Claude in Chrome for every Claude Code launch: follow Claude's own setting, or turn it on or off. */
	claudeInChrome?: "follow" | "on" | "off";
	/** Orchestrator attribution beta: new sessions credit Orchestrator on commits and PRs. */
	commitAttribution?: boolean;
	moreArtifacts?: boolean;
	/** Every agent gets the user's skills it does not load itself. */
	skillSharing?: boolean;
	/** Agents can run scripts in the Browser panel. Absent where the switch would do nothing. */
	browserScripts?: boolean;
	/** A worker session is archived once all its pull requests merge. */
	archiveOnMerge?: boolean;
	backgroundCi?: boolean;
	/** The daemon's copy of the Notifications revamp switch. Absent on a daemon that predates it. */
	notificationsRevamp?: boolean;
	/** Which interface the app shows: V1 (projects) or V2 (bots). Absent on a daemon that predates V2. */
	orchestratorMode?: "v1" | "v2";
	/** Which V2 orchestrator messages notify. Absent on a daemon that predates it. */
	orchestratorNotifications?: { needsYou: boolean; routines: boolean };
	/** Days an archived session with a released worktree is kept before the daemon deletes it; 0 keeps it. */
	sessionRetentionDays?: number;
	accountHandoff?: boolean;
	localOnly?: boolean;
	localOnlyForced?: boolean;
}

const settingsReadTimeoutMs = 10_000;

// Settings gate the cloud sign-in UI, so this query must recover from a
// transient startup failure. The daemon can still be booting on first fetch
// ("AO daemon is starting"); without a refetch the whole cloud offering stays
// hidden until a manual reload. Poll like the workspace query so it self-heals
// once the daemon is ready.
const settingsRefetchInterval = (query: Query<Settings>) => {
	if (query.state.status === "error" || query.state.data === undefined) return 15_000;
	return query.queryKey.length > 1 || getEventsConnectionState() !== "connected" ? 15_000 : 60_000;
};

export function settingsQueryOptions(hostId?: string) {
	return {
		queryKey: hostId ? ["settings", hostId] : settingsQueryKey,
		retry: 5,
		queryFn: async ({ signal }: { signal: AbortSignal }): Promise<Settings> => {
			// The read is one SQLite row, but the renderer shares six connections
			// to the daemon with its event streams and slow probes, so a read can
			// sit queued behind them. Bound it: a read that never completes would
			// otherwise hold the query in loading, with no retry or refetch, until
			// the app restarts.
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/settings", {
				signal: AbortSignal.any([signal, AbortSignal.timeout(settingsReadTimeoutMs)]),
			});
			if (error) throw error;
			// This computer's setting rides the daily ao.app.active heartbeat.
			if (!hostId) {
				setArchiveOnMergeSnapshot(data?.archiveOnMerge);
				setOrchestratorModeSnapshot(data?.orchestratorMode);
			}
			return {
				defaultSessionMode: (data?.defaultSessionMode ?? "tui") as SessionMode,
				harnessDefaults: data?.harnessDefaults ?? {},
				standaloneDefault: data?.standaloneDefault ?? {},
				chatHarnesses: data?.chatHarnesses ?? [],
				client: data?.client ?? "",
				// Offering gates fail closed for cloud and open for local, so a daemon
				// that predates them behaves like a plain local install.
				localEnabled: data?.localEnabled ?? true,
				cloudEnabled: data?.cloudEnabled ?? false,
				cloudControlPlaneUrl: data?.cloudControlPlaneUrl ?? "",
				trackerIntakeEnabled: data?.trackerIntakeEnabled ?? false,
				// A daemon that predates the setting never moves sessions.
				versionRefresh: data?.versionRefresh ?? false,
				// A daemon that predates the setting never adds the instruction.
				computerUse: data?.computerUse ?? false,
				// A daemon that predates the setting follows Claude's own.
				claudeInChrome: data?.claudeInChrome ?? "follow",
				// A daemon that predates the beta never adds attribution.
				commitAttribution: data?.commitAttribution ?? false,
				moreArtifacts: data?.moreArtifacts ?? false,
				// Absent on a daemon that predates the setting, which hides the row.
				skillSharing: data?.skillSharing,
				browserScripts: data?.browserScripts ?? undefined,
				// Absent on a daemon that predates the setting, which hides the row.
				archiveOnMerge: data?.archiveOnMerge,
				// Absent on a daemon that predates the setting, which hides the row.
				backgroundCi: data?.backgroundCi,
				// Absent on a daemon that predates it, which has nothing to sync.
				notificationsRevamp: data?.notificationsRevamp,
				// Absent on a daemon that predates V2, which keeps the switch hidden.
				orchestratorMode: data?.orchestratorMode,
				orchestratorNotifications: data?.orchestratorNotifications,
				// Absent on a daemon that predates retention, which keeps every session.
				sessionRetentionDays: data?.sessionRetentionDays,
				accountHandoff: data?.accountHandoff ?? false,
				localOnly: data?.localOnly,
				localOnlyForced: data?.localOnlyForced,
			};
		},
	};
}

export function useSettings(hostId?: string, enabled = true) {
	// A function default would need the query's own types; treat it as 0.
	const clientStaleTime = useQueryClient().getDefaultOptions().queries?.staleTime;
	const defaultStaleTime = typeof clientStaleTime === "function" ? 0 : clientStaleTime;
	const query = useQuery({
		...settingsQueryOptions(hostId),
		enabled,
		// Each observer runs its own refetch-interval and stale timers, and every
		// settings update re-arms all of them. The local query has hundreds of
		// observers, so useSettingsPolling() owns the interval. A reader still
		// refetches on mount once the data is older than the client's stale time,
		// but its own stale time is only 0 or Infinity, and neither arms a timer. A
		// disabled reader is never stale, so it stays at Infinity.
		...(hostId
			? { refetchInterval: settingsRefetchInterval }
			: {
					staleTime: enabled
						? (settingsQuery: Query<Settings>) =>
								settingsQuery.isStaleByTime(defaultStaleTime) ? 0 : Infinity
						: Infinity,
				}),
	});

	return {
		settings: query.data,
		isLoading: query.isLoading,
		error: query.error ? apiErrorMessage(query.error) : undefined,
	};
}

/**
 * Drives the local settings poll from one place. Mounted once at the root; it
 * never re-renders its host (notifyOnChangeProps: []), it only keeps the timer.
 */
export function useSettingsPolling() {
	const queryClient = useQueryClient();
	useEffect(() => {
		// A read from before the daemon's address was known waits out its retries, up to 16 s: read again once it is.
		const readNow = (addressChanged: boolean) => {
			const state = queryClient.getQueryState(settingsQueryKey);
			if (!hasTrustedApiBaseUrl() || !state || state.data !== undefined || (!addressChanged && state.fetchFailureCount === 0)) return;
			void queryClient.cancelQueries({ queryKey: settingsQueryKey, exact: true }).then(() => queryClient.refetchQueries({ queryKey: settingsQueryKey, exact: true }));
		};
		readNow(false);
		return subscribeApiBaseUrl(() => readNow(true));
	}, [queryClient]);
	useQuery({ ...settingsQueryOptions(), refetchInterval: settingsRefetchInterval, notifyOnChangeProps: [] });
}

export function useUpdateSessionInterface() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (mode: SessionMode) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/session-interface", {
				body: { defaultSessionMode: mode },
			});
			if (error) throw error;
			return data;
		},
		// Refetch rather than writing the value in locally: the daemon is the source
		// of truth, and the control must not claim a change it did not persist.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (mode: SessionMode) => mutation.mutate(mode),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

/** Saves one harness's preferences; a field left out keeps its saved value. */
export function useUpdateHarnessDefault(hostId?: string) {
	const queryClient = useQueryClient();
	const key = hostId ? ["settings", hostId] : settingsQueryKey;
	const mutation = useMutation({
		mutationFn: async ({ agentId, ...body }: { agentId: string } & components["schemas"]["UpdateHarnessDefaultRequest"]) => {
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).PATCH("/api/v1/settings/harness-defaults/{agent}", {
				params: { path: { agent: agentId } }, body,
			});
			if (error) throw error;
			return data;
		},
		onSuccess: async (data) => {
			queryClient.setQueryData<Settings>(key, (current) => current ? { ...current, harnessDefaults: data?.harnessDefaults ?? {} } : current);
			await queryClient.invalidateQueries({ queryKey: key, exact: true });
		},
	});
	return { update: mutation.mutateAsync, saving: mutation.isPending, error: mutation.error ? apiErrorMessage(mutation.error) : undefined };
}

/** Saves the default agent, model and effort for sessions without a project. */
export function useUpdateStandaloneDefault(hostId?: string) {
	const queryClient = useQueryClient();
	const key = hostId ? ["settings", hostId] : settingsQueryKey;
	const mutation = useMutation({
		mutationFn: async (body: { agent: string; model?: string; effort?: string }) => {
			const { data, error } = await (hostId ? clientForHost(hostId) : apiClient).PUT("/api/v1/settings/standalone-default", { body });
			if (error) throw error;
			return data;
		},
		onSuccess: async (data) => {
			queryClient.setQueryData<Settings>(key, (current) => current ? { ...current, standaloneDefault: data?.standaloneDefault ?? {} } : current);
			await queryClient.invalidateQueries({ queryKey: key, exact: true });
		},
	});
	return { update: mutation.mutateAsync, pending: mutation.isPending, error: mutation.error ? apiErrorMessage(mutation.error) : undefined };
}

export function useUpdateVersionRefresh() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		scope: { id: "version-refresh" },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/version-refresh", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// Refetch rather than writing the value in locally: the daemon is the source
		// of truth, and the control must not claim a change it did not persist.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		pending: mutation.isPending ? mutation.variables : undefined,
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateSessionRetention() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (days: number) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/session-retention", {
				body: { days },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (days: number) => mutation.mutate(days),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateAccountHandoff() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		scope: { id: "account-handoff" },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/account-handoff", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		pending: mutation.isPending ? mutation.variables : undefined,
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

/** Switches the Orchestrator attribution beta. Applies to sessions started afterwards. */
export function useUpdateCommitAttribution() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		scope: { id: "commit-attribution" },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/commit-attribution", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		pending: mutation.isPending ? mutation.variables : undefined,
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

function useSettingSwitch(path: "/api/v1/settings/skill-sharing" | "/api/v1/settings/browser-scripts" | "/api/v1/settings/more-artifacts") {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		scope: { id: path },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH(path, {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		pending: mutation.isPending ? mutation.variables : undefined,
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

/** Switches sharing the user's skills with every agent. A running session follows at its next resume. */
export const useUpdateSkillSharing = () => useSettingSwitch("/api/v1/settings/skill-sharing");

/** Switches agents' browser scripts, from the next browser command. */
export const useUpdateBrowserScripts = () => useSettingSwitch("/api/v1/settings/browser-scripts");

/** Switches the More Artifacts preview. Sessions started afterwards are told how to write slides. */
export const useUpdateMoreArtifacts = () => useSettingSwitch("/api/v1/settings/more-artifacts");

/** Switches archiving worker sessions once all their pull requests merge; a
 * saved change is reported with where it was made. */
export function useUpdateArchiveOnMerge(source: ArchiveOnMergeChangeSource) {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		scope: { id: "archive-on-merge" },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/archive-on-merge", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: (_data, enabled) => {
			void captureRendererEvent("ao.sessions.archive_on_merge_changed", { enabled, source });
			const refresh = queryClient.invalidateQueries({ queryKey: settingsQueryKey });
			if (source === "settings") return refresh;
			return undefined;
		},
	});

	return {
		update: (enabled: boolean, options?: { onSuccess?: () => void }) => mutation.mutate(enabled, options),
		pending: mutation.isPending ? mutation.variables : undefined,
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateBackgroundCI(hostId?: string) {
	const queryClient = useQueryClient();
	const key = hostId ? ["settings", hostId] : settingsQueryKey;
	const mutation = useMutation({
		scope: { id: `background-ci:${hostId ?? ""}` },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await backgroundCIClient(hostId).PATCH("/api/v1/settings/background-ci", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: key, exact: true }),
	});
	return { update: mutation.mutate, pending: mutation.isPending ? mutation.variables : undefined, saving: mutation.isPending, error: mutation.error ? apiErrorMessage(mutation.error) : undefined };
}

export type ClaudeInChromeMode = components["schemas"]["ControllersUpdateClaudeInChromeRequest"]["mode"];

/** Saves Claude in Chrome for Claude Code; the daemon restarts open Claude chats in the background. */
export function useUpdateClaudeInChrome(onSettled?: () => void) {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationFn: async (mode: ClaudeInChromeMode) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/claude-in-chrome", {
				body: { mode },
			});
			if (error) throw error;
			return data;
		},
		// The daemon may have saved the mode even when its reply failed.
		onSettled: () => {
			onSettled?.();
			return queryClient.invalidateQueries({ queryKey: settingsQueryKey });
		},
	});

	return {
		update: (mode: ClaudeInChromeMode) => mutation.mutate(mode),
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}

export function useUpdateComputerUse() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		scope: { id: "computer-use" },
		mutationFn: async (enabled: boolean) => {
			const { data, error } = await apiClient.PATCH("/api/v1/settings/computer-use", {
				body: { enabled },
			});
			if (error) throw error;
			return data;
		},
		// The daemon is the source of truth: refetch instead of assuming the write.
		onSuccess: () => queryClient.invalidateQueries({ queryKey: settingsQueryKey }),
	});

	return {
		update: (enabled: boolean) => mutation.mutate(enabled),
		pending: mutation.isPending ? mutation.variables : undefined,
		saving: mutation.isPending,
		error: mutation.error ? apiErrorMessage(mutation.error) : undefined,
	};
}
