import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { RefetchOptions } from "@tanstack/react-query";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { useCachedQueryData } from "../hooks/useCloudScriptRuns";
import { useDecideRepositoryRequest, useRepositoryRequests } from "../hooks/useRepositoryRequests";
import { cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";
import { CloudCpError, type CloudCpRepositoryRequest, type CloudCpSession } from "../lib/cloud-cp";
import { describeCloudError } from "../lib/cloud-error-copy";
import { REPOSITORY_REQUESTS_FEATURE } from "../lib/cloud-offering";
import { useCloudSession } from "../lib/cloud-session";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { useUiStore } from "../stores/ui-store";
import { CloudGitHubConnectionStatus, useCloudGitHubAppConnection } from "./CloudProjectSetup";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";

const ACTION_KEYS = {
	push: "repositoryRequest.action.push",
	pull_request: "repositoryRequest.action.pullRequest",
	review: "repositoryRequest.action.review",
	label: "repositoryRequest.action.label",
	edit: "repositoryRequest.action.edit",
	other: "repositoryRequest.action.other",
} as const;

function actionKey(action: string) {
	return Object.hasOwn(ACTION_KEYS, action) ? ACTION_KEYS[action as keyof typeof ACTION_KEYS] : ACTION_KEYS.other;
}

export function SessionRepositoryRequests({ orgId, projectId, sessionId, version }: {
	orgId: string;
	projectId: string;
	sessionId: string;
	version?: string;
}) {
	const { requests, dismiss, refetch } = useRepositoryRequests({ orgId, projectId, sessionId, enabled: true, version });
	if (requests.length === 0) return null;
	return (
		<div className="mb-2 flex scrollbar-none max-h-80 flex-col gap-2 overflow-y-auto overscroll-contain">
			{requests.map((request) => (
				<div
					key={request.id}
					role="group"
					aria-label={request.repository.fullName}
					data-repository-request={request.id}
					className="animate-in fade-in-0 slide-in-from-bottom-1 duration-moderate flex shrink-0 flex-col gap-3 rounded-(--radius-chat-composer) border border-border-strong bg-surface p-3 text-sm shadow-sm"
				>
					<RepositoryRequest request={request} orgId={orgId} onRefresh={refetch} onDismiss={() => dismiss(request.id)} />
				</div>
			))}
		</div>
	);
}

export function ProjectRepositoryRequests({ orgId, projectId }: { orgId: string; projectId: string }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	const closeSettings = useUiStore((state) => state.closeSettings);
	const enabled = useCloudOffering(true, orgId).features.includes(REPOSITORY_REQUESTS_FEATURE);
	const { requests, dismiss, failed, retrying, refetch } = useRepositoryRequests({ orgId, projectId, enabled });
	const { baseUrl } = useCloudCp(enabled);
	const sessions = useCachedQueryData<CloudCpSession[]>([...cloudSessionsQueryKey, baseUrl, orgId], enabled);
	const ended = (sessionId: string) => sessions?.some((session) => session.id === sessionId && session.isTerminated) === true;
	if (!enabled || (requests.length === 0 && !failed)) return null;
	return (
		<section className="flex flex-col gap-2">
			<h2 className="text-sm font-medium text-settings-label">{t("repositoryRequest.settingsTitle")}</h2>
			<div className="settings-grouped-rows flex flex-col">
				{requests.map((request) => (
					<div key={request.id} role="group" aria-label={request.repository.fullName} data-repository-request={request.id} className="settings-content-row flex flex-col gap-3 text-sm">
						<RepositoryRequest
							request={request}
							orgId={orgId}
							sessionEnded={ended(request.sessionId)}
							onRefresh={refetch}
							onDismiss={() => dismiss(request.id)}
							source={<>
								{request.requestedBy.name ? <p className="text-xs leading-snug text-muted-foreground">{t("repositoryRequest.requestedBy", { name: request.requestedBy.name })}</p> : null}
								<Button
									type="button"
									variant="link"
									className="max-w-full"
									onClick={() => {
										closeSettings();
										navigateToSession(request.projectId, request.sessionId);
									}}
								>
									<span className="truncate">{t("repositoryRequest.openSession", { session: request.sessionName || t("repositoryRequest.untitledSession") })}</span>
								</Button>
							</>}
						/>
					</div>
				))}
				{failed ? (
					<div role="alert" className="settings-content-row flex items-center gap-2 text-control text-error">
						<span className="min-w-0">{t("repositoryRequest.loadFailed")}</span>
						<Button type="button" variant="ghost" size="xs" loading={retrying} onClick={() => void refetch()}>{t("notify.retry")}</Button>
					</div>
				) : null}
			</div>
		</section>
	);
}

function RepositoryRequest({ request, orgId, source, sessionEnded = false, onRefresh, onDismiss }: {
	request: CloudCpRepositoryRequest;
	orgId: string;
	source?: ReactNode;
	sessionEnded?: boolean;
	onRefresh: (options?: RefetchOptions) => Promise<unknown>;
	onDismiss: () => void;
}) {
	const { t } = useTranslation();
	const decide = useDecideRepositoryRequest(request, orgId, onRefresh);
	const repo = request.repository.fullName;
	if (request.status !== "pending") {
		const approved = request.status === "approved";
		return (
			<div className="flex items-start justify-between gap-3">
				<div role="status" className="flex min-w-0 flex-col gap-0.5">
					<p className="break-words font-medium text-foreground">{t(approved ? "repositoryRequest.approvedTitle" : "repositoryRequest.declinedTitle", { repo })}</p>
					<p className="text-xs leading-snug text-muted-foreground">{t(approved ? "repositoryRequest.approvedBody" : "repositoryRequest.declinedBody")}</p>
					{request.decidedBy?.name ? <p className="text-xs leading-snug text-muted-foreground">{t("repositoryRequest.decidedBy", { name: request.decidedBy.name })}</p> : null}
				</div>
				<CloseButton size="icon-xs" aria-label={t("repositoryRequest.dismiss")} onClick={onDismiss} />
			</div>
		);
	}
	const reachable = Boolean(request.repository.githubRepositoryId);
	const error = decide.isPending ? undefined : decisionError(decide.error, request, t);
	return (
		<>
			<div className="flex min-w-0 flex-col items-start gap-0.5">
				<p className="break-words font-medium text-foreground">{t("repositoryRequest.title", { repo })}</p>
				<p className="text-xs leading-snug text-muted-foreground">{t(actionKey(request.action))}</p>
				<p className="text-xs leading-snug text-muted-foreground">{t("repositoryRequest.effect")}</p>
				{source}
			</div>
			{!request.canDecide ? (
				<div className="flex items-start justify-between gap-3">
					<p className="text-xs leading-snug text-foreground">{t("repositoryRequest.adminDecides")}</p>
					{source ? null : <CloseButton size="icon-xs" aria-label={t("repositoryRequest.dismiss")} onClick={onDismiss} />}
				</div>
			) : (
				<>
					{reachable ? null : <RepositoryAccess orgId={orgId} repo={repo} onCheck={onRefresh} />}
					<div className="flex flex-wrap items-center justify-between gap-2">
						<p className="min-w-0 text-xs leading-snug text-muted-foreground">{t(sessionEnded ? "repositoryRequest.sessionEnded" : "repositoryRequest.declineStands")}</p>
						<div className="ml-auto flex shrink-0 items-center gap-2">
							<Button type="button" variant="secondary" size="sm" loading={decide.isPending && decide.variables === "decline"} disabled={decide.isPending} onClick={() => decide.mutate("decline")}>
								{t("repositoryRequest.decline")}
							</Button>
							<Button type="button" variant="accent" size="sm" loading={decide.isPending && decide.variables === "approve"} disabled={decide.isPending || !reachable} onClick={() => decide.mutate("approve")}>
								{t("repositoryRequest.approve")}
							</Button>
						</div>
					</div>
				</>
			)}
			{error ? <p role="alert" title={error.detail} className="text-xs leading-snug text-destructive">{error.summary}</p> : null}
		</>
	);
}

function decisionError(error: Error | null, request: CloudCpRepositoryRequest, t: TFunction): { summary: string; detail?: string } | undefined {
	if (!error) return undefined;
	if (!(error instanceof CloudCpError)) return { summary: t("cloudError.unreachable") };
	if (error.code === "repository_request_decided") return undefined;
	if (error.status === 403) return !request.canDecide ? undefined : { summary: t("repositoryRequest.adminDecides"), detail: error.message };
	if (error.status === 404 && !request.repository.githubRepositoryId) return undefined;
	if (error.status === 422) return { summary: t("repositoryRequest.cannotAdd", { reason: error.message }) };
	return describeCloudError(error, t, t("repositoryRequest.failed"));
}

function RepositoryAccess({ orgId, repo, onCheck }: { orgId: string; repo: string; onCheck: () => Promise<unknown> }) {
	const { t } = useTranslation();
	const { signIn } = useCloudSession();
	const { org } = useCloudOrg();
	const connection = useCloudGitHubAppConnection(signIn);
	const wasBusy = useRef(false);
	useEffect(() => {
		if (wasBusy.current && !connection.busy) void onCheck();
		wasBusy.current = connection.busy;
	}, [connection.busy, onCheck]);
	const canConnect = org?.id === orgId;
	return (
		<div className="flex flex-col items-start gap-2">
			<p className="text-xs leading-snug text-foreground">{t("repositoryRequest.appNeeded", { repo })}</p>
			<div className="flex flex-wrap items-center gap-2">
				{canConnect ? (
					<Button type="button" size="sm" variant="secondary" loading={connection.busy} loadingLabel={t("move.githubWaiting")} onClick={() => void connection.connect()}>
						{t("repositoryRequest.manageAccess")}
					</Button>
				) : null}
				{connection.busy ? null : (
					<Button type="button" size="sm" variant="quiet" onClick={() => void onCheck()}>{t("move.githubCheckAgain")}</Button>
				)}
			</div>
			{canConnect && connection.busy ? <CloudGitHubConnectionStatus connection={connection} /> : null}
			{connection.error ? <p role="alert" className="text-xs text-destructive">{connection.error}</p> : null}
		</div>
	);
}
