// An orchestrator's question in its conversation, one at a time, and the record it leaves (the desktop's BotQuestionCard).
import { createContext, Fragment, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, TextInput, View, type ViewInstance } from "react-native";
import { withAlpha } from "../../../shared/theme/color";
import { AppSymbol } from "../AppSymbol";
import { userFacingError } from "../connectionError";
import { haptics } from "../haptics";
import { Feather } from "../icons";
import { usePressFeedback } from "../pressFeedback";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import { ChatMarkdown } from "./ChatMarkdown";
import { RevealFocusedField } from "./fieldReveal";
import { answeredInSlackLabel } from "./orchestratorChat";
import { useOrchestratorChat } from "./orchestratorChatContext";
import {
	answersTo, anyAnswered, askedAndAnswered, cardQuestions, forgetQuestionDraft, givenAnswers, isBlank, keepQuestionDraft, plainOption, questionDraft, questionEnding, withAnswer, withWritten,
	type CardQuestion, type InputAnswers,
} from "./orchestratorQuestion";
import { ReplyBubble } from "./ReplyBubbles";
import { SettledQuestion } from "./SettledQuestion";
import { toggleInputValue } from "./elicitationModel";
import type { ConversationActivity, InputResponse } from "./types";

type Resolve = (requestId: string, action: InputResponse["action"], content?: InputAnswers) => Promise<void>;

/** The open question the conversation asks itself; every other request takes the message box's place. */
export const OrchestratorQuestionContext = createContext<{ id: string; harness: string; onResolve: Resolve } | undefined>(undefined);

export function OrchestratorQuestionCard({ activity, harness, onResolve }: { activity: ConversationActivity; harness: string; onResolve: Resolve }) {
	const styles = useThemedStyles(makeStyles);
	const questions = useMemo(() => cardQuestions(activity, harness) ?? [], [activity, harness]);
	const [saved] = useState(() => questionDraft(activity.id));
	const [answers, setAnswers] = useState<InputAnswers>(saved?.answers ?? {});
	const [step, setStep] = useState(Math.min(saved?.step ?? 0, Math.max(questions.length - 1, 0)));
	const question = questions[step];
	// Undefined while "Something else" is a row; its text once it is a field.
	const [written, setWritten] = useState(saved?.written);
	const [sending, setSending] = useState(false);
	const [error, setError] = useState<string>();
	useEffect(() => keepQuestionDraft(activity.id, { answers, step, written }), [activity.id, answers, step, written]);
	if (!question) return null;

	const send = async (action: InputResponse["action"], content?: InputAnswers, typed?: string) => {
		setSending(true);
		setError(undefined);
		try {
			// Stays sending once sent: the answered card takes this one's place.
			await onResolve(activity.requestId ?? "", action, content);
			forgetQuestionDraft(activity.id);
			haptics.success();
		} catch (cause) {
			setError(userFacingError(cause, "The answer could not be sent."));
			if (typed?.trim()) setWritten(typed);
			setSending(false);
			haptics.error();
		}
	};
	const problem = error ? <Text accessibilityRole="alert" maxFontSizeMultiplier={fontScaleCap.body} style={styles.error}>{error}</Text> : null;

	const show = (next: number, from: InputAnswers) => {
		const other = questions[next]?.other;
		const text = other ? from[other.name] : undefined;
		setWritten(typeof text === "string" ? text : undefined);
		setStep(next);
	};
	const answer = (next: InputAnswers, typed?: string) => {
		setAnswers(next);
		if (step < questions.length - 1) {
			haptics.select();
			show(step + 1, next);
		} else if (anyAnswered(questions, next)) void send("accept", next, typed);
		else void send("decline", undefined, typed);
	};
	const back = () => {
		const kept = withWritten(answers, question, written);
		setError(undefined);
		setAnswers(kept);
		show(step - 1, kept);
	};
	const chosen = withWritten(answers, question, written)[question.name];
	const picked = (value: string) => question.multi ? Array.isArray(chosen) && chosen.includes(value) : chosen === value;
	const pick = (value: string) => {
		if (!question.multi) {
			setWritten(undefined);
			return answer(withAnswer(answers, question, question.name, value), written);
		}
		haptics.select();
		setAnswers({ ...answers, [question.name]: toggleInputValue(Array.isArray(chosen) ? chosen : [], value) });
	};
	const sendWritten = () => {
		if (!sending && written?.trim()) answer(withWritten(answers, question, written));
	};

	return (
		<ReplyBubble fills widest={CARD_WIDTH}>
			<View testID="orchestrator-question" style={styles.card}>
				<View style={styles.asked}>
					<ChatMarkdown text={question.asked.title} streaming={false} />
					{question.asked.context ? <ChatMarkdown quiet text={question.asked.context} streaming={false} /> : null}
				</View>
				<View accessibilityRole={question.multi ? undefined : "radiogroup"} style={styles.options}>
					{question.options.map((option) => (
						<OptionRow key={option.value} label={option.label} detail={option.description} multi={question.multi} picked={picked(option.value)} disabled={sending} sending={sending && !question.multi && picked(option.value)} onPress={() => pick(option.value)} />
					))}
					{question.other ? <OtherAnswer key={question.name} label={question.other.label} text={written} maxLength={question.other.maxLength} disabled={sending} sending={sending && !question.multi && Boolean(written?.trim())} onChange={setWritten} onSend={sendWritten} /> : null}
				</View>
				{problem}
				<CardFooter total={questions.length} at={step}>
					{step > 0 ? <CardAction label="Back" disabled={sending} onPress={back} /> : null}
					{/* A required question can't be left blank, so its Skip dismisses the whole request. */}
					<CardAction label="Skip" disabled={sending} onPress={() => question.required ? void send("cancel") : answer(withAnswer(answers, question))} />
					{question.multi ? <CardAction label="Continue" primary disabled={sending || (isBlank(chosen) && !written?.trim())} sending={sending} onPress={() => answer(withWritten(answers, question, written))} /> : null}
				</CardFooter>
			</View>
		</ReplyBubble>
	);
}

