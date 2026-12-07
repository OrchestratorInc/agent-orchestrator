import { describe, expect, it } from "vitest";
import type { AgentReadinessSnapshot } from "./useAgentReadinessQuery";
import { SIGNED_IN_FOCUS_RECHECK_MS, focusReadinessIds } from "./useAgentReadinessQuery";

const now = Date.parse("2026-12-07T12:00:00Z");
const unusedSignedIn = (id: string, state: string, ageMs: number) =>
	({
		id,
		label: id,
		usageCount: 0,
		effectiveReadiness: "ready",
		installation: { state: "installed", freshness: "fresh", checkedAt: new Date(now - ageMs).toISOString(), reasonCode: "installed" },
		authentication: { state, freshness: "fresh", checkedAt: new Date(now - ageMs).toISOString(), reasonCode: state },
	}) as unknown as AgentReadinessSnapshot;

describe("focusReadinessIds", () => {
	it("re-checks an unused, signed-in agent once its last sign-in check is an hour old", () => {
		const agents = [
			unusedSignedIn("authorized-59m", "authorized", SIGNED_IN_FOCUS_RECHECK_MS - 60_000),
			unusedSignedIn("authorized-60m", "authorized", SIGNED_IN_FOCUS_RECHECK_MS),
			unusedSignedIn("configured-3h", "configured", 3 * SIGNED_IN_FOCUS_RECHECK_MS),
		];
		expect(focusReadinessIds(agents, now)).toEqual(["authorized-60m", "configured-3h"]);
	});
});
