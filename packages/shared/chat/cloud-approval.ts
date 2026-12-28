/** How the owner's permission mode of a Cloud chat follows them between the desktop and phone apps. */
export type CloudApproval = "default" | "accept-edits" | "auto" | "bypass-permissions";

/** How long a message waits for the mode saved in Cloud (the live stream's first frame) before it goes without it. */
export const CLOUD_SETTINGS_WAIT_MS = 5_000;

/** Each mode steps down only to the ones after it, which approve less. Codex's own default is full access. */
export function approvalStepDown(harness: string): readonly CloudApproval[] {
	return harness === "codex" ? ["bypass-permissions", "default", "auto", "accept-edits"] : ["bypass-permissions", "auto", "accept-edits", "default"];
}

export function stricterApproval(harness: string, a: CloudApproval | undefined, b: CloudApproval | undefined): CloudApproval | undefined {
	if (!a || !b) return a ?? b;
	const order = approvalStepDown(harness);
	return order.indexOf(a) >= order.indexOf(b) ? a : b;
}

/**
 * The mode a device keeps for a chat. `unsaved` marks a pick Cloud does not
 * hold yet, with the modes it replaces: the one Cloud held at the pick and
 * those saved from this device since. A save that failed or got no answer is
 * not among them: another device may have saved the same mode later.
 * No `replaces`: Cloud's mode was not known at the pick.
 */
export type CloudApprovalPick = { mode?: CloudApproval; unsaved?: { replaces?: CloudApproval[] } };

const isApproval = (mode: unknown): mode is CloudApproval =>
	mode === "default" || mode === "accept-edits" || mode === "auto" || mode === "bypass-permissions";

/** The `unsaved` mark as a device stored it. A damaged `replaces` reads as Cloud's mode not known at the pick. */
export function storedUnsavedApproval(stored: unknown): CloudApprovalPick["unsaved"] {
	if (!stored || typeof stored !== "object") return undefined;
	const { replaces } = stored as { replaces?: unknown };
	return Array.isArray(replaces) ? { replaces: replaces.filter(isApproval) } : {};
}

export function pickCloudApproval(previous: CloudApprovalPick, mode: CloudApproval, cloudKnown: boolean, cloud: CloudApproval | undefined): CloudApprovalPick {
	const replaces = previous.unsaved ? previous.unsaved.replaces : cloudKnown ? (cloud ? [cloud] : []) : undefined;
	return { mode, unsaved: replaces ? { replaces } : {} };
}

/** The pick once this device's save of `mode` worked: a newer pick replaces that one too. */
export function savedCloudApproval(pick: CloudApprovalPick, mode: CloudApproval | undefined): CloudApprovalPick {
	const replaces = pick.unsaved?.replaces;
	return mode && mode !== pick.mode && replaces && !replaces.includes(mode) ? { mode: pick.mode, unsaved: { replaces: [...replaces, mode] } } : pick;
}

/**
 * The mode the chat runs with, once Cloud's is known. Cloud's wins over a kept
 * one, which another device may have replaced; an unsaved pick wins over the
 * modes it replaces. When another device may have saved one meanwhile, nothing
 * says which came last, so the stricter one stays; not while this device's own
 * save of that mode (`saving`) is unanswered. With none in Cloud, the mode its
 * person's last message named (`sent`, left out for a pick made since) goes on,
 * unless the kept one is stricter.
 */
export function settleCloudApproval(harness: string, pick: CloudApprovalPick, cloud: CloudApproval | undefined, sent?: CloudApproval, saving?: CloudApproval): CloudApprovalPick {
	if (!cloud) return !sent || (pick.mode && stricterApproval(harness, pick.mode, sent) === pick.mode) ? pick : { mode: sent, unsaved: { replaces: [] } };
	if (!pick.unsaved || !pick.mode) return { mode: cloud };
	// Also a pick back to Cloud's mode: a save of the one between may still land.
	const place = pick.unsaved.replaces?.indexOf(cloud) ?? -1;
	// Cloud moved on from the ones before it, so one of those again is another device's.
	if (place >= 0) return place ? { mode: pick.mode, unsaved: { replaces: pick.unsaved.replaces!.slice(place) } } : pick;
	if (cloud === pick.mode) return { mode: cloud };
	if (cloud === saving) return pick;
	return stricterApproval(harness, pick.mode, cloud) === pick.mode ? { mode: pick.mode, unsaved: { replaces: [cloud] } } : { mode: cloud };
}

/** The mode a message goes with when Cloud's can't be read: the strictest of the kept one, the one Cloud last held before an unsaved pick, and the last one sent. */
export function unreadCloudApproval(harness: string, pick: CloudApprovalPick, sent: CloudApproval | undefined): CloudApproval | undefined {
	return stricterApproval(harness, stricterApproval(harness, pick.mode, pick.unsaved?.replaces?.at(-1)), sent);
}

/** The mode this person's last message to the running agent named; without a viewer id, anyone's. */
export function lastSentApproval(events: readonly { type: string; payload: unknown }[] | undefined, viewerUserId: string | undefined): CloudApproval | undefined {
	for (let index = (events?.length ?? 0) - 1; index >= 0; index--) {
		const event = events![index];
		if (event.type === "chat.agent_switched") return undefined;
		if (event.type !== "chat.user_message" || !event.payload || typeof event.payload !== "object") continue;
		const { approvalMode, authorUserId } = event.payload as { approvalMode?: unknown; authorUserId?: unknown };
		if (viewerUserId && authorUserId !== viewerUserId) continue;
		if (isApproval(approvalMode)) return approvalMode;
	}
	return undefined;
}

/** Resolves once `ready` says so, or after CLOUD_SETTINGS_WAIT_MS; false when it never did. */
export async function cloudSettingsReady(ready: () => boolean): Promise<boolean> {
	const deadline = Date.now() + CLOUD_SETTINGS_WAIT_MS;
	while (!ready()) {
		if (Date.now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return true;
}
