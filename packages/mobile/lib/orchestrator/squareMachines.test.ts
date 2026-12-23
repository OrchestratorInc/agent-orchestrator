// @vitest-environment node
import { describe, expect, it } from "vitest";
import { squareMachines } from "./squareMachines";

const on = (hostId: string, hostName: string, symbol?: "desktop") => ({ hostId, hostName, ...(symbol ? { hostAppearance: { symbol } } : {}) });

describe("squareMachines", () => {
	it("says nothing while every orchestrator runs in one place", () => {
		expect(squareMachines([on("a", "Studio"), on("a", "Studio")]).size).toBe(0);
	});
	it("names each machine without its owner, unless that leaves two alike", () => {
		expect([...squareMachines([on("a", "Priya's MacBook Pro"), on("b", "Studio", "desktop")]).values()]).toEqual([{ name: "MacBook Pro", symbol: "laptop" }, { name: "Studio", symbol: "desktop" }]);
		expect([...squareMachines([on("a", "Priya’s MacBook Pro"), on("b", "Sam’s MacBook Pro")]).values()].map((machine) => machine.name)).toEqual(["Priya’s MacBook Pro", "Sam’s MacBook Pro"]);
	});
});
