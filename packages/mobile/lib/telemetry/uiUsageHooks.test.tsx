import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs the focus callback like a screen that has focus; a re-run on new deps too.
const focus = vi.hoisted(() => ({ focused: true }));
// Runs the focus callback while focused, like a screen in front; again on new deps or on refocus.
vi.mock("expo-router", async () => {
	const react = await import("react");
	return {
		useFocusEffect: (callback: () => void) => {
			const focused = focus.focused;
			react.useEffect(() => { if (focused) callback(); }, [callback, focused]);
		},
	};
});

import { useToast } from "../useToast";
import type { UiUsageTracker } from "./uiUsage";
import { setUiUsageTracker } from "./uiUsageRegistry";
import { useErrorShown } from "./useErrorShown";
import { useSessionContentShown, useSessionLoading, useSessionSurface } from "./useSessionSurface";

let renderer: ReactTestRenderer | undefined;
let tracker: { [K in keyof UiUsageTracker]: ReturnType<typeof vi.fn> };

beforeEach(() => {
	focus.focused = true;
	tracker = {
		setRoute: vi.fn(), setVariant: vi.fn(), setForeground: vi.fn(), sessionOpened: vi.fn(), sessionReturned: vi.fn(), sessionLoading: vi.fn(), openedBy: vi.fn(),
		errorShown: vi.fn(), restore: vi.fn(), setEnabled: vi.fn(), current: vi.fn(),
		requestTimed: vi.fn(), stalled: vi.fn(), longTask: vi.fn(), resumed: vi.fn(), dataRefreshed: vi.fn(),
		sessionContentShown: vi.fn(), isEnabled: vi.fn(() => true), onEnabledChange: vi.fn(() => () => {}),
	};
	setUiUsageTracker(tracker as unknown as UiUsageTracker);
});

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	setUiUsageTracker(null);
});

describe("useToast", () => {
	it("reports a warning toast as an error shown, never its text", () => {
		let toast!: ReturnType<typeof useToast>;
		function Probe() {
			toast = useToast();
			return null;
		}
		act(() => { renderer = create(<Probe />); });
		act(() => toast.show("Path copied."));
		expect(tracker.errorShown).not.toHaveBeenCalled();
		act(() => toast.show("Couldn't merge acme/private#12", { tone: "warning" }));
		expect(tracker.errorShown).toHaveBeenCalledWith("toast", "action_failed");
	});
});

describe("useErrorShown", () => {
	function Probe({ kind }: { kind: "unreachable" | "auth" | null }) {
		useErrorShown(kind);
		return null;
	}

	it("reports a shown error, and again when its kind changes", () => {
		act(() => { renderer = create(<Probe kind={null} />); });
		expect(tracker.errorShown).not.toHaveBeenCalled();
		act(() => renderer!.update(<Probe kind="unreachable" />));
		act(() => renderer!.update(<Probe kind="unreachable" />));
		act(() => renderer!.update(<Probe kind="auth" />));
		expect(tracker.errorShown.mock.calls).toEqual([["screen", "unreachable"], ["screen", "auth"]]);
	});
});

describe("useSessionSurface", () => {
	function Probe({ form, id = "s1" }: { form: "chat" | "tui" | null; id?: string }) {
		useSessionSurface(form, `h|${id}`);
		return null;
	}

	it("names the screen and counts one opening across a mode switch", () => {
		act(() => { renderer = create(<Probe form={null} />); });
		expect(tracker.sessionOpened).not.toHaveBeenCalled();
		act(() => renderer!.update(<Probe form="chat" />));
		expect(tracker.setVariant).toHaveBeenLastCalledWith("session", "session_chat");
		act(() => renderer!.update(<Probe form="tui" />));
		expect(tracker.setVariant).toHaveBeenLastCalledWith("session", "session_tui");
		expect(tracker.sessionOpened.mock.calls).toEqual([["h|s1", undefined]]);
		expect(tracker.sessionReturned).toHaveBeenCalledWith("h|s1", undefined);
		// The same route showing another session is a new opening.
		act(() => renderer!.update(<Probe form="tui" id="s2" />));
		expect(tracker.sessionOpened.mock.calls).toEqual([["h|s1", undefined], ["h|s2", undefined]]);
		act(() => renderer!.unmount());
		renderer = undefined;
		expect(tracker.setVariant).toHaveBeenLastCalledWith("session", null);
	});
});

