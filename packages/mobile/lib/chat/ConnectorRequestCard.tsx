import { useContext, useRef, useState } from "react";
import { Platform, StyleSheet, Text, TextInput, View, type ViewInstance } from "react-native";
import type { SharedValue } from "react-native-reanimated";
import { MenuView, type MenuAction, type NativeActionEvent } from "@expo/ui/community/menu";

import { AppSymbol } from "../AppSymbol";
import { withAlpha } from "../../../shared/theme/color";
import type { Theme } from "../theme";
import { useTheme, useThemedStyles, useThemeState } from "../ThemeProvider";
import { textSelectionColors } from "../textSelection";
import { fontScaleCap, iconSize, space, touchTarget, type } from "../tokens";
import type { CardGlide } from "./cardGlide";
import { composerGlassSupported } from "./composer-glass";
import { stopDiscFill } from "./composerStyles";
import { connectorValuesReady, type ConnectorRequestView } from "./connectorRequestModel";
import { RevealFocusedField } from "./fieldReveal";
import { CardButton } from "./request-card-controls";
import { CloseButton, CodeBlock, SendButton, useAnswer } from "./RequestCard";
import { RequestCardFrame } from "./RequestCardFrame";

const ANDROID = Platform.OS === "android";

export type ConnectorCardModel =
	| { kind: "request"; view: ConnectorRequestView }
	| { kind: "signIn"; key: string; name: string; opening?: boolean; error?: string }
	| { kind: "ready"; key: string; name: string; agentBusy: boolean; restarted?: boolean; restarting?: boolean };

export type ConnectorCardActions = {
	approve(values: Record<string, string>, projectId: string): Promise<void>;
	decline(): Promise<void>;
	openSignIn(): Promise<void>;
	clearSignInError(): void;
	finishSignIn(address: string): Promise<void>;
	restart(): Promise<void>;
};

const elsewhereNote = {
	command: "A command connector is approved on the computer that runs this chat.",
	local: "A connector for a server on the computer itself is approved on that computer.",
} as const;

type CardProps = {
	model: ConnectorCardModel;
	actions: ConnectorCardActions;
	growth?: SharedValue<number>;
	glide?: CardGlide;
	onDismiss(): void;
};

export function ConnectorRequestCard(props: CardProps) {
	if (props.model.kind === "ready") return <ReadyCard {...props} model={props.model} />;
	if (props.model.kind === "signIn") return <SignInCard {...props} model={props.model} />;
	return <RequestCardBody {...props} view={props.model.view} />;
}

