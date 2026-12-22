import type { CloudSuggestionsConfig } from "./config";
import type { SignalSnapshot, SuggestionReason } from "./types";

export interface Strain {
	/** Memory at or over memoryUsedPct, free disk space under diskFreeGb, or on battery when onBattery counts. */
	strained: boolean;
	memory: boolean;
	disk: boolean;
	battery: boolean;
	/** The facts behind it, for the card's reason line. */
	reason: SuggestionReason;
}

/** On a disk so small that the threshold is most of it, under a tenth free counts as low instead. */
const DISK_LOW_FRACTION = 0.1;

/**
 * Whether this Mac counts as strained for the worker rules. Shared by the
 * rules and by the state the app reports for `ao cloud advise`, so both use
 * one definition.
 */
export function strainOf(signals: SignalSnapshot, config: CloudSuggestionsConfig): Strain {
	const memoryUsedPct = signals.memory?.usedPct;
	const memory = memoryUsedPct !== undefined && memoryUsedPct >= config.memoryUsedPct;
	const room = signals.disk;
	const disk = room !== undefined && room.freeGb < Math.min(config.diskFreeGb, room.totalGb * DISK_LOW_FRACTION);
	const onBattery = signals.power?.onBattery === true;
	const battery = config.onBattery && onBattery;
	const reason: SuggestionReason = {};
	if (memory) reason.memoryUsedPct = memoryUsedPct;
	if (disk) reason.diskFreeGb = room.freeGb;
	if (battery) reason.onBattery = true;
	return { strained: memory || disk || battery, memory, disk, battery, reason };
}
