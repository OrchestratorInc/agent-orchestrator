import type { SessionInterfaceTransition } from "../chat/api";

export type InterfaceMode = "chat" | "tui";

export function interfaceModeName(mode: InterfaceMode): string {
	return mode === "tui" ? "Terminal UI" : "Chat";
}

function accountPhaseLabel(phase?: string): string {
	switch (phase) {
		case "draining": return "Waiting for the current turn to finish.";
		case "source_stopping": return "Stopping the agent on its current account.";
		case "source_stopped":
		case "target_starting": return "Resuming the same conversation on the new account.";
		case "activating":
		case "completed": return "The agent is ready on the new account.";
		default: return "Checking that the agent can move to that account.";
	}
}

function isAccountMove(transition: SessionInterfaceTransition | undefined, to?: InterfaceMode): boolean {
	if (!transition?.targetAccountId) return false;
	return transition.sourceMode ? transition.sourceMode === transition.targetMode : transition.targetMode !== to;
}

export function switchCopy(destination: InterfaceMode, transition?: SessionInterfaceTransition) {
	const accountMove = isAccountMove(transition, destination);
	const to = transition?.targetMode ?? destination;
	const phase = transition?.phase;
	return {
		accountMove,
		title: accountMove ? "Switching account" : `Switching to ${to === "tui" ? "Terminal" : "Chat"}`,
		banner: `${accountMove ? "Switching account" : `Switching to ${interfaceModeName(to)}`} · ${switchPhaseShortLabel(phase)}`,
		message: accountMove ? accountPhaseLabel(phase) : switchPhaseLabel(to, phase),
	};
}

/** The banner's phase, while the screen stays readable under it. */
export function switchPhaseShortLabel(phase?: string): string {
	return phase === "draining" ? "finishing current work" : "preparing native handoff";
}

/** The card's phase, from the moment the source interface starts stopping. */
export function switchPhaseLabel(to: InterfaceMode, phase?: string): string {
	const from = to === "tui" ? "Chat" : "terminal";
	const target = to === "tui" ? "the terminal" : "Chat";
	switch (phase) {
		case "draining": return to === "tui" ? "Waiting for the current turn to finish." : "Waiting for the current terminal turn to finish. New messages are queued safely.";
		case "source_stopping": return `Stopping the ${from} controller before ${target} starts.`;
		case "source_stopped": return `${to === "tui" ? "Chat" : "Terminal"} controller stopped. The worktree and native conversation are unchanged.`;
		case "target_starting": return `Resuming the same native conversation in ${target}.`;
		case "activating": return to === "tui" ? "Opening the Terminal UI." : "Opening the Chat interface.";
		case "completed": return `${to === "tui" ? "Terminal UI" : "Chat"} is ready. Opening it now.`;
		default: return `Checking that ${target} can resume this agent's native conversation.`;
	}
}

/** A failed or blocked switch's notice, until it is dismissed. */
export function switchNotice(transition: SessionInterfaceTransition | undefined): { text: string; recovered: boolean } | undefined {
	if (!transition || transition.noticeAcknowledgedAt) return undefined;
	if (transition.phase !== "failed" && transition.phase !== "recovery_required") return undefined;
	const recovered = transition.phase === "recovery_required" && transition.errorCode === "DAEMON_RESTARTED";
	if (transition.errorDetail) return { text: transition.errorDetail, recovered };
	if (recovered) return { text: "Orchestrator restored the session in its last committed interface.", recovered };
	const accountMove = isAccountMove(transition);
	if (transition.phase === "recovery_required") {
		return { text: `The ${accountMove ? "account" : "interface"} switch needs recovery before more work is sent.`, recovered };
	}
	const text = accountMove ? "The switch failed. The agent stays on its previous account."
		: "The interface switch failed; the current interface remains available.";
	return { text, recovered };
}
