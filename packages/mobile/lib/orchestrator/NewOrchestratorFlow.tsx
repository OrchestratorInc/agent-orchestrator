// New orchestrator, as desktop's NewOrchestratorOnboarding: what it works
// toward, then meeting it (name, look, objective), then where it lives (a
// machine or Orchestrator Cloud) and the repos its agents work in. Nothing is
// made until Create. Then the phone waits for its chat and opens it, where it
// says hello.
import { useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { botLookToken, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";
import { shuffledOrchestratorNames } from "../../../shared/orchestrator/names";
import type { ProjectInfo } from "../api";
import type { ServerConfig } from "../config";
import { CLOUD_HOST_ID } from "../cloud/mapping";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { machineBlocks, machineIssueTitle, type MachineIssue } from "../machineFreshness";
import { loadProjectPlaces } from "../localProject/recentFolders";
import { LoadingState } from "../LoadingState";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { textSelectionColors } from "../textSelection";
import { gutter, radius, space, type } from "../tokens";
import { Button } from "../ui";
import type { OrchestratorBackend } from "./backend";
import { cloneOntoMachine } from "./cloneRepo";
import { CloudGate, type CloudReadiness } from "./CloudGate";
import { waitForOrchestratorChat } from "./ensureChat";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { LookPicker } from "./LookPicker";
import { recoverLostCreate, type LostCreate } from "./lostCreate";
import { ORCHESTRATOR_OBJECTIVES, objectiveTooLong, startingIdentity, type OrchestratorObjective } from "./objectives";
import { OrchestratorFace } from "./OrchestratorFace";
import { PlaceChoice } from "./PlaceChoice";
import { folderHints, type GitHubPick } from "./repoChoices";
import { GitHubRepos, LONG_REPO_LIST, RepoAction, RepoRow, RepoSearchField } from "./RepoPicker";
import { SettingUpPage } from "./SettingUpPage";
import { useGitHubRepoSource } from "./useGitHubRepoSource";
import { useOrchestratorAgent } from "./useOrchestratorAgent";
import { useRepoFolders } from "./useRepoFolders";

/** Somewhere an orchestrator can live: a machine, with its folders, or Orchestrator Cloud. */
export type OrchestratorPlace = {
	id: string;
	label: string;
	backend: OrchestratorBackend;
	/** The machine; none for Cloud. */
	config?: ServerConfig;
	/** It answers now. What was entered waits for it otherwise. */
	connected: boolean;
	/** Its projects: their names and looks are taken. */
	projects: readonly ProjectInfo[];
};

type Step = "objective" | "meet" | "repos" | "creating";
/** `folders` names each picked folder by its path: another machine's list replaces the one it came from. */
type Picks = { folders: ReadonlyMap<string, string>; gitHub: readonly GitHubPick[] };
type JoiningRepo = { name: string; source: string };

const NO_PICKS: Picks = { folders: new Map(), gitHub: [] };
const NO_PROJECTS: readonly ProjectInfo[] = [];

const isGone = (cause: unknown) => String((cause as { code?: unknown } | undefined)?.code ?? "").toUpperCase() === "PROJECT_NOT_FOUND";

export function NewOrchestratorFlow({ places, offline = [], cloudReadiness, initialPlaceId, elsewhere = [], issues, onElsewhere, onMaking, onCreated, onSetUpFailed }: {
	places: readonly OrchestratorPlace[];
	/** Orchestrator V2 machines out of reach: listed, never picked. */
	offline?: readonly { id: string; label: string }[];
	cloudReadiness: CloudReadiness;
	initialPlaceId: string;
	/** Machines without Orchestrator V2, which make a project instead. */
	elsewhere?: readonly { id: string; label: string }[];
	/** What stops each machine, by its id. */
	issues?: ReadonlyMap<string, MachineIssue>;
	onElsewhere?(id: string): void;
	/** The name of the one being made; undefined once that stopped. */
	onMaking?(name: string | undefined): void;
	/** Made, and its chat is up: open it. */
	onCreated(placeId: string, projectId: string, sessionId: string): void | Promise<void>;
	/** Made, but its chat didn't come up: open its project instead. */
	onSetUpFailed(placeId: string, projectId: string, message: string): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [placeId, setPlaceId] = useState(initialPlaceId);
	const cloud = placeId === CLOUD_HOST_ID;
	// None while Cloud waits for a sign-in or a plan, or no machine is in reach.
	const place = places.find((item) => item.id === placeId) ?? places.find((item) => item.backend.cloud === cloud);
	const machines = [...places.filter((item) => !item.backend.cloud), ...offline.map((item) => ({ ...item, connected: false }))];
	const placeProjects = place?.projects ?? NO_PROJECTS;
	const [lostByPlace, setLostByPlace] = useState<Readonly<Record<string, LostCreate | undefined>>>({});
	const lostHere = place && lostByPlace[place.id];
	const setLost = (id: string, lost: LostCreate | undefined) => setLostByPlace((all) => ({ ...all, [id]: lost }));
	const usedLooks = useMemo(() => places.flatMap(({ projects }) => projects.flatMap((project) => (project.identity?.color ? [project.identity.color] : []))), [places]);
	const [step, setStep] = useState<Step>("objective");
	const [objective, setObjective] = useState<OrchestratorObjective>();
	const [nameOrder] = useState(() => shuffledOrchestratorNames());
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
	// Once made, or perhaps made by a lost Create, its name is its own.
	const [madeId, setMadeId] = useState<string>();
	const nameTaken = !madeId && trimmedName !== lostHere?.name && placeProjects.some((project) => project.id !== lostHere?.projectId &&
		[project.name, project.identity?.name].some((item) => item?.trim().toLowerCase() === trimmedName.toLowerCase()));

	const { agent, rows: agentRows, slider: effortSlider } = useOrchestratorAgent(place, Boolean(madeId));

	const pickObjective = (picked: OrchestratorObjective | undefined) => {
		const taken = places.flatMap(({ projects }) => projects.flatMap((project) => [project.name, project.identity?.name ?? ""])).filter(Boolean);
		const start = startingIdentity(picked, taken, usedLooks, nameOrder);
		setObjective(picked);
		setSuggestedName(start.name);
		setColor(start.color);
		setCharacter(start.character);
		setObjectiveText(picked?.text ?? "");
		setError(undefined);
		setStep("meet");
	};

	// Each place keeps its own: a machine's folders and Cloud's repos are not each other's.
	const [picksByPlace, setPicksByPlace] = useState<Readonly<Record<string, Picks>>>({});
	const { folders: folderPicks, gitHub: gitHubPicks } = (place && picksByPlace[place.id]) ?? NO_PICKS;
	const changePicks = (change: (picks: Picks) => Partial<Picks>) => {
		if (!place) return;
		setPicksByPlace((all) => {
			const now = all[place.id] ?? NO_PICKS;
			return { ...all, [place.id]: { ...now, ...change(now) } };
		});
	};
	const [fromGitHub, setFromGitHub] = useState(false);
	const [folderQuery, setFolderQuery] = useState("");
	const onRepos = step === "repos";
	const gitHub = useGitHubRepoSource(places.some((item) => item.backend.cloud) || (onRepos && fromGitHub));
	const { folders: listedFolders, loading: foldersLoading, error: foldersError } = useRepoFolders(place?.config, placeProjects, onRepos && Boolean(place?.connected));
	const folders = useMemo(() => {
		const listed = new Set(listedFolders.map((folder) => folder.path));
		return [...listedFolders, ...[...folderPicks].filter(([path]) => !listed.has(path)).map(([path, folder]) => ({ name: folder, path }))];
	}, [folderPicks, listedFolders]);
	const lastMachine = useRef<string>(undefined);
	const choosePlace = (id: string) => {
		if (!cloud) lastMachine.current = place?.id;
		setPlaceId(id);
		setFolderQuery("");
		setError(undefined);
	};

	// A Create whose repos then failed: the next one only adds those, and what it cloned stays cloned.
	const joined = useRef(new Set<string>());
	const cloned = useRef(new Map<string, string>());
	const [status, setStatus] = useState<string>();
	const reposToJoin = async (place: OrchestratorPlace): Promise<JoiningRepo[]> => {
		const repos = [...folderPicks].map(([path, repo]) => ({ name: repo, source: path }));
		for (const pick of gitHubPicks) {
			let source = pick.id;
			if (place.config) {
				const key = `${place.id} ${pick.key}`;
				source = cloned.current.get(key);
				if (!source) {
					setStatus(`Cloning ${pick.name}…`);
					source = await cloneOntoMachine(place.config, pick.cloneUrl, (await loadProjectPlaces(place.id)).destination);
					cloned.current.set(key, source);
				}
			}
			// A clone can be one of the folders ticked: it joins once.
			if (source && !repos.some((repo) => repo.source === source)) repos.push({ name: pick.name, source });
		}
		setStatus(undefined);
		return repos;
	};
	const make = async (place: OrchestratorPlace): Promise<string> => {
		const { backend } = place;
		const wanted = { name: trimmedName, look, objective: objectiveText.trim() };
		if (lostHere) {
			const found = await recoverLostCreate(backend, lostHere, wanted, agent, (next) => setLost(place.id, next));
			if (found) return found;
		}
		try {
			return await backend.create({ name: trimmedName, color: look, objective: objectiveText, ...(objective ? { objectiveTemplate: objective.id } : {}), ...(agent ? { agent } : {}) });
		} catch (cause) {
			setLost(place.id, backend.refused(cause) ? undefined : { ...wanted, known: new Set(place.projects.map((project) => project.id)), agent });
			throw cause;
		}
	};
	const create = async () => {
		if (!place) return;
		setError(undefined);
		setStep("creating");
		onMaking?.(trimmedName);
		const stop = (message: string) => {
			haptics.error();
			setStatus(undefined);
			setError(message);
			setStep("repos");
			onMaking?.(undefined);
		};
		let projectId = madeId;
		const failed: string[] = [];
		try {
			const repos = await reposToJoin(place);
			projectId ??= await make(place);
			setMadeId(projectId);
			for (const repo of repos) {
				if (joined.current.has(repo.source)) continue;
				try {
					await place.backend.addRepo(projectId, repo.source);
					joined.current.add(repo.source);
				} catch (cause) {
					if (isGone(cause)) throw cause;
					failed.push(`${repo.name}: ${userFacingError(cause)}`);
				}
			}
		} catch (cause) {
			if (isGone(cause)) {
				// Removed since it was made: the next Create makes another.
				setMadeId(undefined);
				setLost(place.id, undefined);
				joined.current.clear();
			}
			stop(userFacingError(cause));
			return;
		}
		if (failed.length) {
			stop(failed.join("\n"));
			return;
		}
		const id = projectId;
		try {
			const chat = await waitForOrchestratorChat(() => place.backend.ensureChat(id));
			haptics.success();
			if (chat.kind === "open") await onCreated(place.id, id, chat.sessionId);
			else onSetUpFailed(place.id, id, "Its agent can't chat, so it opens as a project.");
		} catch (cause) {
			onSetUpFailed(place.id, id, userFacingError(cause));
		}
	};

	if (step === "creating") {
		return <SettingUpPage name={trimmedName} look={look} status={status} />;
	}

	if (step === "objective") {
		return (
			<ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page}>
				<Text style={styles.heading}>What should it work toward?</Text>
				<View style={styles.list}>
					<ObjectiveRow title="Start from scratch" subtitle="Write your own objective" onPress={() => pickObjective(undefined)} styles={styles} testID="objective-scratch" />
					{ORCHESTRATOR_OBJECTIVES.map((item) => (
						<ObjectiveRow key={item.id} title={item.title} subtitle={item.subtitle} look={botLookToken(item.color, item.character)} onPress={() => pickObjective(item)} styles={styles} testID={`objective-${item.id}`} />
					))}
				</View>
				{elsewhere.map((item) => <Button key={item.id} title={`New project on ${item.label}`} variant="ghost" onPress={() => onElsewhere?.(item.id)} />)}
			</ScrollView>
		);
	}

	const nameTakenError = nameTaken ? <Text accessibilityRole="alert" style={styles.error}>{`Another orchestrator or project ${cloud ? "in Cloud" : `on ${place?.label}`} is called ${trimmedName}.`}</Text> : null;
	if (step === "meet") {
		// Elsewhere the name may be free: the last step checks it where it is made.
		const onlyPlace = places.length === 1 && (cloud || cloudReadiness === "plan");
		const canContinue = Boolean(trimmedName) && !(nameTaken && onlyPlace) && !tooLong;
		return (
			<View style={styles.screen}>
				<KeyboardAwareScrollView bottomOffset={space.lg} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.page}>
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
					{onlyPlace ? nameTakenError : null}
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
				</KeyboardAwareScrollView>
				<View style={styles.actions}>
					<Button title="Back" variant="secondary" onPress={() => setStep("objective")} style={styles.action} />
					<Button title="Next" onPress={() => { setError(undefined); setStep("repos"); }} disabled={!canContinue} style={styles.action} />
				</View>
			</View>
		);
	}

	const toggleFolder = ({ name: folder, path }: { name: string; path: string }) => changePicks(({ folders: current }) => {
		const next = new Map(current);
		if (!next.delete(path)) next.set(path, folder);
		return { folders: next };
	});
	const toggleGitHub = (pick: GitHubPick) => changePicks(({ gitHub: current }) => ({ gitHub: current.some((item) => item.key === pick.key) ? current.filter((item) => item.key !== pick.key) : [...current, pick] }));
	const hints = folderHints(folders);
	const needle = folderQuery.trim().toLowerCase();
	const shownFolders = folders.filter((folder) => folder.name.toLowerCase().includes(needle));
	const picked = folderPicks.size + gitHubPicks.length;
	const createLabel = madeId ? (picked ? "Try again" : `Open ${trimmedName}`) : picked ? `Create ${trimmedName}` : "Add repos later";
	// Out of reach for a moment, Cloud keeps showing what was picked.
	const cloudGate = cloud && cloudReadiness !== "ready" && !(cloudReadiness === "loading" && place) && !(cloudReadiness === "agent" && madeId) ? cloudReadiness : undefined;
	const offlineMachine = cloud || place?.connected ? undefined : (place ?? machines[0]);
	const issue = issues?.get(cloud ? CLOUD_HOST_ID : (place ?? machines[0])?.id ?? "");
	const stopped = issue ? machineIssueTitle(issue) : offlineMachine ? `${offlineMachine.label} isn't connected.` : undefined;
	return (
		<View style={styles.screen}>
			<KeyboardAwareScrollView bottomOffset={space.lg} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={styles.page}>
				<Text style={styles.heading}>Where should its agents work?</Text>
				{machines.length
					? <PlaceChoice cloud={cloud} machines={machines} machineId={place?.id ?? machines[0].id} disabled={Boolean(madeId)} onCloud={(on) => choosePlace(on ? CLOUD_HOST_ID : lastMachine.current ?? machines[0].id)} onMachine={choosePlace} />
					: <Text style={styles.machine}>In Cloud</Text>}
				{nameTakenError}
				{agentRows}
				{cloudGate ? <CloudGate readiness={cloudGate} /> : place ? (
					<View style={styles.list}>
						{cloud ? null : <RepoAction testID="repo-from-github" icon="git-branch" label="Add from GitHub" expanded={fromGitHub} onPress={() => setFromGitHub((open) => !open)} />}
						<GitHubRepos key={place.id} source={gitHub} cloud={cloud} open={cloud || fromGitHub} picks={gitHubPicks} onToggle={toggleGitHub} />
					</View>
				) : null}
				{cloud || !place ? null : (
					<View style={styles.list}>
						{folders.length > LONG_REPO_LIST || folderQuery ? <RepoSearchField testID="repo-search" value={folderQuery} onChange={setFolderQuery} placeholder={`Search ${place.label}`} /> : null}
						{shownFolders.map((folder) => (
							<RepoRow key={folder.path} testID={`repo-${folder.name}`} name={folder.name} detail={hints.get(folder.path)} checked={folderPicks.has(folder.path)} onPress={() => toggleFolder(folder)} />
						))}
						{foldersLoading ? <View style={styles.loading}><LoadingState label="Loading repos" /></View> : null}
						{foldersError ? <Text style={styles.error}>{foldersError}</Text> : null}
						{folderQuery.trim() && !shownFolders.length ? <Text style={styles.machine}>{`No repos match “${folderQuery.trim()}”`}</Text> : null}
					</View>
				)}
			</KeyboardAwareScrollView>
			{error ? <Text accessibilityRole="alert" style={[styles.error, styles.stepError]}>{error}</Text> : null}
			{stopped ? <Text style={[styles.machine, styles.stepError]}>{stopped}</Text> : null}
			<View style={styles.actions}>
				<Button title="Back" variant="secondary" onPress={() => setStep("meet")} disabled={Boolean(madeId)} style={styles.action} />
				<Button title={createLabel} onPress={() => void create()} disabled={!place?.connected || machineBlocks(issue) || Boolean(cloudGate) || (cloud && !madeId && cloudReadiness === "loading") || nameTaken} style={styles.action} />
			</View>
			{effortSlider}
		</View>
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
		rowSubtitle: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		meetFace: { alignItems: "center", paddingVertical: space.sm },
		nameInput: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight, textAlign: "center", paddingVertical: space.xs },
		objectiveInput: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, minHeight: 96, maxHeight: 200, padding: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface, textAlignVertical: "top" },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		stepError: { paddingHorizontal: gutter, paddingTop: space.sm },
		loading: { paddingVertical: space.lg, alignItems: "center" },
		actions: { flexDirection: "row", gap: space.sm, paddingHorizontal: gutter, paddingTop: space.sm, paddingBottom: space.xl },
		action: { flex: 1 },
	});
