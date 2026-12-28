import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { accountHostsKey, useAccountHosts } from "../hooks/useAccountHosts";
import { useCloudCp } from "../hooks/useCloudCp";
import { useEdgeFadeRef } from "../hooks/useEdgeFade";
import { setAccountHostCloudAccess } from "../lib/account-remote-hosts";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { trackCloudTurn } from "../lib/cloud-sent-messages";
import { apiErrorException } from "../lib/api-error-exception";
import { aoBridge } from "../lib/bridge";
import { useUiStore } from "../stores/ui-store";
import { CloudMark } from "./CloudMark";
import { Folded } from "./chat/WorkerUpdates";
import { fetchMobileStatus, mobileStatusQueryKey } from "./settings/ConnectMobileContent";
import { Button } from "./ui/button";

const POLL_MS = 5_000;
const NOTIFICATION_CHARS = 500;
const requestsKey = ["cloud-access-requests"] as const;

type Answer = "deny" | "allow" | "always";
type Ask = components["schemas"]["CloudAccessRequest"];

const askKey = ({ sessionId, outsideFeedback }: Ask) => `${sessionId}:${outsideFeedback}`;

async function fetchRequests() {
	const { data, error } = await apiClient.GET("/api/v1/cloud-access-requests");
	if (error || !data) throw apiErrorException(error);
	return data.requests;
}

/** Asks the person at this computer whether a Cloud session may use it. Never takes focus, so typing can't answer it. */
export function CloudAccessPrompt() {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const fadeRequest = useEdgeFadeRef<HTMLDivElement>();
	const { client, ready, baseUrl } = useCloudCp();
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
		for (const ask of waiting ?? []) {
			if (notified.current.has(askKey(ask))) continue;
			void aoBridge.notifications.show({
				id: `cloud-access:${askKey(ask)}`,
				title: t("cloudAccess.title", { name: ask.name || ask.projectName }),
				body: ask.request && `“${ask.request.slice(0, NOTIFICATION_CHARS)}”`,
				type: "needs_input",
			});
		}
		notified.current = new Set(waiting?.map(askKey));
	}, [waiting, t]);

	const answer = useMutation({
		mutationFn: async ({ choice, asks }: { choice: Answer; asks: Ask[] }) => {
			if (choice === "always") {
				await setAccountHostCloudAccess(baseUrl, status.data?.hostId ?? "", "full");
				return;
			}
			const allow = choice !== "deny";
			for (const { sessionId: cloudSessionId, orgId, outsideFeedback } of asks) {
				const { error } = await apiClient.POST("/api/v1/cloud-access-requests/{cloudSessionId}", { params: { path: { cloudSessionId } }, body: { allow, outsideFeedback } });
				if (error) throw apiErrorException(error);
				await trackCloudTurn(queryClient, orgId, cloudSessionId,
					client.sendSessionMessage(orgId, cloudSessionId, { text: t(allow ? "cloudAccess.allowedMessage" : "cloudAccess.deniedMessage") }))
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
		if (level === "full" && requests.data?.length) mutate({ choice: "allow", asks: requests.data });
	}, [level, requests.data, mutate]);

	const current = waiting?.[0];
	if (!current) return null;
	const reply = (choice: Answer) => mutate({ choice, asks: [current] });
	return (
		<section
			data-browser-native-overlay="true"
			data-state="open"
			aria-label={t("cloudAccess.title", { name: current.name || current.projectName })}
			// oxlint-disable-next-line shadcn/no-arbitrary-values -- the toasts' layer, above dialogs
			className="animate-in fade-in-0 slide-in-from-bottom-1 duration-moderate fixed bottom-3 left-3 z-[calc(var(--z-overlay)+1)] flex w-96 flex-col gap-3 rounded-panel border border-border-strong bg-settings-menu p-3 text-sm shadow-lg"
		>
			<div role="status" className="flex items-start gap-2.5">
				<CloudMark />
				<div className="flex min-w-0 flex-col gap-0.5">
					<p className="font-medium text-foreground">{t("cloudAccess.title", { name: current.name || current.projectName })}</p>
					<p className="text-xs text-muted-foreground">{current.projectName}</p>
				</div>
			</div>
			{current.request ? (
				<div className="flex flex-col gap-1">
					<p className="truncate text-xs text-muted-foreground">{t("cloudAccess.requestFrom", { name: current.name || current.projectName })}</p>
					<blockquote className="border-l-2 border-border-strong pl-2.5">
						<div key={askKey(current)} ref={fadeRequest} className="edge-fade harness-list-scrollbar max-h-80 overflow-y-auto overscroll-contain pr-2">
							<Folded watch={current.request}><p className="whitespace-pre-wrap break-words text-foreground">{current.request}</p></Folded>
						</div>
					</blockquote>
				</div>
			) : null}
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
