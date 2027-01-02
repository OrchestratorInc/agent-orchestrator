import { ipcRenderer, webFrame } from "electron";
import { cssEase, EASE_OUT, MOTION_MS } from "./renderer/lib/motion";
import { AGENT_CURSOR_CHANNEL, AGENT_CURSOR_HOST_ATTRIBUTE, type AgentCursorEvent } from "./shared/browser-agent-cursor";

// Events closer together than this belong to one path (a drag or multi-point move).
const PATH_GAP_MS = 40;
const MAX_ACTIVE_RIPPLES = 2;
const SVG = "http://www.w3.org/2000/svg";
const ARROW_PATH = "M2 2 L8.2 19 L11.1 11.1 L19 8.2 Z";
const EASE = cssEase(EASE_OUT);
// Mirror --color-brand-logo and --color-brand-logo-foreground from styles/tokens.css;
// agent-cursor-overlay.test.ts fails if they drift.
const BRAND_COLOR = "#338ad3";
const BRAND_FOREGROUND = "#ffffff";

// Adopted, not a <style> element: a page's CSP can block those.
const STYLES = `
	:host{--cursor-brand:${BRAND_COLOR};--cursor-fg:${BRAND_FOREGROUND}}
	.layer{opacity:1;transition:opacity ${MOTION_MS.slow}ms ${EASE}}
	.layer.fading{opacity:0}
	.arrow{position:absolute;top:0;left:0;width:22px;height:22px;margin:-2px 0 0 -2px;transform-origin:2px 2px;transition:transform ${MOTION_MS.normal}ms ${EASE}}
	.arrow.path{transition:transform ${MOTION_MS.quick}ms ${EASE}}
	.arrow.snap{transition:none}
	.arrow svg{display:block;width:100%;height:100%;overflow:visible;transform-origin:2px 2px;transition:transform ${MOTION_MS.quick}ms ${EASE}}
	.arrow.pressed svg{transform:scale(.86)}
	.arrow .shadow{fill:none;stroke:rgb(0 0 0 / .28);stroke-width:3.2;stroke-linejoin:round}
	.arrow .body{fill:var(--cursor-brand);stroke:var(--cursor-fg);stroke-width:1.5;stroke-linejoin:round}
	.ripple{position:absolute;top:0;left:0;width:32px;height:32px;margin:-16px 0 0 -16px;box-sizing:border-box;border:2px solid var(--cursor-brand);border-radius:50%;background:color-mix(in srgb,var(--cursor-brand) 22%,transparent)}
	@media (prefers-reduced-motion:reduce){
		.layer,.arrow,.arrow.path,.arrow svg{transition:none}
		.ripple{background:var(--cursor-brand);border-color:var(--cursor-fg)}
	}
`;

type PendingFrame = { x: number; y: number; pressed: boolean; snap: boolean; onPath: boolean; presses: Array<{ x: number; y: number }> };

let host: HTMLElement | undefined;
let layer: HTMLElement | undefined;
let arrow: HTMLElement | undefined;
let rafId = 0;
let fadeTimer: ReturnType<typeof setTimeout> | undefined;
let lastSeq = 0;
let lastEventAt = -Infinity;
let pressed = false;
let suspended = false;
let pending: PendingFrame | undefined;
let lastPos: { x: number; y: number } | undefined;

const zoomScale = (): number => {
	const zoom = typeof webFrame?.getZoomFactor === "function" ? webFrame.getZoomFactor() : 1;
	return Number.isFinite(zoom) && zoom > 0 ? 1 / zoom : 1;
};
const reducedMotion = (): boolean =>
	typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function clear(): void {
	if (rafId) cancelAnimationFrame(rafId);
	rafId = 0;
	pending = undefined;
	clearTimeout(fadeTimer);
	fadeTimer = undefined;
	pressed = false;
	lastPos = undefined;
	host?.remove();
	host = layer = arrow = undefined;
}

function fade(): void {
	if (rafId) cancelAnimationFrame(rafId);
	rafId = 0;
	pending = undefined;
	pressed = false;
	if (!host?.isConnected || reducedMotion()) return clear();
	layer?.classList.add("fading");
	clearTimeout(fadeTimer);
	fadeTimer = setTimeout(clear, MOTION_MS.slow + 40);
}

