import {
	Archive,
	CalendarClock,
	ChevronRight,
	GitBranch,
	GitMerge,
	GitPullRequest,
	LayoutGrid,
	LoaderCircle,
	MoreVertical,
	Package,
	PanelLeft,
	Plus,
	RotateCcw,
	Search,
} from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
import { useSettings, useUpdateArchiveOnMerge } from "../hooks/useSettings";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { EASE_OUT, MOTION_S } from "../lib/motion";
import { usesPreviewWorkspaceData } from "../lib/preview-mode";
import { useShellMaybe } from "../lib/shell-context";
import { captureRendererEvent } from "../lib/telemetry";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_PROJECT_KIND } from "../types/workspace";
import { AgentAvatar } from "./AgentAvatar";
import { AOMascot } from "./AOMascot";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

type PreviewPhase = "open" | "merged" | "archived";

const PHASE_DURATIONS_MS: Record<PreviewPhase, number> = {
	open: 1500,
	merged: 1300,
	archived: 3200,
};

const NEXT_PHASE: Record<PreviewPhase, PreviewPhase> = {
	open: "merged",
	merged: "archived",
	archived: "open",
};

const PREVIEW_BRAND = "Orchestrator";
const PREVIEW_PROJECT_NAME = "agent-orchestrator";
const PREVIEW_SEARCH_SHORTCUT = "⌘ K";
const PREVIEW_ARTIFACTS_COUNT = "12";

const PREVIEW_ACTIVE_WORKER = {
	title: "Fix sidebar row padding",
	age: "1m",
};

const PREVIEW_MERGING_WORKER = {
	title: "Migrate auth tokens",
	branch: "orchestrator/auth-tokens",
	age: "3m",
	cardAge: "3m ago",
	firstPr: "#412",
	secondPr: "#415",
};

const PREVIEW_REMAINING_CARD = {
	title: "Add dark theme tokens",
	branch: "orchestrator/dark-tokens",
	age: "12m ago",
};

const PREVIEW_PRIOR_ARCHIVED_CARD = {
	title: "Fix OAuth redirect",
	branch: "orchestrator/oauth-redirect",
	pr: "#409",
	age: "1h ago",
};

