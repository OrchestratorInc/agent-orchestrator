import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import type { SessionProvisionStep } from "../../types/workspace";
import { Button } from "../ui/button";

type StepStatus = SessionProvisionStep["status"] | "failed";

function stepLabel(step: SessionProvisionStep, status: StepStatus, agentName: string, t: TFunction): string {
	if (step.id === "agent") return t("chat.startup.step.agent", { agent: agentName });
	if (step.id === "worktree" && status === "done") return t("chat.startup.step.worktreeDone");
	return t(`chat.startup.step.${step.id}`);
}

/**
 * The single-line label shown in LiveResponseStatus while a session starts.
 * Shows the active step directly so startup reads as one calm morphing line,
 * falling back to the generic label once steps finish or before one starts.
 */
export function startupStatusLabel(
	startup: { failed: boolean; steps: readonly SessionProvisionStep[]; agentName: string; label?: string },
	t: TFunction,
): string {
	if (startup.failed) return startup.label ?? t("chat.startup.failed");
	if (startup.label) return startup.label;
	const active = startup.steps.find((step) => step.status === "running");
	if (active) return stepLabel(active, "running", startup.agentName, t);
	return t("chat.startup.running");
}

/** Whether a failed session start error was caused by an unresolved repository default branch. */
export function isDefaultBranchUnresolvedError(error: string | undefined): boolean {
	if (!error) return false;
	return error.includes("DEFAULT_BRANCH_UNRESOLVED") || error.toLowerCase().includes("default branch is unresolved");
}

/**
 * The quiet step list and failure details shown under LiveResponseStatus:
 * revealed on click while starting, and shown immediately if startup fails.
 */
export function SessionStartup({
	failed,
	steps,
	error,
	errorDetail,
	agentName,
	onRetry,
	onOpenProjectSettings,
	retrying,
	retryError,
	retryLabel,
}: {
	failed: boolean;
	steps: readonly SessionProvisionStep[];
	error?: string;
	/** What the failed step printed (git's output for a failed checkout), shown as is under the error. */
	errorDetail?: string;
	agentName: string;
	branch?: string;
	namingBranch?: boolean;
	onRetry?: () => void;
	onOpenProjectSettings?: () => void;
	retrying?: boolean;
	retryError?: string;
	retryLabel?: string;
}) {
	const { t } = useTranslation();
	const defaultBranchUnresolved = isDefaultBranchUnresolvedError(error);
	return (
		<section aria-label={t("chat.startup.label")} data-testid="session-startup" data-failed={failed || undefined}>
			{steps.length > 0 ? (
				<ol aria-label={t("chat.startup.steps")} className="mt-0.5 flex flex-col gap-0.5 pl-5">
					{steps.map((step) => {
						// The daemon leaves the stage it stopped in "running"; the failed
						// session is what makes that stage the one that failed.
						const status: StepStatus = failed && step.status === "running" ? "failed" : step.status;
						const label = stepLabel(step, status, agentName, t);
						return (
							<li
								key={step.id}
								data-step={step.id}
								data-status={status}
								className="flex min-h-5 items-center text-xs"
							>
								<span className="sr-only">{t(`chat.startup.status.${status}`)}:</span>
								<span
									className={cn(
										"min-w-0 truncate",
										status === "pending" && "text-passive",
										status === "running" && "text-foreground",
										(status === "done" || status === "warning") && "text-muted-foreground",
										status === "failed" && "text-destructive",
									)}
								>
									{label}
								</span>
									{status === "warning" ? <span aria-hidden="true" className="shrink-0 text-xs text-warning">{t("chat.startup.status.warning")}</span> : null}
							</li>
						);
					})}
				</ol>
			) : null}
			{failed ? (
				<div className="mt-1.5 flex flex-col items-start gap-2 pl-5">
					{defaultBranchUnresolved ? (
						<p className="text-xs leading-snug text-foreground">
							{t("newTask.branchUnresolved", {
								defaultValue: "Choose a base branch in project settings, then start again.",
							})}
						</p>
					) : null}
					{error ? <p className="text-xs leading-snug text-muted-foreground">{error}</p> : null}
					{errorDetail ? <StartupErrorDetail detail={errorDetail} /> : null}
					{onRetry || (defaultBranchUnresolved && onOpenProjectSettings) ? (
						<div className="flex flex-wrap items-center gap-2">
							{defaultBranchUnresolved && onOpenProjectSettings ? (
								<Button type="button" size="sm" variant="primary" onClick={onOpenProjectSettings}>
									{t("shell.projectSettings")}
								</Button>
							) : null}
							{onRetry ? (
								<Button type="button" size="sm" variant="secondary" onClick={onRetry} disabled={retrying}>
									{retrying ? t("chat.startup.retrying") : retryLabel ?? t("chat.startup.retry")}
								</Button>
							) : null}
						</div>
					) : null}
					{retryError ? <p role="alert" className="text-xs leading-snug text-destructive">{retryError}</p> : null}
				</div>
			) : null}
		</section>
	);
}

/**
 * A failed start's output as printed (git's error and each repository's state
 * for a failed checkout), which the error above it names: scrollable and
 * selectable so it can be read and copied.
 */
export function StartupErrorDetail({ detail, className }: { detail: string; className?: string }) {
	return (
		<pre
			className={cn(
				"max-h-48 w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-left font-mono text-xs text-muted-foreground select-text",
				className,
			)}
			data-testid="session-startup-detail"
		>
			{detail}
		</pre>
	);
}