/** A question that is no longer open: what was picked, or how it ended. */
export function OrchestratorQuestionRecord({ activity, harness }: { activity: ConversationActivity; harness?: string }) {
	const styles = useThemedStyles(makeStyles);
	const { tint } = useOrchestratorChat();
	const questions = useMemo(() => cardQuestions(activity, harness, "show"), [activity, harness]);
	const answers = givenAnswers(activity);
	const slackLabel = answeredInSlackLabel(activity);
	const answeredFrom = slackLabel ? <Text style={[styles.answeredFrom, styles.muted]}>{slackLabel}</Text> : null;
	if (questions) return <View><AnsweredQuestions questions={questions} answers={answers} ending={questionEnding(activity)} />{answeredFrom}</View>;
	const said = askedAndAnswered(activity, harness);
	const labelled = Object.keys(activity.detail?.schema?.properties ?? {}).length > 1;
	return (
		<View style={styles.said}>
			{said.map(({ key, asked, answered }, index) => (
				<Fragment key={key}>
					<ReplyBubble><ChatMarkdown text={asked} streaming={false} fitsText /></ReplyBubble>
					{answered.length ? <View style={[styles.reply, tint ? { backgroundColor: tint } : undefined]}><Text selectable style={[styles.label, tint ? styles.onTint : undefined]}>{answered.map(({ label, text }) => labelled && label ? `${label}: ${text}` : text).join("\n")}</Text></View>
						: index === said.length - 1 ? <ReplyBubble><Text style={[styles.label, styles.muted]}>{questionEnding(activity)}</Text></ReplyBubble> : null}
				</Fragment>
			))}
			{answeredFrom}
		</View>
	);
}

function AnsweredQuestions({ questions, answers, ending }: {
	questions: CardQuestion[];
	/** What was answered; absent when the request ended without an answer. */
	answers?: InputAnswers;
	ending?: string;
}) {
	const styles = useThemedStyles(makeStyles);
	const [at, setAt] = useState(0);
	const shown = answers ? questions : questions.slice(0, 1);
	const question = shown[Math.min(at, shown.length - 1)];
	if (!question) return null;
	const { picked, written } = answersTo(question, answers);
	const left = !picked.length && !written.length ? (answers ? "Skipped" : ending) : undefined;
	return (
		<ReplyBubble fills widest={CARD_WIDTH}>
			<View testID="orchestrator-question-answered" style={styles.card}>
				<SettledQuestion key={question.name} asked={question.asked} />
				{left ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.label, styles.muted]}>{left}</Text> : (
					<View style={styles.options}>
						{question.options.map((option) => <OptionRow key={option.value} label={plainOption(option.label)} multi={question.multi} picked={picked.includes(option.value)} />)}
						{written.map((text, index) => <OptionRow key={`written-${index}`} label={text} multi={question.multi} picked />)}
					</View>
				)}
				{shown.length > 1 ? (
					<CardFooter total={shown.length} at={at}>
						<CardAction label="Back" disabled={at === 0} onPress={() => setAt(at - 1)} />
						<CardAction label="Next" disabled={at >= shown.length - 1} onPress={() => setAt(at + 1)} />
					</CardFooter>
				) : null}
			</View>
		</ReplyBubble>
	);
}

