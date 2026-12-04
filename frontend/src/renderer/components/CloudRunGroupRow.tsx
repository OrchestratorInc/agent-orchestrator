import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, CircleAlert, LoaderCircle, MoreVertical, RotateCcw, Square } from "@/components/app-icons";
import { useCloudRun, useCloudRunActions } from "../hooks/useCloudRun";
import { canCancelCloudRun, canRetryCloudRun, cloudRunIndicator, cloudRunProgress } from "../lib/cloud-runs";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { ConfirmDialog } from "./ConfirmDialog";
import { dropdownMenuKit, MenuEntries, MenuKitContext, type MenuEntry } from "./menu-model";
import { NavRowHighlight } from "./NavRowHighlight";
import { ROW_ACTION_BUTTON_CLASS, ROW_ACTIONS_CLASS, TREE_ROW_HIT_CLASS } from "./sidebar-row-classes";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";
import { SidebarMenuSubItem } from "./ui/sidebar";

/**
 * The head of one AO Cloud run in a project's session list: the recipe, how
 * many of its items finished, and the minutes its sessions used of its budget,
 * with Retry failed and Cancel. The run's sessions sit under it and the row
 * toggles them. It reads like a session row (same height, pill, glyph slot and
 * hover actions), so a run is one more thing in the project, not a panel.
 */
export function CloudRunGroupRow({
	orgId,
	runId,
	expanded,
	onToggle,
	tree = false,
}: {
	orgId: string;
	runId: string;
	expanded: boolean;
	onToggle: () => void;
	/** A project tree row: the rail sits in its indent and the pill starts after the arm. */
	tree?: boolean;
}) {
	const { t } = useTranslation();
	const { data: run } = useCloudRun(orgId, runId);
	const { retry, cancel } = useCloudRunActions(orgId, runId);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [confirmCancel, setConfirmCancel] = useState(false);
	const summaryId = useId();
	const recipe = run?.recipe || t("shell.runGroup.unnamed");
	const indicator = cloudRunIndicator(run);
	const progress = run ? cloudRunProgress(run) : undefined;
	const budget = run?.budgetMinutes ?? null;
	const summary = run && progress
		? budget === null
			? t("shell.runGroup.summaryNoBudget", { done: progress.done, total: progress.total, used: run.minutesUsed })
			: t("shell.runGroup.summary", { done: progress.done, total: progress.total, used: run.minutesUsed, budget })
		: undefined;

	const buildEntries = (): MenuEntry[] => [
		{
			kind: "item",
			id: "retry-failed",
			icon: <RotateCcw aria-hidden="true" />,
			label: t("shell.runGroup.retryFailed"),
			// A run out of budget needs a larger one, which only the CLI sets.
			description: run?.status === "budget_exhausted" ? t("shell.runGroup.retryNeedsBudget") : undefined,
			disabled: !run || !canRetryCloudRun(run) || retry.isPending,
			onSelect: () => retry.mutate(undefined, {
				onError: (error) => showGlobalToast(t("shell.runGroup.retryError"), error instanceof Error ? error.message : undefined, "error"),
			}),
		},
		{ kind: "separator", id: "destructive" },
		{
			kind: "item",
			id: "cancel",
			icon: <Square aria-hidden="true" />,
			label: t("shell.runGroup.cancel"),
			destructive: true,
			disabled: !run || !canCancelCloudRun(run) || cancel.isPending,
			onSelect: () => setConfirmCancel(true),
		},
	];

	const onConfirmCancel = () => {
		setConfirmCancel(false);
		cancel.mutate(undefined, {
			onError: (error) => showGlobalToast(t("shell.runGroup.cancelError"), error instanceof Error ? error.message : undefined, "error"),
		});
	};

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<SidebarMenuSubItem className={cn(tree ? "sidebar-tree-item" : "pl-0.5")} data-run-group={runId}>
					<div
						className="group/session-row group/nav-row relative flex h-8 w-full items-center rounded-lg hover:text-foreground"
						data-session-row=""
					>
						<NavRowHighlight />
						<Pressable
							aria-expanded={expanded}
							aria-describedby={summary ? summaryId : undefined}
							aria-label={t("shell.runGroup.toggle", { recipe })}
							className={cn(
								"relative z-[1] flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg py-0 pr-2.5 text-left text-sm outline-hidden focus-visible:ring-2 focus-visible:ring-sidebar-ring",
								tree ? cn("pl-0.5", TREE_ROW_HIT_CLASS) : "pl-1.5",
							)}
							data-telemetry-id="sidebar.run_group_toggle"
							onClick={onToggle}
							title={summary}
							type="button"
						>
							<RunGlyph expanded={expanded} indicator={indicator} />
							<span className="min-w-0 flex-1 truncate text-muted-foreground group-hover/session-row:text-foreground" data-run-recipe="">
								{recipe}
							</span>
							{run && progress ? (
								// Progress and minutes at the trailing edge; the hover menu takes their place.
								<span
									aria-hidden="true"
									className="ml-auto flex shrink-0 items-center gap-1.5 whitespace-nowrap pl-1.5 font-sans text-micro tabular-nums text-passive focus-visible-in-session-row:opacity-0"
									data-run-group-meta=""
								>
									<span data-run-progress="">{t("shell.runGroup.progress", { done: progress.done, total: progress.total })}</span>
									<span data-run-minutes="">
										{budget === null
											? t("shell.runGroup.minutes", { used: run.minutesUsed })
											: t("shell.runGroup.minutesOfBudget", { used: run.minutesUsed, budget })}
									</span>
								</span>
							) : null}
							{summary ? <span className="sr-only" id={summaryId}>{summary}</span> : null}
						</Pressable>
						<div
							className="pointer-events-none absolute inset-y-0 right-0 z-chrome"
							onPointerDown={(event) => event.stopPropagation()}
						>
							<div
								className={cn(
									ROW_ACTIONS_CLASS,
									"opacity-0 focus-visible-in-session-row:pointer-events-auto focus-visible-in-session-row:opacity-100",
									// The menu's trigger stays while its menu is open.
									"has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100",
								)}
								data-session-action-buttons=""
							>
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button
											aria-label={t("shell.runGroup.actions", { recipe })}
											className={ROW_ACTION_BUTTON_CLASS}
											data-telemetry-id="sidebar.run_group_menu"
											size="icon-xs"
											type="button"
											variant="quiet"
										>
											<MoreVertical aria-hidden="true" />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="start" className="min-w-44" side="right">
										<MenuKitContext.Provider value={dropdownMenuKit}>
											<MenuEntries entries={buildEntries()} />
										</MenuKitContext.Provider>
									</DropdownMenuContent>
								</DropdownMenu>
							</div>
						</div>
					</div>
					<ConfirmDialog
						confirmLabel={t("shell.runGroup.cancel")}
						description={<p className="text-sm text-muted-foreground">{t("shell.runGroup.cancelBody")}</p>}
						destructive
						onConfirm={onConfirmCancel}
						onOpenChange={setConfirmCancel}
						open={confirmCancel}
						title={t("shell.runGroup.cancelTitle", { recipe })}
					/>
				</SidebarMenuSubItem>
			</ContextMenuTrigger>
			<ContextMenuContent className="w-48">
				<MenuEntries entries={buildEntries()} />
			</ContextMenuContent>
		</ContextMenu>
	);
}

