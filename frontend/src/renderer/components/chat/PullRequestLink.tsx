import { useContext, useMemo, type ContextType, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Check, CircleDashed, X } from "@/components/app-icons";
import { useLinkPreview } from "../../hooks/useLinkPreview";
import { useProjectRepos } from "../../hooks/useProjectBot";
import { ChatPROwners, usePullRequestCardPreview, usePullRequestPreview, type PullRequestPreview } from "../../hooks/usePullRequestPreview";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { labelForHost } from "../../lib/host-clients";
import { sessionUiKey } from "../../lib/hosts";
import { useNavigateToSession } from "../../lib/navigate-to-session";
import { focusShownSessionPane } from "../../lib/session-pane-target";
import { prRepositoryShortName } from "../../lib/pr-display";
import { readPullRequestLink } from "../../lib/pull-request-link";
import { getSessionRowIndicator } from "../../lib/session-presentation";
import { formatRelativeTime } from "../../lib/usage-format";
import { isScratchpadWorkspace, repositoryPath, sessionProject, STANDALONE_PROJECT_KIND } from "../../types/workspace";
import { cn } from "../../lib/utils";
import { AgentAvatar } from "../AgentAvatar";
import { LinkPreviewCardLoading, LinkPreviewHoverCard } from "../LinkPreviewCard";
import { NAV_ROW_HIGHLIGHT_HOST_CLASS, NavRowHighlight } from "../NavRowHighlight";
import { PreviewCard, PreviewCardContent } from "../PreviewCard";
import { prStateIcon } from "../PRPills";
import { PullRequestContextMenu } from "../PullRequestContextMenu";
import { SessionStatusDot } from "../SessionRowStatus";
import { Pressable } from "../ui/pressable";

/**
 * What a pull request link's chip says, when its text only names the PR: the
 * URL itself, "#12", "PR #12" or "owner/name#12". A link the writer put their
 * own words on has no such label. The repository shows only when the text named
 * it, or named another PR than the one the link opens.
 */
export function pullRequestChipLabel(href: string, text: string): { repo?: string; number: number } | undefined {
	const link = readPullRequestLink(href);
	if (!link) return undefined;
	const label = text.trim();
	if (label.replace(/\/$/, "") === href.replace(/\/$/, "")) return { number: link.number };
	const ref = /^(?:PR\s*)?#(\d+)$/i.exec(label);
	if (ref) return Number(ref[1]) === link.number ? { number: link.number } : { repo: link.repo, number: link.number };
	const repoRef = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(label);
	if (!repoRef) return undefined;
	const same = repoRef[1]!.toLowerCase() === link.repo.toLowerCase() && Number(repoRef[2]) === link.number;
	return { repo: same ? repoRef[1] : link.repo, number: link.number };
}

/** GitHub's mark, in the text colour: the site's own icon for a PR whose state is not known yet. */
export function GitHubMark({ className }: { className?: string }) {
	return (
		<svg viewBox="0 0 16 16" aria-hidden="true" className={className}>
			<path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
		</svg>
	);
}

/**
 * A PR state's icon and colour in a chat. A draft uses the muted text colour
 * rather than the passive one the PR panel uses: at chip size on the chip's
 * fill, passive grey all but disappears.
 */
function chatPrState(state: PullRequestPreview["state"]) {
	const base = prStateIcon[state];
	return state === "draft" ? { ...base, className: "text-muted-foreground" } : base;
}

/**
 * The chip's look; the anchor itself is the chat's link. Its label sits on the
 * line's own baseline, as a file chip's does, so the chip stays centred on the
 * text at any chat font size; only the icon is centred in the box. The corners
 * match the file and inline-code chips.
 */
export const PULL_REQUEST_CHIP_CLASS = "inline-flex h-5 items-baseline gap-1 rounded bg-interactive-active px-1.5 text-control font-medium leading-5 whitespace-nowrap text-foreground tabular-nums no-underline transition-colors hover:bg-[color-mix(in_oklch,var(--color-text-primary)_11%,transparent)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring";

/**
 * A pull request link's chip: its state icon and number, or GitHub's mark
 * until the state is known (or when it cannot be read). Reads only what the
 * on-screen preload or a hover card put in the cache.
 */