function mount(): boolean {
	if (!document.documentElement) return false;
	host = document.createElement("div");
	host.setAttribute(AGENT_CURSOR_HOST_ATTRIBUTE, "");
	host.setAttribute("aria-hidden", "true");
	host.style.cssText = `all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none;visibility:${suspended ? "hidden" : "visible"}`;
	const root = host.attachShadow({ mode: "closed" });
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(STYLES);
	root.adoptedStyleSheets = [sheet];
	layer = document.createElement("div");
	layer.className = "layer";
	arrow = document.createElement("div");
	const svg = document.createElementNS(SVG, "svg");
	svg.setAttribute("viewBox", "0 0 22 22");
	const shadow = document.createElementNS(SVG, "path");
	shadow.setAttribute("class", "shadow");
	shadow.setAttribute("d", ARROW_PATH);
	shadow.setAttribute("transform", "translate(0 1)");
	const path = document.createElementNS(SVG, "path");
	path.setAttribute("class", "body");
	path.setAttribute("d", ARROW_PATH);
	svg.append(shadow, path);
	arrow.append(svg);
	layer.append(arrow);
	root.append(layer);
	document.documentElement.append(host);
	return true;
}

function place(x: number, y: number, snap: boolean, onPath: boolean, isPressed: boolean, scale: number): void {
	if (!arrow) return;
	arrow.className = `arrow${snap ? " snap" : onPath ? " path" : ""}${isPressed ? " pressed" : ""}`;
	arrow.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
}

function spawnRipple(x: number, y: number, scale: number, delay: number): void {
	const existing = layer!.querySelectorAll(".ripple");
	for (let i = 0; i <= existing.length - MAX_ACTIVE_RIPPLES; i += 1) existing[i]!.remove();
	const ripple = document.createElement("div");
	ripple.className = "ripple";
	ripple.style.left = `${x}px`;
	ripple.style.top = `${y}px`;
	layer!.append(ripple);
	const still = reducedMotion();
	const frames = still
		? [{ opacity: 0.85, transform: `scale(${scale * 0.38})` }, { opacity: 0.85, transform: `scale(${scale * 0.38})` }]
		: [{ opacity: 1, transform: `scale(${scale * 0.25})` }, { opacity: 0, transform: `scale(${scale})` }];
	const done = (): void => { clearTimeout(timer); ripple.remove(); };
	const timer = setTimeout(done, MOTION_MS.slow + delay + 100);
	if (typeof ripple.animate === "function") {
		const anim = ripple.animate(frames, { duration: MOTION_MS.slow, easing: EASE, delay, fill: "forwards" });
		anim.onfinish = done;
		anim.oncancel = done;
	} else {
		ripple.style.transform = frames[0]!.transform;
	}
}

function flush(): void {
	rafId = 0;
	const frame = pending;
	pending = undefined;
	if (!frame) return;
	const fresh = !host?.isConnected || fadeTimer !== undefined;
	if (!host?.isConnected && !mount()) return;
	if (fadeTimer !== undefined) {
		clearTimeout(fadeTimer);
		fadeTimer = undefined;
		layer?.classList.remove("fading");
	}
	host!.style.visibility = suspended ? "hidden" : "visible";
	const scale = zoomScale();
	lastPos = { x: frame.x, y: frame.y };
	place(frame.x, frame.y, frame.snap || fresh, frame.onPath, frame.pressed, scale);
	for (let i = 0; i < frame.presses.length; i += 1) {
		spawnRipple(frame.presses[i]!.x, frame.presses[i]!.y, scale, i * MOTION_MS.quick);
	}
}

function handle(event: AgentCursorEvent): void {
	if (!event || typeof event.seq !== "number" || event.seq <= lastSeq) return;
	lastSeq = event.seq;
	if (event.kind === "clear") return clear();
	if (event.kind === "fade") return fade();
	if (event.kind === "suspend") {
		suspended = event.hidden;
		if (host?.isConnected) host.style.visibility = suspended ? "hidden" : "visible";
		return;
	}
	const now = performance.now();
	const onPath = now - lastEventAt < PATH_GAP_MS;
	lastEventAt = now;
	if (event.kind === "down") pressed = true;
	else if (event.kind === "up") pressed = false;
	pending = pending
		? { x: event.x, y: event.y, pressed, snap: pending.snap || event.kind === "down", onPath, presses: pending.presses }
		: { x: event.x, y: event.y, pressed, snap: event.kind === "down", onPath, presses: [] };
	if (event.kind === "down" && pending.presses.length < MAX_ACTIVE_RIPPLES) pending.presses.push({ x: event.x, y: event.y });
	if (!rafId) rafId = requestAnimationFrame(flush);
}

function rescale(): void {
	if (!host?.isConnected || !lastPos || fadeTimer !== undefined) return;
	place(lastPos.x, lastPos.y, true, false, pressed, zoomScale());
}

ipcRenderer.on(AGENT_CURSOR_CHANNEL, (_event, message: AgentCursorEvent) => handle(message));
// A page kept for Back must not come back with an old cursor on it.
window.addEventListener("pagehide", () => { suspended = false; clear(); });
window.addEventListener("resize", rescale);
window.visualViewport?.addEventListener("resize", rescale);
