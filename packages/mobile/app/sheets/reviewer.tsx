import { useLocalSearchParams } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { getAgentModels, getAgents, getProject, type AgentModelCatalog, type ProjectDetail } from "../../lib/api";
import { agentName } from "../../lib/chat/useChatModelWheel";
import { RECONNECTING_ACTION_COPY, userFacingError } from "../../lib/connectionError";
import { ReviewerChoiceSheet } from "../../lib/reviewer-choice-sheet";
import { reviewerEffortPick, reviewerModelPick, reviewerModelView, type ReviewerModelState } from "../../lib/reviewer-picker.types";
import { canReview, defaultReviewerHarness, inheritedReviewerConfig, resolveReviewer, reviewerChoices, type PickedReviewer } from "../../lib/reviewerControls";
import { releaseSheetResult, takeSheetResult } from "../../lib/sheetResult";
import { hostConfig, useAppSelector } from "../../lib/store";

export { SheetErrorBoundary as ErrorBoundary } from "../../lib/RouteErrorBoundary";

const FOLLOW_DEFAULT: PickedReviewer = { harness: "", config: {} };

export default function ReviewerSheetRoute() {
	const { resultKey, hostId, projectId = "", workerHarness = "", picked: initial } = useLocalSearchParams<{ resultKey?: string; hostId?: string; projectId?: string; workerHarness?: string; picked?: string }>();
	const config = useAppSelector((state) => hostConfig(state, hostId));
	const [picked, setPicked] = useState<PickedReviewer>(() => initial ? JSON.parse(initial) as PickedReviewer : FOLLOW_DEFAULT);
	const [settings, setSettings] = useState<{ reviewers: ReturnType<typeof reviewerChoices>; project: ProjectDetail["config"] }>();
	const [models, setModels] = useState<{ harness: string; catalog: AgentModelCatalog }>();
	const [error, setError] = useState<string>();
	useEffect(() => () => releaseSheetResult(resultKey), [resultKey]);
	useEffect(() => {
		if (!config) return;
		let current = true;
		Promise.all([getAgents(config), getProject(config, projectId)]).then(([agents, project]) => {
			if (!current) return;
			setSettings({ reviewers: reviewerChoices(agents).filter((agent) => canReview(agent.id)), project: project?.config });
			setError(undefined);
		}, (cause) => { if (current) setError(userFacingError(cause, "Could not load the reviewers.")); });
		return () => { current = false; };
	}, [config, projectId]);
	const harness = settings ? resolveReviewer(picked, workerHarness, settings.project).harness : "";
	useEffect(() => {
		if (!config || !harness) return;
		const polling = new AbortController();
		getAgentModels(config, harness, projectId, polling.signal).then((catalog) => { if (!polling.signal.aborted) setModels({ harness, catalog }); }, () => {});
		return () => polling.abort();
	}, [config, harness, projectId]);

	const own = canReview(picked.harness) ? picked.harness : "";
	const reviewers = useMemo(() => (settings?.reviewers ?? [])
		.filter((agent) => agent.selectable || agent.id === own)
		.map((agent) => ({ id: agent.id, label: agentName(agent.id, agent.label) })), [own, settings]);
	const choose = (next: PickedReviewer) => {
		setPicked(next);
		takeSheetResult<PickedReviewer>(resultKey)?.(next);
	};
	const defaultHarness = defaultReviewerHarness(settings?.project?.reviewers, workerHarness);
	const modelState: ReviewerModelState = { catalog: models?.harness === harness ? models.catalog : undefined, saved: picked.config, inherited: inheritedReviewerConfig(settings?.project, harness) };
	const view = reviewerModelView(modelState);
	const overrides = Boolean(own || picked.config.model || picked.config.mode || picked.config.effort);
	return <ReviewerChoiceSheet
		alert={error ?? (!config && !settings ? RECONNECTING_ACTION_COPY : undefined)}
		loading={!settings && !error}
		reviewer={settings && (reviewers.length || own) ? {
			reviewers,
			selectedReviewer: own,
			effectiveReviewer: defaultHarness,
			onSelectReviewer: (id) => { if (id !== own) choose({ harness: id === defaultHarness ? "" : id, config: {} }); },
			model: view.model,
			onSelectModel: (id) => choose({ harness: own, config: reviewerModelPick(modelState, id) }),
			effort: view.effort,
			onSelectEffort: (level) => choose({ harness: own, config: reviewerEffortPick(modelState, level) }),
			busy: false,
		} : undefined}
		useDefault={settings && overrides ? { label: agentName(defaultHarness, settings.reviewers.find((agent) => agent.id === defaultHarness)?.label), onPress: () => choose(FOLLOW_DEFAULT) } : undefined}
	/>;
}
