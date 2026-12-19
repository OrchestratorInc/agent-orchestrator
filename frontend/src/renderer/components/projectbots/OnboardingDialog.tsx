import type { CSSProperties, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { botColorVar } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { BotMascot } from "../bots/BotMascot";
import { Button } from "../ui/button";
import { CloseButton } from "../ui/close-button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";

export type OnboardingStep = "objective" | "character" | "repos";

/**
 * The New orchestrator pop-up: the step's preview on the left, and on the right
 * ✕, the step's question as its heading, the step and its footer. A click
 * outside does not close it, so a half-made one is not lost to a stray click.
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
	return (
		<Dialog open onOpenChange={(open) => !open && !closeDisabled && onClose()}>
			<DialogContent
				showCloseButton={false}
				aria-describedby={undefined}
				// Opening doesn't land on the corner ✕: Tab reaches the step's choices first.
				onOpenAutoFocus={(event) => event.preventDefault()}
				className="max-h-full w-190 max-w-full overflow-y-auto"
				data-onboarding-dialog={step}
			>
				<DialogTitle className="sr-only">{t("projectBots.create.title")}</DialogTitle>
				<div className="-m-2 flex h-125">
					<div className="flex w-70 shrink-0 flex-col items-center justify-center overflow-hidden rounded-lg bg-muted px-6 py-6 text-center" data-onboarding-preview="">
						{preview}
					</div>
					<div className="flex min-h-0 min-w-0 flex-1 flex-col pt-1 pl-5">
						{/* The step's question and the ✕ share the top row; the ✕ sits in the corner. */}
						<div className="flex items-center gap-3">
							<h2 className="min-w-0 flex-1 text-heading-sm font-semibold text-foreground">{heading}</h2>
							<DialogClose asChild>
								<CloseButton aria-label={t("common.close")} disabled={closeDisabled} />
							</DialogClose>
						</div>
						<div key={step} className="flex min-h-0 flex-1 flex-col" data-new-orchestrator-step={step}>
							{subheading ? <p className="mt-1.5 text-sm text-muted-foreground">{subheading}</p> : null}
							{/* Every step keeps the pop-up's size: a long one scrolls here, its gutter leaving room for rows that reach toward the preview. */}
							<div className="mt-5 -ml-3 flex min-h-0 flex-1 flex-col overflow-y-auto pl-3">{children}</div>
							<div className="flex items-center gap-2 pt-5">{footer}</div>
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
