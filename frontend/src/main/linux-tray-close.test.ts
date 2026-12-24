// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createLinuxTrayCloseGate } from "./linux-tray-close";

function setup() {
	const answers: ((hasHost: boolean) => void)[] = [];
	const close = vi.fn();
	const minimize = vi.fn();
	const gate = createLinuxTrayCloseGate({
		hasTrayHost: () => new Promise((resolve) => answers.push(resolve)),
		close,
		minimize,
	});
	const answer = async (index: number, hasHost: boolean) => {
		answers[index](hasHost);
		await Promise.resolve();
	};
	return { answers, answer, close, minimize, gate };
}

describe("createLinuxTrayCloseGate", () => {
	it("closes once with a tray host and lets that close through", async () => {
		const { answers, answer, close, minimize, gate } = setup();
		expect(gate.intercept()).toBe(true);
		expect(gate.intercept()).toBe(true);
		expect(answers).toHaveLength(1);
		await answer(0, true);
		expect(close).toHaveBeenCalledTimes(1);
		expect(minimize).not.toHaveBeenCalled();
		expect(gate.intercept()).toBe(false);
	});

	it("minimizes without a tray host and asks again on the next close", async () => {
		const { answers, answer, close, minimize, gate } = setup();
		gate.intercept();
		await answer(0, false);
		expect(minimize).toHaveBeenCalledTimes(1);
		expect(close).not.toHaveBeenCalled();
		expect(gate.intercept()).toBe(true);
		expect(answers).toHaveLength(2);
	});

	it.each([true, false])("ignores a late answer (%s) after the user reopened the window", async (hasHost) => {
		const { answer, close, minimize, gate } = setup();
		gate.intercept();
		gate.reset();
		gate.intercept();
		await answer(0, hasHost);
		expect(close).not.toHaveBeenCalled();
		expect(minimize).not.toHaveBeenCalled();
		await answer(1, true);
		expect(close).toHaveBeenCalledTimes(1);
	});
});
