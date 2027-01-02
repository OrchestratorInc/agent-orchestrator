import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Users } from "@/components/app-icons";
import { useRestoreFocusOnClose } from "../../hooks/useRestoreFocusOnClose";
import { isInboxClosed, useSessionAccessInbox } from "../../hooks/useSessionAccessInbox";
import { invalidateTeamsAndShares } from "../../hooks/useTeams";
import { CloudCpError, type CloudCpSessionAccessDecision } from "../../lib/cloud-cp";
import { useAccessRequestStore } from "../../stores/access-request-store";
import { PersonAvatar } from "../teams/TeamVisuals";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogHeader, DialogTrigger } from "../ui/dialog";

const scrollIntoView = (row: HTMLElement | null) => row?.scrollIntoView?.({ block: "nearest" });

/** Answers requests for a session outside the organization shown, which has no Share dialog to open. */
export function SessionAccessRequestsElsewhere() {
	const orgId = useAccessRequestStore((state) => state.orgId);
	const sessionId = useAccessRequestStore((state) => state.sessionId);
	const [target, setTarget] = useState<{ orgId: string; sessionId: string }>();
	useEffect(() => {
		if (orgId && sessionId) setTarget({ orgId, sessionId });
	}, [orgId, sessionId]);
	return target ? <SessionAccessRequests key={target.sessionId} {...target} elsewhere /> : null;
}