// The run's one status glyph, in the 12px slot and colours a session row
// uses: the blue spinner while it goes, the red alert when it ended with
// failures or out of budget, and a hollow grey ring once it is done. Hovered
// or focused, the slot shows the disclosure chevron instead, as a project
// row swaps its folder for one, so the recipe keeps the row's width.
function RunGlyph({ indicator, expanded }: { indicator: ReturnType<typeof cloudRunIndicator>; expanded: boolean }) {
	return (
		<span aria-hidden="true" className="relative z-[1] inline-flex shrink-0 items-center justify-center px-1.5" data-run-indicator={indicator}>
			<span className="inline-flex group-hover/session-row:opacity-0 focus-visible-in-session-row:opacity-0">
				{indicator === "working" ? (
					<LoaderCircle className="-mx-0.5 size-3 animate-spin text-status-working motion-reduce:animate-none" />
				) : indicator === "attention" ? (
					<CircleAlert className="-mx-0.5 size-3 text-destructive" />
				) : (
					<span className="-mx-0.5 inline-flex size-3 items-center justify-center">
						<span className="size-2 rounded-full border border-muted-foreground/60" />
					</span>
				)}
			</span>
			<ChevronRight
				className={cn(
					"absolute size-3 text-muted-foreground opacity-0 transition-transform duration-normal motion-reduce:transition-none group-hover/session-row:opacity-100 focus-visible-in-session-row:opacity-100",
					expanded && "rotate-90",
				)}
				data-run-chevron=""
			/>
		</span>
	);
}
