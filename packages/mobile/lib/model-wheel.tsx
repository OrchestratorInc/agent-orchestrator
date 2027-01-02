import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Platform, ScrollView, StyleSheet, Text, TextInput, View, type ScrollViewInstance } from "react-native";
import { Pressable } from "react-native-gesture-handler";
import { AgentLogo } from "./AgentLogo";
import { AppSymbol } from "./AppSymbol";
import { agentHeld, wheelChoice, type WheelAgent, type WheelSetting } from "./chat/useChatModelWheel";
import { COMPOSER_CONTROL_RISE, ComposerOverlay } from "./composer-overlay";
import { useWarmAfterIdle } from "./effort-slider-host";
import { haptics } from "./haptics";
import { ModelSearchSheet } from "./model-search";
import { WheelAccountButton, WheelAccountList, type WheelAccounts, type WheelLogins } from "./model-wheel-accounts";
import type { Theme } from "./theme";
import { useTheme, useThemedStyles } from "./ThemeProvider";
import { iconSize, radius, space, type } from "./tokens";
import { useEffortSliderOpen, type EffortSliderSwitch } from "./useEffortSlider";
import { LIST_ROW, LIST_ROWS, ModelList } from "./model-list";

const SEARCH_ROW = 40;
const AGENT_ROW = 36;
const SETTING_ROW = 44;
const SETTINGS_GAP = space.hair;
const PANEL_TOP = space.md;
const PANEL_BOTTOM = space.lg;
const PANEL_GAP = space.md;
const PANEL_DROP = space.md + 56;
const WHEEL_VEIL_FALL = 160;

function wheelPanelHeight(agents: number, settings: number): number {
	const rows = [SEARCH_ROW, ...(agents > 1 ? [AGENT_ROW] : []), LIST_ROW * LIST_ROWS, ...(settings ? [settings * SETTING_ROW + (settings - 1) * SETTINGS_GAP] : [])];
	return PANEL_TOP + rows.reduce((sum, row) => sum + row, 0) + (rows.length - 1) * PANEL_GAP + PANEL_BOTTOM;
}

function wheelKeysOverlap(agents: number, settings: number): number {
	const aboveBand = PANEL_TOP + SEARCH_ROW + PANEL_GAP + (agents > 1 ? AGENT_ROW + PANEL_GAP : 0) + LIST_ROW / 2;
	return wheelPanelHeight(agents, settings) - (COMPOSER_CONTROL_RISE - PANEL_DROP + aboveBand);
}

export type ModelWheelProps = {
	agents: readonly WheelAgent[];
	chosenAgent: string;
	chosenModel?: string;
	runningAgent?: string;
	runningModel?: string;
	settings: readonly WheelSetting[];
	agentsLocked: boolean;
	choose: (agentId: string, modelKey: string) => void;
	toggleSetting: (id: string) => void;
	onBrowse?: (agentId: string) => void;
	accounts?: WheelAccounts;
	logins?: WheelLogins;
};

export type WheelPosition = { agent: string; model: string };

function choosable(at: WheelPosition, { agents, agentsLocked, chosenAgent, runningAgent }: Pick<ModelWheelProps, "agents" | "agentsLocked" | "chosenAgent" | "runningAgent">): boolean {
	if (agentHeld(at.agent, agentsLocked, chosenAgent, runningAgent)) return false;
	const model = wheelChoice(agents.find((agent) => agent.id === at.agent), at.model);
	return Boolean(model && !model.unavailableReason);
}

