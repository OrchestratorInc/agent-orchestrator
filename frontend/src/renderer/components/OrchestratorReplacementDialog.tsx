import { useNavigate } from "@tanstack/react-router";
import { AlertTriangle, RotateCw } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { canBypassOrchestratorApprovals, isChatPreflightCode } from "../lib/spawn-orchestrator";
import type { OrchestratorReplacementFailure } from "../stores/ui-store";
import { findProjectOrchestrator, type WorkspaceSummary } from "../types/workspace";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, settingsDialogContentClass, settingsDialogFooterClass, settingsDialogHeaderClass } from "./ui/dialog";

type OrchestratorReplacementDialogProps = {
	projectId: string | null;
	pending?: boolean;
	/** Number of projects with a pending replacement failure (including this one). */
	pendingCount?: number;
	error?: OrchestratorReplacementFailure;
	workspaces: WorkspaceSummary[];
	onOpenChange: (open: boolean) => void;
	onRetry: (projectId: string) => void;
	onRetryAsTui: (projectId: string) => void;
	onRetryWithoutApprovals: (projectId: string) => void;
};

export function OrchestratorReplacementDialog({
	projectId,
	pending = false,
	pendingCount = 1,
	error,
	workspaces,
	onOpenChange,
	onRetry,
	onRetryAsTui,
	onRetryWithoutApprovals,
}: OrchestratorReplacementDialogProps) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const open = Boolean(projectId && error);
	const orchestrator = projectId ? findProjectOrchestrator(workspaces, projectId) : undefined;
	const canBypassApprovals = Boolean(
		error && canBypassOrchestratorApprovals(error.code, error.details),
	);

	const openCurrent = () => {
		if (!projectId || !orchestrator) return;
		onOpenChange(false);
		void navigate({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId, sessionId: orchestrator.id },
		});
	};

	return (
		<Dialog
			open={open}
			onOpenChange={(open) => {
				if (!pending) onOpenChange(open);
			}}
		>
			<DialogContent showCloseButton={false}
				aria-busy={pending}
				className={`${settingsDialogContentClass} w-dialog-orchestrator`}
			>
				<DialogClose asChild>
					<CloseButton floating disabled={pending} aria-label={t("orchestratorReplacement.close")} />
				</DialogClose>
				<div className={settingsDialogHeaderClass}>
					<div className="flex items-start gap-3">
						<div className="grid size-8 shrink-0 place-items-center rounded-md border border-border bg-muted text-warning">
							<AlertTriangle className="size-icon-md" aria-hidden="true" />
						</div>
						<div className="min-w-0 flex-1">
							<DialogTitle className="settings-dialog-title">{t("orchestratorReplacement.title")}</DialogTitle>
							<DialogDescription className="mt-1 text-control leading-5 text-settings-muted">
								{error?.message ?? t("orchestratorReplacement.fallback")}
								{pendingCount > 1 ? (
									<span className="mt-1 block">
										{t("orchestratorReplacement.morePending", { count: pendingCount - 1 })}
									</span>
								) : null}
							</DialogDescription>
						</div>
					</div>
				</div>
				<div className={settingsDialogFooterClass}>
					{canBypassApprovals ? (
						<Button
							type="button"
							variant="primary"
							aria-disabled={pending}
							onClick={() => !pending && projectId && onRetryWithoutApprovals(projectId)}
						>
							{t("newTask.startWithoutApprovals", { defaultValue: "Start without approvals" })}
						</Button>
					) : null}
					{error && isChatPreflightCode(error.code) ? (
						<Button
							type="button"
							variant="secondary"
							aria-disabled={pending}
							onClick={() => !pending && projectId && onRetryAsTui(projectId)}
						>
							{t("newTask.createAsTui")}
						</Button>
					) : null}
					{orchestrator ? (
						<Button type="button" variant="secondary" disabled={pending} onClick={openCurrent}>
							{t("orchestratorReplacement.openCurrent")}
						</Button>
					) : null}
					<Button
						type="button"
						variant="primary"
						aria-disabled={pending}
						onClick={() => !pending && projectId && onRetry(projectId)}
					>
						<RotateCw className="size-icon-sm" aria-hidden="true" />
						{t("orchestratorReplacement.retry")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
