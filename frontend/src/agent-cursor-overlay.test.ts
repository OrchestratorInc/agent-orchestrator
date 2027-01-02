import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCursorEvent } from "./shared/browser-agent-cursor";

const electron = vi.hoisted(() => ({
	listeners: new Map<string, (event: unknown, value: unknown) => void>(),
	zoom: 1,
}));
vi.mock("electron", () => ({
	ipcRenderer: { on: (channel: string, listener: never) => electron.listeners.set(channel, listener) },
	webFrame: { getZoomFactor: () => electron.zoom },
}));

const sheets: string[] = [];
vi.stubGlobal("CSSStyleSheet", class { replaceSync(css: string) { sheets.push(css); } });

const roots: ShadowRoot[] = [];
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (init) {
	const root = attachShadow.call(this, init);
	roots.push(root);
	return root;
};

const rafQueue: FrameRequestCallback[] = [];
vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { rafQueue.push(cb); return rafQueue.length; });
vi.stubGlobal("cancelAnimationFrame", (id: number) => { if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = () => {}; });
const flushFrame = () => {
	const pending = rafQueue.splice(0);
	for (const cb of pending) cb(performance.now());
};

await import("./agent-cursor-overlay");
let seq = 0;
const rawSend = (event: AgentCursorEvent) => electron.listeners.get("browser:agentCursor")!({}, event);
const send = (payload: { kind: "move" | "down" | "up"; x: number; y: number } | { kind: "clear" | "fade" } | { kind: "suspend"; hidden: boolean }) =>
	rawSend({ seq: ++seq, ...payload } as AgentCursorEvent);
const hosts = () => document.querySelectorAll<HTMLElement>("[data-ao-agent-cursor]");
const root = () => roots.at(-1)!;
const arrow = () => root().querySelector<HTMLElement>(".arrow")!;
const layer = () => root().querySelector<HTMLElement>(".layer")!;

describe("agent cursor overlay", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
		vi.stubGlobal("matchMedia", () => ({ matches: false }));
		send({ kind: "clear" });
		rafQueue.length = 0;
		electron.zoom = 1;
	});
	afterEach(() => { vi.useRealTimers(); });

	it("coalesces rapid moves into one frame update and drops stale sequence numbers", () => {
		for (let i = 1; i <= 200; i += 1) send({ kind: "move", x: i, y: i * 2 });
		expect(rafQueue).toHaveLength(1);
		expect(hosts()).toHaveLength(0);
		flushFrame();
		expect(hosts()).toHaveLength(1);
		const [host] = hosts();
		expect(host!.style.pointerEvents).toBe("none");
		expect(host!.getAttribute("aria-hidden")).toBe("true");
		expect(host!.shadowRoot).toBeNull();
		expect(arrow().style.transform).toBe("translate(200px, 400px) scale(1)");

		// Stale / replayed sequence numbers are ignored.
		rawSend({ seq: seq - 5, kind: "move", x: 1, y: 1 });
		rawSend({ seq, kind: "move", x: 2, y: 2 });
		expect(rafQueue).toHaveLength(0);
	});

	it("snaps the arrow to the press point when the ripple shows, even after a glide or with same-frame up", () => {
		// Initial position, then start a glide on the next frame.
		send({ kind: "move", x: 10, y: 10 });
		flushFrame();
		vi.advanceTimersByTime(100);
		send({ kind: "move", x: 300, y: 200 });
		flushFrame();
		expect(arrow().classList.contains("snap")).toBe(false);

		// Press arrives (with release in same frame): arrow snaps immediately and ripple lands at exact press point.
		send({ kind: "down", x: 300, y: 200 });
		send({ kind: "up", x: 300, y: 200 });
		flushFrame();
		expect(arrow().classList.contains("snap")).toBe(true);
		expect(arrow().style.transform).toBe("translate(300px, 200px) scale(1)");
		const ripple = root().querySelector<HTMLElement>(".ripple")!;
		expect(ripple.style.left).toBe("300px");
		expect(ripple.style.top).toBe("200px");
		vi.advanceTimersByTime(600);
		expect(root().querySelector(".ripple")).toBeNull();
	});

	it("holds the pressed look during drags and draws two ripples for a double click", () => {
		send({ kind: "down", x: 5, y: 6 });
		flushFrame();
		send({ kind: "move", x: 50, y: 60 });
		flushFrame();
		expect(arrow().classList.contains("pressed")).toBe(true);
		send({ kind: "up", x: 50, y: 60 });
		flushFrame();
		expect(arrow().classList.contains("pressed")).toBe(false);

		send({ kind: "down", x: 80, y: 90 });
		send({ kind: "up", x: 80, y: 90 });
		send({ kind: "down", x: 80, y: 90 });
		send({ kind: "up", x: 80, y: 90 });
		flushFrame();
		expect(root().querySelectorAll(".ripple").length).toBeGreaterThanOrEqual(2);
	});

	it("keeps its size on zoomed pages and rescales when the page resizes", () => {
		electron.zoom = 0.5;
		send({ kind: "move", x: 100, y: 200 });
		flushFrame();
		expect(arrow().style.transform).toBe("translate(100px, 200px) scale(2)");

		electron.zoom = 1.5;
		window.dispatchEvent(new Event("resize"));
		expect(arrow().style.transform).toBe(`translate(100px, 200px) scale(${1 / 1.5})`);
	});

	it("fades out on turn end, cancels fade on new activity, and clears immediately on reduced motion", () => {
		send({ kind: "move", x: 20, y: 30 });
		flushFrame();
		send({ kind: "fade" });
		expect(layer().classList.contains("fading")).toBe(true);
		// New activity mid-fade cancels the fade and keeps the cursor visible.
		send({ kind: "move", x: 40, y: 50 });
		flushFrame();
		expect(layer().classList.contains("fading")).toBe(false);
		vi.advanceTimersByTime(500);
		expect(hosts()).toHaveLength(1);

		// Uninterrupted fade removes the host after the transition settles.
		send({ kind: "fade" });
		vi.advanceTimersByTime(350);
		expect(hosts()).toHaveLength(0);

		// Reduced motion removes immediately on fade and disables CSS transitions.
		vi.stubGlobal("matchMedia", () => ({ matches: true }));
		send({ kind: "move", x: 20, y: 30 });
		flushFrame();
		send({ kind: "fade" });
		expect(hosts()).toHaveLength(0);
		expect(sheets.at(-1)).toContain("prefers-reduced-motion:reduce");
	});

	it("drops queued frames on clear, suspends visibility during screenshots, and clears on pagehide", () => {
		send({ kind: "down", x: 10, y: 10 });
		send({ kind: "clear" });
		flushFrame();
		expect(hosts()).toHaveLength(0);

		send({ kind: "suspend", hidden: true });
		send({ kind: "move", x: 10, y: 20 });
		flushFrame();
		expect(hosts()[0]!.style.visibility).toBe("hidden");
		send({ kind: "suspend", hidden: false });
		expect(hosts()[0]!.style.visibility).toBe("visible");

		window.dispatchEvent(new Event("pagehide"));
		expect(hosts()).toHaveLength(0);
	});

	it("mirrors the brand colour tokens from styles/tokens.css", () => {
		send({ kind: "move", x: 10, y: 10 });
		flushFrame();
		const tokens = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
		const token = (name: string) => tokens.match(new RegExp(`${name}:\\s*([^;]+);`))![1]!.trim();
		const css = sheets.at(-1)!;
		expect(css).toContain(`--cursor-brand:${token("--color-brand-logo")}`);
		expect(css).toContain(`--cursor-fg:${token("--color-brand-logo-foreground")}`);
	});
});
