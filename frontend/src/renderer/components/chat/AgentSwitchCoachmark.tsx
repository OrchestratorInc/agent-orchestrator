import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	COACHMARK_SHOW_MS,
	coachmarkMayShow,
	dismissCoachmark,
	markCoachmarkShown,
	useAgentSwitchCoachmarkStore,
} from "../../lib/agent-switch-coachmark";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Popover, PopoverAnchor, PopoverArrow, PopoverContent } from "../ui/popover";
import { AgentSwitchDemo } from "./AgentSwitchDemo";

/** The composer's agent/model selector (AgentModelPicker's trigger). */
const PICKER_SELECTOR = '[data-telemetry-id="composer.model_picker"]';
/** Another dialog, popover, menu or the first-run onboarding is up: the coachmark waits. */
const BLOCKING_SELECTOR = [
	'[role="dialog"][data-state="open"]:not([data-agent-switch-coachmark])',
	'[role="alertdialog"][data-state="open"]',
	'[role="menu"][data-state="open"]',
	".first-run-onboarding",
].join(", ");

/** The page lets it show over this selector now: on screen, usable, and nothing else open. */
export function coachmarkPageAllows(trigger: HTMLElement, doc: Document = document): boolean {
	// Focused too: its one showing is never spent on a window the person is not using.
	return doc.visibilityState === "visible"
		&& doc.hasFocus()
		&& trigger.getClientRects().length > 0
		&& !trigger.closest("[inert]")
		&& !(trigger as HTMLButtonElement).disabled
		&& trigger.getAttribute("data-state") !== "open"
		&& !doc.querySelector(BLOCKING_SELECTOR);
}

/**
 * The one-time coachmark on a chat composer's agent selector (lib/agent-switch-coachmark).
 * Rendered beside the composer's settings, it finds the selector in the same
 * row and points at it. It waits while the agent works or anything else is open;
 * closing it, opening the selector, switching agents, Show me, or COACHMARK_SHOW_MS
 * on screen (paused while hovered or focused) ends it for good. Show me plays
 * AgentSwitchDemo over the real selector.
 */
