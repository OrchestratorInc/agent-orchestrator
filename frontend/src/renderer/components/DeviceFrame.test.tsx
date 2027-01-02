import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DeviceChrome } from "../lib/device-chrome";
import { MOTION_MS } from "../lib/motion";
import { DeviceFrame, deviceFrameKind } from "./DeviceFrame";

describe("deviceFrameKind", () => {
	it("tells tablets from phones by name, then by the screen's shape", () => {
		expect(deviceFrameKind("ios", "iPad Pro 13-inch (M5)")).toBe("ipad");
		expect(deviceFrameKind("ios", "My sim", 1668 / 2420)).toBe("ipad");
		expect(deviceFrameKind("ios", "iPhone 17 Pro", 1206 / 2622)).toBe("iphone");
		expect(deviceFrameKind("android", "Pixel Tablet")).toBe("android-tablet");
		expect(deviceFrameKind("android", "Pixel 9", 1080 / 2400)).toBe("android-phone");
	});

	it("keeps a device named an iPhone a phone however wide its screen", () => {
		expect(deviceFrameKind("ios", "iPhone Duo", 1398 / 2034)).toBe("iphone");
	});
});

describe("an Apple frame changing shape", () => {
	const part = (width: number, height: number) => ({ x: 0, y: 0, width, height });
	const chrome = (identifier: string, width: number, height: number): DeviceChrome => ({
		identifier,
		frame: { width, height },
		body: part(width, height),
		screen: part(width, height),
		screenCornerRadii: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
		art: { image: "PhoneComposite" },
		buttons: [],
	});
	const cover = chrome("phone15", 532, 715);
	const inner = chrome("phone14", 680, 944);
	// Laid out as the panel would: the folded Duo narrow, the open one wide and on its side.
	const sizes: Record<string, { width: number; height: number }> = { phone15: { width: 200, height: 270 }, phone14: { width: 400, height: 290 } };
	const animate = vi.fn();
	const frame = (apple: DeviceChrome, turn: 0 | 90, screen = "screen") => (
		<DeviceFrame apple={{ chrome: apple, image: () => "", onBroken: () => {}, turn }} kind="iphone">
			<div>{screen}</div>
		</DeviceFrame>
	);
	const setUp = (reduced: boolean) => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const size = sizes[this.dataset.deviceChrome ?? ""] ?? { width: 0, height: 0 };
			return { ...size, x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, toJSON: () => size } as DOMRect;
		});
		Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
		vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: reduced })));
	};
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		animate.mockReset();
		delete (HTMLElement.prototype as { animate?: unknown }).animate;
	});

	it("starts the opened Duo at the folded one's size and settles it into its own", () => {
		setUp(false);
		const { rerender } = render(frame(cover, 0));
		rerender(frame(cover, 0, "the same device, redrawn"));
		expect(animate).not.toHaveBeenCalled();
		rerender(frame(inner, 90));
		expect(animate).toHaveBeenCalledTimes(1);
		const [keyframes] = animate.mock.calls[0] as [Keyframe[]];
		expect(keyframes[0]).toMatchObject({ transform: `scale(${200 / 400}, ${270 / 290})` });
		expect(keyframes.at(-1)).toMatchObject({ transform: "none", opacity: 1 });
	});

	it("swaps at once under reduced motion", () => {
		setUp(true);
		const { rerender } = render(frame(cover, 0));
		rerender(frame(inner, 90));
		expect(animate).not.toHaveBeenCalled();
	});
});

