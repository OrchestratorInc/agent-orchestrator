import { useRouter } from "expo-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { agentErrorCopy } from "../agentError";
import { AgentLogo } from "../AgentLogo";
import { chatAgents, defaultAgentChoice, noOrchestratorAgentReason, orchestratorAgents, rankAgents, type AgentDefault, type RankedAgent } from "../agentPicker";
import { getAgentModels, getAgents, getChatPermissionModes, getSettings, type AgentModelCatalog, type NewOrchestratorInput } from "../api";
import { cloudAgentLabel, cloudOrchestratorAgents, defaultCloudAgent } from "../cloud/agents";
import { useCloud } from "../cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../cloud/mapping";
import { agentModelCatalog, isReleaseCatalog } from "../cloud/modelCatalog";
import { cloudNewTaskCatalog } from "../cloud/spawnSource";
import { useReleaseCatalogRereads } from "../cloud/useReleaseCatalogRereads";
import type { ServerConfig } from "../config";
import { EffortSliderGauge, EffortSliderHost } from "../effort-slider-host";
import { effortLabel, spawnEffortChoices, spawnEffortToSend } from "../modelEffort";
import { agentSheetRoute, modelSheetRoute } from "../sheetResult";
import { spawnModelLabel } from "../spawnModel";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { iconSize, radius, space, type } from "../tokens";
import { useEffortSliderSwitch } from "../useEffortSlider";

type Offer = { agents: readonly Pick<RankedAgent, "id" | "label">[]; none?: string };

/** The agents that can run an orchestrator on a machine, and the one it starts on. */
async function loadOffer(config: ServerConfig): Promise<Offer & { start: AgentDefault | null }> {
	const [catalog, settings] = await Promise.all([getAgents(config), getSettings(config)]);
	const chat = chatAgents(rankAgents(catalog), settings.chatHarnesses);
	const ready = chat.filter((agent) => agent.selectable).map((agent) => agent.id);
	const modes = ready.length ? await getChatPermissionModes(config, ready).catch(() => new Map<string, string[]>()) : new Map<string, string[]>();
	const agents = orchestratorAgents(chat, modes, settings.harnessPermissions);
	return { agents, none: noOrchestratorAgentReason(chat, agents), start: defaultAgentChoice(agents, settings.standaloneDefault) };
}

/** What Cloud runs an orchestrator on, read again each time Cloud is chosen; undefined until then, or off Cloud. */
function useCloudOffer(chosen: boolean): { orgId: string; offer?: Offer; start: AgentDefault | null } {
	const { org, connections, connectionsLoaded, chatHarnesses, refreshConnections } = useCloud();
	const orgId = (chosen && org?.id) || "";
	const [readFor, setReadFor] = useState("");
	useEffect(() => {
		if (!orgId) return;
		let cancelled = false;
		void refreshConnections().finally(() => { if (!cancelled) setReadFor(orgId); });
		return () => { cancelled = true; setReadFor(""); };
	}, [orgId, refreshConnections]);
	return useMemo(() => {
		if (!orgId || readFor !== orgId || !connectionsLoaded) return { orgId, start: null };
		const ids = cloudOrchestratorAgents(connections, chatHarnesses);
		const agent = defaultCloudAgent(connections.filter((connection) => ids.some((id) => id === connection.provider)));
		return { orgId, offer: { agents: ids.map((id) => ({ id, label: cloudAgentLabel(id) })) }, start: agent ? { agent } : null };
	}, [chatHarnesses, connections, connectionsLoaded, orgId, readFor]);
}

