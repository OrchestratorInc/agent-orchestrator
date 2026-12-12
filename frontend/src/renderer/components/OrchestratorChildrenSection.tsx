import { InspectorSection, inspectorEmptyClass } from "@aoagents/product-ui";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
	ArrowUp,
	Check,
	ChevronRight,
	CircleDashed,
	Clock,
	ExternalLink,
	GitMerge,
	GitPullRequest,
	GitPullRequestClosed,
	GitPullRequestDraft,
	ListFilter,
	MessageSquare,
	MoreHorizontal,
	Search,
	SlidersHorizontal,
	X,
} from "@/components/app-icons";
import { useOrchestratorChildren, type OrchestratorChildView } from "../hooks/useOrchestratorChildren";
import { useWorkerActions } from "../hooks/useWorkerActions";
import { prRepositoryFromUrl } from "../lib/pr-display";
import { recordManualWorkerOpen } from "../lib/session-management-telemetry";
import { captureRendererEvent } from "../lib/telemetry";
import { cn } from "../lib/utils";
import {
	classifyWorker,
	compactElapsed,
	groupWorkers,
	NO_WORKER_FILTERS,
	workerFiltersActive,
	workerMatches,
	workerRepositories,
	type ClassifiedWorker,
	type WorkerFilters,
	type WorkerGlyph,
	type WorkerGroupId,
	type WorkerReason,
	type WorkerSort,
} from "../lib/worker-groups";
import {
	isWorkerGroupOpen,
	setWorkerGroupOpen,
	setWorkerListDensity,
	setWorkerListSort,
	useWorkerListOptions,
	type WorkerListDensity,
} from "../lib/worker-list-options";
import { useUiStore } from "../stores/ui-store";
import type { PullRequestFacts, WorkspaceSession } from "../types/workspace";
import { AgentAvatar } from "./AgentAvatar";
import { ConfirmDialog } from "./ConfirmDialog";
import { useCopyToClipboard } from "./SessionContextMenuItems";
import { SessionActivityGlyph, SessionMarkerIcon } from "./SessionMarkerGlyph";
import { Button } from "./ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuShortcut,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";
import { Skeleton } from "./ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const ROW_SELECTOR = "[data-worker-row]";

const isOpenPr = (pr: PullRequestFacts) => pr.state === "open" || pr.state === "draft";

function reasonText(reason: WorkerReason, t: TFunction): string {
	if (reason.kind === "ci_failing" && reason.checks.length > 0) {
		return t("inspector.workersReason.ci_failing_checks", { checks: reason.checks.join(", ") });
	}
	return t(`inspector.workersReason.${reason.kind}`);
}

/** What the row's glyph means, for its tooltip and the row's accessible name. */
function stateText(worker: ClassifiedWorker, t: TFunction): string {
	return worker.reason ? reasonText(worker.reason, t) : t(`inspector.workersState.${worker.glyph}`);
}

function elapsedText(iso: string, now: number, t: TFunction): string {
	const elapsed = compactElapsed(iso, now);
	if (!elapsed) return "";
	return elapsed.unit === "now" ? t("inspector.workersTime.now") : t(`inspector.workersTime.${elapsed.unit}`, { n: elapsed.value });
}

/**
 * The Workers section of a cloud orchestrator's Summary tab: every session the
 * orchestrator spawned, grouped by who owns the next step (Needs you first,
 * Done folded), with one status mark per row, compact PR chips, search,
 * filters, sort, density and row actions. Rows navigate to the worker session.
 */
