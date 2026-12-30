import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudMeUserId } from "../../hooks/useCloudMeUserId";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { retryCloudRead } from "../../hooks/useTeams";
import { useSlackOrchestrators, type SlackOrchestrator } from "../../hooks/useSlackOrchestrators";
import { aoBridge } from "../../lib/bridge";
import type { CloudCpSlackBot, CloudCpSlackBotList, CloudCpSlackBotPlace, CloudCpSlackConnectionResponse, CloudCpUpdateSlackBotRequest } from "../../lib/cloud-cp";
import { slackBotsQueryKey, slackConnectionQueryKey, slackBotPage, slackErrorMessage, slackKeepsApp, startSlackAttempt } from "../../lib/slack-connect";
import { useUiStore } from "../../stores/ui-store";
import { ConfirmDialog } from "../ConfirmDialog";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Switch } from "../ui/switch";
import { SettingsMenuTrigger } from "./SettingsMenuTrigger";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";

/** How often a bot Slack is still making or deleting is read again. */
const BOT_POLL_MS = 3_000;

function useSlack(orgId: string) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const scope = { baseUrl, userId, orgId };
	const connectionKey = slackConnectionQueryKey(scope);
	const connectionQuery = useQuery({
		queryKey: connectionKey,
		enabled: ready && orgId !== "",
		retry: false,
		refetchOnWindowFocus: true,
		queryFn: ({ signal }) => client.getSlackConnection(orgId, { signal }),
	});
	const botsKey = slackBotsQueryKey(scope);
	const botsQuery = useQuery<CloudCpSlackBotList>({
		queryKey: botsKey,
		enabled: ready && orgId !== "",
		retry: false,
		refetchOnWindowFocus: true,
		refetchInterval: (query) => query.state.data?.bots.some((bot) => bot.state !== "active") ? BOT_POLL_MS : false,
		queryFn: ({ signal }) => client.listSlackBots(orgId, { signal }),
	});
	const errorOf = (error: unknown) => (error ? slackErrorMessage(error, t, t("settings.slack.tryAgain")) : undefined);
	return { client, ready, scope, connectionKey, connectionQuery, botsKey, botsQuery, errorOf };
}

