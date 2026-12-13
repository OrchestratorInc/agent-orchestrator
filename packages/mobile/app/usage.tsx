import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { AgentLogo } from "../lib/AgentLogo";
import { getUsageReport, type UsageReport } from "../lib/api";
import { agentLabel } from "../../product-ui/src/agents";
import { userFacingError } from "../lib/connectionError";
import { haptics } from "../lib/haptics";
import { Spinner } from "../lib/Spinner";
import { useApp } from "../lib/store";
import type { Theme } from "../lib/theme";
import { useTheme, useThemedStyles } from "../lib/ThemeProvider";
import { radius, space, type } from "../lib/tokens";
import { Button, EmptyState } from "../lib/ui";
import { formatCost, formatTokens, summarizeUsage } from "../lib/usageSummary";

export { RouteErrorBoundary as ErrorBoundary } from "../lib/RouteErrorBoundary";

/** The windows the page reads, as desktop's Usage offers them. */
const WINDOWS = [
	{ days: 1, label: "24 hours" },
	{ days: 7, label: "7 days" },
	{ days: 30, label: "30 days" },
] as const;
const BAR_HEIGHT = 88;
const MODELS_SHOWN = 6;

/**
 * Usage, from the board's sidebar: what the agents on this machine spent over
 * the last day, week or month, as desktop's Usage page reads it. The total
 * and its tokens, a bar per period, and the agents and models that spent it,
 * most first.
 */
export default function UsageScreen() {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { config } = useApp();
	const [days, setDays] = useState<number>(7);
	const [attempt, setAttempt] = useState(0);
	const [state, setState] = useState<{ report?: UsageReport; error?: string; loading: boolean }>({ loading: true });
	useEffect(() => {
		if (!config) return;
		const controller = new AbortController();
		const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		setState((current) => ({ ...current, loading: true, error: undefined }));
		getUsageReport(config, days, timeZone, { signal: controller.signal })
			.then((report) => setState({ report, loading: false }))
			.catch((cause) => { if (!controller.signal.aborted) setState({ error: userFacingError(cause), loading: false }); });
		return () => controller.abort();
	}, [attempt, config, days]);
	const summary = useMemo(() => state.report ? summarizeUsage(state.report) : undefined, [state.report]);
	const peak = Math.max(1, ...(summary?.periods.map((period) => period.costNanos) ?? [0]));

	return (
		<ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={styles.page} style={{ backgroundColor: t.bgBase }}>
			{/* The window: one of three, as a segmented control. */}
			<View style={styles.segments} accessibilityRole="tablist">
				{WINDOWS.map((window) => {
					const on = window.days === days;
					return (
						<Pressable
							key={window.days}
							accessibilityRole="tab"
							accessibilityState={{ selected: on }}
							onPress={() => { if (!on) { haptics.select(); setDays(window.days); } }}
							style={[styles.segment, on && styles.segmentOn]}
							testID={`usage-window-${window.days}`}
						>
							<Text style={[styles.segmentLabel, on && styles.segmentLabelOn]}>{window.label}</Text>
						</Pressable>
					);
				})}
			</View>

			{!config ? (
				<EmptyState icon="unplug" title="No machine paired" message="Pair a machine to see what its agents spend." />
			) : state.error && !summary ? (
				<EmptyState icon="alert-triangle" title="Couldn't load usage" message={state.error} action={<Button title="Retry" icon="refresh-cw" variant="secondary" onPress={() => setAttempt((count) => count + 1)} />} />
			) : !summary ? (
				<View style={styles.loading}><Spinner color={t.accent} accessibilityLabel="Loading usage" /></View>
			) : (
				<>
					<View style={styles.card} accessible accessibilityLabel={`${formatCost(summary.costNanos)} spent, ${formatTokens(summary.tokens)} tokens`}>
						<Text style={styles.total}>{formatCost(summary.costNanos)}</Text>
						<Text style={styles.totalNote}>{formatTokens(summary.tokens)} tokens</Text>
						{/* A bar per period, oldest first, each as tall as its share of the busiest. */}
						<View style={styles.bars} importantForAccessibility="no-hide-descendants">
							{summary.periods.map((period) => (
								<View key={period.period} style={styles.barSlot}>
									<View style={[styles.bar, { height: Math.max(2, (period.costNanos / peak) * BAR_HEIGHT), opacity: period.costNanos ? 1 : 0.35 }]} />
								</View>
							))}
						</View>
						{state.loading ? <View style={styles.refreshing}><Spinner size={14} color={t.textTertiary} /></View> : null}
					</View>

					{summary.agents.length ? (
						<Section title="By agent">
							{summary.agents.map((agent) => (
								<Row key={agent.harness} lead={<AgentLogo harness={agent.harness} size={20} />} label={agentLabel(agent.harness)} cost={agent.costNanos} tokens={agent.tokens} />
							))}
						</Section>
					) : (
						<EmptyState icon="activity" title="No usage yet" message="What your agents spend shows here as they work." />
					)}
					{summary.models.length ? (
						<Section title="By model">
							{summary.models.slice(0, MODELS_SHOWN).map((model) => (
								<Row key={`${model.harness}\n${model.model}`} lead={<AgentLogo harness={model.harness} size={20} />} label={model.model || "Unknown model"} cost={model.costNanos} tokens={model.tokens} />
							))}
						</Section>
					) : null}
				</>
			)}
		</ScrollView>
	);
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.section}>
			<Text style={styles.sectionTitle} accessibilityRole="header">{title}</Text>
			<View style={styles.group}>{children}</View>
		</View>
	);
}

