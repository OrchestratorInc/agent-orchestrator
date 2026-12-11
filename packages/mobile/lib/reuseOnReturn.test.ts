import { expect, it } from "vitest";
import { createReadMemo, REUSE_ON_RETURN_MS } from "./reuseOnReturn";

it("gives back what each key read, until it is old", () => {
	let now = 0;
	const memo = createReadMemo<{ allowed: boolean } | null>(() => now);
	memo.mark("a", { allowed: true });
	memo.mark("b", null);
	expect(memo.recall("a")).toEqual({ value: { allowed: true } });
	// A read that found nothing is still a read: kept as null, not as "read".
	expect(memo.recall("b")).toEqual({ value: null });
	expect(memo.recall("c")).toBeUndefined();
	now = REUSE_ON_RETURN_MS;
	expect(memo.recall("a")).toBeUndefined();
	expect(memo.fresh("b")).toBe(false);
});

it("only marks a key when no value is kept", () => {
	let now = 0;
	const memo = createReadMemo(() => now);
	memo.mark("a");
	expect(memo.fresh("a")).toBe(true);
	now = REUSE_ON_RETURN_MS - 1;
	expect(memo.fresh("a")).toBe(true);
});
