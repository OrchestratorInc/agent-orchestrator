import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../api/schema";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Button } from "../components/ui/button";
import {
	SessionInterfaceSwitchButton,
	SessionInterfaceSwitchDialog,
	SessionInterfaceTransitionNotice,
	interfaceTransitionOffersHistoryRecovery,
} from "../components/SessionInterfaceSwitch";
import {
	capturePendingFileAttachmentsForSession,
	discardCapturedPendingFileAttachments,
	type PendingFileAttachmentCapture,
} from "./useFileAttachments";
import { useSettings } from "./useSettings";
import { useCloudCp } from "./useCloudCp";
import { useCloudGate } from "./useCloudGate";
import {
	interfaceTransitionHasUnacknowledgedNotice,
	interfaceTransitionIsActive,
	interfaceTransitionNeedsRestart,
	useSessionInterfaceTransition,
	type SessionInterfaceContext,
} from "./useSessionInterfaceTransition";
import {
	chatDraftDiscardWarning,
	flushPendingChatDrafts,
	getChatDraftBoundaries,
	subscribeChatDraftBoundaries,
	type ChatDraftBoundaryKind,
} from "../lib/chat-draft-boundary";
import { parseChatDraftBoundaryKinds } from "../../shared/chat-draft-risk";
import { sessionUiKey } from "../lib/hosts";
import { agentSwitchTarget, useIsCloudSessionCreator } from "./useCloudAgentSwitch";
import type { WorkspaceSession } from "../types/workspace";
import { ComposerErrorNotice } from "../components/chat/AgentSwitchPicker";
import { readCloudTurnSettings, recordCloudTerminalSelection } from "../components/chat/CloudSessionChatSurface";
import type { ConversationWorkState } from "../components/chat/SessionChatSurface";

type Transition = components["schemas"]["SessionInterfaceTransition"];
type Mode = "chat" | "tui";
type HistoryPolicy = "strict" | "provider_history";
type Policy = "drain" | "interrupt";

type DialogScope = {
	owner: string;
	targetMode: Mode;
	historyPolicy?: HistoryPolicy;
	sourceBusy?: boolean;
	sourceWaitingForInput?: boolean;
};
type DraftDecision =
	| { kind: "safe" }
	| { kind: "cancelled" }
	| { kind: "confirmed"; pendingAttachments: PendingFileAttachmentCapture };
type PendingDraftDecision = {
	owner: string;
	forSwitch: boolean;
	promise: Promise<DraftDecision>;
	resolve: (decision: DraftDecision) => void;
};
type ChatLeaveLock = {
	owner: string;
	sessionId: string;
	requestId: number;
	previousTransitionId?: string;
	targetMode: "tui";
	policy: Policy;
	transitionId?: string;
	pendingAttachments?: PendingFileAttachmentCapture;
	needsReconciliation?: boolean;
};

function chatLeaveTransitionMatches(lock: ChatLeaveLock, transition: Transition | undefined): transition is Transition {
	return Boolean(
		transition &&
			transition.id !== lock.previousTransitionId &&
			transition.sessionId === lock.sessionId &&
			transition.sourceMode === "chat" &&
			transition.targetMode === lock.targetMode &&
			transition.policy === lock.policy,
	);
}

