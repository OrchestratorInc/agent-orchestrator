import type { CloudSuggestionsConfig } from "./config";
import type { SignalSnapshot, SuggestionReason } from "./types";

export interface Strain {
	/** Memory at or over memoryUsedPct, or on battery when onBattery counts. */
	strained: boolean;
	memory: boolean;
	battery: boolean;
	/** The facts behind it, for the card's reason line. */
	reason: SuggestionReason;
}

/**
 * Whether this Mac counts as strained for the worker rules. Shared by the
 * rules and by the state the app reports for `ao cloud advise`, so both use
 * one definition.
 */
export function strainOf(signals: SignalSnapshot, config: CloudSuggestionsConfig): Strain {
	const memoryUsedPct = signals.memory?.usedPct;
	const memory = memoryUsedPct !== undefined && memoryUsedPct >= config.memoryUsedPct;
	const onBattery = signals.power?.onBattery === true;
	const battery = config.onBattery && onBattery;
	const reason: SuggestionReason = {};
	if (memory) reason.memoryUsedPct = memoryUsedPct;
	if (battery) reason.onBattery = true;
	return { strained: memory || battery, memory, battery, reason };
}
