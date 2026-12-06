import { useImperativeHandle, type Ref } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({
	announce: vi.fn(),
	reduceMotion: false,
	showSnackbar: vi.fn(),
	hostMounts: 0,
}));
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		AccessibilityInfo: { announceForAccessibility: fixtures.announce },
		Platform: { OS: "ios" },
		Pressable: host("Pressable"),
		StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 0.33 },
		Text: host("Text"),
		View: host("View"),
	};
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	const fade = (name: string) => ({ duration: (ms: number) => ({ name, ms }) });
	return {
		default: { View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("AnimatedView", props, children) },
		FadeIn: fade("FadeIn"),
		FadeOut: fade("FadeOut"),
	};
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }) }));
vi.mock("@expo/ui/jetpack-compose", async () => {
	const React = await import("react");
	return {
		Host: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("ComposeHost", props, children),
		SnackbarHost: ({ ref }: { ref?: Ref<unknown> }) => {
			useImperativeHandle(ref, () => ({ showSnackbar: fixtures.showSnackbar }));
			React.useEffect(() => { fixtures.hostMounts++; }, []);
			return React.createElement("SnackbarHost");
		},
	};
});
vi.mock("./AppSymbol", async () => {
	const React = await import("react");
	return { AppSymbol: (props: object) => React.createElement("AppSymbol", props) };
});
vi.mock("./useReducedMotion", () => ({ useReducedMotion: () => fixtures.reduceMotion }));
vi.mock("./ThemeProvider", async () => {
	const { darkTheme } = await import("./theme");
	return {
		useTheme: () => darkTheme,
		useThemedStyles: (factory: (theme: unknown) => unknown) => factory(darkTheme),
		useThemeState: () => ({ scheme: "dark" }),
	};
});

import { ToastHost } from "./Toast";
import { ToastHost as AndroidToastHost } from "./Toast.android";
import type { ToastController } from "./Toast.types";
import { BANNER_MS } from "./motion";
import { useToast } from "./useToast";

let renderer: ReactTestRenderer | undefined;
let toast!: ToastController;

function Screen({ android = false, bottomOffset }: { android?: boolean; bottomOffset?: number }) {
	toast = useToast();
	return android ? <AndroidToastHost toast={toast} bottomOffset={bottomOffset} /> : <ToastHost toast={toast} bottomOffset={bottomOffset} />;
}

function render(element: React.ReactElement): ReactTestRenderer {
	act(() => {
		renderer = create(element);
	});
	return renderer!;
}

function hud() {
	return renderer!.root.findAllByType("AnimatedView" as never)[0];
}

beforeEach(() => {
	vi.useFakeTimers();
	fixtures.announce.mockClear();
	fixtures.reduceMotion = false;
	fixtures.showSnackbar.mockReset();
	fixtures.showSnackbar.mockResolvedValue("dismissed");
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
});

describe("useToast", () => {
	it("hides a message only while it is still the one showing", () => {
		render(<Screen />);
		act(() => toast.show("Path copied."));
		const first = toast.current!;
		act(() => toast.show("Path copied."));
		expect(toast.current!.id).not.toBe(first.id);
		act(() => toast.hide(first.id));
		expect(toast.current?.text).toBe("Path copied.");
		expect(toast.current).toMatchObject({ duration: "short", tone: "neutral", dismissible: false });
		act(() => toast.hide());
		expect(toast.current).toBeUndefined();
	});
});

