import { Alert } from "react-native";
import { CLOUD_AGENT_NEEDED } from "./ensureChat";

/** Why an orchestrator didn't open, with the way to an agent for one that has none to run on. */
export function alertOpenFailure(message: string, code: string | undefined, connectAgent: () => void): void {
	Alert.alert("Couldn't open the orchestrator", message, code === CLOUD_AGENT_NEEDED ? [
		{ text: "Not now", style: "cancel" },
		{ text: "Connect an agent", onPress: connectAgent },
	] : undefined);
}
