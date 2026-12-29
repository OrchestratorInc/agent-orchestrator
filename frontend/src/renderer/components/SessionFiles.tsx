import { useQueryClient } from "@tanstack/react-query";
import { useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { useCachedQueryData } from "../hooks/useCloudScriptRuns";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudSessionStartRequestInFlight, useCloudWorkspaceReady } from "../hooks/useCloudWorkspaceReady";
import { sessionWorkspaceFilesQueryKey } from "../hooks/useSessionWorkspaceFiles";
import { refreshCloudSessionLifecycle } from "../hooks/useWorkspaceQuery";
import { cloudStartupProblem, isWorkspaceFailure, resumeCloudSession, retryCloudSessionStartup } from "../lib/cloud-lifecycle";
import { cloudHostId } from "../lib/hosts";
import { sessionWorkspaceReady, type WorkspaceSession } from "../types/workspace";
import { startupRetryErrorText } from "./CloudSessionStartupError";
import { SessionFileExplorer } from "./SessionFileExplorer";
import { EmptyState } from "./EmptyState";
import { RetryButton } from "./WorkspaceDiffView";

type SessionFilesProps = Omit<ComponentProps<typeof SessionFileExplorer>, "checkedOutBranch" | "session" | "sessionId" | "workspacePending" | "workspaceReady"> & {
	session: WorkspaceSession;
};

export function SessionFiles({ session, ...props }: SessionFilesProps) {
	if (session.cloud) return <CloudSessionFiles {...props} orgId={session.cloud.orgId} session={session} />;
	return <SessionFileExplorer {...props} checkedOutBranch={session.branch} session={session} sessionId={session.id} workspacePending={!sessionWorkspaceReady(session) && session.provisionState !== "failed"} />;
}

function CloudSessionFiles({ orgId, session, ...props }: SessionFilesProps & { orgId: string }) {
	const { t } = useTranslation();
	const { client, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const hostId = cloudHostId(orgId);
	const workspaceReady = useCloudWorkspaceReady(session);
	const loaded = useCachedQueryData(sessionWorkspaceFilesQueryKey(session.id, hostId), true) !== undefined;
	const restarting = useCloudSessionStartRequestInFlight(orgId, session.id);
	const [restartError, setRestartError] = useState<string>();
	const problem = cloudStartupProblem(session);
	const workerGone = session.runtimeConnected !== true && (session.isTerminated === true || problem?.phase === "failed" || problem?.phase === "unavailable");
	if (workerGone) {
		const retryStartup = problem?.phase === "failed" && !isWorkspaceFailure(problem);
		const restart = () => {
			setRestartError(undefined);
			const request = retryStartup
				? retryCloudSessionStartup(client, orgId, session.id)
				: resumeCloudSession(client, orgId, session.id, { baseUrl, userId });
			void request
				.then(() => refreshCloudSessionLifecycle(queryClient))
				.catch((error: unknown) => setRestartError(retryStartup ? startupRetryErrorText(t, error) : error instanceof Error ? error.message : String(error)));
		};
		const message = restartError ?? problem?.message ?? t("inspector.filesUnavailable");
		const retry = session.isTerminated ? undefined : <RetryButton disabled={restarting} onClick={restart} />;
		if (!loaded) return <EmptyState actions={retry} className="h-full justify-center p-6 pb-empty-offset-y" description={message} scene="emptyFolder" size="panel" title={t("files.error.loadWorkspace")} />;
		return <SessionFileExplorer {...props} checkedOutBranch={session.branch} hostId={hostId} projectKind="single_repo" session={session} sessionId={session.id} staleNotice={{ message, action: retry }} workspaceReady={workspaceReady} />;
	}
	return <SessionFileExplorer {...props} checkedOutBranch={session.branch} hostId={hostId} projectKind="single_repo" session={session} sessionId={session.id} workspaceReady={workspaceReady} />;
}
