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
 * hold yet, with the modes it replaces: the one Cloud held and this device's
 * own earlier picks whose save went out (`sent`), as those may still land.
 * No `replaces`: Cloud's mode was not known at the pick.
 */
export type CloudApprovalPick = { mode?: CloudApproval; unsaved?: { replaces?: CloudApproval[]; sent?: boolean } };

export function pickCloudApproval(previous: CloudApprovalPick, mode: CloudApproval, cloudKnown: boolean, cloud: CloudApproval | undefined): CloudApprovalPick {
	const base = previous.unsaved ? previous.unsaved.replaces : cloudKnown ? (cloud ? [cloud] : []) : undefined;
	return { mode, unsaved: base ? { replaces: previous.unsaved?.sent && previous.mode ? [...base, previous.mode] : base } : {} };
}

/**
 * The mode the chat runs with, once Cloud's is known. Cloud's wins over a kept
 * one, which another device may have replaced; an unsaved pick wins over the
 * modes it replaces. When another device saved one meanwhile, nothing says
 * which came last, so the stricter one stays. With none in Cloud, the mode its
 * person's last message named (`sent`) goes on, unless the kept one is stricter
 * or not saved yet.
 */
export function settleCloudApproval(harness: string, pick: CloudApprovalPick, cloud: CloudApproval | undefined, sent?: CloudApproval): CloudApprovalPick {
	if (!cloud) return !sent || (pick.mode && (pick.unsaved || stricterApproval(harness, pick.mode, sent) === pick.mode)) ? pick : { mode: sent, unsaved: { replaces: [] } };
	if (!pick.unsaved || !pick.mode) return { mode: cloud };
	// Also a pick back to Cloud's mode: a save of the one between may still land.
	if (pick.unsaved.replaces?.includes(cloud)) return pick;
	if (cloud === pick.mode) return { mode: cloud };
	return stricterApproval(harness, pick.mode, cloud) === pick.mode ? { mode: pick.mode, unsaved: { ...pick.unsaved, replaces: [cloud] } } : { mode: cloud };
}

/** The mode this person's last message to the running agent named; without a viewer id, anyone's. */
export function lastSentApproval(events: readonly { type: string; payload: unknown }[] | undefined, viewerUserId: string | undefined): CloudApproval | undefined {
	for (let index = (events?.length ?? 0) - 1; index >= 0; index--) {
		const event = events![index];
		if (event.type === "chat.agent_switched") return undefined;
		if (event.type !== "chat.user_message" || !event.payload || typeof event.payload !== "object") continue;
		const { approvalMode, authorUserId } = event.payload as { approvalMode?: unknown; authorUserId?: unknown };
		if (viewerUserId && authorUserId !== viewerUserId) continue;
		if (approvalMode === "default" || approvalMode === "accept-edits" || approvalMode === "auto" || approvalMode === "bypass-permissions") return approvalMode;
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
