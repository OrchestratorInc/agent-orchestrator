import { createContext, useContext, useEffect, useState } from "react";
import { Animated, StyleSheet, Text, View } from "react-native";
import { AgentLogo } from "../AgentLogo";
import { getAgentModels, type AgentModelInfo } from "../api";
import { machineIdentity, type ServerConfig } from "../config";
import { Feather } from "../icons";
import { useAppSelector, useAppSnapshot } from "../store";
import { useBreathing } from "../ui";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { font, iconSize, space, type } from "../tokens";
import { providerSwitchLabel, providerSwitchReason, readProviderSwitch, switchSideExtras, switchSideName, type ProviderSwitch, type ProviderSwitchSide } from "./providerSwitchModel";
import type { ConversationActivity } from "./types";

/**
 * Where one agent handed the conversation to another, drawn as desktop's
 * ProviderSwitchMarker: a rule each side of "Switched", then each agent's mark
 * and the model it ran, the outgoing one dim and the new one bright.
 */
export function ProviderSwitchMarker({ activity }: { activity: ConversationActivity }) {
	// A Cloud switch still running reads "Switching" (cloud/agentSwitch's withRunningAgentSwitch).
	return <ProviderSwitchLine change={readProviderSwitch(activity.detail)} switching={activity.detail?.switching === true} reason={providerSwitchReason(activity.detail)} />;
}

/**
 * The line itself. While the switch's send is in flight it reads "Switching",
 * breathing as desktop's shimmers, with the agents left out until the
 * daemon's marker names them.
 */
export function ProviderSwitchLine({ change, switching, reason }: { change?: ProviderSwitch; switching?: boolean; reason?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const breath = useBreathing(Boolean(switching));
	const label = switching ? "Switching" : providerSwitchLabel(change);
	const line = (
		<View accessible accessibilityLabel={reason ? `${label}. ${reason}` : label} accessibilityState={{ busy: Boolean(switching) }} style={styles.row}>
			<View style={styles.rule} />
			<View style={styles.center}>
				{switching
					? <Animated.Text style={[styles.text, breath ? { opacity: breath } : null]}>Switching</Animated.Text>
					: <Text style={styles.text}>Switched</Text>}
				{change && !switching ? (
					<>
						<Side side={change.source} />
						<Feather name="arrow-right" size={iconSize.xs} color={t.textTertiary} />
						<Side side={change.target} bright />
					</>
				) : null}
			</View>
			<View style={styles.rule} />
		</View>
	);
	return reason ? <View>{line}<Text accessible={false} style={[styles.text, styles.reason]}>{reason}</Text></View> : line;
}

/** Where the person continued a stopped turn, in place of the message that did it. */
export function ContinuedMarker() {
	const styles = useThemedStyles(makeStyles);
	return (
		<View accessible accessibilityLabel="Continued" style={styles.row}>
			<View style={styles.rule} />
			<Text style={styles.text}>Continued</Text>
			<View style={styles.rule} />
		</View>
	);
}

function Side({ side, bright }: { side: ProviderSwitchSide; bright?: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const models = useRecordedModels(side.harness, Boolean(side.model));
	const extras = bright ? switchSideExtras(side) : [];
	return (
		<View style={styles.side}>
			<AgentLogo harness={side.harness} size={14} />
			<Text numberOfLines={1} style={[styles.text, styles.name, bright && styles.bright]}>{switchSideName(side, models)}</Text>
			{extras.map((extra) => <Text key={extra} style={styles.text}>{extra}</Text>)}
		</View>
	);
}

/**
 * Where a marker reads each agent's model names, when not from the paired
 * machine: a Cloud session's come from Cloud's catalogs.
 */
export type SwitchModelSource = (harness: string) => Promise<readonly { id: string; label: string }[]>;
export const SwitchModelSourceContext = createContext<SwitchModelSource | null>(null);

// The marker stores model ids; their names come from each agent's catalog on
// the session's machine, fetched once per machine and agent.
const catalogs = new Map<string, Promise<readonly AgentModelInfo[]>>();

function recordedModels(cfg: ServerConfig, harness: string): Promise<readonly AgentModelInfo[]> {
	// The machine's identity, not just its host id: a pairing migrated from
	// before host ids has none, and two such machines must not share names.
	const key = `${machineIdentity(cfg)}|${harness}`;
	let pending = catalogs.get(key);
	if (!pending) {
		pending = getAgentModels(cfg, harness).then((catalog) => catalog.models ?? []);
		// A failed read is retried by the next marker rather than cached.
		pending.catch(() => catalogs.delete(key));
		catalogs.set(key, pending);
	}
	return pending;
}

function useRecordedModels(harness: string, wanted: boolean): readonly { id: string; label: string }[] {
	const config = useAppSelector((state) => state.config);
	const getAppState = useAppSnapshot();
	const source = useContext(SwitchModelSourceContext);
	const [models, setModels] = useState<readonly { id: string; label: string }[]>([]);
	useEffect(() => {
		if (!wanted || !harness || (!source && (!config || getAppState().config !== config))) return;
		let cancelled = false;
		const read = source ? source(harness) : recordedModels(config!, harness);
		read.then((next) => { if (!cancelled) setModels(next); }, () => {});
		return () => { cancelled = true; };
	}, [config, getAppState, harness, source, wanted]);
	return models;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	row: { flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm },
	rule: { flex: 1, minWidth: space.lg, height: StyleSheet.hairlineWidth, backgroundColor: t.borderDefault },
	center: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.md },
	side: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space.xs },
	text: { fontFamily: font.regular, color: t.textTertiary, fontSize: type.caption2.fontSize, lineHeight: type.caption2.lineHeight },
	name: { flexShrink: 1 },
	reason: { textAlign: "center", paddingBottom: space.sm },
	bright: { color: t.textPrimary },
});
