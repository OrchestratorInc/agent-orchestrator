import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { TriangleAlert } from "@/components/app-icons";
import { workspaceQueryOptions } from "../hooks/useWorkspaceQuery";
import { emitSuggestionEvent } from "../lib/cloud-suggestions/emit";
import { AGENT_STOPPED, instanceKey, stoppedAgentTargets } from "../lib/cloud-suggestions/gates";
import { canMoveToCloud, useSuggestionActions } from "../lib/cloud-suggestions/hooks";
import { useCloudSuggestionsStore } from "../lib/cloud-suggestions/store";
import type { CloudSuggestion, CloudSuggestionSurface } from "../lib/cloud-suggestions/types";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { isMacPlatform } from "../lib/platform";
import { dismissResourceStops, groupResourceStops, groupShownInSession, resourceStopsQueryOptions, type ResourceStopGroup } from "../lib/resource-stops";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";

function useGroups(): ResourceStopGroup[] {
	const { data } = useQuery(resourceStopsQueryOptions);
	return useMemo(() => groupResourceStops(data?.stops ?? []), [data?.stops]);
}

/** What the notice needs of the sessions it names, as the daemon lists them now. */
function useStoppedSessions(group: ResourceStopGroup): { names: string[]; movable: string[] } {
	const { t } = useTranslation();
	const { data } = useQuery({
		...workspaceQueryOptions,
		select: useCallback(
			(workspaces: WorkspaceSummary[]) => {
				const byId = new Map<string, WorkspaceSession>();
				for (const workspace of workspaces) {
					if (workspace.kind === CLOUD_PROJECT_KIND || workspace.hostId) continue;
					for (const session of workspace.sessions) byId.set(session.id, session);
				}
				return {
					names: group.stops.map((stop) => {
						const session = byId.get(stop.sessionId);
						return session && isOrchestratorSession(session) ? t("shell.orchestrator") : session?.title || stop.name || stop.sessionId;
					}),
					movable: group.stops.flatMap((stop) => {
						const session = byId.get(stop.sessionId);
						return session && canMoveToCloud(session) ? [stop.sessionId] : [];
					}),
				};
			},
			[group, t],
		),
	});
	return data ?? { names: group.stops.map((stop) => stop.name || stop.sessionId), movable: [] };
}

/** Offers already counted as shown, by session and stop, so a notice that is drawn again is not. */
const counted = new Set<string>();

/** The words and actions of one notice; `suggestion` is null when the cloud cannot be offered. */
function useNotice(group: ResourceStopGroup, surface: CloudSuggestionSurface) {
	const queryClient = useQueryClient();
	const { names, movable } = useStoppedSessions(group);
	const signals = useCloudSuggestionsStore((state) => state.signals);
	const targets = stoppedAgentTargets(signals, movable, Date.now()).join("\n");
	const suggestion = useMemo<CloudSuggestion | null>(() => {
		if (!targets) return null;
		const ids = targets.split("\n");
		return { ruleId: AGENT_STOPPED, surface, priority: 0, subjectSessionId: ids[0], targetSessionIds: ids, reason: {} };
	}, [surface, targets]);
	const { accept, signingIn } = useSuggestionActions(suggestion, surface);
	const offerKey = suggestion ? group.stops.map((stop) => `${stop.sessionId}@${stop.stoppedAt}`).join() : "";
	useEffect(() => {
		if (!suggestion || counted.has(offerKey)) return;
		counted.add(offerKey);
		emitSuggestionEvent("shown", suggestion, surface, useCloudSuggestionsStore.getState().signals);
	}, [offerKey, suggestion, surface]);
	const dismiss = () => {
		if (suggestion) {
			const store = useCloudSuggestionsStore.getState();
			emitSuggestionEvent("dismissed", suggestion, surface, store.signals);
			if (store.signingIn?.key === instanceKey(suggestion)) store.setSigningIn(undefined);
		}
		void dismissResourceStops(queryClient, group.stops.map((stop) => stop.sessionId));
	};
	return { names, offered: suggestion !== null, accept, signingIn, dismiss };
}

function useNoticeCopy(group: ResourceStopGroup, names: string[], offered: boolean, own: boolean) {
	const { t, i18n } = useTranslation();
	const cause = group.cause === "out_of_disk" ? "disk" : "memory";
	const computer = isMacPlatform() ? "mac" : "other";
	return {
		title: own ? t(`resourceStop.title.${cause}.${computer}`) : t(`resourceStop.many.${cause}.${computer}`, { count: group.stops.length }),
		names: own ? "" : new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(names),
		next: offered ? t(`resourceStop.nextOrMove.${cause}`) : t(`resourceStop.next.${cause}`),
	};
}

/**
 * In a local session's view, chat and terminal alike: its agent stopped
 * because this computer ran out of disk space or memory, or, for an
 * orchestrator, one of its workers did. Agents that stopped for one cause
 * share a notice. Without one, `children` shows instead.
 */
