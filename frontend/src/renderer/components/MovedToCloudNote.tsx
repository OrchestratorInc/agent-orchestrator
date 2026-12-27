import { useTranslation } from "react-i18next";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { CloudCpError, type CloudCpSession } from "../lib/cloud-cp";
import { useCloudSessionQuery, useCloudSessionsQuery } from "../hooks/useWorkspaceQuery";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { cn } from "../lib/utils";
import type { WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";

/**
 * Says an archived session moved to Orchestrator Cloud, in place of Restore,
 * with a link to its Cloud session while this account can see it.
 */
export function MovedToCloudNote({ session, className, inChat }: { session: Pick<WorkspaceSession, "movedTo">; className?: string; inChat?: boolean }) {
	const moved = session.movedTo;
	const cloudSessions = useCloudSessionsQuery({ enabled: Boolean(moved) });
	if (!moved) return null;
	const cloudSession = cloudSessions.isError ? undefined : cloudSessions.data?.find((candidate) => candidate.id === moved.sessionId && candidate.orgId === moved.orgId);
	return (
		<div role="status" className={cn("flex flex-wrap items-center gap-x-3 gap-y-1", className)} data-testid="moved-to-cloud">
			{inChat && !cloudSession && !cloudSessions.isLoading
				? <UnlistedDestination moved={moved} />
				: <Destination cloudSession={cloudSession} loading={cloudSessions.isLoading} failed={cloudSessions.isError} />}
		</div>
	);
}

function UnlistedDestination({ moved }: { moved: NonNullable<WorkspaceSession["movedTo"]> }) {
	const { org, ready, isLoading, error } = useCloudOrg();
	const sameOrg = ready && org?.id === moved.orgId;
	const lookup = useCloudSessionQuery(sameOrg ? moved.orgId : undefined, moved.sessionId, sameOrg);
	const unavailable = lookup.error instanceof CloudCpError && [401, 403, 404].includes(lookup.error.status);
	const target = sameOrg && lookup.isSuccess && lookup.data?.orgId === moved.orgId && lookup.data.id === moved.sessionId ? lookup.data : undefined;
	return <Destination cloudSession={target} loading={isLoading || lookup.isLoading} failed={Boolean(error) || (lookup.isError && !unavailable)} />;
}

function Destination({ cloudSession, loading, failed }: { cloudSession?: CloudCpSession; loading: boolean; failed: boolean }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	return (
		<>
			<span className="text-xs text-muted-foreground">
				{t(cloudSession || loading || failed ? "move.movedToCloudHelp" : "move.cloudUnavailable")}
				{failed ? " " + t("profile.offline") : null}
			</span>
			{cloudSession ? (
				<Button
					type="button"
					variant="secondary"
					size="sm"
					onClick={(event) => {
						// Inside an archived card, whose own click opens the session here.
						event.stopPropagation();
						navigateToSession(cloudSession.projectId, cloudSession.id);
					}}
				>
					{t("move.openInCloud")}
				</Button>
			) : null}
		</>
	);
}