export function PullRequestChipContent({ href, repo, number, children }: { href: string; repo?: string; number: number; /** The writer's own words, in place of the number. */ children?: ReactNode }) {
	const { t } = useTranslation();
	const { data } = usePullRequestPreview(href, false);
	const state = data ? chatPrState(data.state) : undefined;
	const Icon = state?.icon;
	return (
		<>
			{Icon ? <Icon aria-hidden="true" className={cn("size-icon-sm shrink-0 self-center", state.className)} /> : <GitHubMark className="size-icon-sm shrink-0 self-center text-foreground" />}
			{repo ? <span className="font-normal text-muted-foreground">{repo}</span> : null}
			{children ? <span className="min-w-0 truncate" data-link-words="">{children}</span> : <span>#{number}</span>}
			{data ? <span className="sr-only">, {t(`pr.state.${data.state}`)}</span> : null}
		</>
	);
}

const CHECKS = {
	passing: { icon: Check, className: "text-success", labelKey: "pr.card.checksPassing" },
	failing: { icon: X, className: "text-error", labelKey: "pr.card.checksFailing" },
	pending: { icon: CircleDashed, className: "text-muted-foreground", labelKey: "pr.card.checksPending" },
} as const;

type ClaimantsOf = NonNullable<ContextType<typeof ChatPROwners>>["claimantsOf"];

/**
 * The sessions that claimed the PR, from every list the sidebar keeps fresh
 * (this machine, other machines, Cloud), each a row that opens it.
 */
function PullRequestClaimants({ url, claimantsOf }: { url: string; claimantsOf: ClaimantsOf }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	const workspaces = useWorkspaceQuery({ enabled: false }).data;
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: false }).data;
	const sessions = useMemo(
		() => claimantsOf(url, [...(workspaces ?? []), ...remoteWorkspaces].flatMap((workspace) => workspace.sessions)),
		[claimantsOf, remoteWorkspaces, url, workspaces],
	);
	if (sessions.length === 0) return null;
	return (
		<div className="-mx-2 -mb-2 flex min-w-0 flex-col border-t border-border pt-2" data-pr-preview-sessions="">
			<div className="flex max-h-60 min-w-0 flex-col overflow-y-auto">
				{sessions.map((session) => {
					const cloud = Boolean(session.cloud);
					const hostLabel = session.hostId && !cloud ? (labelForHost(session.hostId) ?? session.hostId) : undefined;
					return (
						<Pressable
							aria-label={t("shell.openSession", { title: [session.title, hostLabel, cloud ? t("shell.cloudProjectBadge") : undefined].filter(Boolean).join(" · ") })}
							className={cn("flex h-8 min-w-0 shrink-0 items-center rounded-lg pr-2 pl-0.5 text-sm text-foreground", NAV_ROW_HIGHLIGHT_HOST_CLASS)}
							data-pr-preview-session={sessionUiKey(session.id, session.hostId)}
							key={sessionUiKey(session.id, session.hostId)}
							onClick={() => {
								if (!focusShownSessionPane(session)) navigateToSession(session.workspaceId, session.id, session.hostId);
							}}
						>
							<NavRowHighlight />
							<SessionStatusDot indicator={getSessionRowIndicator(session)} session={session} />
							<span className="relative z-1 flex min-w-0 flex-1 items-center gap-1.5">
								<span className="min-w-0 flex-1 truncate">{session.title}</span>
								<AgentAvatar className="size-icon-sm! shrink-0" decorative provider={session.provider} />
							</span>
						</Pressable>
					);
				})}
			</div>
		</div>
	);
}

function otherRepositoryLabel(repo: string, projectRepos: readonly (string | undefined)[]): string | undefined {
	const own = projectRepos
		.map((url) => (url ? (repositoryPath(url) ?? url).toLowerCase() : undefined))
		.filter((path): path is string => Boolean(path));
	if (own.includes(repo.toLowerCase())) return undefined;
	const short = prRepositoryShortName(repo);
	return own.some((path) => prRepositoryShortName(path) === short.toLowerCase()) ? repo : short;
}

