import { useEffect, useState, type ReactNode } from "react";
import { Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { Directions, Gesture, GestureDetector } from "react-native-gesture-handler";
import type { SharedValue } from "react-native-reanimated";

import { AppSymbol } from "../AppSymbol";
import { userFacingError } from "../connectionError";
import { rowDividerWidth } from "../divider";
import { haptics } from "../haptics";
import { usePressFeedback } from "../pressFeedback";
import { Spinner } from "../Spinner";
import { textSelectionColors } from "../textSelection";
import { withAlpha } from "../../../shared/theme/color";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { fontScaleCap, iconSize, radius, space, stateOpacity, touchTarget, type } from "../tokens";
import type { CardGlide } from "./cardGlide";
import { composerGlassSupported } from "./composer-glass";
import { COMPOSER_DISC, stopDiscFill } from "./composerStyles";
import { ElicitationInputField } from "./ElicitationInputField";
import { initialInputValue, inputProblem, toggleInputValue, validateInput } from "./elicitationModel";
import { CardButton, ChoiceMark } from "./request-card-controls";
import { cardButtonFits, CHOICE_MARK, useCardFontScale } from "./requestCardMetrics";
import { RequestCardFrame } from "./RequestCardFrame";
import { approvalLayout, type RequestDockModel, type RequestDockOption, type RequestDockPage } from "./requestDockModel";

/** The arrow that points back up the timeline, to the card that owns the request. */
const towardCard = { ios: "arrow.up", android: "arrow_upward" } as const;
const ANDROID = Platform.OS === "android";

/** Answers begun on each request, by its sequence and field: a newer question can take a card's place half-answered. */
export type UnfinishedAnswers = Map<string, unknown>;

type RequestCardProps = {
	model: RequestDockModel;
	unfinished: UnfinishedAnswers;
	growth?: SharedValue<number>;
	glide?: CardGlide;
	onDecide(requestId: string, decisionId: string): Promise<void>;
	onResolveInput(requestId: string, action: "accept" | "decline" | "cancel", content?: Record<string, unknown>): Promise<void>;
	onShow(sequence: number): void;
	onDismiss(): void;
};

/**
 * The pending request, standing in for the composer.
 *
 * A blocking question is the next thing you have to do, so it takes the place
 * you were going to type in rather than sitting above it as a pointer to a card
 * somewhere up the timeline. The inline cards stay in the timeline as the
 * record, and anything this card cannot express honestly is handed back to them.
 */
export function RequestCard(props: RequestCardProps) {
	const { model } = props;
	if (!model.pages.length) return null;
	if (!model.canAnswerInline) return <DeferredRequest {...props} />;
	if (model.kind === "approval") return <ApprovalRequest {...props} />;
	if (model.url) return <LinkRequest {...props} />;
	if (model.fields) return <FormRequest {...props} />;
	return <QuestionRequest {...props} />;
}

export function useAnswer(modelBusy: boolean) {
	const [sending, setSending] = useState<string>();
	const [error, setError] = useState<string>();
	const run = (id: string, work: Promise<void>) => {
		setSending(id);
		setError(undefined);
		work
			.then(() => haptics.success())
			.catch((cause) => {
				setError(userFacingError(cause));
				haptics.error();
			})
			.finally(() => setSending(undefined));
	};
	const refuse = (message: string) => {
		setError(message);
		haptics.error();
	};
	return { busy: modelBusy || sending !== undefined, sending, error, setError, run, refuse };
}

function useUnfinished<T>(unfinished: UnfinishedAnswers, key: string, initial: () => T) {
	const [value, setValue] = useState<T>(() => unfinished.has(key) ? unfinished.get(key) as T : initial());
	useEffect(() => { unfinished.set(key, value); }, [unfinished, key, value]);
	return [value, setValue] as const;
}

function QuestionRequest({ model, unfinished, growth, glide, onResolveInput, onDismiss }: RequestCardProps) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const iconFeedback = usePressFeedback("icon");
	const [page, setPage] = useUnfinished(unfinished, `${model.sequence}:page`, () => 0);
	const [forward, setForward] = useState(true);
	const [values, setValues] = useUnfinished<Record<string, unknown>>(unfinished, `${model.sequence}:values`, () => ({}));
	const [drafts, setDrafts] = useUnfinished<Record<string, string>>(unfinished, `${model.sequence}:drafts`, () => ({}));
	const { busy, sending, error, setError, run, refuse } = useAnswer(model.busy);

	const total = model.pages.length;
	const current = model.pages[page];
	const atEnd = page >= total - 1;
	const draft = current.freeText ? drafts[current.freeText.name] ?? "" : "";

	const goTo = (next: number) => {
		if (next < 0 || next >= total || next === page) return;
		setForward(next > page);
		setError(undefined);
		setPage(next);
	};
	const step = (next: number) => {
		if (busy || next < 0 || next >= total) return;
		haptics.select();
		goTo(next);
	};
	const swipe = Gesture.Race(
		Gesture.Fling().direction(Directions.RIGHT).onEnd(() => step(page - 1)).runOnJS(true),
		Gesture.Fling().direction(Directions.LEFT).onEnd(() => step(page + 1)).runOnJS(true),
	);

	const submit = (nextValues: Record<string, unknown>, nextDrafts: Record<string, string>) => {
		const content = { ...nextValues };
		for (const each of model.pages) {
			const typed = typedAnswer(each, nextDrafts);
			if (each.freeText && typed !== undefined) content[each.freeText.name] = typed;
		}
		const missing = model.pages.findIndex((each) => each.required && !isAnswered(each, nextValues, nextDrafts));
		if (missing >= 0) {
			goTo(missing);
			refuse("This question needs an answer.");
			return;
		}
		for (const [index, { freeText }] of model.pages.entries()) {
			const problem = freeText && validateInput(freeText.property, content[freeText.name]);
			if (!problem) continue;
			goTo(index);
			refuse(`Your answer ${problem}.`);
			return;
		}
		run("answer", onResolveInput(model.requestId ?? "", "accept", content));
	};
	const advance = (nextValues: Record<string, unknown>, nextDrafts: Record<string, string>) => {
		if (atEnd) submit(nextValues, nextDrafts);
		else goTo(page + 1);
	};

	const choose = (value: string) => {
		const name = current.propertyName;
		if (busy || !name) return;
		setError(undefined);
		if (current.multi) {
			const chosen = values[name];
			setValues({ ...values, [name]: toggleInputValue(Array.isArray(chosen) ? chosen : [], value) });
			haptics.select();
			return;
		}
		const nextValues = { ...values, [name]: value };
		const nextDrafts = current.freeText ? without(drafts, current.freeText.name) : drafts;
		setValues(nextValues);
		setDrafts(nextDrafts);
		if (!atEnd) haptics.select();
		advance(nextValues, nextDrafts);
	};
	const typeAnswer = (text: string) => {
		if (!current.freeText) return;
		setError(undefined);
		setDrafts({ ...drafts, [current.freeText.name]: text });
		if (text.trim() && !current.multi && current.propertyName && current.propertyName in values) setValues(without(values, current.propertyName));
	};
	const skip = () => {
		const nextValues = current.propertyName ? without(values, current.propertyName) : values;
		const nextDrafts = current.freeText ? without(drafts, current.freeText.name) : drafts;
		setValues(nextValues);
		setDrafts(nextDrafts);
		advance(nextValues, nextDrafts);
	};

	const answered = isAnswered(current, values, drafts);
	const canAdvance = answered && !busy;
	const sendLabel = atEnd ? (total > 1 || current.multi ? "Send answers" : "Send answer") : "Continue";
	const next = () => { if (canAdvance) advance(values, drafts); };

	const pager = total > 1 ? <View style={styles.pager}>
		<Pressable
			accessibilityRole="button"
			accessibilityLabel="Previous question"
			accessibilityState={{ disabled: page === 0 }}
			disabled={page === 0}
			android_ripple={iconFeedback.android_ripple}
			onPress={() => step(page - 1)}
			style={({ pressed }) => [styles.iconButton, pressed && iconFeedback.pressed]}
		>
			<AppSymbol name="chevronBackward" size={iconSize.md} color={page === 0 ? t.textFaint : t.textSecondary} />
		</Pressable>
		<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.pagerText}>{page + 1} of {total}</Text>
		<Pressable
			accessibilityRole="button"
			accessibilityLabel="Next question"
			accessibilityState={{ disabled: atEnd }}
			disabled={atEnd}
			android_ripple={iconFeedback.android_ripple}
			onPress={() => step(page + 1)}
			style={({ pressed }) => [styles.iconButton, pressed && iconFeedback.pressed]}
		>
			<AppSymbol name="chevronForward" size={iconSize.md} color={atEnd ? t.textFaint : t.textSecondary} />
		</Pressable>
	</View> : undefined;

	const footer = current.freeText ? <View style={styles.field}>
		<TextInput
			accessibilityLabel={current.freeText.placeholder}
			editable={!busy}
			value={draft}
			onChangeText={typeAnswer}
			placeholder={current.freeText.placeholder}
			placeholderTextColor={t.textTertiary}
			{...textSelectionColors(t)}
			keyboardType={current.freeText.numeric ? "number-pad" : "default"}
			maxLength={current.freeText.maxLength}
			returnKeyType={atEnd ? "send" : "next"}
			submitBehavior="submit"
			onSubmitEditing={next}
			maxFontSizeMultiplier={fontScaleCap.body}
			style={styles.fieldInput}
		/>
		<SendButton label={sendLabel} icon={atEnd ? "send" : "next"} disabled={!canAdvance} sending={sending !== undefined} onPress={next} />
	</View> : current.multi ? <View style={styles.buttons}>
		<CardButton label={sendLabel} primary disabled={!canAdvance} sending={sending !== undefined} onPress={next} />
	</View> : undefined;

	return (
		<GestureDetector gesture={swipe}>
			<View collapsable={false}>
				<RequestCardFrame
					eyebrow={model.title}
					title={current.question}
					context={current.context}
					pager={pager}
					trailing={current.required ? <CloseButton onPress={onDismiss} /> : <SkipButton label="Skip this question" disabled={busy} onPress={skip} />}
					page={page}
					forward={forward}
					growth={growth}
					glide={glide}
					error={error}
					footer={footer}
				>
					{current.options.length ? <View accessibilityRole={current.multi ? undefined : "radiogroup"}>
						{current.options.map((option, index) => {
							const chosen = current.propertyName ? values[current.propertyName] : undefined;
							const selected = current.multi ? Array.isArray(chosen) && chosen.includes(option.id) : chosen === option.id;
							return <Choice
								key={option.id}
								option={option}
								multi={current.multi}
								selected={selected}
								divided={index > 0}
								busy={busy}
								sending={selected && !current.multi && sending !== undefined}
								onPress={() => choose(option.id)}
							/>;
						})}
					</View> : null}
				</RequestCardFrame>
			</View>
		</GestureDetector>
	);
}

