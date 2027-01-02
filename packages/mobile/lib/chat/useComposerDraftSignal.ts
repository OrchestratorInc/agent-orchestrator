import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { ApiError } from "../api";
import type { ServerConfig } from "../config";
import { reportComposerDraft } from "./api";

/** The daemon forgets a draft report after 60 s, so it is repeated well inside that. */
export const COMPOSER_DRAFT_REPEAT_MS = 30_000;

// One chat's reports go one after another, so a clear sent just before the
// person types again cannot land after the new report and lift its hold.
const reports = new Map<string, Promise<unknown>>();

/**
 * Tells the daemon while this chat's composer holds unsent text, so PR feedback
 * (CI failures, review comments) waits and goes with the person's message
 * instead of starting a turn under them. Sending or clearing the text, leaving
 * the chat or leaving the app ends it. A hint only: a report that fails is
 * dropped, and a daemon without the route is not asked again.
 */
export function useComposerDraftSignal(config: ServerConfig | null, sessionId: string, hasDraft: boolean) {
	// The last connection it had: a chat being left loses it before its clear is sent.
	const latest = useRef(config);
	if (config) latest.current = config;
	const [composerId] = useState(() => `mobile-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);
	const unsupported = useRef(false);
	const reporting = Boolean(config) && hasDraft;
	useEffect(() => {
		if (!reporting) return;
		let active = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		const report = (draft: boolean) => {
			const cfg = latest.current;
			if (!cfg || unsupported.current) return;
			const next = (reports.get(sessionId) ?? Promise.resolve())
				.then(() => reportComposerDraft(cfg, sessionId, composerId, draft))
				.catch((cause) => { if (cause instanceof ApiError && cause.status === 404) unsupported.current = true; });
			reports.set(sessionId, next);
			void next.finally(() => { if (reports.get(sessionId) === next) reports.delete(sessionId); });
		};
		const update = (next: boolean) => {
			if (next === active) return;
			active = next;
			clearInterval(timer);
			report(next);
			if (next) timer = setInterval(() => report(true), COMPOSER_DRAFT_REPEAT_MS);
		};
		update(AppState.currentState === "active");
		const subscription = AppState.addEventListener("change", (state) => update(state === "active"));
		return () => { subscription.remove(); update(false); };
	}, [composerId, reporting, sessionId]);
}
