import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { DashboardSession } from "./api";
import { machineAppearance } from "./machineAppearance";
import { useOrchestratorNames } from "./orchestrator/useOrchestratorPresentation";
import { usePressFeedback } from "./pressFeedback";
import { ReviewActionButton } from "./review-action-button";
import { canRestore } from "./sessionStatus";
import { useApp } from "./store";
import { symbols } from "./symbols";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { space } from "./tokens";
import { WorkerRowBody, workerRowLabel } from "./worker-list-row";

// Where Restore sits, and the room the row keeps for it until its width is known.
const RESTORE_INSET = space.lg - space.xxs;
const RESTORE_RESERVE = 110;

/**
 * The worker that owns a pull request, so its PR page leads back to the chat
 * the way the chat leads to the PR page. The board's own row, tapped to open;
 * only Restore, which opening the chat doesn't do, gets a button.
 */
export function PRWorkerRow({ worker, hostId, restorable, restoring, disabled, onOpen, onRestore }: {
	worker: DashboardSession;
	hostId: string | undefined;
	/** False for a guest, who can't restore the owner's worker. */
	restorable: boolean;
	restoring: boolean;
	disabled: boolean;
	onOpen: () => void;
	onRestore: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const { hostStates, allProjects, cloud } = useApp();
	const [restoreWidth, setRestoreWidth] = useState<number>();
	const nameOf = useOrchestratorNames();
	const project = allProjects.find((item) => item.hostId === hostId && item.id === worker.projectId);
	const projectName = project && nameOf(project);
	// Named only where there is another to tell it from, as on the board.
	const hosts = [...hostStates, ...(cloud ? [cloud] : [])];
	const host = hosts.length > 1 ? hosts.find((candidate) => candidate.hostId === hostId) : undefined;
	const machine = host && { name: host.name, appearance: machineAppearance({ id: host.hostId, name: host.name, appearance: host.appearance }) };
	// A worker whose spawn failed before it had a workspace cannot be restored: it only opens.
	const restore = restorable && canRestore(worker);
	return (
		<View>
			<Pressable
				testID="pr-worker-row"
				accessibilityRole="button"
				accessibilityLabel={workerRowLabel(t, worker, projectName, machine)}
				disabled={disabled}
				onPress={onOpen}
				android_ripple={feedback.android_ripple}
				style={({ pressed }) => [styles.row, restore && { paddingRight: restoreWidth === undefined ? RESTORE_RESERVE : restoreWidth + RESTORE_INSET + space.md }, pressed && feedback.pressed]}
			>
				<WorkerRowBody session={worker} projectName={projectName} machine={machine} />
			</Pressable>
			{/* Laid over the row, so the button is its own target. */}
			{restore ? (
				<View style={styles.restore} pointerEvents="box-none">
					<View onLayout={(event) => setRestoreWidth(event.nativeEvent.layout.width)}>
						<ReviewActionButton label="Restore" accessibilityLabel="Restore worker" icon={symbols.refresh} tone="outlined" busy={restoring} disabled={disabled} onPress={onRestore} />
					</View>
				</View>
			) : null}
		</View>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	// The board row's own box.
	row: { minHeight: 64, justifyContent: "center", paddingHorizontal: space.lg, paddingVertical: space.md, backgroundColor: t.bgBase },
	restore: { position: "absolute", right: RESTORE_INSET, top: 0, bottom: 0, justifyContent: "center" },
});
