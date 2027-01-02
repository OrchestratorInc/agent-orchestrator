import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { fetchMobileStatus, heldByAnotherAccount, tailnetUrl, tunnelUrl } from "../components/settings/ConnectMobileContent";
import { AccountHostSyncError } from "../lib/account-remote-hosts";
import { apiClient } from "../lib/api-client";
import { isDevelopmentBuild } from "../lib/build-channel";
import { useCloudSession } from "../lib/cloud-session";
import { linkThisComputer } from "../lib/link-this-computer";
import { mobileStatusQueryKey } from "../lib/mobile-status-key";
import { useSettings } from "./useSettings";

const LINK_RETRY_INIT_MS = 30_000;
const LINK_RETRY_MAX_MS = 300_000;
const LINK_MAX_RETRIES = 5;

function extractErrorInfo(cause: unknown): {
	status?: number;
	error?: string;
} {
	let current: unknown = cause;
	let status: number | undefined;
	let error: string | undefined;

	for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
		if ("status" in current && typeof (current as { status: unknown }).status === "number") {
			status ??= (current as { status: number }).status;
		}
		if ("error" in current && typeof (current as { error: unknown }).error === "string") {
			error ??= (current as { error: string }).error;
		}
		if ("cause" in current && current.cause) {
			current = current.cause;
		} else {
			break;
		}
	}

	return { status, error };
}

export function isRetryableLinkError(cause: unknown): boolean {
	const { status, error } = extractErrorInfo(cause);
	if (status !== undefined) {
		return status === 409 || status === 429 || status >= 500;
	}
	if (
		error === "forbidden" ||
		error === "unauthorized" ||
		error === "bad_request" ||
		error === "not_found" ||
		error === "not_implemented" ||
		error === "method_not_allowed"
	) {
		return false;
	}
	return true;
}

/**
 * Links this computer to the account once the desktop is signed in, when
 * Connect Mobile already serves it remotely and no account holds it yet.
 * Connect Mobile turned on while signed in links it the same way, so signing
 * in afterwards needs no second step. The computer then moves to its fixed
 * address by itself. A computer an account holds is left alone, so signing in
 * to another account does not take it from the first, and one its account
 * removed on another device is not listed again; Allow access moves it. The
 * exception is a computer this account still lists while another account holds
 * it: signing in to another account and back otherwise leaves this account's
 * devices with a token the computer refuses. Signing in takes it back under
 * that listing, as it saves one whose token AO Cloud refuses because no
 * listing holds it. Signing out unlinks this computer but leaves the account's
 * listing, so signing back in links it again under that listing. Behind
 * Tailscale only, just a listed computer is linked; a first link stays with
 * Allow access.
 *
 * Retries with exponential backoff (30s→300s, 5 retries) while waiting for the
 * daemon, remote access, or the public tunnel to become ready, stopping early
 * on permanent errors and exhausting retries until the next sign-in or app
 * restart. Remote access enabled outside Connect Mobile (such as via CLI)
 * after retries run out is not linked automatically.
 *
 * Development builds never link themselves: their identity is temporary, and
 * an account-directed listing would outlive the checkout that made it. Allow
 * access still links one explicitly, for testing.
 */
