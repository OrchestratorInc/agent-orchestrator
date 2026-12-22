

export function openCloudUpgrade(_source: string, _now?: number): void {
	throw new Error("Only local projects are available.");
}
export function noteUpgradeSignIn(_now?: number): void {}
export function takeUpgradeSignIn(_now?: number): boolean { return false; }
