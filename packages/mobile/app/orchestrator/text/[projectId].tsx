import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useState } from "react";
import { Platform, StyleSheet, View } from "react-native";
import { AoError } from "../../../../shared/telemetry/ao-error";
import { backOr } from "../../../lib/backNavigation";
import { userFacingError } from "../../../lib/connectionError";
import { PillHeaderFrame } from "../../../lib/headerPill";
import { LoadingState } from "../../../lib/LoadingState";
import { ORCHESTRATOR_TEXT, OrchestratorTextEditor } from "../../../lib/orchestrator/OrchestratorTextEditor";
import { dropTextHandoff, textHandoff, type OrchestratorTextField } from "../../../lib/orchestrator/textHandoff";
import { useOrchestratorTarget } from "../../../lib/orchestrator/useOrchestratorTarget";
import { Button, EmptyState } from "../../../lib/ui";

export { RouteErrorBoundary as ErrorBoundary } from "../../../lib/RouteErrorBoundary";

/** An orchestrator's objective or the user's instructions, full screen. */
export default function OrchestratorTextScreen() {
	return <PillHeaderFrame><OrchestratorTextPage /></PillHeaderFrame>;
}

function OrchestratorTextPage() {
	const { projectId, hostId, field: named, handoffKey } = useLocalSearchParams<{ projectId: string; hostId: string; field?: string; handoffKey?: string }>();
	const field: OrchestratorTextField = named === "instructions" ? "instructions" : "objective";
	const router = useRouter();
	const { backend, presentation, readOnly, refresh } = useOrchestratorTarget(projectId, hostId);
	const [handoff] = useState(() => textHandoff(handoffKey));
	useEffect(() => () => dropTextHandoff(handoffKey), [handoffKey]);
	const [loaded, setLoaded] = useState(handoff?.text);
	const [error, setError] = useState<string>();
	const [attempt, setAttempt] = useState(0);
	const missing = loaded === undefined;
	const available = Boolean(presentation);
	const objective = presentation?.objective ?? "";
	useEffect(() => {
		if (!missing || !backend || !available) return;
		if (field === "objective") {
			setLoaded(objective);
			return;
		}
		let current = true;
		backend.readInstructions(projectId)
			.then((text) => {
				if (!current) return;
				setLoaded(text);
				handoff?.onStored(text);
			})
			.catch((cause) => { if (current) setError(userFacingError(cause)); });
		return () => { current = false; };
	}, [attempt, available, backend, field, handoff, missing, objective, projectId]);

	return (
		<View style={styles.screen}>
			<Stack.Screen options={{ title: ORCHESTRATOR_TEXT[field].title }} />
			{missing && Platform.OS === "ios" ? (
				<Stack.Toolbar placement="left">
					<Stack.Toolbar.Button onPress={() => backOr(router)}>{readOnly ? "Close" : "Cancel"}</Stack.Toolbar.Button>
				</Stack.Toolbar>
			) : null}
			{error ? <EmptyState icon="unplug" title="Couldn't load instructions" message={error} action={<Button title="Try again" icon="refresh-cw" onPress={() => { setError(undefined); setAttempt((n) => n + 1); }} />} />
				: loaded === undefined ? (backend && presentation ? <View style={styles.center}><LoadingState label="Loading" /></View> : <EmptyState icon="unplug" title="This orchestrator isn't available" />)
				: (
					<OrchestratorTextEditor
						field={field}
						initial={loaded}
						readOnly={readOnly}
						save={async (text) => {
							if (!backend) throw new AoError("ORCHESTRATOR_UNAVAILABLE", "This orchestrator isn't available right now. Try again once it's connected.");
							const stored = field === "instructions"
								? await backend.saveInstructions(projectId, text)
								: await backend.saveIdentity(projectId, { objective: text }).then((identity) => (identity ? identity.objective ?? "" : text));
							handoff?.onStored(stored);
							refresh();
						}}
					/>
				)}
		</View>
	);
}

const styles = StyleSheet.create({
	screen: { flex: 1 },
	center: { flex: 1, alignItems: "center", justifyContent: "center" },
});
