import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronRight, Copy, Loader2, RotateCcw } from "@/components/app-icons";
import type { TFunction } from "i18next";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MessageKey } from "../i18n";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudScriptRuns } from "../hooks/useCloudScriptRuns";
import { useCloudSessionStartRequestInFlight } from "../hooks/useCloudWorkspaceReady";
import { cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { requestCheckoutUntilWorkerAnswers } from "../../../../packages/shared/cloud/session-lifecycle";
import { isWorkspaceFailure, requestCloudWorkspaceCheckout, retryCloudSessionStartup, START_REQUEST_TIMEOUT_CODE, type CloudStartupProblem } from "../lib/cloud-lifecycle";
import { latestScriptRun } from "../lib/cloud-script-runs";
import { cn } from "../lib/utils";
import { CoderWorkspaceLinkButton } from "./CoderWorkspaceLinkButton";
import { SessionComputeFailure, SessionComputeFailureAction } from "./SessionCompute";
import type { WorkspaceSession } from "../types/workspace";
import { ScriptRunPanel } from "./ScriptRunPanel";
import { Button } from "./ui/button";

/**
 * How long a workspace retry may show no new Setup run before the card stops
 * waiting and offers Retry again. A checkout and Setup that run report their
 * own run long before this; it only covers a retry nothing visibly picked up.
 */
const RETRY_PICKUP_LIMIT_MS = 5 * 60_000;

/**
 * How long a workspace retry waits for an idle-paused workspace's worker to
 * come back, and how often it asks again meanwhile.
 */
const WAKE_RETRY_LIMIT_MS = 3 * 60_000;
const WAKE_RETRY_INTERVAL_MS = 1_000;

/**
 * Asks the worker to prepare the workspace again. On an idle-paused session
 * the control plane wakes the workspace for this request, but refuses it as
 * WORKER_UNAVAILABLE until the worker reconnects a moment later; that is the
 * retry starting, not a failure, so it asks again until the worker is back.
 */
export function requestWorkspaceRetry(
	client: Pick<CloudCpClient, "requestWorkspaceCheckout">,
	orgId: string,
	sessionId: string,
	signal: AbortSignal,
): Promise<unknown> {
	return requestCheckoutUntilWorkerAnswers(() => requestCloudWorkspaceCheckout(client, orgId, sessionId), {
		errorCode: (error) => (error instanceof CloudCpError ? error.code : undefined),
		deadlineMs: WAKE_RETRY_LIMIT_MS,
		intervalMs: WAKE_RETRY_INTERVAL_MS,
		signal,
		sleep: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
	}).catch((error: unknown) => {
		if (signal.aborted) throw new DOMException("The retry was cancelled.", "AbortError");
		throw error;
	});
}

/**
 * What a startup retry that failed says, in the app's language: a session no
 * longer waiting on a failed startup (startup_retry_unavailable) in the app's
 * own words, and any other failure with its reason. The failure card and the
 * Files panel's Retry say the same.
 */
export function startupRetryErrorText(t: TFunction, error: unknown): string {
	if (error instanceof CloudCpError && error.code === "startup_retry_unavailable") return t("cloud.startupError.retryUnavailable");
	if (error instanceof CloudCpError && error.code === START_REQUEST_TIMEOUT_CODE) return t("cloud.startupError.retryTimedOut");
	return t("cloud.startupError.retryFailed", { message: error instanceof Error ? error.message : String(error) });
}

/** True once `waiting` has held for {@link RETRY_PICKUP_LIMIT_MS} since this retry. */
function useRetryStalled(waiting: boolean, retry: object | undefined): boolean {
	const [stalled, setStalled] = useState<object>();
	useEffect(() => {
		if (!waiting || !retry) return;
		const timer = window.setTimeout(() => setStalled(retry), RETRY_PICKUP_LIMIT_MS);
		return () => window.clearTimeout(timer);
	}, [retry, waiting]);
	return stalled !== undefined && stalled === retry;
}

// The title of a failed startup whose code names what went wrong; any other
// failure is titled as a failed start.
const FAILED_STARTUP_TITLES: Partial<Record<string, MessageKey>> = {
	workspace_setup_not_ready: "cloud.startupError.workspaceSetupNotReadyTitle",
	project_setup_failed: "cloud.startupError.projectSetupFailedTitle",
	repository_checkout_failed: "cloud.startupError.repositoryCheckoutFailedTitle",
	working_directory_unusable: "cloud.startupError.workingDirectoryUnusableTitle",
	working_directory_occupied: "cloud.startupError.workingDirectoryOccupiedTitle",
	working_directory_not_durable: "cloud.startupError.workingDirectoryNotDurableTitle",
	conversation_restore_failed: "cloud.startupError.conversationRestoreFailedTitle",
	// A session that ran and whose compute then stopped responding did not
	// fail to start: say what happened instead.
	sandbox_unresponsive: "cloud.startupError.sandboxUnresponsiveTitle",
	// AO waited on the sandbox provider until it stopped trying: the
	// provider, not the session, is what failed.
	provider_unavailable: "cloud.startupError.providerUnavailableTitle",
};

/**
 * Replaces a cloud session's pane once its runtime has ended without a worker:
 * either AO gave up starting it (a server-provided reason plus Retry) or the
 * runtime stopped with no recorded startup reason. Never leaves the pane blank.
 */
export function CloudSessionStartupError({
	orgId,
	sessionId,
	problem,
	coderWorkspaceUrl,
	compute,
	startupError,
	ended = false,
}: {
	orgId: string;
	sessionId: string;
	problem: Exclude<CloudStartupProblem, { phase: "retrying" }>;
	/** Bring-your-own Coder workspace page, so the user can inspect it. */
	coderWorkspaceUrl?: string;
	/** Where the session runs; on the org's own compute the card says whose failure it was. */
	compute?: NonNullable<WorkspaceSession["cloud"]>["compute"];
	/** The control plane's startup error, with whose failure it was (failureOwner). */
	startupError?: NonNullable<WorkspaceSession["cloud"]>["startupError"];
	/**
	 * The session was deleted (archived): its workspace is gone, so nothing
	 * can retry it in place. The card says to restore it instead of offering Retry.
	 */
	ended?: boolean;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const queryClient = useQueryClient();
	// The worker could not prepare the workspace (checkout, working directory or
	// the project's Setup). It is already running, so a retry asks it to prepare
	// the workspace again instead of re-running the worker bootstrap.
	const workspaceProblem = isWorkspaceFailure(problem);
	const failureAt = problem.phase === "failed" ? problem.at : undefined;
	// A workspace retry only queues the request: the worker reports again once
	// the checkout and Setup finish, which can take minutes. Until that retry
	// visibly ends (or the session starts and this screen goes away), show that
	// it is running rather than the old failure with Retry enabled.
	const [retried, setRetried] = useState<{ failureAt: string; afterSequence: number }>();
	const awaitingRetry = workspaceProblem && retried !== undefined && retried.failureAt === failureAt;
	// The step log, also read while a retry runs: after Retry the worker runs
	// Setup again, and listening on the session's stream shows that run live.
	const scriptRuns = useCloudScriptRuns(orgId, sessionId, { live: awaitingRetry });
	const latestRun = latestScriptRun(scriptRuns, "setup");
	// The Setup run the retry started, if any: one that began after Retry.
	const retryRun = awaitingRetry && latestRun && latestRun.firstSequence > retried.afterSequence ? latestRun : undefined;
	const retryStalled = useRetryStalled(awaitingRetry && !retryRun, retried);
	// The retry is over once a newer failure arrives (a new `at`), its Setup
	// run ends without succeeding (the control plane may re-send the same
	// failure unchanged), or nothing started for a long while. A Setup that
	// succeeded keeps it up until the agent starts and this screen goes away.
	const rerunning = awaitingRetry
		&& !(retryRun && (retryRun.status === "failed" || retryRun.status === "unknown" || retryRun.status === "interrupted"))
		&& !retryStalled;
	// Ends a retry still waiting for a waking worker when the card goes away.
	const retryAbort = useRef<AbortController | undefined>(undefined);
	useEffect(() => () => retryAbort.current?.abort(), []);
	const retry = useMutation({
		mutationFn: async (): Promise<number> => {
			// Runs that exist now are not the retry's, whatever arrives later.
			const afterSequence = Math.max(0, ...scriptRuns.map((run) => run.lastSequence));
			retryAbort.current?.abort();
			const abort = new AbortController();
			retryAbort.current = abort;
			if (workspaceProblem) await requestWorkspaceRetry(client, orgId, sessionId, abort.signal);
			else await retryCloudSessionStartup(client, orgId, sessionId);
			return afterSequence;
		},
		onSuccess: async (afterSequence) => {
			if (workspaceProblem && failureAt !== undefined) setRetried({ failureAt, afterSequence });
			await Promise.allSettled([
				queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey }),
				queryClient.invalidateQueries({ queryKey: ["cloud-session"] }),
			]);
		},
	});
	// A resume or workspace retry of this session already in flight (from this
	// card or another view of the session): Retry waits for it.
	const startRequestInFlight = useCloudSessionStartRequestInFlight(orgId, sessionId);
	const failed = problem.phase === "failed";
	const failureDetail = problem.phase === "failed" ? problem.detail : undefined;
	const projectSetupFailed = problem.phase === "failed" && problem.code === "project_setup_failed";
	// A failed checkout's message points at what git printed (the lock file,
	// the interrupted rebase, the commits not on origin), so it shows at once.
	const checkoutFailed = problem.phase === "failed" && problem.code === "repository_checkout_failed";
	// A retried agent start runs no Setup, so it says what it does instead.
	const agentStartFailed = problem.phase === "failed" && problem.code === "agent_start_failed";
	const title = rerunning
		? t(agentStartFailed ? "cloud.startupError.agentRestartingTitle" : "cloud.startupError.workspaceRerunningTitle")
		: failed
			? t(FAILED_STARTUP_TITLES[problem.code ?? ""] ?? "cloud.startupError.title")
			: t("cloud.startupError.unavailableTitle");
	// The failed Setup run as a step log, or the retry's run while it goes.
	const latestSetup = projectSetupFailed || rerunning ? latestRun : undefined;
	const setupRun = latestSetup && (latestSetup.status === "failed" || (rerunning && latestSetup.status === "running")) ? latestSetup : undefined;
	// A failed Setup step's output is what the user needs to fix the script, so
	// it starts expanded, unless the step log below already shows it; so does
	// git's output for a failed checkout.
	const [detailToggled, setShowDetail] = useState<boolean>();
	const showDetail = detailToggled ?? ((projectSetupFailed && !setupRun) || checkoutFailed);
	const [copied, setCopied] = useState(false);
	// "Copied" confirms one click; it never carries over to another session or failure.
	const copiedFor = `${sessionId}\n${problem.phase === "failed" ? problem.message : ""}`;
	useEffect(() => setCopied(false), [copiedFor]);
	useEffect(() => {
		if (!copied) return;
		const timer = window.setTimeout(() => setCopied(false), 2000);
		return () => window.clearTimeout(timer);
	}, [copied]);
	const copyDetail = () => {
		if (problem.phase !== "failed") return;
		const text = [problem.code, problem.message, failureDetail].filter(Boolean).join("\n\n");
		void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined);
	};
	// The previous failure's output is stale while the workspace is prepared again.
	const detail = rerunning ? undefined : failureDetail;
	const retryError = retry.isError ? startupRetryErrorText(t, retry.error) : undefined;
	// On the org's own compute the card says whose failure it was: the
	// customer's account (with a way to the connection) or AO.
	const ownedFailure = failed && !rerunning && compute?.kind === "byo" && Boolean(startupError?.failureOwner);
	return (
		<div
			className={cn("absolute inset-0 z-chrome grid place-items-center bg-background p-4", setupRun && "overflow-y-auto")}
			// Covers the session beneath it, Chat included: solid in a
			// translucent window too (styles.css [data-startup-cover]).
			data-startup-cover=""
			data-testid="cloud-session-startup-error"
		>
			<div className={cn("flex max-w-full flex-col items-center gap-4", setupRun ? "w-[36rem]" : "w-96")}>
				<div className="flex w-full flex-col items-center gap-3 text-center" role="alert">
					<h2 className="text-heading-sm font-semibold text-foreground">
						{title}
					</h2>
					{ownedFailure ? (
						<SessionComputeFailure orgId={orgId} compute={compute} startupError={startupError} fallback={problem.message ?? t("cloud.startupError.unavailableDescription")} />
					) : (
						<p className="text-sm leading-relaxed text-muted-foreground">
							{rerunning ? t(agentStartFailed ? "cloud.startupError.agentRestarting" : "cloud.startupError.workspaceRerunning") : problem.message ?? t("cloud.startupError.unavailableDescription")}
						</p>
					)}
					{failed && ended ? (
						<p className="text-xs text-muted-foreground">{t("cloud.startupError.restoreToRetry")}</p>
					) : failed ? (
						<Button
							type="button"
							variant="secondary"
							className="mt-1"
							disabled={retry.isPending || rerunning || startRequestInFlight}
							onClick={() => retry.mutate()}
						>
							{retry.isPending || rerunning
								? <Loader2 aria-hidden="true" className="size-icon-sm animate-spin" />
								: <RotateCcw aria-hidden="true" className="size-icon-sm" />}
							{retry.isPending || rerunning ? t("cloud.startupError.retrying") : t("cloud.startupError.retry")}
						</Button>
					) : null}
					{ownedFailure ? <SessionComputeFailureAction orgId={orgId} compute={compute} startupError={startupError} /> : null}
					{retryError ? <p className="text-xs text-error">{retryError}</p> : null}
					{detail || coderWorkspaceUrl ? (
						<div className="flex w-full flex-col items-center gap-2">
							<div className="flex items-center gap-1">
								{detail ? (
									<>
										<Button type="button" variant="ghost" size="sm" onClick={() => setShowDetail(!showDetail)}>
											{showDetail
												? <ChevronDown aria-hidden="true" className="size-icon-sm" />
												: <ChevronRight aria-hidden="true" className="size-icon-sm" />}
											{showDetail ? t("cloud.startupError.hideDetails") : t("cloud.startupError.showDetails")}
										</Button>
										<Button type="button" variant="ghost" size="sm" onClick={copyDetail}>
											{copied ? <Check aria-hidden="true" className="size-icon-sm" /> : <Copy aria-hidden="true" className="size-icon-sm" />}
											{copied ? t("cloud.startupError.copied") : t("cloud.startupError.copyDetails")}
										</Button>
									</>
								) : null}
								<CoderWorkspaceLinkButton url={coderWorkspaceUrl} />
							</div>
							{detail && showDetail ? (
								<pre
									className="max-h-48 w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 text-left font-mono text-xs text-muted-foreground select-text"
									data-testid="cloud-session-startup-detail"
								>
									{detail}
								</pre>
							) : null}
						</div>
					) : null}
				</div>
				{/* Outside the alert, so live Setup output is not announced as an alert. */}
				{setupRun ? <ScriptRunPanel className="w-full" run={setupRun} /> : null}
			</div>
		</div>
	);
}
