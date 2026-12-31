import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { CloudCpError, type CloudCpSessionAccessState } from "../lib/cloud-cp";
import { SESSION_ACCESS_DECLINED, SESSION_ACCESS_GRANTED, subscribeLiveCloudNotificationEvents } from "../lib/cloud-notifications";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogFooter,
	DialogTitle,
	settingsDialogContentClass,
	settingsDialogFooterClass,
	settingsDialogHeaderClass,
} from "./ui/dialog";

const PENDING_POLLS_BEFORE_SLOWING = 40;
const pendingPollMs = (reads: number) => reads < PENDING_POLLS_BEFORE_SLOWING ? 3_000 : reads < 2 * PENDING_POLLS_BEFORE_SLOWING ? 10_000 : 30_000;

/** A project or session link this person can't open: not shared with them, or they aren't signed in. */
export type LinkNoAccess = { kind: "session" | "project"; signedOut: boolean; email?: string; projectId?: string; sessionId?: string; rawUrl?: string };

/**
 * What a plain project or session link says to someone it doesn't open for.
 * The link grants nothing, so they are told who can open it and how to get
 * access, never that it failed.
 */
export function LinkNoAccessDialog({ noAccess, onOpenChange, onSignIn, onGranted }: {
	noAccess: LinkNoAccess | null;
	onOpenChange: (open: boolean) => void;
	onSignIn: () => void;
	/** orgId: the session's organization, which may not be the one the app shows. */
	onGranted?: (url: string, orgId?: string) => void;
}) {
	const { t } = useTranslation();
	if (noAccess?.projectId && noAccess.sessionId && noAccess.rawUrl && onGranted && !noAccess.signedOut) {
		const { rawUrl } = noAccess;
		return <RequestDialog key={noAccess.rawUrl} projectId={noAccess.projectId} sessionId={noAccess.sessionId} onGranted={(orgId) => onGranted(rawUrl, orgId)} onOpenChange={onOpenChange} email={noAccess.email} />;
	}
	const project = noAccess?.kind === "project";
	const signedOut = noAccess?.signedOut ?? false;
	const title = signedOut
		? project ? t("deepLink.noAccess.signInProjectTitle") : t("deepLink.noAccess.signInSessionTitle")
		: project ? t("deepLink.noAccess.projectTitle") : t("deepLink.noAccess.sessionTitle");
	const description = signedOut
		? project ? t("deepLink.noAccess.signInProject") : t("deepLink.noAccess.signInSession")
		: noAccess?.email
			? project ? t("deepLink.noAccess.askProjectAs", { email: noAccess.email }) : t("deepLink.noAccess.askSessionAs", { email: noAccess.email })
			: project ? t("deepLink.noAccess.askProject") : t("deepLink.noAccess.askSession");
	return (
		<Dialog open={noAccess !== null} onOpenChange={onOpenChange}>
			<DialogContent
				data-dialog-layout="confirm"
				data-link-no-access={noAccess?.kind}
				showCloseButton={false}
				className={cn(settingsDialogContentClass, "w-[min(420px,calc(100vw-24px))]")}
			>
				<div data-slot="dialog-header" data-dialog-header="" className={cn(settingsDialogHeaderClass, "border-b-0 p-5")}>
					<DialogTitle className="settings-dialog-title text-subtitle">{title}</DialogTitle>
					<DialogDescription className="text-control leading-5 text-muted-foreground">{description}</DialogDescription>
				</div>
				<div data-slot="dialog-footer" className={cn(settingsDialogFooterClass, "gap-2 border-t-0 p-4 pt-1")}>
					{signedOut ? (
						<>
							<DialogClose asChild>
								<Button type="button" variant="secondary">{t("confirm.cancel")}</Button>
							</DialogClose>
							<Button type="button" variant="primary" onClick={onSignIn}>{t("deepLink.noAccess.signIn")}</Button>
						</>
					) : (
						<DialogClose asChild>
							<Button type="button" variant="primary">{t("deepLink.noAccess.ok")}</Button>
						</DialogClose>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

function RequestDialog({ projectId, sessionId, onGranted, onOpenChange, email }: {
	projectId: string;
	sessionId: string;
	email?: string;
	onGranted: (orgId?: string) => void;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = ["session-access-request", baseUrl, userId, projectId, sessionId];
	const status = useQuery<CloudCpSessionAccessState>({
		queryKey,
		enabled: ready,
		retry: false,
		gcTime: 0,
		// Someone outside the owner's organization may get no event from it.
		refetchInterval: (query) => query.state.data?.state === "pending" ? pendingPollMs(query.state.dataUpdateCount) : false,
		queryFn: async ({ signal }) => {
			try {
				return await client.getSessionAccessRequest(projectId, sessionId, { signal });
			} catch (error) {
				if (error instanceof CloudCpError && [403, 404].includes(error.status)) return { state: "unavailable" as const };
				throw error;
			}
		},
	});
	const ask = useMutation({
		mutationFn: () => client.requestSessionAccess(projectId, sessionId),
		onSuccess: (data) => { queryClient.setQueryData(queryKey, data); },
		onError: () => void status.refetch(),
	});
	const { refetch } = status;
	useEffect(() => subscribeLiveCloudNotificationEvents(({ notification }) => {
		if (notification.sessionId === sessionId && (notification.type === SESSION_ACCESS_GRANTED || notification.type === SESSION_ACCESS_DECLINED)) void refetch();
	}), [refetch, sessionId]);
	const state = status.data?.state;
	const orgId = status.data?.orgId;
	useEffect(() => {
		if (state === "granted" && !status.isFetching && !status.isError) onGranted(orgId);
	}, [state, orgId, onGranted, status.isFetching, status.isError]);
	const limit = state === "available" && ask.error instanceof CloudCpError && ask.error.status === 429 ? ask.error : undefined;
	const failed = !limit && (status.isError || (ask.isError && state === "available"));
	const message = limit ? t("sessionAccess.limit", { minutes: Math.max(1, Math.ceil((limit.retryAfterMs ?? 3_600_000) / 60_000)) })
		: failed ? t("sessionAccess.failed")
		: state === "available" ? t("sessionAccess.ask", { email })
		: state === "pending" ? t("sessionAccess.wait")
		: state === "rejected" ? t("sessionAccess.rejected")
		: state === "ended" ? t("sessionAccess.endedHelp")
		: state === "unavailable" ? t("deepLink.noAccess.askSession")
		: t("sessionAccess.loading");
	return (
		<Dialog open onOpenChange={onOpenChange}>
			<DialogContent data-dialog-layout="confirm" data-link-no-access="session" showCloseButton={false} className="max-w-md">
				<DialogHeader>
					<DialogTitle>{t(state === "pending" ? "sessionAccess.pending" : state === "ended" ? "sessionAccess.ended" : "deepLink.noAccess.sessionTitle")}</DialogTitle>
					<DialogDescription role="status">{message}</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<DialogClose asChild><Button variant="secondary">{t("common.close")}</Button></DialogClose>
					{failed ? <Button variant="primary" onClick={() => { ask.reset(); void status.refetch(); }}>{t("settings.project.retry")}</Button>
						: state === "available" && !limit && <Button variant="primary" disabled={ask.isPending} onClick={() => ask.mutate()}>{t("sessionAccess.request")}</Button>}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
