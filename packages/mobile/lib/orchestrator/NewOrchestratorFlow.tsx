// New orchestrator on a V2 machine, as desktop's NewOrchestratorOnboarding:
// what it works toward, then meeting it (name, look, objective), then where its
// agents work. Nothing is made until Create. Then the phone waits for its chat
// and opens it, where it says hello.
import { useRouter } from "expo-router";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { botLookToken, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";
import { agentErrorCopy } from "../agentError";
import { AgentLogo } from "../AgentLogo";
import { chatAgents, defaultAgentChoice, noOrchestratorAgentReason, orchestratorAgents, rankAgents, type AgentDefault, type RankedAgent } from "../agentPicker";
import { addProjectRepo, ApiError, createOrchestratorProject, ensureOrchestratorChat, getAgentModels, getAgents, getChatPermissionModes, getProjects, getSettings, setOrchestratorAgent, setOrchestratorIdentity, type AgentModelCatalog, type NewOrchestratorInput } from "../api";
import { EffortSliderGauge, EffortSliderHost } from "../effort-slider-host";
import { effortLabel, spawnEffortChoices, spawnEffortToSend } from "../modelEffort";
import { agentSheetRoute, modelSheetRoute } from "../sheetResult";
import { spawnModelLabel } from "../spawnModel";
import { useEffortSliderSwitch } from "../useEffortSlider";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { listDirectories, type DirectoryEntry } from "../localProject/api";
import type { ProjectInfo } from "../api";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { textSelectionColors } from "../textSelection";
import { gutter, iconSize, radius, space, type } from "../tokens";
import { Button } from "../ui";
import { waitForOrchestratorChat } from "./ensureChat";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { LookPicker } from "./LookPicker";
import { ORCHESTRATOR_OBJECTIVES, objectiveTooLong, repoCandidates, startingIdentity, type OrchestratorObjective } from "./objectives";
import { OrchestratorFace } from "./OrchestratorFace";
import { SettingUpOrchestrator } from "./SettingUpOrchestrator";

type Step = "objective" | "meet" | "repos" | "creating";
type Made = { name: string; look: string; objective: string };
/** A Create whose answer never came: the machine may have made it all the same. */
type LostCreate = Made & { known: ReadonlySet<string>; projectId?: string; agent?: NewOrchestratorInput["agent"] };

/** The orchestrator a lost Create made; undefined when it made none. */
async function findCreated(config: ServerConfig, lost: LostCreate): Promise<string | undefined> {
	return (await getProjects(config)).find((project) => project.rootManaged && !lost.known.has(project.id) &&
		(project.identity?.name || project.name) === lost.name && project.identity?.color === lost.look && (project.identity?.objective ?? "") === lost.objective)?.id;
}

export function NewOrchestratorFlow({ config, hostId, connected, machineName, places, projects, onCreated, onSetUpFailed }: {
	config: ServerConfig;
	hostId: string;
	/** The machine answers now. What was entered waits for it otherwise. */
	connected: boolean;
	machineName: string;
	/** Where else it can be made; shown on the first step in place of the machine's name. */
	places?: ReactNode;
	/** The machine's projects: their names and looks are taken. */
	projects: readonly ProjectInfo[];
	/** Made, and its chat is up: open it. */
	onCreated(projectId: string, sessionId: string): void | Promise<void>;
	/** Made, but its chat didn't come up: open its project instead. */
	onSetUpFailed(projectId: string, message: string): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [lost, setLost] = useState<LostCreate>();
	const taken = useMemo(() => projects.flatMap((project) => (project.id === lost?.projectId ? [] : [project.name, project.identity?.name ?? ""])).filter(Boolean), [lost?.projectId, projects]);
	const usedLooks = useMemo(() => projects.flatMap((project) => (project.identity?.color ? [project.identity.color] : [])), [projects]);
	const [step, setStep] = useState<Step>("objective");
	const [objective, setObjective] = useState<OrchestratorObjective>();
	const [suggestedName, setSuggestedName] = useState("");
	const [editedName, setEditedName] = useState<string>();
	const name = editedName ?? suggestedName;
	const [color, setColor] = useState<BotColor>("blue");
	const [character, setCharacter] = useState<BotCharacter>("conductor");
	const [objectiveText, setObjectiveText] = useState("");
	const [error, setError] = useState<string>();
	const look = botLookToken(color, character);
	const trimmedName = name.trim();
	const tooLong = objectiveTooLong(objectiveText);
	// The name a lost Create may have taken is its own.
	const nameTaken = trimmedName !== lost?.name && taken.some((item) => item.trim().toLowerCase() === trimmedName.toLowerCase());

	const router = useRouter();
	const [agents, setAgents] = useState<RankedAgent[]>();
	const [agentsError, setAgentsError] = useState<string>();
	const [noOrchestratorAgent, setNoOrchestratorAgent] = useState<string>();
	const [run, setRun] = useState<AgentDefault | null>();
	useEffect(() => {
		if (agents || !connected) return;
		let cancelled = false;
		setAgentsError(undefined);
		Promise.all([getAgents(config), getSettings(config)])
			.then(async ([catalog, settings]) => {
				const chat = chatAgents(rankAgents(catalog), settings.chatHarnesses);
				const ready = chat.filter((agent) => agent.selectable).map((agent) => agent.id);
				const modes = ready.length ? await getChatPermissionModes(config, ready).catch(() => new Map<string, string[]>()) : new Map<string, string[]>();
				if (cancelled) return;
				const offered = orchestratorAgents(chat, modes, settings.harnessPermissions);
				setAgents(offered);
				setNoOrchestratorAgent(noOrchestratorAgentReason(chat, offered));
				setRun((current) => current === undefined ? defaultAgentChoice(offered, settings.standaloneDefault) : current);
			})
			.catch((cause) => { if (!cancelled) setAgentsError(agentErrorCopy(cause)); });
		return () => { cancelled = true; };
	}, [agents, config, connected]);
	const runAgent = run?.agent;
	const [modelCatalog, setModelCatalog] = useState<{ agent: string; catalog: AgentModelCatalog }>();
	useEffect(() => {
		if (!runAgent || !connected) return;
		let cancelled = false;
		const polling = new AbortController();
		getAgentModels(config, runAgent, undefined, polling.signal)
			.then((catalog) => { if (!cancelled) setModelCatalog({ agent: runAgent, catalog }); })
			.catch(() => {});
		return () => { cancelled = true; polling.abort(); };
	}, [config, connected, runAgent]);
	const catalog = modelCatalog?.agent === runAgent ? modelCatalog?.catalog : undefined;
	const runModel = run?.model ?? "";
	const runningModel = runModel ? catalog?.models.find((item) => item.id === runModel) : catalog?.models.find((item) => item.isDefault);
	const effortChoices = useMemo(() => spawnEffortChoices(runningModel, run?.effort), [run?.effort, runningModel]);
	const effortToSend = catalog ? spawnEffortToSend(effortChoices, run?.effort, runningModel, false) : run?.effort;
	const effortSlider = useEffortSliderSwitch();
	useEffect(() => effortSlider.setBottom(space.xl), [effortSlider]);
	const chooseAgent = () => router.push(agentSheetRoute({
		selected: runAgent ?? "",
		allowed: (agents ?? []).map((agent) => agent.id),
		mode: "chat",
		hostId,
		onSelect: (id) => setRun((current) => (current?.agent === id ? current : { agent: id })),
	}));
	const chooseModel = () => { if (runAgent) router.push(modelSheetRoute({
		agentId: runAgent,
		projectId: "",
		selected: runModel,
		hostId,
		onSelect: (id) => setRun((current) => (!current || (current.model ?? "") === id ? current : { agent: current.agent, ...(id ? { model: id } : {}) })),
	})); };
	const chooseEffort = (level: string) => setRun((current) => current && { ...current, effort: level });
	const orchestratorAgent = run ? {
		id: run.agent,
		...(runModel ? (catalog?.selectionMode === "mode" ? { mode: runModel } : { model: runModel }) : {}),
		...(effortToSend ? { effort: effortToSend } : {}),
	} : undefined;

	const pickObjective = (picked: OrchestratorObjective | undefined) => {
		const start = startingIdentity(picked, taken, usedLooks);
		setObjective(picked);
		setSuggestedName(start.name);
		setColor(start.color);
		setCharacter(start.character);
		setObjectiveText(picked?.text ?? "");
		setError(undefined);
		setStep("meet");
	};

	// The machine's project folders, then the git folders in its home folder, read once the repos step opens.
	const [homeFolders, setHomeFolders] = useState<DirectoryEntry[]>();
	const [foldersError, setFoldersError] = useState<string>();
	const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
	useEffect(() => {
		if (step !== "repos" || homeFolders || !connected) return;
		let cancelled = false;
		setFoldersError(undefined);
		listDirectories(config)
			.then((listing) => { if (!cancelled) setHomeFolders(listing.entries); })
			.catch((cause) => { if (!cancelled) setFoldersError(userFacingError(cause)); });
		return () => { cancelled = true; };
	}, [config, connected, homeFolders, step]);
	const folders = homeFolders === undefined && !projects.some((project) => project.path) ? undefined : repoCandidates(projects, homeFolders ?? []);

	// Made by an earlier Create whose repos then failed: Create only adds them again.
	const made = useRef<string | undefined>(undefined);
	const create = async () => {
		setError(undefined);
		setStep("creating");
		let projectId = made.current;
		try {
			if (!projectId) {
				const wanted = { name: trimmedName, look, objective: objectiveText.trim() };
				if (lost) {
					projectId = lost.projectId ?? await findCreated(config, lost);
					if (projectId && (lost.projectId || wanted.name !== lost.name || wanted.look !== lost.look || wanted.objective !== lost.objective)) {
						// Kept first: this answer can be lost too, and then its old look no longer finds it.
						setLost({ ...lost, projectId });
						await setOrchestratorIdentity(config, projectId, { name: wanted.name, color: wanted.look, objective: wanted.objective });
					}
					if (projectId && JSON.stringify(lost.agent) !== JSON.stringify(orchestratorAgent)) {
						setLost({ ...lost, projectId, agent: orchestratorAgent });
						await setOrchestratorAgent(config, projectId, orchestratorAgent);
					}
				}
				if (!projectId) {
					try {
						projectId = await createOrchestratorProject(config, { name: trimmedName, color: look, objective: objectiveText, ...(objective ? { objectiveTemplate: objective.id } : {}), ...(orchestratorAgent ? { agent: orchestratorAgent } : {}) });
					} catch (cause) {
						const refused = cause instanceof ApiError && cause.status >= 400 && cause.status < 500 && cause.status !== 408;
						setLost(refused ? undefined : { ...wanted, known: new Set(projects.map((project) => project.id)), agent: orchestratorAgent });
						throw cause;
					}
				}
				made.current = projectId;
			}
			for (const path of picked) await addProjectRepo(config, projectId, path);
		} catch (cause) {
			haptics.error();
			if (cause instanceof ApiError && cause.code === "PROJECT_NOT_FOUND") {
				// Removed since it was made: the next Create makes another.
				made.current = undefined;
				setLost(undefined);
			}
			setError(userFacingError(cause));
			setStep(made.current ? "repos" : "meet");
			return;
		}
		try {
			const chat = await waitForOrchestratorChat(() => ensureOrchestratorChat(config, projectId));
			haptics.success();
			if (chat.kind === "open") await onCreated(projectId, chat.sessionId);
			else onSetUpFailed(projectId, "Its agent can't chat, so it opens as a project.");
		} catch (cause) {
			onSetUpFailed(projectId, cause instanceof Error ? cause.message : userFacingError(cause));
		}
	};

	if (step === "creating") {
		return <SettingUpOrchestrator name={trimmedName} look={look} />;
	}

	if (step === "objective") {
		const agentLabel = agents?.find((agent) => agent.id === runAgent)?.label ?? runAgent;
		const modelLabel = runModel ? spawnModelLabel(runAgent ?? "", catalog?.models ?? [], runModel) : "Default model";
		const shownEffort = effortChoices.find((choice) => choice.selected)?.value;
		return (
			<View style={styles.screen}>
				<ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page}>
					<Text style={styles.heading}>What should it work toward?</Text>
					{places ?? <Text style={styles.machine}>{`On ${machineName}`}</Text>}
					<View style={styles.list}>
						<SettingRow title="Agent" value={agents === undefined && !agentsError ? "Loading…" : agents?.length === 0 ? "None available" : agentLabel ?? "Choose an agent"} mark={runAgent ? <AgentLogo harness={runAgent} size={iconSize.lg} /> : undefined} onPress={chooseAgent} disabled={!agents?.length} styles={styles} testID="orchestrator-agent" />
						{runAgent ? <SettingRow title={catalog?.selectionMode === "mode" ? "Mode" : "Model"} value={modelLabel} onPress={chooseModel} disabled={!connected} styles={styles} testID="orchestrator-model" /> : null}
						{runAgent && effortChoices.length ? (
							<View style={styles.row}>
								<Text style={[styles.rowTitle, styles.rowText]}>Effort</Text>
								<Text style={styles.rowValue} numberOfLines={1}>{shownEffort ? effortLabel(shownEffort) : ""}</Text>
								<EffortSliderGauge slider={effortSlider} choices={effortChoices} disabled={!connected} testID="orchestrator-effort" />
							</View>
						) : null}
						{noOrchestratorAgent && !agentsError ? <Text style={styles.error} testID="orchestrator-no-agent">{noOrchestratorAgent}</Text> : null}
						{agentsError ? <Text accessibilityRole="alert" style={styles.error}>{agentsError}</Text> : null}
					</View>
					<View style={styles.list}>
						<ObjectiveRow title="Start from scratch" subtitle="Write your own objective" onPress={() => pickObjective(undefined)} styles={styles} testID="objective-scratch" />
						{ORCHESTRATOR_OBJECTIVES.map((item) => (
							<ObjectiveRow key={item.id} title={item.title} subtitle={item.subtitle} look={botLookToken(item.color, item.character)} onPress={() => pickObjective(item)} styles={styles} testID={`objective-${item.id}`} />
						))}
					</View>
				</ScrollView>
				<EffortSliderHost slider={effortSlider} choices={effortChoices} busy={false} onChoose={chooseEffort} />
			</View>
		);
	}

	if (step === "meet") {
		const canContinue = Boolean(trimmedName) && !nameTaken && !tooLong;
		return (
			<View style={styles.screen}>
				<ScrollView contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}>
					<View style={styles.meetFace}>
						<LiveOrchestratorFace preview look={look} size={96} label={trimmedName} />
					</View>
					<TextInput
						testID="orchestrator-name"
						accessibilityLabel="Name"
						value={name}
						onChangeText={setEditedName}
						maxLength={64}
						autoCapitalize="words"
						returnKeyType="done"
						placeholder="Name"
						placeholderTextColor={t.textFaint}
						{...textSelectionColors(t)}
						style={styles.nameInput}
					/>
					{nameTaken ? <Text accessibilityRole="alert" style={styles.error}>{`Another orchestrator or project here is called ${trimmedName}.`}</Text> : null}
					<LookPicker color={color} character={character} onChange={(next) => { setColor(next.color); setCharacter(next.character); }} />
					<Text style={styles.label}>Objective</Text>
					<TextInput
						testID="orchestrator-objective"
						accessibilityLabel="Objective"
						value={objectiveText}
						onChangeText={setObjectiveText}
						multiline
						placeholder="What should it work toward?"
						placeholderTextColor={t.textFaint}
						{...textSelectionColors(t)}
						style={styles.objectiveInput}
					/>
					{tooLong ? <Text accessibilityRole="alert" style={styles.error}>This objective is too long. Shorten it to continue.</Text> : null}
					{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
				</ScrollView>
				<View style={styles.actions}>
					<Button title="Back" variant="secondary" onPress={() => setStep("objective")} style={styles.action} />
					<Button title="Next" onPress={() => setStep("repos")} disabled={!canContinue} style={styles.action} />
				</View>
			</View>
		);
	}

	const toggle = (path: string) => setPicked((current) => {
		const next = new Set(current);
		if (next.has(path)) next.delete(path); else next.add(path);
		return next;
	});
	return (
		<View style={styles.screen}>
			<ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page}>
				<Text style={styles.heading}>Where should its agents work?</Text>
				<Text style={styles.machine}>{`Folders on ${machineName}`}</Text>
				{folders === undefined && !foldersError ? <View style={styles.loading}><Spinner accessibilityLabel="Loading folders" /></View> : null}
				{foldersError ? <Text style={styles.error}>{foldersError}</Text> : null}
				{folders && folders.length === 0 && homeFolders ? <Text style={styles.machine}>No repos found on this machine yet. Add them later.</Text> : null}
				<View style={styles.list}>
					{(folders ?? []).map((folder) => {
						const on = picked.has(folder.path);
						return (
							<Pressable key={folder.path} testID={`repo-${folder.name}`} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={folder.name} onPress={() => toggle(folder.path)} style={[styles.row, on && styles.rowOn]}>
								<View style={styles.rowText}>
									<Text style={styles.rowTitle} numberOfLines={1}>{folder.name}</Text>
									<Text style={styles.rowSubtitle} numberOfLines={1}>{folder.path}</Text>
								</View>
								<View style={[styles.check, on && styles.checkOn]} />
							</Pressable>
						);
					})}
				</View>
				{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
			</ScrollView>
			<View style={styles.actions}>
				<Button title="Back" variant="secondary" onPress={() => setStep("meet")} disabled={Boolean(made.current)} style={styles.action} />
				<Button title={picked.size ? `Create ${trimmedName}` : "Add repos later"} onPress={() => void create()} disabled={!connected} style={styles.action} />
			</View>
		</View>
	);
}

function SettingRow({ title, value, mark, onPress, disabled, styles, testID }: { title: string; value: string; mark?: ReactNode; onPress(): void; disabled: boolean; styles: ReturnType<typeof makeStyles>; testID: string }) {
	return (
		<Pressable testID={testID} accessibilityRole="button" accessibilityLabel={`${title}: ${value}`} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => [styles.row, pressed && styles.rowOn]}>
			<Text style={[styles.rowTitle, styles.rowText]}>{title}</Text>
			{mark}
			<Text style={styles.rowValue} numberOfLines={1}>{value}</Text>
		</Pressable>
	);
}

