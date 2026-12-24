import { useTranslation } from "react-i18next";
import { ArrowUp, ExternalLink, ListFilter, MessageSquare, MoreHorizontal, SlidersHorizontal, X } from "@/components/app-icons";
import type { OrchestratorChildView } from "../hooks/useOrchestratorChildren";
import { cn } from "../lib/utils";
import type { WorkerFilters, WorkerSort } from "../lib/worker-groups";
import type { WorkerListDensity } from "../lib/worker-list-options";
import { useCopyToClipboard } from "./SessionContextMenuItems";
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
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

type FiltersUpdate = (update: (current: WorkerFilters) => WorkerFilters) => void;

const isOpenPr = (pr: OrchestratorChildView["prs"][number]) => pr.state === "open" || pr.state === "draft";

/** The Filter button of a list of worker sessions: by repository, and to those with a pull request. */
export function WorkerFilterMenu({ filters, onFilters, repositories }: { filters: WorkerFilters; onFilters: FiltersUpdate; repositories: readonly string[] }) {
	const { t } = useTranslation();
	const filterActive = filters.repositories.length > 0 || filters.hasPullRequest;
	return (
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
	);
}

/** The View button of a list of worker sessions: its order, and its density where the list has one. */
export function WorkerViewMenu({
	density,
	sort,
	sortLabel,
	onDensity,
	onSort,
}: {
	density?: WorkerListDensity;
	sort: WorkerSort;
	sortLabel: string;
	onDensity?: (density: WorkerListDensity) => void;
	onSort: (sort: WorkerSort) => void;
}) {
	const { t } = useTranslation();
	return (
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
				<DropdownMenuLabel>{sortLabel}</DropdownMenuLabel>
				<DropdownMenuRadioGroup onValueChange={(value) => onSort(value as WorkerSort)} value={sort}>
					<DropdownMenuRadioItem value="urgency">{t("inspector.workersSort.urgency")}</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="recent">{t("inspector.workersSort.recent")}</DropdownMenuRadioItem>
					<DropdownMenuRadioItem value="name">{t("inspector.workersSort.name")}</DropdownMenuRadioItem>
				</DropdownMenuRadioGroup>
				{onDensity ? (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuLabel>{t("inspector.workersDensityLabel")}</DropdownMenuLabel>
						<DropdownMenuRadioGroup onValueChange={(value) => onDensity(value as WorkerListDensity)} value={density}>
							<DropdownMenuRadioItem value="comfortable">{t("inspector.workersDensity.comfortable")}</DropdownMenuRadioItem>
							<DropdownMenuRadioItem value="compact">{t("inspector.workersDensity.compact")}</DropdownMenuRadioItem>
						</DropdownMenuRadioGroup>
					</>
				) : null}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

/** One removable pill for each filter in force. */
export function WorkerFilterChips({ filters, onFilters }: { filters: WorkerFilters; onFilters: FiltersUpdate }) {
	const { t } = useTranslation();
	return (
		<>
			{filters.repositories.map((repository) => (
				<Button
					aria-label={t("inspector.workersRemoveFilter", { name: repository })}
					key={repository}
					onClick={() => onFilters((current) => ({ ...current, repositories: current.repositories.filter((item) => item !== repository) }))}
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
					onClick={() => onFilters((current) => ({ ...current, hasPullRequest: false }))}
					shape="pill"
					size="xs"
					variant="secondary"
				>
					{t("inspector.workersFilterHasPrChip")}
					<X aria-hidden="true" className="size-icon-xs text-muted-foreground" />
				</Button>
			) : null}
		</>
	);
}

/** The filters in force, each removable, with how many rows they leave. Draws nothing without a filter. */
export function WorkerFilterPills({ filters, onFilters, shown, total }: { filters: WorkerFilters; onFilters: FiltersUpdate; shown: number; total: number }) {
	const { t } = useTranslation();
	if (filters.repositories.length === 0 && !filters.hasPullRequest) return null;
	return (
		<div className="flex flex-wrap items-center gap-1">
			<WorkerFilterChips filters={filters} onFilters={onFilters} />
			<Button onClick={() => onFilters((current) => ({ ...current, repositories: [], hasPullRequest: false }))} size="xs" variant="link">
				{t("inspector.workersClearFilters")}
			</Button>
			<span className="ml-auto text-xs tabular-nums text-passive">{t("inspector.workersShown", { shown, total })}</span>
		</div>
	);
}

/** A worker row's actions: message it, open its pull request, and a menu with Copy branch and Kill. */
export function WorkerRowActions({
	child,
	className,
	killLabel,
	menuOpen,
	tabIndex,
	onCompose,
	onKill,
	onMenuOpenChange,
	onOpen,
}: {
	child: OrchestratorChildView;
	className?: string;
	killLabel?: string;
	menuOpen: boolean;
	tabIndex: number;
	onCompose: () => void;
	onKill: () => void;
	onMenuOpenChange: (open: boolean) => void;
	onOpen: () => void;
}) {
	const { t } = useTranslation();
	const copy = useCopyToClipboard();
	const openPr = child.prs.find(isOpenPr);
	return (
		<div className={cn("absolute right-1.5 flex items-center gap-0.5", className)} data-worker-actions="">
			{child.isTerminated ? null : (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button aria-label={t("inspector.workersSendMessageTo", { name: child.title })} onClick={onCompose} size="icon-xs" tabIndex={tabIndex} variant="quiet">
							<MessageSquare aria-hidden="true" className="size-icon-sm" />
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t("inspector.workersSendMessage")}</TooltipContent>
				</Tooltip>
			)}
			{openPr ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button asChild size="icon-xs" tabIndex={tabIndex} variant="quiet">
							<a aria-label={t("inspector.openPR", { number: openPr.number })} href={openPr.url} rel="noreferrer" target="_blank">
								<ExternalLink aria-hidden="true" className="size-icon-sm" />
							</a>
						</Button>
					</TooltipTrigger>
					<TooltipContent>{t("inspector.openPR", { number: openPr.number })}</TooltipContent>
				</Tooltip>
			) : null}
			<DropdownMenu onOpenChange={onMenuOpenChange} open={menuOpen}>
				<DropdownMenuTrigger asChild>
					<Button aria-label={t("inspector.workersActions", { name: child.title })} size="icon-xs" tabIndex={tabIndex} variant="quiet">
						<MoreHorizontal aria-hidden="true" className="size-icon-sm" />
					</Button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-52">
					<DropdownMenuItem onSelect={onOpen}>
						{t("inspector.workersOpenSession")}
						<DropdownMenuShortcut>↵</DropdownMenuShortcut>
					</DropdownMenuItem>
					{child.isTerminated ? null : (
						<DropdownMenuItem onSelect={onCompose}>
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
							<DropdownMenuItem onSelect={onKill} variant={killLabel ? undefined : "destructive"}>
								{killLabel ?? t("inspector.workersKill")}
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</div>
	);
}

/** The one-line message box that opens under a worker row. */
export function WorkerMessageForm({
	child,
	className,
	draft,
	sending,
	onClose,
	onDraftChange,
	onSend,
}: {
	child: OrchestratorChildView;
	className?: string;
	draft: string;
	sending: boolean;
	onClose: () => void;
	onDraftChange: (draft: string) => void;
	onSend: (draft: string) => void;
}) {
	const { t } = useTranslation();
	return (
		<form
			className={cn("flex items-center gap-1 pb-2", className)}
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
						onClose();
					}
				}}
				placeholder={t("inspector.workersMessagePlaceholder", { name: child.title })}
				value={draft}
			/>
			<Button aria-label={t("inspector.workersMessageSend")} disabled={sending || !draft.trim()} size="icon-sm" type="submit" variant="primary">
				<ArrowUp aria-hidden="true" className="size-icon-md" />
			</Button>
		</form>
	);
}
