import AsyncStorage from "@react-native-async-storage/async-storage";
import { listsModelVariants } from "../../../shared/models/model-variants";
import type { PendingAgentSwitch } from "../agentSwitch";
import type { CloudApprovalMode } from "./types";

/** Before agent switching, one choice per session; now each agent of the session has its own. */
export const legacySettingsKey = (orgId: string, sessionId: string) => `ao.cloud.turnSettings.${orgId}.${sessionId}`;
/**
 * The choice is the agent's: a session switched to another agent starts on
 * that agent's own (its saved one from an earlier spell, else none), never the
 * old agent's model and effort, as the desktop keys it.
 */
export const settingsKey = (orgId: string, sessionId: string, harness: string) => `${legacySettingsKey(orgId, sessionId)}.${harness}`;

/** The effort this chat last ran an agent at, for a switch back to it; the model id where that carries the effort (AGY). */
export async function savedAgentEffort(orgId: string, sessionId: string, harness: string): Promise<string | undefined> {
	try {
		const saved = JSON.parse(await AsyncStorage.getItem(settingsKey(orgId, sessionId, harness)) ?? "null") as { model?: unknown; reasoningEffort?: unknown } | null;
		const effort = listsModelVariants(harness) ? saved?.model : saved?.reasoningEffort;
		return typeof effort === "string" && effort ? effort : undefined;
	} catch {
		return undefined;
	}
}

/**
 * What a switch started its agent on becomes the chat's choice for that agent,
 * as the desktop's rememberAgentSwitchPick. Only an effort picked here, or one
 * that replaces an older choice: a level nobody picked stays Cloud's to report,
 * so it can't outrank a later switch from another device. Saved as Cloud accepts
 * the switch, since the chat reads it the moment the agent lands; what it
 * replaced is kept by the switch's id for undoAgentSwitch.
 */
export async function rememberAgentSwitch(orgId: string, sessionId: string, switchId: string, pick: PendingAgentSwitch, { model, reasoningEffort }: { model?: string; reasoningEffort?: string }): Promise<void> {
	const key = settingsKey(orgId, sessionId, pick.harness);
	try {
		const before = await AsyncStorage.getItem(key);
		const saved = JSON.parse(before ?? "null") as { model?: string; reasoningEffort?: string } | null;
		if (!pick.effort && !saved?.model && !saved?.reasoningEffort) return;
		const after = JSON.stringify({ ...saved, model, reasoningEffort });
		await AsyncStorage.setItem(replacedKey(key), JSON.stringify({ switchId, before, after } satisfies ReplacedSettings));
		await AsyncStorage.setItem(key, after);
	} catch {
		// The chat then shows the agent's own model and effort.
	}
}

type ReplacedSettings = { switchId: string; before: string | null; after: string };
const replacedKey = (key: string) => `${key}.replaced`;

/** A switch that failed or was cancelled never ran its agent: that agent's choice goes back to what it was, unless changed since. */
export async function undoAgentSwitch(orgId: string, sessionId: string, switchId: string, harness: string): Promise<void> {
	const key = settingsKey(orgId, sessionId, harness);
	try {
		const replaced = JSON.parse(await AsyncStorage.getItem(replacedKey(key)) ?? "null") as ReplacedSettings | null;
		if (replaced?.switchId !== switchId) return;
		if (await AsyncStorage.getItem(key) === replaced.after) {
			if (replaced.before === null) await AsyncStorage.removeItem(key);
			else await AsyncStorage.setItem(key, replaced.before);
		}
		await AsyncStorage.removeItem(replacedKey(key));
	} catch {
		// The level picked for the switch stays remembered.
	}
}

/** Keeps the mode a task was started with as its chat's; a retried start leaves one changed since alone. */
export async function rememberStartApproval(session: { orgId: string; id: string; harness: string }, approvalMode: CloudApprovalMode | undefined): Promise<void> {
	if (!approvalMode) return;
	const key = settingsKey(session.orgId, session.id, session.harness);
	try {
		if (await AsyncStorage.getItem(key) === null) await AsyncStorage.setItem(key, JSON.stringify({ approvalMode }));
	} catch {
		// The chat then takes it from the task's first message.
	}
}
