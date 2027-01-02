import { apiClient } from "./api-client";
import { clientForHost, connectedHost, subscribeConnectedHosts } from "./host-clients";
import { cloudHostOrg, LOCAL_HOST } from "./hosts";
import { canonicalPRUrl } from "./pr-display";
import { owningHost } from "./pr-facts";
import { usesPreviewWorkspaceData } from "./preview-mode";

const SETTLE_MS = 300;
// The daemon forgets a list after 75 s.
const RENEW_MS = 30_000;
const MAX_URLS = 200;
// An older or view only host refuses the list; this computer looks at its PRs instead.
const REFUSED_STATUSES = new Set([403, 404, 405, 501]);
const ASK_AGAIN_MS = 10 * 60_000;

type Shown = { urls: string[]; hostId: string };

const viewer = crypto.randomUUID();
const shown = new Map<Element, Shown>();
const visible = new Set<Element>();
const detached = new Set<Element>();
const sent = new Map<string, string>();
const refusedUntil = new Map<string, number>();
const refs = new Map<string, (element: Element | null) => (() => void) | undefined>();
let observer: IntersectionObserver | undefined;
let settle: ReturnType<typeof setTimeout> | undefined;
let renew: ReturnType<typeof setInterval> | undefined;

const canLook = (hostId: string) => hostId === LOCAL_HOST || (!cloudHostOrg(hostId) && connectedHost(hostId) !== undefined && (refusedUntil.get(hostId) ?? 0) <= Date.now());

/** Only the machine that owns a PR looks at it, so every place learns of a change from one look. */
function lookingHost(url: string, hostId: string): string {
	return [owningHost(url, hostId), hostId].find(canLook) ?? LOCAL_HOST;
}

function onScreenByHost(): Map<string, Set<string>> {
	const byHost = new Map<string, Set<string>>();
	if (document.visibilityState === "hidden") return byHost;
	for (const element of visible) {
		const prs = shown.get(element);
		if (!prs) continue;
		for (const url of prs.urls) {
			const hostId = lookingHost(url, prs.hostId);
			const urls = byHost.get(hostId) ?? new Set();
			if (urls.size < MAX_URLS) urls.add(url);
			byHost.set(hostId, urls);
		}
	}
	return byHost;
}

async function put(hostId: string, urls: string[]) {
	if (hostId !== LOCAL_HOST && !connectedHost(hostId)) {
		sent.delete(hostId);
		return;
	}
	const client = hostId === LOCAL_HOST ? apiClient : clientForHost(hostId);
	const { response } = await client.PUT("/api/v1/pr-preview/on-screen", { body: { viewer, urls } });
	if (response.ok) return;
	sent.delete(hostId);
	if (hostId === LOCAL_HOST || !REFUSED_STATUSES.has(response.status)) return;
	refusedUntil.set(hostId, Date.now() + ASK_AGAIN_MS);
	plan();
}

function send(renewing = false) {
	const byHost = onScreenByHost();
	for (const hostId of new Set([...byHost.keys(), ...sent.keys()])) {
		const urls = [...(byHost.get(hostId) ?? [])].sort();
		const list = urls.join(" ");
		if (sent.get(hostId) === list && !(renewing && list)) continue;
		if (!list && !sent.has(hostId)) continue;
		if (list) sent.set(hostId, list);
		else sent.delete(hostId);
		void put(hostId, urls).catch(() => {
			sent.delete(hostId);
			if (hostId === LOCAL_HOST) return;
			refusedUntil.set(hostId, Date.now() + RENEW_MS);
			plan();
		});
	}
	if (byHost.size > 0) renew ??= setInterval(() => send(true), RENEW_MS);
	else if (renew !== undefined) {
		clearInterval(renew);
		renew = undefined;
	}
}

function plan() {
	settle ??= setTimeout(() => {
		settle = undefined;
		for (const element of detached) {
			observer?.unobserve(element);
			visible.delete(element);
		}
		detached.clear();
		send();
	}, SETTLE_MS);
}

function watch(element: Element, prs: Shown) {
	if (!observer) {
		observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				if (entry.isIntersecting) visible.add(entry.target);
				else visible.delete(entry.target);
			}
			plan();
		});
		document.addEventListener("visibilitychange", plan);
		subscribeConnectedHosts(plan);
	}
	shown.set(element, prs);
	detached.delete(element);
	observer.observe(element);
	if (visible.has(element)) plan();
	return () => {
		shown.delete(element);
		detached.add(element);
		plan();
	};
}

/**
 * The ref of an element that shows the state of pull requests. While it is on screen, the daemon that serves them looks
 * at them every few seconds and pushes what changed.
 */
export function onScreenPRs(prs: readonly { url?: string; state?: string }[], hostId: string = LOCAL_HOST) {
	if (usesPreviewWorkspaceData || typeof IntersectionObserver === "undefined") return undefined;
	const urls = prs.flatMap((pr) => {
		const url = pr.url && pr.state !== "merged" && canonicalPRUrl(pr.url);
		return url && url.startsWith("https://github.com/") ? [url] : [];
	});
	if (urls.length === 0) return undefined;
	const key = `${hostId} ${urls.join(" ")}`;
	let ref = refs.get(key);
	if (!ref) {
		ref = (element) => element ? watch(element, { urls, hostId }) : undefined;
		refs.set(key, ref);
	}
	return ref;
}

export const onScreenPR = (url: string | undefined, hostId?: string) => onScreenPRs([{ url }], hostId);
