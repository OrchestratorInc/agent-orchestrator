import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CloudApprovalMode } from "./types";

/** Before agent switching, one choice per session; now each agent of the session has its own. */
export const legacySettingsKey = (orgId: string, sessionId: string) => `ao.cloud.turnSettings.${orgId}.${sessionId}`;
/**
 * The choice is the agent's: a session switched to another agent starts on
 * that agent's own (its saved one from an earlier spell, else none), never the
 * old agent's model and effort, as the desktop keys it.
 */
export const settingsKey = (orgId: string, sessionId: string, harness: string) => `${legacySettingsKey(orgId, sessionId)}.${harness}`;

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