export function ResourceStopSessionNotice({ session, children }: { session: WorkspaceSession; children?: ReactNode }) {
	const view = { id: session.id, workspaceId: session.workspaceId, orchestrator: isOrchestratorSession(session) };
	const groups = useGroups().filter((group) => groupShownInSession(group, view));
	if (groups.length === 0) return children;
	return groups.map((group) => <SessionNotice key={group.cause} group={group} own={group.stops.length === 1 && group.stops[0].sessionId === session.id} />);
}

function SessionNotice({ group, own }: { group: ResourceStopGroup; own: boolean }) {
	const { t } = useTranslation();
	const { names, offered, accept, signingIn, dismiss } = useNotice(group, "session_banner");
	const copy = useNoticeCopy(group, names, offered, own);
	return (
		<div className="relative z-chrome shrink-0 px-3 pt-2">
			<section
				aria-label={t("resourceStop.region")}
				data-testid="resource-stop-session"
				data-cause={group.cause}
				className="animate-in fade-in-0 slide-in-from-top-1 duration-moderate flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface py-2.5 pr-2.5 pl-4"
			>
				<TriangleAlert aria-hidden="true" className="size-icon-sm shrink-0 text-warning" />
				<div role="status" className="min-w-0 flex-[1_1_16rem]">
					<p className="text-sm font-medium leading-snug text-foreground">{copy.title}</p>
					{copy.names ? <p className="mt-0.5 line-clamp-2 text-xs leading-snug text-foreground">{copy.names}</p> : null}
					<p className="mt-0.5 text-xs leading-snug text-muted-foreground">{copy.next}</p>
				</div>
				<div className="ml-auto flex items-center justify-end gap-1.5">
					{offered ? (
						<Button type="button" variant="primary" size="sm" onClick={accept} loading={signingIn} loadingLabel={t("cloudSuggest.signingInShort")} data-testid="resource-stop-move">
							{t("resourceStop.move")}
						</Button>
					) : null}
					<CloseButton aria-label={t("common.close")} onClick={dismiss} size="icon-xs" data-testid="resource-stop-dismiss" />
				</div>
			</section>
		</div>
	);
}

/**
 * The same notice over the sidebar's footer, for stops the open session does
 * not show itself. `children`, another offer of the cloud, waits for either.
 */
export function ResourceStopSidebarNotice({ tabIndex, children }: { tabIndex?: number; children?: ReactNode }) {
	const params = useParams({ strict: false }) as { hostId?: string; sessionId?: string };
	const sessionId = params.hostId ? undefined : params.sessionId;
	const { data: open } = useQuery({
		...workspaceQueryOptions,
		select: useCallback(
			(workspaces: WorkspaceSummary[]) => {
				const session = sessionId ? workspaces.flatMap((workspace) => (workspace.hostId ? [] : workspace.sessions)).find((candidate) => candidate.id === sessionId) : undefined;
				return session ? { id: session.id, workspaceId: session.workspaceId, orchestrator: isOrchestratorSession(session) } : null;
			},
			[sessionId],
		),
	});
	const groups = useGroups();
	if (groups.length === 0) return children;
	return groups.filter((group) => !open || !groupShownInSession(group, open)).map((group) => <SidebarNotice key={group.cause} group={group} tabIndex={tabIndex} />);
}

function SidebarNotice({ group, tabIndex }: { group: ResourceStopGroup; tabIndex?: number }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	const { names, offered, accept, signingIn, dismiss } = useNotice(group, "session_list");
	const copy = useNoticeCopy(group, names, offered, false);
	const first = group.stops[0];
	return (
		<section
			aria-label={t("resourceStop.region")}
			data-testid="resource-stop-sidebar"
			data-cause={group.cause}
			className="flex w-full flex-col gap-1.5 rounded-lg bg-[var(--color-bg-secondary)] py-2 pr-2 pl-3"
		>
			<div role="status" className="flex items-start gap-2">
				<p className="min-w-0 flex-1 text-control font-medium tracking-tight text-foreground">{copy.title}</p>
				<CloseButton aria-label={t("common.close")} onClick={dismiss} size="icon-xs" tabIndex={tabIndex} data-testid="resource-stop-dismiss" />
			</div>
			<p className="line-clamp-2 text-xs leading-snug text-muted-foreground">{copy.names}</p>
			<div className="flex items-center justify-end gap-1">
				<Button type="button" variant="secondary" size="xs" tabIndex={tabIndex} onClick={() => navigateToSession(first.projectId, first.sessionId)} data-testid="resource-stop-show">
					{t("resourceStop.show")}
				</Button>
				{offered ? (
					<Button type="button" variant="primary" size="xs" tabIndex={tabIndex} onClick={accept} loading={signingIn} loadingLabel={t("cloudSuggest.signingInShort")} data-testid="resource-stop-move">
						{t("resourceStop.move")}
					</Button>
				) : null}
			</div>
		</section>
	);
}
