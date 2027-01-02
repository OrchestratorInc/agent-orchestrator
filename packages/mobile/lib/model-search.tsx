import Star from "lucide-react-native/icons/star";
import { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Platform, Pressable, SectionList, StyleSheet, Text, TextInput, View, type TextInputInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AgentLogo } from "./AgentLogo";
import { AppSymbol } from "./AppSymbol";
import { agentHeld, type WheelAgent } from "./chat/useChatModelWheel";
import { haptics } from "./haptics";
import type { WheelItem } from "./model-list";
import { normalizeModelSearch } from "./normalizeModelSearch";
import { textSelectionColors } from "./textSelection";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles, useThemeState } from "./ThemeProvider";
import { font, iconSize, radius, space, type } from "./tokens";
import { showKeys } from "./useKeysWithPickers";

/*
 * The model picker's search: a page of its own over the chat, its field
 * focused as it opens, so the keys stay up and typing starts at once. Every
 * agent's models, filtered as typed and grouped under their agent; a tap, or
 * Go for the typed ID or first match, picks one and closes it.
 */

/** One agent's models that match, under its name. */
export type ModelSearchSection = { agent: WheelAgent; locked: boolean; data: WheelItem[] };

/**
 * The models matching `query`, under their agents in the picker's order: every
 * word typed must appear in the model's name or id, or its agent's. While the
 * agent works (`locked`), the other agents' models show but cannot be picked.
 */
export function matchModels(agents: readonly WheelAgent[], query: string, chosenAgent: string, locked: boolean, runningAgent?: string): ModelSearchSection[] {
	const words = normalizeModelSearch(query).split(/\s+/).filter(Boolean);
	return agents
		.map((agent) => ({
			agent,
			locked: agentHeld(agent.id, locked, chosenAgent, runningAgent),
			data: agent.models.filter((model) => {
				if (!words.length) return true;
				const text = normalizeModelSearch(`${model.label} ${model.key} ${model.modelId ?? ""} ${agent.label} ${agent.id}`);
				return words.every((word) => text.includes(word));
			}),
		}))
		.filter((section) => section.data.length > 0);
}

export function firstPickable(sections: readonly ModelSearchSection[], query = ""): { agent: string; model: string } | undefined {
	const typed = query.trim();
	let fallback: { agent: string; model: string } | undefined;
	let blockedExact = false;
	for (const section of sections) {
		for (const item of section.data) {
			const exact = item.key === typed || item.modelId === typed;
			if (section.locked || item.unavailableReason) {
				if (exact) blockedExact = true;
				continue;
			}
			if (!typed || exact) return { agent: section.agent.id, model: item.key };
			fallback ??= { agent: section.agent.id, model: item.key };
		}
	}
	return blockedExact ? undefined : fallback;
}

const ROW = 48;
const STAR = 13;
const MARK = 18;
const FIELD = 40;