function ApprovalRequest({ model, growth, glide, onDecide, onDismiss }: RequestCardProps) {
	const styles = useThemedStyles(makeStyles);
	const { busy, sending, error, run } = useAnswer(model.busy);
	const { rows, deny, allow } = approvalLayout(model.pages[0].options);
	const scale = useCardFontScale();
	const cutShort = model.pages[0].options.filter((option) => !cardButtonFits(option.label, scale));
	const paired = [deny, allow].every((option) => (option?.label.length ?? 0) <= PAIR_LABEL_LENGTH);
	const button = (option: RequestDockOption, primary = false) => <CardButton
		key={option.id}
		label={option.label}
		primary={primary}
		disabled={busy}
		sending={sending === option.id}
		onPress={() => run(option.id, onDecide(model.requestId ?? "", option.id))}
	/>;
	return (
		<RequestCardFrame
			eyebrow={model.title}
			title={model.pages[0].question}
			trailing={<CloseButton onPress={onDismiss} />}
			growth={growth}
			glide={glide}
			error={error}
			footer={<View style={styles.buttons}>
				{rows.map((option) => button(option))}
				{deny && allow && !paired ? <>{button(allow, true)}{button(deny)}</> : null}
				{deny && allow && paired ? <View style={styles.pair}>
					<View style={styles.half}>{button(deny)}</View>
					<View style={styles.half}>{button(allow, true)}</View>
				</View> : null}
			</View>}
		>
			{model.reason || model.command || cutShort.length ? <>
				<ApprovalSubject model={model} />
				{cutShort.map((option) => <Text key={option.id} selectable maxFontSizeMultiplier={fontScaleCap.body} style={styles.reason}>{option.label}</Text>)}
			</> : null}
		</RequestCardFrame>
	);
}

