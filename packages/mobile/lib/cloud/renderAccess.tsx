import { useMemo, type ReactNode } from "react";
import { CloudRenderAccessProvider, type CloudRenderAccess } from "../chat/cloudRenderSource";
import type { CloudRenderTarget } from "../chat/renderFrameModel";
import { forgetOnCloudAccountChange } from "./accountCaches";
import type { CloudClient } from "./client";
import { useCloud } from "./CloudProvider";

// A path is asked for again this long before it expires, so a page mounted
// late never loads one that is about to stop working.
const RENEW_MARGIN_MS = 60_000;

type Held = { url: string; expiresAt: number };
const held = new Map<string, Held>();
const pending = new Map<string, Promise<string>>();

function clearCloudRenderAccess() {
	held.clear();
	pending.clear();
}
forgetOnCloudAccountChange(clearCloudRenderAccess);

/**
 * The page URL for a cloud render: the one held while it is good, else a new
 * one (one request however many frames ask at once). A refusal is not kept,
 * so a retry asks again.
 */
export function cloudRenderUrl(client: CloudClient, target: CloudRenderTarget): Promise<string> {
	const key = `${client.baseUrl}\n${target.orgId}\n${target.sessionId}\n${target.renderId}`;
	const current = held.get(key);
	if (current && current.expiresAt - Date.now() > RENEW_MARGIN_MS) return Promise.resolve(current.url);
	const asked = pending.get(key);
	if (asked) return asked;
	const request = client.createRenderAccess(target.orgId, target.sessionId, target.renderId).then((answer) => {
		if (pending.get(key) !== request) throw new Error("Cloud render access expired.");
		const expiresAt = Date.parse(answer.expiresAt);
		const url = `${client.baseUrl}${answer.url}`;
		held.set(key, { url, expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 9 * 60_000 });
		return url;
	}).finally(() => { if (pending.get(key) === request) pending.delete(key); });
	pending.set(key, request);
	return request;
}

/** Lets chat frames anywhere in the app load a cloud session's renders while Cloud is signed in. */
export function CloudRenderAccessRoot({ children }: { children: ReactNode }) {
	const { client, status } = useCloud();
	const access = useMemo<CloudRenderAccess | undefined>(
		() => (status === "ready" ? (target) => cloudRenderUrl(client, target) : undefined),
		[client, status],
	);
	return <CloudRenderAccessProvider value={access}>{children}</CloudRenderAccessProvider>;
}
