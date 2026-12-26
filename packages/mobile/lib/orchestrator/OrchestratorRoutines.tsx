import { Switch } from "@expo/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { OrchestratorRoutine } from "../api";
import { switchModifiers } from "../chat/elicitation-native-controls";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { InlineHost } from "../native-host";
import type { Theme } from "../theme";
import { useThemedStyles, useThemeState } from "../ThemeProvider";
import { radius, space, type } from "../tokens";
import { retryDetail } from "../retryDetail";
import { Button } from "../ui";
import type { OrchestratorBackend } from "./backend";

/** What went wrong with a routine's last run, in the desktop's words; a run that went well says nothing. */
const WENT_WRONG: Record<string, string> = {
	failed: "Couldn't run; trying again",
	missed: "Missed: Orchestrator wasn't running in time",
};

/** An orchestrator's routines, once it has any: what each does and when, and a switch that pauses it. */
export function OrchestratorRoutines({ backend, projectId, revision = 0, readOnly = false }: { backend: OrchestratorBackend; projectId: string; revision?: number; readOnly?: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const [routines, setRoutines] = useState<OrchestratorRoutine[]>([]);
	const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
	const [error, setError] = useState<string>();
	const [readError, setReadError] = useState<string>();
	const latestRead = useRef(0);
	const [retrying, setRetrying] = useState(false);
	const read = useCallback((retry = false) => {
		const id = ++latestRead.current;
		const isLatest = () => id === latestRead.current;
		if (!retry) setReadError(undefined);
		setRetrying(retry);
		backend.listRoutines(projectId)
			.then((next) => { if (isLatest()) { setReadError(undefined); setRoutines(next); } })
			.catch((cause) => { if (isLatest()) setReadError(userFacingError(cause)); })
			.finally(() => { if (isLatest()) setRetrying(false); });
		return () => { latestRead.current += 1; };
	}, [backend, projectId]);
	useEffect(() => read(), [read, revision]);
	if (routines.length === 0) {
		const detail = retryDetail("Routines", readError, "Retry") ?? "Couldn't load routines";
		return readError ? (
			<>
				<Text style={styles.section}>Routines</Text>
				<Text accessibilityRole="alert" style={styles.error}>{detail}</Text>
				<Button title="Retry" variant="secondary" loading={retrying} onPress={() => { read(true); }} />
			</>
		) : null;
	}

	const show = (id: string, paused: boolean) => setRoutines((current) => current.map((routine) => (routine.id === id ? { ...routine, paused } : routine)));
	const setPaused = async ({ id }: OrchestratorRoutine, paused: boolean) => {
		if (saving.has(id) || readOnly) return;
		setError(undefined);
		show(id, paused);
		setSaving((current) => new Set(current).add(id));
		try {
			await backend.setRoutinePaused(projectId, id, paused);
		} catch (cause) {
			haptics.error();
			show(id, !paused);
			setError(userFacingError(cause));
		} finally {
			setSaving((current) => new Set([...current].filter((item) => item !== id)));
		}
	};
	return (
		<>
			<Text style={styles.section}>Routines</Text>
			{routines.map((routine) => {
				const wrong = routine.lastResult && !routine.paused ? WENT_WRONG[routine.lastResult] : undefined;
				return (
					<View
						key={routine.id}
						testID={`details-routine-${routine.id}`}
						accessible
						accessibilityRole={readOnly ? "text" : "switch"}
						accessibilityLabel={`${routine.name}. ${routine.scheduleText}`}
						accessibilityState={readOnly ? undefined : { checked: !routine.paused }}
						accessibilityActions={readOnly ? undefined : [{ name: "activate" }]}
						onAccessibilityAction={(event) => { if (event.nativeEvent.actionName === "activate") void setPaused(routine, !routine.paused); }}
						style={styles.row}
					>
						<View style={styles.text}>
							<Text style={[styles.name, routine.paused && styles.quiet]} numberOfLines={1}>{routine.name}</Text>
							<Text style={styles.schedule} numberOfLines={1}>{routine.paused ? `${routine.scheduleText} · Paused` : routine.scheduleText}</Text>
							{wrong ? <Text style={styles.wrong}>{wrong}</Text> : null}
						</View>
						{readOnly ? null : (
							<View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
								<InlineHost matchContents colorScheme={scheme}>
									<Switch value={!routine.paused} onValueChange={(on) => void setPaused(routine, !on)} modifiers={switchModifiers} />
								</InlineHost>
							</View>
						)}
					</View>
				);
			})}
			{error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
		</>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		section: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, marginTop: space.sm },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 56, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: t.bgSurface },
		text: { flex: 1, minWidth: 0 },
		name: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
		quiet: { color: t.textTertiary },
		schedule: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		wrong: { fontFamily: "DMSans_400Regular", color: t.amber, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	});
