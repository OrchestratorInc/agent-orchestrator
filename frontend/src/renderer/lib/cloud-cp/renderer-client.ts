import { useUiStore } from "../../stores/ui-store";
import { createCloudCpClient, type CloudCpClient } from "./index";
import { queryClient } from "../query-client";
import { cachedCloudBillingMode, cloudMeQueryKey } from "../cloud-offering";
import { appI18n } from "../../i18n";
import { FREE_CLOUD_USED_CODE, noteFreeCloudRefusal, refusalTarget } from "../cloud-free";
import { instrumentCloudClient, isCloudLimitCode, reportPlanRefusal } from "../cloud-telemetry";
import { openCloudUpgrade } from "../cloud-upgrade";
import { subscribeSideChatEventsBridged } from "./stream-bridge";
import { raceAbort } from "./transport";

type CloudCpBridgeRequest = (init: {
	baseUrl: string;
	path: string;
	method: string;
	headers?: Record<string, string>;
	body?: string;
	requestId?: string;
	account?: string;
}) => Promise<{ status: number; headers: Record<string, string>; body: string }>;

type CloudCpBridgeCancelRequest = (requestId: string) => void;

const API_PREFIX = "/api/cloud/v1";
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const MAIN_PROCESS_TOKEN = "delegated-to-main-process";

function bridgeRequest(): CloudCpBridgeRequest | undefined {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const w = window as any;
	return (w.aoBridge?.cloudCp?.request ?? w.ao?.cloudCp?.request) as CloudCpBridgeRequest | undefined;
}

function bridgeCancelRequest(): CloudCpBridgeCancelRequest | undefined {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const w = window as any;
	return (w.aoBridge?.cloudCp?.cancelRequest ?? w.ao?.cloudCp?.cancelRequest) as CloudCpBridgeCancelRequest | undefined;
}

/** With `account`, the main process sends the request only while that account is signed in. */
export const cloudCpFetch = async (input: RequestInfo | URL, init?: RequestInit, account?: string): Promise<Response> => {
	const request = bridgeRequest();
	if (request === undefined) return window.fetch(input, init);
	const source = input instanceof Request ? input : undefined;
	const signal = init?.signal ?? source?.signal;
	const url = new URL(source ? source.url : String(input));
	const prefixIndex = url.pathname.indexOf(API_PREFIX);
	const mount = prefixIndex > 0 ? url.pathname.slice(0, prefixIndex) : "";
	const body = typeof init?.body === "string" ? init.body : source?.body ? await source.text() : undefined;
	// An aborted caller sends nothing, as with fetch.
	if (signal?.aborted) throw signal.reason;
	const cancelRequest = bridgeCancelRequest();
	const requestId = cancelRequest ? crypto.randomUUID() : undefined;
	const onAbort = requestId && cancelRequest ? () => cancelRequest(requestId) : undefined;
	if (onAbort && signal) signal.addEventListener("abort", onAbort, { once: true });
	try {
		const pending = request({
			baseUrl: url.origin + mount,
			path: url.pathname.slice(mount.length) + url.search,
			method: init?.method ?? source?.method ?? "GET",
			headers: Object.fromEntries(new Headers(init?.headers ?? source?.headers).entries()),
			body,
			...(requestId === undefined ? {} : { requestId }),
			...(account === undefined ? {} : { account }),
		});
		const result = signal ? await raceAbort(pending, signal) : await pending;
		const answer = NULL_BODY_STATUSES.has(result.status) || result.body === "" ? null : result.body;
		return new Response(answer, { status: result.status, headers: result.headers });
	} finally {
		if (onAbort && signal) signal.removeEventListener("abort", onAbort);
	}
};

export function createRendererCloudCpClient(baseUrl: string, account?: string): CloudCpClient {
	// Funnel telemetry (cloud-telemetry.ts) wraps the client; it passes results
	// and errors through unchanged.
	const client = createCloudCpClient({
		baseUrl,
		getToken: async () => MAIN_PROCESS_TOKEN,
		fetchImpl: (input, init) => cloudCpFetch(input, init, account),
		onForbidden: () => {
			void queryClient.invalidateQueries({ queryKey: ["cloud-org"] });
			void queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
		},
		onPlanRefused: (code, request) => handlePlanRefusal(code, request),
	});
	return instrumentCloudClient({
		...client,
		subscribeSideChatEvents: (orgId, sessionId, sideChatId, options) =>
			subscribeSideChatEventsBridged({ baseUrl, orgId, sessionId, sideChatId, ...options }),
	});
}

/**
 * A plan refusal from any control-plane call. The free hour being used is its
 * own case: Settings stays closed, and the session the refused call named
 * shows the free-hour-used card instead (a create shows it in the composer).
 * Every other refusal opens Upgrade, or the contact-your-admin notice.
 */
export function handlePlanRefusal(code: string, request: { method: string; path: string }, now = Date.now()): void {
	if (code === FREE_CLOUD_USED_CODE) {
		noteFreeCloudRefusal(refusalTarget(request.path), now);
		// The allowance and the session's pause changed on the server: read both again.
		void queryClient.invalidateQueries({ queryKey: ["cloud-billing"] });
		void queryClient.invalidateQueries({ queryKey: ["cloud-sessions"] });
		void queryClient.invalidateQueries({ queryKey: ["cloud-session"] });
		reportPlanRefusal(code, false);
		return;
	}
	reportPlanRefusal(code, openUpgradeAfterPlanRefusal(now, isCloudLimitCode(code) ? "limit_refusal" : "plan_refusal"));
}

/** How often a plan refusal may open the Upgrade page; retries must not keep reopening it. */
const PLAN_REFUSAL_COOLDOWN_MS = 60_000;
let lastUpgradePrompt = 0;

/**
 * The control plane refused work because of the org's plan. A self-serve org
 * gets its plan refreshed and Settings opened on Upgrade, where the plans and
 * usage explain why. Any other org (contract, billing off, or not yet known)
 * has no plans to buy, so it gets a neutral notice to ask its admin instead.
 */
export function openUpgradeAfterPlanRefusal(now = Date.now(), source: "plan_refusal" | "limit_refusal" = "plan_refusal"): boolean {
	const selfServe = cachedCloudBillingMode(queryClient) === "self_serve";
	if (selfServe) void queryClient.invalidateQueries({ queryKey: ["cloud-billing"] });
	if (now - lastUpgradePrompt < PLAN_REFUSAL_COOLDOWN_MS) return false;
	lastUpgradePrompt = now;
	if (selfServe) {
		openCloudUpgrade(source, now);
	} else {
		useUiStore.getState().showGlobalToast(
			appI18n.t("cloud.planLimit.title"),
			appI18n.t("cloud.planLimit.contactAdmin"),
			{ dedupeKey: "cloud.planLimit" },
		);
	}
	return true;
}