function RequestCardBody({ view, actions, growth, glide, onDismiss }: CardProps & { view: ConnectorRequestView }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const { scheme } = useThemeState();
	const [values, setValues] = useState<Record<string, string>>({});
	const [scope, setScope] = useState<string>();
	const { busy, sending, error, setError, run } = useAnswer(false);

	const projectScope = scope ?? view.projectId ?? "";
	const scopeActions: MenuAction[] = view.projectId ? [
		{ id: view.projectId, title: "This project", state: projectScope === view.projectId ? "on" : "off" },
		{ id: "", title: "All projects", state: projectScope === "" ? "on" : "off" },
	] : [];
	const ready = connectorValuesReady(view, values);
	const decline = <CardButton label="Decline" disabled={busy} sending={sending === "decline"} onPress={() => run("decline", actions.decline())} />;

	return (
		<RequestCardFrame
			eyebrow="Connector request"
			title={view.question}
			trailing={<CloseButton onPress={onDismiss} />}
			growth={growth}
			glide={glide}
			error={error}
			footer={<View style={styles.buttons}>
				{view.elsewhere ? decline : <View style={styles.pair}>
					<View style={styles.half}>{decline}</View>
					<View style={styles.half}>
						<CardButton label={view.approveLabel} primary disabled={busy || !ready} sending={sending === "approve"} onPress={() => run("approve", actions.approve(values, projectScope))} />
					</View>
				</View>}
			</View>}
		>
			<View testID="connector-request-card">
				{view.reason ? <Text selectable maxFontSizeMultiplier={fontScaleCap.body} style={styles.reason}>{view.reason}</Text> : null}
				<CodeBlock>{view.target}</CodeBlock>
				{view.elsewhere ? (
					<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.note}>{elsewhereNote[view.elsewhere]}</Text>
				) : view.signIn || scopeActions.length ? (
					<View style={styles.meta}>
						{view.signIn ? <Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.metaText}>{view.signIn}</Text> : null}
						{view.signIn && scopeActions.length ? <Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.metaText}>·</Text> : null}
						{scopeActions.length ? (
							<MenuView
								colorScheme={scheme}
								title="Add for"
								actions={scopeActions}
								onPressAction={(event: NativeActionEvent) => setScope(event.nativeEvent.event)}
								testID="connector-scope-menu"
							>
								<View accessible accessibilityRole="button" accessibilityLabel={`Add for ${projectScope ? "this project" : "all projects"}`} style={styles.scope}>
									<Text maxFontSizeMultiplier={fontScaleCap.chrome} style={styles.scopeText}>{projectScope ? "This project" : "All projects"}</Text>
									<AppSymbol name="chevronDown" size={iconSize.xs} color={t.textSecondary} />
								</View>
							</MenuView>
						) : null}
					</View>
				) : null}
				{view.needed.length ? <View style={styles.values}>
					{view.needed.map((name) => <SecretField
						key={name}
						name={name}
						value={values[name] ?? ""}
						editable={!busy}
						onChange={(text) => {
							setError(undefined);
							setValues((old) => ({ ...old, [name]: text }));
						}}
					/>)}
				</View> : null}
			</View>
		</RequestCardFrame>
	);
}

function SecretField({ name, value, editable, onChange }: { name: string; value: string; editable: boolean; onChange(text: string): void }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const reveal = useContext(RevealFocusedField);
	const field = useRef<ViewInstance>(null);
	return (
		<View ref={field} collapsable={false} style={styles.value}>
			<Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.valueLabel}>{name}</Text>
			<View style={styles.field}>
				<TextInput
					accessibilityLabel={`Value for ${name}`}
					editable={editable}
					value={value}
					onChangeText={onChange}
					onFocus={reveal ? () => reveal(field.current) : undefined}
					placeholder={`Value for ${name}`}
					placeholderTextColor={t.textTertiary}
					{...textSelectionColors(t)}
					secureTextEntry
					autoCapitalize="none"
					autoCorrect={false}
					textContentType="none"
					autoComplete="off"
					maxFontSizeMultiplier={fontScaleCap.body}
					style={[styles.fieldInput, styles.mono]}
				/>
			</View>
		</View>
	);
}

function SignInCard({ model, actions, growth, glide, onDismiss }: CardProps & { model: Extract<ConnectorCardModel, { kind: "signIn" }> }) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const [address, setAddress] = useState("");
	const { busy, sending, error, setError, run } = useAnswer(Boolean(model.opening));
	const typed = address.trim();
	const finish = () => { if (typed && !busy) run("finish", actions.finishSignIn(typed)); };
	return (
		<RequestCardFrame
			eyebrow={`Sign in to ${model.name}`}
			title={`Sign in to finish adding ${model.name}.`}
			trailing={<CloseButton onPress={onDismiss} />}
			growth={growth}
			glide={glide}
			error={error ?? model.error}
			footer={<View testID="connector-signin-card">
				<View style={styles.buttons}>
					<CardButton label="Open sign-in page" primary disabled={busy} sending={sending === "open" || Boolean(model.opening)} onPress={() => run("open", actions.openSignIn())} />
				</View>
				<View style={[styles.field, styles.footField]}>
					<TextInput
						accessibilityLabel="Paste the address the page ended on"
						editable={!busy}
						value={address}
						onChangeText={(text) => {
							setError(undefined);
							actions.clearSignInError();
							setAddress(text);
						}}
						placeholder="Paste the address the page ended on"
						placeholderTextColor={t.textTertiary}
						{...textSelectionColors(t)}
						autoCapitalize="none"
						autoCorrect={false}
						keyboardType="url"
						returnKeyType="done"
						submitBehavior="submit"
						onSubmitEditing={finish}
						maxFontSizeMultiplier={fontScaleCap.body}
						style={styles.fieldInput}
					/>
					<SendButton label="Finish sign-in" icon="send" disabled={!typed || busy} sending={sending === "finish"} onPress={finish} />
				</View>
			</View>}
		/>
	);
}

