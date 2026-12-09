import { defineSignal } from "./environment";

/** The "Keep awake with lid closed" setting (daemon). */
export const lidClosedSignal = defineSignal({
	id: "lidClosedKeepAwake",
	source: "daemon",
	freshnessMs: 0,
	read: (env) => env.lidClosedKeepAwake,
});