/** The admission, draft, and settlement boundaries shared by local, remote, and Cloud sessions. */
export function useSessionInterfaceSwitch(sessionId: string, session: WorkspaceSession | undefined, context?: SessionInterfaceContext) {
	const { t } = useTranslation();
	const hostId = typeof context === "string" ? context : undefined;
	const cloud = context && typeof context === "object" ? context : undefined;
	const isCloud = Boolean(cloud);
	const { client: cloudCpClient } = useCloudCp(isCloud);
	const { cloudEnabled } = useCloudGate(isCloud);
	const cloudCreator = useIsCloudSessionCreator(isCloud ? session : undefined);
	const owner = sessionUiKey(sessionId, hostId);
	const currentOwnerRef = useRef(owner);
	useEffect(() => {
		currentOwnerRef.current = owner;
		return () => { currentOwnerRef.current = ""; };
	}, [owner]);
	const interfaceSwitch = useSessionInterfaceTransition(isCloud ? sessionId : session?.id, context, session?.mode);
	const [dialogScope, setDialogScope] = useState<DialogScope>();
	const [conversationWork, setConversationWork] = useState<ConversationWorkState & { owner?: string }>({
		controllerBusy: false,
		hasRunningTurn: false,
		queuedTurnCount: 0,
	});
	const onConversationWorkChange = useCallback((next: ConversationWorkState) => {
		setConversationWork((current) =>
			current.owner === owner &&
			current.controllerBusy === next.controllerBusy &&
			current.hasRunningTurn === next.hasRunningTurn &&
			current.queuedTurnCount === next.queuedTurnCount
				? current
				: { owner, ...next },
		);
	}, [owner]);

	const [confirmedDraftDiscard, setConfirmedDraftDiscard] = useState<{
		owner: string;
		transitionId: string;
		pendingAttachments: PendingFileAttachmentCapture;
	}>();
	const [switchIntent, setSwitchIntent] = useState<{ owner: string; target: Mode }>();
	const [chatLeaveLock, setChatLeaveLock] = useState<ChatLeaveLock>();
	const chatLeaveRequestIdRef = useRef(0);
	const pendingDraftDecisionRef = useRef<PendingDraftDecision | undefined>(undefined);
	const [draftConfirmation, setDraftConfirmation] = useState<{
		owner: string;
		boundaries: readonly ChatDraftBoundaryKind[];
	}>();
	const draftBoundaries = useSyncExternalStore(
		subscribeChatDraftBoundaries,
		() => getChatDraftBoundaries(owner),
		() => getChatDraftBoundaries(owner),
	);
	// `also` adds risks the leave takes with it from elsewhere, such as other
	// sessions' chats shown in this view's split panes.
	const confirmUnsafeDraftLeave = useCallback((
		also: readonly ChatDraftBoundaryKind[] = [],
		forSwitch = false,
	): Promise<DraftDecision> => {
		flushPendingChatDrafts();
		const own = getChatDraftBoundaries(owner);
		const active = also.length > 0 ? (parseChatDraftBoundaryKinds([...own, ...also]) ?? own) : own;
		if (active.length === 0) return Promise.resolve({ kind: "safe" });
		const pending = pendingDraftDecisionRef.current;
		if (pending?.owner === owner) return pending.promise;
		if (pending) pending.resolve({ kind: "cancelled" });
		let resolve!: (decision: DraftDecision) => void;
		const promise = new Promise<DraftDecision>((settle) => { resolve = settle; });
		pendingDraftDecisionRef.current = { owner, promise, resolve, forSwitch };
		setDraftConfirmation({ owner, boundaries: [...active] });
		return promise;
	}, [owner]);
	const settleUnsafeDraftLeave = useCallback((confirmed: boolean) => {
		const pending = pendingDraftDecisionRef.current;
		if (!pending) return;
		pendingDraftDecisionRef.current = undefined;
		setDraftConfirmation((current) => current?.owner === pending.owner ? undefined : current);
		pending.resolve(confirmed
			? { kind: "confirmed", pendingAttachments: capturePendingFileAttachmentsForSession(pending.owner) }
			: { kind: "cancelled" });
	}, []);
	useEffect(() => () => {
		const pending = pendingDraftDecisionRef.current;
		if (pending?.owner !== owner) return;
		pendingDraftDecisionRef.current = undefined;
		pending.resolve({ kind: "cancelled" });
	}, [owner]);
	useEffect(() => setConfirmedDraftDiscard(undefined), [owner]);

	useEffect(() => {
		if (!chatLeaveLock) return;
		if (chatLeaveLock.owner !== owner) {
			setChatLeaveLock((current) => current?.requestId === chatLeaveLock.requestId ? undefined : current);
			return;
		}
		const transition = interfaceSwitch.transition;
		if (!chatLeaveLock.transitionId) {
			if (chatLeaveTransitionMatches(chatLeaveLock, transition)) {
				setChatLeaveLock((current) => current?.requestId === chatLeaveLock.requestId
					? { ...current, transitionId: transition.id, needsReconciliation: false }
					: current);
			}
			return;
		}
		if (chatLeaveLock.pendingAttachments) {
			setConfirmedDraftDiscard({
				owner,
				transitionId: chatLeaveLock.transitionId,
				pendingAttachments: chatLeaveLock.pendingAttachments,
			});
			setChatLeaveLock((current) => current?.requestId === chatLeaveLock.requestId
				? { ...current, pendingAttachments: undefined }
				: current);
		}
		if (session?.mode !== "chat") {
			setChatLeaveLock((current) => current?.requestId === chatLeaveLock.requestId ? undefined : current);
			return;
		}
		if (!transition || transition.id !== chatLeaveLock.transitionId) return;
		if (transition.phase === "failed" || transition.phase === "cancelled" || transition.phase === "recovery_required") {
			setChatLeaveLock((current) => current?.requestId === chatLeaveLock.requestId ? undefined : current);
		}
	}, [chatLeaveLock, interfaceSwitch.transition, owner, session?.mode]);
	useEffect(() => {
		if (!chatLeaveLock?.needsReconciliation || chatLeaveLock.transitionId || chatLeaveLock.owner !== owner) return;
		let active = true;
		let retryTimer: number | undefined;
		const reconcile = async () => {
			try {
				const status = await interfaceSwitch.refreshStatus();
				if (!active) return;
				setChatLeaveLock((current) => {
					if (current?.requestId !== chatLeaveLock.requestId) return current;
					return chatLeaveTransitionMatches(current, status?.transition)
						? { ...current, transitionId: status.transition.id, needsReconciliation: false }
						: undefined;
				});
			} catch {
				if (active) retryTimer = window.setTimeout(() => void reconcile(), 1_000);
			}
		};
		void reconcile();
		return () => {
			active = false;
			if (retryTimer !== undefined) window.clearTimeout(retryTimer);
		};
	}, [chatLeaveLock, interfaceSwitch.refreshStatus, owner]);
	useEffect(() => {
		if (!confirmedDraftDiscard || confirmedDraftDiscard.owner !== owner) return;
		const transition = interfaceSwitch.transition;
		if (!transition || transition.id !== confirmedDraftDiscard.transitionId) return;
		switch (transition.phase) {
			case "completed":
				discardCapturedPendingFileAttachments(confirmedDraftDiscard.pendingAttachments);
				setConfirmedDraftDiscard(undefined);
				break;
			case "failed":
			case "cancelled":
			case "recovery_required":
				setConfirmedDraftDiscard(undefined);
				break;
			case "activating":
			case "draining":
			case "preflighting":
			case "requested":
			case "source_stopped":
			case "source_stopping":
			case "target_starting":
				break;
		}
	}, [confirmedDraftDiscard, interfaceSwitch.transition, owner]);

	const activeTransition = interfaceTransitionIsActive(interfaceSwitch.transition);
	// A handoff that was already finished when this view opened is history, not a
	// switch in progress; only one seen running (or started here) may settle. This
	// keeps plain navigation from replaying the switch animations.
	const liveTransitions = useRef(new Map<string, boolean>());
	const liveKey = interfaceSwitch.transition?.id ? `${owner}:${interfaceSwitch.transition.id}` : "";
	if (liveKey && !liveTransitions.current.has(liveKey)) {
		liveTransitions.current.set(liveKey, activeTransition || interfaceSwitch.starting);
	}
	const settling = Boolean(liveKey && liveTransitions.current.get(liveKey) && interfaceSwitch.settling);
	const cloudDrainWaiting = Boolean(isCloud && (
		(interfaceSwitch.starting && interfaceSwitch.startingPolicy === "drain") ||
		(interfaceSwitch.transition?.policy === "drain" &&
			["requested", "preflighting", "draining"].includes(interfaceSwitch.transition.phase))
	));
	// An agent switch keeps the interface: the agent it switches to, while it
	// runs. Chat keeps its conversation on screen with the "Switching" line, as a
	// local switch does; the terminal is covered while the worker restarts on
	// the new agent.
	const agentSwitchTo = activeTransition || interfaceSwitch.settling ? agentSwitchTarget(interfaceSwitch.transition) : undefined;
	// An account move keeps the mode and the agent: the conversation or terminal
	// stays on screen with its status in the header, as a local move does.
	const accountMove = Boolean(interfaceSwitch.transition?.targetAccountId || interfaceSwitch.status?.endedAccountMove);
	const accountMoveOwnsHandoff = accountMove && !interfaceSwitch.starting && (activeTransition || interfaceSwitch.settling);
	const awaitingCloudMode = isCloud && interfaceSwitch.transition?.phase === "completed" &&
		session?.mode !== interfaceSwitch.transition.targetMode;
	const cloudLoader = Boolean(isCloud && !cloudDrainWaiting && !accountMoveOwnsHandoff && !(agentSwitchTo && session?.mode === "chat") && (
		interfaceSwitch.starting || activeTransition || interfaceSwitch.settling || awaitingCloudMode
	));
	// A local switch shows its destination the moment it is requested; the daemon
	// finishes the handoff behind it. Only a running turn that has to drain keeps
	// the old surface (and its cancel action), and a failed switch falls back to
	// the committed mode.
	const reportedWork = conversationWork.owner === owner ? conversationWork : undefined;
	const sourceBusy = Boolean(session && (
		session.status === "working" || session.status === "needs_input" ||
		session.activity?.state === "active" || session.activity?.state === "waiting_input" ||
		session.activity?.state === "blocked" ||
		(session.mode === "chat" && reportedWork && (
			reportedWork.controllerBusy || reportedWork.hasRunningTurn || reportedWork.queuedTurnCount > 0
		))
	));
	const localDrainWaiting = sourceBusy && Boolean(
		(interfaceSwitch.starting && interfaceSwitch.startingPolicy === "drain") ||
		(interfaceSwitch.transition?.policy === "drain" &&
			["requested", "preflighting", "draining"].includes(interfaceSwitch.transition.phase)),
	);
	const pendingTarget = switchIntent?.owner === owner ? switchIntent.target : undefined;
	// An account move keeps the mode. It is not an arrival: the conversation or
	// terminal on screen stays while the agent restarts under the new account.
	const accountMoveTarget = activeTransition || settling ? interfaceSwitch.transition?.targetAccountId || undefined : undefined;
	const accountMoveQueues = Boolean(accountMoveTarget) &&
		["source_stopped", "target_starting", "activating", "completed"].includes(interfaceSwitch.transition?.phase ?? "");
	const optimisticTarget = isCloud || localDrainWaiting || accountMoveTarget || interfaceTransitionNeedsRestart(interfaceSwitch.transition)
		? undefined
		: pendingTarget ?? (interfaceSwitch.starting
			? interfaceSwitch.startingTarget
			: activeTransition || (settling && interfaceSwitch.transition?.phase === "completed")
				? interfaceSwitch.transition?.targetMode
				: undefined);
	const hasNotice = interfaceTransitionHasUnacknowledgedNotice(interfaceSwitch.transition) &&
		!(isCloud && session?.mode === "tui" &&
			interfaceSwitch.transition?.errorCode === "SOURCE_DRAIN_FAILED" &&
			interfaceSwitch.transition.targetMode === "chat");
	// The notice above is hidden for a Cloud terminal-to-Chat drain because the
	// next switch from an idle terminal stops it directly. A drain the user
	// watched in this view must still say why its wait ended without a switch.
	const cloudDrainUnconfirmed = Boolean(isCloud && liveKey && liveTransitions.current.get(liveKey) &&
		interfaceSwitch.transition && !interfaceSwitch.transition.noticeAcknowledgedAt &&
		interfaceSwitch.transition.phase === "failed" && interfaceSwitch.transition.policy === "drain" &&
		interfaceSwitch.transition.sourceMode === "tui" && interfaceSwitch.transition.targetMode === "chat" &&
		(interfaceSwitch.transition.errorCode === "SOURCE_DRAIN_FAILED" ||
			interfaceSwitch.transition.errorDetail?.startsWith("source controller activity cannot be verified;")));
	const historyRecoveryNotice = hasNotice && interfaceTransitionOffersHistoryRecovery(interfaceSwitch.transition);
	const restartRequiredNotice = interfaceTransitionNeedsRestart(interfaceSwitch.transition);
	const chatLeaveLocked = Boolean(chatLeaveLock?.owner === owner && session?.mode === "chat");
	const controllerTransitioning = Boolean(optimisticTarget === "chat" || session?.mode === "chat" && (
		(chatLeaveLocked && !cloudDrainWaiting) || (interfaceSwitch.starting && !cloudDrainWaiting) ||
		(interfaceSwitch.transition?.targetMode === "tui" &&
			((activeTransition && !cloudDrainWaiting) || interfaceSwitch.transition.phase === "completed")) ||
		(interfaceSwitch.transition?.targetMode === "chat" &&
			(activeTransition || settling))
	));
	// A rollback supersedes an older workspace row, but a later switch on
	// another client can supersede the failure. Both timestamps come from Cloud.
	const failed = interfaceSwitch.transition?.phase === "failed" ? interfaceSwitch.transition : undefined;
	const awaitingRollback = Boolean(isCloud && failed && session && session.mode !== failed.sourceMode &&
		Date.parse(session.updatedAt) < Date.parse(failed.completedAt || failed.updatedAt));
	const renderedMode = optimisticTarget ?? (failed && (!isCloud || awaitingRollback) ? failed.sourceMode : session?.mode);
	const oppositeMode = (awaitingRollback ? renderedMode : session?.mode) === "chat" ? "tui" : "chat";
	const target = activeTransition || awaitingCloudMode
		? interfaceSwitch.transition?.targetMode ?? oppositeMode
		: isCloud && session?.mode ? oppositeMode : interfaceSwitch.status?.targetMode ?? oppositeMode;
	const newWorkDisabled = Boolean(session?.mode === "chat" && (
		(interfaceSwitch.starting && target === "tui") ||
		(interfaceSwitch.transition?.targetMode === "tui" && (activeTransition || settling))
	));
	const cloudSwitchBlocked = isCloud && (activeTransition || awaitingCloudMode || awaitingRollback || interfaceSwitch.transition?.phase === "recovery_required");
	const dialogOpen = Boolean(!cloudSwitchBlocked && dialogScope && session && dialogScope.owner === owner && dialogScope.targetMode === target);
	// A policy choice or draft confirmation can outlive the status it opened on.
	const cloudSwitchBlockedRef = useRef(cloudSwitchBlocked);
	useEffect(() => {
		cloudSwitchBlockedRef.current = cloudSwitchBlocked;
		setDialogScope(undefined);
		if (cloudSwitchBlocked && pendingDraftDecisionRef.current?.forSwitch) settleUnsafeDraftLeave(false);
	}, [cloudSwitchBlocked, owner, settleUnsafeDraftLeave, target]);
	const selectedWork = conversationWork.owner === owner ? conversationWork : undefined;
	const chatToTerminalNeedsPolicy = Boolean(session?.mode === "chat" && target === "tui" && (
		!selectedWork || selectedWork.controllerBusy || selectedWork.hasRunningTurn || selectedWork.queuedTurnCount
	));
	const busy = Boolean(session && (
		session.status === "working" || session.status === "needs_input" ||
		session.activity?.state === "active" || session.activity?.state === "waiting_input" ||
		session.activity?.state === "blocked" || chatToTerminalNeedsPolicy
	));
	const waitingForInput = Boolean(session && (
		session.status === "needs_input" || session.activity?.state === "waiting_input" ||
		session.activity?.state === "blocked"
	));
	const chatToTerminal = session?.mode === "chat" && target === "tui";
	const cloudTerminalToChat = isCloud && session?.mode === "tui" && target === "chat";
	const cloudOrgId = session?.cloud?.orgId;
	useEffect(() => {
		if (session?.mode === "tui" && cloudOrgId) recordCloudTerminalSelection(cloudOrgId, session.id, session.provider);
	}, [cloudOrgId, session?.id, session?.mode, session?.provider]);
	const begin = useCallback(async (
		policy: Policy,
		targetMode: Mode,
		scope?: DialogScope,
		historyPolicy: HistoryPolicy = "strict",
	) => {
		const decision = chatToTerminal && getChatDraftBoundaries(owner).length > 0
			? await confirmUnsafeDraftLeave([], true)
			: ({ kind: "safe" } satisfies DraftDecision);
		if (decision.kind === "cancelled" || cloudSwitchBlockedRef.current) return;
		// The destination shows on the click itself, not once the daemon answers.
		if (!isCloud && !(policy === "drain" && sourceBusy)) setSwitchIntent({ owner, target: targetMode });
		const requestId = chatToTerminal ? (chatLeaveRequestIdRef.current += 1) : undefined;
		if (requestId !== undefined) setChatLeaveLock({
			owner,
			sessionId,
			requestId,
			previousTransitionId: interfaceSwitch.transition?.id,
			targetMode: "tui",
			policy,
			pendingAttachments: decision.kind === "confirmed" ? decision.pendingAttachments : undefined,
		});
		try {
			const selected = chatToTerminal && session?.cloud
				? readCloudTurnSettings(`cloud-chat-settings:${session.cloud.orgId}:${session.id}:${session.provider}`)
				: undefined;
			const response = await interfaceSwitch.start({
				targetMode, policy, historyPolicy,
				...(selected?.model ? { model: selected.model } : {}),
				...(selected?.reasoningEffort ? { reasoningEffort: selected.reasoningEffort } : {}),
			});
			if (!response?.transition) setSwitchIntent((current) => current?.owner === owner ? undefined : current);
			if (requestId !== undefined) setChatLeaveLock((current) =>
				current?.requestId === requestId && response?.transition?.id
					? { ...current, transitionId: response.transition.id, needsReconciliation: false }
					: current?.requestId === requestId ? { ...current, needsReconciliation: true } : current);
			if (scope) setDialogScope((current) => current === scope ? undefined : current);
		} catch {
			setSwitchIntent((current) => current?.owner === owner ? undefined : current);
			if (requestId !== undefined) setChatLeaveLock((current) =>
				current?.requestId === requestId ? { ...current, needsReconciliation: true } : current);
		}
	}, [chatToTerminal, confirmUnsafeDraftLeave, interfaceSwitch, isCloud, owner, session, sessionId, sourceBusy]);
	// The click-time intent hands over to the real transition once the committed
	// mode catches up, or is dropped when the switch fails or the session changes.
	useEffect(() => {
		if (!switchIntent) return;
		const phase = interfaceSwitch.transition?.phase;
		if (switchIntent.owner !== owner || session?.mode === switchIntent.target ||
			phase === "failed" || phase === "cancelled" || phase === "recovery_required") {
			setSwitchIntent(undefined);
		}
	}, [interfaceSwitch.transition?.phase, owner, session?.mode, switchIntent]);
	const request = useCallback(() => {
		interfaceSwitch.resetStartError();
		if (session?.provider === "hermes") {
			setDialogScope({ owner, targetMode: target });
			return;
		}
		if (cloudTerminalToChat && !busy && session?.cloud) {
			// The Cloud list can lag terminal input. Confirm the current activity
			// before stopping a controller without asking the user first.
			void cloudCpClient.getSession(session.cloud.orgId, session.id).then(({ session: latest }) => {
				if (currentOwnerRef.current !== owner) return;
				if (["active", "waiting_input", "blocked"].includes(latest.activityState) ||
					latest.status === "working" || latest.status === "needs_input") {
					setDialogScope({
						owner, targetMode: target, sourceBusy: true,
						sourceWaitingForInput: latest.activityState === "waiting_input" ||
							latest.activityState === "blocked" || latest.status === "needs_input",
					});
					return;
				}
				void begin("interrupt", target);
			}).catch(() => {
				if (currentOwnerRef.current === owner) setDialogScope({ owner, targetMode: target });
			});
			return;
		}
		if (!busy) {
			void begin(cloudTerminalToChat ? "interrupt" : "drain", target);
			return;
		}
		if (session) setDialogScope({ owner, targetMode: target });
	}, [begin, busy, cloudCpClient, cloudTerminalToChat, interfaceSwitch, owner, session, target]);
	const choosePolicy = useCallback((policy: Policy) => {
		if (!session || !dialogScope || dialogScope.owner !== owner || dialogScope.targetMode !== target) {
			setDialogScope(undefined);
			return;
		}
		void begin(policy, dialogScope.targetMode, dialogScope, dialogScope.historyPolicy);
	}, [begin, dialogScope, owner, session, target]);
	const retry = useCallback((historyPolicy: HistoryPolicy) => {
		const failed = interfaceSwitch.transition;
		if (!session || !failed || failed.sessionId !== session.id || failed.targetMode !== target) return;
		interfaceSwitch.resetStartError();
		if (!busy) {
			void begin(cloudTerminalToChat ? "interrupt" : "drain", failed.targetMode, undefined, historyPolicy);
			return;
		}
		setDialogScope({ owner, targetMode: failed.targetMode, historyPolicy });
	}, [begin, busy, cloudTerminalToChat, interfaceSwitch, owner, session, target]);

	const { settings } = useSettings(hostId, !isCloud);
	const chatHarnesses = settings?.chatHarnesses ?? [];
	// A V2 orchestrator runs in Chat only, so it has no switch to offer; its workers switch like any session.
	const unsupported = interfaceSwitch.status?.reasonCode === "CHAT_UNSUPPORTED" ||
		interfaceSwitch.status?.reasonCode === "ORCHESTRATOR_CHAT_ONLY" ||
		(!isCloud && target === "chat" && session !== undefined && chatHarnesses.length > 0 && !chatHarnesses.includes(session.provider));
	const blockedReason = interfaceSwitch.status?.reasonCode === "INTERFACE_HANDOFF_UNSUPPORTED"
		? t("session.interfaceHandoffUnsupported", {
			defaultValue: "This agent can't switch a running terminal session to chat. Start a new chat session instead.",
		})
		: undefined;
	// Switching a cloud session's interface is its workspace's: a guest of a
	// shared session is always refused, so it isn't offered.
	const showAction = Boolean(!unsupported && (isCloud
		? cloudEnabled && sessionId && session?.cloud?.shared !== true
		: interfaceSwitch.status || interfaceSwitch.isLoading || interfaceSwitch.statusError));
	const disabledReason = interfaceSwitch.isLoading
		? "Checking whether this agent can switch interfaces…"
		: blockedReason || interfaceSwitch.status?.reason || interfaceSwitch.statusError;
	// Keep startup Retry available while Cloud recovers the first switch.
	const switchBusy = interfaceSwitch.starting || activeTransition || chatLeaveLocked || cloudSwitchBlocked;
	// While a switch runs, the control is its status, with cancel on hover. Only
	// a Cloud session's creator may cancel its agent switch or its move to
	// another account, both of which run on the creator's logins; anyone else
	// sees the switch's progress without a cancel.
	const showStatus = cloudDrainWaiting || ((!isCloud || accountMove) && activeTransition);
	const cancelRefused = isCloud && !cloudCreator &&
		Boolean(agentSwitchTarget(interfaceSwitch.transition) || interfaceSwitch.transition?.targetAccountId);
	// A running account move shows its progress to everyone who sees the session,
	// as a local one does, including a guest who may not start a switch. Starting
	// one is still offered only by showAction, and cancel only to the creator.
	const accountMoveProgress = Boolean(isCloud && cloudEnabled && accountMove && activeTransition);
	const switchControl = session && (showAction || accountMoveProgress) ? <span className="group inline-flex shrink-0"><SessionInterfaceSwitchButton
		target={target}
		mayStartFresh={session.provider === "hermes"}
		supported={showStatus || (Boolean(interfaceSwitch.status?.supported) && (isCloud || !chatLeaveLocked))}
		disabledReason={disabledReason}
		pending={switchBusy}
		transition={showStatus ? interfaceSwitch.transition : undefined}
		cancelling={interfaceSwitch.cancelling}
		cancelError={interfaceSwitch.cancelError}
		onClick={request}
		onCancel={cancelRefused ? undefined : () => { void interfaceSwitch.cancel().catch(() => {}); }}
	/></span> : null;
	const startError = dialogOpen || historyRecoveryNotice || restartRequiredNotice ? undefined : interfaceSwitch.startError;
	// A local chat shows this above its message box instead.
	const startErrorInComposer = session?.mode === "chat" && !isCloud;
	const notice = <>
		{startError && !startErrorInComposer ? <div
			role="alert"
			className="absolute left-1/2 top-3 z-20 flex w-[min(34rem,calc(100%-1.5rem))] -translate-x-1/2 items-start gap-3 rounded-lg border border-destructive/40 bg-popover px-3 py-2.5 text-xs shadow-md"
		>
			<div className="min-w-0 flex-1">
				<p className="font-medium">{t("session.interfaceSwitchFailed")}</p>
				<p className="mt-1 break-words text-muted-foreground">{startError}</p>
			</div>
			<Button type="button" aria-label={t("session.dismissInterfaceSwitchError")} className="px-1" onClick={interfaceSwitch.resetStartError} size="xs" variant="quiet">{t("session.dismissInterfaceSwitchNotice")}</Button>
		</div> : null}
		{cloudDrainUnconfirmed && !hasNotice && !interfaceSwitch.startError ? <div
			role="alert"
			className="absolute left-1/2 top-3 z-20 flex w-[min(34rem,calc(100%-1.5rem))] -translate-x-1/2 items-start gap-3 rounded-lg border border-warning/30 bg-popover px-3 py-2.5 text-xs shadow-md"
		>
			<div className="min-w-0 flex-1">
				<p className="font-medium">{t("session.interfaceSwitchDrainUnconfirmedTitle")}</p>
				<p className="mt-1 break-words text-muted-foreground">{t("session.interfaceSwitchDrainUnconfirmed")}</p>
			</div>
			<Button
				type="button"
				aria-label={t("session.dismissInterfaceSwitchError")}
				className="px-1"
				size="xs"
				variant="quiet"
				disabled={interfaceSwitch.acknowledgingNotice}
				onClick={() => {
					const transitionId = interfaceSwitch.transition?.id;
					if (transitionId) void interfaceSwitch.acknowledgeNotice(transitionId).catch(() => {});
				}}
			>{t("session.dismissInterfaceSwitchNotice")}</Button>
		</div> : null}
		{(!interfaceSwitch.startError || historyRecoveryNotice || restartRequiredNotice) && hasNotice ? <SessionInterfaceTransitionNotice
			transition={interfaceSwitch.transition}
			dismissing={interfaceSwitch.acknowledgingNotice}
			dismissError={interfaceSwitch.acknowledgeNoticeError}
			onDismiss={() => {
				const transitionId = interfaceSwitch.transition?.id;
				if (transitionId) void interfaceSwitch.acknowledgeNotice(transitionId).catch(() => {});
			}}
			onSwitchWithInterrupt={() => {
				interfaceSwitch.resetStartError();
				const targetMode = interfaceSwitch.transition?.targetMode;
				if (targetMode) void begin("interrupt", targetMode);
			}}
			interrupting={interfaceSwitch.starting}
			onRetry={() => retry("strict")}
			onUseProviderHistory={() => retry("provider_history")}
			recoveryError={interfaceSwitch.startError}
			retrying={interfaceSwitch.starting}
		/> : null}
	</>;
	const dialogs = <>
		<SessionInterfaceSwitchDialog
			open={dialogOpen}
			target={dialogScope?.targetMode ?? target}
			mayStartFresh={session?.provider === "hermes"}
			requireExplicitTerminalStop={cloudTerminalToChat && !(busy || dialogScope?.sourceBusy)}
			waitingForInput={waitingForInput || dialogScope?.sourceWaitingForInput}
			busy={interfaceSwitch.starting}
			error={interfaceSwitch.startError}
			onOpenChange={(open) => { if (!open) setDialogScope(undefined); }}
			onChoose={choosePolicy}
		/>
		<ConfirmDialog
			open={draftConfirmation?.owner === owner}
			title={t("chat.draftDiscard.title")}
			description={<p className="whitespace-pre-line">{chatDraftDiscardWarning(draftConfirmation?.boundaries ?? [])}</p>}
			confirmLabel={t("chat.draftDiscard.leave")}
			destructive
			onConfirm={() => settleUnsafeDraftLeave(true)}
			onOpenChange={(open) => { if (!open) settleUnsafeDraftLeave(false); }}
		/>
	</>;

	return {
		accountMoveQueues,
		accountMoveTarget,
		activeTransition,
		agentSwitchTo,
		agentInputDisabled: Boolean((interfaceSwitch.starting || activeTransition) && !cloudDrainWaiting && session?.mode === "tui"),
		cloudLoader,
		confirmUnsafeDraftLeave,
		controllerTransitioning,
		dialogs,
		draftBoundaries,
		newWorkDisabled,
		notice,
		onConversationWorkChange,
		switchControl,
		// A switch is being requested, reconciled or running, so its control shows its progress.
		switchPending: Boolean(switchControl && (interfaceSwitch.starting || showStatus || chatLeaveLocked)),
		// For a menu: the same switch as a plain action, absent while one is running.
		switchAction: session && showAction && !showStatus ? {
			disabled: !(Boolean(interfaceSwitch.status?.supported) && (isCloud || !chatLeaveLocked)) || switchBusy,
			reason: disabledReason,
			run: request,
		} : undefined,
		switchErrorNotice: startErrorInComposer && startError ? <ComposerErrorNotice
			title={t("session.interfaceSwitchFailed")}
			message={startError}
			dismissLabel={t("session.dismissInterfaceSwitchError")}
			onDismiss={interfaceSwitch.resetStartError}
		/> : undefined,
		optimisticTarget,
		renderedMode,
		target,
		unsupported,
	};
}
