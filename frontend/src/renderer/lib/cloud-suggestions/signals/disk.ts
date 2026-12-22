import { defineSignal } from "./environment";

const GIB = 1024 ** 3;

/** Room on the tightest disk local agents use, as the daemon last read it. */
export const diskSignal = defineSignal({
	id: "disk",
	source: "daemon",
	freshnessMs: 0,
	read: (env) => (env.disk && env.disk.totalBytes > 0 ? { freeGb: env.disk.freeBytes / GIB, totalGb: env.disk.totalBytes / GIB } : undefined),
});
