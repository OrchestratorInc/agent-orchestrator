import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	coachmarkMayShow,
	dismissCoachmark,
	markCoachmarkShown,
	useAgentSwitchCoachmarkStore,
} from "../../lib/agent-switch-coachmark";
import { CloseButton } from "../ui/close-button";
import { Popover, PopoverAnchor, PopoverArrow, PopoverContent } from "../ui/popover";

/** The composer's agent/model selector (AgentModelPicker's trigger). */
const PICKER_SELECTOR = '[data-telemetry-id="composer.model_picker"]';
/** Another dialog, popover or the first-run onboarding is up: the coachmark waits. */
const BLOCKING_SELECTOR = [
	'[role="dialog"][data-state="open"]:not([data-agent-switch-coachmark])',
	'[role="alertdialog"][data-state="open"]',
	".first-run-onboarding",
].join(", ");

/** The page lets it show over this selector now: on screen, usable, and nothing else open. */
export function coachmarkPageAllows(trigger: HTMLElement, doc: Document = document): boolean {
	return doc.visibilityState === "visible"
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
 * closing it, opening the selector or switching agents ends it for good.
 */
export function AgentSwitchCoachmark({ sessionId, busy }: { sessionId: string; busy: boolean }) {
	const { t } = useTranslation();
	const owner = useId();
	const sentinel = useRef<HTMLSpanElement>(null);
	const [trigger, setTrigger] = useState<HTMLElement | null>(null);
	const [open, setOpen] = useState(false);
	const tick = useAgentSwitchCoachmarkStore((state) => state.tick);
	const may = useAgentSwitchCoachmarkStore((state) => coachmarkMayShow(state, owner));
	// Gates read from the page are read again on every active-time tick.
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
	}, [busy, may, owner, sessionId, tick]);
	// Opening the selector, by click or shortcut, ends it.
	useEffect(() => {
		if (!open || !trigger) return;
		const observer = new MutationObserver(() => {
			if (trigger.getAttribute("data-state") === "open" || trigger.getAttribute("aria-expanded") === "true") dismissCoachmark("open_selector");
		});
		observer.observe(trigger, { attributes: true, attributeFilter: ["data-state", "aria-expanded"] });
		return () => observer.disconnect();
	}, [open, trigger]);
	const anchor = useMemo(() => ({ current: trigger }), [trigger]);
	const label = t("agentSwitchCoachmark.dismiss");
	return (
		<>
			<span ref={sentinel} hidden />
			{trigger ? (
				<Popover open={open}>
					<PopoverAnchor virtualRef={anchor as React.RefObject<HTMLElement>} />
					<PopoverContent
						side="top"
						align="start"
						sideOffset={10}
						hideWhenDetached
						data-agent-switch-coachmark=""
						data-testid="agent-switch-coachmark"
						aria-label={t("agentSwitchCoachmark.title")}
						className="flex w-64 items-start gap-2 p-3"
						// It teaches, it never takes the composer's focus or its keys.
						onOpenAutoFocus={(event) => event.preventDefault()}
						onCloseAutoFocus={(event) => event.preventDefault()}
						onInteractOutside={(event) => event.preventDefault()}
						onEscapeKeyDown={(event) => event.preventDefault()}
					>
						<div className="min-w-0 flex-1">
							<p className="text-control font-medium text-foreground">{t("agentSwitchCoachmark.title")}</p>
							<p className="mt-1 text-xs text-muted-foreground">{t("agentSwitchCoachmark.body")}</p>
						</div>
						<CloseButton size="icon-xs" aria-label={label} title={label} className="-my-1 -mr-1" onClick={() => dismissCoachmark("close")} />
						<PopoverArrow />
					</PopoverContent>
				</Popover>
			) : null}
		</>
	);
}
