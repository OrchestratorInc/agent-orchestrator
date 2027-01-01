import { agentModelDisplayLabel } from "../../shared/models/agent-model-choices";
import type { AgentModelCatalog, ProjectDetail } from "./api";
import type { EffortChoice } from "./modelEffort";
import type { WheelItem } from "./model-list";
import { reviewerEffortPick, reviewerModelPick, reviewerModelView, withCurrentOption, type ReviewerModelState } from "./reviewer-picker.types";
import { menuModelName } from "./spawnModel";
import { defaultReviewerHarness, inheritedReviewerConfig, resolveReviewer, type PickedReviewer } from "./reviewerControls";

const FOLLOW_DEFAULT: PickedReviewer = { harness: "", config: {} };

/** What a review card's reviewer picker shows and picks from; an agent missing from `catalogs` is still being read. */
export type ReviewerWheelState = {
	picked: PickedReviewer;
	workerHarness: string;
	project: ProjectDetail["config"];
	catalogs: Readonly<Record<string, AgentModelCatalog | undefined>>;
};

const defaultHarness = ({ project, workerHarness }: ReviewerWheelState) => defaultReviewerHarness(project?.reviewers, workerHarness);
export const reviewerInForce = ({ picked, project, workerHarness }: ReviewerWheelState) => resolveReviewer(picked, workerHarness, project).harness;

function settingsOf(state: ReviewerWheelState, harness: string): ReviewerModelState {
	return {
		catalog: state.catalogs[harness],
		saved: harness === reviewerInForce(state) ? state.picked.config : {},
		inherited: inheritedReviewerConfig(state.project, harness),
	};
}

/** The model an agent reviews with when none is picked; "" leaves it to the agent. */
const followedModel = (settings: ReviewerModelState) => reviewerModelView({ ...settings, saved: {} }).model?.value ?? "";

export function reviewerModels(state: ReviewerWheelState, harness: string): { items: WheelItem[]; chosen: string } {
	const settings = settingsOf(state, harness);
	const followed = followedModel(settings);
	const badge = (id: string) => harness === defaultHarness(state) && id === followed ? "Default" : undefined;
	const model = reviewerModelView(settings).model;
	if (!model) {
		const named = settings.saved.model || settings.inherited.model;
		return { items: [{ key: "", label: named ? agentModelDisplayLabel(harness, named) : "Use agent model", badge: badge("") }], chosen: "" };
	}
	const options = withCurrentOption(reviewerModelView({ ...settings, saved: {} }).model?.options ?? [], model.value);
	return { items: options.map(({ id, label }) => ({ key: id, label: menuModelName(label), badge: badge(id) })), chosen: model.value };
}

export function reviewerEfforts(state: ReviewerWheelState): EffortChoice[] {
	const effort = reviewerModelView(settingsOf(state, reviewerInForce(state))).effort;
	return (effort?.options ?? []).filter(({ id }) => id).map(({ id, label }) => ({ value: id, label, selected: id === effort?.value }));
}

export function pickReviewerAgent(state: ReviewerWheelState, harness: string): PickedReviewer {
	return harness === defaultHarness(state) ? FOLLOW_DEFAULT : { harness, config: {} };
}

/** The default reviewer's own model goes back to following the project, its effort included. */
export function pickReviewerModel(state: ReviewerWheelState, harness: string, model: string): PickedReviewer {
	const settings = settingsOf(state, harness);
	const agent = pickReviewerAgent(state, harness);
	return agent === FOLLOW_DEFAULT && model === followedModel(settings) ? agent : { ...agent, config: reviewerModelPick(settings, model) };
}

export function pickReviewerEffort(state: ReviewerWheelState, level: string): PickedReviewer {
	return { ...state.picked, config: reviewerEffortPick(settingsOf(state, reviewerInForce(state)), level) };
}

/** How far the chat rises so the card clears the picker: all of it where it fits under the header, its reviewer row always. */
export function riseAbovePicker({ cardTop, cardBottom, rowBottom, pickerTop, headerBottom }: { cardTop: number; cardBottom: number; rowBottom: number; pickerTop: number; headerBottom: number }): number {
	return Math.max(0, rowBottom - pickerTop, Math.min(cardBottom - pickerTop, cardTop - headerBottom));
}
