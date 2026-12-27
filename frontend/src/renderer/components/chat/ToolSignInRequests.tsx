import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound } from "@/components/app-icons";
import { useCloudCp } from "../../hooks/useCloudCp";
import type { CloudCpToolSignInRequest } from "../../lib/cloud-cp/types";
import { describeCloudError } from "../../lib/cloud-error-copy";
import { ToolSignInDialog, canSignInToTool, toolLabel } from "../ToolSignInDialog";
import { Button } from "../ui/button";

const REQUESTS_REFRESH_MS = 5 * 60_000;

export function ToolSignInRequests({ orgId, projectId, sessionId, version }: { orgId: string; projectId: string; sessionId: string; version?: string }) {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const queryKey = useMemo(() => ["cloud-tool-sign-in-requests", baseUrl, userId, orgId, sessionId], [baseUrl, orgId, sessionId, userId]);
	const { data } = useQuery({
		queryKey,
		enabled: ready,
		retry: 1,
		refetchInterval: REQUESTS_REFRESH_MS,
		queryFn: ({ signal }) => client.listToolSignInRequests(orgId, sessionId, { signal }),
	});
	const seenVersion = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (seenVersion.current === version) return;
		seenVersion.current = version;
		void queryClient.invalidateQueries({ queryKey });
	}, [queryClient, queryKey, version]);
	const refresh = () => queryClient.invalidateQueries({ queryKey });
	return data?.requests.map((request) => (
		<ToolSignInRequestRow key={request.id} orgId={orgId} projectId={projectId} sessionId={sessionId} request={request} onAnswered={() => void refresh()} />
	)) ?? null;
}

function ToolSignInRequestRow({ orgId, projectId, sessionId, request, onAnswered }: {
	orgId: string;
	projectId: string;
	sessionId: string;
	request: CloudCpToolSignInRequest;
	onAnswered: () => void;
}) {
	const { t } = useTranslation();
	const { client } = useCloudCp();
	const [open, setOpen] = useState(false);
	const [declining, setDeclining] = useState(false);
	const [error, setError] = useState("");
	const known = canSignInToTool(request.tool);
	const canShare = request.canShareWithProject && request.tool !== "aws";
	const canAnswer = request.canSignIn || canShare;

	const decline = async () => {
		setDeclining(true);
		setError("");
		try {
			await client.declineToolSignInRequest(orgId, sessionId, request.id);
			onAnswered();
		} catch (caught) {
			setError(describeCloudError(caught, t, t("toolSignIn.failed")).summary);
			setDeclining(false);
		}
	};

	return (
		<div data-composer-notice data-neutral-composer-notice data-testid="tool-sign-in-request" className="flex min-w-0 items-start gap-2 rounded-t-(--radius-chat-composer) border-b border-border bg-surface px-3 py-2 text-xs" role="status">
			<KeyRound aria-hidden="true" className="mt-px size-icon-sm shrink-0 text-muted-foreground" />
			<div className="min-w-0 flex-1">
				<p className="font-medium text-foreground">{t("toolSignIn.requested", { tool: toolLabel(request.tool) })}</p>
				<p className="line-clamp-3 break-words text-muted-foreground">{t("toolSignIn.agentSays", { reason: request.reason })}</p>
				{canAnswer ? null : <p className="text-muted-foreground">{t(request.tool === "aws" ? "toolSignIn.cannotAnswerPersonal" : "toolSignIn.cannotAnswer")}</p>}
				{canAnswer && !known ? <p className="text-muted-foreground">{t("toolSignIn.unknownTool")}</p> : null}
				{error ? <p className="text-destructive" role="alert">{error}</p> : null}
			</div>
			{canAnswer ? (
				<div className="flex shrink-0 items-center gap-1">
					<Button type="button" variant="ghost" size="sm" disabled={declining} onClick={() => void decline()}>{t("toolSignIn.notNow")}</Button>
					{known ? <Button type="button" variant="secondary" size="sm" disabled={declining} onClick={() => setOpen(true)}>{t("toolSignIn.signIn")}</Button> : null}
				</div>
			) : null}
			{open ? (
				<ToolSignInDialog
					orgId={orgId}
					tool={request.tool}
					projectId={projectId}
					audiences={[...(request.canSignIn ? ["personal" as const] : []), ...(canShare ? ["project" as const] : [])]}
					onClose={() => setOpen(false)}
					onSignedIn={onAnswered}
				/>
			) : null}
		</div>
	);
}
