import { useCallback, useContext, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { AgentLogo } from "../AgentLogo";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, space, type } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import { CARD_WIDTH, CardAction, type Resolve } from "./OrchestratorQuestionCard";
import { ReplyBubble } from "./ReplyBubbles";
import { answerReviewOnce, forgetStartedReviews, pendingReviewAnswer, reviewAnswer, ReviewQuestionContext, startedReviewer, startOfferedReviews, type OfferedReviewer, type PendingReviewAnswer, type ReviewOffer } from "./reviewQuestion";
import type { ConversationActivity } from "./types";
import { agentName } from "./useChatModelWheel";

/** Whether to review the pull requests that are ready, on the reviewer the project uses. */
export function ReviewQuestionCard({ activity, offer, onResolve }: { activity: ConversationActivity; offer: ReviewOffer; onResolve: Resolve }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const actions = useContext(ReviewQuestionContext);
	const requestId = activity.requestId ?? "";
	const [reviewer, setReviewer] = useState<OfferedReviewer | undefined>(() => startedReviewer(requestId));
	const [sending, setSending] = useState(() => pendingReviewAnswer(requestId)?.choice);
	const [error, setError] = useState<string>();
	const [unread, setUnread] = useState(false);
	useEffect(() => {
		if (reviewer || !actions || unread) return;
		let current = true;
		actions.reviewerFor(offer).then((found) => { if (current) setReviewer(found); }, (cause) => {
			if (!current) return;
			setError(userFacingError(cause, "The reviewer could not be loaded."));
			setUnread(true);
		});
		return () => { current = false; };
	}, [actions, offer, reviewer, unread]);
	const readAgain = () => {
		setError(undefined);
		setUnread(false);
	};
	const name = reviewer ? agentName(reviewer.harness) : "";
	// Stays sending once sent: the answered question takes this card's place.
	const follow = useCallback(({ choice, done }: PendingReviewAnswer) => {
		setSending(choice);
		setError(undefined);
		done.catch((cause) => {
			setReviewer((current) => startedReviewer(requestId) ?? current);
			setError(userFacingError(cause, "The answer could not be sent."));
			setSending(undefined);
		});
	}, [requestId]);
	useEffect(() => {
		const pending = pendingReviewAnswer(requestId);
		if (pending) follow(pending);
	}, [follow, requestId]);
	const answer = (yes: boolean) => {
		if (yes && (!reviewer || !actions)) return;
		follow(answerReviewOnce(requestId, yes ? "yes" : "no", async () => {
			try {
				if (yes) await startOfferedReviews(requestId, offer, reviewer!, actions!, (cause) => userFacingError(cause, "The review could not be started."));
				await onResolve(requestId, "accept", reviewAnswer(requestId, offer, name));
				forgetStartedReviews(requestId);
				haptics.success();
			} catch (cause) {
				haptics.error();
				throw cause;
			}
		}));
	};
	const several = offer.prs.length > 1;
	return (
		<ReplyBubble fills widest={CARD_WIDTH}>
			<View testID="review-question" style={styles.card}>
				<ChatMarkdown text={several ? "Want these reviewed before you merge?" : activity.detail?.message ?? activity.summary} streaming={false} />
				<View style={styles.prs}>
					{offer.prs.map((pr) => (
						<View key={pr.url} accessible accessibilityLabel={`Pull request ${pr.number}, ${pr.title ?? ""}`} style={styles.pr}>
							<Feather name="git-pull-request" size={iconSize.sm} color={pr.draft ? t.textTertiary : t.green} />
							<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.body} style={styles.title}>{pr.title || `#${pr.number}`}</Text>
							{pr.title ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.number}>#{pr.number}</Text> : null}
						</View>
					))}
				</View>
				{error ? <Text accessibilityRole="alert" maxFontSizeMultiplier={fontScaleCap.body} style={styles.error}>{error}</Text> : null}
				<View style={styles.footer}>
					<View style={styles.reviewer}>
						{reviewer ? <>
							<AgentLogo harness={reviewer.harness} size={iconSize.sm} />
							<Text numberOfLines={1} maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.number}>{name}</Text>
						</> : null}
					</View>
					<CardAction label="No review" disabled={Boolean(sending)} sending={sending === "no"} onPress={() => answer(false)} />
					{unread && !reviewer ? <CardAction label="Try again" primary disabled={Boolean(sending) || !actions} onPress={readAgain} /> : <CardAction label={several ? `Review all ${offer.prs.length}` : "Review"} primary disabled={Boolean(sending) || !reviewer || !actions} sending={sending === "yes"} onPress={() => answer(true)} />}
				</View>
			</View>
		</ReplyBubble>
	);
}

const makeStyles = (t: Theme) => StyleSheet.create({
	card: { gap: space.md },
	prs: { gap: space.sm },
	pr: { flexDirection: "row", alignItems: "center", gap: space.sm },
	title: { flexShrink: 1, fontFamily: "DMSans_500Medium", color: t.textPrimary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight },
	number: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
	footer: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: space.sm },
	reviewer: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.xs },
});
