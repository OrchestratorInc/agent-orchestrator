import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { accountHostsKey, useAccountHosts } from "../hooks/useAccountHosts";
import { useCloudCp } from "../hooks/useCloudCp";
import { useCloudOrg } from "../hooks/useCloudOrg";
import { setAccountHostCloudAccess } from "../lib/account-remote-hosts";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { aoBridge } from "../lib/bridge";
import { useUiStore } from "../stores/ui-store";
import { CloudMark } from "./CloudMark";
import { fetchMobileStatus, mobileStatusQueryKey } from "./settings/ConnectMobileContent";
import { Button } from "./ui/button";

const POLL_MS = 5_000;
const requestsKey = ["cloud-access-requests"] as const;

type Answer = "deny" | "allow" | "always";

async function fetchRequests() {
	const { data, error } = await apiClient.GET("/api/v1/cloud-access-requests");
	if (error || !data) throw apiErrorException(error);
	return data.requests;
}

/** Asks the person at this computer whether a Cloud session may use it. Never takes focus, so typing can't answer it. */
export function CloudAccessPrompt() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { client, ready, baseUrl } = useCloudCp();
	const { org } = useCloudOrg();
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const hosts = useAccountHosts(baseUrl, ready);
	const status = useQuery({ queryKey: mobileStatusQueryKey, queryFn: fetchMobileStatus, enabled: ready });
	const level = ready ? hosts.data?.find((host) => host.hostId === status.data?.hostId)?.cloudAccess : undefined;
	const requests = useQuery({
		queryKey: requestsKey,
		queryFn: fetchRequests,
		enabled: level === "start" || level === "full",
		refetchInterval: level === "start" && POLL_MS,
		refetchIntervalInBackground: true,
	});
	const waiting = level === "start" ? requests.data : undefined;

	const notified = useRef(new Set<string>());
	useEffect(() => {
		for (const { sessionId, name, projectName, request } of waiting ?? []) {
			if (notified.current.has(sessionId)) continue;
			void aoBridge.notifications.show({
				id: `cloud-access:${sessionId}`,
				title: t("cloudAccess.title", { name: name || projectName }),
				body: request,
				type: "needs_input",
			});
		}
		notified.current = new Set(waiting?.map((ask) => ask.sessionId));
	}, [waiting, t]);

	const answer = useMutation({
		mutationFn: async ({ choice, sessionIds }: { choice: Answer; sessionIds: string[] }) => {
			if (choice === "always") {
				await setAccountHostCloudAccess(baseUrl, status.data?.hostId ?? "", "full");
				return;
			}
			const allow = choice !== "deny";
			for (const cloudSessionId of sessionIds) {
				const { error } = await apiClient.POST("/api/v1/cloud-access-requests/{cloudSessionId}", { params: { path: { cloudSessionId } }, body: { allow } });
				if (error) throw apiErrorException(error);
				await client.sendSessionMessage(org?.id ?? "", cloudSessionId, { text: t(allow ? "cloudAccess.allowedMessage" : "cloudAccess.deniedMessage") })
					.catch(() => showGlobalToast(t("cloudAccess.notTold"), t("cloudAccess.notToldBody"), "error"));
			}
		},
		onSettled: () => Promise.all([
			queryClient.invalidateQueries({ queryKey: requestsKey }),
			queryClient.invalidateQueries({ queryKey: accountHostsKey(baseUrl) }),
		]),
	});

	const { mutate } = answer;
	useEffect(() => {
		if (level === "full" && requests.data?.length) mutate({ choice: "allow", sessionIds: requests.data.map((ask) => ask.sessionId) });
	}, [level, requests.data, mutate]);

	const current = waiting?.[0];
	if (!current) return null;
	const reply = (choice: Answer) => mutate({ choice, sessionIds: [current.sessionId] });
	return (
		<section
			aria-label={t("cloudAccess.title", { name: current.name || current.projectName })}
			className="animate-in fade-in-0 slide-in-from-bottom-1 duration-moderate fixed bottom-3 left-3 z-[calc(var(--z-overlay)+1)] flex w-[min(380px,calc(100vw-24px))] flex-col gap-3 rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface p-3 text-sm shadow-lg"
		>
			<div role="status" className="flex items-start gap-2.5">
				<CloudMark />
				<div className="flex min-w-0 flex-col gap-0.5">
					<p className="font-medium text-foreground">{t("cloudAccess.title", { name: current.name || current.projectName })}</p>
					<p className="text-xs text-muted-foreground">{current.projectName}</p>
				</div>
			</div>
			{current.request ? <p className="line-clamp-4 whitespace-pre-wrap break-words text-foreground">{current.request}</p> : null}
			{current.outsideFeedback ? <p className="text-xs leading-snug text-warning">{t("cloudAccess.outsideFeedback")}</p> : null}
			<p className="text-xs leading-snug text-muted-foreground">{t("cloudAccess.scope")}</p>
			{answer.error ? <p role="alert" className="text-xs leading-snug text-error">{answer.error.message}</p> : null}
			<div className="flex flex-wrap justify-end gap-2">
				<Button type="button" size="sm" variant="ghost" disabled={answer.isPending} onClick={() => reply("deny")}>{t("cloudAccess.deny")}</Button>
				<Button type="button" size="sm" variant="secondary" disabled={answer.isPending} onClick={() => reply("always")}>{t("cloudAccess.always")}</Button>
				<Button type="button" size="sm" variant="accent" disabled={answer.isPending} onClick={() => reply("allow")}>{t("cloudAccess.allow")}</Button>
			</div>
		</section>
	);
}
