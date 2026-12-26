import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { aoBridge } from "../../lib/bridge";
import type { CloudCpSlackBotResponse, CloudCpSlackConnectionResponse, CloudCpUpdateSlackBotRequest } from "../../lib/cloud-cp";
import { slackBotQueryKey, slackConnectionQueryKey, slackErrorMessage, slackKeepsApp, startSlackAttempt } from "../../lib/slack-connect";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/** How often a bot Slack is still making or deleting is read again. */
const BOT_POLL_MS = 3_000;

function useSlack(orgId: string) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp();
	const scope = { baseUrl, userId, orgId };
	const connectionKey = slackConnectionQueryKey(scope);
	const connectionQuery = useQuery({
		queryKey: connectionKey,
		enabled: ready && orgId !== "",
		retry: false,
		refetchOnWindowFocus: true,
		queryFn: ({ signal }) => client.getSlackConnection(orgId, { signal }),
	});
	const errorOf = (error: unknown) => (error ? slackErrorMessage(error, t, t("settings.slack.tryAgain")) : undefined);
	return { client, ready, scope, connectionKey, connectionQuery, errorOf };
}

function LoadState({ ready, error }: { ready: boolean; error: string | undefined }) {
	const { t } = useTranslation();
	if (error) return <div className="settings-row-bar text-xs text-destructive" role="alert">{error}</div>;
	return <div className="settings-row-bar text-sm text-muted-foreground">{ready ? t("common.loading") : t("settings.slack.signInFirst")}</div>;
}

/** The person's own Slack workspace, in the organization they are using. */
export function PersonalSlackSection({ title, titleHidden }: { title: string; titleHidden?: boolean }) {
	const orgId = useCloudOrg().org?.id ?? "";
	return <SlackWorkspaceSection orgId={orgId} title={title} titleHidden={titleHidden} />;
}

