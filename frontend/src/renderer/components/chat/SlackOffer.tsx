import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Slack } from "@/components/app-icons";
import { useCloudOffering } from "../../hooks/useCloudOffering";
import { samePlace, slackLinkFirst, useAddSlackBot, useConnectSlack, useSlack } from "../../hooks/useSlack";
import { useSlackOrchestrators } from "../../hooks/useSlackOrchestrators";
import { useWorkspaceQuery } from "../../hooks/useWorkspaceQuery";
import { aoBridge } from "../../lib/bridge";
import { SLACK_FEATURE } from "../../lib/cloud-offering";
import { dismissSlackInvite, slackBotPage, slackInviteDismissed } from "../../lib/slack-connect";
import { useUiStore } from "../../stores/ui-store";
import { SlackAddButton } from "../SlackAddButton";
import { Button } from "../ui/button";

type OrchestratorPlace = { projectId: string; hostId?: string };

/** The person's own orchestrator of this chat where they may use Slack, and how it stands there. Undefined for anyone else's, and until it is known. */
function useSlackHere({ projectId, hostId }: OrchestratorPlace) {
	const workspace = useWorkspaceQuery().data?.find((one) => one.id === projectId && one.hostId === hostId);
	const offering = useCloudOffering(true, workspace?.cloudOrgId);
	const orgId = (offering.features.includes(SLACK_FEATURE) && (workspace?.cloudOrgId ?? offering.org?.id)) || "";
	const { orchestrators, loading } = useSlackOrchestrators(orgId);
	const slack = useSlack(orgId);
	const orchestrator = orchestrators.find((one) => one.projectId === projectId && one.remoteHostId === hostId);
	if (!orgId || loading || !orchestrator) return undefined;
	const { place } = orchestrator;
	return {
		orgId,
		scope: slack.scope,
		errorOf: slack.errorOf,
		orchestrator,
		error: slack.errorOf((slack.connectionQuery.data ? null : slack.connectionQuery.error) ?? (slack.botsQuery.data ? null : slack.botsQuery.error)),
		/** Read again after it failed. */
		retrying: [slack.connectionQuery, slack.botsQuery].some((query) => !query.data && !query.error && query.errorUpdateCount > 0),
		read: slack.connectionQuery.data !== undefined && slack.botsQuery.data !== undefined,
		connections: slack.connections,
		bot: place && slack.botsQuery.data?.bots.find((one) => samePlace(one, place)),
		retry: () => Promise.all([slack.connectionQuery.refetch(), slack.botsQuery.refetch()]),
	};
}

type SlackHere = NonNullable<ReturnType<typeof useSlackHere>>;

