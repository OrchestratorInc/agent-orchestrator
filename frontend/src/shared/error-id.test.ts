import { describe, expect, it } from "vitest";
import { AoError, sentryErrorCode } from "../../../packages/shared/telemetry/ao-error";
import { errorIdOf, formatErrorId, parseErrorId } from "../../../packages/shared/telemetry/error-id";

// Made-up IDs. No real ID exists yet.
const INNER = "1418000121";
const OUTER = "1108000300";

describe("parseErrorId", () => {
	it.each([
		["1418000121", "1418000121"],
		["1-418-0001-21", "1418000121"],
		["9999999999", "9999999999"],
	])("accepts %s", (input, plain) => {
		expect(parseErrorId(input)).toBe(plain);
	});

	it.each([
		"0418000121",
		"141800012",
		"14180001211",
		"141800012a",
		"1 418 0001 21",
		"WORKSPACE_CREATE_FAILED",
		"",
		"----------",
		1418000121,
		null,
		undefined,
		{ errorId: "1418000121" },
	])("rejects %j", (input) => {
		expect(parseErrorId(input)).toBeUndefined();
	});
});

describe("formatErrorId", () => {
	it("groups the ID as codebase, area, place and cause", () => {
		const id = parseErrorId("1418000121");
		expect(id && formatErrorId(id)).toBe("1-418-0001-21");
	});

	it("round-trips through parseErrorId", () => {
		const id = parseErrorId("2005000700");
		expect(id && parseErrorId(formatErrorId(id))).toBe("2005000700");
	});
});

describe("errorIdOf", () => {
	it("reads the ID from an error and from a plain response body", () => {
		expect(errorIdOf(Object.assign(new Error("x"), { errorId: INNER }))).toBe(INNER);
		expect(errorIdOf({ error: "conflict", code: "WORKSPACE_CREATE_FAILED", message: "x", errorId: INNER })).toBe(INNER);
	});

	it("returns the deepest ID on a cause chain", () => {
		const place = Object.assign(new Error("place"), { errorId: INNER });
		const middle = new Error("middle", { cause: place });
		const top = Object.assign(new Error("top", { cause: middle }), { errorId: OUTER });
		expect(errorIdOf(top)).toBe(INNER);
	});

	it("finds a daemon error body kept as the cause", () => {
		const thrown = new Error("could not create the worktree", { cause: { code: "WORKSPACE_CREATE_FAILED", errorId: INNER } });
		expect(errorIdOf(thrown)).toBe(INNER);
	});

	it("skips values that are not error IDs", () => {
		const place = Object.assign(new Error("place"), { errorId: "not-an-id" });
		const top = Object.assign(new Error("top", { cause: place }), { errorId: OUTER });
		expect(errorIdOf(top)).toBe(OUTER);
	});

	it("returns undefined when there is no ID", () => {
		expect(errorIdOf(new Error("x", { cause: new Error("y") }))).toBeUndefined();
		expect(errorIdOf(undefined)).toBeUndefined();
		expect(errorIdOf(null)).toBeUndefined();
		expect(errorIdOf("1418000121")).toBeUndefined();
	});

	it("stops on a cause cycle and past 16 levels", () => {
		const a: { cause?: unknown; errorId?: string } = { errorId: INNER };
		const b = { cause: a };
		a.cause = b;
		expect(errorIdOf(a)).toBe(INNER);

		let deep: unknown = Object.assign(new Error("bottom"), { errorId: INNER });
		for (let i = 0; i < 20; i++) deep = new Error(`level ${i}`, { cause: deep });
		expect(errorIdOf(deep)).toBeUndefined();
	});

	it("survives a getter that throws", () => {
		const hostile = Object.defineProperty({}, "errorId", {
			get() {
				throw new Error("no");
			},
		});
		expect(errorIdOf(hostile)).toBeUndefined();
	});
});

describe("AoError", () => {
	it("carries an error ID given at the place", () => {
		const id = parseErrorId(INNER);
		const cause = new Error("disk");
		const error = new AoError("ATTACHMENT_STAGING_UNAVAILABLE", "Attachment staging is unavailable", { cause, errorId: id });
		expect(error.errorId).toBe(INNER);
		expect(errorIdOf(error)).toBe(INNER);
		expect(error.cause).toBe(cause);
		expect(error.message).toBe("Attachment staging is unavailable");
		expect(sentryErrorCode(error)).toBe("ATTACHMENT_STAGING_UNAVAILABLE");
	});

	it("has no errorId property when none was given", () => {
		const error = new AoError("SESSION_MOVE_FAILED", "x");
		expect("errorId" in error).toBe(false);
		expect(errorIdOf(error)).toBeUndefined();
	});
});