export const ModelWheelHost = memo(function ModelWheelHost({ slider, busy, settingsLocked = false, active = true, ...wheel }: ModelWheelProps & {
	slider: EffortSliderSwitch;
	busy: boolean;
	settingsLocked?: boolean;
	/** False while another page covers the screen: the search page goes too, and the hidden field keeps no claim on the keys. */
	active?: boolean;
}) {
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
	useEffect(() => () => slider.setOpen(false), [slider]);
	const onMove = useCallback((at: WheelPosition) => { moved.current = at; }, []);
	const [searching, setSearching] = useState(false);
	const field = useRef<{ focus: () => void } | null>(null);
	const openSearch = useCallback(() => {
		field.current = TextInput.State?.currentlyFocusedInput?.() ?? null;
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
		// Android: the keys go down with the search dialog and come back as a fresh show, or the composer lays out under them.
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
	useEffect(() => {
		if (active) return;
		// Also while a closed search is still going away: its refocus reads the field when it fires.
		field.current = null;
		if (searching) leaveSearch(() => {});
	}, [active, searching, leaveSearch]);
	const warm = useWarmAfterIdle();
	if (!wheel.agents.length) return null;
	return (
		<>
			{open || warm ? (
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
				onPick={(agent, model) => { if (!locked.current && choosable({ agent, model }, latest.current)) latest.current.choose(agent, model); closeSearch(); }}
				onBrowse={wheel.onBrowse ? browse : undefined}
				onClose={closeSearch}
				onDismissed={searchGone}
			/>
		</>
	);
});

export const SEARCH_PAGE_GONE_MS = 350;

function defaultModel(agent: WheelAgent): string | undefined {
	return (agent.models.find((model) => model.starred && !model.unavailableReason) ?? agent.models.find((model) => !model.unavailableReason))?.key;
}

export function ModelWheel({ agents, chosenAgent, chosenModel, runningAgent, runningModel, settings, toggleSetting, agentsLocked, accounts, logins, visible = true, onMove, onEmptyTap, onSearch }: Omit<ModelWheelProps, "choose"> & {
	visible?: boolean;
	onSearch?: () => void;
	onMove: (at: WheelPosition) => void;
	onEmptyTap?: () => void;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const chosen = { agent: chosenAgent, model: chosenModel ?? "" };
	const [at, setAt] = useState<WheelPosition>(chosen);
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
	// A wheel still coasting as the wheels close is no choice.
	const shown = useRef(visible);
	shown.current = visible;
	const move = (next: WheelPosition) => {
		if (!shown.current) return;
		turned.current = true;
		setAt(next);
		onMove(next);
	};
	const agentIndex = Math.max(0, agents.findIndex((agent) => agent.id === at.agent));
	const agent = agents[Math.min(agentIndex, agents.length - 1)];
	const found = agent.models.findIndex((model) => model.key === at.model);
	const modelIndex = found >= 0 ? found : Math.max(0, agent.models.findIndex((model) => model.key === defaultModel(agent)));
	const [listing, setListing] = useState(false);
	useEffect(() => { if (!visible) setListing(false); }, [visible]);
	const managedAccounts = accounts?.agent === agent.id ? accounts : undefined;
	const ownAccounts = managedAccounts?.options.some((option) => !option.disabled) ? managedAccounts : logins?.of(agent.id) ?? managedAccounts;
	const readLogins = logins?.read;
	// Also as the picker is built ahead of its first open, so that it opens with every avatar in place.
	useEffect(() => { readLogins?.(); }, [readLogins, visible]);
	const showsAccounts = listing && Boolean(ownAccounts);
	const ownSettings = runningAgent === undefined || agent.id === runningAgent;

	return (
		<View style={styles.panel} testID="model-wheel">
			<View style={styles.top}>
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
				{ownAccounts ? (
					<WheelAccountButton
						accounts={ownAccounts}
						size={SEARCH_ROW}
						expanded={showsAccounts}
						onPress={() => {
							if (!showsAccounts) ownAccounts.onOpen?.();
							setListing(!showsAccounts);
						}}
					/>
				) : null}
			</View>
			{agents.length > 1 ? (
				<AgentRail
					agents={agents}
					chosen={agent.id}
					held={held}
					visible={visible}
					onPick={(next) => {
						setListing(false);
						if (next.id === agent.id) return;
						const model = next.id === chosenAgent && chosenModel !== undefined
							? chosenModel
							: next.id === runningAgent && runningModel !== undefined ? runningModel : defaultModel(next);
						if (model === undefined || !shown.current) return;
						turned.current = true;
						setAt({ agent: next.id, model });
					}}
				/>
			) : null}
			{showsAccounts && ownAccounts ? (
				<WheelAccountList
					accounts={ownAccounts}
					height={LIST_ROW * LIST_ROWS}
					onPick={(id) => {
						if (!shown.current) return;
						onEmptyTap?.();
						if (id !== ownAccounts.current?.id) ownAccounts.onPick(id);
					}}
				/>
			) : <ModelList
				key={agent.id}
				items={agent.models}
				index={modelIndex}
				visible={visible}
				accessibilityLabel="Model"
				testID="model-wheel-models"
				onPick={(index) => {
					const model = agent.models[index];
					if (!model || model.unavailableReason) return;
					move({ agent: agent.id, model: model.key });
					onEmptyTap?.();
				}}
			/>}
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

function AgentRail({ agents, chosen, held, visible, onPick }: { agents: readonly WheelAgent[]; chosen: string; held: (id: string) => boolean; visible: boolean; onPick: (agent: WheelAgent) => void }) {
	const styles = useThemedStyles(makeStyles);
	const rail = useRef<ScrollViewInstance>(null);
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
						onPress={() => { if (!on) haptics.select(); onPick(item); }}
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

const AGENT_MARK = 16;
const TOGGLE_WIDTH = 40;
const TOGGLE_HEIGHT = 24;
const KNOB = TOGGLE_HEIGHT - 6;

const makeStyles = (t: Theme) =>
	StyleSheet.create({
		panel: { alignSelf: "stretch", gap: PANEL_GAP, paddingTop: PANEL_TOP, paddingBottom: PANEL_BOTTOM },
		rail: { gap: space.xs, paddingHorizontal: space.xs },
		top: { flexDirection: "row", alignItems: "center", gap: space.xs, marginHorizontal: space.xs },
		search: {
			flex: 1,
			flexDirection: "row",
			alignItems: "center",
			gap: space.xs,
			height: SEARCH_ROW,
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
