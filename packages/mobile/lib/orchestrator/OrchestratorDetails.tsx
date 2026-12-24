// A V2 orchestrator's details, as desktop's orchestrator panel: its face and
// look, its name, its objective, its routines, the workers it started and the
// repos they work in. Each change saves to the machine at once.
import { useState } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { botLookToken, parseBotLook, type BotCharacter, type BotColor } from "../../../shared/orchestrator/bot-look";
import { setOrchestratorIdentity, type DashboardSession, type ProjectInfo } from "../api";
import type { ServerConfig } from "../config";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { statusVisual, type Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { textSelectionColors } from "../textSelection";
import { gutter, radius, space, type } from "../tokens";
import { Button } from "../ui";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { LookPicker } from "./LookPicker";
import { CHARACTER_NAMES, COLOR_NAMES, ORCHESTRATOR_OBJECTIVES, objectiveRulesTooLong, objectiveTooLong } from "./objectives";
import type { OrchestratorIdentity, OrchestratorPresentation } from "./identity";
import { OrchestratorRepos } from "./OrchestratorRepos";
import { OrchestratorRoutines } from "./OrchestratorRoutines";

type Shown = Extract<OrchestratorPresentation, { kind: "orchestrator" }>;

export function OrchestratorDetails({ config, projectId, presentation, machineName, projects, workers, onSaved, onOpenChat, onOpenWorker }: {
	config: ServerConfig;
	projectId: string;
	presentation: Shown;
	machineName: string;
	/** The machine's projects, whose folders it can add. */
	projects: readonly ProjectInfo[];
	/** The workers its session started. */
	workers: readonly DashboardSession[];
	/** Saved: read the machine again so every face and name follows. */
	onSaved(): void;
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
	const [template, setTemplate] = useState(presentation.objectiveTemplate ?? "");
	const [savedTemplate, setSavedTemplate] = useState(presentation.objectiveTemplate ?? "");
	const [rules, setRules] = useState(presentation.objectiveRules ?? "");
	const [savedRules, setSavedRules] = useState(presentation.objectiveRules ?? "");
	const [error, setError] = useState<string>();
	const [saving, setSaving] = useState(false);

	// The identity the machine stored, or null for a save it did not take; undefined when its answer names none.
	const save = async (body: Parameters<typeof setOrchestratorIdentity>[2], undo: () => void): Promise<OrchestratorIdentity | undefined | null> => {
		setError(undefined);
		setSaving(true);
		try {
			const stored = await setOrchestratorIdentity(config, projectId, body);
			onSaved();
			return stored;
		} catch (cause) {
			haptics.error();
			undo();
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
	const commitName = async () => {
		const trimmed = name.trim();
		if (!trimmed || trimmed === savedName) {
			setName(savedName);
			return;
		}
		if ((await save({ name: trimmed }, () => setName(savedName))) !== null) setSavedName(trimmed);
	};
	const objectiveText = objective.trim();
	const objectiveChanged = objectiveText !== savedObjective.trim();
	const pickedTemplate = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === template);
	const rulesTakeTemplate = pickedTemplate !== undefined && template !== savedTemplate && objectiveText !== "";
	const rulesChanged = !rulesTakeTemplate && objectiveText !== "" && rules.trim() !== savedRules.trim();
	const tooLong = objectiveTooLong(objective);
	const rulesTooLong = rulesChanged && objectiveRulesTooLong(rules);
	const objectiveDirty = objectiveChanged || rulesChanged || rulesTakeTemplate;
	const pickTemplate = (id: string) => {
		setTemplate(id);
		const ready = ORCHESTRATOR_OBJECTIVES.find((item) => item.id === id);
		if (ready) setObjective(ready.text);
	};
	const saveObjective = async () => {
		const body: Parameters<typeof setOrchestratorIdentity>[2] = {};
		if (objectiveChanged || rulesTakeTemplate) body.objective = objectiveText;
		if (rulesTakeTemplate && pickedTemplate) body.objectiveTemplate = pickedTemplate.id;
		if (rulesChanged) body.objectiveRules = rules.trim();
		const stored = await save(body, () => {});
		if (stored === null) return;
		const newObjective = body.objective !== undefined && body.objective !== savedObjective;
		// What the machine stored: a template's rules, or no template from a machine that predates them.
		const nextTemplate = stored ? stored.objectiveTemplate ?? "" : body.objectiveTemplate ?? (newObjective ? "" : savedTemplate);
		const nextRules = stored ? stored.objectiveRules ?? "" : body.objectiveRules ?? (newObjective || body.objectiveTemplate ? "" : savedRules);
		setSavedObjective(stored ? stored.objective ?? "" : objectiveText);
		setObjective(stored ? stored.objective ?? "" : objectiveText);
		setTemplate(nextTemplate);
		setSavedTemplate(nextTemplate);
		setRules(nextRules);
		setSavedRules(nextRules);
	};
	const clearObjective = () => {
		Alert.alert("Clear the objective?", "The orchestrator stops working toward it. Its rules and the routines that came with it are removed.", [
			{ text: "Cancel", style: "cancel" },
			{ text: "Clear objective", style: "destructive", onPress: () => void save({ objective: "" }, () => {}).then((saved) => {
				if (saved === null) return;
				for (const set of [setObjective, setSavedObjective, setTemplate, setSavedTemplate, setRules, setSavedRules]) set("");
			}) },
		]);
	};
	const token = botLookToken(look.color, look.character);

	return (
		<ScrollView contentInsetAdjustmentBehavior="automatic" keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}>
			<View style={styles.header}>
				<Pressable
					testID="details-face"
					accessibilityRole="button"
					accessibilityLabel={`Look: ${CHARACTER_NAMES[look.character]}, ${COLOR_NAMES[look.color]}`}
					accessibilityHint={picking ? "Hides the looks" : "Shows the looks"}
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
					editable={!saving}
					{...textSelectionColors(t)}
					style={styles.name}
				/>
				<Text style={styles.machine}>{machineName}</Text>
			</View>
			{picking ? <LookPicker color={look.color} character={look.character} onChange={changeLook} disabled={saving} /> : null}
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
			<Button title="Open chat" onPress={onOpenChat} />

			<Text style={styles.section}>Objective</Text>
			<ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.templates}>
				{[{ id: "", title: "Write your own" }, ...ORCHESTRATOR_OBJECTIVES].map((item) => {
					const checked = item.id === template;
					return (
						<Pressable key={item.id || "own"} testID={`details-template-${item.id || "own"}`} accessibilityRole="radio" accessibilityState={{ checked }} accessibilityLabel={item.title} disabled={saving} onPress={() => pickTemplate(item.id)} style={[styles.template, checked && styles.templateChecked]}>
							<Text style={[styles.templateTitle, checked && styles.templateTitleChecked]}>{item.title}</Text>
						</Pressable>
					);
				})}
			</ScrollView>
			<TextInput
				testID="details-objective"
				accessibilityLabel="Objective"
				value={objective}
				onChangeText={setObjective}
				editable={!saving}
				multiline
				placeholder="What should it work toward?"
				placeholderTextColor={t.textFaint}
				{...textSelectionColors(t)}
				style={styles.objective}
			/>
			{tooLong ? <Text accessibilityRole="alert" style={styles.error}>This objective is too long. Shorten it to save.</Text> : null}
			{savedTemplate && !objectiveDirty ? <Text style={styles.empty}>{`From the ${ORCHESTRATOR_OBJECTIVES.find((item) => item.id === savedTemplate)?.title ?? savedTemplate} template`}</Text> : null}
			{objectiveText ? <>
				<Text style={styles.section}>How it works toward it</Text>
				{rulesTakeTemplate && pickedTemplate
					? <Text testID="details-objective-rules-template" style={styles.empty}>{`Saving gives it the ${pickedTemplate.title} template's rules.`}</Text>
					: <TextInput
						testID="details-objective-rules"
						accessibilityLabel="How it works toward it"
						value={rules}
						onChangeText={setRules}
						editable={!saving}
						multiline
						placeholder="No rules yet. It writes its own once it starts on the objective."
						placeholderTextColor={t.textFaint}
						{...textSelectionColors(t)}
						style={styles.objective}
					/>}
				{objectiveChanged && !rulesTakeTemplate && !rulesChanged && savedObjective ? <Text style={styles.empty}>A new objective clears these rules, and it writes new ones.</Text> : null}
				{rulesTooLong ? <Text accessibilityRole="alert" style={styles.error}>These rules are too long. Keep them under 8 KB to save.</Text> : null}
			</> : null}
			{objectiveDirty ? <Button title="Save objective" variant="secondary" loading={saving} disabled={tooLong || rulesTooLong} onPress={() => void saveObjective()} /> : null}
			{savedObjective && !objectiveDirty ? <Button title="Clear objective" variant="danger" disabled={saving} onPress={clearObjective} /> : null}

			<OrchestratorRoutines config={config} projectId={projectId} />

			<Text style={styles.section}>{workers.length ? `Workers · ${workers.length}` : "Workers"}</Text>
			{workers.length === 0 ? <Text style={styles.empty}>None yet</Text> : null}
			{workers.map((worker) => {
				const visual = statusVisual(t, worker.status);
				return (
					<Pressable key={worker.id} testID={`details-worker-${worker.id}`} accessibilityRole="button" accessibilityLabel={`${worker.displayName || worker.id}. ${visual.label}`} onPress={() => onOpenWorker(worker)} style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}>
						<View style={[styles.dot, { backgroundColor: visual.color }]} />
						<Text style={styles.rowTitle} numberOfLines={1}>{worker.displayName || worker.issueTitle || worker.id}</Text>
						<Text style={styles.rowMeta} numberOfLines={1}>{visual.label}</Text>
					</Pressable>
				);
			})}

			<OrchestratorRepos config={config} projectId={projectId} projects={projects} />
		</ScrollView>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		page: { paddingHorizontal: gutter, paddingTop: space.md, paddingBottom: space.xxl, gap: space.md },
		header: { alignItems: "center", gap: space.xs },
		name: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight, textAlign: "center", minWidth: 160, paddingVertical: space.xs },
		machine: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		section: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.sm },
		templates: { gap: space.xs },
		template: { minHeight: 36, justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface },
		templateChecked: { backgroundColor: t.bgElevated },
		templateTitle: { fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		templateTitleChecked: { color: t.textPrimary },
		objective: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, minHeight: 80, maxHeight: 220, padding: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface, textAlignVertical: "top" },
		row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: t.bgSurface },
		rowPressed: { backgroundColor: t.bgElevated },
		dot: { width: 8, height: 8, borderRadius: 4 },
		rowTitle: { flex: 1, fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		rowMeta: { flexShrink: 1, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		empty: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