function ApprovalSubject({ model }: { model: RequestDockModel }) {
	const styles = useThemedStyles(makeStyles);
	return <>
		{model.reason ? <Text selectable maxFontSizeMultiplier={fontScaleCap.body} style={styles.reason}>{model.reason}</Text> : null}
		{model.command ? <CodeBlock>{model.command}</CodeBlock> : null}
	</>;
}

function LinkRequest({ model, growth, glide, onResolveInput, onDismiss }: RequestCardProps) {
	const styles = useThemedStyles(makeStyles);
	const { busy, sending, error, run } = useAnswer(model.busy);
	const url = model.url ?? "";
	const open = () => run("accept", Linking.openURL(url).then(
		() => onResolveInput(model.requestId ?? "", "accept"),
		() => { throw new Error("This link could not be opened on this device."); },
	));
	return (
		<RequestCardFrame
			eyebrow={model.title}
			title={model.pages[0].question}
			trailing={<CloseButton onPress={onDismiss} />}
			growth={growth}
			glide={glide}
			error={error}
			footer={<View style={styles.buttons}>
				<View style={styles.pair}>
					<View style={styles.half}><CardButton label="Decline" disabled={busy} sending={sending === "decline"} onPress={() => run("decline", onResolveInput(model.requestId ?? "", "decline"))} /></View>
					<View style={styles.half}><CardButton label="Open link" primary disabled={busy} sending={sending === "accept"} onPress={open} /></View>
				</View>
			</View>}
		>
			<CodeBlock>{url}</CodeBlock>
		</RequestCardFrame>
	);
}

