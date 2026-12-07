import { useEffect, useRef, useState } from "react";
import { AlertTriangle } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import { parseNightlyVersion } from "../lib/build-channel";
import { sessionsAtRiskFromInstall } from "../lib/update-install-risk";
import { useUpdateStatus } from "../hooks/useUpdateStatus";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { useUiStore } from "../stores/ui-store";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";
import { DesktopReleaseNotes } from "./DesktopReleaseNotes";
import { displayableUpdateError } from "../../shared/update-error-message";
import { localizedUpdateError } from "../lib/update-error-copy";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogBodyClass,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

/**
 * Confirmation for restarting into a staged build.
 *
 * The sidebar row and the Settings button used to call updates.install()
 * straight through, so a single click quit the app. That is fine for the
 * sessions that survive a quit and destructive for the ones that do not, and
 * the user had no way to tell which they had. This shows what the build
 * contains and names the sessions that would actually lose a turn.
 */
export function RestartToUpdateDialog() {
	const open = useUiStore((state) => state.updateInstallPromptOpen);
	// Gate before any other hook runs. This is mounted for the whole shell's
	// lifetime but visible almost never, and the body below subscribes to the
	// update-status channel and reads the workspace list — neither is worth
	// paying for on every shell mount, and both would couple every shell test
	// to bridge mocks it has no reason to provide.
	if (!open) return null;
	return <RestartToUpdateDialogBody />;
}

