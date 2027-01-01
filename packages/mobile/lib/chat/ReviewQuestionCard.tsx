import { useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Pressable, StyleSheet, Text, View, type ViewInstance } from "react-native";
import { agentModelDisplayLabel } from "../../../shared/models/agent-model-choices";
import { withAlpha } from "../../../shared/theme/color";
import { AgentLogo } from "../AgentLogo";
import type { ProjectDetail } from "../api";
import { AppSymbol } from "../AppSymbol";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { effortLabel } from "../modelEffort";
import { usePressFeedback } from "../pressFeedback";
import { resolveReviewer } from "../reviewerControls";
import { Spinner } from "../Spinner";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { useEffortSliderSwitch, useEffortSliderSwitchOpen, type EffortSliderSwitch } from "../useEffortSlider";
import { fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import { CardPickerContext } from "./cardPicker";
import { CARD_WIDTH, CardAction, PickBox, type Resolve } from "./OrchestratorQuestionCard";
import { questionEnding } from "./orchestratorQuestion";
import { ReplyBubble } from "./ReplyBubbles";
import { openReviewerWheel, ReviewerWheel } from "./ReviewerWheel";
import { answerReviewOnce, forgetReviewDraft, forgetStartedReviews, keepReviewDraft, pendingReviewAnswer, reviewAnswer, reviewDraft, ReviewQuestionContext, startedReviewsOf, startOfferedReviews, type OfferedPR, type OfferedReviewer, type PendingReviewAnswer, type PickedReviewer, type ReviewOffer } from "./reviewQuestion";
import type { ConversationActivity } from "./types";
import { agentName } from "./useChatModelWheel";

/** The reviewer as the answer names it, in the desktop's order. */
function answeredBy({ harness, agentConfig: { model, mode, effort } }: OfferedReviewer): string {
	return [agentName(harness), model ? agentModelDisplayLabel(harness, model) : mode, effort].filter(Boolean).join(" · ");
}

/** Whether to review the pull requests that are ready: which of them, and on which reviewer. */
export function ReviewQuestionCard({ activity, offer, onResolve }: { activity: ConversationActivity; offer: ReviewOffer; onResolve: Resolve }) {
	const styles = useThemedStyles(makeStyles);
	const actions = useContext(ReviewQuestionContext);
	const requestId = activity.requestId ?? "";
	const [started, setStarted] = useState(() => startedReviewsOf(requestId));
	const [draft, setDraft] = useState(() => reviewDraft(requestId));
	const [project, setProject] = useState<ProjectDetail["config"]>();
	const [sending, setSending] = useState(() => pendingReviewAnswer(requestId)?.choice);
	const [error, setError] = useState<string>();
	const [unread, setUnread] = useState(false);
	const picked: PickedReviewer = draft.picked ?? { harness: offer.reviewerHarness ?? "", config: offer.reviewerConfig ?? {} };
	const reviewer = started?.reviewer ?? (project ? resolveReviewer(picked, offer.harness, project) : undefined);
	const reading = !reviewer && !unread;
	useEffect(() => {
		if (!reading || !actions) return;
		let current = true;
		actions.projectConfig(offer.projectId).then((found) => { if (current) setProject(found); }, (cause) => {
			if (!current) return;
			setError(userFacingError(cause, "The reviewer could not be loaded."));
			setUnread(true);
		});
		return () => { current = false; };
	}, [actions, offer.projectId, reading]);
	const readAgain = () => {
		setError(undefined);
		setUnread(false);
	};
	const several = offer.prs.length > 1;
	const isStarted = (pr: OfferedPR) => Boolean(started?.urls.includes(pr.url));
	const chosen = offer.prs.filter((pr) => isStarted(pr) || !draft.left.includes(pr.url));
	// Stays sending once sent: the answered question takes this card's place.
	const follow = useCallback(({ choice, done }: PendingReviewAnswer) => {
		setSending(choice);
		setError(undefined);
		done.catch((cause) => {
			setStarted(startedReviewsOf(requestId));
			setError(userFacingError(cause, "The answer could not be sent."));
			setSending(undefined);
		});
	}, [requestId]);
	useEffect(() => {
		const pending = pendingReviewAnswer(requestId);
		if (pending) follow(pending);
	}, [follow, requestId]);
	const answer = (yes: boolean) => {
		if (yes && (!reviewer || !actions || !chosen.length)) return;
		follow(answerReviewOnce(requestId, yes ? "yes" : "no", async () => {
			try {
				if (yes) await startOfferedReviews(requestId, offer, chosen, reviewer!, actions!, (cause) => userFacingError(cause, "The review could not be started."));
				await onResolve(requestId, "accept", reviewAnswer(requestId, offer, reviewer ? answeredBy(reviewer) : ""));
				forgetStartedReviews(requestId);
				forgetReviewDraft(requestId);
				haptics.success();
			} catch (cause) {
				haptics.error();
				throw cause;
			}
		}));
	};
	const toggle = (pr: OfferedPR) => {
		haptics.select();
		setDraft(keepReviewDraft(requestId, { left: draft.left.includes(pr.url) ? draft.left.filter((url) => url !== pr.url) : [...draft.left, pr.url] }));
	};
	const wheel = useEffortSliderSwitch();
	const card = useRef<ViewInstance>(null);
	const row = useRef<ViewInstance>(null);
	const { show } = useContext(CardPickerContext);
	useEffect(() => { show(project ? <ReviewerWheel wheel={wheel} offer={offer} project={project} picked={picked} onPick={(next) => setDraft(keepReviewDraft(requestId, { picked: next }))} card={card} row={row} /> : null); });
	useEffect(() => () => show(null), [show]);
	const review = !several || !chosen.length ? "Review" : chosen.length === offer.prs.length ? `Review all ${chosen.length}` : `Review ${chosen.length}`;
	return (
		<ReplyBubble fills widest={CARD_WIDTH}>
			<View ref={card} collapsable={false} testID="review-question" style={styles.card}>
				<ChatMarkdown text={several ? "Want these reviewed before you merge?" : activity.detail?.message ?? activity.summary} streaming={false} />
				<View>
					{offer.prs.map((pr) => several
						? <PullRequestChoice key={pr.url} pr={pr} picked={chosen.includes(pr)} disabled={Boolean(sending) || isStarted(pr)} onPress={() => toggle(pr)} />
						: <PullRequestLine key={pr.url} pr={pr} />)}
				</View>
				<ReviewerButton projectId={offer.projectId} reviewer={reviewer} loading={reading && Boolean(actions)} disabled={Boolean(sending) || Boolean(started) || !reviewer || !actions} wheel={wheel} row={row} />
				{error ? <Text accessibilityRole="alert" maxFontSizeMultiplier={fontScaleCap.body} style={styles.error}>{error}</Text> : null}
				<View style={styles.footer}>
					<CardAction label="No review" disabled={Boolean(sending)} sending={sending === "no"} onPress={() => answer(false)} />
					{unread && !reviewer ? <CardAction label="Try again" primary disabled={Boolean(sending) || !actions} onPress={readAgain} /> : <CardAction label={review} primary disabled={Boolean(sending) || !reviewer || !actions || !chosen.length} sending={sending === "yes"} onPress={() => answer(true)} />}
				</View>
			</View>
		</ReplyBubble>
	);
}

/** The same question once it is over: the pull requests that were started and who reviews them, or how it ended. */
export function AnsweredReview({ activity, offer, queued = false }: { activity: ConversationActivity; offer: ReviewOffer; queued?: boolean }) {
	const styles = useThemedStyles(makeStyles);
	const content = queued ? undefined : activity.inputResponse?.content;
	const answered = Array.isArray(content?.prs) ? content.prs : undefined;
	const outcome = queued ? "Queued" : typeof content?.question_0 === "string" && content.question_0 ? content.question_0 : questionEnding(activity, "Question closed");
	return (
		<ReplyBubble fills widest={CARD_WIDTH}>
			<View testID="review-question-answered" style={styles.answered}>
				<View>{offer.prs.filter((pr) => !answered || answered.includes(pr.url)).map((pr) => <PullRequestLine key={pr.url} pr={pr} />)}</View>
				<Text selectable maxFontSizeMultiplier={fontScaleCap.body} style={styles.quiet}>{outcome}</Text>
			</View>
		</ReplyBubble>
	);
}

function ReviewerButton({ projectId, reviewer, loading, disabled, wheel, row }: { projectId: string; reviewer?: OfferedReviewer; loading: boolean; disabled: boolean; wheel: EffortSliderSwitch; row: RefObject<ViewInstance | null> }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const actions = useContext(ReviewQuestionContext);
	const open = useEffortSliderSwitchOpen(wheel);
	const harness = reviewer?.harness;
	const { model, mode, effort } = reviewer?.agentConfig ?? {};
	const [named, setNamed] = useState<{ harness: string; model: string; name: string }>();
	useEffect(() => {
		if (!harness || !model || !actions) return;
		let current = true;
		actions.modelName(projectId, harness, model).then((name) => { if (current) setNamed({ harness, model, name }); }, () => {});
		return () => { current = false; };
	}, [actions, harness, model, projectId]);
	const modelName = harness && model ? (named?.harness === harness && named.model === model ? named.name : agentModelDisplayLabel(harness, model)) : mode;
	const parts = harness ? [agentName(harness), modelName, effort && effortLabel(effort)].filter(Boolean) : ["Reviewer"];
	return (
		<Pressable
			ref={row}
			testID="review-reviewer-button"
			accessibilityRole="button"
			accessibilityLabel={harness ? `Reviewer, ${parts.join(", ")}` : "Reviewer"}
			accessibilityState={{ disabled, busy: loading, expanded: open }}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={() => void openReviewerWheel(wheel)}
			style={({ pressed }) => [styles.reviewer, pressed && feedback.pressed]}
		>
			{harness ? <AgentLogo harness={harness} size={iconSize.md} /> : null}
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.title, styles.grow, !harness && styles.dim]}>{parts.join(" · ")}</Text>
			{loading ? <Spinner size={iconSize.sm} color={t.textSecondary} /> : disabled ? null : <AppSymbol name={open ? "chevronUp" : "chevronUpDown"} size={iconSize.sm} color={t.textTertiary} />}
		</Pressable>
	);
}

