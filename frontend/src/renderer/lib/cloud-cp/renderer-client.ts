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
import type { CloudCpProxyRequestInit, CloudCpProxyResponse, CloudCpStreamEvent } from "../../../main/cloud-cp-proxy";

interface RequestBridge {
	request(init: CloudCpProxyRequestInit): Promise<CloudCpProxyResponse>;
	onStreamEvent(id: string, listener: (event: CloudCpStreamEvent) => void): () => void;
	closeStream(id: string): void;
}

function exportStream(bridge: RequestBridge, id: string, signal?: AbortSignal | null) {
	const encoder = new TextEncoder();
	let cleanup: () => void;
	return new ReadableStream<Uint8Array>({
		start(controller) {
			const abort = () => {
				cleanup();
				controller.error(signal?.reason);
			};
			const off = bridge.onStreamEvent(id, (event) => {
				if (event.type === "chunk") {
					controller.enqueue(encoder.encode(event.data));
					return;
				}
				cleanup();
				if (event.type === "end") controller.close();
				else controller.error(new Error(event.message));
			});
			cleanup = () => {
				off();
				signal?.removeEventListener("abort", abort);
				bridge.closeStream(id);
			};
			signal?.addEventListener("abort", abort, { once: true });
			if (signal?.aborted) abort();
		},
		cancel() { cleanup(); },
	});
}

const API_PREFIX = "/api/cloud/v1";
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);
const MAIN_PROCESS_TOKEN = "delegated-to-main-process";

function requestBridge(): RequestBridge | undefined {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const w = window as any;
	return w.aoBridge?.cloudCp?.request ? w.aoBridge.cloudCp : w.ao?.cloudCp;
}

export const cloudCpFetch: typeof fetch = async (input, init) => {
	const bridge = requestBridge();
	if (!bridge?.request) return window.fetch(input, init);
	const url = new URL(input instanceof Request ? input.url : String(input));
	const prefixIndex = url.pathname.indexOf(API_PREFIX);
	const mount = prefixIndex > 0 ? url.pathname.slice(0, prefixIndex) : "";
	// An aborted caller sends nothing, as with fetch.
	if (init?.signal?.aborted) throw init.signal.reason;
	const pending = bridge.request({
		baseUrl: url.origin + mount,
		path: url.pathname.slice(mount.length) + url.search,
		method: init?.method ?? "GET",
		headers: Object.fromEntries(new Headers(init?.headers).entries()),
		body: typeof init?.body === "string" ? init.body : undefined,
	});
	// The main process finishes the request regardless; the caller stops
	// waiting when its signal fires, as with fetch.
	const result = init?.signal ? await raceAbort(pending, init.signal).catch((error) => {
		if (init.signal?.aborted) void pending.then((reply) => {
			if (reply.streamId) bridge.closeStream(reply.streamId);
		}, () => {});
		throw error;
	}) : await pending;
	const body = result.streamId ? exportStream(bridge, result.streamId, init?.signal) : NULL_BODY_STATUSES.has(result.status) || result.body === "" ? null : result.body;
	return new Response(body, { status: result.status, headers: result.headers });
};

export function createRendererCloudCpClient(baseUrl: string): CloudCpClient {
	// Funnel telemetry (cloud-telemetry.ts) wraps the client; it passes results
	// and errors through unchanged.
	const client = createCloudCpClient({
		baseUrl,
		getToken: async () => MAIN_PROCESS_TOKEN,
		fetchImpl: cloudCpFetch,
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
