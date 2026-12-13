import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { Pressable } from "react-native-gesture-handler";
import { AgentLogo } from "./AgentLogo";
import { AppSymbol } from "./AppSymbol";
import { agentHeld, type WheelAgent, type WheelSetting } from "./chat/useChatModelWheel";
import { COMPOSER_CONTROL_RISE, ComposerOverlay } from "./composer-overlay";
import { useWarmAfterIdle } from "./effort-slider-host";
import { haptics } from "./haptics";
import { ModelSearchSheet } from "./model-search";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { iconSize, radius, space, type } from "./tokens";
import { useEffortSliderOpen, type EffortSliderSwitch } from "./useEffortSlider";
import { LIST_ROW, LIST_ROWS, ModelList } from "./model-list";

/*
 * The model, picked over the keyboard: the agents as a row of buttons, one tap
 * each (desktop's logo rail), and the agent's models on a wheel under them, as
 * iOS's date picker picks the time. Two wheels side by side made switching
 * agent a fiddly turn that also turned the models; a button is one tap. The
 * pair they stand on as they close is chosen. The provider's other settings
 * are rows under the wheel.
 */


// The search row's height, where the input bar is; the agent buttons', and
// each provider setting's row under the wheel.
const SEARCH_ROW = 40;
const AGENT_ROW = 36;
const SETTING_ROW = 44;
const SETTINGS_GAP = space.hair;
// Room above the agent buttons and below the last row, between the agents
// and the wheel, and how far below the model pill's line the band sits.
const PANEL_TOP = space.md;
const PANEL_BOTTOM = space.lg;
const PANEL_GAP = space.md;
const PANEL_DROP = space.md + 56;
// The veil's fade below the wheel, over the keys: long, so the panel melts
// into the keyboard rather than ending on an edge.
const WHEEL_VEIL_FALL = 160;

/** The panel's height: the search row, the agent buttons, the wheel under them, and the settings' rows. */
function wheelPanelHeight(agents: number, settings: number): number {
	const rows = [SEARCH_ROW, ...(agents > 1 ? [AGENT_ROW] : []), LIST_ROW * LIST_ROWS, ...(settings ? [settings * SETTING_ROW + (settings - 1) * SETTINGS_GAP] : [])];
	return PANEL_TOP + rows.reduce((sum, row) => sum + row, 0) + (rows.length - 1) * PANEL_GAP + PANEL_BOTTOM;
}

/**
 * How far the panel reaches down over the keys for its band to lie on the
 * composer's control row, on the model pill it opens from: the agents then sit
 * where the input bar is, and the other models cover most of the keyboard.
 */
function wheelKeysOverlap(agents: number, settings: number): number {
	const aboveBand = PANEL_TOP + SEARCH_ROW + PANEL_GAP + (agents > 1 ? AGENT_ROW + PANEL_GAP : 0) + LIST_ROW / 2;
	return wheelPanelHeight(agents, settings) - (COMPOSER_CONTROL_RISE - PANEL_DROP + aboveBand);
}

export type ModelWheelProps = {
	agents: readonly WheelAgent[];
	chosenAgent: string;
	chosenModel?: string;
	/** The agent the chat runs now and its model, which the wheels return to when it is rolled back to. */
	runningAgent?: string;
	runningModel?: string;
	settings: readonly WheelSetting[];
	agentsLocked: boolean;
	choose: (agentId: string, modelKey: string) => void;
	toggleSetting: (id: string) => void;
	onBrowse?: (agentId: string) => void;
};

/** Where the wheels stand: an agent and one of its models. */
export type WheelPosition = { agent: string; model: string };

function choosable(at: WheelPosition, { agents, agentsLocked, chosenAgent, runningAgent }: Pick<ModelWheelProps, "agents" | "agentsLocked" | "chosenAgent" | "runningAgent">): boolean {
	return agents.some((agent) => agent.id === at.agent && agent.models.some((model) => model.key === at.model)) && !agentHeld(at.agent, agentsLocked, chosenAgent, runningAgent);
}

