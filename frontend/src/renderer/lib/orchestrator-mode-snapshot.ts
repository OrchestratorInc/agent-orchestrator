// The daemon's Orchestrator mode as this renderer last read it, kept across
// launches for an ao.app.active heartbeat sent before the daemon answers.
const STORAGE_KEY = "ao.telemetry.orchestratorMode";

export function setOrchestratorModeSnapshot(mode: unknown): void {
	if (mode !== "v1" && mode !== "v2") return;
	try {
		window.localStorage.setItem(STORAGE_KEY, mode);
	} catch {
		// Blocked or full storage: the heartbeat then waits for the daemon's answer.
	}
}

export function orchestratorModeSnapshot(): "v1" | "v2" | undefined {
	try {
		const mode = window.localStorage.getItem(STORAGE_KEY);
		return mode === "v1" || mode === "v2" ? mode : undefined;
	} catch {
		return undefined;
	}
}