export function OrchestratorChildrenSection({ session }: { session: WorkspaceSession }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const query = useOrchestratorChildren(session);
	const children = useMemo(() => query.data ?? [], [query.data]);
	const options = useWorkerListOptions();
	const [filters, setFilters] = useState<WorkerFilters>(NO_WORKER_FILTERS);
	const [focusedId, setFocusedId] = useState<string | null>(null);
	const [composeFor, setComposeFor] = useState<string | null>(null);
	// Polling can move a worker to a different group and remount its row.
	const [drafts, setDrafts] = useState(() => new Map<string, string>());
	const [killTarget, setKillTarget] = useState<OrchestratorChildView | null>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const actions = useWorkerActions(session);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);

	const viewedRef = useRef(false);
	useEffect(() => {
		if (viewedRef.current || query.data === undefined) return;
		viewedRef.current = true;
		void captureRendererEvent("ao.renderer.cloud_workers_viewed", {
			worker_count: query.data.length,
		});
	}, [query.data]);

	const classified = useMemo(() => children.map(classifyWorker), [children]);
	const repositories = useMemo(() => workerRepositories(children), [children]);
	const showRepository = repositories.length > 1;
	const filtering = workerFiltersActive(filters);
	const matching = useMemo(
		() => classified.filter((worker) => workerMatches(worker, filters, worker.reason ? reasonText(worker.reason, t) : t(`inspector.workersState.${worker.glyph}`))),
		[classified, filters, t],
	);
	const groups = useMemo(() => groupWorkers(matching, options.sort), [matching, options.sort]);
	// While searching or filtering every group with a match is open, Done included.
	const groupOpen = (id: WorkerGroupId) => filtering || isWorkerGroupOpen(options, id);
	const visibleIds = groups.flatMap((group) => (groupOpen(group.id) ? group.workers.map((worker) => worker.child.id) : []));
	const activeId = focusedId && visibleIds.includes(focusedId) ? focusedId : visibleIds[0];
	const needsYou = classified.filter((worker) => worker.group === "needs_you").length;
	const now = Date.now();

	const openWorker = (child: OrchestratorChildView) => {
		recordManualWorkerOpen(child.id);
		void captureRendererEvent("ao.renderer.cloud_worker_opened", { has_pr: child.prs.length > 0 });
		void navigate({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: session.workspaceId, sessionId: child.id },
		});
	};

	const focusRow = (id: string | undefined) => {
		if (!id) return;
		setFocusedId(id);
		listRef.current?.querySelector<HTMLElement>(`${ROW_SELECTOR}[data-worker-id="${CSS.escape(id)}"]`)?.focus();
	};

	const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const target = event.target as HTMLElement;
		if (!target.matches(ROW_SELECTOR)) return;
		const index = visibleIds.indexOf(target.dataset.workerId ?? "");
		const move: Record<string, number | undefined> = {
			ArrowDown: index + 1,
			ArrowUp: index - 1,
			Home: 0,
			End: visibleIds.length - 1,
		};
		if (event.key in move) {
			event.preventDefault();
			const next = Math.min(visibleIds.length - 1, Math.max(0, move[event.key] ?? 0));
			if (event.key === "ArrowUp" && index === 0) searchRef.current?.focus();
			else focusRow(visibleIds[next]);
			return;
		}
		if (event.key === "ArrowLeft") {
			const group = classified.find((worker) => worker.child.id === target.dataset.workerId)?.group;
			if (!group || filtering) return;
			event.preventDefault();
			setWorkerGroupOpen(group, false);
			listRef.current?.querySelector<HTMLElement>(`[data-worker-group-toggle="${group}"]`)?.focus();
			return;
		}
		if (event.key === "/") {
			event.preventDefault();
			searchRef.current?.focus();
		}
	};

	const clearFilters = () => {
		setFilters(NO_WORKER_FILTERS);
		searchRef.current?.focus();
	};

	const sendMessage = (worker: OrchestratorChildView, draft: string) => {
		actions.sendMessage.mutate(
			{ worker, text: draft.trim() },
			{
				onSuccess: () => {
					setDrafts((current) => {
						if (current.get(worker.id) !== draft) return current;
						const next = new Map(current);
						next.delete(worker.id);
						return next;
					});
					setComposeFor((current) => (current === worker.id ? null : current));
					showGlobalToast(t("inspector.workersMessageSent", { name: worker.title }), undefined, "success");
				},
				onError: () => showGlobalToast(t("inspector.workersMessageFailed", { name: worker.title }), undefined, "error"),
			},
		);
	};

	const confirmKill = () => {
		const worker = killTarget;
		if (!worker) return;
		actions.kill.mutate(worker, {
			onSuccess: () => setKillTarget(null),
			onError: () => {
				setKillTarget(null);
				showGlobalToast(t("inspector.workersKillFailed", { name: worker.title }), undefined, "error");
			},
		});
	};

	const meta =
		children.length > 0 ? (
			<span className="flex items-center gap-2 tabular-nums">
				{needsYou > 0 ? <span className="text-destructive">{t("inspector.workersNeedYou", { count: needsYou })}</span> : null}
				<span>{children.length}</span>
			</span>
		) : undefined;

	let body: ReactNode;
	if (query.isLoading) {
		body = (
			<div aria-busy="true" aria-label={t("inspector.workersLoading")} className="flex flex-col rounded-(--radius-control) bg-settings-row py-1" role="status">
				{[72, 56, 80, 48].map((width) => (
					<div className="flex items-center gap-2 px-2.5 py-2" key={width}>
						<Skeleton className="size-3 rounded-full" />
						<Skeleton className="h-3" style={{ width: `${width}%` }} />
						<Skeleton className="ml-auto h-3 w-6" />
					</div>
				))}
			</div>
		);
	} else if (query.isError) {
		body = (
			<p className={inspectorEmptyClass} role="status">
				{t("inspector.workersUnavailable")}
			</p>
		);
	} else if (children.length === 0) {
		body = <p className={inspectorEmptyClass}>{t("inspector.workersEmpty")}</p>;
	} else if (groups.length === 0) {
		body = (
			<div className="flex flex-col items-start gap-1 py-1" role="status">
				<p className="text-sm text-foreground">
					{filters.query.trim() ? t("inspector.workersNoMatchQuery", { query: filters.query.trim() }) : t("inspector.workersNoMatch")}
				</p>
				<Button className="-ml-2" onClick={clearFilters} size="xs" variant="quiet">
					{t("inspector.workersClearAll")}
				</Button>
			</div>
		);
	} else {
		body = (
			<div aria-label={t("inspector.workers")} className="flex flex-col gap-2" onKeyDown={onListKeyDown} ref={listRef}>
				{groups.map((group) => {
					const open = groupOpen(group.id);
					const label = t(`inspector.workersGroup.${group.id}`);
					return (
						<section aria-label={t("inspector.workersGroupLabel", { group: label, count: group.workers.length })} data-worker-group={group.id} key={group.id}>
							<Pressable
								aria-expanded={open}
								className="flex h-7 w-full items-center gap-1.5 rounded-md px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default"
								data-worker-group-toggle={group.id}
								disabled={filtering}
								onClick={() => setWorkerGroupOpen(group.id, !open)}
								onKeyDown={(event) => {
									if (event.key === "ArrowRight" && !open) {
										event.preventDefault();
										setWorkerGroupOpen(group.id, true);
									}
									if (event.key === "ArrowDown" && open) {
										event.preventDefault();
										focusRow(group.workers[0]?.child.id);
									}
								}}
							>
								<ChevronRight aria-hidden="true" className={cn("size-icon-xs transition-transform duration-fast motion-reduce:transition-none", open && "rotate-90")} />
								<span className={cn("font-medium", group.id === "needs_you" && "text-foreground")}>{label}</span>
								<span className={cn("tabular-nums", group.id === "needs_you" ? "text-destructive" : "text-passive")}>{group.workers.length}</span>
							</Pressable>
							{open ? (
								<ul className="flex flex-col overflow-hidden rounded-(--radius-control) bg-settings-row" data-testid={`worker-group-${group.id}`}>
									{group.workers.map((worker, index) => (
										<WorkerRow
											active={worker.child.id === activeId}
											composing={composeFor === worker.child.id}
											density={options.density}
											divider={index > 0}
										draft={drafts.get(worker.child.id) ?? ""}
											key={worker.child.id}
											now={now}
											onCompose={(on) => setComposeFor(on ? worker.child.id : null)}
										onDraftChange={(draft) => setDrafts((current) => new Map(current).set(worker.child.id, draft))}
											onFocus={() => setFocusedId(worker.child.id)}
											onKill={() => setKillTarget(worker.child)}
											onOpen={() => openWorker(worker.child)}
										onSend={(draft) => sendMessage(worker.child, draft)}
											sending={actions.sendMessage.isPending}
											showRepository={showRepository}
											worker={worker}
										/>
									))}
								</ul>
							) : null}
						</section>
					);
				})}
			</div>
		);
	}

	return (
		<InspectorSection meta={meta} surface={false} title={t("inspector.workers")}>
			<div className="flex flex-col gap-2" data-testid="orchestrator-children">
				{children.length > 0 ? (
					<WorkersToolbar
						density={options.density}
						filters={filters}
						onFilters={setFilters}
						onSearchArrowDown={() => focusRow(visibleIds[0])}
						repositories={repositories}
						searchRef={searchRef}
						sort={options.sort}
					/>
				) : null}
				{filters.repositories.length > 0 || filters.hasPullRequest ? (
					<div className="flex flex-wrap items-center gap-1">
						{filters.repositories.map((repository) => (
							<Button
								aria-label={t("inspector.workersRemoveFilter", { name: repository })}
								key={repository}
								onClick={() => setFilters((current) => ({ ...current, repositories: current.repositories.filter((item) => item !== repository) }))}
								shape="pill"
								size="xs"
								variant="secondary"
							>
								{repository.split("/")[1] ?? repository}
								<X aria-hidden="true" className="size-icon-xs text-muted-foreground" />
							</Button>
						))}
						{filters.hasPullRequest ? (
							<Button
								aria-label={t("inspector.workersRemoveFilter", { name: t("inspector.workersFilterHasPrChip") })}
								onClick={() => setFilters((current) => ({ ...current, hasPullRequest: false }))}
								shape="pill"
								size="xs"
								variant="secondary"
							>
								{t("inspector.workersFilterHasPrChip")}
								<X aria-hidden="true" className="size-icon-xs text-muted-foreground" />
							</Button>
						) : null}
						<Button onClick={() => setFilters((current) => ({ ...current, repositories: [], hasPullRequest: false }))} size="xs" variant="link">
							{t("inspector.workersClearFilters")}
						</Button>
						<span className="ml-auto text-xs tabular-nums text-passive">{t("inspector.workersShown", { shown: matching.length, total: children.length })}</span>
					</div>
				) : null}
				{body}
			</div>
			<ConfirmDialog
				busy={actions.kill.isPending}
				confirmLabel={t("inspector.workersKillConfirm")}
				description={killTarget && killTarget.prs.some(isOpenPr) ? t("inspector.workersKillBodyWithPr") : t("inspector.workersKillBody")}
				destructive
				initialFocus="cancel"
				onConfirm={confirmKill}
				onOpenChange={(open) => {
					if (!open) setKillTarget(null);
				}}
				open={killTarget !== null}
				title={t("inspector.workersKillTitle", { name: killTarget?.title ?? "" })}
			/>
		</InspectorSection>
	);
}