/** One option. Without `onPress` it is a line of the record. */
function OptionRow({ label, detail, multi, picked, disabled = false, sending = false, onPress }: { label: string; detail?: string; multi: boolean; picked: boolean; disabled?: boolean; sending?: boolean; onPress?(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { tint } = useOrchestratorChat();
	const feedback = usePressFeedback("button");
	const fill = picked ? { backgroundColor: withAlpha(tint ?? t.accent, 0.26) } : undefined;
	const content = <>
		{multi ? <View style={[styles.box, picked && styles.boxOn]}>{picked ? <Feather name="check" size={iconSize.xs} color={t.onAccent} /> : null}</View> : null}
		<View style={styles.optionText}>
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.label, !onPress && !picked && styles.muted]}>{label}</Text>
			{detail ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.detail}>{detail}</Text> : null}
		</View>
		{sending ? <Spinner size={iconSize.md} color={t.textSecondary} /> : null}
	</>;
	if (!onPress) return <View accessible accessibilityLabel={picked ? `${label}, picked` : label} style={[styles.option, fill]}>{content}</View>;
	return (
		<Pressable
			accessibilityRole={multi ? "checkbox" : "radio"}
			accessibilityLabel={label}
			accessibilityHint={detail}
			accessibilityState={{ checked: picked, disabled, busy: sending }}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.option, fill, pressed && feedback.pressed, disabled && !picked && styles.dim]}
		>
			{content}
		</Pressable>
	);
}

/** "Something else": a quiet row that turns into a field. */
function OtherAnswer({ label, text, maxLength, disabled, sending, onChange, onSend }: { label: string; text?: string; maxLength?: number; disabled: boolean; sending: boolean; onChange(text: string | undefined): void; onSend(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	const reveal = useContext(RevealFocusedField);
	const field = useRef<ViewInstance>(null);
	// Only a tap on the row raises the keyboard, not text that came back with the card.
	const [tapped, setTapped] = useState(false);
	if (text === undefined) {
		return (
			<Pressable
				accessibilityRole="button"
				accessibilityLabel={label}
				disabled={disabled}
				android_ripple={feedback.android_ripple}
				onPress={() => { setTapped(true); onChange(""); }}
				style={({ pressed }) => [styles.option, pressed && feedback.pressed, disabled && styles.dim]}
			>
				<Text maxFontSizeMultiplier={fontScaleCap.body} style={[styles.label, styles.muted]}>{label}</Text>
			</Pressable>
		);
	}
	const ready = !disabled && Boolean(text.trim());
	return (
		<View ref={field} collapsable={false} style={[styles.option, styles.field]}>
			<TextInput
				testID="orchestrator-question-other"
				accessibilityLabel={label}
				autoFocus={tapped}
				editable={!disabled}
				value={text}
				onChangeText={onChange}
				onFocus={reveal ? () => reveal(field.current) : undefined}
				onBlur={() => { if (!text) onChange(undefined); }}
				placeholder={label}
				placeholderTextColor={t.textTertiary}
				{...textSelectionColors(t)}
				maxLength={maxLength}
				returnKeyType="send"
				submitBehavior="submit"
				onSubmitEditing={onSend}
				maxFontSizeMultiplier={fontScaleCap.body}
				style={styles.input}
			/>
			<Pressable
				accessibilityRole="button"
				accessibilityLabel="Send answer"
				accessibilityState={{ disabled: !ready, busy: sending }}
				disabled={!ready}
				onPress={onSend}
				style={({ pressed }) => [styles.send, pressed && feedback.pressed]}
			>
				<View style={[styles.sendDisc, !ready && !sending && styles.dim]}>{sending ? <Spinner size={iconSize.sm} color={t.onAccent} /> : <AppSymbol name="send" size={iconSize.sm} color={t.onAccent} />}</View>
			</Pressable>
		</View>
	);
}

function CardFooter({ total, at, children }: { total: number; at: number; children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	return (
		<View style={styles.footer}>
			{total > 1 ? (
				<View accessible accessibilityLabel={`${at + 1} of ${total}`} style={styles.dots}>
					{Array.from({ length: total }, (_, index) => <View key={index} style={[styles.dot, index === at && styles.dotOn]} />)}
				</View>
			) : null}
			<View style={styles.actions}>{children}</View>
		</View>
	);
}

function CardAction({ label, primary = false, disabled, sending = false, onPress }: { label: string; primary?: boolean; disabled: boolean; sending?: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button", { tone: primary ? "onAccent" : "neutral" });
	const ink = primary ? t.onAccent : t.textPrimary;
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ disabled, busy: sending }}
			disabled={disabled}
			hitSlop={ACTION_SLOP}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.action, primary && styles.actionPrimary, pressed && feedback.pressed, disabled && !sending && styles.dim]}
		>
			{sending ? <Spinner size={iconSize.sm} color={ink} /> : <Text maxFontSizeMultiplier={fontScaleCap.chrome} style={[styles.actionText, { color: ink }]}>{label}</Text>}
		</Pressable>
	);
}

