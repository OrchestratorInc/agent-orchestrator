import { Check, X } from "@/components/app-icons";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/utils";
import type { SessionProvisionStep } from "../../types/workspace";
import { ErrorIdNote } from "../ErrorIdNote";
import { Button } from "../ui/button";
import { ResponseSpinner, STEP_MARK_SLOT_CLASS } from "./ChatTimelineItems";

type StepStatus = SessionProvisionStep["status"] | "failed";

/**
 * The checklist a starting Chat session shows under its opening brief. The
 * shared LiveResponseStatus header stays mounted while this checklist collapses
 * on handoff. A failed start keeps its failed step and Retry.
 */
export function SessionStartup({
	failed,
	steps,
	error,
	errorDetail,
	errorId,
	agentName,
	onRetry,
	retrying,
	retryError,
	retryLabel,
}: {
	failed: boolean;
	steps: readonly SessionProvisionStep[];
	error?: string;
	/** What the failed step printed (git's output for a failed checkout), shown as is under the error. */
	errorDetail?: string;
	/** The failed start's error ID, shown under its reason. */
	errorId?: string;
	agentName: string;
	branch?: string;
	namingBranch?: boolean;
	onRetry?: () => void;
	retrying?: boolean;
	retryError?: string;
	retryLabel?: string;
}) {
	const { t } = useTranslation();
	// A start that has just begun reveals its steps one by one; reopening a session
	// part-way through setup shows them at once.
	const [stagger] = useState(() => !failed && !steps.some((step) => step.status === "done") &&
		steps.every((step) => !step.startedAt || Date.now() - Date.parse(step.startedAt) < 3000));
	return (
		<section aria-label={t("chat.startup.label")} data-testid="session-startup" data-failed={failed || undefined}>
			<ol aria-label={t("chat.startup.steps")} className="mt-1 flex flex-col">
				{steps.map((step, index) => {
					// The daemon leaves the stage it stopped in "running"; the failed
					// session is what makes that stage the one that failed.
					const status: StepStatus = failed && step.status === "running" ? "failed" : step.status;
					// One plain-language label per step; the workspace step reports when it is done.
					const label = step.id === "agent"
						? t("chat.startup.step.agent", { agent: agentName })
						: step.id === "worktree" && status === "done"
							? t("chat.startup.step.worktreeDone")
							: t(`chat.startup.step.${step.id}`);
					return (
						<li
							key={step.id}
							data-step={step.id}
							data-status={status}
							className={cn("flex min-h-7 items-center gap-2 text-xs", stagger && "session-startup-step-in")}
							style={stagger ? { animationDelay: `${index * 90}ms` } : undefined}
						>
							{/* The same slot and gap as the live row's mark above and the step
							    rows' icons, so every mark starts on one left edge and the
							    labels start together. */}
							<span className={STEP_MARK_SLOT_CLASS}>
								<StepIcon status={status} />
							</span>
							<span className="sr-only">{t(`chat.startup.status.${status}`)}:</span>
							<span
								className={cn(
									"min-w-0 truncate",
									status === "pending" && "text-passive",
									status === "running" && "chat-working-shimmer",
									status === "done" && "text-muted-foreground",
									status === "failed" && "text-destructive",
								)}
							>
								{label}
							</span>
						</li>
					);
				})}
			</ol>
			{failed ? (
				<div className="mt-1 flex flex-col items-start gap-2 pl-5">
					{error ? <p className="text-xs leading-snug text-muted-foreground">{error}</p> : null}
					{errorDetail ? <StartupErrorDetail detail={errorDetail} /> : null}
					<ErrorIdNote errorId={errorId} />
					<p className="text-xs leading-snug text-muted-foreground">{t("chat.startup.saved")}</p>
					{onRetry ? (
						<Button type="button" size="sm" variant="secondary" onClick={onRetry} disabled={retrying}>
							{retrying ? t("chat.startup.retrying") : retryLabel ?? t("chat.startup.retry")}
						</Button>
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

function StepIcon({ status }: { status: StepStatus }) {
	const className = "size-3 shrink-0";
	switch (status) {
		case "running":
			return <ResponseSpinner />;
		case "done":
			return <Check aria-hidden="true" className={cn(className, "text-muted-foreground")} />;
		case "failed":
			return <X aria-hidden="true" className={cn(className, "text-destructive")} />;
		case "pending":
			// Not started: a dashed ring, the same mark the plan uses for a step still to come.
			return (
				<svg aria-hidden="true" viewBox="0 0 16 16" className={cn(className, "text-passive")}>
					<circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2.6 2.7" strokeLinecap="round" />
				</svg>
			);
	}
}