const sizeOf = ({ additions = 0, deletions = 0 }: OfferedPR) => additions || deletions ? { additions, deletions } : undefined;

function spoken(pr: OfferedPR): string {
	const size = sizeOf(pr);
	return [`Pull request #${pr.number}`, pr.title, size && `${size.additions} added, ${size.deletions} removed`].filter(Boolean).join(", ");
}

function PullRequestChoice({ pr, picked, disabled, onPress }: { pr: OfferedPR; picked: boolean; disabled: boolean; onPress(): void }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	return (
		<Pressable
			accessibilityRole="checkbox"
			accessibilityLabel={spoken(pr)}
			accessibilityState={{ checked: picked, disabled }}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.pr, styles.choice, pressed && feedback.pressed, disabled && styles.dim]}
		>
			<PullRequestText pr={pr} mark={<PickBox picked={picked} />} />
		</Pressable>
	);
}

function PullRequestLine({ pr }: { pr: OfferedPR }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	return (
		<View accessible accessibilityLabel={spoken(pr)} style={styles.pr}>
			<PullRequestText pr={pr} mark={<Feather name="git-pull-request" size={iconSize.sm} color={pr.draft ? t.textTertiary : t.green} />} />
		</View>
	);
}

function PullRequestText({ pr, mark }: { pr: OfferedPR; mark: ReactNode }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const size = sizeOf(pr);
	return <>
		<View style={styles.mark}>{mark}</View>
		<View style={styles.grow}>
			{pr.title ? <Text numberOfLines={2} maxFontSizeMultiplier={fontScaleCap.body} style={styles.title}>{pr.title}</Text> : null}
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.quiet}>
				#{pr.number}{size ? <>{"  "}<Text style={{ color: t.green }}>+{size.additions}</Text> <Text style={{ color: t.red }}>−{size.deletions}</Text></> : null}
			</Text>
		</View>
	</>;
}

const makeStyles = (t: Theme) => StyleSheet.create({
	card: { gap: space.md },
	answered: { gap: space.xs },
	pr: { flexDirection: "row", alignItems: "flex-start", gap: space.md, paddingVertical: space.xs },
	choice: { minHeight: touchTarget, marginHorizontal: -space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm, borderRadius: radius.md, borderCurve: "continuous", overflow: "hidden" },
	mark: { width: iconSize.md, height: type.subheadline.lineHeight, alignItems: "center", justifyContent: "center" },
	grow: { flex: 1, minWidth: 0 },
	title: { fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	quiet: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	reviewer: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.md, marginHorizontal: -space.sm, paddingHorizontal: space.sm, paddingVertical: space.sm, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: withAlpha(t.textPrimary, 0.05), overflow: "hidden" },
	dim: { opacity: stateOpacity.disabled },
	footer: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: space.sm },
});
