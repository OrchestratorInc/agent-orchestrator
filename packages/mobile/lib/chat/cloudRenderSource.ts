import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { cloudRenderTarget, isKnownCloudRenderPath, type CloudRenderTarget } from "./renderFrameModel";

/**
 * Resolves a cloud session's render to the absolute URL its page loads from
 * with no header: a short-lived path that names only that page. Provided by
 * CloudRenderAccessRoot (lib/cloud/renderAccess.tsx) while Cloud is signed in.
 */
export type CloudRenderAccess = (target: CloudRenderTarget) => Promise<string>;

const CloudRenderAccessContext = createContext<CloudRenderAccess | undefined>(undefined);

export const CloudRenderAccessProvider = CloudRenderAccessContext.Provider;

const CloudChatContext = createContext(false);

/** Marks a cloud session's chat, the only one whose rows may name a cloud render. */
export const CloudChatScope = CloudChatContext.Provider;

/** Whether this is a cloud session's chat. */
export function useCloudChat(): boolean {
	return useContext(CloudChatContext);
}

/** A cloud render's page URL once known, or failed when this phone cannot get one. */
export type CloudRenderUrl = { url?: string; failed: boolean };

/**
 * Where a cloud render's page loads from, or undefined for a machine's render.
 * `attempt` asks again after a failure (a retry tap).
 */
export function useCloudRenderUrl(path: string, attempt = 0): CloudRenderUrl | undefined {
	const access = useContext(CloudRenderAccessContext);
	const target = useMemo(() => cloudRenderTarget(path), [path]);
	const key = `${path}\n${attempt}`;
	const [result, setResult] = useState<{ key: string; url?: string; failed: boolean }>();
	useEffect(() => {
		if (!target) return;
		// Only a page a cloud session's own conversation named is asked of Cloud.
		if (!access || !isKnownCloudRenderPath(path)) {
			setResult({ key, failed: true });
			return;
		}
		let live = true;
		access(target).then(
			(url) => { if (live) setResult({ key, url, failed: false }); },
			() => { if (live) setResult({ key, failed: true }); },
		);
		return () => { live = false; };
	}, [access, target, key, path]);
	if (!target) return undefined;
	return result?.key === key ? { url: result.url, failed: result.failed } : { failed: false };
}
