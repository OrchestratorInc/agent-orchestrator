import { apiErrorException } from "../lib/api-error-exception";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { InspectorSection } from "@aoagents/product-ui";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
	ArrowUpFromLine,
	ChevronDown,
	ChevronRight,
	GitBranch,
	GitCommitHorizontal,
	GitPullRequest,
	GitPullRequestDraft,
	Pencil,
} from "@/components/app-icons";
import { useCloudBranchFacts } from "../hooks/useCloudBranchFacts";
import { sessionWorkspaceFilesQueryOptions, type WorkspaceFileSummary } from "../hooks/useSessionWorkspaceFiles";
import { clientForSessionHost } from "../lib/host-clients";
import { sessionUiKey } from "../lib/hosts";
import { sessionBranchPresentation } from "../lib/session-branch";
import { BranchNamingLabel } from "./BranchNamingLabel";
import { branchPushNote, branchRemoteAhead, SessionIssueLine, syncRemoteMessage } from "./SessionBranchSummary";
import { useSessionIssueLink } from "../hooks/useSessionIssueLink";
import { usesPreviewWorkspaceData as usePreviewData } from "../lib/preview-mode";
import { useSessionGitActionStore, type SessionGitActionKind } from "../stores/session-git-action-store";
import { type SessionBranchState, type WorkspaceSession, sessionWorkspaceReady } from "../types/workspace";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";

const PENDING_MAX_MS = 10 * 60_000;
// After the session goes idle, how long to wait for the result to show up.
// A new PR reaches the session through SCM discovery, which lags the push.
const SETTLE_MS: Record<SessionGitActionKind, number> = {
	createPR: 60_000,
	createDraftPR: 60_000,
	commit: 10_000,
	commitPush: 15_000,
	push: 15_000,
	syncRemote: 20_000,
	// Only the PR view offers these; one started there can still be pending here.
	updateBase: 20_000,
	resolveConflicts: 30_000,
};

type GitFacts = {
	loaded: boolean;
	uncommitted: WorkspaceFileSummary[];
	committed: WorkspaceFileSummary[];
	/** The daemon's commit and push facts; undefined until it has observed the branch. */
	branch?: SessionBranchState;
	base?: string;
};

type GitActionPlan = { primary: SessionGitActionKind; menu: SessionGitActionKind[] };

/*
 * The branch summary as it was before the PR view: git rows above a list of
 * PR cards. The inspector shows it while the PR view preview (Developer mode)
 * is off. Delete this file with the prView flag.
 */

