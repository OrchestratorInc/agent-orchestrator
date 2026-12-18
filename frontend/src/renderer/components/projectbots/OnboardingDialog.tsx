import { ArrowLeft, Cloud, XIcon } from "@/components/app-icons";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "../ui/dialog";

export type OnboardingStep = "meet" | "where" | "repos";
const STEPS: readonly OnboardingStep[] = ["meet", "where", "repos"];
const STEP_KEYS = { meet: "projectBots.create.step.meet", where: "projectBots.create.step.where", repos: "projectBots.create.step.repos" } as const satisfies Record<OnboardingStep, string>;

/**
 * The New orchestrator onboarding's pop-up: the steps so far as bars beside
 * the step's name, Back when a step has one, and ✕. A click outside does not
 * close it, since closing it gives up the orchestrator.
 */
export function OnboardingDialog({ step, cloud, onBack, onClose, children }: {
	step: OnboardingStep;
	/** Made in Cloud: a Cloud chip beside the step's name. */
	cloud?: boolean;
	onBack?: () => void;
	onClose: () => void;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const reached = STEPS.indexOf(step);
	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent showCloseButton={false} aria-describedby={undefined} onInteractOutside={(event) => event.preventDefault()} className="max-h-full w-150 max-w-full overflow-y-auto" data-onboarding-dialog={step}>
				<div className="flex flex-col items-center px-3 pb-3">
					<div className="mb-3.5 flex items-center self-stretch">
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
							<span aria-hidden="true">
								{t("projectBots.create.title")} · {t(STEP_KEYS[step])}
							</span>
							{cloud ? (
								<span className="inline-flex h-5 items-center gap-1 rounded-sm bg-muted px-1.5">
									<Cloud aria-hidden="true" className="size-icon-xs" />
									{t("createProject.placementCloud")}
								</span>
							) : null}
						</div>
						<DialogClose asChild>
							<Button variant="quiet" size="icon" aria-label={t("common.close")}>
								<XIcon aria-hidden="true" className="size-icon-md" />
							</Button>
						</DialogClose>
					</div>
					{children}
				</div>
			</DialogContent>
		</Dialog>
	);
}