function RestartToUpdateDialogBody() {
	const { t, i18n } = useTranslation();
	const close = useUiStore((state) => state.closeUpdateInstallPrompt);
	const status = useUpdateStatus(undefined, true);
	// Only local daemon sessions can lose a turn on a local restart; skip Cloud
	// subscriptions so the dialog neither fetches nor re-renders on Cloud polls.
	const workspace = useWorkspaceQuery({ includeCloud: false });

	const [pending, setPending] = useState(false);
	const [targetChanged, setTargetChanged] = useState(false);
	const [failureDetail, setFailureDetail] = useState<string | null>(null);
	const installing = useRef(false);
	const installStartedStatus = useRef(status);
	const mounted = useRef(true);
	// Keep the confirmed build details visible when preparation emits a status
	// without release metadata (for example a download progress event).
	const [confirmedBuild, setConfirmedBuild] = useState<{
		version?: string;
		releaseNotes?: string;
	} | null>(null);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
		};
	}, []);

	// The rejection crosses IPC as English text. When the broadcast status
	// describes the same failure, show its localized sentence instead (#5755).
	const failureText = failureDetail && status.state === "error" && status.message === failureDetail
		? localizedUpdateError(status.message, status.errorInfo, failureDetail, t)
		: failureDetail;
	const version = confirmedBuild?.version ?? status.staged?.version ?? status.version;
	// The top-level notes follow status.version, which can be a newer build
	// downloading over the staged one; the staged build's own notes ride on
	// status.staged.
	const releaseNotes = confirmedBuild
		? confirmedBuild.releaseNotes
		: status.staged?.releaseNotes ?? (status.version === version ? status.releaseNotes : undefined);
	const nightly = parseNightlyVersion(version);
	const buildLabel = nightly
		? t("shell.nightlyBuild", {
				version: nightly.base,
				date: new Intl.DateTimeFormat(i18n.resolvedLanguage ?? i18n.language, {
					month: "short",
					day: "numeric",
				}).format(nightly.builtAt),
			})
		: version
			? `v${version}`
			: null;

	const atRisk = sessionsAtRiskFromInstall(
		(workspace.data ?? []).flatMap((project) => project.sessions),
	);

	const unknownWorkers = workspace.isError || !workspace.data;
	const hasFailed = failureDetail !== null;
	// Native staging can finish after the watchdog rejected the install request.
	// A fresh ready status for the displayed target restores explicit install
	// confirmation instead of leaving a recovered update behind a relaunch action.
	useEffect(() => {
		if (
			status !== installStartedStatus.current &&
			status.state === "downloaded" && status.staged?.ready !== false &&
			(status.staged?.version ?? status.version) === version && !pending
		) {
			setFailureDetail(null);
		}
	}, [status, pending, version]);

	// Start a fresh process when native staging has not recovered.
	const retry = async () => {
		if (installing.current) return;
		installing.current = true;
		setPending(true);
		try {
			await aoBridge.updates.relaunch();
		} catch {
			// Relaunch quits this process; a rejection means it didn't, and there
			// is nothing further to do here.
			installing.current = false;
			if (mounted.current) setPending(false);
		}
	};

	const confirm = async () => {
		// A ref guards same-turn clicks before React commits the disabled state.
		if (installing.current || !version) return;
		installing.current = true;
		installStartedStatus.current = status;
		setConfirmedBuild({ version, releaseNotes });
		setPending(true);
		setFailureDetail(null);
		try {
			const result = await aoBridge.updates.install(version);
			if (result?.state === "confirmation-required") {
				if (mounted.current) {
					setConfirmedBuild({ version: result.version, releaseNotes: result.releaseNotes });
					setTargetChanged(true);
				}
				return;
			}
			if (mounted.current) close();
		} catch (error) {
			if (mounted.current) {
				// Electron wraps IPC rejections with transport details. Keep the
				// actionable main-process message, rendered as plain text, and drop
				// an updater dump (overlong text counts, as in Settings) in favor of
				// the heading alone (#5755).
				setFailureDetail(error instanceof Error
					? displayableUpdateError(error.message.replace(/^Error invoking remote method ['"][^'"]+['"]: (?:Error: )?/, "").trim(), "")
					: "");
			}
		} finally {
			installing.current = false;
			if (mounted.current) setPending(false);
		}
	};

	return (
		<Dialog open onOpenChange={(next) => !next && !installing.current && close()}>
			<DialogContent
				className={settingsDialogContentClass}
				data-dialog-layout="confirm"
				data-dialog-size="wide"
				data-testid="restart-to-update-dialog"
				showCloseButton={false}
				onEscapeKeyDown={(event) => {
					if (installing.current) event.preventDefault();
				}}
				onInteractOutside={(event) => {
					if (installing.current) event.preventDefault();
				}}
			>
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0")}>
					<DialogTitle>{t("update.restart.title")}</DialogTitle>
					{/* On failure the main process turns off install-on-quit, so the
					    line names the build alone rather than contradict the error. */}
					{buildLabel && (
						<DialogDescription>
							{failureDetail === null ? t("update.restart.installsOnQuit", { build: buildLabel }) : buildLabel}
						</DialogDescription>
					)}
				</div>

				{(unknownWorkers || atRisk.length > 0 || releaseNotes || targetChanged || failureDetail !== null) && (
				<div data-slot="dialog-body" className={cn(settingsDialogBodyClass, "gap-3")}>
					{unknownWorkers && <p role="status" className="text-control leading-5 text-settings-label">{t("update.restart.unknownWorkers")}</p>}
					{atRisk.length > 0 && (
						<div className="rounded-(--radius-control) bg-warning/8 px-3 py-2.5" data-testid="restart-sessions-warning">
							<p className="flex items-start gap-2 text-control font-medium leading-5 text-warning">
								<AlertTriangle className="mt-[3.5px] size-icon-sm shrink-0" aria-hidden="true" />
								<span className="min-w-0">{t("update.restart.sessionsTitle", { count: atRisk.length })}</span>
							</p>
							<ul className="mt-1 space-y-0.5 pl-6">
								{atRisk.map((session) => (
									<li key={session.id} className="truncate text-caption leading-4 text-settings-label">
										{session.workspaceName} · {session.title}
									</li>
								))}
							</ul>
							<p className="mt-1.5 pl-6 text-caption leading-4 text-settings-muted">{t("update.restart.sessionsBody")}</p>
						</div>
					)}

					{/* The notes are the only region that shrinks, so they grow with their
					    content up to the dialog's max height and scroll only past that. */}
					{releaseNotes ? (
						<DesktopReleaseNotes
							notes={releaseNotes}
							textClassName="harness-list-scrollbar min-h-0 max-h-[min(26rem,55svh)] overflow-y-auto overscroll-contain pr-2 pb-1 [--edge-fade-size:32px] text-pretty text-control leading-5 text-settings-label"
						/>
					) : null}

					{targetChanged && (
						<p role="status" className="text-control leading-5 text-settings-label">{t("update.restart.targetChanged")}</p>
					)}
					{failureDetail !== null && (
						<div role="alert" className="space-y-1 text-control leading-5 text-destructive">
							<p>{t("update.restart.prepareFailed")}</p>
							{failureDetail && <p className="whitespace-pre-line break-words">{failureText}</p>}
						</div>
					)}
				</div>
				)}

				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "border-t-0")}>
					<Button type="button" variant="secondary" onClick={close} disabled={pending}>
						{t("confirm.cancel")}
					</Button>
					<Button
						type="button"
						variant="primary"
						onClick={hasFailed ? retry : confirm}
						disabled={pending || (!hasFailed && !version)}
					>
						{pending
							? t("update.restart.preparing")
							: hasFailed
								? t("update.restart.retry")
								: t("update.restart.confirm")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