describe("ToastHost on iOS", () => {
	it("fades the HUD in, announces it, and takes it down after it has been read", () => {
		render(<Screen />);
		expect(hud()).toBeUndefined();
		act(() => toast.show("Comment added to the review."));
		expect(hud().props.entering).toEqual({ name: "FadeIn", ms: BANNER_MS });
		expect(fixtures.announce).toHaveBeenCalledExactlyOnceWith("Comment added to the review.");
		act(() => { vi.advanceTimersByTime(2_999); });
		expect(toast.current).toBeDefined();
		act(() => { vi.advanceTimersByTime(1); });
		expect(toast.current).toBeUndefined();
		expect(hud()).toBeUndefined();
	});

	it("keeps a long message up for longer", () => {
		render(<Screen />);
		act(() => toast.show("Studio Mac is offline, so its notifications were not cleared.", { duration: "long" }));
		act(() => { vi.advanceTimersByTime(3_000); });
		expect(toast.current).toBeDefined();
		act(() => { vi.advanceTimersByTime(3_000); });
		expect(toast.current).toBeUndefined();
	});

	it("holds still under Reduce Motion", () => {
		fixtures.reduceMotion = true;
		render(<Screen />);
		act(() => toast.show("Path copied."));
		expect(hud().props.entering).toBeUndefined();
		expect(hud().props.exiting).toBeUndefined();
	});

	// Something the person must act on ("Pick it again") stays until they close
	// it, and only then is the HUD touchable: its close button needs the touch.
	it("keeps a persistent message until it's closed, with a close button", () => {
		render(<Screen />);
		act(() => toast.show("The connection dropped before a.png reached the page. Pick it again.", { persistent: true, tone: "warning" }));
		act(() => { vi.advanceTimersByTime(120_000); });
		expect(toast.current?.text).toContain("Pick it again");
		expect(renderer!.root.findAllByType("View" as never)[0].props.pointerEvents).toBe("box-none");
		const close = renderer!.root.findAllByType("Pressable" as never).find((node) => node.props.accessibilityLabel === "Dismiss")!;
		expect(close.props.accessibilityRole).toBe("button");
		act(() => close.props.onPress());
		expect(toast.current).toBeUndefined();
		expect(renderer!.root.findAllByType("View" as never)[0].props.pointerEvents).toBe("none");
	});

	it("never takes a touch", () => {
		render(<Screen />);
		expect(renderer!.root.findAllByType("View" as never)[0].props.pointerEvents).toBe("none");
	});
});

