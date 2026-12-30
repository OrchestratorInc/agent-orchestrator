import * as DocumentPicker from "expo-document-picker";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, TextInput, View, type TextInputInstance } from "react-native";
import Animated from "react-native-reanimated";
import { AppSymbol } from "../AppSymbol";
import { InlineBanner } from "../InlineBanner";
import { haptics } from "../haptics";
import { isAbortError } from "../request";
import { usePressFeedback } from "../pressFeedback";
import { useTheme, useThemedStyles } from "../ThemeProvider";
import { textSelectionColors } from "../textSelection";
import { iconSize, stateOpacity, touchTarget } from "../tokens";
import { DictationField } from "../voice/DictationField";
import { MicKey } from "../voice/MicKey";
import { useVoiceInput } from "../voice/useVoiceInput";
import { ChatAttachmentMenu, ComposerMenuAnchor } from "./ChatAttachmentMenu";
import { ComposerAttachmentTray } from "./ComposerAttachmentTray";
import { ComposerGlass } from "./composer-glass";
import { useComposerDockRise } from "./composerDock";
import { HardwareReturn } from "./HardwareReturn";
import { useKeyboardSendRefocus } from "./useKeyboardSendRefocus";
import { COMPOSER_MAX_CHARS } from "./longPaste";
import { useSettledField } from "./useSettledField";
import { COMPOSER_FIELD_HEIGHT, COMPOSER_RADIUS, composerStyleRules } from "./composerStyles";
import type { ChatImage, ChatResource } from "./types";
import { pickWithPreviews } from "./pickedPhotos";
import { deliveryUncertain } from "./pendingSend";
import { attachmentScope, composerTrayItems, forgetComposerAttachments, forgetRetriedAttachments, readComposerAttachments, removeComposerAttachment, updateComposerAttachments, useComposerAttachments, type ComposerAttachment as Attachment } from "./composerAttachments";
import { attachComposerImages, MAX_ATTACHMENTS } from "./composerImages";
import { useImagePaste } from "./useImagePaste";

const MAX_FILE_BYTES = 500_000;

