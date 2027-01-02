import { Alert } from "react-native";
import { CLOUD_AGENT_NEEDED } from "./ensureChat";

/** Why an orchestrator didn't open, with the way to an agent for one that has none to run on. */
export function alertOpenFailure(message: string, code: string | undefined, connectAgent: () => void): void {
	Alert.alert("Couldn't open the orchestrator", message, code === CLOUD_AGENT_NEEDED ? [
		{ text: "Not now", style: "cancel" },
		{ text: "Connect an agent", onPress: connectAgent },
	] : undefined);
}

/** What an orchestrator's move out of its terminal waits for, with the way to that terminal. */
export function alertHeldInTerminal(reason: string, openTerminal: (() => void) | undefined): void {
	Alert.alert("Waiting on its terminal", reason, openTerminal ? [
		{ text: "Not now", style: "cancel" },
		{ text: "Open terminal", onPress: openTerminal },
	] : undefined);
}
