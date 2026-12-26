import type { TFunction } from "i18next";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { isWebApp } from "./web-app";

/**
 * A connect that fails at once (a dead tunnel answers in tens of
 * milliseconds) would flip a control back before it ever painted
 * "Connecting…", so a Retry the user clicked shows it for at least this long.
 */
export const RETRY_FEEDBACK_MS = 700;

/** Why an offline host could not be reached, in words the UI can show. */
export function offlineReason(host: Pick<RemoteHost, "failureReason" | "unreachable" | "missedCheck" | "error"> | undefined, t: TFunction): string {
	if (isWebApp && host?.failureReason === "unauthorized") return t("webApp.machineRefused");
	if (host?.failureReason === "unauthorized") return t("remote.hostUnauthorized");
	if (host?.failureReason === "incompatible") return t("remote.hostIncompatible");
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