function ArchiveOnMergePreview() {
	const { t } = useTranslation();
	const prefersReducedMotion = useReducedMotion();
	const [phase, setPhase] = useState<PreviewPhase>(prefersReducedMotion ? "archived" : "open");

	useEffect(() => {
		if (prefersReducedMotion) {
			setPhase("archived");
			return;
		}
		const timer = window.setTimeout(() => {
			setPhase((current) => NEXT_PHASE[current]);
		}, PHASE_DURATIONS_MS[phase]);
		return () => window.clearTimeout(timer);
	}, [phase, prefersReducedMotion]);

	const allMerged = phase === "merged" || phase === "archived";
	const archived = phase === "archived";
	const archivedCount = archived ? 5 : 4;
	const readyCount = archived ? 1 : 2;
	const transition = prefersReducedMotion ? { duration: 0 } : { duration: MOTION_S.normal, ease: EASE_OUT };

	return (
		<div
			role="img"
			aria-label={t("archiveOnMergeNotice.previewLabel")}
			className="relative h-[332px] w-full select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
		>
			<div className="pointer-events-none flex h-[680px] w-[1024px] shrink-0 bg-sidebar">
				<div className="relative flex w-[240px] shrink-0 flex-col">
					<div aria-hidden="true" className="flex h-10 shrink-0 items-center gap-2.5 px-3.5">
						<div className="flex items-center gap-1.5">
							<span className="size-2.5 rounded-full bg-[#ff5f57]/90" />
							<span className="size-2.5 rounded-full bg-[#febc2e]/90" />
							<span className="size-2.5 rounded-full bg-[#28c840]/90" />
						</div>
						<PanelLeft className="size-icon-sm text-passive" />
						<div className="flex items-center gap-1.5">
							<AOMascot className="size-4 shrink-0" />
							<span className="text-control font-semibold tracking-tight text-foreground">
								{PREVIEW_BRAND}
							</span>
						</div>
					</div>

					<div className="flex flex-1 flex-col px-2 pt-0.5">
						<div aria-hidden="true" className="mb-1.5 flex flex-col gap-0.5">
							<div className="flex h-7.5 items-center gap-2.5 rounded-lg px-2.5 text-control font-medium text-sidebar-foreground [&_svg]:size-icon-md [&_svg]:shrink-0">
								<Search className="text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{t("shell.search")}</span>
								<span className="font-sans text-caption text-passive">{PREVIEW_SEARCH_SHORTCUT}</span>
							</div>
							<div className="flex h-7.5 items-center gap-2.5 rounded-lg px-2.5 text-control font-medium text-sidebar-foreground [&_svg]:size-icon-md [&_svg]:shrink-0">
								<CalendarClock className="text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{t("automations.title")}</span>
							</div>
							<div className="flex h-7.5 items-center gap-2.5 rounded-lg px-2.5 text-control font-medium text-sidebar-foreground [&_svg]:size-icon-md [&_svg]:shrink-0">
								<Package className="text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{t("artifacts.title")}</span>
								<span className="font-sans text-caption tabular-nums text-passive">{PREVIEW_ARTIFACTS_COUNT}</span>
							</div>
						</div>

						<div
							aria-hidden="true"
							className="mb-0.5 flex h-6.5 items-center justify-between pl-2.5 pr-1 text-xs font-medium text-muted-foreground"
						>
							<span className="inline-flex items-center gap-1.5">
								<span>{t("shell.projects")}</span>
								<ChevronRight className="size-icon-sm rotate-90 text-passive" />
							</span>
							<span className="inline-flex size-6 items-center justify-center rounded-md text-passive">
								<Plus className="size-icon-sm" />
							</span>
						</div>

						<div className="relative">
							<div className="relative flex h-8 w-full items-center gap-2 rounded-lg px-2.5 pr-sidebar-project-actions text-control font-medium text-sidebar-foreground">
								<span
									aria-hidden="true"
									className="relative z-[1] inline-flex size-4 shrink-0 items-center justify-center rounded-xs bg-black/50 p-0.5 ring-1 ring-white/10"
								>
									<AOMascot className="size-3" />
								</span>
								<span className="relative z-[1] min-w-0 flex-1 truncate">
									{PREVIEW_PROJECT_NAME}
								</span>
							</div>

							<div
								aria-hidden="true"
								className="absolute inset-y-0 right-1 z-chrome flex items-center gap-0.5"
							>
								<span className="inline-flex size-6 items-center justify-center rounded-md text-foreground [&_svg]:size-icon-sm">
									<LayoutGrid strokeWidth={2.25} />
								</span>
								<span className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground [&_svg]:size-icon-sm">
									<MoreVertical strokeWidth={2} />
								</span>
							</div>
						</div>

						<div aria-hidden="true" className="sidebar-tree mt-0.5">
							<ul data-slot="sidebar-menu-sub" className="flex flex-col gap-0.5 pb-0.5">
								<li className="sidebar-tree-item">
									<div className="relative flex h-7.5 w-full items-center rounded-lg">
										<div className="flex h-7.5 min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-1.5 pr-9 text-control">
											<span className="relative z-[1] inline-flex shrink-0 items-center justify-center px-1.5">
												<LoaderCircle className="-mx-0.5 size-icon-xs animate-spin text-status-working motion-reduce:animate-none" />
											</span>
											<span className="min-w-0 flex-1 truncate text-muted-foreground">
												{PREVIEW_ACTIVE_WORKER.title}
											</span>
										</div>
										<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center font-sans text-caption tabular-nums text-passive">
											{PREVIEW_ACTIVE_WORKER.age}
										</span>
									</div>
								</li>

								<AnimatePresence initial={false}>
									{!archived ? (
										<motion.li
											key="merging-worker"
											initial={prefersReducedMotion ? false : { opacity: 0, height: 0 }}
											animate={{ opacity: 1, height: 30 }}
											exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
											transition={transition}
											className="sidebar-tree-item overflow-hidden"
										>
											<div
												className={cn(
													"relative flex h-7.5 w-full items-center rounded-lg",
													allMerged ? "bg-interactive-hover" : "bg-transparent",
												)}
											>
												<div className="flex h-7.5 min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-1.5 pr-9 text-control">
													<span className="relative z-[1] inline-flex shrink-0 items-center justify-center px-1.5">
														{allMerged ? (
															<GitMerge className="-mx-0.5 size-icon-xs text-status-merged" />
														) : (
															<GitPullRequest className="-mx-0.5 size-icon-xs text-status-ready" />
														)}
													</span>
													<span
														className={cn(
															"min-w-0 flex-1 truncate",
															allMerged ? "text-foreground" : "text-muted-foreground",
														)}
													>
														{PREVIEW_MERGING_WORKER.title}
													</span>
												</div>
												<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center font-sans text-caption tabular-nums text-passive">
													{PREVIEW_MERGING_WORKER.age}
												</span>
											</div>
										</motion.li>
									) : null}
								</AnimatePresence>
							</ul>
						</div>

						<div
							aria-hidden="true"
							className={cn(
								"mt-1 flex h-8 items-center gap-2 rounded-lg px-2.5 text-control transition-colors",
								archived ? "bg-interactive-active font-medium text-foreground" : "text-muted-foreground",
							)}
						>
							<Archive className="size-icon-sm shrink-0" />
							<span className="min-w-0 flex-1 truncate">{t("shell.archivedSessions")}</span>
							<span
								className={cn(
									"font-sans text-caption tabular-nums",
									archived ? "text-foreground" : "text-passive",
								)}
							>
								{archivedCount}
							</span>
						</div>
					</div>
				</div>

				<div className="flex min-w-0 flex-1 flex-col pr-2 pb-2 pl-1">
					<div className="flex h-10 shrink-0 items-center justify-between px-2">
						<span className="text-subtitle font-semibold tracking-tight text-foreground">
							{t("projectClickNotice.previewBoard")}
						</span>
					</div>

					<div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-(--color-border-settings-dialog) bg-background">
						<div className="flex h-full">
							<div className="flex w-[216px] shrink-0 flex-col border-r border-(--color-border-overlay)">
								<div className="flex h-9 shrink-0 items-center justify-between border-b border-(--color-border-overlay) px-3.5">
									<div className="flex items-center gap-2">
										<span className="size-2 rounded-full bg-status-ready" />
										<span className="text-control font-medium text-status-ready">
											{t("archiveOnMergeNotice.previewReady")}
										</span>
									</div>
									<span className="text-xs tabular-nums text-passive">{readyCount}</span>
								</div>

								<div className="flex flex-col gap-2.5 p-2.5">
									<AnimatePresence initial={false} mode="popLayout">
										{!archived ? (
											<motion.div
												key="merging-card"
												layout={!prefersReducedMotion}
												initial={prefersReducedMotion ? false : { opacity: 0, y: -6 }}
												animate={{ opacity: 1, y: 0 }}
												exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: 16, scale: 0.96 }}
												transition={transition}
												className="rounded-xl border border-(--color-border-overlay) bg-card/85 p-3"
											>
												<div className="flex items-center gap-2">
													<AgentAvatar className="size-4 shrink-0" decorative provider="claude-code" />
													<span className="truncate text-control font-medium text-foreground">
														{PREVIEW_MERGING_WORKER.title}
													</span>
												</div>
												<div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
													<GitBranch className="size-icon-sm shrink-0 text-passive" />
													<span className="truncate">{PREVIEW_MERGING_WORKER.branch}</span>
												</div>
												<div className="mt-2 flex items-center gap-1.5 text-caption">
													<span className="inline-flex items-center gap-1 rounded-xs bg-secondary/85 px-1.5 py-0.5 text-status-merged">
														<GitMerge className="size-icon-xs shrink-0" />
														<span className="tabular-nums">{PREVIEW_MERGING_WORKER.firstPr}</span>
													</span>
													<span
														className={cn(
															"inline-flex items-center gap-1 rounded-xs bg-secondary/85 px-1.5 py-0.5",
															allMerged ? "text-status-merged" : "text-status-ready",
														)}
													>
														{allMerged ? (
															<GitMerge className="size-icon-xs shrink-0" />
														) : (
															<GitPullRequest className="size-icon-xs shrink-0" />
														)}
														<span className="tabular-nums">{PREVIEW_MERGING_WORKER.secondPr}</span>
													</span>
												</div>
												<div className="mt-2.5 flex items-center justify-between border-t border-(--color-border-overlay) pt-2 text-xs">
													<span
														className={cn(
															"font-medium",
															allMerged ? "text-status-merged" : "text-status-ready",
														)}
													>
														{allMerged
															? t("archiveOnMergeNotice.previewMerged")
															: t("archiveOnMergeNotice.previewMergeable")}
													</span>
													<span className="tabular-nums text-passive">
														{PREVIEW_MERGING_WORKER.cardAge}
													</span>
												</div>
											</motion.div>
										) : null}

										<motion.div
											key="remaining-card"
											layout={!prefersReducedMotion}
											transition={transition}
											className="rounded-xl border border-(--color-border-overlay) bg-card/85 p-3"
										>
											<div className="flex items-center gap-2">
												<AgentAvatar className="size-4 shrink-0" decorative provider="codex" />
												<span className="truncate text-control font-medium text-foreground">
													{PREVIEW_REMAINING_CARD.title}
												</span>
											</div>
											<div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
												<GitBranch className="size-icon-sm shrink-0 text-passive" />
												<span className="truncate">{PREVIEW_REMAINING_CARD.branch}</span>
											</div>
											<div className="mt-2.5 flex items-center justify-between border-t border-(--color-border-overlay) pt-2 text-xs">
												<span className="font-medium text-status-ready">
													{t("archiveOnMergeNotice.previewMergeable")}
												</span>
												<span className="tabular-nums text-passive">
													{PREVIEW_REMAINING_CARD.age}
												</span>
											</div>
										</motion.div>
									</AnimatePresence>
								</div>
							</div>

							<div className="flex w-[216px] shrink-0 flex-col border-r border-(--color-border-overlay)">
								<div className="flex h-9 shrink-0 items-center justify-between border-b border-(--color-border-overlay) px-3.5">
									<div className="flex items-center gap-2">
										<Archive className="size-icon-sm shrink-0 text-muted-foreground" />
										<span className="text-control font-medium text-muted-foreground">
											{t("archiveOnMergeNotice.previewArchived")}
										</span>
									</div>
									<span
										className={cn(
											"text-xs tabular-nums",
											archived ? "font-medium text-foreground" : "text-passive",
										)}
									>
										{archivedCount}
									</span>
								</div>

								<div className="flex flex-col gap-2.5 p-2.5">
									<AnimatePresence initial={false} mode="popLayout">
										{archived ? (
											<motion.div
												key="archived-migrated-card"
												layout={!prefersReducedMotion}
												initial={prefersReducedMotion ? false : { opacity: 0, x: -16, scale: 0.96 }}
												animate={{ opacity: 1, x: 0, scale: 1 }}
												exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96 }}
												transition={transition}
												className="rounded-xl border border-(--color-border-overlay) bg-card/85 p-3"
											>
												<div className="flex items-center gap-2">
													<AgentAvatar className="size-4 shrink-0" decorative provider="claude-code" />
													<span className="truncate text-control font-medium text-foreground">
														{PREVIEW_MERGING_WORKER.title}
													</span>
												</div>
												<div className="mt-1.5 flex items-center gap-1.5 text-caption">
													<span className="inline-flex items-center gap-1 rounded-xs bg-secondary/85 px-1.5 py-0.5 text-status-merged">
														<GitMerge className="size-icon-xs shrink-0" />
														<span className="tabular-nums">{PREVIEW_MERGING_WORKER.firstPr}</span>
													</span>
													<span className="inline-flex items-center gap-1 rounded-xs bg-secondary/85 px-1.5 py-0.5 text-status-merged">
														<GitMerge className="size-icon-xs shrink-0" />
														<span className="tabular-nums">{PREVIEW_MERGING_WORKER.secondPr}</span>
													</span>
												</div>
												<div className="mt-2.5 flex items-center justify-between border-t border-(--color-border-overlay) pt-2 text-xs">
													<span className="font-medium text-status-merged">
														{t("archiveOnMergeNotice.previewMerged")}
													</span>
													<span className="inline-flex items-center gap-1 rounded-xs bg-secondary/85 px-1.5 py-0.5 text-caption font-medium text-foreground">
														<RotateCcw className="size-icon-xs shrink-0" />
														<span>{t("archiveOnMergeNotice.previewRestore")}</span>
													</span>
												</div>
											</motion.div>
										) : null}

										<motion.div
											key="prior-archived-card"
											layout={!prefersReducedMotion}
											transition={transition}
											className="rounded-xl border border-(--color-border-overlay) bg-card/85 p-3"
										>
											<div className="flex items-center gap-2">
												<AgentAvatar className="size-4 shrink-0" decorative provider="codex" />
												<span className="truncate text-control font-medium text-foreground">
													{PREVIEW_PRIOR_ARCHIVED_CARD.title}
												</span>
											</div>
											<div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
												<GitBranch className="size-icon-sm shrink-0 text-passive" />
												<span className="truncate">{PREVIEW_PRIOR_ARCHIVED_CARD.branch}</span>
											</div>
											<div className="mt-2.5 flex items-center justify-between border-t border-(--color-border-overlay) pt-2 text-xs">
												<span className="inline-flex items-center gap-1 font-medium text-status-merged">
													<GitMerge className="size-icon-xs shrink-0" />
													<span className="tabular-nums">{PREVIEW_PRIOR_ARCHIVED_CARD.pr}</span>
												</span>
												<span className="tabular-nums text-passive">
													{PREVIEW_PRIOR_ARCHIVED_CARD.age}
												</span>
											</div>
										</motion.div>
									</AnimatePresence>
								</div>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

