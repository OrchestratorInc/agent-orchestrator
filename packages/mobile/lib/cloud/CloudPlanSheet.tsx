import { StyleSheet, Text, View } from "react-native";
import { UsageRow } from "../chat/ConversationUsageSheet";
import { rowDividerWidth } from "../divider";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { space, type } from "../tokens";
import { SheetScreen } from "../ui";
import { useCloud } from "./CloudProvider";
import { planResetCopy } from "./errors";
import { cloudPlanView, FREE_HOUR_SHEET_BODY, FREE_HOUR_USED_CODE, freePlanSummary, PLAN_DESKTOP_NOTE, planRefusalTitle } from "./plan";
import type { PlanSheetParams } from "./planRefusal";
import { useCloudPlan } from "./planStore";

/**
 * Why the organization's plan refused a request, in Cloud's own words and
 * with when it lifts, over the plan's usage: the same rows the conversation's
 * usage sheet draws. Opened by any refusal, and from New task without one.
 * The free first hour shows as its minutes, and as used once it runs out.
 * It sells nothing: plans are chosen on the desktop, and it says only that,
 * with no link. No other explainers: the reason and the numbers carry it.
 */
export function CloudPlanSheet({ code, message, resetsAt }: PlanSheetParams) {
	const styles = useThemedStyles(makeStyles);
	const { client, org } = useCloud();
	const plan = useCloudPlan(client, org?.id);
	const view = plan?.summary ? cloudPlanView(plan.summary) : undefined;
	// The usage rows say when each window resets; without them the reason does.
	// A used free hour's title already says so: the line under it says only what happens to the work.
	const reason = code === FREE_HOUR_USED_CODE ? FREE_HOUR_SHEET_BODY
		: code ? [message, view?.kind === "paid" ? undefined : planResetCopy(resetsAt)].filter(Boolean).join(" ") : undefined;
	return (
		<SheetScreen title={planRefusalTitle(code)} subtitle={code ? undefined : org?.displayName}>
			{reason ? <Text style={styles.reason}>{reason}</Text> : null}
			{plan?.status === "loading" ? (
				<View style={styles.loading}><Spinner accessibilityLabel="Loading your plan" /></View>
			) : null}
			{plan?.status === "failed" ? <Text style={styles.note}>Couldn't load your plan's usage.</Text> : null}
			{view?.kind === "free" ? (
				<View style={styles.rows}>
					<UsageRow label="Free plan" value={view.freeHourUsed ? "Free hour used" : freePlanSummary(org?.offering)} />
				</View>
			) : null}
			{view?.kind === "freeHour" ? (
				<View style={styles.rows}>
					<UsageRow
						label={view.meter.label}
						value={view.meter.value}
						meter={{ percent: Math.round(view.meter.fraction * 100), fill: Math.max(2, view.meter.fraction * 100), severity: view.meter.severity }}
					/>
				</View>
			) : null}
			{view?.kind === "paid" ? (
				<View style={styles.rows}>
					<UsageRow label={`${view.name} plan`} value={view.status} />
					{view.meters.map((meter) => (
						<UsageRow
							key={meter.key}
							label={meter.label}
							value={meter.value}
							detail={meter.detail}
							meter={{ percent: Math.round(meter.fraction * 100), fill: Math.max(2, meter.fraction * 100), severity: meter.severity }}
						/>
					))}
					{view.running ? <UsageRow label="Running sessions" value={view.running.value} /> : null}
					{view.total ? <UsageRow label="Total sessions" value={view.total.value} /> : null}
				</View>
			) : null}
			{view?.kind === "free" || view?.kind === "freeHour" || view?.kind === "paid" ? <Text style={styles.note} testID="cloud-plan-desktop-note">{PLAN_DESKTOP_NOTE}</Text> : null}
		</SheetScreen>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	reason: { marginTop: space.sm, fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	rows: { marginTop: space.lg },
	loading: { marginTop: space.lg, paddingVertical: space.lg, alignItems: "center", borderTopWidth: rowDividerWidth, borderTopColor: t.borderSubtle },
	note: { marginTop: space.md, fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
});
