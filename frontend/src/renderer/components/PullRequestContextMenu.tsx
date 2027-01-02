import { useEffect, useMemo, useState, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCloudPRAccess } from "../hooks/useCloudPRDetails";
import { pullRequestPreviewQueryOptions } from "../hooks/usePullRequestPreview";
import { useSessionScmSummary, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { usePointerRest } from "../hooks/usePointerRest";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { aoBridge } from "../lib/bridge";
import { holdCards } from "../lib/card-hold";
import { sessionUiKey } from "../lib/hosts";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { detectProviderFromUrl, prCanMerge, prHasNoChecks, prMergeQueueEntry, prMergeRoute, prSummaryBlockReason, samePRUrl, sessionPRDisplaySummaries } from "../lib/pr-display";
import { openPR } from "../lib/pr-tabs";
import { queryClient } from "../lib/query-client";
import { focusShownSessionPane } from "../lib/session-pane-target";
import { isArchivedSession } from "../lib/standalone-archive";
import { useUiStore } from "../stores/ui-store";
import { isOrchestratorSession, type PullRequestFacts, type WorkspaceSession } from "../types/workspace";
import { ConfirmDialog } from "./ConfirmDialog";
import { blockedSentence, prMergeMethod, usePRMerge, usePRMergeAccess, usePRStateChange } from "./PRActions";
import { useCopyToClipboard } from "./SessionContextMenuItems";
import { MenuEntries, type MenuEntry } from "./menu-model";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import { swallowClickAfter, useCloseWhenFrameFocused } from "./ui/menu-focus";

// The menu opens on its final rows; a slow machine still gets the rows that need no answer.
const LOOKUP_LIMIT_MS = 400;

type Place = {
	/** The pull request's own address. */
	url: string;
	/** What Copy link copies, when the place links to a page or comment in the pull request. */
	copyUrl?: string;
	/** What a click on the place does; without one, Open shows the pull request in its session. */
	onOpen?: () => void;
	/** The session this place belongs to. Its own pull requests offer no Go to session. */
	session?: WorkspaceSession;
	sessionId?: string;
	hostId?: string;
	/** The session the place opens, when several hold the pull request. */
	ownerId?: string;
};

const stop = (event: SyntheticEvent) => event.stopPropagation();

type Actions = { entries: MenuEntry[]; last: MenuEntry[]; loading: boolean };
const NO_ACTIONS: Actions = { entries: [], last: [], loading: false };

/** The one right-click menu of a pull request, wherever it shows. Nothing is looked up until the pointer or focus arrives. */
export function PullRequestContextMenu({ children, ...place }: Place & { children: ReactNode }) {
	const [armed, setArmed] = useState(false);
	const [loading, setLoading] = useState(true);
	const [pending, setPending] = useState<{ target: HTMLElement; clientX: number; clientY: number } | null>(null);
	const rest = usePointerRest();
	const arm = () => setArmed(true);
	const [open, setOpen] = useState(false);
	useCloseWhenFrameFocused(open, () => setOpen(false));
	useEffect(() => (open ? holdCards() : undefined), [open]);
	useEffect(() => {
		if (!pending) return;
		const show = () => {
			setPending(null);
			setLoading(false);
			const { target, clientX, clientY } = pending;
			target.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX, clientY, button: 2 }));
		};
		if (!loading) {
			show();
			return;
		}
		const timer = window.setTimeout(show, LOOKUP_LIMIT_MS);
		const controller = new window.AbortController();
		for (const type of ["pointerdown", "keydown", "scroll", "blur"]) {
			window.addEventListener(type, () => setPending(null), { capture: true, signal: controller.signal });
		}
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [loading, pending]);
	if (!place.url) return children;
	return (
		// Not modal, like DropdownMenu: a modal menu restyles the whole page as it closes, before the new state shows.
		<ContextMenu modal={false} onOpenChange={setOpen} open={open}>
			<ContextMenuTrigger
				asChild
				onContextMenu={(event: MouseEvent<HTMLElement>) => {
					if (armed && !loading) return;
					event.preventDefault();
					event.stopPropagation();
					arm();
					setPending({ target: event.target as HTMLElement, clientX: event.clientX, clientY: event.clientY });
				}}
				onFocus={arm}
				onPointerEnter={() => rest.start(arm)}
				onPointerLeave={rest.stop}
			>
				{children}
			</ContextMenuTrigger>
			{/* Portals bubble React events up the tree, and the place may sit in a row that acts on them. */}
			{armed ? <span className="contents" onClick={stop} onKeyDown={stop} onPointerDown={stop}><PullRequestMenu {...place} onLoading={setLoading} /></span> : null}
		</ContextMenu>
	);
}

