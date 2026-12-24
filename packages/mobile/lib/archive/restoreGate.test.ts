import { describe, expect, it } from "vitest";
import { beginRestore, endRestore } from "./restoreGate";

describe("restoreGate", () => {
	// The board and an archived conversation each had their own guard, so a
	// second Restore could start while the first was in flight.
	it("lets one Restore through at a time, whichever screen asks", () => {
		expect(beginRestore("board\nmac\nold-1")).toBe(true);
		expect(beginRestore("archived-chat\nmac\nold-2")).toBe(false);
		endRestore("archived-chat\nmac\nold-2");
		expect(beginRestore("archived-chat\nmac\nold-2")).toBe(false);
		endRestore("board\nmac\nold-1");
		expect(beginRestore("archived-chat\nmac\nold-2")).toBe(true);
		endRestore("archived-chat\nmac\nold-2");
	});
});