/** Reviewer-only composer: send/attachments/interrupt, deliberately no session actions. */
export function ReviewerComposer({ attachmentKey, busy, stopped, attachmentsEnabled = true, onSend, onAcknowledgeSend, onCancelSend, completedRetry, resolvingSend, onInterrupt, restingInset, dockRiseOverride }: {
	/** Where unsent attachments live, so a pick that outlives this composer still lands (see composerAttachments.ts). */
	attachmentKey: string;
	busy: boolean;
	stopped: boolean;
	attachmentsEnabled?: boolean;
	onSend(text: string, images?: ChatImage[], resources?: ChatResource[]): Promise<string>;
	onAcknowledgeSend(id: string): Promise<void>;
	/** Stops a photo reply that is still uploading. */
	onCancelSend?(): void;
	resolvingSend?: boolean;
	completedRetry?: { id: string; draftText: string };
	onInterrupt(): Promise<void>;
	/** The dock's inset with the keyboard down; see ChatComposer. */
	restingInset: number;
	/** See ChatComposer's prop of the same name. */
	dockRiseOverride?: number;
}) {
	const t = useTheme();
	const styles = useThemedStyles(makeStyles);
	const stopFeedback = usePressFeedback("button");
	const sendFeedback = usePressFeedback("button", { tone: "onAccent" });
	const [text, setText] = useState("");
	const latestText = useRef(text);
	latestText.current = text;
	const { items: attachments, notice: attachmentNotice } = useComposerAttachments(attachmentKey);
	const preparing = attachments.some((item) => item.kind === "preparing");
	const trayItems = useMemo(() => composerTrayItems(attachments), [attachments]);
	const dismissAttachmentNotice = useCallback(() => updateComposerAttachments(attachmentKey, (current) => current.notice ? { items: current.items } : current), [attachmentKey]);
	const [submitting, setSubmitting] = useState(false);
	const inputRef = useRef<TextInputInstance>(null);
	// See ChatComposer: a hardware-keyboard send gives the field its focus back.
	const keyboardSend = useKeyboardSendRefocus(inputRef, submitting);
	const { settle, blurred } = useSettledField(inputRef);
	const [error, setError] = useState("");
	const [failedAck, setFailedAck] = useState<string>();
	const acknowledgeRetry = useCallback((id: string) => {
		setFailedAck(undefined);
		void onAcknowledgeSend(id).catch(() => setFailedAck(id));
	}, [onAcknowledgeSend]);
	const voice = useVoiceInput({ onTranscript: useCallback((spoken: string) => setText((old) => old ? `${old} ${spoken}` : spoken), []) });
	const listening = voice.state === "starting" || voice.state === "recording" || voice.state === "transcribing";
	useEffect(() => {
		if (!completedRetry) return;
		forgetRetriedAttachments(attachmentKey, completedRetry.id);
		if (!readComposerAttachments(attachmentKey).items.length && latestText.current.trim() === completedRetry.draftText) setText("");
		acknowledgeRetry(completedRetry.id);
	}, [completedRetry, acknowledgeRetry, attachmentKey]);

	const pasteLayout = useImagePaste(stopped || submitting || !attachmentsEnabled ? null : (assets, overflow) => {
		setError("");
		if (attachComposerImages(attachmentKey, assets, overflow)) haptics.tap();
	});
	const addPhoto = async () => {
		// Captured now: the pick can outlive this composer (see ChatComposer).
		const key = attachmentKey;
		const currentScope = attachmentScope(key);
		setError("");
		dismissAttachmentNotice();
		try {
			const { picked, previewed } = await pickWithPreviews({ mediaTypes: ["images"], base64: true, quality: 0.82, allowsMultipleSelection: true, selectionLimit: 4 }, (assets) => {
				if (currentScope()) attachComposerImages(key, assets);
			});
			if (!picked.canceled && !previewed && currentScope()) attachComposerImages(key, picked.assets);
		} catch (cause) {
			const notice = cause instanceof Error ? cause.message : "Could not attach this photo.";
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: current.items, notice }));
		}
	};

	const addFile = async () => {
		const key = attachmentKey;
		const currentScope = attachmentScope(key);
		setError("");
		dismissAttachmentNotice();
		try {
			const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true, type: ["text/*", "application/json", "application/xml", "application/yaml"] });
			if (result.canceled || !currentScope()) return;
			const existing = readComposerAttachments(key).items.length;
			const added: Attachment[] = [];
			for (const asset of result.assets) {
				if (existing + added.length >= MAX_ATTACHMENTS) throw new Error(`You can attach up to ${MAX_ATTACHMENTS} items.`);
				if ((asset.size || 0) > MAX_FILE_BYTES) throw new Error(`${asset.name} is larger than 500 KB.`);
				const body = await fetch(asset.uri).then((response) => response.text());
				const bytes = new TextEncoder().encode(body).byteLength;
				if (bytes > MAX_FILE_BYTES) throw new Error(`${asset.name} is larger than 500 KB.`);
				added.push({ id: `${asset.uri}-${Date.now()}`, kind: "resource", name: asset.name, bytes, resource: { uri: `mobile-attachment://${encodeURIComponent(asset.name)}`, name: asset.name, mimeType: asset.mimeType || "text/plain", text: body } });
			}
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: [...current.items, ...added], notice: current.notice }));
		} catch (cause) {
			const notice = cause instanceof Error ? cause.message : "Could not attach this file.";
			if (!currentScope()) return;
			updateComposerAttachments(key, (current) => ({ items: current.items, notice }));
		}
	};

	const submit = async (from: "button" | "keyboard" = "button") => {
		const text = latestText.current;
		if (preparing || submitting || resolvingSend || completedRetry || stopped || (!text.trim() && !attachments.length)) return;
		if (readComposerAttachments(attachmentKey).items.some((item) => item.kind === "preparing")) return;
		if (from === "keyboard") keyboardSend.begin();
		// Only what this send submitted; see ChatComposer.
		const sentKey = attachmentKey;
		const sent = new Set(attachments.map((item) => item.id));
		setSubmitting(true); setError(""); dismissAttachmentNotice();
		try {
			const id = await onSend(text.trim(), attachments.flatMap((item) => item.kind === "image" ? [item.image] : []), attachments.flatMap((item) => item.kind === "resource" ? [item.resource] : []));
			setText(""); forgetComposerAttachments(sentKey, sent);
			await onAcknowledgeSend(id);
			haptics.success();
		} catch (cause) {
			if (!deliveryUncertain(cause) && !isAbortError(cause)) setError(cause instanceof Error ? cause.message : "Could not send this reply.");
		}
		finally { setSubmitting(false); }
	};

	// Same dock and pill as the session composer (ChatComposer), minus the turn
	// settings and queue rows a reviewer has no use for. The dock holds its resting
	// inset and rides the keyboard to close the difference on the chat
	// composer's own ride (see composerDock), so the two sit in the same place.
	const dockRise = useComposerDockRise(restingInset, dockRiseOverride);
	const sendDisabled = preparing || stopped || submitting || resolvingSend || Boolean(completedRetry) || (!text.trim() && !attachments.length);
	const send = (from?: "keyboard") => { if (!sendDisabled) settle(() => { void submit(from); }); };
	const composerError = error || attachmentNotice || voice.error;
	return <Animated.View style={[styles.dock, { paddingBottom: restingInset }, dockRise]}>
		{completedRetry ? (
			failedAck === completedRetry.id ? <InlineBanner
				inComposer tone="warning" icon="warning" title="Reply delivered"
				body="Couldn’t clear the saved reply. Retrying won’t resend it."
				action="Retry" actionLabel="Retry clearing the saved reply" onPress={() => acknowledgeRetry(completedRetry.id)}
			/> : <InlineBanner inComposer tone="muted" icon="busy" title="Clearing saved reply…" />
		) : submitting && onCancelSend && attachments.some((item) => item.kind === "image") ? (
			<InlineBanner inComposer tone="muted" icon="busy" title="Sending photo…" action="Cancel" actionLabel="Cancel sending the photo" onPress={onCancelSend} />
		) : composerError ? <InlineBanner inComposer tone="danger" icon="error" title={composerError} /> : null}
		<View style={[styles.composer, stopped && inactive]}>
			<ComposerGlass radius={COMPOSER_RADIUS} />
			<ComposerMenuAnchor>
			{/* What goes with the reply, inside the pill over the field, as in ChatComposer. */}
			<ComposerAttachmentTray items={trayItems} onRemove={(id) => removeComposerAttachment(attachmentKey, id)} />
			<View style={styles.composerRow}>
				<ChatAttachmentMenu disabled={stopped || submitting || !attachmentsEnabled} canAttachFile onChoosePhoto={() => void addPhoto()} onChooseFile={() => void addFile()} />
				{/* While the mic is open the dictation takes the field's place, as in ChatComposer. */}
				{listening ? <DictationField state={voice.state} partial={voice.partial} subscribeLevel={voice.subscribeLevel} style={dictation} /> : null}
				{/* Return on a hardware keyboard sends; Cmd/Ctrl have no steer to pick here.
				    The wrapper holds the field's place in the row, so it hides with it.
				    While the reviewer works there is no Send, only Stop, so Return is still
				    taken but does nothing, rather than turning into a newline for that turn. */}
				<HardwareReturn style={[styles.inputSlot, listening && hiddenField]} enabled={!stopped && !submitting && !resolvingSend && !completedRetry} onReturn={() => { if (!busy) send("keyboard"); }}>
					<TextInput
						ref={inputRef}
						onLayout={pasteLayout}
						accessibilityLabel="Reply to reviewer"
						value={text}
						onChangeText={(value) => { latestText.current = value; setText(value); }}
						onFocus={keyboardSend.focused}
						onBlur={blurred}
						placeholder={stopped ? "Reviewer is stopped" : "Reply to reviewer…"}
						placeholderTextColor={t.textTertiary}
						{...textSelectionColors(t)}
						multiline
						maxLength={COMPOSER_MAX_CHARS}
						editable={!stopped && !submitting}
						// Grows with its text between the rule's min and max, as ChatComposer's does.
						style={[styles.input, listening && hiddenField]}
					/>
				</HardwareReturn>
				<MicKey variant="plain" size={touchTarget} glyphSize={iconSize.lg} disabled={stopped || submitting} state={voice.state} onToggleLatched={voice.toggleLatched} />
				{/* A view per face: both clip (keeping the ripple round), and Android skips
				    drawing a clipping view's child that resized in the same update as the
				    view's own fill, so a reused stop view left the send arrow blank. */}
				{busy ? <Pressable key="stop" accessibilityRole="button" accessibilityLabel="Stop reviewer" android_ripple={stopFeedback.android_ripple} onPress={() => { haptics.tap(); void onInterrupt().catch((cause) => setError(cause instanceof Error ? cause.message : "Could not stop the reviewer.")); }} style={({ pressed }) => [styles.stop, pressed && stopFeedback.pressed]}><AppSymbol name="stop" size={iconSize.xs} color={t.textPrimary} /></Pressable> : <Pressable key="send" accessibilityRole="button" accessibilityLabel="Send reply" accessibilityState={{ disabled: sendDisabled, busy: submitting }} disabled={sendDisabled} android_ripple={sendFeedback.android_ripple} onPress={() => send()} style={({ pressed }) => [styles.send, pressed && sendFeedback.pressed, sendDisabled && inactive]}>{submitting ? <ActivityIndicator size="small" color={t.onAccent} /> : <AppSymbol name="send" size={iconSize.md} color={t.onAccent} />}</Pressable>}
			</View>
			</ComposerMenuAnchor>
		</View>
	</Animated.View>;
}

// The session composer's dock, pill, field and controls; it draws nothing of its own.
const makeStyles = composerStyleRules;
/** The pill, or a control in it, that cannot act right now. */
const inactive = { opacity: stateOpacity.disabled };
/** Out of the layout while dictating, but still mounted with its draft. */
const hiddenField = { display: "none" } as const;
const dictation = { minHeight: COMPOSER_FIELD_HEIGHT };