function SlackWorkspaceSection({ orgId, title, titleHidden }: { orgId: string; title: string; titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { client, ready, scope, connectionKey, connectionQuery, errorOf } = useSlack(orgId);
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const connection = connectionQuery.data?.connection;
	const team = connection?.teamName ?? "";

	const connect = useMutation({
		mutationFn: async () => {
			const page = startSlackAttempt(await client.authorizeSlack(orgId), scope);
			await aoBridge.app.openExternal(page);
		},
	});
	const disconnect = useMutation({
		mutationFn: () => client.disconnectSlack(orgId),
		onSuccess: () => {
			queryClient.setQueryData<CloudCpSlackConnectionResponse>(connectionKey, { connection: null });
			connect.reset();
			setConfirming(false);
		},
	});

	const connectButton = (label: string) => (
		<Button loading={connect.isPending} onClick={() => connect.mutate()} size="sm" type="button" variant="secondary">{label}</Button>
	);
	const note = (): ReactNode => {
		if (connect.error) return <span className="text-error" role="alert">{errorOf(connect.error)}</span>;
		if (connect.isSuccess && (!connection || connection.reconnect)) return <span role="status">{t("settings.slack.finishInBrowser")}</span>;
		if (!connection) return t("settings.slack.notConnected");
		return connection.reconnect ? <span className="text-warning">{t("settings.slack.reconnectNeeded")}</span> : t("settings.slack.connected");
	};

	return (
		<SettingsSection title={title} titleHidden={titleHidden} sectionId="slack-workspace" grouped>
			{!connectionQuery.data ? <LoadState ready={ready} error={errorOf(connectionQuery.error)} /> : (
				<SettingsRow activatesControl={!connection} label={connection ? team : t("settings.slack.noWorkspace")} description={note()}>
					<div className="flex items-center gap-1">
						{!connection ? connectButton(t("settings.slack.connect")) : null}
						{connection?.reconnect ? connectButton(t("settings.slack.reconnect")) : null}
						{connection ? (
							<Button onClick={() => { disconnect.reset(); setConfirming(true); }} size="sm" type="button" variant="quiet">{t("settings.slack.disconnect")}</Button>
						) : null}
					</div>
				</SettingsRow>
			)}
			<ConfirmDialog
				open={confirming}
				title={t("settings.slack.disconnectTitle", { team })}
				description={t("settings.slack.disconnectDescription")}
				confirmLabel={t("settings.slack.disconnect")}
				destructive
				busy={disconnect.isPending}
				error={errorOf(disconnect.error)}
				onConfirm={() => disconnect.mutate()}
				onOpenChange={setConfirming}
			/>
		</SettingsSection>
	);
}

/** The person's Slack workspace, and the bot this orchestrator has in it. */
export function SlackSection({ orgId, projectId, orchestratorName }: { orgId: string; projectId: string; orchestratorName: string }) {
	const { t } = useTranslation();
	const { client, ready, scope, connectionKey, connectionQuery, errorOf } = useSlack(orgId);
	const queryClient = useQueryClient();
	const botKey = slackBotQueryKey(scope, projectId);
	const [removing, setRemoving] = useState(false);
	const botQuery = useQuery<CloudCpSlackBotResponse>({
		queryKey: botKey,
		enabled: ready,
		retry: false,
		refetchInterval: (query) => {
			const state = query.state.data?.bot?.state;
			return state === "creating" || state === "deleting" ? BOT_POLL_MS : false;
		},
		queryFn: ({ signal }) => client.getSlackBot(orgId, projectId, { signal }),
	});
	const connection = connectionQuery.data?.connection;
	const team = connection?.teamName ?? "Slack";
	const bot = botQuery.data?.bot;
	const name = bot?.name ?? orchestratorName;
	const setBot = (response: CloudCpSlackBotResponse) => queryClient.setQueryData(botKey, response);
	// A failed change may have reached Slack, and a refused connection shows as one to renew.
	const reread = () => Promise.all([botKey, connectionKey].map((queryKey) => queryClient.invalidateQueries({ queryKey })));

	const add = useMutation({ mutationFn: () => client.createSlackBot(orgId, projectId), onSuccess: setBot, onError: reread });
	const change = useMutation({
		mutationFn: (rules: CloudCpUpdateSlackBotRequest) => client.updateSlackBot(orgId, projectId, rules),
		onSuccess: setBot,
		onError: reread,
	});
	const remove = useMutation({
		mutationFn: (forget: boolean) => client.deleteSlackBot(orgId, projectId, { forget }),
		onSuccess: () => {
			setBot({ bot: null });
			add.reset();
			change.reset();
			setRemoving(false);
		},
		onError: reread,
	});
	const forget = remove.variables === true || slackKeepsApp(remove.error);
	const rules = { teammates: bot?.teammates ?? false, channels: bot?.channels ?? true, ...(change.isPending ? change.variables : {}) };

	const note = (): ReactNode => {
		if (bot?.state === "creating" || (!bot && add.isPending)) return <span role="status">{t("settings.slack.creating")}</span>;
		if (bot?.state === "deleting") return <span role="status">{t("settings.slack.deleting")}</span>;
		if (bot) return t(rules.channels ? "settings.slack.active" : "settings.slack.activeDirect", { team });
		if (add.error) return <span className="text-error" role="alert">{errorOf(add.error)}</span>;
		return connection ? t("settings.slack.addDescription", { name: orchestratorName, team }) : t("settings.slack.connectFirst");
	};

	return (
		<>
			<SlackWorkspaceSection orgId={orgId} title={t("settings.slack.workspace")} />
			<SettingsSection title={t("settings.slack.bot")} sectionId="slack-bot" grouped>
				{!botQuery.data ? <LoadState ready={ready} error={errorOf(botQuery.error)} /> : (
					<SettingsRow activatesControl={!bot} label={name} description={note()}>
						{!bot ? (
							<Button disabled={!connection || connection.reconnect} loading={add.isPending} onClick={() => add.mutate()} size="sm" type="button" variant="secondary">{t("settings.slack.add")}</Button>
						) : bot.state !== "creating" ? (
							<Button onClick={() => { remove.reset(); setRemoving(true); }} size="sm" type="button" variant="destructive-ghost">{t("settings.slack.remove")}</Button>
						) : null}
					</SettingsRow>
				)}
				{bot?.state === "active" ? (
					<>
						<SettingsRow label={t("settings.slack.teammates")} description={t("settings.slack.teammatesDescription")}>
							<Switch aria-label={t("settings.slack.teammates")} checked={rules.teammates} disabled={change.isPending} onCheckedChange={(teammates) => change.mutate({ teammates })} />
						</SettingsRow>
						<SettingsRow label={t("settings.slack.channels")} description={t("settings.slack.channelsDescription")}>
							<Switch aria-label={t("settings.slack.channels")} checked={rules.channels} disabled={change.isPending} onCheckedChange={(channels) => change.mutate({ channels })} />
						</SettingsRow>
						{change.error ? <div className="settings-row-bar text-xs text-destructive" role="alert">{errorOf(change.error)}</div> : null}
					</>
				) : null}
			</SettingsSection>
			<ConfirmDialog
				open={removing}
				title={t(forget ? "settings.slack.forgetTitle" : "settings.slack.removeTitle", { name })}
				description={t(forget ? "settings.slack.forgetDescription" : "settings.slack.removeDescription")}
				confirmLabel={t(forget ? "settings.slack.forget" : "settings.slack.remove")}
				initialFocus="cancel"
				destructive
				busy={remove.isPending}
				error={errorOf(remove.error)}
				onConfirm={() => remove.mutate(forget)}
				onOpenChange={setRemoving}
			/>
		</>
	);
}
