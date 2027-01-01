import { useContext, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Keyboard, Platform, StyleSheet, Text, useWindowDimensions, View, type ViewInstance } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AgentModelCatalog, ProjectDetail } from "../api";
import type { RankedAgent } from "../agentPicker";
import { ComposerOverlay } from "../composer-overlay";
import { RECONNECTING_ACTION_COPY, userFacingError } from "../connectionError";
import { EffortSlider } from "../effort-slider";
import { LIST_ROW, ModelList } from "../model-list";
import { ModelSearchSheet } from "../model-search";
import { AGENT_ROW, AgentRail, SEARCH_PAGE_GONE_MS, SEARCH_ROW, WheelSearch } from "../model-wheel";
import { canReview, defaultReviewerHarness, type PickedReviewer } from "../reviewerControls";
import { pickReviewerAgent, pickReviewerEffort, pickReviewerModel, reviewerEfforts, reviewerInForce, reviewerModels, riseAbovePicker } from "../reviewerWheel";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, space, type } from "../tokens";
import { useEffortSliderOpen, type EffortSliderSwitch } from "../useEffortSlider";
import { CardPickerContext } from "./cardPicker";
import { ReviewQuestionContext, type ReviewOffer } from "./reviewQuestion";
import { agentName, type WheelAgent } from "./useChatModelWheel";

const GAP = space.md;
const ROWS = 4;
const EFFORT_ROW = 84;
const PANEL = GAP + SEARCH_ROW + GAP + AGENT_ROW + GAP + LIST_ROW * ROWS + GAP + EFFORT_ROW + space.sm;
const VEIL_RISE = 40;
const ANY = [{ selected: true }];
const NEVER_HELD = () => false;

export async function openReviewerWheel(wheel: EffortSliderSwitch): Promise<void> {
	if (Keyboard.isVisible()) await KeyboardController.dismiss();
	wheel.setOpen(true);
}

/** The message box's model wheel, opened from a review card: each pick shows on the card, and it stays up until a tap outside. */
export function ReviewerWheel({ wheel, offer, project, picked, onPick, card, row }: {
	wheel: EffortSliderSwitch;
	offer: ReviewOffer;
	project: ProjectDetail["config"];
	picked: PickedReviewer;
	onPick(picked: PickedReviewer): void;
	card: RefObject<ViewInstance | null>;
	row: RefObject<ViewInstance | null>;
}) {
	const styles = useThemedStyles(makeStyles);
	const actions = useContext(ReviewQuestionContext);
	const { open, close } = useEffortSliderOpen(ANY, false, undefined, wheel, null);
	const [search, setSearch] = useState<"closed" | "open" | "leaving">("closed");
	const using = open || search !== "closed";
	useRaisedCard(using, card, row);
	const { agents, catalogs, error } = useReviewers(using, offer.projectId);
	const state = useMemo(() => ({ picked, project, workerHarness: offer.harness, catalogs }), [picked, project, offer.harness, catalogs]);
	const harness = reviewerInForce(state);
	const byDefault = defaultReviewerHarness(project?.reviewers, offer.harness);

	const reviewers = useMemo(() => {
		if (!agents?.some((agent) => agent.selectable || agent.id === picked.harness)) return [];
		const offered = agents.filter((agent) => agent.selectable || agent.id === picked.harness || agent.id === byDefault);
		return offered.some((agent) => agent.id === byDefault) ? offered : [{ id: byDefault, label: byDefault }, ...offered];
	}, [agents, byDefault, picked.harness]);
	const wheelAgents = useMemo(() => reviewers.map(({ id, label }): WheelAgent => ({ id, label: agentName(id, label), models: id in catalogs ? reviewerModels(state, id).items : [] })), [reviewers, catalogs, state]);
	const { items, chosen } = useMemo(() => reviewerModels(state, harness), [state, harness]);
	const efforts = useMemo(() => reviewerEfforts(state), [state]);

	const gone = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	useEffect(() => () => clearTimeout(gone.current), []);
	const backToWheel = () => {
		setSearch("closed");
		wheel.setOpen(true);
	};
	const leaveSearch = () => {
		setSearch("leaving");
		if (Platform.OS === "ios") return;
		Keyboard.dismiss();
		gone.current = setTimeout(backToWheel, SEARCH_PAGE_GONE_MS);
	};

	const alert = agents ? (reviewers.length ? undefined : "No reviewer agents are available. Install or sign in to an agent on desktop.") : error ?? (actions ? undefined : RECONNECTING_ACTION_COPY);
	return <>
		<ComposerOverlay overKeyboard awaitKeys={false} veilRise={VEIL_RISE} visible={open} onDismiss={close} fill>
			<View style={styles.panel} testID="reviewer-wheel">
				{alert ? <View style={styles.reading}><Text accessibilityRole="alert" accessibilityLiveRegion="polite" maxFontSizeMultiplier={fontScaleCap.body} style={styles.alert}>{alert}</Text></View> : !agents ? <View style={styles.reading}><Spinner size="large" /></View> : <>
					<View style={styles.search}><WheelSearch maxFontSizeMultiplier={fontScaleCap.body} onPress={() => { setSearch("open"); close(); }} /></View>
					<AgentRail agents={wheelAgents} chosen={harness} held={NEVER_HELD} visible={open} maxFontSizeMultiplier={fontScaleCap.body} onPick={({ id }) => { if (id !== harness) onPick(pickReviewerAgent(state, id)); }} />
					{harness in catalogs ? (
						<ModelList
							key={harness}
							items={items}
							index={items.findIndex((item) => item.key === chosen)}
							visible={open}
							rows={ROWS}
							ticked
							maxFontSizeMultiplier={fontScaleCap.body}
							accessibilityLabel="Model"
							testID="reviewer-wheel-models"
							onPick={(index) => onPick(pickReviewerModel(state, harness, items[index].key))}
						/>
					) : <View style={styles.models}><Spinner /></View>}
					<View style={styles.effort}>
						{efforts.length ? <EffortSlider choices={efforts} open={open} maxFontSizeMultiplier={fontScaleCap.body} onChoose={(level) => onPick(pickReviewerEffort(state, level))} /> : null}
					</View>
				</>}
			</View>
		</ComposerOverlay>
		<ModelSearchSheet
			visible={search === "open"}
			agents={wheelAgents}
			chosenAgent={harness}
			chosenModel={chosen}
			agentsLocked={false}
			onPick={(agent, model) => { onPick(pickReviewerModel(state, agent, model)); leaveSearch(); }}
			onClose={leaveSearch}
			onDismissed={backToWheel}
		/>
	</>;
}

