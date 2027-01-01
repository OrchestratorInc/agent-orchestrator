import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { aoBridge } from "../lib/bridge";
import type { CloudCpSlackBot, CloudCpSlackBotList, CloudCpSlackBotPlace, CloudCpSlackConnectionResponse } from "../lib/cloud-cp";
import { slackBotsQueryKey, slackConnectionQueryKey, slackConnectionsOf, slackErrorMessage, startSlackAttempt } from "../lib/slack-connect";
import { useCloudCp } from "./useCloudCp";
import type { SlackComputer } from "./useSlackOrchestrators";

/** How often a bot Slack is still making or deleting is read again. */
const BOT_POLL_MS = 3_000;

function useSlackScope(orgId: string) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const scope = { baseUrl, userId, orgId };
	const errorOf = (error: unknown) => (error ? slackErrorMessage(error, t, t("settings.slack.tryAgain")) : undefined);
	return { client, ready, scope, connectionKey: slackConnectionQueryKey(scope), botsKey: slackBotsQueryKey(scope), errorOf };
}

/** The person's Slack workspaces in an organization, and their bots. */
export function useSlack(orgId: string) {
	const slack = useSlackScope(orgId);
	const { client, ready, connectionKey, botsKey } = slack;
	const connectionQuery = useQuery<CloudCpSlackConnectionResponse>({
		queryKey: connectionKey,
		enabled: ready && orgId !== "",
		retry: false,
		refetchOnWindowFocus: true,
		queryFn: ({ signal }) => client.getSlackConnection(orgId, { signal }),
	});
	const botsQuery = useQuery<CloudCpSlackBotList>({
		queryKey: botsKey,
		enabled: ready && orgId !== "",
		retry: false,
		refetchOnWindowFocus: true,
		refetchInterval: (query) => query.state.data?.bots.some((bot) => bot.state !== "active") ? BOT_POLL_MS : false,
		queryFn: ({ signal }) => client.listSlackBots(orgId, { signal }),
	});
	return { ...slack, connectionQuery, connections: slackConnectionsOf(connectionQuery.data), botsQuery };
}

export function samePlace(a: CloudCpSlackBotPlace, b: CloudCpSlackBotPlace) {
	return a.projectId === b.projectId && a.hostId === b.hostId;
}

/** Opens Slack's page to connect a workspace, teamId when it is one to renew. Slack answers SlackConnectHost. */
export function useConnectSlack(orgId: string, teamId?: string) {
	const { client, scope } = useSlackScope(orgId);
	return useMutation({
		mutationFn: async () => {
			const page = startSlackAttempt(await client.authorizeSlack(orgId, teamId), scope);
			await aoBridge.app.openExternal(page);
		},
	});
}

/** How a change to a bot reaches what is shown. */
export function useSlackBotWrites(orgId: string) {
	const { botsKey, connectionKey } = useSlackScope(orgId);
	const queryClient = useQueryClient();
	// The organization or account may change while a request runs: its result belongs to the one it started in.
	const onMutate = () => ({ botsKey, connectionKey });
	type StartedIn = ReturnType<typeof onMutate>;
	const setBot = async (started: StartedIn, at: CloudCpSlackBotPlace, next: CloudCpSlackBot | null) => {
		await queryClient.cancelQueries({ queryKey: started.botsKey });
		queryClient.setQueryData<CloudCpSlackBotList>(started.botsKey, (list) => ({ bots: [...(list?.bots ?? []).filter((one) => !samePlace(one, at)), ...(next ? [next] : [])] }));
		void queryClient.invalidateQueries({ queryKey: started.botsKey });
	};
	// A failed change may have reached Slack, and a refused connection shows as one to renew.
	const reread = (_error: unknown, _change: unknown, started: StartedIn = onMutate()) =>
		Promise.all([started.botsKey, started.connectionKey].map((queryKey) => queryClient.invalidateQueries({ queryKey })));
	return { onMutate, setBot, reread };
}

/** Gives an orchestrator its bot in one of the person's workspaces. */
export function useAddSlackBot(orgId: string) {
	const { client } = useSlackScope(orgId);
	const { onMutate, setBot, reread } = useSlackBotWrites(orgId);
	return useMutation({
		mutationFn: ({ at, teamId }: { at: CloudCpSlackBotPlace; teamId: string }) => client.createSlackBot(orgId, at, teamId),
		onMutate,
		onSuccess: ({ bot: made }, { at }, started) => setBot(started, at, made),
		onError: reread,
	});
}

/** What to turn on first for a computer that is not linked to the account. */
export function slackLinkFirst(t: TFunction, computer: SlackComputer): string | undefined {
	if (computer.linked) return undefined;
	return t(computer.here ? "settings.slack.linkThisComputer" : "settings.slack.linkOtherComputer", { computer: computer.label, page: t("settings.remoteHosts"), setting: t("remote.shareThisComputer") });
}