export function SessionAccessRequests({ orgId, sessionId, elsewhere = false }: { orgId: string; sessionId: string; elsewhere?: boolean }) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const [open, setOpen] = useState(false);
	const restoreFocusOnClose = useRestoreFocusOnClose(open);
	const [selected, select] = useState("");
	const [askedId, setAskedId] = useState<string | null>(null);
	const [level, setLevel] = useState<"read" | "write">("read");
	const [mode, setMode] = useState<"standard" | "trusted">();
	const { inbox, queryKey, client, active } = useSessionAccessInbox(orgId, sessionId);
	const asked = useAccessRequestStore((state) => state.sessionId === sessionId);
	useEffect(() => {
		if (!asked || !active) return;
		setOpen(true);
		setAskedId(useAccessRequestStore.getState().requestId);
		useAccessRequestStore.getState().clear();
	}, [active, asked]);
	const decide = useMutation({
		mutationFn: (decision: CloudCpSessionAccessDecision) => client.decideSessionAccessRequest(orgId, sessionId, decision),
		onSuccess: async (data) => {
			await queryClient.cancelQueries({ queryKey });
			queryClient.setQueryData(queryKey, data);
			select("");
			invalidateTeamsAndShares(queryClient);
		},
		onSettled: () => queryClient.invalidateQueries({ queryKey }),
	});
	const closed = isInboxClosed(inbox.error);
	if (!active || (!open && closed)) return null;
	const rows = closed ? [] : inbox.data?.requests ?? [];
	const answered = decide.error instanceof CloudCpError && decide.error.status === 409;
	const count = rows.length;
	const title = t("sessionAccess.requests");
	const max = inbox.data?.maxMode;
	const busy = decide.isPending || inbox.isError;
	const write = level === "write";
	const allowed = !write || (mode === "standard" && max !== "read-only") || (mode === "trusted" && max === "trusted");
	return (
		<Dialog open={open} onOpenChange={(next) => {
			setOpen(next);
			setAskedId(null);
			select("");
			if (!decide.isPending) decide.reset();
		}}>
			{!elsewhere && <DialogTrigger asChild><Button type="button" variant="quiet" size="icon-sm" className="relative" title={title} aria-label={count ? t("sessionAccess.count", { total: count }) : title}>
				<Users className="size-icon-md" aria-hidden="true" />
				{count > 0 && <span aria-hidden="true" className="absolute -right-1 -top-1 min-w-4 rounded-full bg-primary px-1 text-center text-caption font-medium leading-4 text-primary-foreground">{count}</span>}
			</Button></DialogTrigger>}
			<DialogContent className="max-w-lg" onCloseAutoFocus={elsewhere ? restoreFocusOnClose : undefined}>
				<DialogHeader className="mr-8">
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{t("sessionAccess.scope")}</DialogDescription>
				</DialogHeader>
				<div className="max-h-80 overflow-y-auto">
					{closed ? <p role="status" className="py-6 text-center text-control text-muted-foreground">{t(elsewhere && inbox.error instanceof CloudCpError && inbox.error.status === 403 ? "sessionAccess.elsewhere" : "sessionAccess.closed")}</p>
						: answered && !inbox.isError ? <p role="alert" className="py-2 text-control text-warning">{t("sessionAccess.answered")}</p>
						: (inbox.isError || decide.isError) && <div role="alert" className="flex items-center justify-between gap-2 py-2 text-control text-warning">
						{t("sessionAccess.failed")}
						<Button variant="secondary" size="sm" onClick={() => { decide.reset(); void inbox.refetch(); }}>{t("settings.project.retry")}</Button>
					</div>}
					{!inbox.isError && !count && <p role="status" className="py-6 text-center text-control text-muted-foreground">{inbox.isPending ? t("sessionAccess.loading") : t("sessionAccess.empty")}</p>}
					{rows.map(({ id, name, email }) => (
						<div key={id} role="group" aria-label={email} aria-current={(count > 1 && id === askedId) || undefined} ref={id === askedId ? scrollIntoView : undefined} className="border-b border-border px-2 py-3 last:border-0 aria-[current]:bg-interactive-active">
							<div className="flex items-center gap-2">
								<PersonAvatar name={name} email={email} />
								<div className="min-w-0 flex-1 text-control">
									{name && <p dir="auto" className="truncate font-medium">{name}</p>}
									<p className="break-all text-muted-foreground">{email}</p>
								</div>
								{selected !== id && <>
									<Button variant="quiet" size="sm" disabled={busy} onClick={() => decide.mutate({ requestId: id, decision: "reject" })}>{t("shareProject.reject")}</Button>
									<Button variant="secondary" size="sm" disabled={busy} onClick={() => { select(id); setLevel("read"); setMode(undefined); }}>{t("sessionAccess.grant")}</Button>
								</>}
							</div>
							{selected === id && <div className="mt-3 flex flex-col gap-3">
								<div className="flex flex-wrap items-center gap-1">
									<Button size="sm" aria-pressed={!write} variant={!write ? "secondary" : "quiet"} onClick={() => setLevel("read")}>{t("sessionAccess.read")}</Button>
									<Button size="sm" aria-pressed={write} variant={write ? "secondary" : "quiet"} disabled={max === "read-only"} onClick={() => setLevel("write")}>{t("sessionAccess.write")}</Button>
									{write && <div className="ml-auto flex gap-1 border-l border-border pl-2" role="group" aria-label={t("share.modeCap")}>
										{(["standard", "trusted"] as const).map((value) => <Button key={value} size="sm" variant={value === mode ? "secondary" : "quiet"} aria-pressed={value === mode} disabled={value === "trusted" && max !== "trusted"} onClick={() => setMode(value)}>
											{t(value === "standard" ? "share.modeStandard" : "share.modeTrusted")}
										</Button>)}
									</div>}
								</div>
								<p role="status" className="text-control leading-5 text-muted-foreground">{t(!write ? "sessionAccess.view" : mode === "trusted" ? "sessionAccess.trust" : "sessionAccess.edit")}</p>
								<div className="flex justify-end gap-2">
									<Button variant="secondary" size="sm" disabled={decide.isPending} onClick={() => select("")}>{t("share.back")}</Button>
									<Button variant="primary" size="sm" disabled={busy || !allowed} onClick={() => decide.mutate({ requestId: id, decision: level, ...(write ? { mode, confirmWrite: true } : {}) })}>{t("sessionAccess.grant")}</Button>
								</div>
							</div>}
						</div>
					))}
				</div>
			</DialogContent>
		</Dialog>
	);
}
