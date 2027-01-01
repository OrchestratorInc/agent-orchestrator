import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { cloudRenderTarget, isKnownCloudRenderPath, type CloudRenderTarget } from "./renderFrameModel";

export type CloudRenderAccess = (target: CloudRenderTarget, signal: AbortSignal) => Promise<string>;

const CloudRenderAccessContext = createContext<CloudRenderAccess | undefined>(undefined);

export const CloudRenderAccessProvider = CloudRenderAccessContext.Provider;

const CloudChatContext = createContext(false);

/** Marks a cloud session's chat, the only one whose rows may name a cloud render. */
export const CloudChatScope = CloudChatContext.Provider;

/** Whether this is a cloud session's chat. */
export function useCloudChat(): boolean {
	return useContext(CloudChatContext);
}

export function useCloudRenderHtml(path: string, attempt: number, active: boolean) {
	const access = useContext(CloudRenderAccessContext);
	const target = useMemo(() => cloudRenderTarget(path), [path]);
	const [result, setResult] = useState<{ target: CloudRenderTarget; access: CloudRenderAccess; attempt: number; html: string | null }>();
	const allowed = isKnownCloudRenderPath(path);
	useEffect(() => {
		if (!target || !access || !allowed || !active) {
			setResult(undefined);
			return;
		}
		const controller = new AbortController();
		access(target, controller.signal).then(
			(html) => { if (!controller.signal.aborted) setResult({ target, access, attempt, html }); },
			() => { if (!controller.signal.aborted) setResult({ target, access, attempt, html: null }); },
		);
		return () => controller.abort();
	}, [access, target, attempt, allowed, active]);
	if (!target) return undefined;
	const html = result?.target === target && result.access === access && result.attempt === attempt ? result.html : undefined;
	return { html: html ?? undefined, failed: !access || !allowed || html === null };
}
