import { useTranslation } from "react-i18next";
import { useCloudCp } from "../hooks/useCloudCp";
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
				: <Destination cloudSession={cloudSession} failed={cloudSessions.isError} />}
		</div>
	);
}

function UnlistedDestination({ moved }: { moved: NonNullable<WorkspaceSession["movedTo"]> }) {
	const { ready, loading } = useCloudCp();
	const { org, error } = useCloudOrg();
	const sameOrg = ready && org?.id === moved.orgId;
	const lookup = useCloudSessionQuery(sameOrg ? moved.orgId : undefined, moved.sessionId, sameOrg);
	const failure = error ?? lookup.error;
	const unavailable = (!ready && !loading) || (ready && org !== undefined && !sameOrg)
		|| (failure instanceof CloudCpError && [401, 403, 404].includes(failure.status));
	const target = sameOrg && lookup.isSuccess && lookup.data?.orgId === moved.orgId && lookup.data.id === moved.sessionId ? lookup.data : undefined;
	return <Destination cloudSession={failure ? undefined : target} unavailable={unavailable} failed={Boolean(failure) && !unavailable} />;
}

function Destination({ cloudSession, unavailable, failed }: { cloudSession?: CloudCpSession; unavailable?: boolean; failed: boolean }) {
	const { t } = useTranslation();
	const navigateToSession = useNavigateToSession();
	return (
		<>
			<span className="text-xs text-muted-foreground">
				{t(unavailable ? "move.cloudUnavailable" : "move.movedToCloudHelp")}
				{failed ? " " + t("cloudError.unreachable") : null}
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