/**
 * The wheels over the composer, wired to its switch as the effort slider is:
 * built hidden once the screen is idle, revealed on open, closed by a tap
 * outside, back, or the keyboard. No timeout: a list to read.
 *
 * The wheels only look while they are open: where they stand is kept here,
 * and chosen once, as the wheels close (`choose` does nothing for the pair
 * already in force). Choosing at every stop saved a model change, which
 * resets the effort and Fast mode, for each model rolled past on the way, and
 * recorded an agent switch for every agent looked at.
 */
export const ModelWheelHost = memo(function ModelWheelHost({ slider, busy, settingsLocked = false, ...wheel }: ModelWheelProps & { slider: EffortSliderSwitch; busy: boolean; settingsLocked?: boolean }) {
	const moved = useRef<WheelPosition | undefined>(undefined);
	const latest = useRef(wheel);
	latest.current = wheel;
	const locked = useRef(settingsLocked);
	locked.current = settingsLocked;
	const commit = useCallback(() => {
		const at = moved.current;
		moved.current = undefined;
		if (at && !locked.current && choosable(at, latest.current)) latest.current.choose(at.agent, at.model);
	}, []);
	const { agents, agentsLocked, chosenAgent, runningAgent } = wheel;
	useEffect(() => {
		if (moved.current && !choosable(moved.current, { agents, agentsLocked, chosenAgent, runningAgent })) moved.current = undefined;
	}, [agents, agentsLocked, chosenAgent, runningAgent]);
	const { open } = useEffortSliderOpen(wheel.agents.length ? [{ selected: true }] : [], busy, commit, slider, null);
	// As the effort slider's host: a request card replacing the composer must
	// not leave the wheels to reopen by themselves when the card goes.
	useEffect(() => () => slider.setOpen(false), [slider]);
	const onMove = useCallback((at: WheelPosition) => { moved.current = at; }, []);
	// The search, a page of its own: the panel goes, and the field that had the
	// keys gets them back once the page has gone.
	const [searching, setSearching] = useState(false);
	const field = useRef<{ focus: () => void } | null>(null);
	const openSearch = useCallback(() => {
		field.current = TextInput.State?.currentlyFocusedInput?.() ?? null;
		// The search picks; an agent tapped on the panel on the way is no choice.
		moved.current = undefined;
		slider.setOpen(false);
		setSearching(true);
	}, [slider]);
	const refocus = useCallback(() => {
		const input = field.current;
		field.current = null;
		input?.focus();
	}, []);
	const refocusTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(refocusTimer.current), []);
	const afterSearch = useRef<(() => void) | undefined>(undefined);
	const searchGone = useCallback(() => {
		const next = afterSearch.current;
		afterSearch.current = undefined;
		next?.();
	}, []);
	const leaveSearch = useCallback((then: () => void) => {
		afterSearch.current = then;
		setSearching(false);
		// iOS says when the page has gone (onDismissed); Android has no such call.
		if (Platform.OS === "ios") return;
		// On Android the page is a dialog window of its own, and its field holds
		// the keys. Handed straight back to the composer, the keys move from
		// that window to the app's without hiding, so the app never sees them
		// come up and lays the composer out under them. They go down with the
		// page instead, and come back up as a fresh show once it has gone.
		Keyboard.dismiss();
		clearTimeout(refocusTimer.current);
		refocusTimer.current = setTimeout(searchGone, SEARCH_PAGE_GONE_MS);
	}, [searchGone]);
	const closeSearch = useCallback(() => leaveSearch(refocus), [leaveSearch, refocus]);
	const browse = useCallback((agentId: string) => {
		field.current = null;
		leaveSearch(() => latest.current.onBrowse?.(agentId));
	}, [leaveSearch]);
	useEffect(() => {
		if (!settingsLocked) return;
		moved.current = undefined;
		slider.setOpen(false);
	}, [settingsLocked, slider]);
	useEffect(() => { if (settingsLocked && searching) closeSearch(); }, [settingsLocked, searching, closeSearch]);
	const warm = useWarmAfterIdle();
	if (!wheel.agents.length) return null;
	return (
		<>
			{open || warm ? (
				// From the input bar's top down over most of the keys, the band on the
				// model pill it opens from: a model is picked with a thumb, and the keys'
				// last rows still show below.
				<ComposerOverlay overKeyboard keysOverlap={wheelKeysOverlap(wheel.agents.length, wheel.settings.length)} veilFall={WHEEL_VEIL_FALL} visible={open} onDismiss={() => slider.setOpen(false)} fill>
					<ModelWheel {...wheel} visible={open} onMove={onMove} onEmptyTap={() => slider.setOpen(false)} onSearch={openSearch} />
				</ComposerOverlay>
			) : null}
			<ModelSearchSheet
				visible={searching}
				agents={wheel.agents}
				chosenAgent={wheel.chosenAgent}
				chosenModel={wheel.chosenModel}
				runningAgent={wheel.runningAgent}
				agentsLocked={wheel.agentsLocked}
				onPick={(agent, model) => { if (!locked.current) latest.current.choose(agent, model); closeSearch(); }}
				onBrowse={wheel.onBrowse ? browse : undefined}
				onClose={closeSearch}
				onDismissed={searchGone}
			/>
		</>
	);
});