describe("useSessionSurface kind", () => {
	function Probe({ kind }: { kind?: "orchestrator" | "worker" }) {
		useSessionSurface("cloud", "cloud|s1", kind);
		return null;
	}

	it("tells the tracker a kind known only after the opening, without a second opening", () => {
		act(() => { renderer = create(<Probe />); });
		act(() => renderer!.update(<Probe kind="orchestrator" />));
		expect(tracker.sessionOpened.mock.calls).toEqual([["cloud|s1", undefined]]);
		expect(tracker.sessionReturned.mock.calls).toEqual([["cloud|s1", "orchestrator"]]);
	});
});

describe("useSessionLoading", () => {
	function Probe({ loading }: { loading: string | null }) {
		useSessionLoading(loading);
		return null;
	}

	it("names a loading session only while it is in front, and opens nothing", () => {
		focus.focused = false;
		act(() => { renderer = create(<Probe loading="h|s1" />); });
		expect(tracker.sessionLoading).not.toHaveBeenCalled();
		focus.focused = true;
		act(() => renderer!.update(<Probe loading="h|s1" />));
		act(() => renderer!.update(<Probe loading={null} />));
		expect(tracker.sessionLoading.mock.calls).toEqual([["h|s1"]]);
		expect(tracker.sessionOpened).not.toHaveBeenCalled();
	});
});

describe("useSessionSurface focus", () => {
	function Probe({ form }: { form: "chat" | null }) {
		useSessionSurface(form, "h|s1");
		return null;
	}

	// A session mounted under another one can finish loading out of sight.
	it("counts a session only once it is in front, and a return is not a new opening", () => {
		focus.focused = false;
		act(() => { renderer = create(<Probe form={null} />); });
		act(() => renderer!.update(<Probe form="chat" />));
		expect(tracker.sessionOpened).not.toHaveBeenCalled();
		focus.focused = true;
		act(() => renderer!.update(<Probe form="chat" />));
		expect(tracker.sessionOpened.mock.calls).toEqual([["h|s1", undefined]]);
		focus.focused = false;
		act(() => renderer!.update(<Probe form="chat" />));
		focus.focused = true;
		act(() => renderer!.update(<Probe form="chat" />));
		expect(tracker.sessionOpened).toHaveBeenCalledTimes(1);
		expect(tracker.sessionReturned).toHaveBeenCalledWith("h|s1", undefined);
	});
});

describe("reportOpenedBy", () => {
	// expo-router reads the launch link before telemetry starts.
	it("hands a source that arrived before the tracker to it when it registers", async () => {
		const { reportOpenedBy } = await import("./uiUsageRegistry");
		setUiUsageTracker(null);
		reportOpenedBy("deep_link", { sessionId: "s9" }, () => 1_000);
		setUiUsageTracker(tracker as unknown as UiUsageTracker, () => 2_000);
		expect(tracker.openedBy).toHaveBeenCalledWith("deep_link", { sessionId: "s9" });
	});

	it("drops a source that waited too long", async () => {
		const { reportOpenedBy } = await import("./uiUsageRegistry");
		setUiUsageTracker(null);
		reportOpenedBy("deep_link", { sessionId: "s9" }, () => 1_000);
		setUiUsageTracker(tracker as unknown as UiUsageTracker, () => 60_000);
		expect(tracker.openedBy).not.toHaveBeenCalled();
	});
});

describe("sessionTargetInPath", () => {
	it("reads the session and its machine from a route or a link, and nothing else", async () => {
		const { sessionTargetInPath } = await import("./uiUsageRegistry");
		expect(sessionTargetInPath("/session/web-1?hostId=a")).toEqual({ sessionId: "web-1", hostId: "a" });
		expect(sessionTargetInPath("/session/web-1?hostId=host%201&x=y")).toEqual({ sessionId: "web-1", hostId: "host 1" });
		expect(sessionTargetInPath("aomobile://session/worker%2F7")).toEqual({ sessionId: "worker/7" });
		expect(sessionTargetInPath("aomobile:///session/abc#x")).toEqual({ sessionId: "abc" });
		for (const path of ["aomobile:///", "/files/web-1", "/sessions", "aomobile://pair?code=x"]) expect(sessionTargetInPath(path)).toBeUndefined();
	});
});

describe("useSessionContentShown", () => {
	function Probe({ shown }: { shown: boolean }) {
		useSessionContentShown(shown);
		return null;
	}

	// A session loading under another one must not end that one's timing.
	it("reports content once shown, only while in front", () => {
		act(() => { renderer = create(<Probe shown={false} />); });
		expect(tracker.sessionContentShown).not.toHaveBeenCalled();
		focus.focused = false;
		act(() => renderer!.update(<Probe shown />));
		expect(tracker.sessionContentShown).not.toHaveBeenCalled();
		focus.focused = true;
		act(() => renderer!.update(<Probe shown />));
		expect(tracker.sessionContentShown).toHaveBeenCalledTimes(1);
	});
});
