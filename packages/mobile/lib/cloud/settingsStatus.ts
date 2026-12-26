import type { SettingsTone } from "../SettingsForm.types";
import { type AgentConnectionState, agentConnectionState, CLOUD_AGENT_LABELS, CLOUD_AGENTS } from "./agents";
import type { CloudState } from "./CloudProvider";

/** The saved credential's state, as the page's first row says it. */
export function describeAgentStatus(state: AgentConnectionState | null, error: string | null): { value: string; tone: SettingsTone; note?: string } {
	switch (state) {
		case "connected":
			return { value: "Connected", tone: "good" };
		case "invalid":
			return { value: "Sign in again", tone: "bad", note: "The saved credential stopped working. Connect it again below." };
		case "pending":
			return { value: "Checking…", tone: "default", note: "Orchestrator Cloud is checking the saved credential with the provider." };
		case "none":
			return { value: "Not connected", tone: "default" };
		default:
			return error ? { value: "Couldn't check", tone: "bad" } : { value: "Checking…", tone: "default" };
	}
}

/**
 * Orchestrator Cloud's line in Settings' machine list, said the way a paired
 * machine's is: whether it answers, then the one thing worth knowing about it,
 * which is whether a coding agent can run there. A credential the provider
 * stopped accepting outranks the count, since nothing starts until it is fixed.
 * With no agent connected yet, the free first hour (`freeHour`, "1 hour
 * free") leads, so a new person sees what connecting one gets them.
 */
export function cloudSettingsStatus(cloud: Pick<CloudState, "status" | "connections" | "connectionsLoaded">, freeHour?: string): { label: string; tone: SettingsTone } {
	if (cloud.status === "error") return { label: "Can't reach Orchestrator Cloud", tone: "bad" };
	if (cloud.status !== "ready") return { label: "Connecting…", tone: "default" };
	if (!cloud.connectionsLoaded) return { label: "Connected", tone: "good" };
	const invalid = CLOUD_AGENTS.find((agent) => agentConnectionState(cloud.connections, agent) === "invalid");
	if (invalid) return { label: `Sign in to ${CLOUD_AGENT_LABELS[invalid]} again`, tone: "bad" };
	const connected = CLOUD_AGENTS.filter((agent) => agentConnectionState(cloud.connections, agent) === "connected").length;
	if (connected === 0) return { label: freeHour ? `${freeHour} · Connect a coding agent` : "No coding agent connected", tone: "default" };
	return { label: `Connected · ${connected} coding ${connected === 1 ? "agent" : "agents"}`, tone: "good" };
}
