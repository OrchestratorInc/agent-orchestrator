import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWakeOnCredits } from "./credits";

vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), success: vi.fn(), warning: vi.fn() } }));

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
});

function renderWake(onCredits: boolean, limitRefused: boolean) {
	const retry = vi.fn();
	function Probe(props: { onCredits: boolean; limitRefused: boolean }) {
		useWakeOnCredits(props.onCredits, props.limitRefused, retry);
		return null;
	}
	act(() => { renderer = create(createElement(Probe, { onCredits, limitRefused })); });
	return { retry, update: (next: { onCredits: boolean; limitRefused: boolean }) => act(() => renderer?.update(createElement(Probe, next))) };
}

describe("useWakeOnCredits", () => {
	it("wakes a session the usage limit refused once credits turn on", () => {
		const { retry, update } = renderWake(false, true);
		expect(retry).not.toHaveBeenCalled();
		update({ onCredits: true, limitRefused: true });
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("doesn't retry again while credits stay on and the refusal stands", () => {
		const { retry, update } = renderWake(false, true);
		update({ onCredits: true, limitRefused: true });
		update({ onCredits: true, limitRefused: false });
		update({ onCredits: true, limitRefused: true });
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("leaves a session alone that wasn't refused for the limit", () => {
		const { retry, update } = renderWake(false, false);
		update({ onCredits: true, limitRefused: false });
		expect(retry).not.toHaveBeenCalled();
	});

	it("doesn't retry on mount when credits were already on", () => {
		const { retry } = renderWake(true, true);
		expect(retry).not.toHaveBeenCalled();
	});
});