export function ClassicSessionBranchSummary({
	hostId,
	merged = false,
	onOpenFiles,
	openPRNumber,
	pullRequests,
	session,
	title,
}: {
	hostId?: string;
	merged?: boolean;
	onOpenFiles: () => void;
	/** The open or draft PR that new commits would update. */
	openPRNumber?: number;
	pullRequests: ReactNode;
	session: WorkspaceSession;
	title: string;
}) {
	const { t } = useTranslation();
	const issue = useSessionIssueLink(session, hostId);
	const key = sessionUiKey(session.id, hostId);
	const pending = useSessionGitActionStore((state) => state.pending[key]);
	const startPending = useSessionGitActionStore((state) => state.start);
	const updatePending = useSessionGitActionStore((state) => state.update);
	const clearPending = useSessionGitActionStore((state) => state.clear);
	// Orchestrators coordinate workers rather than shipping a branch of their
	// own. An imported chat has no branch until it is opened. A Cloud worker's
	// work comes from its worker's review summary, not this computer.
	const showGit = session.kind !== "orchestrator" && !session.needsResume;
	const localGit = showGit && !session.cloud;
	// No worktree yet means a guaranteed 404; read it once the start publishes one.
	const manifest = useQuery({ ...sessionWorkspaceFilesQueryOptions(session.id, undefined, hostId), enabled: localGit && sessionWorkspaceReady(session) });
	const cloudFacts = useCloudBranchFacts(session, showGit && Boolean(session.cloud));

	const sections = manifest.data?.sections;
	const facts: GitFacts = cloudFacts ? {
		loaded: cloudFacts.loaded,
		uncommitted: cloudFacts.uncommitted,
		committed: cloudFacts.committed,
		base: displayBaseRef(cloudFacts.baseRef),
	} : {
		loaded: manifest.data !== undefined,
		uncommitted: sections ? uniqueByPath([...sections.staged, ...sections.unstaged, ...sections.untracked]) : [],
		committed: sections?.committed ?? [],
		branch: session.branchState,
		// head_fallback compares against HEAD because the base is unknown.
		base: manifest.data?.compareMode === "head_fallback" ? undefined : displayBaseRef(manifest.data?.compareBaseRef),
	};
	// A Cloud branch has no push facts to plan a git step from; its rows only report the work.
	const plan = cloudFacts ? null : gitActionPlan(facts, openPRNumber, merged);

	const send = useMutation({
		mutationFn: async (kind: SessionGitActionKind) => {
			if (usePreviewData) return;
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
				params: { path: { sessionId: session.id } },
				body: { message: gitActionMessage(kind, facts.base, openPRNumber, facts.branch?.remoteBranch) },
			});
			if (error) throw apiErrorException(error, t("inspector.git.actionFailed"));
		},
		onMutate: (kind) => startPending(key, kind),
		onError: () => clearPending(key),
	});

	const done = pending ? gitActionDone(pending.kind, facts, openPRNumber) : false;
	const activityState = session.activity?.state;
	useEffect(() => {
		if (!pending) return;
		if (done) {
			clearPending(key);
			return;
		}
		if (activityState === "active") {
			if (!pending.sawActive || pending.idleSince) updatePending(key, { sawActive: true, idleSince: undefined });
		} else if (pending.sawActive && !pending.idleSince) {
			updatePending(key, { idleSince: Date.now() });
		}
	}, [activityState, clearPending, done, key, pending, updatePending]);
	useEffect(() => {
		if (!pending) return;
		const deadline = Math.min(
			pending.startedAt + PENDING_MAX_MS,
			pending.idleSince ? pending.idleSince + SETTLE_MS[pending.kind] : Number.POSITIVE_INFINITY,
		);
		const timer = setTimeout(() => clearPending(key), Math.max(0, deadline - Date.now()));
		return () => clearTimeout(timer);
	}, [clearPending, key, pending]);

	const cards = pullRequests ? <div className="flex flex-col gap-2 pb-3 last:pb-0">{pullRequests}</div> : null;
	if (!showGit) return issue || cards ? <InspectorSection surface={false} title={title}>
		{issue ? <section aria-label={t("inspector.branch")} data-testid="inspector-branch"><SessionIssueLine issue={issue} /></section> : null}
		{cards}
	</InspectorSection> : null;

	const commitsRow = commitsRowView(facts, t);
	const hasWork = facts.uncommitted.length > 0 || commitsRow !== null;
	const { branch, naming } = sessionBranchPresentation(session);
	if (!issue && !branch && !naming && !pullRequests && !hasWork) return null;

	const sendError = send.error instanceof Error ? send.error.message : null;
	let action: ReactNode = null;
	if (pending) {
		action = (
			<Button loading loadingLabel={pendingLabel(pending.kind, t)} className="w-full" size="sm" type="button" variant="secondary">
				{plan ? primaryLabel(plan.primary, facts, openPRNumber, t) : pendingLabel(pending.kind, t)}
			</Button>
		);
	} else if (plan) {
		action = (
			<GitActionButton
				menu={plan.menu.map((kind) => ({ kind, label: menuLabel(kind, t) }))}
				onRun={(kind) => send.mutate(kind)}
				primary={{ kind: plan.primary, label: primaryLabel(plan.primary, facts, openPRNumber, t) }}
				variant={openPRNumber === undefined ? "primary" : "secondary"}
			/>
		);
	}

	return (
		<InspectorSection surface={false} title={title}>
			<section aria-label={t("inspector.branch")} className="flex flex-col" data-testid="inspector-branch">
				{issue ? <SessionIssueLine issue={issue} /> : null}
				{branch || naming ? <BranchLine base={facts.base} branch={branch} naming={naming} /> : null}
				{cards}
				{facts.uncommitted.length > 0 ? (
					<GitStatusRow
						additions={sum(facts.uncommitted, "additions")}
						deletions={sum(facts.uncommitted, "deletions")}
						icon={<Pencil aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
						label={t("inspector.git.uncommittedFiles", { count: facts.uncommitted.length })}
						onClick={onOpenFiles}
					/>
				) : null}
				{commitsRow ? (
					<GitStatusRow
						additions={sum(facts.committed, "additions")}
						deletions={sum(facts.committed, "deletions")}
						icon={<GitCommitHorizontal aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
						label={commitsRow.label}
						note={commitsRow.note}
						noteTone={commitsRow.noteTone}
						onClick={onOpenFiles}
					/>
				) : null}
				{action ? <div className={hasWork ? "mt-3" : undefined}>{action}</div> : null}
				{sendError ? (
					<p className="mt-1.5 text-xs leading-normal text-error" role="status">
						{sendError}
					</p>
				) : null}
			</section>
		</InspectorSection>
	);
}

function BranchLine({ base, branch, naming }: { base?: string; branch?: string; naming: boolean }) {
	return (
		<div className="flex min-w-0 items-center gap-1.5 pb-3 font-mono last:pb-0 text-xs text-muted-foreground">
			<GitBranch aria-hidden="true" className="size-icon-xs shrink-0" />
			{naming ? <BranchNamingLabel /> : <span className="min-w-0 truncate" title={branch}>
				{branch}
			</span>}
			{base && !naming ? <span className="shrink-0 text-passive">→ {base}</span> : null}
		</div>
	);
}

function GitStatusRow({
	additions,
	deletions,
	icon,
	label,
	note,
	noteTone,
	onClick,
}: {
	additions: number;
	deletions: number;
	icon: ReactNode;
	label: string;
	note?: string;
	noteTone?: "warn" | "muted";
	onClick: () => void;
}) {
	return (
		<Pressable
			className="-mx-1.5 flex min-h-8 items-center gap-2 rounded-md px-1.5 text-sm transition-colors hover:bg-interactive-hover"
			onClick={onClick}
		>
			{icon}
			<span className="flex min-w-0 flex-1 items-baseline gap-1.5 text-sm">
				<span className="truncate">{label}</span>
				{note ? (
					<span className={noteTone === "warn" ? "shrink-0 text-xs text-status-in-review" : "shrink-0 text-xs text-passive"}>{note}</span>
				) : null}
			</span>
			<span className="inline-flex shrink-0 gap-1.5 font-mono text-xs tabular-nums">
				<span className="text-success">+{additions}</span>
				<span className="text-error">−{deletions}</span>
			</span>
			<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
		</Pressable>
	);
}

function GitActionButton({
	menu,
	onRun,
	primary,
	variant,
}: {
	menu: { kind: SessionGitActionKind; label: string }[];
	onRun: (kind: SessionGitActionKind) => void;
	primary: { kind: SessionGitActionKind; label: string };
	variant: "primary" | "secondary";
}) {
	const { t } = useTranslation();
	const icon = primary.kind === "push" || primary.kind === "commitPush"
		? <ArrowUpFromLine aria-hidden="true" className="size-icon-sm" />
		: <GitPullRequest aria-hidden="true" className="size-icon-sm" />;
	return (
		<div className="flex w-full">
			<Button
				className={menu.length ? "min-w-0 flex-1 rounded-r-none" : "w-full"}
				onClick={() => onRun(primary.kind)}
				size="sm"
				type="button"
				variant={variant}
			>
				{icon}
				<span className="truncate">{primary.label}</span>
			</Button>
			{menu.length ? (
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							aria-label={t("inspector.git.moreActions")}
							className={variant === "primary"
								? "w-control-md rounded-l-none border-l-primary-foreground/20 px-0"
								: "w-control-md rounded-l-none border-l-border px-0"}
							size="sm"
							type="button"
							variant={variant}
						>
							<ChevronDown aria-hidden="true" className="size-icon-sm" />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="min-w-48">
						{menu.map((item) => (
							<DropdownMenuItem className="gap-2" key={item.kind} onSelect={() => onRun(item.kind)}>
								{menuIcon(item.kind)}
								{item.label}
							</DropdownMenuItem>
						))}
					</DropdownMenuContent>
				</DropdownMenu>
			) : null}
		</div>
	);
}

function menuIcon(kind: SessionGitActionKind) {
	const className = "size-icon-sm text-muted-foreground";
	if (kind === "commit") return <GitCommitHorizontal aria-hidden="true" className={className} />;
	if (kind === "createDraftPR") return <GitPullRequestDraft aria-hidden="true" className={className} />;
	if (kind === "createPR") return <GitPullRequest aria-hidden="true" className={className} />;
	return <ArrowUpFromLine aria-hidden="true" className={className} />;
}

function commitsRowView(facts: GitFacts, t: TFunction): { label: string; note?: string; noteTone?: "warn" | "muted" } | null {
	const branch = facts.branch;
	if (!branch) {
		// Not observed yet: still say the branch carries committed work.
		return facts.committed.length > 0 ? { label: t("inspector.git.committedFiles", { count: facts.committed.length }) } : null;
	}
	if (branch.commits === 0) return null;
	return { label: t("inspector.git.commits", { count: branch.commits }), ...branchPushNote(branch, t) };
}

function gitActionPlan(facts: GitFacts, openPRNumber: number | undefined, merged = false): GitActionPlan | null {
	if (!facts.loaded) return null;
	const dirty = facts.uncommitted.length > 0;
	const unpushed = facts.branch?.unpushed ?? 0;
	// A plain push would be refused while the remote copy has commits this
	// branch lacks; taking them in comes first.
	if (branchRemoteAhead(facts.branch) > 0) return { primary: "syncRemote", menu: dirty ? ["commit"] : [] };
	if (openPRNumber !== undefined) {
		if (dirty) return { primary: "commitPush", menu: ["commit"] };
		if (unpushed > 0) return { primary: "push", menu: [] };
		return null;
	}
	if (dirty) return { primary: "createPR", menu: ["commit", "commitPush", "createDraftPR"] };
	if (unpushed > 0) return { primary: "createPR", menu: ["push", "createDraftPR"] };
	if (!merged && facts.branch && facts.branch.commits > 0) return { primary: "createPR", menu: ["createDraftPR"] };
	return null;
}

function gitActionDone(kind: SessionGitActionKind, facts: GitFacts, openPRNumber: number | undefined): boolean {
	switch (kind) {
		case "createPR":
		case "createDraftPR":
			return openPRNumber !== undefined;
		case "commit":
			return facts.loaded && facts.uncommitted.length === 0;
		case "commitPush":
			return facts.loaded && facts.uncommitted.length === 0 && isPushed(facts.branch);
		case "push":
			return isPushed(facts.branch);
		case "syncRemote":
			return branchRemoteAhead(facts.branch) === 0 && isPushed(facts.branch);
		// Only the PR view offers these, and only its summary follows them.
		case "updateBase":
		case "resolveConflicts":
			return true;
	}
}

// Instructions for the session's agent, delivered through AO's automation relay.
function gitActionMessage(kind: SessionGitActionKind, base: string | undefined, openPRNumber: number | undefined, remoteBranch?: string): string {
	const target = base ? `\`${base}\`` : "the default branch";
	const toPR = openPRNumber === undefined ? "" : ` to update PR #${openPRNumber}`;
	switch (kind) {
		case "createPR":
		case "createDraftPR":
			return `Commit any uncommitted changes with a clear message, push this branch, and open a ${kind === "createDraftPR" ? "draft " : ""}pull request against ${target}. Give it a descriptive title and summary.`;
		case "commit":
			return "Commit all uncommitted changes with a clear message. Do not push.";
		case "commitPush":
			return `Commit all uncommitted changes with a clear message and push this branch${toPR}.`;
		case "push":
			return `Push this branch${toPR}.`;
		case "syncRemote":
			return syncRemoteMessage(remoteBranch, toPR);
		// Never offered here: only the PR view's summary sends these.
		case "updateBase":
		case "resolveConflicts":
			return "";
	}
}

function primaryLabel(kind: SessionGitActionKind, facts: GitFacts, openPRNumber: number | undefined, t: TFunction): string {
	if (kind === "commitPush") return t("inspector.git.commitAndPushToPR", { number: openPRNumber });
	if (kind === "push") return t("inspector.git.pushToPR", { number: openPRNumber });
	if (kind === "syncRemote") return t("inspector.git.syncRemote");
	if (facts.uncommitted.length > 0) return t("inspector.git.commitAndCreatePR");
	if (!isPushed(facts.branch)) return t("inspector.git.pushAndCreatePR");
	return t("inspector.git.createPR");
}

function isPushed(branch: SessionBranchState | undefined): boolean {
	return Boolean(branch?.remoteBranch) && branch?.unpushed === 0;
}

function menuLabel(kind: SessionGitActionKind, t: TFunction): string {
	switch (kind) {
		case "commit":
			return t("inspector.git.commit");
		case "commitPush":
			return t("inspector.git.commitAndPush");
		case "push":
			return t("inspector.git.push");
		case "syncRemote":
			return t("inspector.git.syncRemote");
		case "createDraftPR":
			return t("inspector.git.createDraftPR");
		case "createPR":
			return t("inspector.git.createPR");
		case "updateBase":
			return t("inspector.git.updateFromBase", { base: "main" });
		case "resolveConflicts":
			return t("inspector.git.resolveConflicts");
	}
}

function pendingLabel(kind: SessionGitActionKind, t: TFunction): string {
	switch (kind) {
		case "createPR":
		case "createDraftPR":
			return t("inspector.git.creatingPR");
		case "commit":
			return t("inspector.git.committing");
		case "commitPush":
			return t("inspector.git.committingAndPushing");
		case "push":
			return t("inspector.git.pushing");
		case "syncRemote":
			return t("inspector.git.syncingRemote");
		case "updateBase":
			return t("inspector.git.updatingFromBase", { base: "main" });
		case "resolveConflicts":
			return t("inspector.git.resolvingConflicts");
	}
}

function displayBaseRef(ref: string | undefined): string | undefined {
	return ref?.replace(/^refs\/(heads|remotes)\//, "").replace(/^origin\//, "") || undefined;
}

function uniqueByPath(files: WorkspaceFileSummary[]): WorkspaceFileSummary[] {
	return [...new Map(files.map((file) => [file.path, file])).values()];
}

function sum(files: WorkspaceFileSummary[], field: "additions" | "deletions"): number {
	return files.reduce((total, file) => total + file[field], 0);
}
