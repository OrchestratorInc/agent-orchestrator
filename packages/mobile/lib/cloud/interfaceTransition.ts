import { useEffect, useRef, useState } from "react";
import type { SessionInterfaceTransition } from "../chat/api";
import { mobileInterfaceTransitionIsActive, mobileInterfaceTransitionIsCancellable } from "../session/interfaceTransition";
import type { InterfaceSwitchSettings, InterfaceTransitionBackend } from "../session/interfaceTransitionBackend";
import { INTERFACE_HANDOFF_WAIT_MS, type InterfaceHandoff } from "../session/useInterfaceHandoff";
import type { CloudClient } from "./client";
import { CloudError, cloudErrorMessage } from "./errors";
import type { CloudInterfaceTransition, CloudSession } from "./types";

/**
 * A Cloud session's switch between Chat and Terminal UI, through the same
 * hook a machine's uses (useInterfaceTransition): the desktop's
 * SessionInterfaceSwitch asks the control plane these same routes. Failures
 * read in Cloud's words, never a machine's ("rejected this phone's password").
 */
export function cloudInterfaceTransitionBackend(client: CloudClient, orgId: string): InterfaceTransitionBackend {
	return {
		status: (sessionId) => client.getInterfaceTransition(orgId, sessionId),
		start: async (sessionId, targetMode, policy, settings) => (await client.startInterfaceTransition(orgId, sessionId, cloudTransitionInput(targetMode, policy, settings))).transition,
		cancel: async (sessionId) => { await client.cancelInterfaceTransition(orgId, sessionId); },
		// The control plane answers only "ok": the hook reads the status again.
		acknowledgeNotice: async (sessionId, transitionId) => {
			await client.acknowledgeInterfaceTransitionNotice(orgId, sessionId, transitionId);
			return undefined;
		},
		describe: (cause) => ({ message: cloudErrorMessage(cause), status: cause instanceof CloudError ? cause.status : undefined }),
	};
}

/**
 * What a switch asks Cloud. The chat's model and effort go only with a switch
 * to Terminal UI, which Cloud refuses them otherwise; an agent switch
 * (`targetHarness`) carries the new agent's, in either mode.
 */
export function cloudTransitionInput(targetMode: "chat" | "tui", policy: "drain" | "interrupt", settings?: InterfaceSwitchSettings) {
	const withModel = Boolean(settings?.targetHarness) || targetMode === "tui";
	return {
		targetMode, policy,
		...(settings?.targetHarness ? { targetHarness: settings.targetHarness } : {}),
		...(withModel && settings?.model ? { model: settings.model } : {}),
		...(withModel && settings?.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
	};
}

/**
 * A Terminal UI session at work, as the desktop reads it before switching one
 * back to Chat: then the person chooses to let it finish or stop it. An idle
 * terminal is stopped directly: Cloud cannot see a terminal's turn end, so a
 * drain from one waits for nothing and fails (SOURCE_DRAIN_FAILED).
 */
export function cloudTerminalBusy(session: Pick<CloudSession, "activityState" | "status">): boolean {
	return ["active", "waiting_input", "blocked"].includes(session.activityState) || session.status === "working" || session.status === "needs_input";
}

/**
 * The notice a failed switch leaves, except a terminal-to-Chat drain's: the
 * next switch from the idle terminal stops it directly, so there is nothing
 * to tell (as the desktop hides it).
 */
export function cloudSwitchNoticeShown(transition: Pick<CloudInterfaceTransition, "sourceMode" | "targetMode" | "errorCode"> | undefined): boolean {
	return !(transition?.sourceMode === "tui" && transition.targetMode === "chat" && transition.errorCode === "SOURCE_DRAIN_FAILED");
}

/**
 * Whether the switch card covers a Cloud session's screen. A machine's screens
 * keep a banner until the source starts stopping, since a drain lasts as long
 * as the agent's turn; there an idle source passes those phases in a moment.
 * On Cloud they take seconds (the sandbox's worker has to pick the request
 * up), and a banner over a screen with nothing to wait for read as a false
 * start before the card. So the card covers the screen from the tap
 * (`launching`), and the banner is kept only while a drain waits on a turn the
 * agent is still working through ("Finish, then switch").
 */
export function cloudSwitchCovers(
	transition: Pick<SessionInterfaceTransition, "phase" | "policy"> | undefined,
	{ launching, sourceBusy }: { launching: boolean; sourceBusy: boolean },
): boolean {
	if (launching) return true;
	if (!transition || !mobileInterfaceTransitionIsActive(transition)) return false;
	return !(mobileInterfaceTransitionIsCancellable(transition) && transition.policy === "drain" && sourceBusy);
}

type AwaitedSwitch = { id: string; targetMode: "chat" | "tui"; read: boolean; vanishedAfter?: number };

// A vanished switch may have completed or been cancelled. Only a session read started after it vanished can tell.
export function useCloudSwitchHandoff(
	transition: SessionInterfaceTransition | undefined,
	screenMode: "chat" | "tui",
	onEnded: () => Promise<void>,
	reads: { started: number; applied: number },
): InterfaceHandoff {
	const watched = useRef<{ id: string; sameMode: boolean; targetMode: "chat" | "tui" } | undefined>(undefined);
	const settled = useRef<string | undefined>(undefined);
	const ended = useRef(onEnded);
	ended.current = onEnded;
	const [awaited, setAwaited] = useState<AwaitedSwitch>();
	const [stalledId, setStalledId] = useState<string>();
	const activeId = transition && mobileInterfaceTransitionIsActive(transition) ? transition.id : undefined;
	const activeTarget = activeId ? transition?.targetMode : undefined;
	const sameMode = transition?.sourceMode === activeTarget;
	const phase = transition?.phase;
	const id = transition?.id;
	useEffect(() => {
		if (activeId && activeTarget) {
			setAwaited(undefined);
			watched.current = { id: activeId, targetMode: activeTarget, sameMode };
			return;
		}
		const last = !id || watched.current?.id === id ? watched.current : undefined;
		watched.current = undefined;
		if (phase === "completed" && !last) {
			setAwaited((current) => {
				if (!current || current.id !== id) return undefined;
				return current.vanishedAfter !== undefined ? { ...current, vanishedAfter: undefined } : current;
			});
		} else if (phase && phase !== "completed") setAwaited(undefined);
		const endedId = id ?? last?.id;
		if (!endedId || settled.current === endedId) return;
		settled.current = endedId;
		if (last && !last.sameMode && (!phase || phase === "completed")) {
			setAwaited({ ...last, read: false, vanishedAfter: phase ? undefined : reads.started });
		}
		const markRead = () => setAwaited((current) => current?.id === endedId ? { ...current, read: true } : current);
		void ended.current().then(markRead, markRead);
	}, [activeId, activeTarget, id, phase, reads.started, sameMode]);
	const confirmedSource = !phase && awaited?.vanishedAfter !== undefined && reads.applied > awaited.vanishedAfter && screenMode !== awaited.targetMode;
	const arrived = confirmedSource || (awaited !== undefined && awaited.read && awaited.targetMode === screenMode);
	useEffect(() => {
		if (arrived) setAwaited(undefined);
	}, [arrived]);
	const pendingId = awaited && !arrived ? awaited.id : undefined;
	useEffect(() => {
		if (!pendingId) return;
		const timer = setTimeout(() => setStalledId(pendingId), INTERFACE_HANDOFF_WAIT_MS);
		return () => clearTimeout(timer);
	}, [pendingId]);
	return { pending: pendingId !== undefined, stalled: pendingId !== undefined && stalledId === pendingId };
}