describe("an iPhone Duo moving between its displays", () => {
	const part = (width: number, height: number) => ({ x: 0, y: 0, width, height });
	const chrome = (identifier: string, screenId: number, width: number, height: number): DeviceChrome => ({
		identifier,
		screenId,
		frame: { width, height },
		body: part(width, height),
		screen: part(width, height),
		screenCornerRadii: { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 },
		art: { image: "PhoneComposite" },
		buttons: [],
	});
	const cover = chrome("phone15", 1, 532, 715);
	const inner = chrome("phone14", 3, 680, 944);
	// A narrow panel: the folded Duo, upright, is drawn larger than the open one on its side.
	const sizes: Record<string, { width: number; height: number }> = { phone15: { width: 300, height: 403 }, phone14: { width: 400, height: 288 } };
	let finish: () => void = () => {};
	const animate = vi.fn();
	const frame = (apple: DeviceChrome, turn: 0 | 90) => (
		<DeviceFrame apple={{ chrome: apple, image: () => "", onBroken: () => {}, turn }} kind="iphone">
			<div>live screen</div>
		</DeviceFrame>
	);
	const setUp = (reduced: boolean) => {
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			const size = sizes[this.dataset.deviceChrome ?? ""] ?? { width: 0, height: 0 };
			return { ...size, x: 0, y: 0, top: 0, left: 0, right: size.width, bottom: size.height, toJSON: () => size } as DOMRect;
		});
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});
		animate.mockImplementation(() => ({ finished, cancel: vi.fn() }));
		Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
		vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: reduced })));
	};
	// Each call's element, keyframes and options, the element named by its part of the fold.
	const calls = () =>
		(animate.mock.contexts as HTMLElement[]).map((element, index) => {
			const [keyframes, options] = animate.mock.calls[index] as [Keyframe[], KeyframeAnimationOptions];
			const name = element.dataset.deviceFold ? "whole" : element.dataset.deviceFoldFlap !== undefined ? "flap" : "under";
			return { name, from: keyframes[0], to: keyframes.at(-1), duration: options.duration };
		});
	const live = () => screen.getByText("live screen").closest("[data-device-frame] > div");
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		animate.mockReset();
		delete (HTMLElement.prototype as { animate?: unknown }).animate;
	});

	it("folds the left half over the right while the device moves to the closed frame's place, and shows the live screen after", async () => {
		setUp(false);
		const { container, rerender } = render(frame(inner, 90));
		rerender(frame(cover, 0));
		expect(container.querySelector("[data-device-fold]")).toHaveAttribute("data-device-fold", "closing");
		expect(container.querySelector("[data-device-fold]")).toHaveAttribute("aria-hidden", "true");
		expect(live()).toHaveClass("invisible");
		// The cover fills the right half (200 of the open 400) and grows onto the 300-wide closed frame.
		expect(calls()).toEqual([
			{ name: "flap", from: { transform: "rotateY(0deg)" }, to: { transform: "rotateY(180deg)" }, duration: MOTION_MS.panel + MOTION_MS.quick },
			{ name: "whole", from: { transform: "none" }, to: { transform: "translateX(-150px) scale(1.5)" }, duration: MOTION_MS.panel + MOTION_MS.quick },
			{ name: "under", from: { opacity: 1 }, to: { opacity: 0 }, duration: MOTION_MS.panel + MOTION_MS.quick },
		]);
		await act(async () => finish());
		expect(container.querySelector("[data-device-fold]")).toBeNull();
		expect(live()).not.toHaveClass("invisible");
	});

	it("opens the same way backwards", () => {
		setUp(false);
		const { container, rerender } = render(frame(cover, 0));
		rerender(frame(inner, 90));
		expect(container.querySelector("[data-device-fold]")).toHaveAttribute("data-device-fold", "opening");
		expect(calls()).toEqual([
			{ name: "flap", from: { transform: "rotateY(180deg)" }, to: { transform: "rotateY(0deg)" }, duration: MOTION_MS.panel + MOTION_MS.quick },
			{ name: "whole", from: { transform: "translateX(-150px) scale(1.5)" }, to: { transform: "none" }, duration: MOTION_MS.panel + MOTION_MS.quick },
			{ name: "under", from: { opacity: 0 }, to: { opacity: 1 }, duration: MOTION_MS.panel + MOTION_MS.quick },
		]);
	});

	it("swaps displays at once under reduced motion", () => {
		setUp(true);
		const { container, rerender } = render(frame(inner, 90));
		rerender(frame(cover, 0));
		expect(container.querySelector("[data-device-fold]")).toBeNull();
		expect(animate).not.toHaveBeenCalled();
		expect(live()).not.toHaveClass("invisible");
	});
});
