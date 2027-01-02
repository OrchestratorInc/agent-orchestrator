import type { TFunction } from "i18next";
import type { RemoteHost } from "../hooks/useRemoteHosts";

/**
 * A connect that fails at once (a dead tunnel answers in tens of
 * milliseconds) would flip a control back before it ever painted
 * "Connecting…", so a Retry the user clicked shows it for at least this long.
 */
export const RETRY_FEEDBACK_MS = 700;

/** connecting: not connected since the app started. reconnecting: it was. unreachable: checks kept failing. unlinked: signed out of this account. failed: refused for another reason. */
export type HostConnectionState = "connected" | "connecting" | "reconnecting" | "unreachable" | "unauthorized" | "unlinked" | "incompatible" | "localNotReady" | "failed";

export function hostConnectionState(host: RemoteHost | undefined, listSettled: boolean): HostConnectionState {
	if (!host) return listSettled ? "failed" : "connecting";
	if (host.status === "connected") return host.missedCheck ? "reconnecting" : "connected";
	if (host.unlinked) return "unlinked";
	if (host.failureReason) return host.failureReason;
	if (host.localNotReady) return "localNotReady";
	if (host.error) return "failed";
	if (host.cantReach) return "unreachable";
	return host.wasConnected ? "reconnecting" : "connecting";
}

/** Still being tried and expected back: shown calmly, without a warning. */
export function isHostPending(state: HostConnectionState): boolean {
	return state === "connecting" || state === "reconnecting" || state === "localNotReady";
}

/** Without a label, a short status to show beside the host's own name. */
export function hostStatusText(state: HostConnectionState, label: string, t: TFunction): string {
	switch (state) {
		case "connecting": return label ? t("remote.connecting", { label }) : t("remote.connectingUnnamed");
		case "reconnecting": return label ? t("remote.reconnecting", { label }) : t("remote.reconnectingUnnamed");
		case "unreachable": return label ? t("remote.cantReach", { label }) : t("remote.cantReachUnnamed");
		case "unauthorized": return t("remote.passwordRejected");
		case "unlinked": return t("remote.signedOut");
		case "incompatible": return t("remote.updateAO");
		case "localNotReady": return label ? t("remote.localNotReady") : t("remote.connectingUnnamed");
		case "failed": return t("remote.notConnected");
		case "connected": return "";
	}
}

/** Why a host is not connected, in words the UI can show. */
export function offlineReason(host: Pick<RemoteHost, "failureReason" | "unlinked" | "unreachable" | "missedCheck" | "error" | "localNotReady"> | undefined, t: TFunction): string {
	if (host?.unlinked) return t("remote.hostUnlinked");
	if (host?.failureReason === "unauthorized") return t("remote.hostUnauthorized");
	if (host?.failureReason === "incompatible") return t("remote.hostIncompatible");
	if (host?.localNotReady) return t("remote.localNotReadyDetail");
	if (host?.unreachable || host?.missedCheck) return t("remote.notAnswering");
	if (host?.error) return host.error;
	return t("remote.hostOffline");
}

/**
 * Runs a retry and resolves once it settled and the feedback time passed. A
 * retry that throws or rejects still resolves: the host's state says the rest.
 */
export async function retryWithFeedback(onRetry: () => Promise<void> | void): Promise<void> {
	let pending: Promise<unknown>;
	try {
		pending = Promise.resolve(onRetry());
	} catch (error) {
		pending = Promise.reject(error);
	}
	await Promise.all([pending.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, RETRY_FEEDBACK_MS))]);
}
