import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudInboxSupport } from "../hooks/useCloudNotifications";
import { CloudCpError, type CloudCpSessionAccessState } from "../lib/cloud-cp";
import {
	cloudInboxStreamState,
	SESSION_ACCESS_CLOSED,
	SESSION_ACCESS_DECLINED,
	SESSION_ACCESS_GRANTED,
	subscribeCloudInboxStreamLive,
	subscribeCloudInboxStreamState,
	subscribeLiveCloudNotificationEvents,
} from "../lib/cloud-notifications";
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

const ANSWERS: readonly string[] = [SESSION_ACCESS_GRANTED, SESSION_ACCESS_DECLINED, SESSION_ACCESS_CLOSED];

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

/**
 * Asks for access and waits for the answer. The state is read on opening and
 * after that only when something may have changed it: an event on the person's
 * own stream, that stream opening again, or the window getting focus.
 */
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
		refetchOnWindowFocus: "always",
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
		onSuccess: async (data) => {
			await queryClient.cancelQueries({ queryKey });
			queryClient.setQueryData(queryKey, data);
			// The answer may have arrived before this response did.
			if (data.state === "pending") void queryClient.invalidateQueries({ queryKey });
		},
		onError: () => void status.refetch(),
	});
	useEffect(() => {
		const refresh = () => { void queryClient.invalidateQueries({ queryKey: ["session-access-request", baseUrl, userId, projectId, sessionId] }); };
		const stopEvents = subscribeLiveCloudNotificationEvents(({ notification }) => {
			if (notification.sessionId === sessionId && ANSWERS.includes(notification.type)) refresh();
		});
		const stopLive = subscribeCloudInboxStreamLive(refresh);
		return () => { stopEvents(); stopLive(); };
	}, [baseUrl, projectId, queryClient, sessionId, userId]);
	const inboxSupport = useCloudInboxSupport(baseUrl);
	const streamDown = useSyncExternalStore(subscribeCloudInboxStreamState, () => cloudInboxStreamState() === "down") || inboxSupport === "unsupported";
	const state = status.data?.state;
	const orgId = status.data?.orgId;
	useEffect(() => {
		if (state === "granted" && !status.isFetching && !status.isError) onGranted(orgId);
	}, [state, orgId, onGranted, status.isFetching, status.isError]);
	const limit = state === "available" && ask.error instanceof CloudCpError && ask.error.status === 429 ? ask.error : undefined;
	const limitMs = limit && (limit.retryAfterMs ?? 3_600_000);
	const { reset } = ask;
	useEffect(() => {
		if (limitMs === undefined) return;
		const lifted = window.setTimeout(reset, limitMs);
		return () => window.clearTimeout(lifted);
	}, [limitMs, reset]);
	const failed = !limit && (status.isError || (ask.isError && state === "available"));
	const message = limit ? t("sessionAccess.limit", { minutes: Math.max(1, Math.ceil(limitMs! / 60_000)) })
		: failed ? t("sessionAccess.failed")
		: state === "available" ? t("sessionAccess.ask", { email })
		: state === "pending" ? t(streamDown ? "sessionAccess.waitOffline" : "sessionAccess.wait")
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
						: state === "pending" && streamDown ? <Button variant="primary" disabled={status.isFetching} onClick={() => void status.refetch()}>{t("sessionAccess.check")}</Button>
						: state === "available" && !limit && <Button variant="primary" disabled={ask.isPending} onClick={() => ask.mutate()}>{t("sessionAccess.request")}</Button>}
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