function Row({ lead, label, cost, tokens }: { lead: React.ReactNode; label: string; cost: number; tokens: number }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.row} accessible accessibilityLabel={`${label}, ${formatCost(cost)}, ${formatTokens(tokens)} tokens`}>
			<View style={styles.rowLead}>{lead}</View>
			<Text style={styles.rowLabel} numberOfLines={1}>{label}</Text>
			<View style={styles.rowNumbers}>
				<Text style={styles.rowCost}>{formatCost(cost)}</Text>
				<Text style={styles.rowTokens}>{formatTokens(tokens)}</Text>
			</View>
		</View>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		page: { padding: space.lg, gap: space.xl, paddingBottom: space.huge },
		segments: { flexDirection: "row", padding: 3, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: t.bgElevated },
		segment: { flex: 1, alignItems: "center", paddingVertical: space.xs + 1, borderRadius: radius.sm, borderCurve: "continuous" },
		segmentOn: { backgroundColor: t.bgSurface, shadowColor: "#000", shadowOpacity: 0.08, shadowRadius: 4, shadowOffset: { width: 0, height: 1 }, elevation: 1 },
		segmentLabel: { ...type.subheadline, fontFamily: "DMSans_500Medium", color: t.textSecondary },
		segmentLabelOn: { color: t.textPrimary },
		loading: { paddingVertical: space.huge, alignItems: "center" },
		card: { padding: space.lg, gap: space.xxs, borderRadius: radius.xl, borderCurve: "continuous", backgroundColor: t.bgElevated },
		total: { fontFamily: "DMSans_700Bold", fontSize: 34, lineHeight: 41, fontWeight: "700", color: t.textPrimary, fontVariant: ["tabular-nums"] },
		totalNote: { ...type.subheadline, color: t.textTertiary },
		bars: { flexDirection: "row", alignItems: "flex-end", height: BAR_HEIGHT, gap: 3, marginTop: space.md },
		barSlot: { flex: 1, justifyContent: "flex-end" },
		bar: { borderRadius: 3, backgroundColor: t.accent },
		refreshing: { position: "absolute", top: space.lg, right: space.lg },
		section: { gap: space.sm },
		sectionTitle: { ...type.footnote, fontFamily: "DMSans_500Medium", color: t.textTertiary, paddingHorizontal: space.xs },
		group: { borderRadius: radius.lg, borderCurve: "continuous", overflow: "hidden", backgroundColor: t.bgElevated },
		row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 52, paddingHorizontal: space.lg },
		rowLead: { width: 22, alignItems: "center" },
		rowLabel: { ...type.body, color: t.textPrimary, flex: 1 },
		rowNumbers: { alignItems: "flex-end" },
		rowCost: { ...type.body, fontFamily: "DMSans_500Medium", color: t.textPrimary, fontVariant: ["tabular-nums"] },
		rowTokens: { ...type.caption1, color: t.textTertiary, fontVariant: ["tabular-nums"] },
	});