export function useLinkThisComputerOnSignIn(): void {
	const queryClient = useQueryClient();
	const { session } = useCloudSession();
	const { settings } = useSettings();
	const cloudBaseUrl = settings?.cloudControlPlaneUrl ?? "";
	const accountId = session?.user.id ?? "";
	const done = useRef("");
	useEffect(() => {
		const key = cloudBaseUrl && accountId ? `${cloudBaseUrl}#${accountId}` : "";
		if (!key) {
			done.current = "";
			return;
		}
		if (done.current === key) return;
		if (isDevelopmentBuild()) {
			done.current = key;
			return;
		}
		let cancelled = false;
		// Aborted with the sign-in, so a link under way lists nothing for it.
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		let retryDelayMs = LINK_RETRY_INIT_MS;
		let attempts = 0;
		// Set once this sign-in starts linking. A token issued by a failed attempt
		// makes accountLinked true before the directory entry exists.
		let linkBegun = false;
		// Set once a take-back starts. Its token issue already moves the token
		// here, so a retry after a failed save must still save it, at the same
		// address, rather than read the computer as held by this account.
		let reclaimBegun = false;
		const finish = () => {
			if (cancelled) return;
			done.current = key;
		};
		const retry = () => {
			if (cancelled) return;
			if (attempts >= LINK_MAX_RETRIES) {
				finish();
				return;
			}
			attempts++;
			const delay = retryDelayMs;
			retryDelayMs = Math.min(retryDelayMs * 2, LINK_RETRY_MAX_MS);
			timer = setTimeout(() => void run(), delay);
		};
		const run = async () => {
			let status: Awaited<ReturnType<typeof fetchMobileStatus>>;
			try {
				status = await fetchMobileStatus();
			} catch (cause: unknown) {
				if (cancelled) return;
				if (!isRetryableLinkError(cause)) {
					finish();
					return;
				}
				// The daemon may still be starting; try again with backoff.
				retry();
				return;
			}
			if (cancelled) return;
			// Another account took this computer after this one listed it. This
			// account's listing then holds a token the computer no longer accepts,
			// so its devices see the computer offline. Signing in here takes it
			// back, but only under a listing this account already has. A token AO
			// Cloud refuses is the same state seen from the daemon: no listing
			// holds it, for example after a take-back stopped between moving the
			// token and saving it. It too is saved under this account's listing,
			// when this account holds the token: one issued without an account
			// is left alone, as before.
			const reclaim = reclaimBegun || heldByAnotherAccount(status, accountId) || Boolean(status.accountLinked && status.accountLinkRefused && status.accountOwner === accountId);
			// An account holds this computer already, or removed it: neither is
			// ours to undo here. Allow access links or relists it.
			if (status.accountLinked && !reclaim && !linkBegun) {
				finish();
				return;
			}
			// Behind Tailscale only, it is listed at its tailnet address, as Allow access does.
			const tailnet = status.useTailscale ? tailnetUrl(status) : null;
			// Remote access may not have been turned on yet, or its tunnel may be
			// starting. Check again so the computer becomes discoverable without
			// the user reopening Connect Mobile.
			if (!status.enabled || (status.noPublicTunnel && !tailnet) || !status.hostId || !status.password) {
				retry();
				return;
			}
			const link = (url?: string) =>
				linkThisComputer(cloudBaseUrl, accountId, status.hostId ?? "", status.password, { ifListed: reclaim || Boolean(status.useTailscale), url, signal: controller.signal });
			// An AO Cloud without fixed addresses lists it at the tunnel's address instead, as Allow access does.
			const url = tunnelUrl(status);
			try {
				linkBegun = true;
				if (reclaim) reclaimBegun = true;
				// An account that uses all of its fixed addresses lists it at the tunnel's address too.
				let { hostId } = await link(tailnet ?? undefined).catch((cause: unknown) => {
					if (cause instanceof AccountHostSyncError && cause.status === 409) return { hostId: "", added: false };
					throw cause;
				});
				if (!hostId && url && !tailnet) ({ hostId } = await link(url));
				if (cancelled) return;
				if (!hostId) {
					if (tailnet) finish();
					else retry();
					return;
				}
				// The connector asked AO Cloud when the link began, before the listing
				// landed; asked again now, it moves at once instead of at its next try.
				// A reclaimed computer moves to this account's tunnel the same way.
				await apiClient.POST("/api/v1/mobile/remote-access");
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: mobileStatusQueryKey }),
					queryClient.invalidateQueries({ queryKey: ["account-remote-hosts", cloudBaseUrl] }),
				]);
				finish();
			} catch (cause: unknown) {
				if (cancelled) return;
				// Not fatal: the computer keeps its quick tunnel, and Allow access links
				// it. Retry transient network or 5xx errors; stop on permanent failures.
				if (isRetryableLinkError(cause)) {
					retry();
				} else {
					finish();
				}
			}
		};
		void run();
		return () => {
			cancelled = true;
			controller.abort();
			if (timer) clearTimeout(timer);
		};
	}, [accountId, cloudBaseUrl, queryClient]);
}
