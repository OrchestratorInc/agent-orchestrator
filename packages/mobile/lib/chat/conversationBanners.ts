/**
 * Words for the status bars above a conversation, shaped like the desktop's
 * `ChatStatusBanners`: a short headline that says what is wrong, and at most one
 * quiet line of detail. The provider's raw error text is left out — on a phone
 * it was a paragraph that pushed the conversation off screen.
 *
 * Every banner carries a `key` built from what it is reporting. Closing a banner
 * hides that key for the visit; when the underlying state changes — another
 * turn is rolled back — the key changes and the banner comes back, because that
 * is news. Account quota has no banner: the composer's quota chip carries it.
 */
export type BannerCopy = {
	key: string;
	title: string;
	body?: string;
};

export function reauthBanner(reauthRequiredAt: string, command?: string): BannerCopy {
	return {
		key: `reauth:${reauthRequiredAt}`,
		title: "Sign in again to keep going",
		body: command ? `Run “${command}” on the Orchestrator host, then send again.` : "Sign in with the agent's CLI on the Orchestrator host, then send again.",
	};
}

export function threadBanner(status: string | undefined): BannerCopy | undefined {
	if (status === "system_error") {
		return { key: "thread:system_error", title: "The agent's thread hit an internal error", body: "New turns will usually fail. The conversation and worktree are kept." };
	}
	if (status === "closed") {
		return { key: "thread:closed", title: "The agent closed this thread", body: "Orchestrator kept the history, but the agent no longer holds it." };
	}
	return undefined;
}

export function controllerStoppedBanner(terminated: boolean, error?: string, restorable = true): BannerCopy {
	if (terminated && !restorable) return { key: "stopped:unrestorable", title: "This session is terminated" };
	return terminated
		? { key: "stopped:terminated", title: "This session is terminated", body: "Its conversation and worktree are preserved." }
		: { key: `stopped:${error ?? ""}`, title: "The agent is stopped", body: error };
}

export function rolledBackBanner(count: number): BannerCopy | undefined {
	if (count === 0) return undefined;
	return {
		key: `rolledback:${count}`,
		title: count === 1 ? "1 turn was rolled back" : `${count} turns were rolled back`,
		body: `The agent no longer remembers ${count === 1 ? "it" : "them"}.`,
	};
}

export function errorBanner(kind: "load" | "action", message: string): BannerCopy {
	return {
		key: `${kind}:${message}`,
		title: kind === "load" ? "Couldn't refresh the conversation" : "That didn't work",
		body: message,
	};
}
