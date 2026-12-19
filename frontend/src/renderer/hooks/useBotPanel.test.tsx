import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { useBotPanel } from "./useBotPanel";

describe("useBotPanel", () => {
	beforeEach(() => {
		useUiStore.setState({ botPanels: {} });
	});

	it("finds the panel as it was left when the bot's page opens again", () => {
		const first = renderHook(() => useBotPanel("b1", false, vi.fn()));
		expect(first.result.current[0]).toBe(false);
		act(() => first.result.current[1](true));
		expect(first.result.current[0]).toBe(true);
		// Off to a session the bot started: the bot's page goes away.
		first.unmount();
		// Back through the crumb or the sidebar, with no ?panel in the address.
		const again = renderHook(() => useBotPanel("b1", false, vi.fn()));
		expect(again.result.current[0]).toBe(true);
	});

	it("keeps each bot's panel apart", () => {
		const one = renderHook(() => useBotPanel("b1", false, vi.fn()));
		act(() => one.result.current[1](true));
		expect(renderHook(() => useBotPanel("b2", false, vi.fn())).result.current[0]).toBe(false);
	});

	it("opens it once from ?panel=true, saves that and drops the link", () => {
		const dropLink = vi.fn();
		const { result, rerender } = renderHook(({ link }) => useBotPanel("b1", link, dropLink), { initialProps: { link: true } });
		expect(result.current[0]).toBe(true);
		expect(dropLink).toHaveBeenCalledTimes(1);
		rerender({ link: false });
		expect(result.current[0]).toBe(true);
		act(() => result.current[1](false));
		expect(result.current[0]).toBe(false);
	});
});
