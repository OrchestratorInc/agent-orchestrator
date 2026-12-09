import { defineSignal } from "./environment";

/**
 * macOS thermal state (main process). No built-in rule reads it yet; it is
 * reported to `ao cloud advise` so an agent can weigh it, and a rule can use it
 * by listing "thermal" in its signals.
 */
export const thermalSignal = defineSignal({
	id: "thermal",
	source: "main",
	freshnessMs: 30_000,
	async read(env) {
		return (await env.readSystemLoad?.())?.thermal;
	},
});