function ObjectiveRow({ title, subtitle, look, onPress, styles, testID }: { title: string; subtitle: string; look?: string; onPress(): void; styles: ReturnType<typeof makeStyles>; testID: string }) {
	return (
		<Pressable testID={testID} accessibilityRole="button" accessibilityLabel={`${title}. ${subtitle}`} onPress={onPress} style={({ pressed }) => [styles.row, pressed && styles.rowOn]}>
			<View style={styles.rowFace}>{look ? <OrchestratorFace look={look} size={32} /> : <Text style={styles.scratch}>✎</Text>}</View>
			<View style={styles.rowText}>
				<Text style={styles.rowTitle} numberOfLines={1}>{title}</Text>
				<Text style={styles.rowSubtitle} numberOfLines={1}>{subtitle}</Text>
			</View>
		</Pressable>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		screen: { flex: 1 },
		page: { paddingHorizontal: gutter, paddingTop: space.md, paddingBottom: space.xxl, gap: space.md },
		heading: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title3.fontSize, lineHeight: type.title3.lineHeight, fontWeight: "600" },
		machine: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		label: { fontFamily: "DMSans_500Medium", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		list: { gap: space.xs },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: t.bgSurface },
		rowOn: { backgroundColor: t.bgElevated },
		rowFace: { width: 32, height: 32, alignItems: "center", justifyContent: "center" },
		scratch: { color: t.textSecondary, fontSize: 18 },
		rowText: { flex: 1, minWidth: 0 },
		rowTitle: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight },
		rowValue: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight },
		rowSubtitle: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		check: { width: 22, height: 22, borderRadius: radius.pill, borderWidth: 2, borderColor: t.borderStrong },
		checkOn: { backgroundColor: t.textPrimary, borderColor: t.textPrimary },
		meetFace: { alignItems: "center", paddingVertical: space.sm },
		nameInput: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight, textAlign: "center", paddingVertical: space.xs },
		objectiveInput: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, minHeight: 96, maxHeight: 200, padding: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface, textAlignVertical: "top" },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		loading: { paddingVertical: space.lg, alignItems: "center" },
		actions: { flexDirection: "row", gap: space.sm, paddingHorizontal: gutter, paddingTop: space.sm, paddingBottom: space.xl },
		action: { flex: 1 },
	});
