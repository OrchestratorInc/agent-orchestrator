import {
	CalendarClock,
	ChevronRight,
	Copy,
	GitBranch,
	GitPullRequest,
	LayoutGrid,
	LoaderCircle,
	MoreVertical,
	Package,
	PanelLeft,
	Plus,
	Search,
	Undo2,
} from "@/components/app-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRestoreFocusOnClose } from "../hooks/useRestoreFocusOnClose";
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

type PreviewPhase = "board" | "hover" | "click" | "orchestrator";

// Calm loop timings: cursor moves in, clicks, and the view switches instantly.
const PHASE_DURATIONS_MS: Record<PreviewPhase, number> = {
	board: 1200,
	hover: 900,
	click: 320,
	orchestrator: 3600,
};

const NEXT_PHASE: Record<PreviewPhase, PreviewPhase> = {
	board: "hover",
	hover: "click",
	click: "orchestrator",
	orchestrator: "board",
};

// Cohesive dummy window data shared across Sidebar, Board, and Orchestrator.
const PREVIEW_BRAND = "Orchestrator";
const PREVIEW_PROJECT_NAME = "agent-orchestrator";
const PREVIEW_SEARCH_SHORTCUT = "⌘ K";
const PREVIEW_SESSIONS_HEADING = "Sessions";
const PREVIEW_ARTIFACTS_COUNT = "12";
const PREVIEW_MEMORY = "2.2 GB";
const PREVIEW_BOARD_SEARCH = "Search through board";

const PREVIEW_SIDEBAR_SESSIONS = [
	{ id: "s1", title: "Fix sidebar row padding", age: "1m", kind: "working" as const },
	{ id: "s2", title: "Review GitHub checks", age: "2m", kind: "pr" as const },
] as const;

const PREVIEW_BOARD_COLUMNS = [
	{
		id: "building",
		label: "Building",
		count: "2",
		dotClass: "bg-status-working",
		titleClass: "text-status-working",
		cards: [
			{
				id: "s1",
				provider: "claude-code",
				title: "Fix sidebar row padding",
				branch: "orchestrator/sidebar-row-padding",
				status: "Working",
				statusClass: "text-status-working",
				working: true,
				memory: "267 MB · 0%",
				age: "1m ago",
			},
			{
				id: "s3",
				provider: "codex",
				title: "Add default orchestrator setting",
				branch: "orchestrator/default-orchestrator",
				status: "Idle",
				statusClass: "text-status-working",
				working: false,
				memory: "123 MB",
				age: "2m ago",
			},
		],
	},
	{
		id: "validating",
		label: "Validating",
		count: "1",
		dotClass: "bg-status-validating",
		titleClass: "text-status-validating",
		cards: [
			{
				id: "s2",
				provider: "claude-code",
				title: "Review GitHub checks",
				branch: "orchestrator/github-tracking",
				status: "Awaiting review",
				statusClass: "text-status-validating",
				working: false,
				memory: "51 MB",
				age: "2m ago",
			},
		],
	},
] as const;

const PREVIEW_CHAT_BULLETS = [
	{
		lead: "Fix sidebar row padding:",
		code: "Sidebar.tsx",
		tail: "is running tests against main after sizing the row actions.",
	},
	{
		lead: "Review GitHub checks:",
		code: "orchestrator/github-tracking",
		tail: "is awaiting review with all checks green.",
	},
	{
		lead: "Default orchestrator setting:",
		code: "ui-store.ts",
		tail: "is idle and ready to wrap up once you confirm.",
	},
] as const;

const PREVIEW_CHAT_CLOSING = "Want me to merge the ready PR or start the next task?";

/**
 * True top-left crop of a dummy 1024×680 desktop window rendered at real 1:1
 * scale inside the modal's overflow-hidden frame. Nothing is artificially
 * squeezed into the crop—elements outside the top-left 560×312 window simply
 * sit at their real desktop positions off-edge. Switching from Board to
 * Orchestrator happens instantaneously on click, matching the real app.
 */