function SlackFrame({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
	return (
		<section aria-label={title} className="my-1 flex w-full max-w-xl flex-wrap items-center justify-between gap-3 rounded-(--radius-chat-bubble) bg-card p-3 ring-1 ring-border" data-slack-offer="">
			<div className="flex min-w-0 flex-1 basis-60 items-start gap-2.5">
				<Slack aria-hidden="true" className="mt-0.5 size-icon-md shrink-0 text-muted-foreground" />
				<div className="flex min-w-0 flex-col gap-0.5">
					<p className="text-sm font-medium text-foreground">{title}</p>
					{note}
				</div>
			</div>
			<div className="flex items-center gap-1.5">{children}</div>
		</section>
	);
}

/** One step at a time: link the computer, connect a workspace, add the bot. */
function SlackOfferCard({ here, title, body, onAdd, onDismiss }: { here: SlackHere; title: string; body: string; onAdd?: () => void; onDismiss?: () => void }) {
	const { t } = useTranslation();
	const { orgId, orchestrator, connections, bot, errorOf } = here;
	const { computer, place } = orchestrator;
	const connect = useConnectSlack(orgId, connections[0]?.teamId);
	const add = useAddSlackBot(orgId);
	const linkFirst = computer && slackLinkFirst(t, computer);
	const usable = connections.filter((one) => !one.reconnect);
	const needsConnection = usable.length === 0;
	// A failed answer may have made the bot anyway.
	const failure = here.error ?? (bot ? undefined : errorOf(needsConnection ? connect.error : add.error));
	const status = here.error ? undefined
		: here.retrying ? t("common.loading")
		: linkFirst ? undefined
		: needsConnection ? (connect.isSuccess ? t("settings.slack.finishInBrowser") : undefined)
		: bot?.state === "deleting" ? t("settings.slack.deleting")
		: bot || add.isPending ? t("settings.slack.creating")
		: undefined;
	const action = () => {
		if (here.error || here.retrying) return <Button loading={here.retrying} onClick={() => void here.retry()} size="sm" type="button" variant="secondary">{t("settings.compute.retry")}</Button>;
		if (linkFirst) return computer?.here ? <Button onClick={() => useUiStore.getState().openGlobalSettings("remoteHosts")} size="sm" type="button" variant="secondary">{t("settings.title")}</Button> : null;
		if (needsConnection) return <Button loading={connect.isPending} onClick={() => connect.mutate()} size="sm" type="button" variant="primary">{t(connections.length > 0 ? "settings.slack.reconnect" : "settings.slack.connect")}</Button>;
		if (bot || !place) return null;
		return <SlackAddButton connections={usable} loading={add.isPending} onAdd={(teamId) => { onAdd?.(); add.mutate({ at: place, teamId }); }} variant="primary" />;
	};
	return (
		<SlackFrame title={title} note={failure ? <p className="text-xs leading-snug text-destructive" role="alert">{failure}</p> : <p className="text-xs leading-snug text-muted-foreground" role={status ? "status" : undefined}>{status ?? linkFirst ?? body}</p>}>
			{onDismiss && !bot && !add.isPending ? <Button onClick={onDismiss} size="sm" type="button" variant="quiet">{t("cloudSuggest.notNow")}</Button> : null}
			{action()}
		</SlackFrame>
	);
}

/** Where the user asked for Slack before the orchestrator was there: what adds it, for its owner. */
export function SlackNeeded(place: OrchestratorPlace) {
	const { t } = useTranslation();
	const here = useSlackHere(place);
	if (!here || (!here.read && !here.error && !here.retrying)) return null;
	const { name } = here.orchestrator;
	const connected = here.connections.length > 0;
	if (connected && here.bot?.state === "active" && here.orchestrator.computer?.linked !== false) {
		return (
			<p className="flex min-w-0 items-center gap-1.5 py-1 text-xs text-muted-foreground" data-slack-offer="done">
				<Slack aria-hidden="true" className="size-icon-sm shrink-0" />
				<span className="min-w-0">{t("chat.slack.askAgain", { name })}</span>
			</p>
		);
	}
	return <SlackOfferCard key={here.orgId} here={here} title={connected ? t("chat.slack.addTitle", { name }) : t("chat.slack.connectTitle")} body={t("chat.slack.neededBody", { name })} />;
}

/** Tells the owner of a new orchestrator that it can be in Slack too, until it is or they say not now. */
export function SlackInvite(place: OrchestratorPlace) {
	const here = useSlackHere(place);
	const [, setDismissed] = useState(0);
	const [added, setAdded] = useState(false);
	const { t } = useTranslation();
	if (!here?.read || !here.orchestrator.place) return null;
	const { connections, bot, scope } = here;
	const { name, place: at } = here.orchestrator;
	if (slackInviteDismissed(scope, at) || (bot && !added)) return null;
	if (bot?.state === "active") {
		const teamId = bot.teamId ?? connections[0]?.teamId;
		return (
			<SlackFrame title={t("chat.slack.added", { name })}>
				{bot.appId && teamId ? <Button onClick={() => void aoBridge.app.openExternal(slackBotPage(bot.appId!, teamId))} size="sm" type="button" variant="secondary">{t("settings.slack.openInSlack")}</Button> : null}
			</SlackFrame>
		);
	}
	return (
		<SlackOfferCard
			key={here.orgId}
			here={here}
			title={t("chat.slack.inviteTitle", { name })}
			body={t("chat.slack.inviteBody")}
			onAdd={() => setAdded(true)}
			onDismiss={() => {
				dismissSlackInvite(scope, at);
				setDismissed((times) => times + 1);
			}}
		/>
	);
}
