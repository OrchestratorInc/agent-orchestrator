import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { MousePointer2 } from "@/components/app-icons";
import { CloseButton } from "../ui/close-button";

/** Cursor travel between targets. */
const MOVE_MS = 850;
/** Pause on a target after its click, before the next move. */
const SETTLE_MS = 500;
/** How long it rests on the second click before it ends. */
const HOLD_MS = 2_500;
/** It ends by itself after this, whatever happened (the menu never opened). */
const FALLBACK_MS = 8_000;
const EASE = "cubic-bezier(0.77, 0, 0.175, 1)";
/** Another agent in the open selector's rail: the second click's target. */
// data-agent marks the rail's agents, so Auto-compact's radios (the menu's other radio group) never match.
const OTHER_AGENT = '[role="menu"] [role="radiogroup"] [role="radio"][data-agent][aria-checked="false"]:not([aria-disabled="true"])';
const GAP = 16;

type Point = { x: number; y: number };

function reducedMotion(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const centre = (box: DOMRect): Point => ({ x: box.left + box.width / 2, y: box.top + box.height / 2 });

/**
 * Show me, from the agent switch coachmark: a cursor glides to the real agent
 * selector and clicks it (the menu really opens), then glides to another
 * agent's logo in the menu and shows the second click there (nothing is
 * picked), with a one-line caption riding beside the cursor. Ends a moment
 * after the second click, on Escape, on any click, or with its close button,
 * and closes the menu it opened.
 */
export function AgentSwitchDemo({ trigger, from, onDone }: { trigger: HTMLElement; from: Point; onDone: () => void }) {
	const { t } = useTranslation();
	const root = useRef<HTMLDivElement>(null);
	const cursor = useRef<HTMLDivElement>(null);
	const bubble = useRef<HTMLDivElement>(null);
	const ring = useRef<HTMLDivElement>(null);
	const ripple = useRef<HTMLDivElement>(null);
	const done = useRef(onDone);
	done.current = onDone;
	// The effect's finish, so the close button ends it the same way (closing the menu it opened).
	const end = useRef<() => void>(() => done.current());

	useEffect(() => {
		const still = reducedMotion();
		const timers: number[] = [];
		let stopped = false;
		let menuOpened = false;
		// Set while the demo dispatches its own events (the menu's open and close), which are not the person's.
		let own = false;
		const dispatch = (target: EventTarget | null | undefined, event: Event) => {
			own = true;
			try { target?.dispatchEvent(event); } finally { own = false; }
		};
		// Reduced motion drops the glides and the fade, not the pauses: each click still holds long enough to see.
		const wait = (ms: number) => new Promise<void>((resolve) => { timers.push(window.setTimeout(resolve, ms)); });
		// Positions come from the measured page, so they go on the elements, not into classes.
		const place = (element: HTMLElement | null, to: Point, duration: number) => {
			if (!element) return;
			const transform = `translate(${to.x}px, ${to.y}px)`;
			element.animate?.([{ transform: element.style.transform || transform }, { transform }], { duration: still ? 0 : duration, easing: EASE, fill: "forwards" });
			element.style.transform = transform;
		};
		// The caption rides beside the cursor: above and to its right, or beside the open menu.
		const bubbleAt = (point: Point, menu?: DOMRect): Point => {
			const box = bubble.current?.getBoundingClientRect();
			const width = box?.width || 288;
			const height = box?.height || 40;
			// Beside the open menu on whichever side has room, so it never covers the second click.
			const x = menu
				? (menu.right + GAP + width <= window.innerWidth - GAP ? menu.right + GAP : menu.left - GAP - width)
				: point.x + 20;
			const y = menu ? point.y - height / 2 : point.y - height - 24;
			return {
				x: Math.min(Math.max(GAP, x), window.innerWidth - width - GAP),
				y: Math.min(Math.max(GAP, y), window.innerHeight - height - GAP),
			};
		};
		const click = (target: DOMRect) => {
			const point = centre(target);
			if (ring.current) Object.assign(ring.current.style, { left: `${target.left - 3}px`, top: `${target.top - 3}px`, width: `${target.width + 6}px`, height: `${target.height + 6}px` });
			ring.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: still ? 0 : 150, fill: "forwards" });
			if (ripple.current) Object.assign(ripple.current.style, { left: `${point.x}px`, top: `${point.y}px` });
			ripple.current?.animate?.(
				[{ transform: "translate(-50%, -50%) scale(0.3)", opacity: 0.6 }, { transform: "translate(-50%, -50%) scale(1.6)", opacity: 0 }],
				{ duration: still ? 0 : 600, easing: "ease-out" },
			);
		};
		const closeMenu = (tries: number) => {
			if (tries <= 0 || trigger.getAttribute("data-state") !== "open") return;
			dispatch(document.querySelector('[role="menu"]'), new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			timers.push(window.setTimeout(() => closeMenu(tries - 1), 40));
		};
		let pointerInMenu = false;
		// Ends after its fade on a timer, not the animation's own callback, which may never fire.
		let ending = 0;
		const finish = (closeOpenedMenu = true) => {
			if (ending) return;
			stopped = true;
			// Close the menu this demo opened, unless the person moved into or clicked it to take over.
			// One Escape closes only the topmost layer (a submenu), so it repeats within the fade.
			if (menuOpened && closeOpenedMenu) closeMenu(4);
			root.current?.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: still ? 0 : 200, fill: "forwards" });
			ending = window.setTimeout(() => done.current(), still ? 0 : 200);
		};

		end.current = () => finish(true);
		const run = async () => {
			place(cursor.current, from, 0);
			place(bubble.current, bubbleAt(from), 0);
			// Click 1: the selector, which really opens.
			const selector = trigger.getBoundingClientRect();
			const first = centre(selector);
			place(cursor.current, first, MOVE_MS);
			place(bubble.current, bubbleAt(first), MOVE_MS);
			await wait(MOVE_MS);
			if (stopped) return;
			click(selector);
			if (trigger.getAttribute("data-state") !== "open") {
				menuOpened = true;
				dispatch(trigger, new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
			}
			// Click 2: another agent's logo in the menu's rail, once the menu draws it.
			let agent: HTMLElement | null = null;
			for (let tries = 0; tries < 20 && !agent && !stopped; tries += 1) {
				await wait(50);
				agent = document.querySelector<HTMLElement>(OTHER_AGENT);
			}
			await wait(SETTLE_MS);
			if (stopped || !agent) return;
			const target = agent.getBoundingClientRect();
			const second = centre(target);
			const menu = agent.closest('[role="menu"]')?.getBoundingClientRect();
			place(cursor.current, second, MOVE_MS);
			place(bubble.current, bubbleAt(second, menu), MOVE_MS);
			await wait(MOVE_MS);
			if (stopped) return;
			click(target);
			await wait(HOLD_MS);
			finish(!pointerInMenu);
		};
		void run();

		timers.push(window.setTimeout(() => finish(!pointerInMenu), FALLBACK_MS));
		const onKey = (event: KeyboardEvent) => { if (!own && event.key === "Escape") finish(true); };
		const onPointerMove = (event: PointerEvent) => {
			if (own || !menuOpened) return;
			const target = event.target;
			pointerInMenu = target instanceof Element && Boolean(target.closest('[role="menu"]'));
		};
		const onPointer = (event: PointerEvent) => {
			if (own || root.current?.contains(event.target as Node)) return;
			// Clicking inside the opened menu hands it over instead of closing it under the click.
			const inMenu = event.target instanceof Element && Boolean(event.target.closest('[role="menu"]'));
			finish(!inMenu);
		};
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("pointermove", onPointerMove, { capture: true, passive: true });
		window.addEventListener("pointerdown", onPointer, true);
		return () => {
			// Unmounted mid-demo (the chat closed): still leave the menu it opened closed.
			if (menuOpened && !ending) closeMenu(1);
			stopped = true;
			for (const timer of timers) window.clearTimeout(timer);
			window.clearTimeout(ending);
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("pointermove", onPointerMove, { capture: true });
			window.removeEventListener("pointerdown", onPointer, true);
		};
		// Runs once per demo: from and trigger are fixed when it starts.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const label = t("agentSwitchCoachmark.demoLabel");
	return createPortal(
		<div ref={root} data-testid="agent-switch-demo" className="pointer-events-none fixed inset-0 z-[calc(var(--z-overlay)+1)]">
			<div ref={ring} aria-hidden="true" className="fixed rounded-(--radius-control) opacity-0 ring-2 ring-primary" />
			<div ref={ripple} aria-hidden="true" className="fixed size-10 rounded-full bg-primary/40 opacity-0" />
			<div
				ref={bubble}
				role="group"
				aria-label={label}
				className="pointer-events-auto absolute left-0 top-0 flex w-72 items-center gap-2 rounded-lg border border-(--color-border-overlay) bg-overlay px-3 py-2 shadow-(--shadow-popover)"
			>
				<p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("agentSwitchCoachmark.demoCaption")}</p>
				<CloseButton size="icon-xs" aria-label={t("agentSwitchCoachmark.dismiss")} title={t("agentSwitchCoachmark.dismiss")} onClick={() => end.current()} />
			</div>
			<div ref={cursor} aria-hidden="true" className="absolute left-0 top-0">
				<MousePointer2 className="size-icon-lg -translate-x-0.5 -translate-y-0.5 text-foreground drop-shadow-md" />
			</div>
		</div>,
		document.body,
	);
}