export function ModelSearchSheet({ visible, agents, chosenAgent, chosenModel, runningAgent, agentsLocked, onPick, onBrowse, onClose, onDismissed }: {
	visible: boolean;
	agents: readonly WheelAgent[];
	chosenAgent: string;
	chosenModel?: string;
	runningAgent?: string;
	agentsLocked: boolean;
	onPick: (agentId: string, modelKey: string) => void;
	onBrowse?: (agentId: string) => void;
	onClose: () => void;
	/** The page has finished leaving (iOS); the composer can take the keys back. */
	onDismissed?: () => void;
}) {
	const t = useTheme();
	const { scheme } = useThemeState();
	const styles = useThemedStyles(makeStyles);
	const insets = useSafeAreaInsets();
	const [query, setQuery] = useState("");
	// Each search starts empty.
	useEffect(() => { if (visible) setQuery(""); }, [visible]);
	const shown = useRef<ModelSearchSection[]>([]);
	// Closed, it matches nothing, so no agent's whole list is built for it; closing, it keeps what it showed.
	const sections = useMemo(() => (visible ? matchModels(agents, query, chosenAgent, agentsLocked, runningAgent) : shown.current), [visible, agents, query, chosenAgent, agentsLocked, runningAgent]);
	shown.current = sections;
	const browsable = onBrowse ? agents.filter((agent) => agent.catalogTotal !== undefined && !agentHeld(agent.id, agentsLocked, chosenAgent, runningAgent)) : [];
	const pick = (agent: string, model: string) => { if (agents.find((item) => item.id === agent)?.models.find((item) => item.key === model)?.unavailableReason) return; haptics.select(); onPick(agent, model); };
	// On Android the page is a dialog window of its own: autoFocus gives its
	// field the caret before that window has the focus, so the keys stay down.
	// Once the page is showing, the field asks for them again.
	const field = useRef<TextInputInstance>(null);
	const onShow = Platform.OS === "android" ? () => showKeys(field.current) : undefined;

	return (
		<Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose} onDismiss={onDismissed} onShow={onShow} statusBarTranslucent>
			<View style={[styles.page, { paddingTop: insets.top + space.sm }]} testID="model-search">
				<View style={styles.bar}>
					<View style={styles.field}>
						<AppSymbol name="search" size={iconSize.sm} color={t.textTertiary} />
						<TextInput
							ref={field}
							autoFocus
							onChangeText={setQuery}
							placeholder="Search models"
							placeholderTextColor={t.textTertiary}
							{...textSelectionColors(t)}
							keyboardAppearance={scheme}
							autoCapitalize="none"
							autoCorrect={false}
							spellCheck={false}
							clearButtonMode="while-editing"
							returnKeyType="go"
							// Keep the keys up for another try when nothing matches.
							submitBehavior="submit"
							onSubmitEditing={({ nativeEvent: { text } }) => {
								const matches = text === query ? sections : matchModels(agents, text, chosenAgent, agentsLocked, runningAgent);
								const first = firstPickable(matches, text);
								if (first) pick(first.agent, first.model);
							}}
							accessibilityLabel="Search models"
							testID="model-search-field"
							style={styles.input}
						/>
					</View>
					<Pressable onPress={onClose} hitSlop={space.sm} accessibilityRole="button" testID="model-search-cancel">
						<Text style={styles.cancel}>Cancel</Text>
					</Pressable>
				</View>
				<SectionList
					sections={sections}
					keyExtractor={(item, index) => `${item.key}:${index}`}
					// The keys stay up through a scroll and a tap: the list is read with them up.
					keyboardShouldPersistTaps="always"
					keyboardDismissMode="none"
					automaticallyAdjustKeyboardInsets
					stickySectionHeadersEnabled={false}
					contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + space.lg }]}
					renderSectionHeader={({ section }) => (
						<View style={styles.header} accessibilityRole="header">
							<AgentLogo harness={section.agent.id} size={MARK} />
							<Text style={styles.headerLabel} numberOfLines={1}>{section.agent.label}</Text>
							{section.locked ? <Text style={styles.headerNote} numberOfLines={1}>Switch when idle</Text> : null}
						</View>
					)}
					renderItem={({ item, section }) => {
						const on = section.agent.id === chosenAgent && item.key === chosenModel;
						return (
							<Pressable
								disabled={section.locked || Boolean(item.unavailableReason)}
								onPress={() => pick(section.agent.id, item.key)}
								accessibilityRole="button"
								accessibilityState={{ selected: on, disabled: section.locked || Boolean(item.unavailableReason) }}
								accessibilityLabel={`${section.agent.label}, ${item.label}${item.starred ? ", default" : ""}${item.unavailableReason ? `, ${item.unavailableReason}` : ""}`}
								testID={`model-search-${section.agent.id}-${item.key}`}
								style={({ pressed }) => [styles.row, on && styles.rowOn, pressed && !on && styles.rowPressed, section.locked && styles.rowLocked]}
							>
								<View style={styles.name}>
									<Text style={[styles.label, on && styles.labelOn, item.unavailableReason && styles.locked]} numberOfLines={1}>{item.label}</Text>
									{item.unavailableReason ? <Text style={styles.reason}>{item.unavailableReason}</Text> : null}
								</View>
								{item.starred ? <Star size={STAR} color={t.textTertiary} fill={t.textTertiary} strokeWidth={1.5} /> : null}
								<View style={styles.spacer} />
								{on ? <AppSymbol name="checkmark" size={iconSize.sm} color={t.textPrimary} weight="semibold" /> : null}
							</Pressable>
						);
					}}
					ListEmptyComponent={<Text style={styles.empty}>No models match “{query.trim()}”</Text>}
					ListFooterComponent={browsable.length ? (
						<View style={styles.browse}>
							{browsable.map((agent) => (
								<Pressable
									key={agent.id}
									onPress={() => { haptics.select(); onBrowse?.(agent.id); }}
									accessibilityRole="button"
									accessibilityLabel={`All ${agent.label} models, ${agent.catalogTotal}`}
									testID={`model-search-browse-${agent.id}`}
									style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
								>
									<AgentLogo harness={agent.id} size={MARK} />
									<Text style={styles.label} numberOfLines={1}>{`All ${agent.label} models`}</Text>
									<View style={styles.spacer} />
									<Text style={styles.headerNote}>{agent.catalogTotal?.toLocaleString()}</Text>
								</Pressable>
							))}
						</View>
					) : undefined}
				/>
			</View>
		</Modal>
	);
}

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		name: { flexShrink: 1 },
		locked: { color: t.textTertiary },
		reason: { ...type.caption1, color: t.textTertiary },
		page: { flex: 1, backgroundColor: t.bgBase },
		bar: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingBottom: space.sm },
		field: {
			flex: 1,
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			height: FIELD,
			paddingHorizontal: space.md,
			borderRadius: radius.md,
			borderCurve: "continuous",
			backgroundColor: t.bgElevated,
		},
		input: { flex: 1, height: FIELD, padding: 0, fontFamily: font.regular, fontSize: 17, color: t.textPrimary },
		cancel: { ...type.body, color: t.textPrimary },
		content: { paddingHorizontal: space.sm },
		header: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingTop: space.lg, paddingBottom: space.xs },
		headerLabel: { ...type.footnote, fontFamily: font.medium, color: t.textSecondary, flexShrink: 1 },
		headerNote: { ...type.footnote, color: t.textTertiary },
		row: {
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			minHeight: ROW,
			paddingHorizontal: space.md,
			borderRadius: radius.lg,
			borderCurve: "continuous",
		},
		rowOn: { backgroundColor: t.bgElevated },
		rowPressed: { backgroundColor: t.bgSubtle },
		rowLocked: { opacity: 0.4 },
		label: { fontFamily: font.regular, fontSize: 17, lineHeight: 22, color: t.textSecondary, flexShrink: 1 },
		labelOn: { color: t.textPrimary },
		spacer: { flex: 1 },
		empty: { ...type.callout, color: t.textTertiary, textAlign: "center", paddingTop: space.xxxl },
		browse: { paddingTop: space.lg },
	});