function LoadState({ ready, error }: { ready: boolean; error: string | undefined }) {
	const { t } = useTranslation();
	if (error) return <div className="settings-row-bar text-xs text-destructive" role="alert">{error}</div>;
	return <div className="settings-row-bar text-sm text-muted-foreground">{ready ? t("common.loading") : t("settings.slack.signInFirst")}</div>;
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
		onMutate: () => connectionKey,
		onSuccess: async (_gone, _none, startedKey) => {
			await queryClient.cancelQueries({ queryKey: startedKey });
			queryClient.setQueryData<CloudCpSlackConnectionResponse>(startedKey, { connection: null });
			void queryClient.invalidateQueries({ queryKey: startedKey });
			connect.reset();
			setConfirming(false);
		},
	});

	const connectButton = (label: string) => (
		<Button disabled={!ready} loading={connect.isPending} onClick={() => connect.mutate()} size="sm" type="button" variant="secondary">{label}</Button>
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

function samePlace(a: CloudCpSlackBotPlace, b: CloudCpSlackBotPlace) {
	return a.projectId === b.projectId && a.hostId === b.hostId;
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
	const { client, scope, connectionKey, connectionQuery, botsKey, errorOf } = useSlack(orgId);
	const queryClient = useQueryClient();
	const [removing, setRemoving] = useState(false);
	const { computer, place } = orchestrator;
	const connection = connectionQuery.data?.connection;
	const team = connection?.teamName ?? "Slack";
	const name = bot?.name ?? orchestrator.name;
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

	const add = useMutation({
		mutationFn: (at: CloudCpSlackBotPlace) => client.createSlackBot(orgId, at),
		onMutate,
		onSuccess: ({ bot: made }, at, started) => setBot(started, at, made),
		onError: reread,
	});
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
			setRemoving(false);
		},
		onError: reread,
	});
	const reinstall = useMutation({
		mutationFn: ({ bot: at }: { bot: CloudCpSlackBot; channelsKey: readonly unknown[] }) => client.reinstallSlackBot(orgId, at),
		onMutate,
		onSuccess: ({ bot: installed }, { bot: at, channelsKey }, started) => {
			void queryClient.invalidateQueries({ queryKey: channelsKey });
			return setBot(started, at, installed);
		},
		onError: reread,
	});
	const busy = change.isPending || remove.isPending || reinstall.isPending;
	const forget = remove.variables?.forget === true || slackKeepsApp(remove.error);
	const rules = { teammates: bot?.teammates ?? false, channels: bot?.channels ?? true, ...(change.isPending ? change.variables.rules : {}) };
	const openSettings = () => {
		if (orchestrator.projectId) useUiStore.getState().openProjectSettings(orchestrator.projectId, { section: "slack", ...(computer ? { hostId: orchestrator.remoteHostId } : { cloudOrgId: orgId }) });
	};
	const nameFor = (action: string) => (showWhere ? `${action}: ${name}` : undefined);
	const removeButton = bot && bot.state !== "creating" ? (
		<Button aria-label={nameFor(t("settings.slack.remove"))} disabled={change.isPending || reinstall.isPending} onClick={() => { remove.reset(); setRemoving(true); }} size="sm" type="button" variant="destructive-ghost">{t("settings.slack.remove")}</Button>
	) : null;
	const linkFirst = computer && !computer.linked
		? t(computer.here ? "settings.slack.linkThisComputer" : "settings.slack.linkOtherComputer", { computer: computer.label, page: t("settings.remoteHosts"), setting: t("remote.shareThisComputer") })
		: undefined;

	const note = (): ReactNode => {
		if (bot?.state === "creating" || (!bot && add.isPending)) return <span role="status">{t("settings.slack.creating")}</span>;
		if (bot?.state === "deleting") return <span role="status">{t("settings.slack.deleting")}</span>;
		if (bot && computer && !computer.linked) return <span className="text-warning">{t("settings.slack.cantAnswer")}</span>;
		if (bot) return t(rules.channels ? "settings.slack.active" : "settings.slack.activeDirect", { team });
		if (add.error) return <span className="text-error" role="alert">{errorOf(add.error)}</span>;
		if (linkFirst) return linkFirst;
		return connection ? t("settings.slack.addDescription", { name, team }) : t("settings.slack.connectFirst");
	};

	return (
		<>
			<SettingsRow activatesControl={!bot} label={name} description={showWhere ? <>{computer?.label ?? t("settings.cloud")}{" · "}{note()}</> : note()}>
				{!bot ? (
					linkFirst || !place ? null : (
						<Button aria-label={nameFor(t("settings.slack.add"))} disabled={!connection || connection.reconnect} loading={add.isPending} onClick={() => add.mutate(place)} size="sm" type="button" variant="secondary">{t("settings.slack.add")}</Button>
					)
				) : (
					<div className="flex items-center gap-1">
						{bot.state === "active" && bot.appId && connection ? (
							<Button aria-label={nameFor(t("settings.slack.openInSlack"))} onClick={() => void aoBridge.app.openExternal(slackBotPage(bot.appId!, connection.teamId))} size="sm" type="button" variant="quiet">{t("settings.slack.openInSlack")}</Button>
						) : null}
						{showRules ? null : orchestrator.projectId ? (
							<Button aria-label={nameFor(t("settings.title"))} onClick={openSettings} size="sm" type="button" variant="secondary">{t("settings.title")}</Button>
						) : removeButton}
					</div>
				)}
			</SettingsRow>
			{showRules && bot?.state === "active" ? (
				<>
					{bot.hostId === undefined ? (
						<SettingsRow label={t("settings.slack.teammates")} description={t("settings.slack.teammatesDescription")}>
							<Switch aria-label={t("settings.slack.teammates")} checked={rules.teammates} disabled={busy} onCheckedChange={(teammates) => change.mutate({ at: bot, rules: { teammates } })} />
						</SettingsRow>
					) : null}
					{bot.hostId === undefined && rules.teammates ? <PeopleRow orgId={orgId} bot={bot} disabled={busy} onChange={(choice) => change.mutate({ at: bot, rules: choice })} /> : null}
					<SettingsRow label={t("settings.slack.channels")} description={t("settings.slack.channelsDescription")}>
						<Switch aria-label={t("settings.slack.channels")} checked={rules.channels} disabled={busy} onCheckedChange={(channels) => change.mutate({ at: bot, rules: { channels } })} />
					</SettingsRow>
					{rules.channels ? <ChannelsRow orgId={orgId} bot={bot} disabled={busy} onChange={(choice) => change.mutate({ at: bot, rules: choice })} /> : null}
					<SettingsRow label={t("settings.slack.reinstallTitle")} description={reinstall.error ? <span className="text-error" role="alert">{errorOf(reinstall.error)}</span> : reinstall.isSuccess ? <span role="status">{t("settings.slack.reinstalled")}</span> : t("settings.slack.reinstallDescription")}>
						<Button disabled={busy && !reinstall.isPending} loading={reinstall.isPending} onClick={() => reinstall.mutate({ bot, channelsKey: slackChannelsQueryKey(scope, bot) })} size="sm" type="button" variant="secondary">{t("settings.slack.reinstall")}</Button>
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

/** One orchestrator's Slack page: the person's workspace, and the bot the orchestrator has in it. */
export function SlackSection({ orgId, orchestrator }: { orgId: string; orchestrator: SlackOrchestrator }) {
	const { t } = useTranslation();
	const { ready, botsQuery, errorOf } = useSlack(orgId);
	const { place, computer } = orchestrator;
	return (
		<div className="flex flex-col gap-(--size-settings-section-gap,24px)">
			<SlackWorkspaceSection orgId={orgId} title={t("settings.slack.workspace")} />
			<SettingsSection title={t("settings.slack.bot")} description={computer ? t("settings.slack.computerOff") : undefined} sectionId="slack-bot" grouped>
				{botsQuery.data
					? <SlackBotRow orgId={orgId} orchestrator={orchestrator} bot={place && botsQuery.data.bots.find((bot) => samePlace(bot, place))} showRules />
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

/** Settings › Slack: the person's own workspace, and every orchestrator of theirs that is or can be in it. */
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
						<SlackBotRow key={`${orchestrator.place?.hostId ?? orchestrator.computer?.label ?? ""}/${orchestrator.place?.projectId ?? orchestrator.name}`} orgId={orgId} orchestrator={orchestrator} bot={bot} showWhere />
					))}
					{bots && !loading && computersError ? <LoadState ready error={computersError} /> : null}
					{bots && !loading && discovering ? <LoadState ready error={undefined} /> : null}
				</SettingsSection>
			) : null}
		</>
	);
}