function FormRequest({ model, unfinished, growth, glide, onResolveInput, onDismiss }: RequestCardProps) {
	const styles = useThemedStyles(makeStyles);
	const fields = model.fields ?? [];
	const [values, setValues] = useUnfinished<Record<string, unknown>>(unfinished, `${model.sequence}:values`, () => Object.fromEntries(fields.map(({ name, property }) => [name, initialInputValue(property)])));
	const { busy, sending, error, setError, run, refuse } = useAnswer(model.busy);
	const send = () => {
		const problem = inputProblem(fields.map(({ name, property }) => [name, property]), fields.flatMap(({ name, required }) => required ? [name] : []), values);
		if (problem) refuse(problem);
		else run("accept", onResolveInput(model.requestId ?? "", "accept", values));
	};
	return (
		<RequestCardFrame
			eyebrow={model.title}
			title={model.pages[0].question}
			trailing={<View style={styles.trailing}>
				<SkipButton label="Skip this request" disabled={busy} onPress={() => run("decline", onResolveInput(model.requestId ?? "", "decline"))} />
				<CloseButton onPress={onDismiss} />
			</View>}
			growth={growth}
			glide={glide}
			error={error}
			footer={<View style={styles.buttons}>
				<CardButton label="Send" primary disabled={busy} sending={sending === "accept"} onPress={send} />
			</View>}
		>
			<View style={styles.form}>
				{fields.map(({ name, property, required }) => <ElicitationInputField
					key={name}
					name={name}
					property={property}
					required={required}
					value={values[name]}
					onChange={(value) => {
						setError(undefined);
						setValues((old) => ({ ...old, [name]: value }));
					}}
				/>)}
			</View>
		</RequestCardFrame>
	);
}

