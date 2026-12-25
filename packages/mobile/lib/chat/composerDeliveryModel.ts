export type ComposerDeliveryIntent = "send" | "steer";

/**
 * `direct` is a V2 orchestrator's chat, where every message goes straight in, as
 * on the desktop: one sent while it works steers the turn. A draft that cannot
 * steer still queues, since it has no other way in.
 */
export function composerDeliveryRoute(intent: ComposerDeliveryIntent, steerEligible: boolean, direct = false): "queue" | "steer" {
	return (direct || intent === "steer") && steerEligible ? "steer" : "queue";
}

export function composerDeliveryPresentation(state: { active: boolean; canSteer: boolean; canSteerQueued: boolean; hasDraft: boolean; hasAttachments: boolean; idlePlaceholder?: string; direct?: boolean }) {
	return {
		placeholder: state.active && !(state.direct && state.canSteer) ? "Send after this…" : state.idlePlaceholder ?? "Message this worker…",
		// A turn is steered from its queued messages; the draft keeps its own
		// Steer only where those can't, whatever is queued.
		showSteerAction: !state.direct && state.active && state.canSteer && !state.canSteerQueued && state.hasDraft && !state.hasAttachments,
	};
}

/**
 * Stop takes the primary control only when there is a turn to stop and nothing
 * to send. Work that merely waits (a Cloud message no worker has taken) is not
 * stoppable: cancelling it would withdraw the message.
 */
export function composerPrimaryAction(state: { stoppable: boolean; hasDraft: boolean; hasAttachments: boolean }): "send" | "stop" {
	return state.stoppable && !state.hasDraft && !state.hasAttachments ? "stop" : "send";
}

/** Which modifiers were held with Return on a hardware keyboard. */
export type HardwareReturnModifiers = { command: boolean; control: boolean; option: boolean };

/**
 * Return on a hardware keyboard, matching the desktop composer: Return and
 * Option+Return send, Cmd+Return or Ctrl+Return steer the running turn. A steer
 * the draft is not eligible for still falls back to a send (see
 * `composerDeliveryRoute`). Shift+Return never reaches here; it inserts a newline.
 */
export function hardwareReturnIntent(modifiers: HardwareReturnModifiers): ComposerDeliveryIntent {
	return modifiers.command || modifiers.control ? "steer" : "send";
}