function ReadyCard({ model, actions, growth, glide, onDismiss }: CardProps & { model: { kind: "ready"; key: string; name: string; agentBusy: boolean; restarted?: boolean; restarting?: boolean } }) {
	const styles = useThemedStyles(makeStyles);
	const { busy, sending, error, run } = useAnswer(false);
	return (
		<RequestCardFrame
			eyebrow="Connector ready"
			title={`${model.name} is ready`}
			trailing={<CloseButton onPress={onDismiss} />}
			growth={growth}
			glide={glide}
			error={error}
			footer={<View style={styles.buttons} testID="connector-ready-card">
				<CardButton label={model.restarted ? "Continue" : "Restart and continue"} primary disabled={busy || model.agentBusy || Boolean(model.restarting)} sending={sending === "restart" || Boolean(model.restarting)} onPress={() => run("restart", actions.restart())} />
			</View>}
		>
			{model.agentBusy ? <Text maxFontSizeMultiplier={fontScaleCap.body} style={styles.reason}>The agent is working. You can restart it when it stops.</Text> : null}
		</RequestCardFrame>
	);
}

const makeStyles = (t: Theme) => {
	const inset = ANDROID ? stopDiscFill(t) : composerGlassSupported ? withAlpha(t.textPrimary, 0.08) : t.bgElevatedHover;
	return StyleSheet.create({
		reason: { fontFamily: "DMSans_400Regular", color: t.textSecondary, fontSize: type.subheadline.fontSize, lineHeight: type.subheadline.lineHeight, paddingHorizontal: space.lg, paddingBottom: space.sm },
		note: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight, paddingHorizontal: space.lg, paddingTop: space.xs, paddingBottom: space.sm },
		meta: { flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.lg },
		metaText: { fontFamily: "DMSans_400Regular", color: t.textTertiary, fontSize: type.footnote.fontSize, lineHeight: type.footnote.lineHeight },
		scope: { flexDirection: "row", alignItems: "center", gap: space.hair, minHeight: touchTarget },
		scopeText: { fontFamily: "DMSans_600SemiBold", color: t.textSecondary, fontSize: type.footnote.fontSize, fontWeight: "600" },
		values: { gap: space.md, paddingHorizontal: space.sm, paddingTop: space.xs, paddingBottom: space.sm },
		value: { gap: space.xs },
		valueLabel: { fontFamily: "DMSans_600SemiBold", color: t.textPrimary, fontSize: type.footnote.fontSize, fontWeight: "600", paddingHorizontal: space.sm },
		field: { flexDirection: "row", alignItems: "center", minHeight: touchTarget, borderRadius: touchTarget / 2, borderCurve: "continuous", paddingLeft: space.md, backgroundColor: inset },
		footField: { margin: space.xs, marginTop: 0 },
		fieldInput: { fontFamily: "DMSans_400Regular", flex: 1, minHeight: touchTarget, color: t.textPrimary, fontSize: type.subheadline.fontSize, paddingVertical: space.sm, paddingHorizontal: 0, paddingRight: space.md },
		mono: { fontFamily: t.fontMono },
		buttons: { gap: space.sm, paddingHorizontal: space.sm, paddingTop: space.sm, paddingBottom: space.sm },
		pair: { flexDirection: "row", gap: space.sm },
		half: { flex: 1 },
	});
};