/** How long Android takes to slide the search page away, after which the composer can take the keys again. */
export const SEARCH_PAGE_GONE_MS = 350;

/** The model an agent starts on: its starred default, else its first. */
function defaultModel(agent: WheelAgent): string | undefined {
	return (agent.models.find((model) => model.starred) ?? agent.models[0])?.key;
}

export function ModelWheel({ agents, chosenAgent, chosenModel, runningAgent, runningModel, settings, toggleSetting, agentsLocked, visible = true, onMove, onEmptyTap, onSearch }: Omit<ModelWheelProps, "choose"> & {
	visible?: boolean;
	/** The search row tapped: the search opens, a page of its own. */
	onSearch?: () => void;
	/** The wheels came to rest here. */
	onMove: (at: WheelPosition) => void;
	/** A tap on a wheel's empty rows, which read as the chat around the wheels. */
	onEmptyTap?: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const chosen = { agent: chosenAgent, model: chosenModel ?? "" };
	const [at, setAt] = useState<WheelPosition>(chosen);
	// Back where the chat stands each time the wheels are put away, and when
	// it changes from outside while they have not been turned.
	const turned = useRef(false);
	useEffect(() => {
		if (visible && turned.current) return;
		turned.current = false;
		setAt({ agent: chosenAgent, model: chosenModel ?? "" });
	}, [chosenAgent, chosenModel, visible]);
	const held = (id: string) => agentHeld(id, agentsLocked, chosenAgent, runningAgent);
	const heldNow = held(at.agent);
	useEffect(() => {
		if (!heldNow) return;
		turned.current = false;
		setAt({ agent: chosenAgent, model: chosenModel ?? "" });
	}, [heldNow, chosenAgent, chosenModel]);
	// A wheel still coasting as the wheels close settles after they are hidden;
	// that is no choice, and kept would be chosen on the next close.
	const shown = useRef(visible);
	shown.current = visible;
	const move = (next: WheelPosition) => {
		if (!shown.current) return;
		turned.current = true;
		setAt(next);
		onMove(next);
	};
	// An agent not in the list (one with no models to show) leaves the agent
	// wheel on its first row without that standing for a choice: nothing is
	// chosen until a wheel is turned.
	const agentIndex = Math.max(0, agents.findIndex((agent) => agent.id === at.agent));
	const agent = agents[Math.min(agentIndex, agents.length - 1)];
	const found = agent.models.findIndex((model) => model.key === at.model);
	const modelIndex = found >= 0 ? found : Math.max(0, agent.models.findIndex((model) => model.key === defaultModel(agent)));
	const ownSettings = runningAgent === undefined || agent.id === runningAgent;

	return (
		<View style={styles.panel} testID="model-wheel">
			{/* The search, where the input bar is: a tap opens it full screen, typing at once. */}
			<Pressable
				onPress={() => { haptics.select(); onSearch?.(); }}
				accessibilityRole="search"
				accessibilityLabel="Search models"
				testID="model-wheel-search"
				style={({ pressed }) => [styles.search, pressed && styles.searchPressed]}
			>
				<AppSymbol name="search" size={iconSize.sm} color={t.textTertiary} />
				<Text style={styles.searchLabel} numberOfLines={1}>Search models</Text>
			</Pressable>
			{/* The agents as buttons, where the input bar is, the chosen model right under them. */}
			{agents.length > 1 ? (
				<AgentRail
					agents={agents}
					chosen={agent.id}
					held={held}
					visible={visible}
					onPick={(next) => {
						if (next.id === agent.id) return;
						// The pair in force rests on its model, the running agent on
						// its own; another starts on its default.
						const model = next.id === chosenAgent && chosenModel !== undefined
							? chosenModel
							: next.id === runningAgent && runningModel !== undefined ? runningModel : defaultModel(next);
						if (model !== undefined) move({ agent: next.id, model });
					}}
				/>
			) : null}
			{/* Keyed by agent: each agent's list opens on its own model in force. */}
			<ModelList
				key={agent.id}
				items={agent.models}
				index={modelIndex}
				visible={visible}
				accessibilityLabel="Model"
				testID="model-wheel-models"
				onPick={(index) => {
					const model = agent.models[index];
					if (!model) return;
					// A tap is a choice: it picks the model and puts the list away.
					move({ agent: agent.id, model: model.key });
					onEmptyTap?.();
				}}
			/>
			{settings.length ? (
				<View
					style={[styles.settings, !ownSettings && styles.settingsHidden]}
					pointerEvents={ownSettings ? "auto" : "none"}
					accessibilityElementsHidden={!ownSettings}
					importantForAccessibility={ownSettings ? "auto" : "no-hide-descendants"}
				>
					{settings.map((setting) => (
						<Pressable
							key={setting.id}
							onPress={() => { haptics.select(); toggleSetting(setting.id); }}
							accessibilityRole={setting.kind === "boolean" ? "switch" : "button"}
							accessibilityState={setting.kind === "boolean" ? { checked: setting.on } : undefined}
							accessibilityLabel={setting.kind === "boolean" ? setting.label : `${setting.label}, ${setting.value}`}
							testID={`model-wheel-setting-${setting.id}`}
							style={({ pressed }) => [styles.setting, pressed && styles.settingPressed]}
						>
							<Text style={styles.settingLabel} numberOfLines={1}>{setting.label}</Text>
							{setting.kind === "boolean" ? (
								<View style={[styles.toggle, setting.on && styles.toggleOn]}>
									<View style={[styles.knob, setting.on && styles.knobOn]} />
								</View>
							) : (
								<Text style={styles.settingValue} numberOfLines={1}>{setting.value}</Text>
							)}
						</Pressable>
					))}
				</View>
			) : null}
		</View>
	);
}

/**
 * The agents as buttons, the one the wheel lists filled: a tap picks it. Held
 * still while the agent is working (a switch waits until it is idle).
 */
function AgentRail({ agents, chosen, held, visible, onPick }: { agents: readonly WheelAgent[]; chosen: string; held: (id: string) => boolean; visible: boolean; onPick: (agent: WheelAgent) => void }) {
	const styles = useThemedStyles(makeStyles);
	const rail = useRef<ScrollView>(null);
	// The chosen agent in view each time the picker opens, however far along
	// the row; never while it is open, so a button never slides away from the
	// finger that tapped it.
	const placed = useRef<Record<string, number>>({});
	const chosenNow = useRef(chosen);
	chosenNow.current = chosen;
	const reveal = () => {
		const x = placed.current[chosenNow.current];
		if (x !== undefined) rail.current?.scrollTo({ x: Math.max(0, x - space.xl), animated: false });
	};
	useEffect(() => { if (visible) reveal(); }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps
	return (
		<ScrollView
			ref={rail}
			horizontal
			showsHorizontalScrollIndicator={false}
			keyboardShouldPersistTaps="always"
			contentContainerStyle={styles.rail}
			accessibilityRole="tablist"
			accessibilityLabel="Agent"
			testID="model-wheel-agents"
		>
			{agents.map((item) => {
				const on = item.id === chosen;
				const locked = !on && held(item.id);
				return (
					<Pressable
						key={item.id}
						disabled={locked}
						onLayout={(event) => {
							const first = placed.current[item.id] === undefined;
							placed.current[item.id] = event.nativeEvent.layout.x;
							if (first && on) reveal();
						}}
						onPress={() => { if (!on) { haptics.select(); onPick(item); } }}
						accessibilityRole="tab"
						accessibilityState={{ selected: on, disabled: locked }}
						accessibilityLabel={item.label}
						testID={`model-wheel-agent-${item.id}`}
						style={({ pressed }) => [styles.agent, on && styles.agentOn, pressed && !on && styles.agentPressed, locked && styles.agentLocked]}
					>
						<AgentLogo harness={item.id} size={AGENT_MARK} />
						<Text style={[styles.agentLabel, on && styles.agentLabelOn]} numberOfLines={1}>{item.label}</Text>
					</Pressable>
				);
			})}
		</ScrollView>
	);
}

/** An agent's mark on its button. */
const AGENT_MARK = 16;
const TOGGLE_WIDTH = 40;
const TOGGLE_HEIGHT = 24;
const KNOB = TOGGLE_HEIGHT - 6;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		panel: { alignSelf: "stretch", gap: PANEL_GAP, paddingTop: PANEL_TOP, paddingBottom: PANEL_BOTTOM },
		rail: { gap: space.xs, paddingHorizontal: space.xs },
		search: {
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			height: SEARCH_ROW,
			marginHorizontal: space.xs,
			paddingHorizontal: space.md,
			borderRadius: radius.md,
			borderCurve: "continuous",
			backgroundColor: t.bgElevated,
		},
		searchPressed: { backgroundColor: t.bgElevatedHover },
		searchLabel: { ...type.callout, color: t.textTertiary, flexShrink: 1 },
		agent: {
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			height: AGENT_ROW,
			paddingHorizontal: space.md,
			borderRadius: radius.pill,
			borderCurve: "continuous",
		},
		agentOn: { backgroundColor: t.bgElevated },
		agentPressed: { backgroundColor: t.bgSubtle },
		agentLocked: { opacity: 0.4 },
		agentLabel: { ...type.subheadline, color: t.textSecondary },
		agentLabelOn: { color: t.textPrimary },
		settings: { gap: SETTINGS_GAP },
		settingsHidden: { opacity: 0 },
		setting: {
			flexDirection: "row",
			alignItems: "center",
			justifyContent: "space-between",
			minHeight: SETTING_ROW,
			paddingHorizontal: space.md,
			borderRadius: radius.lg,
			borderCurve: "continuous",
		},
		settingPressed: { backgroundColor: t.bgSubtle },
		settingLabel: { ...type.subheadline, color: t.textPrimary, flexShrink: 1 },
		settingValue: { ...type.subheadline, color: t.textSecondary },
		toggle: { width: TOGGLE_WIDTH, height: TOGGLE_HEIGHT, borderRadius: TOGGLE_HEIGHT / 2, backgroundColor: t.bgElevatedHover, justifyContent: "center", paddingHorizontal: 3 },
		toggleOn: { backgroundColor: t.accentBorder },
		knob: { width: KNOB, height: KNOB, borderRadius: KNOB / 2, backgroundColor: t.textSecondary },
		knobOn: { alignSelf: "flex-end", backgroundColor: "#ffffff" },
	});
