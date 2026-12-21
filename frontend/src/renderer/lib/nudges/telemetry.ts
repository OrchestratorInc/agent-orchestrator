// Reports in-app nudge events through captureRendererEvent (the allowlist is
// telemetry-schema.ts).

import { captureRendererEvent } from "../telemetry";
import type { Nudge } from "./rules";
import { NUDGE_EVENTS, type NudgeAction, type NudgeDismissal, type NudgeSurface } from "./telemetry-schema";

export { NUDGE_EVENTS };
export type { NudgeAction, NudgeSurface };

function nudgeProperties(nudge: Nudge, surface: NudgeSurface): Record<string, unknown> {
	return {
		nudge: nudge.kind,
		surface,
		...(nudge.kind === "near_limit" ? { level: nudge.level, scope: nudge.scope, plan: nudge.plan } : {}),
		...(nudge.kind === "upgrade" || nudge.kind === "reengage" ? { plan: nudge.plan } : {}),
	};
}

export function reportNudgeShown(nudge: Nudge, surface: NudgeSurface): void {
	void captureRendererEvent(NUDGE_EVENTS.shown, nudgeProperties(nudge, surface));
}

export function reportNudgeClicked(nudge: Nudge, surface: NudgeSurface, action: NudgeAction): void {
	void captureRendererEvent(NUDGE_EVENTS.clicked, { ...nudgeProperties(nudge, surface), action });
}

export function reportNudgeDismissed(nudge: Nudge, surface: NudgeSurface, dismiss: NudgeDismissal): void {
	void captureRendererEvent(NUDGE_EVENTS.dismissed, { ...nudgeProperties(nudge, surface), dismiss });
}
