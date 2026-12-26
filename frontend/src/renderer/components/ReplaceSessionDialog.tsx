import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import { sessionNavigateTarget } from "../lib/navigate-to-session";
import type { WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";

/**
 * "Start a new session here" for a chat that cannot resume. The user reads the
 * handoff note first and can edit it. The new session takes the same worktree
 * and branch. Task claims of the old session stay where they are.
 */
export function ReplaceSessionButton({ session, hostId }: { session: WorkspaceSession; hostId?: string }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button type="button" size="sm" variant="secondary" onClick={() => setOpen(true)} data-testid="replace-session">
				{t("chat.replace.action")}
			</Button>
			{open ? <ReplaceSessionDialog session={session} hostId={hostId ?? session.hostId} onClose={() => setOpen(false)} /> : null}
		</>
	);
}

function ReplaceSessionDialog({ session, hostId, onClose }: { session: WorkspaceSession; hostId?: string; onClose: () => void }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const preview = useQuery({
		queryKey: ["session-replacement", hostId ?? "", session.id],
		// The note is read once. Later saved changes must not replace the user's edits.
		staleTime: Infinity,
		gcTime: 0,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/replacement", {
				params: { path: { sessionId: session.id } },
			});
			if (error || !data) throw apiErrorException(error, t("chat.replace.unavailable"));
			return data;
		},
	});
	const [note, setNote] = useState("");
	const filled = useRef(false);
	useEffect(() => {
		if (preview.data?.note && !filled.current) {
			filled.current = true;
			setNote(preview.data.note);
		}
	}, [preview.data?.note]);
	// One id per dialog, so a retried click returns the session the first click made.
	const requestId = useRef(crypto.randomUUID());
	const start = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/replace", {
				params: { path: { sessionId: session.id } },
				body: { clientRequestId: requestId.current, note },
			});
			if (error || !data) throw apiErrorException(error, t("chat.replace.failed"));
			return data;
		},
		onSuccess: (data) => {
			void queryClient.invalidateQueries({ queryKey: ["session-replacement"] });
			onClose();
			void navigate(sessionNavigateTarget(session.workspaceId, data.sessionId, session.hostId));
		},
	});
	const refusal = preview.data && !preview.data.allowed ? (preview.data.refusal?.message ?? t("chat.replace.unavailable")) : undefined;
	const ready = Boolean(preview.data?.allowed) && note.trim() !== "" && !start.isPending;
	const claims = preview.data?.claims ?? [];

	return (
		<Dialog open onOpenChange={(next) => { if (!next && !start.isPending) onClose(); }}>
			<DialogContent className="max-w-2xl" data-testid="replace-session-dialog">
				<DialogHeader>
					<DialogTitle>{t("chat.replace.title")}</DialogTitle>
					<DialogDescription>{t("chat.replace.description")}</DialogDescription>
				</DialogHeader>
				{preview.isPending ? <p className="text-xs text-muted-foreground" role="status">{t("chat.replace.loading")}</p> : null}
				{preview.error ? <p className="text-xs text-destructive" role="alert">{preview.error.message}</p> : null}
				{refusal ? <p className="text-xs text-destructive" role="alert">{refusal}</p> : null}
				{preview.data?.allowed ? (
					<div className="flex flex-col gap-3">
						<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
							<dt className="text-muted-foreground">{t("chat.replace.branch")}</dt>
							<dd className="min-w-0 break-all font-mono">{preview.data.branch}</dd>
							<dt className="text-muted-foreground">{t("chat.replace.worktree")}</dt>
							<dd className="min-w-0 break-all font-mono">{preview.data.workspacePath}</dd>
						</dl>
						<div className="flex flex-col gap-1" data-testid="replace-session-claims">
							<strong className="text-xs font-medium">{t("chat.replace.claims")}</strong>
							{preview.data.claimsUnknown ? (
								<p className="text-xs text-muted-foreground">{t("chat.replace.claimsUnknown")}</p>
							) : claims.length === 0 ? (
								<p className="text-xs text-muted-foreground">{t("chat.replace.claimsNone")}</p>
							) : (
								<>
									<ul className="text-xs">
										{claims.map((claim) => (
											<li key={claim.id}>{claim.id} {claim.title} ({claim.state})</li>
										))}
									</ul>
									<p className="text-xs text-muted-foreground">{t("chat.replace.claimsStay")}</p>
								</>
							)}
						</div>
						<div className="flex flex-col gap-1">
							<label className="text-xs font-medium" htmlFor="replace-session-note">{t("chat.replace.note")}</label>
							<textarea
								id="replace-session-note"
								value={note}
								onChange={(event) => setNote(event.target.value)}
								className="min-h-56 w-full resize-y rounded-md border border-transparent bg-input/50 px-3 py-2 font-mono text-xs leading-5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
							/>
						</div>
					</div>
				) : null}
				{start.error ? <p className="text-xs text-destructive" role="alert">{start.error.message}</p> : null}
				<DialogFooter className="flex-row justify-end gap-2">
					<Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={start.isPending}>
						{t("confirm.cancel")}
					</Button>
					<Button type="button" size="sm" variant="primary" onClick={() => start.mutate()} disabled={!ready}>
						{start.isPending ? t("chat.replace.starting") : t("chat.replace.start")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