export function AgentSwitchCoachmark({ sessionId, busy }: { sessionId: string; busy: boolean }) {
	const { t } = useTranslation();
	const owner = useId();
	const sentinel = useRef<HTMLSpanElement>(null);
	const [trigger, setTrigger] = useState<HTMLElement | null>(null);
	const [open, setOpen] = useState(false);
	// Only a tip that may still show follows the active-time tick; afterwards it never re-renders for it.
	const tick = useAgentSwitchCoachmarkStore((state) => (coachmarkMayShow(state, owner) ? state.tick : -1));
	const may = useAgentSwitchCoachmarkStore((state) => coachmarkMayShow(state, owner));
	// Another overlay opening or closing, or the window's focus changing, reads the page gates
	// again at once rather than at the next tick. Watched only while it may show (once per install).
	const [pageChange, setPageChange] = useState(0);
	useEffect(() => {
		// While the agent works it cannot show, so the page's churn is not watched.
		if (!may || busy) return;
		let frame = 0;
		const recheck = () => {
			if (!frame) frame = requestAnimationFrame(() => { frame = 0; setPageChange((count) => count + 1); });
		};
		const observer = new MutationObserver(recheck);
		observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state", "role"] });
		window.addEventListener("focus", recheck);
		window.addEventListener("blur", recheck);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame);
			window.removeEventListener("focus", recheck);
			window.removeEventListener("blur", recheck);
		};
	}, [may, busy]);
	// Gates read from the page are read again on every active-time tick and page change.
	useEffect(() => {
		const found = sentinel.current?.parentElement?.querySelector<HTMLElement>(PICKER_SELECTOR) ?? null;
		setTrigger(found);
		if (!found || !may || busy || !coachmarkPageAllows(found)) {
			setOpen(false);
			return;
		}
		// Claimed here, so two chats on screen never both show it.
		markCoachmarkShown(owner, sessionId);
		setOpen(coachmarkMayShow(useAgentSwitchCoachmarkStore.getState(), owner));
	}, [busy, may, owner, pageChange, sessionId, tick]);
	// Opening the selector, by click or shortcut, ends it: watched for as long as this chat
	// holds its showing, so opening it while the coachmark is hidden (blurred, busy) counts too.
	const claimed = useAgentSwitchCoachmarkStore((state) => state.done === "shown" && state.owner === owner);
	useEffect(() => {
		if (!claimed || !trigger) return;
		const observer = new MutationObserver(() => {
			if (trigger.getAttribute("data-state") === "open" || trigger.getAttribute("aria-expanded") === "true") dismissCoachmark("open_selector");
		});
		observer.observe(trigger, { attributes: true, attributeFilter: ["data-state", "aria-expanded"] });
		return () => observer.disconnect();
	}, [claimed, trigger]);
	// It goes away after COACHMARK_SHOW_MS on screen; time hovered or focused, or hidden, does not count.
	// Hover and focus pause it independently; a hidden tip gets neither leave nor blur, so hiding clears both.
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const held = hovered || focused;
	const remaining = useRef(COACHMARK_SHOW_MS);
	useEffect(() => {
		if (!open) {
			setHovered(false);
			setFocused(false);
			return;
		}
		if (held) return;
		const started = Date.now();
		const timer = window.setTimeout(() => dismissCoachmark("timeout"), remaining.current);
		return () => {
			window.clearTimeout(timer);
			remaining.current = Math.max(0, remaining.current - (Date.now() - started));
		};
	}, [open, held]);
	const [demo, setDemo] = useState<{ x: number; y: number }>();
	const showMe = (button: HTMLElement) => {
		const box = button.getBoundingClientRect();
		dismissCoachmark("show_me");
		setDemo({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
	};
	// It arrives from a blur to sharp over 300ms rather than at once.
	const content = useRef<HTMLDivElement>(null);
	useEffect(() => {
		if (!open || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		content.current?.animate?.(
			[{ opacity: 0, filter: "blur(8px)" }, { opacity: 1, filter: "blur(0)" }],
			{ duration: 300, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
		);
	}, [open]);
	const anchor = useMemo(() => ({ current: trigger }), [trigger]);
	const label = t("agentSwitchCoachmark.dismiss");
	return (
		<>
			<span ref={sentinel} hidden />
			{trigger ? (
				<Popover open={open}>
					<PopoverAnchor virtualRef={anchor as React.RefObject<HTMLElement>} />
					<PopoverContent
						ref={content}
						side="top"
						align="start"
						sideOffset={10}
						hideWhenDetached
						data-agent-switch-coachmark=""
						data-testid="agent-switch-coachmark"
						aria-label={t("agentSwitchCoachmark.title")}
						className="flex w-64 flex-col p-3 data-[state=open]:animate-none"
						// It teaches, it never takes the composer's focus or its keys.
						onOpenAutoFocus={(event) => event.preventDefault()}
						onCloseAutoFocus={(event) => event.preventDefault()}
						onInteractOutside={(event) => event.preventDefault()}
						onEscapeKeyDown={(event) => event.preventDefault()}
						onPointerEnter={() => setHovered(true)}
						onPointerLeave={() => setHovered(false)}
						onFocus={() => setFocused(true)}
						// Focus moving between its own controls is still focus inside it.
						onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false); }}
					>
						<div className="flex items-center justify-between gap-2">
							<p className="text-control font-medium text-foreground">{t("agentSwitchCoachmark.title")}</p>
							<CloseButton size="icon-xs" aria-label={label} title={label} className="-my-1 -mr-1" onClick={() => dismissCoachmark("close")} />
						</div>
						<p className="mt-1 text-xs text-muted-foreground">{t("agentSwitchCoachmark.body")}</p>
						<div className="mt-3 flex justify-end">
							{/* Set close inside the tip's corner, so it takes the nested control radius. */}
							<Button type="button" size="xs" variant="primary" className="rounded-(--radius-control-nested)" onClick={(event) => showMe(event.currentTarget)}>
								{t("agentSwitchCoachmark.showMe")}
							</Button>
						</div>
						<PopoverArrow />
					</PopoverContent>
				</Popover>
			) : null}
			{demo && trigger ? <AgentSwitchDemo trigger={trigger} from={demo} onDone={() => setDemo(undefined)} /> : null}
		</>
	);
}