function ProjectClickPreview() {
	const { t } = useTranslation();
	const prefersReducedMotion = useReducedMotion();
	const [phase, setPhase] = useState<PreviewPhase>(prefersReducedMotion ? "orchestrator" : "board");

	useEffect(() => {
		if (prefersReducedMotion) {
			setPhase("orchestrator");
			return;
		}
		const timer = window.setTimeout(() => {
			setPhase((current) => NEXT_PHASE[current]);
		}, PHASE_DURATIONS_MS[phase]);
		return () => window.clearTimeout(timer);
	}, [phase, prefersReducedMotion]);

	const rowHovered = !prefersReducedMotion && phase === "hover";
	const rowActive = prefersReducedMotion || phase === "click" || phase === "orchestrator";
	const showOrchestrator = prefersReducedMotion || phase === "click" || phase === "orchestrator";

	// Exact coordinates for the default macOS pointer tip (0, 0) landing directly
	// on the `agent-orchestrator` label:
	//   titlebar (44) + pt-1 (4) + topnav (100) + mb-2.5 (10)
	//   + Sessions (28 + 2) + Projects (28 + 2) = 218px; row center = 218 + 17 = 235px.
	const cursorAnimate =
		phase === "board"
			? { x: 232, y: 274, scale: 1, opacity: 0 }
			: phase === "hover"
				? { x: 108, y: 235, scale: 1, opacity: 1 }
				: phase === "click"
					? { x: 108, y: 235, scale: 0.86, opacity: 1 }
					: { x: 108, y: 239, scale: 1, opacity: 0 };

	const cursorTransition =
		phase === "hover"
			? { duration: 0.72, ease: EASE_OUT }
			: phase === "click"
				? { duration: MOTION_S.fast, ease: EASE_OUT }
				: { duration: MOTION_S.slow, ease: EASE_OUT };

	return (
		<div
			role="img"
			aria-label={t("projectClickNotice.previewLabel")}
			className="relative h-[312px] w-full select-none overflow-hidden border-b border-(--color-border-settings-dialog) bg-sidebar"
		>
			{/* Dummy 1024×680 desktop window cropped naturally by the outer frame */}
			<div className="pointer-events-none flex h-[680px] w-[1024px] shrink-0 bg-sidebar">
				{/* Real 256px Interface v2 sidebar */}
				<div className="relative flex w-[256px] shrink-0 flex-col">
					{/* macOS titlebar band */}
					<div aria-hidden="true" className="flex h-11 shrink-0 items-center gap-2.5 px-3.5">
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

					<div className="flex flex-1 flex-col px-2 pt-1">
						{/* Top navigation rows */}
						<div aria-hidden="true" className="mb-2.5 flex flex-col gap-0.5">
							<div className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-control font-medium text-sidebar-foreground [&_svg]:size-icon-md [&_svg]:shrink-0">
								<Search className="text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{t("shell.search")}</span>
								<span className="font-sans text-caption text-passive">{PREVIEW_SEARCH_SHORTCUT}</span>
							</div>
							<div className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-control font-medium text-sidebar-foreground [&_svg]:size-icon-md [&_svg]:shrink-0">
								<CalendarClock className="text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{t("automations.title")}</span>
							</div>
							<div className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-control font-medium text-sidebar-foreground [&_svg]:size-icon-md [&_svg]:shrink-0">
								<Package className="text-muted-foreground" />
								<span className="min-w-0 flex-1 truncate">{t("artifacts.title")}</span>
								<span className="font-sans text-caption tabular-nums text-passive">{PREVIEW_ARTIFACTS_COUNT}</span>
							</div>
						</div>

						{/* Collapsed Sessions section above Projects */}
						<div
							aria-hidden="true"
							className="mb-0.5 flex h-7 items-center justify-between pl-2.5 pr-1 text-xs font-medium text-muted-foreground"
						>
							<span className="inline-flex items-center gap-1.5">
								<span>{PREVIEW_SESSIONS_HEADING}</span>
								<ChevronRight className="size-icon-sm text-passive" />
							</span>
							<span className="inline-flex size-6 items-center justify-center rounded-md text-passive">
								<Plus className="size-icon-sm" />
							</span>
						</div>

						{/* Projects section header: pr-1 aligns "+" directly over the row's "⋮" */}
						<div
							aria-hidden="true"
							className="mb-0.5 flex h-7 items-center justify-between pl-2.5 pr-1 text-xs font-medium text-muted-foreground"
						>
							<span className="inline-flex items-center gap-1.5">
								<span>{t("shell.projects")}</span>
								<ChevronRight className="size-icon-sm rotate-90 text-passive" />
							</span>
							<span className="inline-flex size-6 items-center justify-center rounded-md text-passive">
								<Plus className="size-icon-sm" />
							</span>
						</div>

						{/* Target project row: agent-orchestrator */}
						<div className="relative">
							<div
								aria-hidden="true"
								className={cn(
									"pointer-events-none absolute inset-0 rounded-lg",
									rowActive
										? "bg-interactive-active"
										: rowHovered
											? "bg-interactive-hover"
											: "bg-transparent",
								)}
							/>

							<div
								className={cn(
									"relative flex h-8.5 w-full items-center gap-2 rounded-lg px-2.5 pr-sidebar-project-actions text-control font-medium",
									rowActive || rowHovered ? "text-foreground" : "text-sidebar-foreground",
								)}
							>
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

							{/* Inline project actions: Board (LayoutGrid) + Menu (MoreVertical) */}
							<div
								aria-hidden="true"
								className="absolute inset-y-0 right-1 z-chrome flex items-center gap-0.5"
							>
								<span
									className={cn(
										"inline-flex size-6 items-center justify-center rounded-md [&_svg]:size-icon-sm",
										!showOrchestrator ? "text-foreground" : "text-muted-foreground",
									)}
								>
									<LayoutGrid strokeWidth={!showOrchestrator ? 2.25 : 2} />
								</span>
								<span className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground [&_svg]:size-icon-sm">
									<MoreVertical strokeWidth={2} />
								</span>
							</div>

							{/* Subtle click ring centered directly under the pointer tip */}
							<AnimatePresence>
								{phase === "click" && !prefersReducedMotion ? (
									<motion.span
										aria-hidden="true"
										initial={{ scale: 0.35, opacity: 0.8 }}
										animate={{ scale: 2.2, opacity: 0 }}
										exit={{ opacity: 0 }}
										transition={{ duration: 0.32, ease: EASE_OUT }}
										className="pointer-events-none absolute left-[100px] top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border border-primary/70"
									/>
								) : null}
							</AnimatePresence>
						</div>

						{/* Real .sidebar-tree child session rows (cohesive with Board & Orchestrator) */}
						<div aria-hidden="true" className="sidebar-tree mt-0.5">
							<ul data-slot="sidebar-menu-sub" className="flex flex-col gap-0.5 pb-1">
								{PREVIEW_SIDEBAR_SESSIONS.map((session) => (
									<li key={session.id} className="sidebar-tree-item">
										<div className="relative flex h-8 w-full items-center rounded-lg">
											<div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg pl-1.5 pr-9 text-control">
												<span className="relative z-[1] inline-flex shrink-0 items-center justify-center px-1.5">
													{session.kind === "working" ? (
														<LoaderCircle className="-mx-0.5 size-icon-xs animate-spin text-status-working motion-reduce:animate-none" />
													) : (
														<GitPullRequest className="-mx-0.5 size-icon-xs text-status-ready" />
													)}
												</span>
												<span className="min-w-0 flex-1 truncate text-muted-foreground">
													{session.title}
												</span>
											</div>
											<span className="pointer-events-none absolute inset-y-0 right-2 flex items-center font-sans text-caption tabular-nums text-passive">
												{session.age}
											</span>
										</div>
									</li>
								))}
							</ul>
						</div>
					</div>
				</div>

				{/* Real 768px Interface v2 center pane (naturally cropped at the right & bottom edges) */}
				<div className="flex min-w-0 flex-1 flex-col pr-2 pb-2 pl-1">
					{/* Top band (h-11 = 44px): instant switch, real desktop spacing */}
					<div className="flex h-11 shrink-0 items-center justify-between px-2">
						{showOrchestrator ? (
							<div className="flex items-center gap-2">
								<span className="inline-flex h-8 items-center gap-2 rounded-lg bg-secondary/90 pl-2.5 pr-1.5 text-control font-medium text-foreground">
									<AgentAvatar className="size-icon-sm shrink-0" decorative provider="claude-code" />
									<span>{t("projectClickNotice.previewOrchestrator")}</span>
									<MoreVertical className="ml-1 size-icon-sm text-passive" />
								</span>
								<Plus className="size-icon-sm text-passive" />
							</div>
						) : (
							<>
								<span className="text-subtitle font-semibold tracking-tight text-foreground">
									{t("projectClickNotice.previewBoard")}
								</span>
								{/* Sits at the far right of the 768px pane (outside the 560px crop) */}
								<div className="flex items-center gap-3">
									<span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
										<span className="size-1.5 rounded-full bg-success" />
										{PREVIEW_MEMORY}
									</span>
									<span className="inline-flex h-8 w-48 items-center gap-2 rounded-lg border border-(--color-border-overlay) bg-card/70 px-3 text-xs text-passive">
										<Search className="size-icon-sm shrink-0" />
										<span>{PREVIEW_BOARD_SEARCH}</span>
									</span>
								</div>
							</>
						)}
					</div>

					{/* Rounded Interface v2 center panel (instant switch, zero fake transitions) */}
					<div className="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-(--color-border-settings-dialog) bg-background">
						{showOrchestrator ? (
							/* Real full-width Orchestrator chat thread cropped naturally at top-left */
							<div className="mx-auto flex w-full max-w-[700px] flex-col gap-3 px-7 pt-5 text-control leading-[1.6] text-foreground">
								<ul className="flex flex-col gap-2 pl-4 [list-style-type:disc]">
									{PREVIEW_CHAT_BULLETS.map((item) => (
										<li key={item.code}>
											<span className="font-semibold text-foreground">{item.lead}</span>{" "}
											<code className="rounded bg-secondary/85 px-1.5 py-0.5 font-mono text-label text-markdown-code">
												{item.code}
											</code>{" "}
											<span>{item.tail}</span>
										</li>
									))}
								</ul>
								<p className="pt-1 text-foreground">{PREVIEW_CHAT_CLOSING}</p>
								<div className="flex items-center gap-3.5 pt-1 text-passive">
									<Copy className="size-icon-md" />
									<Undo2 className="size-icon-md" />
									<GitBranch className="size-icon-md" />
								</div>
							</div>
						) : (
							/* Real 3-column Kanban board cropped naturally at top-left */
							<div className="flex h-full">
								{PREVIEW_BOARD_COLUMNS.map((col) => (
									<div
										key={col.id}
										className="flex w-[268px] shrink-0 flex-col border-r border-(--color-border-overlay)"
									>
										<div className="flex h-10 shrink-0 items-center justify-between border-b border-(--color-border-overlay) px-4">
											<div className="flex items-center gap-2">
												<span className={cn("size-2 rounded-full", col.dotClass)} />
												<span className={cn("text-control font-medium", col.titleClass)}>
													{col.label}
												</span>
											</div>
											<span className="text-xs tabular-nums text-passive">
												{col.count}
											</span>
										</div>
										<div className="flex flex-col gap-3 p-3">
											{col.cards.map((card) => (
												<div
													key={card.id}
													className="rounded-xl border border-(--color-border-overlay) bg-card/85 p-3.5"
												>
													<div className="flex items-center gap-2">
														<AgentAvatar className="size-4 shrink-0" decorative provider={card.provider} />
														<span className="truncate text-control font-medium text-foreground">
															{card.title}
														</span>
													</div>
													<div className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
														<GitBranch className="size-icon-sm shrink-0 text-passive" />
														<span className="truncate">{card.branch}</span>
													</div>
													<div className="mt-3 flex items-center justify-between border-t border-(--color-border-overlay) pt-2.5 text-xs">
														<span className={cn("inline-flex items-center gap-1.5 font-medium", card.statusClass)}>
															{card.working ? (
																<LoaderCircle className="size-icon-xs animate-spin motion-reduce:animate-none" />
															) : null}
															{card.status}
														</span>
														<span className="tabular-nums text-passive">
															{card.memory}
														</span>
														<span className="tabular-nums text-passive">
															{card.age}
														</span>
													</div>
												</div>
											))}
										</div>
									</div>
								))}
							</div>
						)}
					</div>
				</div>
			</div>

			{/* Default macOS arrow cursor pivoting from its top-left tip (0, 0) */}
			{!prefersReducedMotion ? (
				<motion.div
					aria-hidden="true"
					initial={{ x: 232, y: 274, scale: 1, opacity: 0 }}
					animate={cursorAnimate}
					transition={cursorTransition}
					style={{ transformOrigin: "0 0" }}
					className="pointer-events-none absolute top-0 left-0 z-10 [filter:drop-shadow(0_1.5px_2.5px_rgba(0,0,0,0.48))]"
				>
					<svg width="17" height="22" viewBox="0 0 17 22" fill="none">
						<path
							d="M0.9 1L0.9 17.4L4.7 13.7L7.5 19.9L10 18.8L7.2 12.6L12.7 12.6L0.9 1Z"
							// oxlint-disable-next-line shadcn/no-raw-colors -- a drawn macOS pointer: black fill, white outline in both themes
							fill="#000000"
							// oxlint-disable-next-line shadcn/no-raw-colors -- a drawn macOS pointer: black fill, white outline in both themes
							stroke="#FFFFFF"
							strokeWidth="1.35"
							strokeLinejoin="round"
						/>
					</svg>
				</motion.div>
			) : null}
		</div>
	);
}

