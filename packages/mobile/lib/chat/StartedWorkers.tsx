import { Pressable, StyleSheet, Text, View } from "react-native";
import { AppSymbol } from "../AppSymbol";
import type { DashboardSession } from "../api";
import { useAppSelector } from "../store";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, space, type } from "../tokens";
import { usePressFeedback } from "../pressFeedback";
import { WorkerMarkerIcon } from "../worker-list-row";
import { isWorkingIndicator, workerRowIndicator, type WorkerRowIndicator } from "../workerRowMarker";
import { useOpenSession, useSession, WorkerLogo } from "./AutomationMessage";
import { LatticeCometLoader } from "./LatticeCometLoader";
import type { StartedWorker } from "./orchestratorChat";
import type { Joins } from "./bubbleRuns";
import { ReplyBubble } from "./ReplyBubbles";

const INDICATOR_LABELS: Record<Exclude<WorkerRowIndicator, null>, string> = {
	working: "working",
	fixing_ci: "fixing CI failures",
	input: "needs you",
	attention: "needs you",
	review: "needs review",
	ready: "ready to merge",
	merged: "merged",
};

const shownState = (session: DashboardSession | undefined) => session && workerRowIndicator(session);

/** The workers an orchestrator's turn started, one card each, as on desktop: its agent, title and where it is now. */
export function StartedWorkers({ workers, above, below }: { workers: readonly StartedWorker[] } & Joins) {
	return <View style={{ gap: space.xxs, paddingTop: above ? 0 : space.xxs, paddingBottom: below ? space.xxs : 0 }} testID="started-workers">{workers.map((worker) => <WorkerCard key={worker.sessionId} worker={worker} />)}</View>;
}

function WorkerCard({ worker }: { worker: StartedWorker }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const session = useSession(worker.sessionId);
	const open = useOpenSession(worker);
	// Compared by what the card shows, so a poll redraws only the card whose worker moved.
	const live = useAppSelector((state) => state.sessions.find(({ id }) => id === worker.sessionId), (a, b) => Boolean(a) === Boolean(b) && shownState(a) === shownState(b));
	const indicator = shownState(live ?? session) ?? null;
	const name = session?.displayName || worker.name || worker.sessionId;
	return (
		<ReplyBubble>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={indicator ? `${name}, ${INDICATOR_LABELS[indicator]}` : name}
				disabled={!open}
				hitSlop={space.sm}
				onPress={open}
				android_ripple={feedback.android_ripple}
				style={({ pressed }) => [styles.card, pressed && feedback.pressed]}
			>
				<WorkerLogo session={session} harness={worker.harness} />
				<Text numberOfLines={1} style={styles.name}>{name}</Text>
				{isWorkingIndicator(indicator) ? <LatticeCometLoader color={indicator === "fixing_ci" ? t.validating : t.blue} /> : indicator ? <WorkerMarkerIcon marker={indicator} t={t} /> : null}
				{open ? <AppSymbol name="chevronForward" size={iconSize.xs} color={t.textTertiary} weight="semibold" /> : null}
			</Pressable>
		</ReplyBubble>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	card: { flexDirection: "row", alignItems: "center", gap: space.sm },
	name: { flexShrink: 1, fontFamily: font.regular, color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight },
});