function PullRequestCard({ url, preview, onBrowserOpen }: { url: string; preview: PullRequestPreview; onBrowserOpen?: (url: string) => void }) {
	const { t, i18n } = useTranslation();
	const owners = useContext(ChatPROwners);
	const workspaces = useWorkspaceQuery({ enabled: false }).data;
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: false }).data;
	const current = owners?.current;
	const project = current ? sessionProject(current, [...(workspaces ?? []), ...remoteWorkspaces]) : undefined;
	const listsRepos = Boolean(project && !project.repo && !project.workspaceRepos?.length && project.kind !== STANDALONE_PROJECT_KIND && !isScratchpadWorkspace(project));
	const listedRepos = useProjectRepos(project?.id ?? "", { hostId: current?.hostId, cloudOrgId: current?.cloud?.orgId }, listsRepos).data;
	const projectRepos = [project?.repo, ...(project?.workspaceRepos ?? []).map((item) => item.repo), ...(listedRepos ?? []).map((item) => item.repo)];
	const state = chatPrState(preview.state);
	const StateIcon = state.icon;
	const active = preview.state === "open" || preview.state === "draft";
	const checks = active && preview.checks ? CHECKS[preview.checks] : undefined;
	const ChecksIcon = checks?.icon;
	const when = preview.stateChangedAt ? formatRelativeTime(preview.stateChangedAt, new Date(), i18n.language) : "";
	const open = (event: React.MouseEvent<HTMLAnchorElement>) => {
		event.preventDefault();
		if (onBrowserOpen && !event.ctrlKey && !event.metaKey && !event.altKey) onBrowserOpen(url);
		else void openLinkInSystemBrowser(url);
	};
	const facts = [
		listsRepos && !listedRepos ? undefined : otherRepositoryLabel(preview.repo, projectRepos),
		checks && preview.state === "open" ? undefined : t(`prLink.state.${preview.state}`),
		checks ? t(checks.labelKey) : undefined,
		when || undefined,
	].filter((fact): fact is string => Boolean(fact));
	const factLine = facts.map((fact, index) => <span key={fact}>{index > 0 ? " · " : null}<span>{fact}</span></span>);
	return (
		<PullRequestContextMenu hostId={owners?.hostId} sessionId={owners?.sessionId} url={url}>
		<div className="contents">
		<PreviewCard
			data-testid="pr-preview-card"
			icon={<StateIcon aria-hidden="true" className={state.className} />}
			roomy
			title={
				<a href={url} onClick={open} className="hover:underline focus-visible:underline">
					{preview.title ? <>{preview.title} <span className="font-normal text-muted-foreground">#{preview.number}</span></> : `#${preview.number}`}
				</a>
			}
			meta={checks && ChecksIcon ? (
				<span className="flex min-w-0 items-center gap-1.5">
					<ChecksIcon aria-hidden="true" className={cn("-my-1 -ml-px size-icon-xs shrink-0", checks.className)} />
					<span className="ink-trim truncate">{factLine}</span>
				</span>
			) : factLine}
		>
			{owners ? <PullRequestClaimants url={url} claimantsOf={owners.claimantsOf} /> : null}
		</PreviewCard>
		</div>
		</PullRequestContextMenu>
	);
}

/**
 * The hover card for any GitHub pull request link in a chat. When the daemon
 * cannot read the PR (no GitHub account, no access, or it does not exist), it
 * shows the page's own preview, as any other web link does.
 */
export function PullRequestHoverCard({ url, onBrowserOpen }: { url: string; onBrowserOpen?: (url: string) => void }) {
	const query = usePullRequestCardPreview(url);
	const unreadable = !query.data && query.isError;
	const pageQuery = useLinkPreview(url, unreadable);
	if (unreadable) return <LinkPreviewHoverCard url={url} query={pageQuery} onBrowserOpen={onBrowserOpen} />;
	return (
		<PreviewCardContent>
			{query.data ? (
				<PullRequestCard url={url} preview={query.data} onBrowserOpen={onBrowserOpen} />
			) : (
				<LinkPreviewCardLoading url={url} />
			)}
		</PreviewCardContent>
	);
}
