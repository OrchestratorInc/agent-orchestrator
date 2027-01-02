import { uiUsage } from "../lib/ui-usage-telemetry";
import { AlertTriangle, Clock3 } from "@/components/app-icons";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DaemonStatus } from "../../shared/daemon-status";
import { isSlowDaemonStartupStatus } from "../../shared/daemon-startup-status";
import { daemonFailureHint, daemonFailureMessage, daemonFailureTitle } from "../lib/daemon-failure";
import { aoBridge } from "../lib/bridge";
import { startProblemReport } from "../lib/report-problem";
import { Button } from "./ui/button";

export function DaemonFailureBanner({ status }: { status: DaemonStatus }) {
	if ((!status.code && !isSlowDaemonStartupStatus(status)) || status.state === "ready") return null;
	return <DaemonFailureContent status={status} />;
}

function DaemonFailureContent({ status }: { status: DaemonStatus }) {
	const { t } = useTranslation();
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const [restarting, setRestarting] = useState(false);
	const [restartError, setRestartError] = useState<string | null>(null);
	const [reporting, setReporting] = useState(false);
	const [reportError, setReportError] = useState<string | null>(null);
	const report = async () => {
		setReporting(true);
		setReportError(null);
		const failure = await startProblemReport(status.state);
		setReporting(false);
		if (failure) setReportError(failure);
	};
	const copiedTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
	const slowStartup = isSlowDaemonStartupStatus(status);
	const details = status.code === "identity_mismatch" && status.details === "AO_DAEMON_COMMAND"
		? t("daemon.details.configuredCommand")
		: status.details?.trim();
	const hint = slowStartup ? "" : daemonFailureHint(status, t);
	const title = slowStartup ? t("daemon.title.notReady") : daemonFailureTitle(status, t);
	// Restarting the same build cannot open a database a newer one migrated.
	const canRestart =
		!slowStartup &&
		status.exitReason !== "schema_newer" &&
		(status.code === "not_ready" ||
			// The binary can come back (an installer finishing, antivirus restoring it).
			status.code === "binary_missing" ||
			status.code === "spawn_failed" ||
			status.code === "exited" ||
			status.code === "identity_mismatch" ||
			status.code === "daemon_unreachable");
	// One count per failure shown, keyed on its code; a slow start is not an error.
	useEffect(() => {
		if (!slowStartup) uiUsage.errorShown("daemon_unavailable", "banner", undefined, status.code ? status.code.toUpperCase() : undefined);
	}, [slowStartup, status.code]);
	useEffect(() => {
		setCopied(false);
		return () => {
			if (copiedTimeout.current !== null) clearTimeout(copiedTimeout.current);
		};
	}, [details]);
	const copyDetails = async () => {
		const lines = [
			title,
			status.code ? t("daemon.details.code", { code: status.code }) : "",
			t("daemon.details.message", { message: daemonFailureMessage(status, t) }),
			details ? `\n${t("daemon.details.heading", { details })}` : "",
		];
		await aoBridge.clipboard.writeText(lines.filter(Boolean).join("\n"));
		setCopied(true);
		if (copiedTimeout.current !== null) clearTimeout(copiedTimeout.current);
		copiedTimeout.current = setTimeout(() => {
			setCopied(false);
			copiedTimeout.current = null;
		}, 2_000);
	};
	const restartDaemon = async () => {
		setRestarting(true);
		setRestartError(null);
		try {
			const nextStatus = await aoBridge.daemon.restart();
			if (nextStatus.code !== "identity_mismatch" && (nextStatus.state === "error" || nextStatus.state === "stopped")) {
				setRestartError(daemonFailureMessage(nextStatus, t));
			}
		} catch (error) {
			setRestartError(error instanceof Error ? error.message : t("daemon.restartFailed"));
		} finally {
			setRestarting(false);
		}
	};
	return (
		<section
			aria-live={slowStartup ? "polite" : "assertive"}
			className="pointer-events-auto fixed top-3 right-3 z-overlay flex w-daemon-failure-toast flex-col rounded-welcome-panel border border-(--color-border-overlay) bg-[var(--color-bg-import-modal)] px-3.5 py-3 text-xs shadow-[var(--shadow-import-modal)]"
			role={slowStartup ? "status" : "alert"}
		>
			<div className="flex items-start gap-3">
				{slowStartup ? (
					<Clock3
						className="size-icon-md shrink-0 text-[var(--color-text-import-muted)]"
						aria-hidden="true"
					/>
				) : (
					<AlertTriangle className="size-icon-md shrink-0 text-error" aria-hidden="true" />
				)}
				<div className="min-w-0 flex-1">
					<p className="font-medium text-(--color-text-import-title)">{title}</p>
					<p className="mt-0.5 wrap-break-word text-pretty text-[var(--color-text-import-muted)]">
						{daemonFailureMessage(status, t)}
					</p>
					{hint ? <p className="mt-1 text-[var(--color-text-import-muted)]">{hint}</p> : null}
					{canRestart ? (
						<Button
							type="button"
							className="mt-2"
							loading={restarting} loadingLabel={t("daemon.restarting")}
							data-telemetry-id="daemon_banner.retry"
							onClick={() => void restartDaemon()}
							size="sm"
							variant="primary"
						>
							{t("daemon.restart")}
						</Button>
					) : null}
					<Button variant="ghost" size="sm" loading={reporting} loadingLabel={t("report.opening")} onClick={() => void report()}>{t("report.action")}</Button>
					{reportError ? <p className="mt-2 text-error">{reportError}</p> : null}
					{restartError ? <p className="mt-2 text-error">{restartError}</p> : null}
					{details ? (
						<div className="mt-2 flex items-center gap-3">
							<Button
								type="button"
								className="text-xs text-[var(--color-text-import-title)]"
								variant="link"
								onClick={() => setDetailsOpen((open) => !open)}
							>
								{detailsOpen ? t("daemon.hideDetails") : t("daemon.showDetails")}
							</Button>
							<Button
								type="button"
								className="text-xs text-[var(--color-text-import-title)]"
								variant="link"
								onClick={() => void copyDetails()}
							>
								{copied ? t("daemon.copied") : t("daemon.copyDetails")}
							</Button>
						</div>
					) : null}
				</div>
				{status.code ? (
					<code className="shrink-0 rounded-md bg-(--color-bg-import-chip) px-1.5 py-0.5 font-mono text-caption text-[var(--color-text-import-muted)]">
						{status.code}
					</code>
				) : null}
			</div>
			{details && detailsOpen ? (
				<pre className="mt-2 max-h-daemon-failure-details-max w-full overflow-auto rounded-md border border-[var(--color-border-import-modal)] bg-[var(--color-bg-import-card)] px-1.5 py-1 font-mono text-caption leading-relaxed text-[var(--color-text-import-muted)]">
					{details}
				</pre>
			) : null}
		</section>
	);
}
