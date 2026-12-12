/**
 * The in-app nudges as each surface reads them: what applies (rules.ts),
 * whether it may show now (ledger.ts), and the actions that dismiss it or
 * act on it, each reported (telemetry.ts). One surface owns each nudge, and
 * the promotional ones step aside while a cloud suggestion is on screen, so
 * at most one nudge shows at a time.
 */

import { useEffect, useMemo } from "react";
import { useCloudBilling } from "../../hooks/useCloudBilling";
import { useCloudGate } from "../../hooks/useCloudGate";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { useCloudProjectsQuery, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { CLOUD_PROJECT_KIND } from "../../types/workspace";
import { usePublicFreeCloud } from "../cloud-free";
import { useCloudSession } from "../cloud-session";
import { useCloudSuggestionsStore } from "../cloud-suggestions/store";
import { nudgesConfig, type NudgesConfig } from "./config";
import { mayShow, useNudgeLedger } from "./ledger";
import { nearLimitNudge, paysSelfServe, planPausedNudge, reengageNudge, tryCloudNudge, upgradeNudge, type NearLimitNudge, type NearLimitScope, type Nudge } from "./rules";
import { reportNudgeClicked, reportNudgeDismissed, reportNudgeShown, type NudgeAction, type NudgeSurface } from "./telemetry";

/** An upgrade suggestion dismissed this many times stays quiet until the plan changes. */
const UPGRADE_NEVER_AFTER = 3;

export interface ShownNudge<N extends Nudge = Nudge> {
	nudge: N;
	/** The ledger's key: one per org and nudge instance. */
	id: string;
	surface: NudgeSurface;
	/** Records the action (telemetry) before the caller runs it. */
	act(action: NudgeAction): void;
	/** Hides it: for its snooze, or for good. Undefined when it cannot be dismissed (a limit reached). */
	dismiss?: () => void;
}

/** How often an open Cloud chat reads the plan's usage again, so its warnings keep up while the agent works. */
export const NEAR_LIMIT_REFRESH_MS = 60_000;

/**
 * The org's nudge settings from its offering; null signed out, while loading,
 * or when the control plane has nudges off. refreshMs reads the billing
 * summary again on that interval while nudges are on and the caller is
 * mounted (a Cloud chat's usage warning); nothing polls while they are off.
 */
export function useNudgesConfig(options: { refreshMs?: number } = {}): { config: NudgesConfig | null; billing: ReturnType<typeof useCloudBilling> } {
	const { org } = useCloudOrg();
	// Only a warning that can show polls: near-limit warnings on, and a paid plan
	// (a Free org never gets one).
	const poll = Boolean(options.refreshMs) && nudgesConfig(org?.offering?.nudges)?.nearLimit === true;
	const billing = useCloudBilling(poll ? { refreshMs: options.refreshMs, refreshWhile: paysSelfServe } : {});
	const { status } = useCloudSession();
	const raw = billing.offering.org?.offering?.nudges;
	const config = useMemo(() => (status === "authenticated" ? nudgesConfig(raw) : null), [raw, status]);
	return { config, billing };
}

/**
 * A cloud suggestion is on screen with a nudge's pages: promotional nudges
 * wait. Only the sidebar's banner shows beside Home, Usage, Settings and New
 * chat; a chat card or session banner belongs to a session that is not in
 * view there, and the lid-closed row only draws in Settings > General.
 */
function useSuggestionOnScreen(): boolean {
	return useCloudSuggestionsStore((state) => state.visible.some((suggestion) => suggestion.surface === "session_list"));
}

/** Reports a nudge shown once per showing, when it is actually drawn. */
export function useReportNudgeShown(shown: ShownNudge | null): void {
	const id = shown?.id;
	useEffect(() => {
		if (!shown || !id) return;
		if (useNudgeLedger.getState().markShown(id)) reportNudgeShown(shown.nudge, shown.surface);
		// Only a new instance (id) or surface is a new showing.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [id, shown?.surface]);
}

function shownNudge<N extends Nudge>(nudge: N, id: string, surface: NudgeSurface, dismiss: ((nudge: N) => void) | undefined): ShownNudge<N> {
	return {
		nudge,
		id,
		surface,
		act: (action) => reportNudgeClicked(nudge, surface, action),
		...(dismiss ? { dismiss: () => dismiss(nudge) } : {}),
	};
}

/**
 * The near-limit warning for a Cloud chat's composer: the org's plan usage
 * window or week at warnPct, urgentPct, or full. A guest in a shared session
 * runs on the owner's plan and sees none. Dismissing a warning hides it until
 * that window resets (a new window is a new instance); a full window cannot
 * be dismissed while its sessions are paused.
 */
export function useNearLimitNudge(
	surface: NudgeSurface,
	options: { shared?: boolean; minLevel?: "warn" | "urgent"; orgId?: string } = {},
): ShownNudge<NonNullable<ReturnType<typeof nearLimitNudge>>> | null {
	// A chat from another of the person's orgs than the one selected: the
	// billing read here is the selected org's, so it says nothing about this one.
	const { org } = useCloudOrg();
	const otherOrg = options.orgId !== undefined && options.orgId !== org?.id;
	const silent = options.shared || otherOrg;
	// An open chat keeps reading usage, so a warning shows as the window fills
	// rather than at the next focus; a guest's chat (the owner's plan) does not.
	const { config, billing } = useNudgesConfig({ refreshMs: surface === "chat" && !silent ? NEAR_LIMIT_REFRESH_MS : undefined });
	const nudge = silent ? null : nearLimitNudge(billing.data, config);
	const id = nudge ? `near_limit:${billing.orgId}:${nudge.key}` : "";
	const entry = useNudgeLedger((state) => (id ? state.entries[id] : undefined));
	if (!nudge) return null;
	if (options.minLevel === "urgent" && nudge.level === "warn") return null;
	if (nudge.level !== "full" && !mayShow(entry)) return null;
	return shownNudge(nudge, id, surface, nudge.level === "full" ? undefined : (shown) => {
		// Its id names its window, so dismissing it holds until that window
		// resets. Without a reset time every window shares one id: the
		// dismissal then holds for the window's length (the week's for the week).
		if (shown.resetsAt) {
			reportNudgeDismissed(shown, surface, "never");
			useNudgeLedger.getState().dismiss(id);
			return;
		}
		reportNudgeDismissed(shown, surface, "snooze");
		const hours = shown.scope === "window" ? shown.windowHours || 6 : 7 * 24;
		useNudgeLedger.getState().dismiss(id, { snoozeDays: hours / 24 });
	});
}

/**
 * The limit-reached nudge for a Cloud session the control plane paused for
 * its plan's usage window or week (pause, from lib/cloud-plan-pause). Unlike
 * the near-limit warning it shows whether or not the offering has near-limit
 * warnings on, since the session is paused either way, and it cannot be
 * dismissed. offers says whether the plan's offers (Continue on credits,
 * Upgrade plan) apply: the chat is of the selected org (the billing read here
 * is that org's) and the org pays for its plan through the app. A guest in a
 * shared session (the owner's plan) gets none.
 */
export function usePlanPausedNudge(
	surface: NudgeSurface,
	pause: { scope: NearLimitScope; resetsAt?: string } | undefined,
	options: { shared?: boolean; orgId?: string } = {},
): { shown: ShownNudge<NearLimitNudge>; offers: boolean } | null {
	const { org } = useCloudOrg();
	const billing = useCloudBilling();
	if (!pause || options.shared) return null;
	const sameOrg = options.orgId === undefined || options.orgId === org?.id;
	const summary = sameOrg ? billing.data : undefined;
	const nudge = planPausedNudge(pause, summary);
	const id = `near_limit:${options.orgId ?? billing.orgId ?? ""}:${nudge.key}`;
	return { shown: shownNudge(nudge, id, surface, undefined), offers: sameOrg && paysSelfServe(summary) };
}

/** The next plan for the signed-in person whose account keeps reaching its limits (Usage page, Settings > Plans). */
export function useUpgradeNudge(surface: NudgeSurface): ShownNudge<NonNullable<ReturnType<typeof upgradeNudge>>> | null {
	const { config, billing } = useNudgesConfig();
	const tips = useNudgeLedger((state) => state.tipsEnabled);
	const suggestionOnScreen = useSuggestionOnScreen();
	const nudge = upgradeNudge(billing.data, config);
	const id = nudge ? `upgrade:${billing.orgId}:${nudge.key}` : "";
	const entry = useNudgeLedger((state) => (id ? state.entries[id] : undefined));
	if (!nudge || !config || !tips || suggestionOnScreen || !mayShow(entry)) return null;
	return shownNudge(nudge, id, surface, (shown) => {
		const never = (entry?.dismissals ?? 0) + 1 >= UPGRADE_NEVER_AFTER;
		reportNudgeDismissed(shown, surface, never ? "never" : "snooze");
		useNudgeLedger.getState().dismiss(id, { snoozeDays: config.upgradeSnoozeDays, neverAfter: UPGRADE_NEVER_AFTER });
	});
}

/** The reminder on Home for a paying org whose cloud went quiet. */
export function useReengageNudge(): ShownNudge<NonNullable<ReturnType<typeof reengageNudge>>> | null {
	const { config, billing } = useNudgesConfig();
	const tips = useNudgeLedger((state) => state.tipsEnabled);
	const suggestionOnScreen = useSuggestionOnScreen();
	const nudge = reengageNudge(billing.data, config);
	const id = nudge ? `reengage:${billing.orgId}` : "";
	const entry = useNudgeLedger((state) => (id ? state.entries[id] : undefined));
	if (!nudge || !config || !tips || suggestionOnScreen || !mayShow(entry)) return null;
	return shownNudge(nudge, id, "home", (shown) => {
		reportNudgeDismissed(shown, "home", "snooze");
		useNudgeLedger.getState().dismiss(id, { snoozeDays: config.reengageSnoozeDays });
	});
}

/** Defaults a signed-out app uses for Try Cloud's caps (it has no offering to read them from). */
const SIGNED_OUT_TRY_CLOUD = { maxShows: 3, gapDays: 7 };

/**
 * Try Cloud on New chat for someone who only works locally. Dismissing it is
 * for good; otherwise it shows at most tryCloudMaxShows times,
 * tryCloudGapDays apart.
 */
export function useTryCloudNudge(): ShownNudge<NonNullable<ReturnType<typeof tryCloudNudge>>> | null {
	const { config } = useNudgesConfig();
	const { cloudEnabled } = useCloudGate();
	const { status } = useCloudSession();
	const signedIn = status === "authenticated";
	const publicFree = usePublicFreeCloud();
	const tips = useNudgeLedger((state) => state.tipsEnabled);
	const suggestionOnScreen = useSuggestionOnScreen();
	const entry = useNudgeLedger((state) => state.entries.try_cloud);
	// Local tasks this install has, archived ones included: Try Cloud waits for a few.
	const local = useWorkspaceQuery({ includeCloud: false, enabled: cloudEnabled });
	const cloudProjects = useCloudProjectsQuery({ enabled: cloudEnabled && signedIn });
	const localTasks = useMemo(
		() => (local.data ?? []).filter((workspace) => !workspace.hostId && workspace.kind !== CLOUD_PROJECT_KIND)
			.reduce((sum, workspace) => sum + workspace.sessions.filter((session) => session.kind !== "orchestrator").length, 0),
		[local.data],
	);
	if (status === "loading" || (signedIn && cloudProjects.isPending)) return null;
	const nudge = tryCloudNudge({
		cloudEnabled,
		signedIn,
		config,
		publicTryCloud: publicFree.offer?.tryCloud === true,
		hasCloudProject: (cloudProjects.data?.length ?? 0) > 0,
		localTasks,
	});
	const caps = signedIn && config ? { maxShows: config.tryCloudMaxShows, gapDays: config.tryCloudGapDays } : SIGNED_OUT_TRY_CLOUD;
	if (!nudge || !tips || suggestionOnScreen || !mayShow(entry, caps)) return null;
	return shownNudge(nudge, "try_cloud", "new_chat", (shown) => {
		reportNudgeDismissed(shown, "new_chat", "never");
		useNudgeLedger.getState().dismiss("try_cloud");
	});
}

/** The person's switch for the promotional nudges. */
export function useNudgeTipsEnabled(): [boolean, (enabled: boolean) => void] {
	const enabled = useNudgeLedger((state) => state.tipsEnabled);
	const setEnabled = useNudgeLedger((state) => state.setTipsEnabled);
	return [enabled, setEnabled];
}