function useRaisedCard(using: boolean, card: RefObject<ViewInstance | null>, row: RefObject<ViewInstance | null>) {
	const { raise, timeline, headerBottom } = useContext(CardPickerContext);
	const insets = useSafeAreaInsets();
	const { height } = useWindowDimensions();
	const pickerTop = height - insets.bottom - space.sm - PANEL - VEIL_RISE;
	useEffect(() => {
		if (!using) return;
		let current = true;
		const [cardView, rowView] = [card.current, row.current];
		if (cardView && rowView) timeline.current?.place(cardView, (cardTop, cardHeight) => timeline.current?.place(rowView, (rowTop, rowHeight) => {
			if (current) raise(riseAbovePicker({ cardTop, cardBottom: cardTop + cardHeight, rowBottom: rowTop + rowHeight, pickerTop, headerBottom }));
		}));
		return () => {
			current = false;
			raise(0);
		};
	}, [using]); // eslint-disable-line react-hooks/exhaustive-deps
}

function useReviewers(using: boolean, projectId: string) {
	const actions = useContext(ReviewQuestionContext);
	const [agents, setAgents] = useState<RankedAgent[]>();
	const [catalogs, setCatalogs] = useState<Record<string, AgentModelCatalog | undefined>>({});
	const [error, setError] = useState<string>();
	useEffect(() => {
		if (!using || !actions) return;
		const reading = new AbortController();
		actions.reviewers().then((found) => {
			if (reading.signal.aborted) return;
			const reviewers = found.filter((agent) => canReview(agent.id));
			setAgents(reviewers);
			setError(undefined);
			for (const { id } of reviewers) {
				const keep = (catalog?: AgentModelCatalog) => { if (!reading.signal.aborted) setCatalogs((current) => ({ ...current, [id]: catalog ?? current[id] })); };
				actions.models(projectId, id, reading.signal).then(keep, () => keep());
			}
		}, (cause) => { if (!reading.signal.aborted) setError(userFacingError(cause, "Could not load the reviewers.")); });
		return () => reading.abort();
	}, [actions, projectId, using]);
	return { agents, catalogs, error };
}

const makeStyles = (t: Theme) => StyleSheet.create({
	panel: { alignSelf: "stretch", gap: GAP, paddingTop: GAP, paddingBottom: space.sm },
	search: { flexDirection: "row", marginHorizontal: space.xs },
	reading: { height: PANEL - GAP - space.sm, alignItems: "center", justifyContent: "center" },
	models: { height: LIST_ROW * ROWS, alignItems: "center", justifyContent: "center" },
	effort: { height: EFFORT_ROW, alignItems: "center", justifyContent: "flex-end" },
	alert: { ...type.callout, color: t.textSecondary, textAlign: "center", padding: space.xl },
});