/**
 * One-time modal announcing that clicking a project in the sidebar now opens
 * its orchestrator by default, with an explicit choice to accept or opt out.
 * Backdrop clicks and Escape are intentionally disabled until the user chooses.
 */
export function ProjectClickOrchestratorNotice() {
	const { t } = useTranslation();
	const shell = useShellMaybe();
	const workspaceQuery = useWorkspaceQuery();
	const seen = useUiStore((state) => state.projectClickOrchestratorNoticeSeen);
	const firstRunOnboardingOpen = useUiStore((state) => state.firstRunOnboardingOpen);
	const setOpenOrchestratorOnProjectClick = useUiStore((state) => state.setOpenOrchestratorOnProjectClick);
	const markSeen = useUiStore((state) => state.markProjectClickOrchestratorNoticeSeen);
	const setNoticeOpen = useUiStore((state) => state.setProjectClickOrchestratorNoticeOpen);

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

	// Brand-new installs already get the setting on by default and never saw the
	// old behavior, so mark the change notice seen without interrupting them.
	useEffect(() => {
		if (seen || usesPreviewWorkspaceData || !daemonReady || !isNewInstall) return;
		markSeen();
	}, [daemonReady, isNewInstall, markSeen, seen]);

	const waitingForFirstRunCheck =
		firstRunPrompt === "loading" ||
		firstRunOnboardingOpen ||
		(firstRunPrompt === "pending" && (!workspaceQuery.isSuccess || projectCount === 0));

	const open = !seen && !usesPreviewWorkspaceData && daemonReady && !waitingForFirstRunCheck;
	const restoreFocusOnClose = useRestoreFocusOnClose(open);

	useLayoutEffect(() => {
		setNoticeOpen(open);
		return () => setNoticeOpen(false);
	}, [open, setNoticeOpen]);

	const handleConfirm = () => {
		setOpenOrchestratorOnProjectClick(true);
		markSeen();
		void captureRendererEvent("ao.projects.click_target_changed", {
			opens_orchestrator: true,
			source: "notice_modal",
		});
	};

	const handleOptOut = () => {
		setOpenOrchestratorOnProjectClick(false);
		markSeen();
		void captureRendererEvent("ao.projects.click_target_changed", {
			opens_orchestrator: false,
			source: "notice_modal",
		});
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
				<ProjectClickPreview />
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0")}>
					<DialogTitle>{t("projectClickNotice.title")}</DialogTitle>
					<DialogDescription className="text-settings-muted">
						{t("projectClickNotice.description")}
					</DialogDescription>
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "border-t-0")}>
					<Button type="button" variant="secondary" onClick={handleOptOut}>
						{t("projectClickNotice.optOut")}
					</Button>
					<Button type="button" variant="primary" onClick={handleConfirm}>
						{t("projectClickNotice.confirm")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
