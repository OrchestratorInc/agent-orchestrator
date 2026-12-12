import { APP_HIGHLIGHT_GLOBAL, APP_HIGHLIGHT_NOTE_MAX, isAppHighlightTarget, type AppHighlightReply, type AppHighlightTarget } from "../../shared/app-highlight";
import { getIntroChat, noteIntroChatHighlightClicked } from "./intro-chat";
import { captureRendererEvent } from "./telemetry";

// `ao app highlight <target>`: a pulsing outline and an optional one-line note
// on a named part of the app (`data-ao-target`), until it is clicked or
// HIGHLIGHT_MS passes. Electron main calls the window entry point registered
// here (main/browser-host/app-highlight.ts) and hands the agent its answer.
// It only draws: pointer events pass through, and nothing is focused.

export const APP_HIGHLIGHT_MS = 10_000;

type Outcome = "clicked" | "timed_out" | "not_visible";
let active: { end: (outcome: Exclude<Outcome, "not_visible">) => void } | null = null;

/**
 * The part of the app the target names, as the person sees it: the last
 * marked element (dialogs and menus render after the shell) that has a size
 * and is the topmost thing at its centre, so one hidden under a dialog or
 * collapsed away does not count.
 */
export function visibleTarget(target: AppHighlightTarget, root: Document = document): HTMLElement | undefined {
	const marked = [...root.querySelectorAll<HTMLElement>(`[data-ao-target="${target}"]`)].reverse();
	return marked.find((element) => {
		const rect = element.getBoundingClientRect();
		if (rect.width < 1 || rect.height < 1) return false;
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
		const top = root.elementFromPoint(x, y);
		return top !== null && (element === top || element.contains(top));
	});
}

/**
 * A marked element that is laid out but sits outside what its nearest
 * scrolling ancestor shows, such as the sidebar's Orchestrators + under a long
 * list: scrolling would reveal it. Hidden and covered targets do not count.
 */
function scrolledAwayTarget(target: AppHighlightTarget, root: Document = document): HTMLElement | undefined {
	const marked = [...root.querySelectorAll<HTMLElement>(`[data-ao-target="${target}"]`)].reverse();
	return marked.find((element) => {
		const rect = element.getBoundingClientRect();
		if (rect.width < 1 || rect.height < 1) return false;
		for (let parent = element.parentElement; parent; parent = parent.parentElement) {
			const style = window.getComputedStyle(parent);
			const scrolls = /(auto|scroll)/.test(`${style.overflowY} ${style.overflowX}`);
			if (!scrolls || (parent.scrollHeight <= parent.clientHeight && parent.scrollWidth <= parent.clientWidth)) continue;
			const box = parent.getBoundingClientRect();
			const x = rect.left + rect.width / 2;
			const y = rect.top + rect.height / 2;
			return x < box.left || x > box.right || y < box.top || y > box.bottom;
		}
		return false;
	});
}

/** The onboarding chat's own highlights (`fromIntroChat`) and its agent's count as the chat's. */
function fromIntroChat(sessionId: string, fromChat: boolean): boolean {
	return fromChat || Boolean(sessionId && sessionId === getIntroChat().sessionId);
}

function report(target: AppHighlightTarget, chat: boolean, outcome: Outcome) {
	void captureRendererEvent("ao.app.highlight_shown", { target, source: chat ? "onboarding_chat" : "session", outcome });
	// A click on what the chat pointed at is how its first project starts.
	if (chat && outcome === "clicked") noteIntroChatHighlightClicked(target);
}