function WorkersToolbar({
	density,
	filters,
	onFilters,
	onSearchArrowDown,
	repositories,
	searchRef,
	sort,
}: {
	density: WorkerListDensity;
	filters: WorkerFilters;
	onFilters: (update: (current: WorkerFilters) => WorkerFilters) => void;
	onSearchArrowDown: () => void;
	repositories: string[];
	searchRef: RefObject<HTMLInputElement | null>;
	sort: WorkerSort;
}) {
	const { t } = useTranslation();
	const filterActive = filters.repositories.length > 0 || filters.hasPullRequest;
	return (
		<div className="flex items-center gap-1">
			<div className="relative min-w-0 flex-1">
				<Search aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 size-icon-sm -translate-y-1/2 text-muted-foreground" />
				<Input
					aria-label={t("inspector.workersSearchLabel")}
					className="h-control-md pl-7 pr-7"
					data-field="search"
					onChange={(event) => {
						const query = event.target.value;
						onFilters((current) => ({ ...current, query }));
					}}
					onKeyDown={(event) => {
						if (event.key === "Escape" && filters.query) {
							event.preventDefault();
							onFilters((current) => ({ ...current, query: "" }));
						}
						if (event.key === "ArrowDown") {
							event.preventDefault();
							onSearchArrowDown();
						}
					}}
					placeholder={t("inspector.workersSearchPlaceholder")}
					ref={searchRef}
					value={filters.query}
				/>
				{filters.query ? (
					<Button
						aria-label={t("inspector.workersClearSearch")}
						className="absolute right-0.5 top-1/2 -translate-y-1/2"
						onClick={() => {
							onFilters((current) => ({ ...current, query: "" }));
							searchRef.current?.focus();
						}}
						size="icon-xs"
						variant="quiet"
					>
						<X aria-hidden="true" className="size-icon-xs" />
					</Button>
				) : null}
			</div>
			<DropdownMenu>
				<Tooltip>
					<TooltipTrigger asChild>
						<DropdownMenuTrigger asChild>
							<Button aria-label={t("inspector.workersFilter")} data-active={filterActive ? "true" : undefined} size="icon-sm" variant="quiet">
								<ListFilter aria-hidden="true" className="size-icon-md" />
							</Button>
						</DropdownMenuTrigger>
					</TooltipTrigger>
					<TooltipContent>{t("inspector.workersFilter")}</TooltipContent>
				</Tooltip>
				<DropdownMenuContent align="end" className="w-56">
					{repositories.length > 0 ? (
						<>
							<DropdownMenuLabel>{t("inspector.workersFilterRepository")}</DropdownMenuLabel>
							{repositories.map((repository) => (
								<DropdownMenuCheckboxItem
									checked={filters.repositories.includes(repository)}
									key={repository}
									onCheckedChange={(checked) =>
										onFilters((current) => ({
											...current,
											repositories: checked ? [...current.repositories, repository] : current.repositories.filter((item) => item !== repository),
										}))
									}
									onSelect={(event) => event.preventDefault()}
								>
									{repository.split("/")[1] ?? repository}
								</DropdownMenuCheckboxItem>
							))}
							<DropdownMenuSeparator />
						</>
					) : null}
					<DropdownMenuCheckboxItem
						checked={filters.hasPullRequest}
						onCheckedChange={(checked) => onFilters((current) => ({ ...current, hasPullRequest: checked === true }))}
						onSelect={(event) => event.preventDefault()}
					>
						{t("inspector.workersFilterHasPr")}
					</DropdownMenuCheckboxItem>
				</DropdownMenuContent>
			</DropdownMenu>
			<DropdownMenu>
				<Tooltip>
					<TooltipTrigger asChild>
						<DropdownMenuTrigger asChild>
							<Button aria-label={t("inspector.workersView")} size="icon-sm" variant="quiet">
								<SlidersHorizontal aria-hidden="true" className="size-icon-md" />
							</Button>
						</DropdownMenuTrigger>
					</TooltipTrigger>
					<TooltipContent>{t("inspector.workersView")}</TooltipContent>
				</Tooltip>
				<DropdownMenuContent align="end" className="w-52">
					<DropdownMenuLabel>{t("inspector.workersSortLabel")}</DropdownMenuLabel>
					<DropdownMenuRadioGroup onValueChange={(value) => setWorkerListSort(value as WorkerSort)} value={sort}>
						<DropdownMenuRadioItem value="urgency">{t("inspector.workersSort.urgency")}</DropdownMenuRadioItem>
						<DropdownMenuRadioItem value="recent">{t("inspector.workersSort.recent")}</DropdownMenuRadioItem>
						<DropdownMenuRadioItem value="name">{t("inspector.workersSort.name")}</DropdownMenuRadioItem>
					</DropdownMenuRadioGroup>
					<DropdownMenuSeparator />
					<DropdownMenuLabel>{t("inspector.workersDensityLabel")}</DropdownMenuLabel>
					<DropdownMenuRadioGroup onValueChange={(value) => setWorkerListDensity(value as WorkerListDensity)} value={density}>
						<DropdownMenuRadioItem value="comfortable">{t("inspector.workersDensity.comfortable")}</DropdownMenuRadioItem>
						<DropdownMenuRadioItem value="compact">{t("inspector.workersDensity.compact")}</DropdownMenuRadioItem>
					</DropdownMenuRadioGroup>
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

function WorkerGlyphMark({ glyph }: { glyph: WorkerGlyph }) {
	switch (glyph) {
		case "working":
			return <SessionActivityGlyph state="working" />;
		case "input":
		case "attention":
		case "review":
		case "ready":
		case "merged":
			return <SessionMarkerIcon marker={glyph} />;
		case "capacity":
			return <Clock className="-mx-0.5 size-icon-xs text-muted-foreground" />;
		default:
			return <SessionActivityGlyph state="read" />;
	}
}

function CiMark({ ci }: { ci?: string }) {
	if (ci === "passing") return <Check aria-hidden="true" className="size-icon-xs text-status-ready" data-ci="passing" />;
	if (ci === "failing") return <X aria-hidden="true" className="size-icon-xs text-destructive" data-ci="failing" />;
	if (ci === "pending") return <CircleDashed aria-hidden="true" className="size-icon-xs text-muted-foreground" data-ci="pending" />;
	return null;
}

export function WorkerPrChip({ pr, showRepository, compact = false }: { pr: PullRequestFacts; showRepository: boolean; compact?: boolean }) {
	const { t } = useTranslation();
	const repository = prRepositoryFromUrl(pr.url) ?? "";
	const name = repository.split("/")[1] ?? repository;
	const done = pr.state === "merged" || pr.state === "closed";
	const StateIcon = pr.state === "merged" ? GitMerge : pr.state === "draft" ? GitPullRequestDraft : pr.state === "closed" ? GitPullRequestClosed : GitPullRequest;
	const ci = !done && (pr.ci === "passing" || pr.ci === "failing" || pr.ci === "pending") ? pr.ci : undefined;
	const label = t("inspector.workersPr", {
		repository: repository || t("pr.short"),
		number: pr.number,
		state: t(`pr.state.${pr.state}`, { defaultValue: pr.state }),
	});
	const fullLabel = ci ? `${label}, ${t(`inspector.workersCi.${ci}`)}` : label;
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<a
					aria-label={fullLabel}
					className={cn(
						"inline-flex h-5 shrink-0 items-center gap-1 rounded-sm bg-foreground/5 px-1.5 text-xs tabular-nums text-foreground hover:bg-foreground/10 focus-visible:outline-2 focus-visible:outline-ring",
						done && "opacity-60",
					)}
					data-pr-state={pr.state}
					href={pr.url}
					onClick={(event) => event.stopPropagation()}
					rel="noreferrer"
					tabIndex={-1}
					target="_blank"
				>
					<StateIcon aria-hidden="true" className={cn("size-icon-xs", pr.state === "merged" ? "text-status-merged" : "text-muted-foreground")} />
					{showRepository && !compact && name ? <span className="text-muted-foreground">{name}</span> : null}
					<span>#{pr.number}</span>
					<CiMark ci={ci} />
				</a>
			</TooltipTrigger>
			<TooltipContent>{fullLabel}</TooltipContent>
		</Tooltip>
	);
}

function WorkerRow({
	worker,
	active,
	composing,
	density,
	divider,
	draft,
	now,
	sending,
	showRepository,
	onCompose,
	onDraftChange,
	onFocus,
	onKill,
	onOpen,
	onSend,
}: {
	worker: ClassifiedWorker;
	active: boolean;
	composing: boolean;
	density: WorkerListDensity;
	divider: boolean;
	draft: string;
	now: number;
	sending: boolean;
	showRepository: boolean;
	onCompose: (on: boolean) => void;
	onDraftChange: (draft: string) => void;
	onFocus: () => void;
	onKill: () => void;
	onOpen: () => void;
	onSend: (draft: string) => void;
}) {
	const { t } = useTranslation();
	const copy = useCopyToClipboard();
	const [menuOpen, setMenuOpen] = useState(false);
	const { child, glyph, reason, group, since } = worker;
	const compact = density === "compact";
	const state = stateText(worker, t);
	const openPr = child.prs.find(isOpenPr);
	const chips = compact ? child.prs.filter(isOpenPr).slice(0, 1) : child.prs;
	const hidden = child.prs.length - chips.length;
	const time = elapsedText(since, now, t);
	const timeTitle = t(glyph === "capacity" ? "inspector.workersQueuedSince" : "inspector.workersLastActivity", {
		time: new Date(since).toLocaleString(),
	});
	const actionTab = active ? 0 : -1;
	return (
		<li
			className={cn("group/row relative hover:bg-foreground/[0.04]", divider && "border-t border-foreground/[0.06]", menuOpen && "bg-foreground/[0.04]")}
			data-testid="orchestrator-child-row"
			data-worker-group={group}
		>
			<Pressable
				aria-label={t("inspector.workersRowLabel", { name: child.title, state })}
				className={cn(
					"flex w-full min-w-0 gap-2 px-2.5 focus-visible:bg-foreground/[0.04] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
					compact ? "h-8 items-center" : "items-start py-2",
				)}
				data-worker-id={child.id}
				data-worker-row=""
				onClick={onOpen}
				onFocus={onFocus}
				onKeyDown={(event) => {
					if (event.metaKey || event.ctrlKey || event.altKey) return;
					if (event.key === "m" || event.key === "M") {
						event.preventDefault();
						onCompose(true);
					} else if (event.key === "." || (event.key === "F10" && event.shiftKey)) {
						event.preventDefault();
						setMenuOpen(true);
					} else if ((event.key === "o" || event.key === "O") && openPr) {
						event.preventDefault();
						window.open(openPr.url, "_blank", "noopener,noreferrer");
					}
				}}
				tabIndex={active ? 0 : -1}
			>
				<span className={cn("flex shrink-0 items-center", compact ? "" : "h-5")} data-worker-glyph={glyph}>
					<Tooltip>
						<TooltipTrigger asChild>
							<span className="inline-flex">
								<WorkerGlyphMark glyph={glyph} />
							</span>
						</TooltipTrigger>
						<TooltipContent>{state}</TooltipContent>
					</Tooltip>
				</span>
				<span className="flex min-w-0 flex-1 flex-col gap-1">
					<span className="flex min-w-0 items-center gap-1.5">
						<AgentAvatar className="size-icon-sm shrink-0" decorative provider={child.provider} />
						<span className={cn("min-w-0 truncate text-sm leading-5", group === "done" ? "text-muted-foreground" : "text-foreground")}>{child.title}</span>
						{compact && chips.length > 0 ? (
							<span className="ml-auto flex shrink-0 items-center gap-1 pl-1">
								{chips.map((pr) => (
									<WorkerPrChip compact key={pr.url || pr.number} pr={pr} showRepository={showRepository} />
								))}
								{hidden > 0 ? <span className="text-xs tabular-nums text-passive">+{hidden}</span> : null}
							</span>
						) : null}
					</span>
					{!compact && reason ? <span className="text-xs leading-4 text-muted-foreground">{state}</span> : null}
					{!compact && child.prs.length > 0 ? (
						<span className="flex flex-wrap gap-1">
							{child.prs.map((pr) => (
								<WorkerPrChip key={pr.url || pr.number} pr={pr} showRepository={showRepository} />
							))}
						</span>
					) : null}
				</span>
				<span className={cn("flex w-10 shrink-0 items-center justify-end", compact ? "" : "h-5")}>
					<Tooltip>
						<TooltipTrigger asChild>
							<span
								className={cn(
									"text-xs tabular-nums text-passive group-hover/row:invisible group-focus-within/row:invisible",
									menuOpen && "invisible",
								)}
							>
								{time}
							</span>
						</TooltipTrigger>
						<TooltipContent>{timeTitle}</TooltipContent>
					</Tooltip>
				</span>
			</Pressable>
			{/* One fixed action slot over the time, so the title never moves. */}
			<div
				className={cn(
					"absolute right-1.5 flex items-center gap-0.5 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100",
					compact ? "top-1/2 -translate-y-1/2" : "top-1.5",
					menuOpen && "opacity-100",
				)}
				data-worker-actions=""
			>
				{child.isTerminated ? null : (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={t("inspector.workersSendMessageTo", { name: child.title })} onClick={() => onCompose(true)} size="icon-xs" tabIndex={actionTab} variant="quiet">
								<MessageSquare aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("inspector.workersSendMessage")}</TooltipContent>
					</Tooltip>
				)}
				{openPr ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button asChild size="icon-xs" tabIndex={actionTab} variant="quiet">
								<a aria-label={t("inspector.openPR", { number: openPr.number })} href={openPr.url} rel="noreferrer" target="_blank">
									<ExternalLink aria-hidden="true" className="size-icon-sm" />
								</a>
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("inspector.openPR", { number: openPr.number })}</TooltipContent>
					</Tooltip>
				) : null}
				<DropdownMenu onOpenChange={setMenuOpen} open={menuOpen}>
					<DropdownMenuTrigger asChild>
						<Button aria-label={t("inspector.workersActions", { name: child.title })} size="icon-xs" tabIndex={actionTab} variant="quiet">
							<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-52">
						<DropdownMenuItem onSelect={onOpen}>
							{t("inspector.workersOpenSession")}
							<DropdownMenuShortcut>↵</DropdownMenuShortcut>
						</DropdownMenuItem>
						{child.isTerminated ? null : (
							<DropdownMenuItem onSelect={() => onCompose(true)}>
								{t("inspector.workersSendMessage")}
								<DropdownMenuShortcut>M</DropdownMenuShortcut>
							</DropdownMenuItem>
						)}
						{openPr ? (
							<DropdownMenuItem onSelect={() => window.open(openPr.url, "_blank", "noopener,noreferrer")}>
								{t("inspector.openPR", { number: openPr.number })}
								<DropdownMenuShortcut>O</DropdownMenuShortcut>
							</DropdownMenuItem>
						) : null}
						{child.branch ? <DropdownMenuItem onSelect={() => copy(child.branch)}>{t("inspector.workersCopyBranch")}</DropdownMenuItem> : null}
						{child.isTerminated ? null : (
							<>
								<DropdownMenuSeparator />
								<DropdownMenuItem onSelect={onKill} variant="destructive">
									{t("inspector.workersKill")}
								</DropdownMenuItem>
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			{composing ? (
				<form
					className="flex items-center gap-1 px-2.5 pb-2 pl-7"
					onSubmit={(event) => {
						event.preventDefault();
						if (!sending && draft.trim()) onSend(draft);
					}}
				>
					<Input
						aria-label={t("inspector.workersMessagePlaceholder", { name: child.title })}
						autoFocus
						className="h-control-md min-w-0 flex-1"
						data-field="compact"
						disabled={sending}
						onChange={(event) => onDraftChange(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								onCompose(false);
							}
						}}
						placeholder={t("inspector.workersMessagePlaceholder", { name: child.title })}
						value={draft}
					/>
					<Button aria-label={t("inspector.workersMessageSend")} disabled={sending || !draft.trim()} size="icon-sm" type="submit" variant="primary">
						<ArrowUp aria-hidden="true" className="size-icon-md" />
					</Button>
				</form>
			) : null}
		</li>
	);
}

