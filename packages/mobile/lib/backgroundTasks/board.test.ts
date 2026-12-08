import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ useIsFocused: () => true }));
vi.mock("../useForeground", () => ({ useForeground: () => true }));
vi.mock("./api", () => ({ listBackgroundTasks: vi.fn() }));

import type { BackgroundTask } from "./api";
import { forgetHost, markHostStale, readRowSummary, resetBoardTasks, setHostReadings } from "./board";

const shell = (overrides: Partial<BackgroundTask> = {}): BackgroundTask => ({ id: "t1", kind: "shell", description: "npm run dev", state: "running", ...overrides });

afterEach(() => resetBoardTasks());

describe("Workers row background tasks", () => {
	it("gives each session its line from the machine's one reading", () => {
		setHostReadings("studio", [
			{ sessionId: "a", availability: "ready", tasks: [shell(), shell({ id: "t2" })] },
			{ sessionId: "b", availability: "ready", tasks: [shell({ state: "completed" })] },
			{ sessionId: "c", availability: "unavailable", tasks: [shell()] },
		]);
		expect(readRowSummary("studio", "a")).toBe("2 shells still running");
		expect(readRowSummary("studio", "b")).toBeNull();
		expect(readRowSummary("studio", "c")).toBeNull();
		// Session IDs are only unique on their own machine.
		expect(readRowSummary("laptop", "a")).toBeNull();
	});

	it("keeps the last line, marked stale, when a read fails, until the next one lands", () => {
		setHostReadings("studio", [{ sessionId: "a", availability: "ready", tasks: [shell()] }]);
		markHostStale("studio");
		expect(readRowSummary("studio", "a")).toBe("1 shell still running · stale");
		setHostReadings("studio", [{ sessionId: "a", availability: "ready", tasks: [shell()] }]);
		expect(readRowSummary("studio", "a")).toBe("1 shell still running");
	});

	it("drops a machine's lines once the board no longer reaches it", () => {
		setHostReadings("studio", [{ sessionId: "a", availability: "ready", tasks: [shell()] }]);
		forgetHost("studio");
		expect(readRowSummary("studio", "a")).toBeNull();
	});
});