export function showAppHighlight(target: AppHighlightTarget, note: string, sessionId: string, { fromChat = false }: { fromChat?: boolean } = {}): AppHighlightReply {
	const chat = fromIntroChat(sessionId, fromChat);
	let element = visibleTarget(target);
	// A target its scroll container has scrolled away is shown, then outlined.
	if (!element) {
		const away = scrolledAwayTarget(target);
		if (away) {
			away.scrollIntoView?.({ block: "nearest", inline: "nearest" });
			element = visibleTarget(target);
		}
	}
	// A target that is not on screen leaves the current highlight as it is.
	if (!element) {
		report(target, chat, "not_visible");
		return "not_visible";
	}
	active?.end("timed_out");
	const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
	const layer = document.createElement("div");
	layer.setAttribute("aria-hidden", "true");
	layer.dataset.aoHighlight = target;
	Object.assign(layer.style, {
		position: "fixed",
		inset: "0",
		pointerEvents: "none",
		zIndex: "2147483647",
	});
	const ring = document.createElement("div");
	Object.assign(ring.style, {
		position: "fixed",
		borderRadius: "var(--radius-lg)",
		boxShadow: "0 0 0 2px var(--color-accent)",
	});
	layer.append(ring);
	let label: HTMLDivElement | undefined;
	// Code points, as the CLI and daemon count them, so an emoji is never split.
	const text = [...note.trim()].slice(0, APP_HIGHLIGHT_NOTE_MAX).join("");
	if (text) {
		label = document.createElement("div");
		label.textContent = text;
		Object.assign(label.style, {
			position: "fixed",
			maxWidth: "240px",
			padding: "6px 10px",
			borderRadius: "var(--radius-md)",
			background: "var(--color-bg-elevated)",
			color: "var(--color-text-primary)",
			fontSize: "var(--font-size-sm)",
			lineHeight: "16px",
			boxShadow: "var(--shadow-popover)",
		});
		layer.append(label);
	}
	// Follows the target when a scroll or resize moves it.
	const place = () => {
		const rect = element.getBoundingClientRect();
		Object.assign(ring.style, {
			left: `${rect.left - 4}px`,
			top: `${rect.top - 4}px`,
			width: `${rect.width + 8}px`,
			height: `${rect.height + 8}px`,
		});
		if (!label) return;
		// Beside the target: to its right when there is room, else below it.
		const right = rect.right + 12 + 240 < window.innerWidth;
		Object.assign(label.style, {
			left: right ? `${rect.right + 12}px` : `${Math.max(8, rect.left)}px`,
			top: right ? `${rect.top + rect.height / 2}px` : `${rect.bottom + 10}px`,
			transform: right ? "translateY(-50%)" : "none",
		});
	};
	place();
	document.body.append(layer);
	window.addEventListener("scroll", place, { capture: true, passive: true });
	window.addEventListener("resize", place);
	// The pulse is a loop on opacity only (DESIGN.md, Motion), and none under reduced motion.
	const pulse = reduceMotion ? undefined : ring.animate?.([{ opacity: 1 }, { opacity: 0.35 }, { opacity: 1 }], { duration: 1200, iterations: Infinity });

	// `click`, not `pointerdown`: a keyboard activation is a click too.
	const onPointer = (event: Event) => {
		if (event.target instanceof Node && element.contains(event.target)) end("clicked");
	};
	const timer = window.setTimeout(() => end("timed_out"), APP_HIGHLIGHT_MS);
	const end = (outcome: Exclude<Outcome, "not_visible">) => {
		if (active?.end !== end) return;
		active = null;
		window.clearTimeout(timer);
		document.removeEventListener("click", onPointer, true);
		window.removeEventListener("scroll", place, { capture: true });
		window.removeEventListener("resize", place);
		pulse?.cancel();
		layer.remove();
		report(target, chat, outcome);
	};
	document.addEventListener("click", onPointer, true);
	active = { end };
	return "shown";
}

/** Registers the entry point Electron main calls. Arguments come from main, already validated, and are checked again. */
export function installAppHighlight(win: Window = window) {
	(win as unknown as Record<string, unknown>)[APP_HIGHLIGHT_GLOBAL] = (target: unknown, note: unknown, sessionId: unknown): AppHighlightReply => {
		const chat = getIntroChat();
		if (!isAppHighlightTarget(target) || !chat.open || typeof sessionId !== "string" || chat.sessionId !== sessionId) return "not_visible";
		return showAppHighlight(target, typeof note === "string" ? note : "", sessionId);
	};
}
