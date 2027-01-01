import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useCloudMeUserId } from "../../hooks/useCloudMeUserId";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { retryCloudRead } from "../../hooks/useTeams";
import { samePlace, slackLinkFirst, useAddSlackBot, useConnectSlack, useSlack, useSlackBotWrites } from "../../hooks/useSlack";
import { useSlackOrchestrators, type SlackOrchestrator } from "../../hooks/useSlackOrchestrators";
import { aoBridge } from "../../lib/bridge";
import type { CloudCpSlackBot, CloudCpSlackBotPlace, CloudCpSlackConnection, CloudCpSlackConnectionResponse, CloudCpUpdateSlackBotRequest } from "../../lib/cloud-cp";
import { slackBotsQueryKey, slackBotPage, slackErrorMessage, slackKeepsApp, withSlackConnection } from "../../lib/slack-connect";
import { useUiStore } from "../../stores/ui-store";
import { ConfirmDialog } from "../ConfirmDialog";
import { SlackAddButton } from "../SlackAddButton";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Switch } from "../ui/switch";
import { SettingsMenuTrigger } from "./SettingsMenuTrigger";
import { SettingsInlineInput, SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

function LoadState({ ready, error }: { ready: boolean; error: string | undefined }) {
	const { t } = useTranslation();
	if (error) return <div className="settings-row-bar text-xs text-destructive" role="alert">{error}</div>;
	return <div className="settings-row-bar text-sm text-muted-foreground">{ready ? t("common.loading") : t("settings.slack.signInFirst")}</div>;
}

/** A workspace the person connected, or without one the way to connect it. */
function SlackWorkspaceRow({ orgId, connection, label }: { orgId: string; connection?: CloudCpSlackConnection; label: string }) {
	const { t } = useTranslation();
	const { client, ready, connectionKey, errorOf } = useSlack(orgId);
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const connect = useConnectSlack(orgId, connection?.teamId);
	const disconnect = useMutation({
		mutationFn: (teamId: string) => client.disconnectSlack(orgId, teamId),
		onMutate: () => connectionKey,
		onSuccess: async (_gone, teamId, startedKey) => {
			await queryClient.cancelQueries({ queryKey: startedKey });
			queryClient.setQueryData<CloudCpSlackConnectionResponse>(startedKey, (known) => known && withSlackConnection(known, teamId, null));
			void queryClient.invalidateQueries({ queryKey: startedKey });
			setConfirming(false);
		},
		onError: (_error, _teamId, startedKey) => queryClient.invalidateQueries({ queryKey: startedKey }),
	});
	const note = (): ReactNode => {
		if (connect.error) return <span className="text-error" role="alert">{errorOf(connect.error)}</span>;
		if (connect.isSuccess && (!connection || connection.reconnect)) return <span role="status">{t("settings.slack.finishInBrowser")}</span>;
		if (!connection) return t("settings.slack.notConnected");
		return connection.reconnect ? <span className="text-warning">{t("settings.slack.reconnectNeeded")}</span> : t("settings.slack.connected");
	};
	return (
		<>
			<SettingsRow activatesControl={!connection} label={label} description={note()}>
				<div className="flex items-center gap-1">
					{!connection || connection.reconnect ? (
						<Button aria-label={connection && `${t("settings.slack.reconnect")}: ${label}`} disabled={!ready} loading={connect.isPending} onClick={() => connect.mutate()} size="sm" type="button" variant="secondary">{t(connection ? "settings.slack.reconnect" : "settings.slack.connect")}</Button>
					) : null}
					{connection ? (
						<Button aria-label={`${t("settings.slack.disconnect")}: ${label}`} onClick={() => { disconnect.reset(); setConfirming(true); }} size="sm" type="button" variant="quiet">{t("settings.slack.disconnect")}</Button>
					) : null}
				</div>
			</SettingsRow>
			{connection ? (
				<ConfirmDialog
					open={confirming}
					title={t("settings.slack.disconnectTitle", { team: label })}
					description={t("settings.slack.disconnectDescription", { team: label })}
					confirmLabel={t("settings.slack.disconnect")}
					destructive
					busy={disconnect.isPending}
					error={errorOf(disconnect.error)}
					onConfirm={() => disconnect.mutate(connection.teamId)}
					onOpenChange={setConfirming}
				/>
			) : null}
		</>
	);
}

function SlackWorkspaceSection({ orgId, title, titleHidden }: { orgId: string; title: string; titleHidden?: boolean }) {
	const { t } = useTranslation();
	const { ready, connectionQuery, connections, errorOf } = useSlack(orgId);
	return (
		<SettingsSection title={title} titleHidden={titleHidden} sectionId="slack-workspace" grouped>
			{!connectionQuery.data ? <LoadState ready={ready} error={errorOf(connectionQuery.error)} /> : (
				<>
					{connections.map((connection) => <SlackWorkspaceRow connection={connection} key={`${orgId}/${connection.teamId}`} label={connection.teamName} orgId={orgId} />)}
					{connections.length === 0 || connectionQuery.data.canConnectMore ? (
						<SlackWorkspaceRow key={JSON.stringify([orgId, connections])} label={t(connections.length === 0 ? "settings.slack.noWorkspace" : "settings.slack.anotherWorkspace")} orgId={orgId} />
					) : null}
				</>
			)}
		</SettingsSection>
	);
}

type Option = { id: string; label: string };

/** Everyone or everything (null), or only those picked, saved once when the menu closes. */
function ChoiceMenu({ label, all, empty, missing, options, value, disabled, onOpen, onChange }: {
	label: string;
	all: string;
	empty: string;
	/** Names a picked one that is gone from the options. */
	missing: string;
	/** Undefined until they are read. */
	options: Option[] | undefined;
	value: string[] | null;
	disabled: boolean;
	onOpen?: () => void;
	onChange: (value: string[] | null) => void;
}) {
	const { t, i18n } = useTranslation();
	const [draft, setDraft] = useState(value);
	const latest = useRef(value);
	const [open, setOpen] = useState(false);
	const pick = (next: string[] | null) => {
		latest.current = next;
		setDraft(next);
	};
	const shown = open ? draft : value;
	const known = [...options ?? [], ...(shown ?? []).filter((id) => !options?.some((option) => option.id === id)).map((id) => ({ id, label: missing }))];
	const names = known.filter((option) => shown?.includes(option.id)).map((option) => option.label);
	const summary = shown === null ? all : names.length === 0 ? t("settings.slack.none") : !options ? t("artifacts.selectedCount", { count: names.length }) : new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(names);
	return (
		<DropdownMenu
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (next) {
					pick(value);
					onOpen?.();
				} else if (JSON.stringify(latest.current) !== JSON.stringify(value)) onChange(latest.current);
			}}
		>
			<DropdownMenuTrigger asChild>
				<SettingsMenuTrigger aria-label={`${label}: ${summary}`} disabled={disabled} type="button"><span className="truncate">{summary}</span></SettingsMenuTrigger>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
				<DropdownMenuCheckboxItem checked={draft === null} onCheckedChange={(checked) => pick(checked ? null : [])} onSelect={(event) => event.preventDefault()}>{all}</DropdownMenuCheckboxItem>
				<DropdownMenuSeparator />
				{known.length === 0 ? <DropdownMenuLabel>{empty}</DropdownMenuLabel> : null}
				{known.map((option) => (
					<DropdownMenuCheckboxItem
						checked={draft?.includes(option.id) ?? false}
						key={option.id}
						onCheckedChange={(checked) => pick(checked ? [...(draft ?? []), option.id] : (draft ?? []).filter((id) => id !== option.id))}
						onSelect={(event) => event.preventDefault()}
					>
						{option.label}
					</DropdownMenuCheckboxItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

type ChoiceProps = { orgId: string; bot: CloudCpSlackBot; disabled: boolean; onChange: (rules: CloudCpUpdateSlackBotRequest) => void };

function PeopleRow({ orgId, bot, disabled, onChange }: ChoiceProps) {
	const { t } = useTranslation();
	const { client, ready, scope, errorOf } = useSlack(orgId);
	const meUserId = useCloudMeUserId();
	const members = useQuery({
		queryKey: ["cloud-slack-members", scope.baseUrl, scope.userId, orgId],
		enabled: ready,
		retry: retryCloudRead,
		queryFn: async ({ signal }) => (await client.listOrgMembers(orgId, { signal })).members,
	});
	const options = members.data?.filter((member) => member.userId !== meUserId).map((member) => ({ id: member.userId, label: member.displayName || member.email }));
	return (
		<SettingsRow label={t("settings.slack.people")} description={members.error ? <span className="text-error" role="alert">{errorOf(members.error)}</span> : t("settings.slack.peopleDescription")}>
			<ChoiceMenu label={t("settings.slack.people")} all={t("settings.slack.peopleAll")} empty={t("settings.slack.noPeople")} missing={t("settings.slack.missingPerson")} options={options} value={bot.people ?? null} disabled={disabled || !members.data || meUserId === undefined} onChange={(people) => onChange({ people })} />
		</SettingsRow>
	);
}

const slackChannelsQueryKey = (scope: Parameters<typeof slackBotsQueryKey>[0], bot: CloudCpSlackBot) => ["cloud-slack-channels", ...slackBotsQueryKey(scope), bot.hostId ?? "", bot.projectId, bot.appId ?? ""];

function ChannelsRow({ orgId, bot, disabled, onChange }: ChoiceProps) {
	const { t } = useTranslation();
	const { client, ready, scope, errorOf } = useSlack(orgId);
	const channels = useQuery({
		queryKey: slackChannelsQueryKey(scope, bot),
		enabled: ready,
		retry: false,
		queryFn: async ({ signal }) => (await client.listSlackBotChannels(orgId, bot, { signal })).channels,
	});
	const options = channels.data?.map(({ id, name, private: hidden }) => ({ id, label: hidden ? t("settings.slack.privateChannel", { name: `#${name}` }) : `#${name}` }));
	return (
		<SettingsRow label={t("settings.slack.channelList")} description={channels.error ? <span className="text-error" role="alert">{errorOf(channels.error)}</span> : t("settings.slack.channelListDescription")}>
			<ChoiceMenu label={t("settings.slack.channelList")} all={t("settings.slack.channelsAll")} empty={t("settings.slack.noChannels")} missing={t("settings.slack.missingChannel")} options={options} value={bot.channelIds ?? null} disabled={disabled || !channels.data} onOpen={() => void channels.refetch()} onChange={(channelIds) => onChange({ channelIds })} />
		</SettingsRow>
	);
}

/** As many characters as Slack takes in a bot's name. */
const MAX_BOT_NAME = 35;

function NameRow({ name, renaming, error, disabled, onRename }: { name: string; renaming: string | undefined; error: string | undefined; disabled: boolean; onRename: (name: string) => void }) {
	const { t } = useTranslation();
	const [draft, setDraft] = useState<string>();
	const label = t("settings.slack.name");
	const shown = renaming ?? name;
	const commit = (value: string) => {
		setDraft(undefined);
		const next = value.trim();
		if (next && next !== name) onRename(next);
	};
	return (
		<SettingsRow label={label} description={error ? <span className="text-error" role="alert">{error}</span> : renaming !== undefined ? <span role="status">{t("settings.slack.renaming")}</span> : undefined}>
			{disabled ? <span className="settings-row-value text-sm text-muted-foreground">{shown}</span> : (
				<SettingsInlineInput id="slack-bot-name" label={label} value={draft ?? shown} onChange={(value) => setDraft(Array.from(value).slice(0, MAX_BOT_NAME).join(""))} onCommit={commit} onCancel={() => setDraft(undefined)} />
			)}
		</SettingsRow>
	);
}

function SlackBotRow({ orgId, orchestrator, bot, showWhere, showRules }: {
	orgId: string;
	/** With its project when it has a page of its own. */
	orchestrator: SlackOrchestrator & { projectId?: string; remoteHostId?: string };
	bot: CloudCpSlackBot | undefined;
	/** Names the computer or Cloud, for a list of orchestrators in several places. */
	showWhere?: boolean;
	showRules?: boolean;
}) {
	const { t } = useTranslation();
	const { client, scope, connectionQuery, connections, errorOf } = useSlack(orgId);
	const queryClient = useQueryClient();
	const [removing, setRemoving] = useState(false);
	const { computer, place } = orchestrator;
	const usable = connections.filter((one) => !one.reconnect);
	// An older control plane does not say which workspace, as it knows only one.
	const connection = bot?.teamId ? connections.find((one) => one.teamId === bot.teamId) : usable[0] ?? connections[0];
	const team = connection?.teamName ?? "Slack";
	const teamId = bot?.teamId ?? connection?.teamId;
	const name = bot?.name ?? orchestrator.name;
	const { onMutate, setBot, reread } = useSlackBotWrites(orgId);
	const add = useAddSlackBot(orgId);
	const change = useMutation({
		mutationFn: ({ at, rules }: { at: CloudCpSlackBotPlace; rules: CloudCpUpdateSlackBotRequest }) => client.updateSlackBot(orgId, at, rules),
		onMutate,
		onSuccess: ({ bot: changed }, { at }, started) => setBot(started, at, changed),
		onError: reread,
	});
	const remove = useMutation({
		mutationFn: ({ at, forget }: { at: CloudCpSlackBotPlace; forget: boolean }) => client.deleteSlackBot(orgId, at, { forget }),
		onMutate,
		onSuccess: async (_gone, { at }, started) => {
			await setBot(started, at, null);
			add.reset();
			change.reset();
			reinstall.reset();
			setRemoving(false);
		},
		onError: reread,
	});
	const reinstall = useMutation({
		mutationFn: ({ bot: at, rename }: { bot: CloudCpSlackBot; channelsKey: readonly unknown[]; rename?: string }) => client.reinstallSlackBot(orgId, at, rename === undefined ? {} : { name: rename }),
		onMutate,
		onSuccess: ({ bot: installed }, { bot: at, channelsKey }, started) => {
			void queryClient.invalidateQueries({ queryKey: channelsKey });
			return setBot(started, at, installed);
		},
		onError: reread,
	});
	const install = (at: CloudCpSlackBot, rename?: string) => reinstall.mutate({ bot: at, channelsKey: slackChannelsQueryKey(scope, at), rename });
	const renaming = reinstall.variables?.rename;
	const reinstalling = renaming === undefined;
	const busy = change.isPending || remove.isPending || reinstall.isPending;
	const forget = remove.variables?.forget === true || slackKeepsApp(remove.error);
	const rules = { teammates: bot?.teammates ?? false, channels: bot?.channels ?? true, paused: bot?.paused ?? false, appMessages: bot?.appMessages ?? false, ...(change.isPending ? change.variables.rules : {}) };
	const openSettings = () => {
		if (orchestrator.projectId) useUiStore.getState().openProjectSettings(orchestrator.projectId, { section: "slack", ...(computer ? { hostId: orchestrator.remoteHostId } : { cloudOrgId: orgId }) });
	};
	const nameFor = (action: string) => (showWhere ? `${action}: ${name}` : undefined);
	const removeButton = bot && bot.state !== "creating" ? (
		<Button aria-label={nameFor(t("settings.slack.remove"))} disabled={change.isPending || reinstall.isPending} onClick={() => { remove.reset(); setRemoving(true); }} size="sm" type="button" variant="destructive-ghost">{t("settings.slack.remove")}</Button>
	) : null;
	const linkFirst = computer && slackLinkFirst(t, computer);

	const note = (): ReactNode => {
		if (bot?.state === "creating" || (!bot && add.isPending)) return <span role="status">{t("settings.slack.creating")}</span>;
		if (bot?.state === "deleting") return <span role="status">{t("settings.slack.deleting")}</span>;
		if (bot && computer && !computer.linked) return <span className="text-warning">{t("settings.slack.cantAnswer")}</span>;
		if (bot && rules.paused) return t("settings.slack.paused");
		if (bot) return t(rules.channels ? "settings.slack.active" : "settings.slack.activeDirect", { team });
		if (add.error) return <span className="text-error" role="alert">{errorOf(add.error)}</span>;
		if (linkFirst) return linkFirst;
		if (!connectionQuery.data) return connectionQuery.error ? <span className="text-error" role="alert">{errorOf(connectionQuery.error)}</span> : t("common.loading");
		if (usable.length > 1) return t("settings.slack.addChoose", { name });
		return connection ? t("settings.slack.addDescription", { name, team }) : t("settings.slack.connectFirst");
	};

	return (
		<>
			<SettingsRow activatesControl={!bot} label={name} description={showWhere ? <>{computer?.label ?? t("settings.cloud")}{" · "}{note()}</> : note()}>
				{!bot ? (
					linkFirst || !place ? null : (
						<SlackAddButton connections={usable} label={nameFor(t("settings.slack.add"))} loading={add.isPending} onAdd={(into) => add.mutate({ at: place, teamId: into })} variant="secondary" />
					)
				) : (
					<div className="flex items-center gap-1">
						{bot.state === "active" && bot.appId && teamId ? (
							<Button aria-label={nameFor(t("settings.slack.openInSlack"))} onClick={() => void aoBridge.app.openExternal(slackBotPage(bot.appId!, teamId))} size="sm" type="button" variant="quiet">{t("settings.slack.openInSlack")}</Button>
						) : null}
						{showRules ? null : orchestrator.projectId ? (
							<Button aria-label={nameFor(t("settings.title"))} onClick={openSettings} size="sm" type="button" variant="secondary">{t("settings.title")}</Button>
						) : removeButton}
					</div>
				)}
			</SettingsRow>
			{showRules && bot?.state === "active" ? (
				<>
					{bot.reinstall !== undefined ? <NameRow name={bot.name} renaming={reinstall.isPending ? renaming : undefined} error={reinstalling ? undefined : errorOf(reinstall.error)} disabled={busy} onRename={(next) => install(bot, next)} /> : null}
					{bot.paused !== undefined ? (
						<SettingsRow label={t("settings.slack.pause")} description={t("settings.slack.pauseDescription")}>
							<Switch aria-label={t("settings.slack.pause")} checked={rules.paused} disabled={busy} onCheckedChange={(paused) => change.mutate({ at: bot, rules: { paused } })} />
						</SettingsRow>
					) : null}
					{!rules.paused && bot.pausedThreads ? (
						<SettingsRow label={t("settings.slack.pausedThreads", { threads: bot.pausedThreads })} description={t("settings.slack.pausedThreadsDescription")}>
							<Button disabled={busy} onClick={() => change.mutate({ at: bot, rules: { paused: false } })} size="sm" type="button" variant="secondary">{t("settings.slack.resume")}</Button>
						</SettingsRow>
					) : null}
					{bot.hostId === undefined ? (
						<SettingsRow label={t("settings.slack.teammates")} description={t("settings.slack.teammatesDescription")}>
							<Switch aria-label={t("settings.slack.teammates")} checked={rules.teammates} disabled={busy} onCheckedChange={(teammates) => change.mutate({ at: bot, rules: { teammates } })} />
						</SettingsRow>
					) : null}
					{bot.hostId === undefined && rules.teammates ? <PeopleRow orgId={orgId} bot={bot} disabled={busy} onChange={(choice) => change.mutate({ at: bot, rules: choice })} /> : null}
					<SettingsRow label={t("settings.slack.channels")} description={t(bot.reinstall === false ? "settings.slack.channelsDescriptionThreads" : "settings.slack.channelsDescription")}>
						<Switch aria-label={t("settings.slack.channels")} checked={rules.channels} disabled={busy} onCheckedChange={(channels) => change.mutate({ at: bot, rules: { channels } })} />
					</SettingsRow>
					{rules.channels ? <ChannelsRow orgId={orgId} bot={bot} disabled={busy} onChange={(choice) => change.mutate({ at: bot, rules: choice })} /> : null}
					{bot.appMessages !== undefined ? (
						<SettingsRow label={t("settings.slack.appMessages")} description={t("settings.slack.appMessagesDescription")}>
							<Switch aria-label={t("settings.slack.appMessages")} checked={rules.appMessages} disabled={busy} onCheckedChange={(appMessages) => change.mutate({ at: bot, rules: { appMessages } })} />
						</SettingsRow>
					) : null}
					<SettingsRow label={t("settings.slack.reinstallTitle")} description={reinstall.error && reinstalling ? <span className="text-error" role="alert">{errorOf(reinstall.error)}</span> : reinstall.isSuccess && reinstalling ? <span role="status">{t("settings.slack.reinstalled")}</span> : bot.reinstall ? <span className="text-warning">{t("settings.slack.reinstallNeeded")}</span> : t("settings.slack.reinstallDescription")}>
						<Button disabled={busy && !(reinstall.isPending && reinstalling)} loading={reinstall.isPending && reinstalling} onClick={() => install(bot)} size="sm" type="button" variant="secondary">{t("settings.slack.reinstall")}</Button>
					</SettingsRow>
					{change.error ? <div className="settings-row-bar text-xs text-destructive" role="alert">{errorOf(change.error)}</div> : null}
				</>
			) : null}
			{showRules && removeButton ? <SettingsRow label={t("settings.slack.removeRow")} description={t("settings.slack.removeDescription")}>{removeButton}</SettingsRow> : null}
			{bot ? (
				<ConfirmDialog
					open={removing}
					title={t(forget ? "settings.slack.forgetTitle" : "settings.slack.removeTitle", { name })}
					description={t(forget ? "settings.slack.forgetDescription" : "settings.slack.removeDescription")}
					confirmLabel={t(forget ? "settings.slack.forget" : "settings.slack.remove")}
					initialFocus="cancel"
					destructive
					busy={remove.isPending}
					error={errorOf(remove.error)}
					onConfirm={() => remove.mutate({ at: bot, forget })}
					onOpenChange={setRemoving}
				/>
			) : null}
		</>
	);
}

/** One orchestrator's Slack page: the person's workspaces, and the bot the orchestrator has in one. */
export function SlackSection({ orgId, orchestrator }: { orgId: string; orchestrator: SlackOrchestrator }) {
	const { t } = useTranslation();
	const { ready, botsQuery, errorOf } = useSlack(orgId);
	const { place, computer } = orchestrator;
	return (
		<div className="flex flex-col gap-(--size-settings-section-gap,24px)">
			<SlackWorkspaceSection orgId={orgId} title={t("settings.slack.workspace")} />
			<SettingsSection title={t("settings.slack.bot")} description={computer ? t("settings.slack.computerOff") : undefined} sectionId="slack-bot" grouped>
				{botsQuery.data
					? <SlackBotRow key={orgId} orgId={orgId} orchestrator={orchestrator} bot={place && botsQuery.data.bots.find((bot) => samePlace(bot, place))} showRules />
					: <LoadState ready={ready} error={errorOf(botsQuery.error)} />}
			</SettingsSection>
		</div>
	);
}

/** The Slack page of an orchestrator on this computer, or with hostId on another machine. */
export function ComputerSlackSection({ orgId, projectId, hostId }: { orgId: string; projectId: string; hostId?: string }) {
	const { t } = useTranslation();
	const { orchestrators, loading, discovering, error } = useSlackOrchestrators(orgId);
	const orchestrator = orchestrators.find((one) => one.computer && one.projectId === projectId && one.remoteHostId === hostId);
	if (orchestrator && !loading && !error) return <SlackSection orgId={orgId} orchestrator={orchestrator} />;
	return (
		<SettingsSection title={t("settings.slack.title")} titleHidden sectionId="slack-bot" grouped>
			<LoadState ready error={error ? slackErrorMessage(error, t, error.message) : loading || discovering ? undefined : t("settings.slack.computerAway")} />
		</SettingsSection>
	);
}

/** Settings › Slack: the person's own workspaces, and every orchestrator of theirs that is or can be in it. */
export function SlackSettings({ titleHidden }: { titleHidden?: boolean }) {
	const { t } = useTranslation();
	const orgId = useCloudOrg().org?.id ?? "";
	const { ready, botsQuery, errorOf } = useSlack(orgId);
	const { orchestrators, computer, loading, discovering, error } = useSlackOrchestrators(orgId);
	const bots = botsQuery.data?.bots;
	const rows = [
		...orchestrators.map((orchestrator) => ({ orchestrator: orchestrator as typeof orchestrator | (SlackOrchestrator & { projectId?: undefined }), bot: bots?.find((bot) => orchestrator.place && samePlace(bot, orchestrator.place)) })),
		...(bots ?? [])
			.filter((bot) => !orchestrators.some(({ place }) => place && samePlace(bot, place)))
			.map((bot) => ({ orchestrator: { name: bot.name, place: bot, computer: bot.hostId === undefined ? undefined : computer(bot.hostId) }, bot })),
	];
	const computersError = error ? slackErrorMessage(error, t, error.message) : undefined;
	return (
		<>
			<SlackWorkspaceSection orgId={orgId} title={t("settings.slack.title")} titleHidden={titleHidden} />
			{ready && (!bots || loading || discovering || computersError || rows.length > 0) ? (
				<SettingsSection title={t("shell.orchestrators")} description={rows.some((row) => row.orchestrator.computer) ? t("settings.slack.computerOff") : undefined} sectionId="slack-orchestrators" grouped>
					{!bots || loading ? <LoadState ready={ready} error={errorOf(botsQuery.error) ?? computersError} /> : rows.map(({ orchestrator, bot }) => (
						<SlackBotRow key={`${orgId}/${orchestrator.place?.hostId ?? orchestrator.computer?.label ?? ""}/${orchestrator.place?.projectId ?? orchestrator.name}`} orgId={orgId} orchestrator={orchestrator} bot={bot} showWhere />
					))}
					{bots && !loading && computersError ? <LoadState ready error={computersError} /> : null}
					{bots && !loading && discovering ? <LoadState ready error={undefined} /> : null}
				</SettingsSection>
			) : null}
		</>
	);
}
