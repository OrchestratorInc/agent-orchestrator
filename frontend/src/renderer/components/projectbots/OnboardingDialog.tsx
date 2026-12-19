import { ArrowLeft, XIcon } from "@/components/app-icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";

export type OnboardingStep = "objective" | "character" | "repos";
const STEPS: readonly OnboardingStep[] = ["objective", "character", "repos"];
const STEP_KEYS = {
	objective: "projectBots.create.step.objective",
	character: "projectBots.create.step.character",
	repos: "projectBots.create.step.repos",
} as const satisfies Record<OnboardingStep, string>;

/**
 * The New orchestrator pop-up: the steps so far as bars beside "Step N of 3",
 * Back when a step has one, and ✕. `preview` is the step's preview, on the left
 * of a wider pop-up. A click outside does not close it, so a half-made one is
 * not lost to a stray click.
 */
export function OnboardingDialog({ step, preview, onBack, onClose, children }: {
	step: OnboardingStep;
	preview?: ReactNode;
	onBack?: () => void;
	onClose: () => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const reached = STEPS.indexOf(step);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				showCloseButton={false}
				aria-describedby={undefined}
				onInteractOutside={(event) => event.preventDefault()}
				className={cn("max-h-full max-w-full overflow-y-auto", preview ? "w-225" : "w-160")}
				data-onboarding-dialog={step}
			>
				<div className={cn("flex", preview && "-m-2 min-h-140")}>
					{preview ? (
						<div className="flex w-90 shrink-0 flex-col items-center justify-center rounded-lg bg-muted px-6.5 py-7" data-onboarding-preview="">
							{preview}
						</div>
					) : null}
					<div className={cn("flex min-w-0 flex-1 flex-col", preview ? "px-5 pt-2 pb-5" : "px-3 pb-3")}>
						<div className="-mx-1.5 mb-4 flex items-center">
							{onBack ? (
								<Button variant="quiet" size="icon" aria-label={t("createProject.back")} onClick={onBack}>
									<ArrowLeft aria-hidden="true" className="size-icon-md" />
								</Button>
							) : (
								<span className="size-control-form" />
							)}
							<div className="flex flex-1 items-center justify-center gap-2.5 text-xs text-muted-foreground">
								<span aria-hidden="true" className="flex gap-1">
									{STEPS.map((item, index) => <span key={item} className={cn("h-1 w-5.5 rounded-full", index <= reached ? "bg-foreground" : "bg-border-strong")} />)}
								</span>
								<DialogTitle className="sr-only">{t("projectBots.create.title")}</DialogTitle>
								<span>{t("projectBots.create.stepOf", { current: reached + 1, total: STEPS.length, step: t(STEP_KEYS[step]) })}</span>
							</div>
							<DialogClose asChild>
								<Button variant="quiet" size="icon" aria-label={t("common.close")}>
									<XIcon aria-hidden="true" className="size-icon-md" />
								</Button>
							</DialogClose>
						</div>
						<div key={step} className="flex flex-1 animate-in fade-in-0 duration-moderate flex-col motion-reduce:animate-none" data-new-orchestrator-step={step}>
							{children}
						</div>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
