import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	isWorkerGroupOpen,
	resetWorkerListOptionsForTests,
	setWorkerGroupOpen,
	setWorkerListDensity,
	setWorkerListSort,
	useWorkerListOptions,
} from "./worker-list-options";
import { renderHook } from "@testing-library/react";

describe("worker list options", () => {
	beforeEach(() => {
		window.localStorage.clear();
		resetWorkerListOptionsForTests();
	});
	afterEach(() => window.localStorage.clear());

	test("defaults to comfortable, most urgent first, Done folded", () => {
		const { result } = renderHook(() => useWorkerListOptions());
		expect(result.current.density).toBe("comfortable");
		expect(result.current.sort).toBe("urgency");
		expect(isWorkerGroupOpen(result.current, "needs_you")).toBe(true);
		expect(isWorkerGroupOpen(result.current, "done")).toBe(false);
	});

	test("remembers density, sort and folded groups across reloads", () => {
		setWorkerListDensity("compact");
		setWorkerListSort("name");
		setWorkerGroupOpen("done", true);
		setWorkerGroupOpen("idle", false);
		resetWorkerListOptionsForTests();
		const { result } = renderHook(() => useWorkerListOptions());
		expect(result.current.density).toBe("compact");
		expect(result.current.sort).toBe("name");
		expect(isWorkerGroupOpen(result.current, "done")).toBe(true);
		expect(isWorkerGroupOpen(result.current, "idle")).toBe(false);
	});

	test("ignores corrupt or unknown stored values", () => {
		window.localStorage.setItem("ao.inspector.workers", JSON.stringify({ density: "huge", sort: 4, groups: { done: "yes", bogus: true } }));
		resetWorkerListOptionsForTests();
		const { result } = renderHook(() => useWorkerListOptions());
		expect(result.current).toEqual({ density: "comfortable", sort: "urgency", groups: {} });
		window.localStorage.setItem("ao.inspector.workers", "{not json");
		resetWorkerListOptionsForTests();
		expect(renderHook(() => useWorkerListOptions()).result.current.density).toBe("comfortable");
	});
});
