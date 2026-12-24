import { describe, expect, it } from "vitest";

import { orchestratorEmptyHeading, orchestratorIdlePlaceholder } from "./orchestratorChatCopy";

describe("orchestrator chat copy", () => {
	it("asks an empty orchestrator for its first task until the project has workers", () => {
		expect(orchestratorEmptyHeading({ hasWorkers: false })).toBe("Give your orchestrator its first task");
		expect(orchestratorEmptyHeading({ hasWorkers: true })).toBe("What should your agents work on?");
	});

	it("leaves a worker's empty chat on the default heading", () => {
		expect(orchestratorEmptyHeading(undefined)).toBeUndefined();
	});

	it("never calls an orchestrator a worker in the composer", () => {
		expect(orchestratorIdlePlaceholder(true, true)).toBe("Describe a task, or several at once");
		expect(orchestratorIdlePlaceholder(true, false)).toBe("Message the orchestrator…");
		expect(orchestratorIdlePlaceholder(false, true)).toBeUndefined();
	});
});
