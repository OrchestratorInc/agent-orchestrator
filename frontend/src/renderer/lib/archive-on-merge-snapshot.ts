// The daemon's Archive on merge and Orchestrator mode settings as this renderer last read them, for the
// ao.app.active heartbeat; undefined until settings load. Kept out of
// telemetry.ts, which many tests mock with only the exports they need.
let current: boolean | undefined;
let markSettingsRead: () => void = () => {};
const settingsRead = new Promise<void>((resolve) => {
	markSettingsRead = resolve;
});

export function setArchiveOnMergeSnapshot(value: boolean | undefined): void {
	current = value;
	markSettingsRead();
}

/** Resolves once this renderer first read the local settings, or after timeoutMs when that read fails. */
export function localSettingsRead(timeoutMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([settingsRead, new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]).finally(() => clearTimeout(timer));
}

export function archiveOnMergeSnapshot(): boolean | undefined {
	return current;
}

let orchestratorMode: "v1" | "v2" | undefined;

export function setOrchestratorModeSnapshot(value: unknown): void {
	orchestratorMode = value === "v1" || value === "v2" ? value : undefined;
	markSettingsRead();
}

export function orchestratorModeSnapshot(): "v1" | "v2" | undefined {
	return orchestratorMode;
}
