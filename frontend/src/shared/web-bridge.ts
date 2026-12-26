import type { AoBridge } from "../preload";

/** What the hosted web app provides in place of the browser-preview stubs in renderer/lib/bridge.ts. */
export type WebBridge = { [K in keyof AoBridge]?: Partial<AoBridge[K]> };

export function withWebBridge(stubs: AoBridge, web: WebBridge | undefined): AoBridge {
	if (!web) return stubs;
	const merged: Record<string, object> = { ...stubs };
	for (const [name, methods] of Object.entries(web)) merged[name] = { ...merged[name], ...methods };
	return merged as AoBridge;
}