export function ArchiveOnMergeNotice() {
	const { t } = useTranslation();
	const shell = useShellMaybe();
	const workspaceQuery = useWorkspaceQuery();
	const seen = useUiStore((state) => state.archiveOnMergeNoticeSeen);
	const firstRunOnboardingOpen = useUiStore((state) => state.firstRunOnboardingOpen);
	const projectClickNoticeSeen = useUiStore((state) => state.projectClickOrchestratorNoticeSeen);
	const projectClickNoticeOpen = useUiStore((state) => state.projectClickOrchestratorNoticeOpen);
	const markSeen = useUiStore((state) => state.markArchiveOnMergeNoticeSeen);
	const setNoticeOpen = useUiStore((state) => state.setArchiveOnMergeNoticeOpen);
	const keepOpen = useUpdateArchiveOnMerge("notice_modal");
	const { settings } = useSettings();

	const [firstRunPrompt, setFirstRunPrompt] = useState<"loading" | "pending" | "seen">(() =>
		seen || usesPreviewWorkspaceData ? "seen" : "loading",
	);

	useEffect(() => {
		if (seen || usesPreviewWorkspaceData) return;
		let mounted = true;
		void aoBridge.appState.getFirstRunProjectPrompt()
			.then((status) => {
				if (mounted) setFirstRunPrompt(status);
			})
			.catch(() => {
				if (mounted) setFirstRunPrompt("seen");
			});
		return () => {
			mounted = false;
		};
	}, [seen]);

	const daemonReady = shell ? shell.daemonStatus.state === "ready" : true;
	const projectCount = (workspaceQuery.data ?? []).filter((project) => project.kind !== STANDALONE_PROJECT_KIND).length;
	const isNewInstall = firstRunPrompt === "pending" && workspaceQuery.isSuccess && projectCount === 0;

	// Brand-new installs start with archive-on-merge by default and never saw the old toggle.
	useEffect(() => {
		if (seen || usesPreviewWorkspaceData || !daemonReady || !isNewInstall) return;
		markSeen();
	}, [daemonReady, isNewInstall, markSeen, seen]);

	const waitingForBlockingFlow =
		firstRunPrompt === "loading" ||
		firstRunOnboardingOpen ||
		projectClickNoticeOpen ||
		!projectClickNoticeSeen ||
		(firstRunPrompt === "pending" && (!workspaceQuery.isSuccess || projectCount === 0));

	const open = !seen && !usesPreviewWorkspaceData && daemonReady && !waitingForBlockingFlow;
	const restoreFocusOnClose = useRestoreFocusOnClose(open);

	useLayoutEffect(() => {
		setNoticeOpen(open);
		return () => setNoticeOpen(false);
	}, [open, setNoticeOpen]);

	// Saves nothing, so it is reported here, and only while the setting is on: a
	// notice shown again over an earlier "keep open" leaves the setting off.
	const handleConfirm = () => {
		markSeen();
		if (settings?.archiveOnMerge === true) {
			void captureRendererEvent("ao.sessions.archive_on_merge_changed", { enabled: true, source: "notice_modal" });
		}
	};

	// Seen only once the daemon saved the choice, so a failed save can be retried here.
	const handleKeepOpen = () => {
		keepOpen.update(false, { onSuccess: markSeen });
	};

	return (
		<Dialog open={open}>
			<DialogContent
				className={settingsDialogContentClass}
				data-dialog-layout="confirm"
				data-dialog-size="wide"
				showCloseButton={false}
				onCloseAutoFocus={restoreFocusOnClose}
				onPointerDownOutside={(event) => event.preventDefault()}
				onInteractOutside={(event) => event.preventDefault()}
				onEscapeKeyDown={(event) => event.preventDefault()}
			>
				<ArchiveOnMergePreview />
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0")}>
					<DialogTitle>{t("archiveOnMergeNotice.title")}</DialogTitle>
					<DialogDescription className="text-settings-muted">
						{t("archiveOnMergeNotice.description")}
					</DialogDescription>
					{keepOpen.error ? (
						<p className="text-xs text-error" role="alert">
							{t("settings.skillSharing.saveFailed")}
						</p>
					) : null}
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "border-t-0")}>
					<Button type="button" variant="secondary" disabled={keepOpen.saving} onClick={handleKeepOpen}>
						{t("archiveOnMergeNotice.keepOpen")}
					</Button>
					<Button type="button" variant="primary" disabled={keepOpen.saving} onClick={handleConfirm}>
						{t("archiveOnMergeNotice.confirm")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
