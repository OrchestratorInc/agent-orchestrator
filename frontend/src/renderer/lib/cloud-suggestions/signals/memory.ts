import { defineSignal } from "./environment";

/** Memory used, in percent: memory-pressure aware on macOS (main process). */
export const memorySignal = defineSignal({
	id: "memory",
	source: "main",
	freshnessMs: 10_000,
	async read(env) {
		const load = await env.readSystemLoad?.();
		if (!load) return undefined;
		return load.memory.pressure ? { usedPct: load.memory.usedPct, pressure: load.memory.pressure } : { usedPct: load.memory.usedPct };
	},
});
