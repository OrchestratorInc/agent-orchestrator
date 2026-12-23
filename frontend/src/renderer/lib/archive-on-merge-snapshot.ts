// The daemon's Archive on merge and Orchestrator mode settings as this renderer last read them, for the
// ao.app.active heartbeat; undefined until settings load. Kept out of
// telemetry.ts, which many tests mock with only the exports they need.
let current: boolean | undefined;

export function setArchiveOnMergeSnapshot(value: boolean | undefined): void {
	current = value;
}

export function archiveOnMergeSnapshot(): boolean | undefined {
	return current;
}

let orchestratorMode: "v1" | "v2" | undefined;

export function setOrchestratorModeSnapshot(value: unknown): void {
	orchestratorMode = value === "v1" || value === "v2" ? value : undefined;
}

export function orchestratorModeSnapshot(): "v1" | "v2" | undefined {
	return orchestratorMode;
}
