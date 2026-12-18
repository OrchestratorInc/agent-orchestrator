import { useMutation } from "@tanstack/react-query";
import { useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "@/components/app-icons";
import { apiErrorException } from "../lib/api-error-exception";
import { baseFailureGroups, baseFailureKey, baseFailureOrchestratorMessage, wakeAnywayMessage, type BaseFailureGroup } from "../lib/base-ci";
import { clientForSessionHost } from "../lib/host-clients";
import type { BaseCIFailure, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { ProductExternalLink } from "./ProductExternalLink";
import { Button } from "./ui/button";

async function send(hostId: string | undefined, sessionId: string, message: string, fallback: string) {
	const { error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/send", {
		params: { path: { sessionId } },
		body: { message, userAuthored: true },
	});
	if (error) throw apiErrorException(error, fallback);
}

/** Opens a session by id on its host (the held session's), when it is on this board. */
type OpenSessionFor = (sessionId: string, sessionHost?: string) => (() => void) | undefined;

const linkClass = "underline-offset-2 hover:text-foreground hover:underline";

/** The failing run and the PR fixing it, as links: "Failing run · Fix #12 (mer-4)". */
function FailureLinks({ failure, host, openSessionFor }: { failure: BaseCIFailure; host?: string; openSessionFor?: OpenSessionFor }) {
	const { t } = useTranslation();
	const openFix = failure.fixSession ? openSessionFor?.(failure.fixSession, host) : undefined;
	return (
		<>
			{failure.url ? (
				<>
					{" · "}
					<ProductExternalLink className={linkClass} href={failure.url} stopPropagation>{t("board.baseCI.run")}</ProductExternalLink>
				</>
			) : null}
			{failure.fixPr ? (
				<>
					{" · "}
					{failure.fixUrl ? (
						<ProductExternalLink className={linkClass} href={failure.fixUrl} stopPropagation>{t("board.baseCI.fix", { number: failure.fixPr })}</ProductExternalLink>
					) : t("board.baseCI.fix", { number: failure.fixPr })}
					{failure.fixSession ? (
						<>
							{" ("}
							{openFix ? (
								<Button className="h-auto p-0 text-xs font-normal text-muted-foreground hover:text-foreground hover:underline" onClick={(event) => { event.stopPropagation(); openFix(); }} size="none" type="button" variant="quiet">
									{failure.fixSession}
								</Button>
							) : failure.fixSession}
							{")"}
						</>
					) : null}
				</>
			) : null}
		</>
	);
}

/**
 * One muted strip per failing base check that holds the board's PRs: which
 * check fails on which branch, how many PRs it holds, the failing run and any
 * fix, and a button asking the project's orchestrator to get it fixed.
 */
export function BaseCIBanner({ hostId, openSessionFor, sessions, workspaces }: {
	hostId?: string;
	openSessionFor?: OpenSessionFor;
	sessions: WorkspaceSession[];
	workspaces: WorkspaceSummary[];
}) {
	const groups = baseFailureGroups(sessions);
	if (groups.length === 0) return null;
	return (
		<div className="flex shrink-0 flex-col" data-testid="base-ci-banner">
			{groups.map((group) => (
				<BaseCIBannerRow group={group} hostId={hostId} key={group.key} openSessionFor={openSessionFor} workspaces={workspaces} />
			))}
		</div>
	);
}

function BaseCIBannerRow({ group, hostId, openSessionFor, workspaces }: {
	group: BaseFailureGroup;
	hostId?: string;
	openSessionFor?: OpenSessionFor;
	workspaces: WorkspaceSummary[];
}) {
	const { t } = useTranslation();
	const { failure, sessions } = group;
	const orchestrator = workspaces
		.find((workspace) => workspace.id === sessions[0].workspaceId)
		?.sessions.find((session) => session.kind === "orchestrator" && session.isTerminated !== true);
	// Asked once per failure: a new base head is a new failure.
	const [asked, setAsked] = useState<string>();
	const ask = useMutation({
		mutationFn: async () => {
			await send(orchestrator!.hostId ?? hostId, orchestrator!.id, baseFailureOrchestratorMessage(group), t("board.baseCI.askFailed"));
			return baseFailureKey(failure);
		},
		onSuccess: setAsked,
	});
	return (
		<div className="mx-3 mt-3 flex items-center gap-3 rounded-md border border-border bg-surface px-3 py-2 text-xs text-muted-foreground" data-telemetry-zone="board.notice" role="status">
			<AlertTriangle className="size-icon-md shrink-0 text-muted-foreground" aria-hidden="true" />
			<span className="min-w-0 flex-1">
				{t("board.baseCI.holds", { check: failure.check, branch: failure.branch, count: sessions.length })}
				<FailureLinks failure={failure} host={sessions[0].hostId ?? hostId} openSessionFor={openSessionFor} />
				{ask.error ? <span className="text-destructive">{" · "}{ask.error.message}</span> : null}
			</span>
			{orchestrator ? (
				<Button disabled={ask.isPending || asked === group.key} onClick={() => ask.mutate()} size="sm" type="button" variant="secondary">
					{asked === group.key ? t("board.baseCI.asked") : t("board.baseCI.ask")}
				</Button>
			) : null}
		</div>
	);
}

/**
 * A Base CI failing card's escape hatch: Orchestrator leaves its agent alone,
 * and this tells it to look anyway.
 */
export function WakeAgentAnyway({ hostId, session }: { hostId?: string; session: WorkspaceSession }) {
	const { t } = useTranslation();
	const failure = session.baseFailure;
	const wake = useMutation({
		mutationFn: () => send(session.hostId ?? hostId, session.id, wakeAnywayMessage(failure!), t("board.baseCI.wakeFailed")),
	});
	if (!failure || session.displayStatus !== "Base CI failing") return null;
	return (
		<div className="relative z-10 flex items-center gap-2 border-t border-border px-2 py-1 text-caption text-muted-foreground">
			<Button
				className="text-muted-foreground"
				disabled={wake.isPending || wake.isSuccess}
				onClick={(event: MouseEvent) => {
					event.stopPropagation();
					wake.mutate();
				}}
				size="xs"
				type="button"
				variant="quiet"
			>
				{wake.isSuccess ? t("board.baseCI.woken") : t("board.baseCI.wake")}
			</Button>
			{wake.error ? <span className="min-w-0 truncate text-destructive">{wake.error.message}</span> : null}
		</div>
	);
}

/** The graph's node for a failing base check, above the sessions it holds. */
export function BaseCIFailureNode({ node, openSessionFor }: { node: WorkspaceSession; openSessionFor?: OpenSessionFor }) {
	const { t } = useTranslation();
	const failure = node.baseFailure!;
	return (
		<div className="rounded-lg border border-dashed border-border bg-surface px-3.5 py-2.5 text-left" data-testid="base-ci-node">
			<div className="flex min-w-0 items-center gap-1 text-caption font-medium text-muted-foreground">
				<AlertTriangle className="size-icon-xs shrink-0" aria-hidden="true" />
				{t("displayStatus.baseCIFailing")}
			</div>
			<div className="mt-1 truncate text-label font-semibold text-foreground" title={failure.check}>{failure.check}</div>
			<div className="mt-1 min-w-0 truncate text-caption text-muted-foreground">
				{failure.branch}
				<FailureLinks failure={failure} host={node.hostId} openSessionFor={openSessionFor} />
			</div>
		</div>
	);
}
