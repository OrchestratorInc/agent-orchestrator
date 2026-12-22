import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { aoBridge } from "../lib/bridge";

// Every Cloud session on screen polls, through IPC, the control plane and the
// worker relay, so keep it slow: an agent starting the desktop shows within
// 15 s, a running one is checked every 30 s, and a sandbox without one rarely.
const POLL_MS = 15_000;
const RUNNING_POLL_MS = 30_000;
const UNAVAILABLE_POLL_MS = 60_000;

export type CloudDesktopStatsProbe = {
	running: boolean;
	available: boolean;
	known: boolean;
};

async function fetchCloudDesktopStats(baseUrl: string, orgId: string, sessionId: string): Promise<CloudDesktopStatsProbe> {
	const endpoint = await aoBridge.cloudCp.desktopEndpoint(baseUrl, orgId, sessionId);
	if (!endpoint) return { running: false, available: false, known: false };
	const res = await fetch(`${endpoint.httpUrl}/stats`).catch(() => null);
	if (!res || !res.ok) return { running: false, available: false, known: false };
	const body = (await res.json().catch(() => null)) as { running?: unknown; available?: unknown } | null;
	if (!body) return { running: false, available: false, known: false };
	return {
		running: body.running === true,
		available: body.available !== false,
		known: true,
	};
}

/**
 * Polls `/stats` for a Cloud session's isolated desktop without booting Xvfb.
 * Shared between `CloudDesktopRevealWatcher` and `SessionInspector`'s live dot.
 */
export function useCloudDesktopStats(
	target: { baseUrl: string; orgId: string; sessionId: string } | undefined,
	enabled: boolean,
) {
	return useQuery({
		queryKey: ["cloud-desktop-stats", target?.baseUrl ?? "", target?.orgId ?? "", target?.sessionId ?? ""],
		queryFn: () => fetchCloudDesktopStats(target!.baseUrl, target!.orgId, target!.sessionId),
		enabled: Boolean(enabled && target?.baseUrl && target?.orgId && target?.sessionId),
		refetchInterval: (query) => {
			const data = query.state.data;
			if (!data) return POLL_MS;
			if (!data.available) return UNAVAILABLE_POLL_MS;
			return data.running ? RUNNING_POLL_MS : POLL_MS;
		},
	});
}

/**
 * Automatically opens the Cloud Desktop inspector tab when an agent starts the
 * sandbox's virtual desktop (`ao computer ...`) while this Cloud session is on
 * screen, matching how `ao preview` reveals Browser and `ao device open`
 * reveals Device. Entering a session whose desktop is already running does not
 * hijack the active tab.
 */
export function CloudDesktopRevealWatcher({
	baseUrl,
	orgId,
	sessionId,
	enabled,
	terminated,
	uiSessionId,
	onReveal,
}: {
	baseUrl: string;
	orgId: string;
	sessionId: string;
	enabled: boolean;
	terminated: boolean;
	uiSessionId: string;
	onReveal: () => void;
}) {
	const probe = useCloudDesktopStats(
		enabled && !terminated ? { baseUrl, orgId, sessionId } : undefined,
		enabled && !terminated,
	);
	const running = probe.data?.running === true;
	const known = probe.data?.known === true;
	const baselineRef = useRef<{ sessionId: string; initialized: boolean; running: boolean }>({
		sessionId: "",
		initialized: false,
		running: false,
	});
	const enteredRef = useRef<{ sessionId: string; at: number }>({ sessionId: "", at: 0 });
	if (enteredRef.current.sessionId !== uiSessionId) {
		enteredRef.current = { sessionId: uiSessionId, at: Date.now() };
		baselineRef.current = { sessionId: uiSessionId, initialized: false, running: false };
	}

	const onRevealRef = useRef(onReveal);
	onRevealRef.current = onReveal;

	const updatedAt = probe.dataUpdatedAt;
	const pending = probe.isPending;

	useEffect(() => {
		if (!enabled || terminated || pending || !known || updatedAt < enteredRef.current.at) return;
		const prev = baselineRef.current;
		if (!prev.initialized || prev.sessionId !== uiSessionId) {
			baselineRef.current = { sessionId: uiSessionId, initialized: true, running };
			return;
		}
		const transitionedToRunning = !prev.running && running;
		baselineRef.current = { sessionId: uiSessionId, initialized: true, running };
		if (transitionedToRunning) {
			onRevealRef.current();
		}
	}, [enabled, known, pending, running, terminated, uiSessionId, updatedAt]);

	return null;
}
