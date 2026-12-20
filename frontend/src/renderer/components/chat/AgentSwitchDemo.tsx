import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { MousePointer2 } from "@/components/app-icons";
import demoVideo from "../../assets/agent-switch-demo.mp4";
import { CloseButton } from "../ui/close-button";

/** Cursor travel from Show me to the selector. */
const MOVE_MS = 900;
/** The demo ends by itself if the clip never ends (it failed to load or play). */
const FALLBACK_MS = 16_000;
const EASE = "cubic-bezier(0.77, 0, 0.175, 1)";

function reducedMotion(): boolean {
	return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Show me, from the agent switch coachmark: a cursor glides from where Show me
 * was clicked to the real agent selector and clicks it (a ripple and a ring
 * on the selector, nothing actually opens), with a small clip of a real agent
 * switch playing beside the cursor. Ends when the clip ends, on Escape, on
 * any click, or with its close button.
 */
export function AgentSwitchDemo({ trigger, from, onDone }: { trigger: HTMLElement; from: { x: number; y: number }; onDone: () => void }) {
	const { t } = useTranslation();
	const root = useRef<HTMLDivElement>(null);
	const traveller = useRef<HTMLDivElement>(null);
	const ring = useRef<HTMLDivElement>(null);
	const ripple = useRef<HTMLDivElement>(null);
	const done = useRef(onDone);
	done.current = onDone;

	useEffect(() => {
		const box = trigger.getBoundingClientRect();
		const to = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
		const still = reducedMotion();
		// Ends after its fade on a timer, not the animation's own callback, which may never fire.
		let ending = 0;
		const finish = () => {
			if (ending) return;
			root.current?.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: still ? 0 : 200, fill: "forwards" });
			ending = window.setTimeout(() => done.current(), still ? 0 : 200);
		};
		// Positions are set from the measured selector, so they go on the elements, not into classes.
		if (ring.current) Object.assign(ring.current.style, { left: `${box.left - 3}px`, top: `${box.top - 3}px`, width: `${box.width + 6}px`, height: `${box.height + 6}px` });
		if (ripple.current) Object.assign(ripple.current.style, { left: `${to.x}px`, top: `${to.y}px` });
		const start = still ? to : from;
		const move = traveller.current?.animate?.(
			[{ transform: `translate(${start.x}px, ${start.y}px)` }, { transform: `translate(${to.x}px, ${to.y}px)` }],
			{ duration: still ? 0 : MOVE_MS, easing: EASE, fill: "forwards" },
		);
		if (traveller.current && !move) traveller.current.style.transform = `translate(${to.x}px, ${to.y}px)`;
		const click = window.setTimeout(() => {
			ring.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 150, fill: "forwards" });
			ripple.current?.animate?.(
				[{ transform: "translate(-50%, -50%) scale(0.3)", opacity: 0.6 }, { transform: "translate(-50%, -50%) scale(1.6)", opacity: 0 }],
				{ duration: still ? 0 : 600, easing: "ease-out", fill: "forwards" },
			);
		}, still ? 0 : MOVE_MS);
		const fallback = window.setTimeout(finish, FALLBACK_MS);
		const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") finish(); };
		const onPointer = (event: PointerEvent) => {
			// Its own close button and video are inside; a click anywhere else ends it.
			if (!root.current?.contains(event.target as Node)) finish();
		};
		window.addEventListener("keydown", onKey, true);
		window.addEventListener("pointerdown", onPointer, true);
		const video = root.current?.querySelector("video");
		video?.addEventListener("ended", finish);
		video?.addEventListener("error", finish);
		return () => {
			window.clearTimeout(click);
			window.clearTimeout(fallback);
			window.clearTimeout(ending);
			window.removeEventListener("keydown", onKey, true);
			window.removeEventListener("pointerdown", onPointer, true);
			video?.removeEventListener("ended", finish);
			video?.removeEventListener("error", finish);
		};
		// Runs once per demo: from and trigger are fixed when it starts.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const label = t("agentSwitchCoachmark.demoLabel");
	return createPortal(
		<div ref={root} data-testid="agent-switch-demo" className="pointer-events-none fixed inset-0 z-overlay">
			<div ref={ring} aria-hidden="true" className="fixed rounded-(--radius-control) opacity-0 ring-2 ring-primary" />
			<div ref={ripple} aria-hidden="true" className="fixed size-10 rounded-full bg-primary/40 opacity-0" />
			<div ref={traveller} className="absolute left-0 top-0">
				<MousePointer2 aria-hidden="true" className="size-icon-lg -translate-x-0.5 -translate-y-0.5 text-foreground drop-shadow-md" />
				{/* The clip rides above and to the right of the cursor, where the chat has room. */}
				<div
					role="group"
					aria-label={label}
					className="pointer-events-auto absolute bottom-6 left-5 w-96 overflow-hidden rounded-lg border border-(--color-border-overlay) bg-overlay shadow-(--shadow-popover)"
				>
					<video src={demoVideo} autoPlay muted playsInline aria-label={label} className="block w-full" />
					<div className="flex items-center gap-2 px-3 py-2">
						<p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("agentSwitchCoachmark.demoCaption")}</p>
						<CloseButton size="icon-xs" aria-label={t("agentSwitchCoachmark.dismiss")} title={t("agentSwitchCoachmark.dismiss")} onClick={() => done.current()} />
					</div>
				</div>
			</div>
		</div>,
		document.body,
	);
}
