import { describe, expect, it } from "vitest";
import { isExpectedTimeout, markExpectedTimeout, reserveException } from "./reported-errors";

describe("expected timeouts", () => {
	it("keeps a caller's own deadline out of reports, and only that one", () => {
		const ours = new DOMException("The operation timed out.", "TimeoutError");
		const other = new DOMException("The operation timed out.", "TimeoutError");
		markExpectedTimeout(ours);
		expect(isExpectedTimeout(ours)).toBe(true);
		expect(reserveException(ours)).toBe(false);
		expect(isExpectedTimeout(other)).toBe(false);
		expect(reserveException(other)).toBe(true);
	});
});
