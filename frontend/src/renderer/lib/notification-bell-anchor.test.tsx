import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { ringNotificationBell, useNotificationBellRing } from "./notification-bell-anchor";
import { showNotificationToast } from "./notification-toast";

/** A bell icon whose swings are recorded: jsdom has no Web Animations. */
function bellIcon() {
	const element = document.createElement("span");
	const swings: { playState: string; cancel: ReturnType<typeof vi.fn> }[] = [];
	const animate = vi.fn((keyframes: Keyframe[], options: KeyframeAnimationOptions) => {
		const swing = { playState: "running", cancel: vi.fn(), keyframes, options };
		swings.push(swing);
		return swing as unknown as Animation;
	});
	element.animate = animate as unknown as typeof element.animate;
	return { element, animate, swings };
}

function reduceMotion(reduce: boolean) {
	window.matchMedia = vi.fn().mockReturnValue({ matches: reduce }) as unknown as typeof window.matchMedia;
}

describe("the notification bell's ring", () => {
	const originalMatchMedia = window.matchMedia;
	beforeEach(() => {
		reduceMotion(false);
		useUiStore.setState({ developerMode: true, notificationsRevamp: true });
	});
	afterEach(() => {
		window.matchMedia = originalMatchMedia;
		useUiStore.getState().clearGlobalToast();
		useUiStore.setState({ developerMode: false, notificationsRevamp: false });
	});

	it("swings the bell from rest and back to rest, moving only its rotation", () => {
		const { element, animate } = bellIcon();
		renderHook(() => useNotificationBellRing({ current: element }, true));
		ringNotificationBell();

		expect(animate).toHaveBeenCalledOnce();
		const [keyframes, options] = animate.mock.calls[0];
		expect(keyframes[0]).toEqual({ transform: "rotate(0.00deg)" });
		expect(keyframes.at(-1)).toEqual({ transform: "rotate(0.00deg)" });
		expect(keyframes.every((frame) => Object.keys(frame).join() === "transform")).toBe(true);
		expect(options.duration).toBeGreaterThan(0);
	});

	it("lets a swing finish instead of restarting it when another popup arrives", () => {
		const { element, animate, swings } = bellIcon();
		renderHook(() => useNotificationBellRing({ current: element }, true));
		ringNotificationBell();
		ringNotificationBell();
		expect(animate).toHaveBeenCalledOnce();

		swings[0].playState = "finished";
		ringNotificationBell();
		expect(animate).toHaveBeenCalledTimes(2);
	});

	it("keeps the bell still with reduced motion, or without the Notifications revamp", () => {
		const { element, animate } = bellIcon();
		const { unmount } = renderHook(() => useNotificationBellRing({ current: element }, false));
		ringNotificationBell();
		unmount();

		reduceMotion(true);
		renderHook(() => useNotificationBellRing({ current: element }, true));
		ringNotificationBell();
		expect(animate).not.toHaveBeenCalled();
	});

	it("stops the swing when the bell goes away", () => {
		const { element, swings } = bellIcon();
		const { unmount } = renderHook(() => useNotificationBellRing({ current: element }, true));
		ringNotificationBell();
		unmount();
		expect(swings[0].cancel).toHaveBeenCalledOnce();
	});

	it("rings for a new popup, not for one already up being updated", () => {
		const { element, animate, swings } = bellIcon();
		renderHook(() => useNotificationBellRing({ current: element }, true));

		showNotificationToast({ id: "r1", type: "pr_merged", title: "PR merged" }, undefined);
		expect(animate).toHaveBeenCalledOnce();
		swings[0].playState = "finished";

		showNotificationToast({ id: "r1", type: "pr_merged", title: "PR merged" }, undefined);
		expect(animate).toHaveBeenCalledOnce();

		showNotificationToast({ id: "r2", type: "needs_input", title: "Needs input" }, undefined);
		expect(animate).toHaveBeenCalledTimes(2);
	});
});
