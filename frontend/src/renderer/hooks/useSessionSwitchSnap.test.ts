import { fireEvent, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionUiKey } from "../lib/hosts";
import { onSessionSwitchDone, SESSION_SWITCHING_ATTR, SESSION_WORKSPACE_ID, setSessionSwitchHeld, takeEarlyTyping, useSessionSwitchSnap } from "./useSessionSwitchSnap";

const listeners = new Map<string, (event: unknown) => void>();
vi.mock("@tanstack/react-router", () => ({
	useRouter: () => ({
		subscribe: (type: string, listener: (event: unknown) => void) => {
			listeners.set(type, listener);
			return () => listeners.delete(type);
		},
	}),
}));

function navigate(pathname: string, pathChanged = true) {
	listeners.get("onBeforeNavigate")?.({ pathChanged, toLocation: { pathname, href: pathname } });
}

function rendered(pathname: string) {
	listeners.get("onRendered")?.({ toLocation: { pathname, href: pathname } });
}

describe("useSessionSwitchSnap", () => {
	afterEach(() => {
		vi.useRealTimers();
		document.documentElement.removeAttribute(SESSION_SWITCHING_ATTR);
	});

	it.each(["/projects/p1/sessions/s1", "/sessions/s2", "/host/h1/session/s3"])(
		"suppresses chrome transitions for %s until two frames after render",
		(pathname) => {
			const frames: FrameRequestCallback[] = [];
			vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
			renderHook(() => useSessionSwitchSnap());
			navigate(pathname);
			expect(document.documentElement).toHaveAttribute(SESSION_SWITCHING_ATTR);
			rendered(pathname);
			frames.shift()?.(0);
			expect(document.documentElement).toHaveAttribute(SESSION_SWITCHING_ATTR);
			frames.shift()?.(16);
			expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
		},
	);

	it("keeps transitions off until a held destination commits", () => {
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
		renderHook(() => useSessionSwitchSnap());
		navigate("/sessions/s1");
		setSessionSwitchHeld(true);
		rendered("/sessions/s1");
		frames.shift()?.(0);
		frames.shift()?.(16);
		expect(document.documentElement).toHaveAttribute(SESSION_SWITCHING_ATTR);
		setSessionSwitchHeld(false);
		frames.shift()?.(32);
		expect(document.documentElement).toHaveAttribute(SESSION_SWITCHING_ATTR);
		frames.shift()?.(48);
		expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
	});

	it("keeps the flag through a late render of an earlier switch", () => {
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
		renderHook(() => useSessionSwitchSnap());
		navigate("/sessions/s1");
		navigate("/sessions/s2");
		rendered("/sessions/s1");
		expect(frames).toHaveLength(0);
		rendered("/sessions/s2");
		frames.shift()?.(0);
		frames.shift()?.(16);
		expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
	});

	it("clears a pending switch when a navigation away from sessions supersedes it", () => {
		renderHook(() => useSessionSwitchSnap());
		navigate("/sessions/s1");
		navigate("/projects/p1");
		expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
	});

	it("leaves non-session navigation animated", () => {
		renderHook(() => useSessionSwitchSnap());
		navigate("/projects/p1");
		expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
	});

	it("clears itself when a navigation never renders", () => {
		vi.useFakeTimers();
		renderHook(() => useSessionSwitchSnap());
		navigate("/sessions/s1");
		vi.advanceTimersByTime(1000);
		expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
	});
	it("moves focus out of the session on screen as soon as a switch starts", () => {
		renderHook(() => useSessionSwitchSnap());
		const workspace = document.createElement("div");
		workspace.id = SESSION_WORKSPACE_ID;
		const composer = document.createElement("textarea");
		workspace.append(composer);
		const outside = document.createElement("input");
		document.body.append(workspace, outside);
		try {
			composer.focus();
			navigate("/projects/p1/sessions/s2");
			expect(document.activeElement).not.toBe(composer);

			// Focus elsewhere, such as the command palette's input, is left alone.
			outside.focus();
			navigate("/projects/p1/sessions/s3");
			expect(document.activeElement).toBe(outside);
		} finally {
			workspace.remove();
			outside.remove();
		}
	});

	it("hands over what is typed after going back before the other session loaded", () => {
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
		renderHook(() => useSessionSwitchSnap());
		const taken: unknown[] = [];
		const stop = onSessionSwitchDone(() => taken.push(takeEarlyTyping("s1")));
		navigate("/sessions/s2");
		navigate("/sessions/s1", false);
		fireEvent.keyDown(document.body, { key: "h" });
		navigate("/sessions/s1", false);
		frames.shift()?.(0);
		frames.shift()?.(16);
		stop();
		expect(taken).toEqual(["h"]);
		expect(document.documentElement).not.toHaveAttribute(SESSION_SWITCHING_ATTR);
	});

	it("keeps keys typed during a switch for the session it goes to, and for no other", () => {
		renderHook(() => useSessionSwitchSnap());
		const type = (key: string, init = {}) => fireEvent.keyDown(document.activeElement!, { key, ...init });
		expect(type("z")).toBe(true);

		navigate("/projects/p1/sessions/s1");
		expect(type("h")).toBe(false);
		for (const key of ["i", " ", "x", "Backspace", "Shift"]) type(key);
		type("k", { metaKey: true });
		expect(takeEarlyTyping("s2")).toBeUndefined();
		expect(type("か", { isComposing: true })).toBe(true);
		expect(type("Backspace", { keyCode: 229 })).toBe(true);
		expect(takeEarlyTyping("s1")).toBe("hi ");
		expect(takeEarlyTyping("s1")).toBeUndefined();

		expect(type("z")).toBe(true);

		navigate("/projects/p1/sessions/s1");
		const search = document.createElement("input");
		const workspace = document.createElement("div");
		workspace.id = SESSION_WORKSPACE_ID;
		workspace.innerHTML = "<textarea></textarea>";
		document.body.append(search, workspace);
		search.focus();
		expect(type("q")).toBe(true);
		workspace.querySelector("textarea")!.focus();
		expect(type("a")).toBe(false);
		setSessionSwitchHeld(true);
		rendered("/projects/p1/sessions/s1");
		expect(type("b")).toBe(false);
		setSessionSwitchHeld(false);
		expect(type("c")).toBe(true);
		search.remove();
		workspace.remove();
		navigate("/projects/p1/sessions/s3");
		expect(takeEarlyTyping("s1")).toBeUndefined();
		expect(takeEarlyTyping("s3")).toBe("");

		for (const path of ["/host/h_air/session/s1", "/host/h_air/project/p1/session/s1"]) {
			navigate(path);
			type("r");
			expect(takeEarlyTyping("s1")).toBeUndefined();
			expect(takeEarlyTyping(sessionUiKey("s1", "h_air"))).toBe("r");
		}
	});
});