describe("ToastHost on Android", () => {
	it("shows each message as a Material snackbar and clears it once Compose dismisses it", async () => {
		render(<Screen android />);
		await act(async () => toast.show("Path copied."));
		expect(fixtures.showSnackbar).toHaveBeenCalledExactlyOnceWith({ message: "Path copied.", duration: "short", withDismissAction: false });
		expect(toast.current).toBeUndefined();
		expect(fixtures.announce).not.toHaveBeenCalled();
	});

	// The Compose host ignores `pointerEvents`, so an RN view around it decides.
	// A "none" view also withholds the hover events TalkBack's explore-by-touch
	// rides on, so even a plain message must take the touches over itself.
	it("gives a dismissible message its close button and the touches over it until it goes", async () => {
		let close!: (result: string) => void;
		fixtures.showSnackbar.mockReturnValueOnce(new Promise((resolve) => { close = resolve; }));
		render(<Screen android />);
		const anchor = () => renderer!.root.findByType("View" as never);
		expect(anchor().props.pointerEvents).toBe("none");
		act(() => toast.show("Couldn't restore the session.", { duration: "long", dismissible: true }));
		expect(fixtures.showSnackbar).toHaveBeenCalledExactlyOnceWith({ message: "Couldn't restore the session.", duration: "long", withDismissAction: true });
		expect(anchor().props.pointerEvents).toBe("box-none");
		await act(async () => close("dismissed"));
		expect(toast.current).toBeUndefined();
		expect(anchor().props.pointerEvents).toBe("none");
	});

	it("shows a persistent message as an indefinite snackbar with its close button", async () => {
		fixtures.showSnackbar.mockReturnValueOnce(new Promise(() => {}));
		render(<Screen android />);
		act(() => toast.show("Pick it again.", { persistent: true }));
		expect(fixtures.showSnackbar).toHaveBeenCalledExactlyOnceWith({ message: "Pick it again.", duration: "indefinite", withDismissAction: true });
	});

	// Compose can't take down a snackbar it shows: a persistent one cleared by
	// the app (it no longer applies) is removed by remounting its host.
	it("takes down a persistent snackbar the app clears, and frees the touches", async () => {
		fixtures.showSnackbar.mockReturnValueOnce(new Promise(() => {}));
		render(<Screen android />);
		const mounts = fixtures.hostMounts;
		act(() => toast.show("Pick it again.", { persistent: true }));
		const anchor = () => renderer!.root.findByType("View" as never);
		expect(anchor().props.pointerEvents).toBe("box-none");
		act(() => toast.hide(toast.current!.id));
		expect(fixtures.hostMounts).toBe(mounts + 1);
		expect(anchor().props.pointerEvents).toBe("none");
	});

	// Expo's native view resolves a disposed snackbar's promise ("dismissed"):
	// that late answer from the old host must not count against the new one's.
	it("ignores a completion from the host it remounted", async () => {
		let settleOld!: (result: string) => void;
		fixtures.showSnackbar.mockReturnValueOnce(new Promise((resolve) => { settleOld = resolve; })).mockReturnValueOnce(new Promise(() => {}));
		render(<Screen android />);
		const anchor = () => renderer!.root.findByType("View" as never);
		act(() => toast.show("Pick it again.", { persistent: true }));
		act(() => toast.hide(toast.current!.id));
		act(() => toast.show("Pick it again, b.txt.", { persistent: true }));
		await act(async () => settleOld("dismissed"));
		expect(anchor().props.pointerEvents).toBe("box-none");
		expect(toast.current?.text).toBe("Pick it again, b.txt.");
	});

	it("keeps a persistent snackbar when only a newer message behind it ends", async () => {
		let finishNewer!: (result: string) => void;
		fixtures.showSnackbar.mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise((resolve) => { finishNewer = resolve; }));
		render(<Screen android />);
		const mounts = fixtures.hostMounts;
		act(() => toast.show("Pick it again.", { persistent: true }));
		act(() => toast.show("Saved."));
		await act(async () => finishNewer("dismissed"));
		expect(fixtures.hostMounts).toBe(mounts);
	});

	// The person tapping the snackbar's X: Expo's SnackbarHost has no dismiss
	// callback; its showSnackbar promise settles with "dismissed" (the same as a
	// timeout, which a persistent snackbar never has).
	it("closes a persistent snackbar from its X: hidden, touches freed, no remount", async () => {
		let close!: (result: string) => void;
		fixtures.showSnackbar.mockReturnValueOnce(new Promise((resolve) => { close = resolve; }));
		render(<Screen android />);
		const mounts = fixtures.hostMounts;
		const anchor = () => renderer!.root.findByType("View" as never);
		act(() => toast.show("Pick it again.", { persistent: true }));
		expect(fixtures.showSnackbar).toHaveBeenLastCalledWith({ message: "Pick it again.", duration: "indefinite", withDismissAction: true });
		expect(anchor().props.pointerEvents).toBe("box-none");
		await act(async () => close("dismissed"));
		expect(toast.current).toBeUndefined();
		expect(anchor().props.pointerEvents).toBe("none");
		expect(fixtures.hostMounts).toBe(mounts);
	});

	// Compose queues: a message shown after another waits behind it, so the
	// snackbar keeps the touches until the last of them has gone.
	it("keeps the touches while a newer message queues behind a snackbar", async () => {
		let close!: (result: string) => void;
		let finish!: (result: string) => void;
		fixtures.showSnackbar
			.mockReturnValueOnce(new Promise((resolve) => { close = resolve; }))
			.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
		render(<Screen android />);
		const anchor = () => renderer!.root.findByType("View" as never);
		act(() => toast.show("Message not sent.", { dismissible: true }));
		act(() => toast.show("Sent to the terminal."));
		expect(anchor().props.pointerEvents).toBe("box-none");
		await act(async () => close("dismissed"));
		expect(anchor().props.pointerEvents).toBe("box-none");
		await act(async () => finish("dismissed"));
		expect(anchor().props.pointerEvents).toBe("none");
	});

	it("leaves a newer message alone when an older snackbar finishes", async () => {
		let finishFirst!: (result: string) => void;
		fixtures.showSnackbar.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; })).mockReturnValueOnce(new Promise(() => {}));
		render(<Screen android />);
		act(() => toast.show("First"));
		act(() => toast.show("Second"));
		await act(async () => finishFirst("dismissed"));
		expect(toast.current?.text).toBe("Second");
	});
});
