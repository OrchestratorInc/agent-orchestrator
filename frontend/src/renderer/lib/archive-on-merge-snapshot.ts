// The daemon's Archive on merge setting as this renderer last read it, for the
// ao.app.active heartbeat; undefined until settings load. Kept out of
// telemetry.ts, which many tests mock with only the exports they need.
let current: boolean | undefined;

export function setArchiveOnMergeSnapshot(value: boolean | undefined): void {
	current = value;
}

export function archiveOnMergeSnapshot(): boolean | undefined {
	return current;
}
