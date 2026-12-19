import { type CSSProperties, createContext, type ReactNode, type RefObject, useCallback, useContext, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { botColorVar } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { BotMascot } from "../bots/BotMascot";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Dialog, DialogClose, DialogContent, DialogOverlay, DialogTitle } from "../ui/dialog";

export type OnboardingStep = "objective" | "character" | "repos";

/** Where the preview's content last sat, kept across steps so a move between them can glide instead of jump. */
export const OnboardingPreviewMotion = createContext<RefObject<number | undefined> | null>(null);

/** Slides the preview's content from where it last sat to where it sits now, whenever that moves. */
function usePreviewGlide() {
	const last = useContext(OnboardingPreviewMotion);
	const node = useRef<HTMLDivElement | null>(null);
	const glide = useCallback((el: HTMLDivElement | null) => {
		if (!el || !last) return;
		// offsetTop is the laid-out place, so a glide in flight does not skew the next one.
		const top = el.offsetTop;
		const from = last.current;
		last.current = top;
		if (from === undefined || from === top || typeof el.animate !== "function" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
		el.animate([{ transform: `translateY(${from - top}px)` }, { transform: "none" }], { duration: 200, easing: "cubic-bezier(0.2, 0, 0, 1)" });
	}, [last]);
	// A part of the preview that eases its own height (the folding description) settles the place when it ends,
	// so the next render does not glide from where the content sat before it.
	const settle = useCallback((event: TransitionEvent) => {
		if (last && event.currentTarget instanceof HTMLElement) last.current = event.currentTarget.offsetTop;
	}, [last]);
	// A step that opens a new pop-up attaches its preview after the first render, so attaching measures too.
	const ref = useCallback((el: HTMLDivElement | null) => {
		node.current?.removeEventListener("transitionend", settle);
		node.current = el;
		el?.addEventListener("transitionend", settle);
		glide(el);
	}, [glide, settle]);
	useLayoutEffect(() => glide(node.current));
	return ref;
}

/**
 * The New orchestrator pop-up: the step's preview on the left, and on the right
 * ✕, the step's question as its heading, the step and its footer. It keeps one
 * size on every step, and its preview glides when a step moves it.
 */
export function OnboardingDialog({ step, preview, heading, subheading, footer, onClose, closeDisabled, children }: {
	step: OnboardingStep;
	preview: ReactNode;
	heading: string;
	subheading?: string;
	footer: ReactNode;
	onClose: () => void;
	/** While it is being made: ✕ and Escape wait, so closing never leaves one made behind it. */
	closeDisabled?: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const glide = usePreviewGlide();
	// Opening always lands on the first step; the repos step mounts a new pop-up in its place, which must not zoom or fade in again.
	const continued = step === "repos";
	return (
		<Dialog open onOpenChange={(open) => !open && !closeDisabled && onClose()}>
			<DialogContent
				showCloseButton={false}
				aria-describedby={undefined}
				// Opening doesn't land on the corner ✕: Tab reaches the step's choices first.
				onOpenAutoFocus={(event) => event.preventDefault()}
				overlay={continued ? <DialogOverlay className="data-[state=open]:animate-none" /> : undefined}
				className="max-h-full w-200 max-w-full overflow-y-auto"
				// Inline, so it also wins over interface v2's dialog zoom (styles.css).
				style={continued ? { animation: "none" } : undefined}
				data-onboarding-dialog={step}
			>
				<DialogTitle className="sr-only">{t("projectBots.create.title")}</DialogTitle>
				<div className="-m-1 flex h-135">
					<div className="flex w-70 shrink-0 flex-col items-center justify-center overflow-hidden rounded-lg bg-muted px-6 py-6 text-center" data-onboarding-preview="">
						<div ref={glide} className="flex w-full flex-col items-center">{preview}</div>
					</div>
					{/* The same gap to the preview as the pop-up's inset at its right edge, on every step. */}
					<div className="flex min-h-0 min-w-0 flex-1 flex-col pt-1 pl-3">
						{/* The step's question and the ✕ share the top row; the ✕ sits in the corner. */}
						<div className="flex items-center gap-3">
							<h2 className="min-w-0 flex-1 text-heading-sm font-semibold text-foreground">{heading}</h2>
							<DialogClose asChild>
								<CloseButton aria-label={t("common.close")} disabled={closeDisabled} />
							</DialogClose>
						</div>
						<div key={step} className="flex min-h-0 flex-1 flex-col" data-new-orchestrator-step={step}>
							{subheading ? <p className="mt-1.5 text-sm text-muted-foreground">{subheading}</p> : null}
							{/* Every step keeps the pop-up's size: a long one scrolls here. */}
							<div className="mt-6 flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
							<div className="flex items-center gap-2 pt-6">{footer}</div>
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}

/** The footer's Back: a quiet surface on the left, before the step's own actions on the right. */
export function OnboardingBack({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
	const { t } = useTranslation();
	return (
		<Button variant="secondary" className="mr-auto" disabled={disabled} onClick={onClick}>
			{t("createProject.back")}
		</Button>
	);
}

/** The preview's orchestrator: its look, large, over a shadow in its colour. */
export function PreviewMascot({ look }: { look: string }) {
	return (
		<span aria-hidden="true" className="relative flex h-28 w-32 items-end justify-center">
			<span className="absolute bottom-0.5 h-3.5 w-28 rounded-full bg-(--bot-shadow)" style={{ "--bot-shadow": `color-mix(in oklch, ${botColorVar(look)} 42%, black)` } as CSSProperties} />
			<BotMascot color={look} className="relative mb-1.5 h-24 w-28" />
		</span>
	);
}

/** A radio's dot, for rows and cards that are radios themselves. */
export function RadioDot({ checked }: { checked: boolean }) {
	return (
		<span aria-hidden="true" className={cn("flex size-4.5 shrink-0 items-center justify-center rounded-full", checked ? "bg-foreground" : "ring-1 ring-inset ring-foreground/30")}>
			{checked ? <span className="size-1.5 rounded-full bg-background" /> : null}
		</span>
	);
}