function usePullRequestSession({ url, session, sessionId, hostId, ownerId }: Place): WorkspaceSession | undefined {
	const workspaces = useWorkspaceQuery({ enabled: false }).data;
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: false }).data;
	return useMemo(() => {
		if (session) return session;
		const owners = [...(workspaces ?? []), ...remoteWorkspaces]
			.flatMap((workspace) => workspace.sessions)
			.filter((candidate) => candidate.prs?.some((pr) => samePRUrl(pr.url, url)));
		const active = (candidate: WorkspaceSession) => !isOrchestratorSession(candidate) && !isArchivedSession(candidate);
		const here = owners.filter((candidate) => (candidate.hostId ?? "") === (hostId ?? ""));
		return here.find((candidate) => candidate.id === (ownerId ?? sessionId))
			?? here.find(active)
			?? owners.find(active)
			?? owners[0];
	}, [hostId, ownerId, remoteWorkspaces, session, sessionId, url, workspaces]);
}

function PullRequestMenu({ onLoading, ...place }: Place & { onLoading: (loading: boolean) => void }) {
	const { t } = useTranslation();
	const copy = useCopyToClipboard();
	const navigateToSession = useNavigateToSession();
	const { url, onOpen } = place;
	const session = usePullRequestSession(place);
	const writes = useCloudPRAccess(session).writes;
	const summaries = useSessionScmSummary(session?.id, Boolean(session), session?.cloud?.orgId, session?.autoInjectCI, session?.hostId);
	const preview = useQuery({ ...pullRequestPreviewQueryOptions(url), enabled: false }, queryClient);
	const pr = session && summaries.data ? sessionPRDisplaySummaries(session, summaries.data.prs).find((item) => samePRUrl(item.url, url) || samePRUrl(item.htmlUrl, url)) : undefined;
	const facts = session?.prs.find((item) => samePRUrl(item.url, url));
	const [actions, setActions] = useState<Actions>(NO_ACTIONS);
	const shown = pr?.headSha !== undefined && writes ? pr : undefined;
	const reading = summaries.isLoading || (shown ? actions === NO_ACTIONS || actions.loading : false);
	useEffect(() => onLoading(reading), [onLoading, reading]);

	const pageUrl = place.copyUrl ?? (pr?.htmlUrl || url);
	// Without a head this is only the session's own facts, whose branch may be another pull request's.
	const branch = ((pr?.headSha ? pr.sourceBranch : undefined) ?? preview.data?.sourceBranch)?.trim();
	const number = pr?.number ?? facts?.number ?? preview.data?.number ?? Number(/\/(?:pull|merge_requests)\/(\d+)/.exec(url)?.[1]);
	const provider = pr?.provider ?? detectProviderFromUrl(url);
	const showSession = () => {
		if (session && !focusShownSessionPane(session)) navigateToSession(session.workspaceId, session.id, session.hostId);
	};
	const elsewhere = session && !(session.id === (place.session?.id ?? place.sessionId) && (session.hostId ?? "") === (place.session?.hostId ?? place.hostId ?? ""));
	const entries: MenuEntry[] = [
		{ kind: "item", id: "pr-open", label: t("command.open"), accelerator: "o", onSelect: onOpen ?? (() => {
			if (!session) {
				void aoBridge.app.openExternal(url).catch(() => undefined);
				return;
			}
			showSession();
			openPR(sessionUiKey(session.id, session.hostId), url);
		}) },
		{ kind: "item", id: "pr-open-provider", label: provider === "gitlab" ? t("inspector.review.openOnGitLab") : t("pr.merge.openOnGitHub"), accelerator: "g", onSelect: () => void aoBridge.app.openExternal(pr?.htmlUrl || url).catch(() => undefined) },
	];
	if (elsewhere) entries.push({ kind: "item", id: "pr-session", label: t("command.goToSession"), accelerator: "s", onSelect: showSession });
	entries.push(
		{ kind: "separator", id: "pr-actions-sep" },
		...actions.entries,
		{ kind: "separator", id: "pr-copy-sep" },
		{ kind: "item", id: "pr-copy-link", label: t("pr.comments.copyLink"), accelerator: "c", onSelect: () => copy(pageUrl) },
	);
	if (number) entries.push({ kind: "item", id: "pr-copy-number", label: t("pr.actions.copyNumber"), accelerator: "n", onSelect: () => copy(`#${number}`) });
	if (branch) entries.push({ kind: "item", id: "pr-copy-branch", label: t("command.copyBranch"), accelerator: "b", onSelect: () => copy(branch) });
	entries.push({ kind: "separator", id: "pr-close-sep" }, ...actions.last);
	return (
		<>
			{shown && session ? <PullRequestActions facts={facts} onActions={setActions} pr={shown} session={session} /> : null}
			<ContextMenuContent className="min-w-40" onPointerDownOutside={swallowClickAfter}>
				<OpenedEntries entries={entries} />
			</ContextMenuContent>
		</>
	);
}

