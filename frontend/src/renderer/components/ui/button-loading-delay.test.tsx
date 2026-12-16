import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOADING_DELAY_MS, setLoadingDelayForTest } from "../../lib/loading-delay";
import { Button } from "./button";

describe("Button loading delay", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setLoadingDelayForTest(LOADING_DELAY_MS);
	});
	afterEach(() => vi.useRealTimers());

	const save = (loading: boolean) => <Button loading={loading}>{loading ? "Saving…" : "Save"}</Button>;

	it("blocks clicks at once and holds the resting label until the delay passes", () => {
		const { container, rerender } = render(save(false));
		const button = container.querySelector("button")!;
		rerender(save(true));
		expect(button).toBeDisabled();
		expect(button).toHaveAttribute("aria-busy", "true");
		expect(button).toHaveTextContent(/^Save$/);
		act(() => vi.advanceTimersByTime(LOADING_DELAY_MS));
		expect(button).toHaveTextContent(/^Saving$/);
		expect(button.querySelector(".session-spinner")).toBeInTheDocument();
		rerender(save(false));
		expect(button).toHaveTextContent(/^Save$/);
		expect(button).toBeEnabled();
	});

	it("never shows the spinner for an action that finishes first", () => {
		const { container, rerender } = render(save(false));
		rerender(save(true));
		act(() => vi.advanceTimersByTime(LOADING_DELAY_MS - 1));
		rerender(save(false));
		act(() => vi.advanceTimersByTime(LOADING_DELAY_MS));
		expect(container.querySelector(".session-spinner")).not.toBeInTheDocument();
		expect(container.querySelector("button")).toHaveTextContent(/^Save$/);
	});

	it("shows a button that mounts already loading straight away", () => {
		const { container } = render(save(true));
		expect(container.querySelector(".session-spinner")).toBeInTheDocument();
	});
});
