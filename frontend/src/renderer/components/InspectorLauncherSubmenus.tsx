import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedBrowserTab } from "../hooks/useBrowserView";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { isChangedWorkspaceFile, type WorkspaceFileSummary } from "../hooks/useSessionWorkspaceFiles";
import { browserTabLabel } from "../lib/browser-tab-label";
import { sessionPullRequestRows } from "../lib/pull-requests-list";
import type { PRState, WorkspaceSession } from "../types/workspace";
import { BrowserTabIcon } from "./BrowserPanel";
import { ChangedFileMark, WorkspacePathSegments } from "./ChangedFilesList";
import { ListSubmenu } from "./ListSubmenu";
import { prStateIcon } from "./PRPills";
import { DropdownMenuItem, DropdownMenuLabel } from "./ui/dropdown-menu";
import { WorkspaceEntryIcon } from "./WorkspaceEntryIcon";

type LauncherSubmenuProps = {
	onOpenChange: (open: boolean) => void;
	trigger: ReactNode;
	triggerTestId: string;
	onTriggerSelect: () => void;
};

// The row's icon colour rule outranks a plain utility.
const PR_STATE_ICON_CLASS: Record<PRState, string> = {
	open: "text-success!",
	draft: "text-passive!",
	merged: "text-status-merged!",
	closed: "text-error!",
};

const iconSlot = "inline-flex size-icon-sm shrink-0 items-center justify-center";
const trailingMeta = "shrink-0 whitespace-nowrap text-caption tabular-nums text-muted-foreground";

function useOpenedSnapshot<T>(live: T, onOpenChange: (open: boolean) => void): [T, (open: boolean) => void] {
	const [opened, setOpened] = useState<{ value: T }>();
	return [opened ? opened.value : live, (open) => {
		setOpened(open ? { value: live } : undefined);
		onOpenChange(open);
	}];
}

export function PullRequestsSubmenu({ onOpen, onOpenChange, prs, session, ...trigger }: LauncherSubmenuProps & {
	prs: readonly SessionPRSummary[];
	session: WorkspaceSession;
	onOpen: (url: string) => void;
}) {
	const { t } = useTranslation();
	const live = useMemo(() => sessionPullRequestRows(session, prs), [prs, session]);
	const [rows, snapshot] = useOpenedSnapshot(live, onOpenChange);
	const stateLabel: Record<PRState, string> = {
		open: t("pullRequests.tab.open"),
		draft: t("pullRequests.tab.draft"),
		merged: t("pullRequests.tab.merged"),
		closed: t("pullRequests.tab.closed"),
	};
	return (
		<ListSubmenu onOpenChange={snapshot} testId="inspector-pull-requests-menu" {...trigger}>
			{rows.map((row) => {
				const Icon = prStateIcon[row.pr.state].icon;
				return (
					<DropdownMenuItem data-pull-request-row={row.key} key={row.key} onSelect={() => onOpen(row.pr.url)} textValue={row.title}>
						<span className={iconSlot}>
							<Icon aria-hidden="true" className={PR_STATE_ICON_CLASS[row.pr.state]} data-pr-state={row.pr.state} />
						</span>
						<span className="sr-only">{stateLabel[row.pr.state]}</span>
						<span className="min-w-0 flex-1 truncate">{row.title}</span>
						<span className={trailingMeta}>{t("pr.others.short", { number: row.pr.number })}</span>
					</DropdownMenuItem>
				);
			})}
		</ListSubmenu>
	);
}

export function ChangedFilesSubmenu({ files: allFiles, onOpen, onOpenChange, ...trigger }: LauncherSubmenuProps & {
	files: readonly WorkspaceFileSummary[] | undefined;
	onOpen: (path: string) => void;
}) {
	const { t } = useTranslation();
	const [query, setQuery] = useState("");
	const live = useMemo(() => (allFiles ?? []).filter(isChangedWorkspaceFile).sort((a, b) => a.path.localeCompare(b.path)), [allFiles]);
	const [files, snapshot] = useOpenedSnapshot(live, onOpenChange);
	const needle = query.trim().toLowerCase();
	const shown = needle ? files.filter((file) => file.path.toLowerCase().includes(needle)) : files;
	return (
		<ListSubmenu
			empty={shown.length === 0 && needle ? t("files.explorer.noFilterMatches") : undefined}
			onOpenChange={(open) => {
				snapshot(open);
				if (!open) setQuery("");
			}}
			search={{ label: t("files.explorer.filter"), query, setQuery }}
			testId="inspector-files-menu"
			{...trigger}
		>
			{shown.map((file) => (
				<DropdownMenuItem
					data-changed-file={file.path}
					key={file.path}
					onSelect={() => onOpen(file.path)}
					textValue={file.path}
					title={file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
				>
					<span className={iconSlot}>
						<WorkspaceEntryIcon kind="file" name={file.path.slice(file.path.lastIndexOf("/") + 1)} />
					</span>
					<span className="flex min-w-0 flex-1">
						<WorkspacePathSegments path={file.path} />
					</span>
					<ChangedFileMark status={file.status} />
				</DropdownMenuItem>
			))}
		</ListSubmenu>
	);
}

export function ClosedBrowserTabsSubmenu({ onOpenChange, onReopen, tabs: liveTabs, ...trigger }: LauncherSubmenuProps & {
	tabs: readonly ClosedBrowserTab[];
	onReopen: (tab: ClosedBrowserTab) => void;
}) {
	const { t } = useTranslation();
	const [tabs, snapshot] = useOpenedSnapshot(liveTabs, onOpenChange);
	return (
		<ListSubmenu onOpenChange={snapshot} testId="inspector-browser-menu" {...trigger}>
			<DropdownMenuLabel>{t("browser.reopenClosedTab")}</DropdownMenuLabel>
			{tabs.map((tab) => {
				const label = browserTabLabel(tab.title, tab.url).title;
				return (
					<DropdownMenuItem data-closed-browser-tab={tab.id} key={tab.id} onSelect={() => onReopen(tab)} textValue={label}>
						<span className={iconSlot}>
							<BrowserTabIcon favicon={tab.favicon} />
						</span>
						<span className="min-w-0 flex-1 truncate">{label}</span>
					</DropdownMenuItem>
				);
			})}
		</ListSubmenu>
	);
}