/** An open menu keeps the rows it opened with. */
function OpenedEntries({ entries }: { entries: MenuEntry[] }) {
	const [opened] = useState(entries);
	return <MenuEntries entries={opened} />;
}

/**
 * The pull request's next step as one row: Merge when it is ready (on a base with a merge queue that joins the queue),
 * Bypass and merge when it is blocked and GitHub lets this account bypass the branch's rules (after a confirmation),
 * else a greyed Merge; Ready for review on a draft, Reopen when closed. Close sits at the end and confirms too. A
 * queued PR is on its way and a stacked layer merges with its stack from the PR tab, so neither shows Merge.
 */
function PullRequestActions({ facts, onActions, pr, session }: {
	facts?: PullRequestFacts;
	onActions: (actions: Actions) => void;
	pr: SessionPRSummary;
	session: WorkspaceSession;
}) {
	const { t } = useTranslation();
	const { cloud, hostId, id: sessionId } = session;
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [confirm, setConfirm] = useState<{ kind: "admin"; expectedHeadSha: string } | { kind: "close" } | null>(null);
	const closeConfirm = () => setConfirm(null);
	const confirming = confirm !== null;
	useEffect(() => (confirming ? holdCards() : undefined), [confirming]);
	const merge = usePRMerge(pr, sessionId, hostId, closeConfirm, cloud);
	const { change } = usePRStateChange(pr, sessionId, hostId, closeConfirm, cloud);
	const busy = merge.isPending;
	const mergeable = pr.state === "open" && facts?.stackParent === undefined && !prMergeQueueEntry(pr) && (!cloud || prMergeRoute(pr) === "ao");
	const canMerge = mergeable && prCanMerge(pr, { noChecks: prHasNoChecks(pr) }) && Boolean(pr.url && pr.headSha);
	const blockReason = mergeable && !canMerge ? prSummaryBlockReason(pr) : undefined;
	// Asked only for a blocked GitHub PR. Bypassing skips checks and reviews, not conflicts.
	const { canBypass, loading } = usePRMergeAccess(pr, hostId, !cloud && mergeable && !canMerge && blockReason !== "conflict" && pr.provider === "github" && Boolean(pr.headSha));
	// The promise reports a failure even after the card that held the menu is gone.
	const { mutateAsync: mergeNow, reset: resetMerge } = merge;
	const { mutateAsync: changeState, reset: resetChange } = change;
	const expectedHeadSha = pr.headSha;
	const closable = pr.state === "open" || pr.state === "draft";
	const method = { repo: pr.repo, url: pr.url };
	const actions = useMemo<Actions>(() => {
		const toastError = (title: string) => (error: unknown) => showGlobalToast(title, error instanceof Error ? error.message : undefined, "error");
		const stateChange = (action: "ready" | "reopen") => () => void changeState(action).catch(toastError(t(`pr.state.failed.${action}`, { number: pr.number })));
		const entries: MenuEntry[] = [];
		const blocked = t(blockedSentence[blockReason ?? "provider"]);
		if (mergeable && canMerge) entries.push({ kind: "item", id: "pr-merge", label: t("pr.merge.action"), accelerator: "m", disabled: busy, onSelect: () => void mergeNow({ method: prMergeMethod(method), expectedHeadSha }).catch(toastError(t("pr.merge.failed", { number: pr.number }))) });
		// No letter: bypassing the rules is never one key away.
		else if (mergeable && canBypass) entries.push({ kind: "item", id: "pr-merge-anyway", label: t("pr.merge.admin"), title: blocked, disabled: busy, onSelect: () => { resetMerge(); setConfirm({ kind: "admin", expectedHeadSha }); } });
		else if (mergeable) entries.push({ kind: "item", id: "pr-merge", label: t("pr.merge.action"), accelerator: "m", disabled: true, title: blocked });
		if (pr.state === "draft") entries.push({ kind: "item", id: "pr-ready", label: t("pr.state.action.ready"), accelerator: "r", onSelect: stateChange("ready") });
		if (pr.state === "closed") entries.push({ kind: "item", id: "pr-reopen", label: t("pr.state.action.reopen"), accelerator: "r", onSelect: stateChange("reopen") });
		const last: MenuEntry[] = closable ? [{ kind: "item", id: "pr-close", label: t("pr.actions.close"), destructive: true, onSelect: () => { resetChange(); setConfirm({ kind: "close" }); } }] : [];
		return { entries, last, loading };
		// eslint-disable-next-line react-hooks/exhaustive-deps -- `method` is a new object each render; its parts are listed
	}, [blockReason, busy, canBypass, canMerge, changeState, closable, expectedHeadSha, loading, mergeNow, mergeable, pr.number, pr.repo, pr.state, pr.url, resetChange, resetMerge, showGlobalToast, t]);
	useEffect(() => onActions(actions), [actions, onActions]);
	useEffect(() => () => onActions(NO_ACTIONS), [onActions]);
	return (
		<>
			<ConfirmDialog
				busy={merge.isPending}
				confirmLabel={t("pr.merge.adminConfirm")}
				description={t("pr.merge.adminConfirmDescription", { number: pr.number })}
				destructive
				error={confirm?.kind === "admin" && merge.error instanceof Error ? merge.error.message : null}
				initialFocus="cancel"
				onConfirm={() => {
					if (confirm?.kind === "admin") merge.mutate({ method: prMergeMethod(pr), expectedHeadSha: confirm.expectedHeadSha, admin: true });
				}}
				onOpenChange={(next) => { if (!next) { setConfirm(null); resetMerge(); } }}
				open={confirm?.kind === "admin"}
				title={t("pr.merge.adminConfirmTitle", { number: pr.number })}
			/>
			<ConfirmDialog
				busy={change.isPending && change.variables === "close"}
				confirmLabel={t("pr.actions.close")}
				description={t("pr.state.confirmCloseDescription", { number: pr.number })}
				destructive
				error={confirm?.kind === "close" && change.error instanceof Error ? change.error.message : null}
				onConfirm={() => change.mutate("close")}
				onOpenChange={(next) => { if (!next) { setConfirm(null); resetChange(); } }}
				open={confirm?.kind === "close"}
				title={t("pr.state.confirmCloseTitle", { number: pr.number })}
			/>
		</>
	);
}