/** Past this the options read as bars, not choices (the desktop's cap). */
const CARD_WIDTH = 560;
const ACTION_HEIGHT = 36;
const ACTION_SLOP = { top: (touchTarget - ACTION_HEIGHT) / 2, bottom: (touchTarget - ACTION_HEIGHT) / 2 };
const SEND_DISC = touchTarget - space.xs * 2;

const makeStyles = (t: Theme) => {
	const line = { fontFamily: "DMSans_400Regular", color: t.textPrimary, fontSize: type.callout.fontSize, lineHeight: type.callout.lineHeight } as const;
	return StyleSheet.create({
		card: { gap: space.md },
		asked: { gap: space.xs },
		options: { gap: space.xs, marginHorizontal: -space.sm },
		option: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: withAlpha(t.textPrimary, 0.05), overflow: "hidden" },
		optionText: { flex: 1, minWidth: 0, gap: space.hair },
		label: line,
		detail: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		muted: { color: t.textTertiary },
		box: { width: iconSize.md, height: iconSize.md, borderRadius: radius.xs, borderWidth: 1.5, borderColor: t.borderStrong, alignItems: "center", justifyContent: "center" },
		boxOn: { borderColor: t.accent, backgroundColor: t.accent },
		field: { paddingVertical: 0, paddingRight: 0 },
		input: { fontFamily: "DMSans_400Regular", flex: 1, minWidth: 0, minHeight: touchTarget, color: t.textPrimary, fontSize: type.callout.fontSize, paddingVertical: Platform.OS === "android" ? 0 : space.sm, paddingHorizontal: 0 },
		send: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
		sendDisc: { width: SEND_DISC, height: SEND_DISC, borderRadius: radius.md - space.xs, borderCurve: "continuous", alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
		error: { fontFamily: "DMSans_400Regular", color: t.red, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		footer: { flexDirection: "row", alignItems: "center", gap: space.md },
		dots: { flexDirection: "row", alignItems: "center", gap: space.xs },
		dot: { width: 6, height: 6, borderRadius: radius.pill, backgroundColor: t.borderStrong },
		dotOn: { backgroundColor: t.textSecondary },
		actions: { flex: 1, flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm },
		action: { minHeight: ACTION_HEIGHT, minWidth: 64, alignItems: "center", justifyContent: "center", paddingHorizontal: space.lg, borderRadius: radius.pill, backgroundColor: withAlpha(t.textPrimary, 0.08), overflow: "hidden" },
		actionPrimary: { backgroundColor: t.accent },
		actionText: { fontFamily: "DMSans_600SemiBold", fontSize: type.footnote.fontSize, fontWeight: "600" },
		dim: { opacity: stateOpacity.disabled },
		answeredFrom: { fontFamily: "DMSans_400Regular", fontSize: type.footnote.fontSize, paddingHorizontal: space.xs, paddingTop: space.xxs },
		said: { gap: space.sm },
		reply: { alignSelf: "flex-end", maxWidth: "88%", borderRadius: radius.xl, borderCurve: "continuous", paddingHorizontal: space.lg, paddingVertical: space.md, backgroundColor: t.bgElevatedHover },
		onTint: { color: "#ffffff" },
	});
};