/** The agent, model and effort a new orchestrator runs on `machine`, or in Cloud; each place keeps its own pick. */
export function useOrchestratorAgent(machine: { id: string; config?: ServerConfig; connected: boolean } | undefined, disabled: boolean): {
	agent: NewOrchestratorInput["agent"];
	/** Cloud's agents are still loading, or the one picked can't run there any more. */
	unsettled: boolean;
	rows: ReactNode;
	slider: ReactNode;
} {
	const styles = useThemedStyles(makeStyles);
	const router = useRouter();
	const config = machine?.config;
	const cloud = machine?.id === CLOUD_HOST_ID;
	const { client } = useCloud();
	const { orgId, offer: cloudOffer, start: cloudStart } = useCloudOffer(cloud);
	// Another organization's pick is not this one's.
	const machineId = config ? machine.id : orgId && `${CLOUD_HOST_ID}/${orgId}`;
	const connected = Boolean(machineId && machine?.connected);
	const [offers, setOffers] = useState<Readonly<Record<string, Offer>>>({});
	const [failed, setFailed] = useState<{ machineId: string; message: string }>();
	const [picks, setPicks] = useState<Readonly<Record<string, AgentDefault | null>>>({});
	const offer = cloud ? cloudOffer : offers[machineId];
	const offered = Boolean(offer);
	useEffect(() => {
		if (offered || !config || !connected) return;
		let cancelled = false;
		setFailed(undefined);
		loadOffer(config)
			.then(({ start, ...next }) => {
				if (cancelled) return;
				setOffers((all) => ({ ...all, [machineId]: next }));
				setPicks((all) => (all[machineId] === undefined ? { ...all, [machineId]: start } : all));
			})
			.catch((cause) => { if (!cancelled) setFailed({ machineId, message: agentErrorCopy(cause) }); });
		return () => { cancelled = true; };
	}, [config, connected, machineId, offered]);
	// Once: an agent that then goes is said to be gone, never swapped for another.
	useEffect(() => {
		if (cloudStart) setPicks((all) => (all[machineId] ? all : { ...all, [machineId]: cloudStart }));
	}, [cloudStart, machineId]);
	const error = failed?.machineId === machineId ? failed.message : undefined;

	const pick = picks[machineId];
	const change = (next: (current: AgentDefault | null | undefined) => AgentDefault | null | undefined) => setPicks((all) => {
		const changed = next(all[machineId]);
		return changed === undefined || changed === all[machineId] ? all : { ...all, [machineId]: changed };
	});
	const gone = cloud && !disabled && Boolean(pick && offer && !offer.agents.some((agent) => agent.id === pick.agent));
	const agentId = gone ? undefined : pick?.agent;
	const [loaded, setLoaded] = useState<{ machineId: string; agent: string; catalog: AgentModelCatalog; release?: boolean }>();
	const rereads = useReleaseCatalogRereads(Boolean(loaded?.release && loaded.machineId === machineId && loaded.agent === agentId));
	useEffect(() => {
		if (!agentId || !config || !connected) return;
		let cancelled = false;
		const polling = new AbortController();
		getAgentModels(config, agentId, undefined, polling.signal)
			.then((catalog) => { if (!cancelled) setLoaded({ machineId, agent: agentId, catalog }); })
			.catch(() => {});
		return () => { cancelled = true; polling.abort(); };
	}, [agentId, config, connected, machineId]);
	const catalog = loaded && loaded.machineId === machineId && loaded.agent === agentId ? loaded.catalog : undefined;
	const model = pick?.model ?? "";
	// The model sheet can read a list that failed here.
	const unreadModel = catalog ? "" : model;
	useEffect(() => {
		if (!agentId || !orgId || !connected) return;
		let cancelled = false;
		agentModelCatalog(client, orgId, agentId, { rereadRelease: rereads > 0 })
			.then((models) => { if (!cancelled) setLoaded({ machineId, agent: agentId, catalog: cloudNewTaskCatalog(agentId, models), release: isReleaseCatalog(models) }); })
			.catch(() => {});
		return () => { cancelled = true; };
	}, [agentId, client, connected, machineId, orgId, rereads, unreadModel]);
	const runningModel = model ? catalog?.models.find((item) => item.id === model) : catalog?.models.find((item) => item.isDefault);
	// Cloud's list doesn't say what level a default model starts at, unless Cloud starts it itself.
	const levelUnknown = cloud && !model && !pick?.effort && !(catalog?.cloudAppliesDefault && runningModel?.defaultEffort);
	const effortChoices = useMemo(() => {
		const choices = spawnEffortChoices(runningModel, pick?.effort);
		return levelUnknown ? choices.map((choice) => ({ ...choice, selected: false })) : choices;
	}, [levelUnknown, pick?.effort, runningModel]);
	const effort = catalog ? spawnEffortToSend(effortChoices, pick?.effort, runningModel, false, cloud && Boolean(model)) : pick?.effort;
	const effortSlider = useEffortSliderSwitch();
	useEffect(() => effortSlider.setBottom(space.xl), [effortSlider]);
	if (!machineId) return { agent: undefined, unsettled: cloud, rows: null, slider: null };

	const chooseAgent = () => router.push(agentSheetRoute({
		selected: agentId ?? "",
		...(cloud ? {} : { allowed: (offer?.agents ?? []).map((agent) => agent.id) }),
		mode: "chat",
		hostId: machine?.id,
		onSelect: (id) => change((current) => (current?.agent === id ? current : { agent: id })),
	}));
	const chooseModel = () => { if (agentId) router.push(modelSheetRoute({
		agentId,
		projectId: "",
		selected: model,
		hostId: machine?.id,
		onSelect: (id) => change((current) => (!current || (current.model ?? "") === id ? current : { agent: current.agent, ...(id ? { model: id } : {}) })),
	})); };
	const agentLabel = offer?.agents.find((agent) => agent.id === agentId)?.label ?? (cloud && agentId ? cloudAgentLabel(agentId) : agentId);
	const modelLabel = model ? spawnModelLabel(agentId ?? "", catalog?.models ?? [], model) : "Default model";
	const shownEffort = effortChoices.find((choice) => choice.selected)?.value;
	const loading = cloud ? !pick && (!offer || offer.agents.length > 0) : !offer && !error && connected;
	return {
		agent: pick && !gone ? {
			id: pick.agent,
			...(model ? (catalog?.selectionMode === "mode" ? { mode: model } : { model }) : {}),
			...(effort ? { effort } : {}),
		} : undefined,
		unsettled: cloud && (!offer || gone || !pick),
		rows: (
			<View style={styles.list}>
				<SettingRow title="Agent" value={loading ? "Loading…" : offer && !offer.agents.length ? "None available" : agentLabel ?? "Choose an agent"} mark={agentId ? <AgentLogo harness={agentId} size={iconSize.lg} /> : undefined} onPress={chooseAgent} disabled={disabled || !offer?.agents.length} styles={styles} testID="orchestrator-agent" />
				{agentId ? <SettingRow title={catalog?.selectionMode === "mode" ? "Mode" : "Model"} value={modelLabel} onPress={chooseModel} disabled={disabled || !connected} styles={styles} testID="orchestrator-model" /> : null}
				{agentId && effortChoices.length ? (
					<View style={styles.row}>
						<Text style={styles.title}>Effort</Text>
						<Text style={styles.value} numberOfLines={1}>{shownEffort ? effortLabel(shownEffort) : levelUnknown ? "Default" : ""}</Text>
						<EffortSliderGauge slider={effortSlider} choices={effortChoices} disabled={disabled || !connected} testID="orchestrator-effort" />
					</View>
				) : null}
				{gone && pick ? <Text accessibilityRole="alert" style={styles.error} testID="orchestrator-agent-gone">{`${cloudAgentLabel(pick.agent)} isn't available in Cloud any more.`}</Text> : null}
				{offer?.none && !error ? <Text style={styles.error} testID="orchestrator-no-agent">{offer.none}</Text> : null}
				{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
			</View>
		),
		slider: <EffortSliderHost slider={effortSlider} choices={effortChoices} busy={disabled} onChoose={(level) => change((current) => current && { ...current, effort: level })} />,
	};
}

function SettingRow({ title, value, mark, onPress, disabled, styles, testID }: { title: string; value: string; mark?: ReactNode; onPress(): void; disabled: boolean; styles: ReturnType<typeof makeStyles>; testID: string }) {
	return (
		<Pressable testID={testID} accessibilityRole="button" accessibilityLabel={`${title}: ${value}`} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.row, pressed && styles.rowOn]}>
			<Text style={styles.title}>{title}</Text>
			{mark}
			<Text style={styles.value} numberOfLines={1}>{value}</Text>
		</Pressable>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		list: { gap: space.xs },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: t.bgSurface },
		rowOn: { backgroundColor: t.bgElevated },
		title: { flex: 1, minWidth: 0, fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight },
		value: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
