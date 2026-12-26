/**
 * Renderer-side construction of the cloud control-plane client.
 *
 * The control plane has no CORS and the WorkOS bearer token lives only in the
 * Electron main process, so requests are proxied over the preload `cloudCp`
 * bridge when it is present (main attaches the real token; any Authorization
 * header set renderer-side is replaced). The bridge surface is being built in
 * parallel, so it is reached via optional `window` access rather than a
 * compile-time import. Without a bridge (browser dev preview) calls fall back
 * to `window.fetch`, where no credential is available and the control plane
 * answers 401 — the same terminal state as being signed out.
 */

import { useMemo } from "react";
import type { CloudCpClient } from "../lib/cloud-cp";
import { createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudGate } from "./useCloudGate";
import { useSettings } from "./useSettings";

export interface UseCloudCpResult {
	/** Typed control-plane client. Only expected to succeed when `ready` is true. */
	client: CloudCpClient;
	/** Cloud offering on, user signed in, and control-plane URL known. */
	ready: boolean;
	/** Not ready yet only because settings, the Cloud gate, or the sign-in are still being read. */
	loading: boolean;
	/** Control-plane base URL the client is bound to; include it in query keys. */
	baseUrl: string;
	/** Signed-in cloud user id, or "" when signed out. */
	userId: string;
}

/**
 * Non-hook client constructor for event handlers that resolve the base URL
 * lazily (e.g. from the settings query cache) instead of subscribing via
 * hooks. Same transport and token delegation as useCloudCp.
 */
export { cloudCpFetch, createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";

/** With `forAccount`, the client sends nothing once another account is signed in. */
export function useCloudCp(enabled = true, { forAccount = false }: { forAccount?: boolean } = {}): UseCloudCpResult {
	const { settings } = useSettings(undefined, enabled);
	const { cloudEnabled, loading: gateLoading } = useCloudGate(enabled);
	const { session, status } = useCloudSession();
	const baseUrl = settings?.cloudControlPlaneUrl ?? "";
	const userId = session?.user.id ?? "";
	const account = forAccount && userId ? userId : undefined;
	const client = useMemo(() => createRendererCloudCpClient(baseUrl, account), [baseUrl, account]);
	const ready = cloudEnabled && status === "authenticated" && baseUrl !== "";
	return {
		client,
		ready,
		loading: enabled && !ready && (settings === undefined || gateLoading || status === "loading"),
		baseUrl,
		userId,
	};
}
