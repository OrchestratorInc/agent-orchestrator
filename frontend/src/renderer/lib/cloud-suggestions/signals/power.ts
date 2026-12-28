import type { PowerSignal } from "../types";
import { defineSignal } from "./environment";

/**
 * Power source and battery: Electron's powerMonitor says whether this Mac runs
 * on battery, the Battery API gives the level and whether it charges. Either
 * may be missing; a Mac without a battery reports full and charging.
 */
export const powerSignal = defineSignal({
	id: "power",
	source: "main",
	freshnessMs: 30_000,
	async read(env) {
		const [load, battery] = await Promise.all([env.readSystemLoad?.().catch(() => undefined), env.readBattery?.().catch(() => undefined)]);
		const power: PowerSignal = {};
		if (battery && Number.isFinite(battery.level)) {
			power.batteryPct = Math.round(Math.min(1, Math.max(0, battery.level)) * 100);
			power.charging = battery.charging;
		}
		power.onBattery = load?.onBattery ?? (power.charging === undefined ? undefined : !power.charging);
		return power;
	},
});