function DeferredRequest({ model, growth, glide, onShow, onDismiss }: RequestCardProps) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	return (
		<RequestCardFrame
			eyebrow={model.title}
			title={model.pages[0].question || model.title}
			trailing={<CloseButton onPress={onDismiss} />}
			growth={growth}
			glide={glide}
			footer={<Pressable
				accessibilityRole="button"
				accessibilityLabel="Open the full request"
				android_ripple={feedback.android_ripple}
				onPress={() => onShow(model.sequence)}
				style={({ pressed }) => [styles.openForm, pressed && feedback.pressed]}
			>
				<AppSymbol name={towardCard} size={iconSize.sm} color={t.accent} />
				<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.openFormText}>Open the full request</Text>
			</Pressable>}
		>
			{model.reason || model.command ? <ApprovalSubject model={model} /> : null}
		</RequestCardFrame>
	);
}

function typedAnswer(page: RequestDockPage, drafts: Record<string, string>): string | number | undefined {
	const typed = page.freeText ? drafts[page.freeText.name]?.trim() : undefined;
	if (!typed) return undefined;
	if (!page.freeText?.numeric) return typed;
	const number = Number(typed);
	return Number.isFinite(number) ? number : undefined;
}

function isAnswered(page: RequestDockPage, values: Record<string, unknown>, drafts: Record<string, string>): boolean {
	if (typedAnswer(page, drafts) !== undefined) return true;
	const value = page.propertyName ? values[page.propertyName] : undefined;
	return Array.isArray(value) ? value.length > 0 : value !== undefined;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
	const { [key]: _dropped, ...rest } = record;
	return rest;
}

function Choice({ option, multi, selected, divided, busy, sending, onPress }: { option: RequestDockOption; multi: boolean; selected: boolean; divided: boolean; busy: boolean; sending: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("row");
	const lineScale = useCardFontScale();
	return (
		<Pressable
			accessibilityRole={multi ? "checkbox" : "radio"}
			accessibilityLabel={option.label}
			accessibilityHint={option.description}
			accessibilityState={{ disabled: busy, checked: selected }}
			disabled={busy}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.option, pressed && !ANDROID && styles.optionPressed, busy && !sending && styles.dim]}
		>
			{divided && !ANDROID ? <View style={styles.optionDivider} /> : null}
			<View style={[styles.markLine, { height: CHOICE_LABEL.lineHeight * lineScale }]}>
				{sending ? <Spinner size={CHOICE_MARK} color={t.textSecondary} /> : <ChoiceMark multi={multi} selected={selected} disabled={busy} />}
			</View>
			<View style={styles.optionBody}>
				<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.optionLabel}>{option.label}</Text>
				{option.description ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.optionHint}>{option.description}</Text> : null}
			</View>
		</Pressable>
	);
}

export function SendButton({ label, icon, disabled, sending, onPress }: { label: string; icon: "send" | "next"; disabled: boolean; sending: boolean; onPress(): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button", { tone: "onAccent" });
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ disabled, busy: sending }}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.send, pressed && feedback.pressed]}
		>
			<View style={[styles.sendDisc, disabled && !sending && styles.dim]}>
				{sending ? <Spinner color={t.onAccent} /> : <AppSymbol name={icon} size={iconSize.sm} color={t.onAccent} />}
			</View>
		</Pressable>
	);
}

export function CloseButton({ onPress, label = "Dismiss and type instead" }: { onPress(): void; label?: string }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("icon");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.iconButton, pressed && feedback.pressed]}
		>
			<AppSymbol name="close" size={iconSize.md} color={t.textTertiary} />
		</Pressable>
	);
}

function SkipButton({ label, disabled, onPress }: { label: string; disabled: boolean; onPress(): void }) {
	const styles = useThemedStyles(makeStyles);
	const feedback = usePressFeedback("button");
	return (
		<Pressable
			accessibilityRole="button"
			accessibilityLabel={label}
			accessibilityState={{ disabled }}
			disabled={disabled}
			android_ripple={feedback.android_ripple}
			onPress={onPress}
			style={({ pressed }) => [styles.skip, pressed && feedback.pressed, disabled && styles.dim]}
		>
			<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.skipText}>Skip</Text>
		</Pressable>
	);
}

