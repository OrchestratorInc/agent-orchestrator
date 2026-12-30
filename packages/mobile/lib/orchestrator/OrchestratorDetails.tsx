// A V2 orchestrator's details, as desktop's orchestrator panel: its face and
// look, its name, its objective, its routines, the workers it started and the
// repos they work in. Each change saves to the machine at once.
import { useEffect, useRef, useState } from "react";
import { Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { botLookToken, parseBotLook, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";
import type { DashboardSession, ProjectInfo } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { ListAge } from "../ListAge";
import { MachineUnreachableError } from "../machineConnection";
import { machineBlocks, type MachineIssue } from "../machineFreshness";
import { statusVisual, type Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { textSelectionColors } from "../textSelection";
import { gutter, radius, space, type } from "../tokens";
import { Button } from "../ui";
import type { OrchestratorBackend } from "./backend";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { LookPicker } from "./LookPicker";
import { CHARACTER_NAMES, COLOR_NAMES, objectiveRulesTooLong, objectiveTooLong } from "./objectives";
import type { OrchestratorIdentity, OrchestratorPresentation } from "./identity";
import { OrchestratorRepos } from "./OrchestratorRepos";
import { OrchestratorRoutines } from "./OrchestratorRoutines";

type Shown = Extract<OrchestratorPresentation, { kind: "orchestrator" }>;

export function OrchestratorDetails({ backend, config, connect, hostId, issue, projectId, presentation, machineName, projects, workers, readOnly = false, chatOpens = true, opening = false, onSaved, onRetry, onOpenChat, onOpenWorker }: {
	backend: OrchestratorBackend;
	/** Its machine, whose folders can be added; none for Cloud. */
	config?: ServerConfig;
	/** Its machine's route for a change, waiting for one that dropped a moment ago; none for Cloud. */
	connect?(): Promise<ServerConfig>;
	hostId: string;
	/** What stops its machine: nothing here can be changed until it answers. */
	issue?: MachineIssue;
	projectId: string;
	presentation: Shown;
	machineName: string;
	/** The machine's projects, whose folders it can add. */
	projects: readonly ProjectInfo[];
	/** The workers its session started. */
	workers: readonly DashboardSession[];
	/** Someone else's: it can be talked to, with nothing here to change. */
	readOnly?: boolean;
	/** Its chat is there to open; otherwise its machine has to start it. */
	chatOpens?: boolean;
	opening?: boolean;
	/** Saved: read the machine again so every face and name follows. */
	onSaved(): void;
	onRetry(): Promise<unknown>;
	onOpenChat(): void;
	onOpenWorker(session: DashboardSession): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const parsed = parseBotLook(presentation.look);
	// Shown at once, saved behind: a failed save puts the last saved one back.
	const [look, setLook] = useState<{ color: BotColor; character: BotCharacter }>({ color: parsed.color as BotColor, character: presentation.character });
	const [picking, setPicking] = useState(false);
	const [name, setName] = useState(presentation.name);
	const [savedName, setSavedName] = useState(presentation.name);
	const [objective, setObjective] = useState(presentation.objective ?? "");
	const [savedObjective, setSavedObjective] = useState(presentation.objective ?? "");
	const [rules, setRules] = useState(presentation.objectiveRules ?? "");
	const [savedRules, setSavedRules] = useState(presentation.objectiveRules ?? "");
	const [error, setError] = useState<string>();
	const [saving, setSaving] = useState(false);
	const [routinesRevision, setRoutinesRevision] = useState(0);
	const blocked = machineBlocks(issue);

	// The identity the machine stored, or null for a save it did not take; undefined when its answer names none.
	const save = async (body: Parameters<OrchestratorBackend["saveIdentity"]>[1], undo: (cause: unknown) => void): Promise<OrchestratorIdentity | undefined | null> => {
		setError(undefined);
		setSaving(true);
		try {
			const stored = await backend.saveIdentity(projectId, body);
			onSaved();
			return stored;
		} catch (cause) {
			haptics.error();
			undo(cause);
			setError(userFacingError(cause));
			return null;
		} finally {
			setSaving(false);
		}
	};
	const changeLook = (next: { color: BotColor; character: BotCharacter }) => {
		const before = look;
		setLook(next);
		void save({ color: botLookToken(next.color, next.character) }, () => setLook(before));
	};
	// One save of the name at a time: a commit made meanwhile runs after it.
	const nameSaving = useRef(false);
	const nameDue = useRef(false);
	const [nameSaves, setNameSaves] = useState(0);
	const commitName = async () => {
		if (blocked) return;
		if (nameSaving.current) {
			nameDue.current = true;
			return;
		}
		nameDue.current = false;
		const trimmed = name.trim();
		if (!trimmed || trimmed === savedName) {
			setName(savedName);
			return;
		}
		nameSaving.current = true;
		let unreached = false;
		const stored = await save({ name: trimmed }, (cause) => {
			unreached = cause instanceof MachineUnreachableError;
			if (!unreached) setName((current) => (current.trim() === trimmed ? savedName : current));
		});
		nameSaving.current = false;
		if (stored !== null) setSavedName(trimmed);
		if (unreached) nameDue.current = true;
		else setNameSaves((n) => n + 1);
	};
	// A name typed as the machine dropped, or one it never answered for, is saved once it is back.
	const commit = useRef(commitName);
	commit.current = commitName;
	const answers = !issue;
	useEffect(() => { if (!blocked) void commit.current(); }, [blocked]);
	useEffect(() => { if (nameDue.current) void commit.current(); }, [answers, nameSaves]);
	const objectiveText = objective.trim();
	const objectiveChanged = objectiveText !== savedObjective.trim();
	const rulesChanged = objectiveText !== "" && rules.trim() !== savedRules.trim();
	const tooLong = objectiveTooLong(objective);
	const rulesTooLong = rulesChanged && objectiveRulesTooLong(rules);
	const objectiveDirty = objectiveChanged || rulesChanged;
	const saveObjective = async () => {
		if (objectiveText === "" && savedObjective !== "") {
			clearObjective();
			return;
		}
		const body: Parameters<OrchestratorBackend["saveIdentity"]>[1] = {};
		if (objectiveChanged) body.objective = objectiveText;
		if (rulesChanged) body.objectiveRules = rules.trim();
		const stored = await save(body, () => {});
		if (stored === null) return;
		const newObjective = body.objective !== undefined && body.objective !== savedObjective;
		const nextRules = stored ? stored.objectiveRules ?? "" : body.objectiveRules ?? (newObjective ? "" : savedRules);
		setSavedObjective(stored ? stored.objective ?? "" : objectiveText);
		setObjective(stored ? stored.objective ?? "" : objectiveText);
		setRules(nextRules);
		setSavedRules(nextRules);
		setRoutinesRevision((n) => n + 1);
	};
	const clearObjective = () => {
		Alert.alert("Clear the objective?", "The orchestrator stops working toward it. Its rules and the routines that came with it are removed.", [
			{ text: "Cancel", style: "cancel" },
			{ text: "Clear objective", style: "destructive", onPress: () => void save({ objective: "" }, () => {}).then((saved) => {
				if (saved === null) return;
				for (const set of [setObjective, setSavedObjective, setRules, setSavedRules]) set("");
				setRoutinesRevision((n) => n + 1);
			}) },
		]);
	};
	const token = botLookToken(look.color, look.character);

	return (
		<KeyboardAwareScrollView bottomOffset={space.lg} contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}>
			<View style={styles.header}>
				<Pressable
					testID="details-face"
					accessibilityRole={readOnly ? "image" : "button"}
					accessibilityState={{ disabled: !readOnly && blocked }}
					disabled={readOnly || blocked}
					accessibilityLabel={`Look: ${CHARACTER_NAMES[look.character]}, ${COLOR_NAMES[look.color]}`}
					accessibilityHint={readOnly ? undefined : picking ? "Hides the looks" : "Shows the looks"}
					onPress={() => setPicking((open) => !open)}
				>
					<LiveOrchestratorFace look={token} size={72} />
				</Pressable>
				<TextInput
					testID="details-name"
					accessibilityLabel="Name"
					value={name}
					onChangeText={setName}
					onSubmitEditing={() => void commitName()}
					onBlur={() => void commitName()}
					returnKeyType="done"
					maxLength={64}
					editable={!saving && !readOnly && !blocked}
					{...textSelectionColors(t)}
					style={styles.name}
				/>
				<View style={styles.machineLine}>
					<Text style={styles.machine} numberOfLines={1}>{machineName}</Text>
					{issue ? <ListAge hostId={hostId} onRetry={onRetry} /> : null}
				</View>
			</View>
			{picking ? <LookPicker color={look.color} character={look.character} onChange={changeLook} disabled={saving || blocked} /> : null}
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
			<Button title="Open chat" loading={opening} disabled={blocked && !chatOpens} onPress={onOpenChat} />

			<Text style={styles.section}>Objective</Text>
			<TextInput
				testID="details-objective"
				accessibilityLabel="Objective"
				value={objective}
				onChangeText={setObjective}
				multiline
				editable={!saving && !readOnly}
				placeholder="What should it work toward?"
				placeholderTextColor={t.textFaint}
				{...textSelectionColors(t)}
				style={styles.objective}
			/>
			{tooLong ? <Text accessibilityRole="alert" style={styles.error}>This objective is too long. Shorten it to save.</Text> : null}
			{objectiveText && backend.objectiveRules ? <>
				<Text style={styles.section}>How it works toward it</Text>
				<TextInput
					testID="details-objective-rules"
					accessibilityLabel="How it works toward it"
					value={rules}
					onChangeText={setRules}
					editable={!saving && !readOnly}
					multiline
					placeholder="No rules yet. It writes its own once it starts on the objective."
					placeholderTextColor={t.textFaint}
					{...textSelectionColors(t)}
					style={styles.objective}
				/>
				{objectiveChanged && !rulesChanged && savedObjective ? <Text style={styles.empty}>A new objective clears these rules, and it writes new ones.</Text> : null}
				{rulesTooLong ? <Text accessibilityRole="alert" style={styles.error}>These rules are too long. Keep them under 8 KB to save.</Text> : null}
			</> : null}
			{objectiveDirty ? <Button title="Save objective" variant="secondary" loading={saving} disabled={tooLong || rulesTooLong || blocked} onPress={() => void saveObjective()} /> : null}
			{savedObjective && !objectiveDirty && !readOnly ? <Button title="Clear objective" variant="danger" disabled={saving || blocked} onPress={clearObjective} /> : null}

			<OrchestratorRoutines backend={backend} projectId={projectId} revision={routinesRevision} issue={issue} readOnly={readOnly} />

			<Text style={styles.section}>{workers.length ? `Workers · ${workers.length}` : "Workers"}</Text>
			{workers.length === 0 ? <Text style={styles.empty}>None yet</Text> : null}
			{workers.map((worker) => {
				const visual = statusVisual(t, worker.status);
				return (
					<Pressable key={worker.id} testID={`details-worker-${worker.id}`} accessibilityRole="button" accessibilityLabel={`${worker.displayName || worker.id}. ${visual.label}`} onPress={() => onOpenWorker(worker)} style={({ pressed }) => [styles.row, blocked && styles.lastKnown, pressed && styles.rowPressed]}>
						<View style={[styles.dot, { backgroundColor: visual.color }]} />
						<Text style={styles.rowTitle} numberOfLines={1}>{worker.displayName || worker.issueTitle || worker.id}</Text>
						<Text style={styles.rowMeta} numberOfLines={1}>{visual.label}</Text>
					</Pressable>
				);
			})}

			<OrchestratorRepos backend={backend} config={config} connect={connect} issue={issue} projectId={projectId} projects={projects} readOnly={readOnly} />
		</KeyboardAwareScrollView>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		page: { paddingHorizontal: gutter, paddingTop: space.md, paddingBottom: space.xxl, gap: space.md },
		header: { alignItems: "center", gap: space.xs },
		name: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight, textAlign: "center", minWidth: 160, paddingVertical: space.xs },
		machineLine: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, minHeight: 26, maxWidth: "100%" },
		machine: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		section: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.sm },
		objective: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, minHeight: 80, maxHeight: 220, padding: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface, textAlignVertical: "top" },
		row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface },
		lastKnown: { opacity: 0.55 },
		rowPressed: { backgroundColor: t.bgElevated },
		dot: { width: 8, height: 8, borderRadius: 4 },
		rowTitle: { flex: 1, fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		rowMeta: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		empty: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
