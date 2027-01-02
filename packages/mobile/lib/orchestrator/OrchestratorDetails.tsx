import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { agentBlocked } from "../agentsView";
import type { DashboardSession, ProjectInfo } from "../api";
import { AppSymbol } from "../AppSymbol";
import type { ServerConfig } from "../config";
import { usePressFeedback } from "../pressFeedback";
import { statusVisual, type Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { gutter, iconSize, radius, space, touchTarget, type } from "../tokens";
import { Button } from "../ui";
import { useGlassBarInset } from "../useHeaderOverlap";
import type { OrchestratorBackend } from "./backend";
import { DetailsSection } from "./DetailsSection";
import type { OrchestratorPresentation } from "./identity";
import { LiveOrchestratorFace } from "./LiveOrchestratorFace";
import { CHARACTER_NAMES } from "./objectives";
import { ORCHESTRATOR_TEXT } from "./OrchestratorTextEditor";
import { OrchestratorRepos } from "./OrchestratorRepos";
import { OrchestratorRoutines } from "./OrchestratorRoutines";
import type { OrchestratorTextField } from "./textHandoff";

type Shown = Extract<OrchestratorPresentation, { kind: "orchestrator" }>;

const WORKERS_SHOWN = 3;
const PREVIEW_LINES = 4;
const PREVIEW_CHARACTERS = 600;
const RUNNING = new Set(["working", "spawning", "detecting"]);

const workerRank = (worker: DashboardSession) => (agentBlocked(worker) ? 0 : RUNNING.has(worker.status ?? "") ? 1 : 2);

/** A V2 orchestrator's details: who it is, what it works toward, and what it has. */
export function OrchestratorDetails({ backend, config, projectId, presentation, machineName, projects, workers, readOnly = false, onOpenChat, onOpenWorker, onEditLook, onOpenText, onNameHidden }: {
	backend: OrchestratorBackend;
	/** Its machine, whose folders can be added; none for Cloud. */
	config?: ServerConfig;
	projectId: string;
	presentation: Shown;
	machineName: string;
	/** The machine's projects, whose folders it can add. */
	projects: readonly ProjectInfo[];
	/** The workers its session started. */
	workers: readonly DashboardSession[];
	/** Someone else's: it can be talked to, with nothing here to change. */
	readOnly?: boolean;
	onOpenChat(): void;
	onOpenWorker(session: DashboardSession): void;
	onEditLook(): void;
	onOpenText(field: OrchestratorTextField, text: string | undefined, onStored: (text: string) => void): void;
	/** Whether its name has scrolled up under the bar. */
	onNameHidden(hidden: boolean): void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const barInset = useGlassBarInset();
	const ios = Platform.OS === "ios";
	const headerHeight = useRef(0);
	const header = usePressFeedback("button");
	const row = usePressFeedback("row");
	const [objective, setObjective] = useSavedText(presentation.objective ?? "");
	const [routinesRevision, setRoutinesRevision] = useState(0);
	const instructions = useInstructions(backend, projectId);
	const [allWorkers, setAllWorkers] = useState(false);
	const ranked = [...workers].sort((a, b) => workerRank(a) - workerRank(b));
	const collapsed = !allWorkers && ranked.length > WORKERS_SHOWN + 1;
	const blocked = workers.filter((worker) => workerRank(worker) === 0).length;
	const running = workers.filter((worker) => workerRank(worker) === 1).length;
	const activity = blocked ? `${blocked} ${blocked === 1 ? "needs" : "need"} you` : running ? `${running} working` : undefined;

	return (
		<ScrollView
			contentInsetAdjustmentBehavior="automatic"
			contentContainerStyle={[styles.page, { paddingTop: (ios ? 0 : barInset) + space.xs }]}
			onScroll={({ nativeEvent }) => onNameHidden(nativeEvent.contentOffset.y + (ios ? barInset : 0) > headerHeight.current)}
			scrollEventThrottle={16}
		>
			<Pressable
				onLayout={({ nativeEvent }) => { headerHeight.current = nativeEvent.layout.height; }}
				testID="details-face"
				accessibilityRole={readOnly ? "header" : "button"}
				disabled={readOnly}
				accessibilityLabel={`${presentation.name}. ${CHARACTER_NAMES[presentation.character]}. ${machineName}${activity ? `. ${activity}` : ""}`}
				accessibilityHint={readOnly ? undefined : "Changes its look and name"}
				onPress={onEditLook}
				style={({ pressed }) => [styles.header, pressed && ios && header.pressed]}
			>
				<View>
					<LiveOrchestratorFace look={presentation.look} size={72} />
					{readOnly ? null : <View style={styles.pencil}><AppSymbol name="rename" size={iconSize.xs} color={t.textPrimary} /></View>}
				</View>
				<View style={styles.who}>
					<Text style={styles.name} numberOfLines={2}>{presentation.name}</Text>
					<Text style={styles.meta} numberOfLines={1}>{activity ? `${machineName} · ${activity}` : machineName}</Text>
				</View>
			</Pressable>
			<Button title="Open chat" onPress={onOpenChat} />

			{readOnly && !objective ? null : (
				<TextCard
					field="objective"
					text={objective}
					onPress={() => onOpenText("objective", objective, (next) => {
						setObjective(next);
						setRoutinesRevision((n) => n + 1);
					})}
				/>
			)}
			{readOnly && instructions.text === "" ? null : (
				<TextCard
					field="instructions"
					text={instructions.text}
					note={instructions.error ? "Couldn't load. Tap to try again." : instructions.text === undefined ? "Loading…" : undefined}
					onPress={() => {
						if (instructions.text !== undefined) onOpenText("instructions", undefined, instructions.set);
						else if (instructions.error) instructions.read();
					}}
				/>
			)}

			<DetailsSection title="Workers" count={workers.length}>
				{workers.length === 0 ? <View style={styles.row}><Text style={styles.empty}>None yet</Text></View> : null}
				{(collapsed ? ranked.slice(0, WORKERS_SHOWN) : ranked).map((worker) => {
					const visual = statusVisual(t, worker.status);
					return (
						<Pressable key={worker.id} testID={`details-worker-${worker.id}`} accessibilityRole="button" accessibilityLabel={`${worker.displayName || worker.id}. ${visual.label}`} onPress={() => onOpenWorker(worker)} android_ripple={row.android_ripple} style={({ pressed }) => [styles.row, pressed && row.pressed]}>
							<View style={[styles.dot, { backgroundColor: visual.color }]} />
							<Text style={styles.rowTitle} numberOfLines={1}>{worker.displayName || worker.issueTitle || worker.id}</Text>
							<Text style={styles.rowMeta} numberOfLines={1}>{visual.label}</Text>
						</Pressable>
					);
				})}
				{collapsed ? (
					<Pressable testID="details-workers-all" accessibilityRole="button" onPress={() => setAllWorkers(true)} android_ripple={row.android_ripple} style={({ pressed }) => [styles.row, pressed && row.pressed]}>
						<Text style={styles.more}>{`Show all ${workers.length}`}</Text>
					</Pressable>
				) : null}
			</DetailsSection>

			<OrchestratorRoutines backend={backend} projectId={projectId} revision={routinesRevision} readOnly={readOnly} />
			<OrchestratorRepos backend={backend} config={config} projectId={projectId} projects={projects} readOnly={readOnly} />
		</ScrollView>
	);
}

/** A long text's first lines; the whole of it opens on a page of its own. */
function TextCard({ field, text, note, onPress }: { field: OrchestratorTextField; text: string | undefined; note?: string; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const { title, placeholder } = ORCHESTRATOR_TEXT[field];
	const preview = text?.trim().slice(0, PREVIEW_CHARACTERS).replace(/\n\s*\n/g, "\n");
	return (
		<View style={styles.card}>
			<Pressable testID={`details-${field}`} accessibilityRole="button" accessibilityLabel={`${title}. ${preview || note || placeholder}`} accessibilityHint="Opens full screen" onPress={onPress} android_ripple={feedback.android_ripple} style={({ pressed }) => [styles.cardBody, pressed && feedback.pressed]}>
				<View style={styles.cardHead}>
					<Text style={styles.cardTitle}>{title}</Text>
					<AppSymbol name="expandPage" size={iconSize.sm} color={t.textTertiary} />
				</View>
				<Text style={preview ? styles.text : styles.empty} numberOfLines={PREVIEW_LINES}>{preview || note || placeholder}</Text>
			</Pressable>
		</View>
	);
}

/** What was just saved, until the machine's own answer changes. */
function useSavedText(server: string): [string, (text: string) => void] {
	const [saved, setSaved] = useState<string>();
	useEffect(() => setSaved(undefined), [server]);
	return [saved ?? server, setSaved];
}

function useInstructions(backend: OrchestratorBackend, projectId: string) {
	const [text, setText] = useState<string>();
	const [error, setError] = useState(false);
	const latest = useRef(0);
	const set = useCallback((next: string) => {
		latest.current += 1;
		setError(false);
		setText(next);
	}, []);
	const read = useCallback(() => {
		const id = ++latest.current;
		setError(false);
		backend.readInstructions(projectId)
			.then((next) => { if (id === latest.current) setText(next); })
			.catch(() => { if (id === latest.current) setError(true); });
	}, [backend, projectId]);
	useEffect(() => {
		read();
		return () => { latest.current += 1; };
	}, [read]);
	return { text, error, read, set };
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		page: { paddingHorizontal: gutter, paddingBottom: space.xxl, gap: space.md },
		header: { flexDirection: "row", alignItems: "center", gap: space.md, paddingBottom: space.xs },
		pencil: { position: "absolute", right: -space.hair, bottom: space.hair, width: iconSize.xl, height: iconSize.xl, alignItems: "center", justifyContent: "center", borderRadius: radius.pill, backgroundColor: t.bgElevated, borderWidth: 2, borderColor: t.bgBase },
		who: { flex: 1, minWidth: 0, gap: space.hair },
		name: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.title2.fontSize, lineHeight: type.title2.lineHeight },
		meta: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
		card: { borderRadius: radius.lg, overflow: "hidden", backgroundColor: t.bgSurface },
		cardBody: { gap: space.xs, padding: space.md },
		cardHead: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
		cardTitle: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		text: { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		row: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: touchTarget, paddingHorizontal: space.md },
		dot: { width: 8, height: 8, borderRadius: 4 },
		rowTitle: { flex: 1, fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		rowMeta: { flexShrink: 0, fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		more: { fontFamily: "DMSans_500Medium", color: t.textSecondary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		empty: { fontFamily: "DMSans_400Regular", color: t.textFaint, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
	});
