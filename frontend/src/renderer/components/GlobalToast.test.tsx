import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GlobalToast } from "./GlobalToast";
import { showMove, useMoveStore } from "../lib/move-runner";
import { useUiStore } from "../stores/ui-store";
import { registerNotificationBell, type NotificationBellPlacement } from "../lib/notification-bell-anchor";

const deck = () => document.querySelector<HTMLElement>("[data-toast-stack]")!;

/** A 1200×800 window with a bell at `box`; returns the call that takes both away. */
function withBell(placement: NotificationBellPlacement, box: { top: number; left: number; right: number; bottom: number }) {
	const root = document.documentElement;
	Object.defineProperty(root, "clientWidth", { configurable: true, value: 1200 });
	Object.defineProperty(root, "clientHeight", { configurable: true, value: 800 });
	const bell = document.createElement("span");
	document.body.append(bell);
	bell.getBoundingClientRect = () => ({ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box }) as DOMRect;
	const unregister = registerNotificationBell(bell, placement);
	return () => {
		unregister();
		bell.remove();
		delete (root as { clientWidth?: number }).clientWidth;
		delete (root as { clientHeight?: number }).clientHeight;
	};
}

describe("GlobalToast", () => {
	beforeEach(() => useUiStore.setState({ developerMode: true, notificationsRevamp: true }));
	afterEach(() => {
		vi.useRealTimers();
		useUiStore.getState().clearGlobalToast();
		useUiStore.setState({ developerMode: false, notificationsRevamp: false });
	});

	it("keeps the earlier toasts without the Notifications revamp", () => {
		useUiStore.setState({ notificationsRevamp: false });
		useUiStore.getState().showGlobalToast("Copied to clipboard", undefined, { tone: "success" });
		render(<GlobalToast />);
		expect(screen.getByText("Copied to clipboard")).toBeInTheDocument();
		expect(document.querySelector("[data-toast-stack]")).toBeNull();
	});

	it("moves a toast shown again with the same key to the front without the Notifications revamp", () => {
		useUiStore.setState({ notificationsRevamp: false });
		const { showGlobalToast } = useUiStore.getState();
		showGlobalToast("First", undefined, { dedupeKey: "a" });
		showGlobalToast("Second");
		showGlobalToast("First again", undefined, { dedupeKey: "a" });
		expect(useUiStore.getState().globalToasts.map((toast) => toast.title)).toEqual(["Second", "First again"]);
	});

	it("shows a move's step in the deck only while no session view shows it", () => {
		useMoveStore.setState({
			moves: { "local:web-3": { phase: "moving", targetHostId: "host-b", targetProjectId: "web", targetLabel: "MacBook B", title: "Osprey notes", step: "copy" } },
			shown: {},
		});
		render(<GlobalToast />);
		expect(deck()).toBeInTheDocument();
		expect(screen.getByText("Osprey notes")).toBeInTheDocument();
		expect(screen.getByText("Moving to MacBook B · Copying the work")).toBeInTheDocument();
		let hide = () => {};
		act(() => {
			hide = showMove("local:web-3");
		});
		expect(screen.queryByText("Osprey notes")).not.toBeInTheDocument();
		act(() => hide());
		useMoveStore.setState({ moves: {}, shown: {} });
	});

	it("runs a toast's onDismiss when its × closes it, but not when it times out", async () => {
		vi.useFakeTimers();
		const closed = vi.fn();
		const timedOut = vi.fn();
		useUiStore.getState().showGlobalToast("Closed by hand", undefined, { durationMs: 0, onDismiss: closed });
		render(<GlobalToast />);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
		await act(async () => { vi.advanceTimersByTime(1_000); });
		expect(screen.queryByText("Closed by hand")).not.toBeInTheDocument();
		expect(closed).toHaveBeenCalledOnce();
		act(() => useUiStore.getState().showGlobalToast("Times out", undefined, { onDismiss: timedOut }));
		act(() => vi.advanceTimersByTime(10_000));
		expect(screen.queryByText("Times out")).not.toBeInTheDocument();
		expect(timedOut).not.toHaveBeenCalled();
	});

	it("keeps a persistent actionable notice until the user acts", () => {
		vi.useFakeTimers();
		const acknowledge = vi.fn();
		useUiStore.getState().showGlobalToast("Paused", undefined, { durationMs: 0, action: { label: "Acknowledge", run: acknowledge } });
		render(<GlobalToast />);
		act(() => vi.advanceTimersByTime(60_000));
		expect(screen.getByText("Paused")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
		expect(acknowledge).toHaveBeenCalledOnce();
		expect(screen.queryByText("Paused")).not.toBeInTheDocument();
	});

	it("shows a compact notice on one line with its action as the close button", () => {
		const acknowledge = vi.fn();
		useUiStore.getState().showGlobalToast("Paused", "Signed out", { tone: "error", durationMs: 0, compact: true, action: { label: "Acknowledge", run: acknowledge } });
		render(<GlobalToast />);
		const toast = screen.getByRole("alert");
		expect(toast).toHaveAttribute("data-compact");
		expect(screen.getByText("Paused")).toHaveClass("truncate");
		expect(screen.getByText("Signed out").closest("[data-toast-body]")).toHaveClass("grid-rows-[0fr]", "group-hover:grid-rows-[1fr]", "group-focus-within:grid-rows-[1fr]");
		expect(toast.querySelector("[data-marker] svg")).toHaveClass("text-error");
		fireEvent.click(screen.getByRole("button", { name: "Acknowledge" }));
		expect(acknowledge).toHaveBeenCalledOnce();
		expect(screen.queryByText("Paused")).not.toBeInTheDocument();
	});

	it("shows success with a check and times it out after the usual duration", () => {
		vi.useFakeTimers();
		useUiStore.getState().showGlobalToast("Copied to clipboard", undefined, "success");
		render(<GlobalToast />);
		const toast = screen.getByRole("status");
		expect(toast.querySelector('[data-marker="success"] svg')).toHaveClass("text-success");
		act(() => vi.advanceTimersByTime(3_499));
		expect(screen.getByText("Copied to clipboard")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(1));
		expect(screen.queryByText("Copied to clipboard")).not.toBeInTheDocument();
	});

	it("keeps every toast in one deck, marked so dialogs ignore presses on it", () => {
		useUiStore.getState().showGlobalToast("Copied", undefined, { placement: "bottom-center" });
		render(<GlobalToast />);
		expect(document.querySelectorAll("[data-toast-stack]")).toHaveLength(1);
		expect(deck()).toHaveAttribute("data-global-toast");
		expect(deck()).toContainElement(screen.getByText("Copied"));
	});

	it("sits in the center panel's corner while no bell is on screen", () => {
		useUiStore.getState().showGlobalToast("Copied", undefined, { durationMs: 0 });
		render(<GlobalToast />);
		expect(deck()).not.toHaveAttribute("data-toast-anchor");
		expect(deck()).toHaveClass("right-3", "bottom-3");
	});

	it("comes out of the sidebar's footer bell, just above it and kept inside the window", () => {
		const cleanup = withBell("footer", { top: 760, left: 200, right: 228, bottom: 788 });
		try {
			useUiStore.getState().showGlobalToast("PR merged", undefined, { durationMs: 0 });
			render(<GlobalToast />);
			expect(deck()).toHaveAttribute("data-toast-anchor", "footer");
			expect(deck()).not.toHaveClass("right-3");
			// Lined up with the bell's far edge as its panel is, so clamped 8px from the window's left; 6px above the bell.
			expect(deck().style.left).toBe("8px");
			expect(deck().style.bottom).toBe("46px");
			expect(deck().style.width).toBe("360px");
		} finally {
			cleanup();
		}
	});

	it("opens down from the top bar's bell, its edges peeking out below", () => {
		const cleanup = withBell("topbar", { top: 8, left: 1100, right: 1128, bottom: 36 });
		try {
			const { showGlobalToast } = useUiStore.getState();
			showGlobalToast("First", undefined, { durationMs: 0 });
			showGlobalToast("Second", undefined, { durationMs: 0 });
			render(<GlobalToast />);
			expect(deck()).toHaveAttribute("data-toast-anchor", "topbar");
			expect(deck().style.left).toBe("768px");
			expect(deck().style.top).toBe("42px");
			expect(screen.getByText("First").closest(".toast-slot")).toHaveClass("origin-bottom");
		} finally {
			cleanup();
		}
	});

	it("shows the newest toast in front with older ones as edges, and fans them out on a click", () => {
		const { showGlobalToast } = useUiStore.getState();
		showGlobalToast("First", "Keep this visible");
		showGlobalToast("Second", "Something failed", "error");
		render(<GlobalToast />);

		// Closed: the newest card reads; the one behind is only an edge.
		expect(screen.getAllByRole("alert")).toHaveLength(1);
		expect(screen.queryAllByRole("status")).toHaveLength(0);
		expect(screen.getByText("First").closest("[data-behind]")).toHaveAttribute("aria-hidden", "true");
		expect(screen.getByText("Second").closest("[data-behind]")).toBeNull();

		fireEvent.click(screen.getByText("Second"));
		expect(deck()).toHaveAttribute("data-expanded");
		expect(screen.getByText("First").closest("[data-behind]")).toBeNull();
		expect(screen.getAllByRole("status")).toHaveLength(1);

		fireEvent.pointerLeave(deck());
		expect(deck()).not.toHaveAttribute("data-expanded");
	});

	it("fans the deck out from the keyboard", () => {
		const { showGlobalToast } = useUiStore.getState();
		showGlobalToast("First", undefined, { durationMs: 0 });
		showGlobalToast("Second", undefined, { durationMs: 0 });
		render(<GlobalToast />);

		const toggle = screen.getByRole("button", { name: "Show all notifications" });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		fireEvent.click(toggle);
		expect(deck()).toHaveAttribute("data-expanded");
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByText("First").closest("[data-behind]")).toBeNull();
	});

	it("offers no deck control for a single card", () => {
		useUiStore.getState().showGlobalToast("Only", undefined, { durationMs: 0 });
		render(<GlobalToast />);
		expect(screen.queryByRole("button", { name: "Show all notifications" })).not.toBeInTheDocument();
	});

	it("opens a card once when its title is activated from the keyboard", () => {
		const open = vi.fn();
		useUiStore.getState().showGlobalToast("Needs your input", undefined, { durationMs: 0, onOpen: open });
		render(<GlobalToast />);
		fireEvent.click(screen.getByRole("button", { name: "Needs your input" }));
		expect(open).toHaveBeenCalledOnce();
	});

	it("pauses auto-dismiss while the deck is pointed at and keeps errors up longer", () => {
		vi.useFakeTimers();
		const store = useUiStore.getState();
		store.showGlobalToast("Plain");
		store.showGlobalToast("Broken", undefined, "error");
		render(<GlobalToast />);

		fireEvent.pointerEnter(deck());
		act(() => { vi.advanceTimersByTime(4_000); });
		expect(screen.getByText("Plain")).toBeInTheDocument();
		expect(screen.getByText("Broken")).toBeInTheDocument();

		fireEvent.pointerLeave(deck());
		act(() => { vi.advanceTimersByTime(3_600); });
		expect(screen.queryByText("Plain")).not.toBeInTheDocument();
		expect(screen.getByText("Broken")).toBeInTheDocument();
	});

	it("pauses auto-dismiss while keyboard focus is inside the deck", () => {
		vi.useFakeTimers();
		useUiStore.getState().showGlobalToast("Plain");
		render(<GlobalToast />);

		const button = deck().querySelector("button");
		expect(button).not.toBeNull();
		act(() => { button!.focus(); });
		act(() => { vi.advanceTimersByTime(10_000); });
		expect(screen.getByText("Plain")).toBeInTheDocument();

		act(() => { button!.blur(); });
		act(() => { vi.advanceTimersByTime(10_000); });
		expect(screen.queryByText("Plain")).not.toBeInTheDocument();
	});

	it("holds auto-dismiss while the window is hidden", () => {
		vi.useFakeTimers();
		const setVisibility = (state: DocumentVisibilityState) => {
			Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
			act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		};
		useUiStore.getState().showGlobalToast("Plain");
		render(<GlobalToast />);

		try {
			setVisibility("hidden");
			act(() => { vi.advanceTimersByTime(10_000); });
			expect(screen.getByText("Plain")).toBeInTheDocument();

			setVisibility("visible");
			act(() => { vi.advanceTimersByTime(10_000); });
			expect(screen.queryByText("Plain")).not.toBeInTheDocument();
		} finally {
			setVisibility("visible");
		}
	});

	it("keeps toast keys unique after dismissing the newest toast", () => {
		const store = useUiStore.getState();
		store.showGlobalToast("First");
		store.showGlobalToast("Second");
		store.dismissGlobalToast(2);
		store.showGlobalToast("Third");

		expect(useUiStore.getState().globalToasts.map((toast) => toast.nonce)).toEqual([1, 3]);
	});

	it("clears a toast with its ×", async () => {
		vi.useFakeTimers();
		useUiStore.getState().showGlobalToast("Dismiss me", undefined, { durationMs: 0 });
		render(<GlobalToast />);

		fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
		// The × fades the card, then closes the gap it leaves.
		await act(async () => { vi.advanceTimersByTime(1_000); });
		expect(screen.queryByText("Dismiss me")).not.toBeInTheDocument();
	});

	it("opens what a card is about when it is pressed, but not from its ×", async () => {
		vi.useFakeTimers();
		const open = vi.fn();
		useUiStore.getState().showGlobalToast("Needs your input", "Pick a branch", {
			durationMs: 0,
			art: { kind: "tile", marker: "input", provider: "codex" },
			onOpen: open,
		});
		render(<GlobalToast />);
		const card = screen.getByRole("status");
		expect(card).toHaveAttribute("data-openable");
		expect(card.querySelector('[data-marker="input"]')).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
		expect(open).not.toHaveBeenCalled();
		await act(async () => { vi.advanceTimersByTime(1_000); });
		expect(screen.queryByText("Needs your input")).not.toBeInTheDocument();

		act(() => useUiStore.getState().showGlobalToast("Needs your input", "Pick a branch", { durationMs: 0, onOpen: open }));
		fireEvent.click(screen.getByText("Pick a branch"));
		expect(open).toHaveBeenCalledOnce();
		expect(screen.queryByText("Needs your input")).not.toBeInTheDocument();
	});

	it("keeps a keyed replacement that arrives while the old card is closing", async () => {
		vi.useFakeTimers();
		useUiStore.getState().showGlobalToast("Project removed", undefined, { dedupeKey: "remove:p1", durationMs: 0 });
		render(<GlobalToast />);

		fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
		act(() => useUiStore.getState().showGlobalToast("Could not remove project", undefined, { tone: "error", dedupeKey: "remove:p1", durationMs: 0 }));
		await act(async () => { vi.advanceTimersByTime(1_000); });

		expect(screen.getByText("Could not remove project")).toBeInTheDocument();
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
	});

	it("replaces a keyed toast and restarts its custom dismissal timer", () => {
		vi.useFakeTimers();
		const store = useUiStore.getState();
		store.showGlobalToast("Session stopped", undefined, { dedupeKey: "session:one", durationMs: 5_000 });
		render(<GlobalToast />);

		act(() => vi.advanceTimersByTime(4_000));
		act(() =>
			useUiStore.getState().showGlobalToast("Session stopped", undefined, { dedupeKey: "session:one", durationMs: 5_000 }),
		);
		expect(useUiStore.getState().globalToasts).toHaveLength(1);
		expect(useUiStore.getState().globalToasts[0]?.nonce).toBe(2);

		act(() => vi.advanceTimersByTime(1_000));
		expect(screen.getByText("Session stopped")).toBeInTheDocument();
		act(() => vi.advanceTimersByTime(4_000));
		expect(screen.queryByText("Session stopped")).not.toBeInTheDocument();
	});
});
