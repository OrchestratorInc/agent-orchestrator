// @vitest-environment node
import { describe, expect, it } from "vitest";
import { setUnsavedFileQuitGuard, unsavedFileQuitGuard } from "./unsaved-file-guard";

describe("unsaved file quit guard", () => {
	it("keeps the newest guard when an older one is removed", () => {
		const first = async () => true;
		const second = async () => false;
		const removeFirst = setUnsavedFileQuitGuard(first);
		const removeSecond = setUnsavedFileQuitGuard(second);
		removeFirst();
		expect(unsavedFileQuitGuard()).toBe(second);
		removeSecond();
		expect(unsavedFileQuitGuard()).toBeNull();
	});
});