export function CodeBlock({ children }: { children: ReactNode }) {
	const styles = useThemedStyles(makeStyles);
	return <View style={styles.code}><Text selectable maxFontSizeMultiplier={fontScaleCap.body} style={styles.codeText}>{children}</Text></View>;
}

const CHOICE_LABEL = ANDROID ? type.body : { ...type.callout, fontFamily: "DMSans_500Medium", fontWeight: "500" as const };
const CHOICE_HINT = ANDROID ? type.subheadline : type.footnote;
const CHOICE_GAP = ANDROID ? space.lg : space.md;
/** The longest label that fits half the card; past it, no and yes stack. */
const PAIR_LABEL_LENGTH = 18;

const makeStyles = (t: Theme) => {
	const inset = ANDROID ? stopDiscFill(t) : composerGlassSupported ? withAlpha(t.textPrimary, 0.08) : t.bgElevatedHover;
	return StyleSheet.create({
		pager: { flexDirection: "row", alignItems: "center", marginLeft: -space.md },
		pagerText: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, fontWeight: "600", fontVariant: ["tabular-nums"] },
		trailing: { flexDirection: "row", alignItems: "center" },
		iconButton: { width: touchTarget, height: touchTarget, alignItems: "center", justifyContent: "center" },
		skip: { minWidth: touchTarget, minHeight: touchTarget, alignItems: "center", justifyContent: "center", paddingHorizontal: space.md, borderRadius: radius.pill, overflow: "hidden" },
		skipText: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		option: { minHeight: touchTarget, flexDirection: "row", alignItems: "flex-start", gap: CHOICE_GAP, paddingVertical: space.md, paddingHorizontal: space.lg },
		optionPressed: { backgroundColor: inset },
		optionDivider: { position: "absolute", top: 0, left: space.lg + CHOICE_MARK + CHOICE_GAP, right: space.lg, height: rowDividerWidth, backgroundColor: t.borderSubtle },
		optionBody: { flex: 1, minWidth: 0, gap: space.hair },
		optionLabel: { ...CHOICE_LABEL, color: t.textPrimary },
		optionHint: { ...CHOICE_HINT, color: t.textSecondary },
		markLine: { width: CHOICE_MARK, alignItems: "center", justifyContent: "center" },
		field: { flexDirection: "row", alignItems: "center", margin: space.xs, minHeight: touchTarget, borderRadius: touchTarget / 2, borderCurve: "continuous", paddingLeft: space.md, backgroundColor: inset },
		fieldInput: { fontFamily: "DMSans_400Regular", flex: 1, minHeight: touchTarget, color: t.textPrimary, fontSize: type.subheadline.fontSize, paddingVertical: space.sm, paddingHorizontal: 0 },
		send: { width: touchTarget, height: touchTarget, borderRadius: radius.pill, overflow: "hidden", alignItems: "center", justifyContent: "center" },
		sendDisc: { width: COMPOSER_DISC, height: COMPOSER_DISC, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: t.accent },
		buttons: { gap: space.sm, paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: space.sm },
		pair: { flexDirection: "row", gap: space.sm },
		half: { flex: 1 },
		reason: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, paddingHorizontal: space.lg, paddingBottom: space.sm },
		code: { marginHorizontal: space.sm, marginBottom: space.xs, padding: space.md, borderRadius: radius.md, borderCurve: "continuous", backgroundColor: ANDROID ? t.bgBase : composerGlassSupported ? withAlpha(t.textPrimary, 0.06) : t.bgSurface, borderWidth: rowDividerWidth, borderColor: t.borderSubtle },
		codeText: { fontFamily: t.fontMono, color: t.textPrimary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		form: { gap: space.md, paddingHorizontal: space.lg, paddingBottom: space.sm },
		openForm: { minHeight: touchTarget, flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.lg, paddingBottom: space.xxs },
		openFormText: { fontFamily: "DMSans_600SemiBold", color: t.accent, fontSize: type.subheadline.fontSize, fontWeight: "600" },
		dim: { opacity: stateOpacity.disabled },
	});
};
