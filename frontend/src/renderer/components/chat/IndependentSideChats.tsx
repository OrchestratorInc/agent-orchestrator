import { useLocalImageUrls } from "../../hooks/useLocalImageUrls";
import { useLatestCallback } from "../../hooks/useStable";
import type { SideChatTabs } from "../../lib/side-chats";
import { excerptSizeError, fitExcerptContext, LOCAL_CHAT_MESSAGE_BYTES } from "../../../shared/chat-excerpt";
import { upgradeExcerpt } from "../../lib/chat-excerpt-snapshot";
import { useChatDraftTranslation } from "../../lib/chat-draft-messages";
import { useTranslation } from "react-i18next";
import { flushSync } from "react-dom";
import { SIDE_CLOSE_OPERATION_TIMEOUT_MS, SIDE_CLOSE_QUERY_TIMEOUT_MS, type SideCloseState } from "../../../shared/side-close";
import { applyCloseSummary, beginClose, canMutateSide, closeStatus, emptyCloseProjection, selectedSideAfterUpdate, uncertainClose, unavailableCloseProjection, withWatchdog, type SideCloseProjection } from "./sideCloseProjection";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowUp, Loader2, MessageSquare, Mic, Pencil, Plus, Square, X } from "@/components/app-icons";
import type { components } from "../../../api/schema";
import type { ChatDraftAttachment, ChatDraftExcerptReference } from "../../lib/chat-drafts";
import type { ChatSkill } from "../../types/conversation";
import type { ChatConfigOption, ChatModel } from "../../types/conversation";
import { apiErrorCode, apiErrorMessage, getApiBaseUrl, subscribeApiBaseUrl } from "../../lib/api-client";
import { apiErrorException } from "../../lib/api-error-exception";
import { ApprovalCard } from "./ChatTimelineItems";
import { ElicitationDock, type InputAction } from "./ElicitationDock";
import { localEchoContent, Timeline } from "./ChatWorkspace";
import type { ConversationLocalEcho } from "../../hooks/useConversation";
import { AttachmentPreviewButton } from "./AttachmentPreviewButton";
import { attachmentURL } from "./messageAttachments";
import { sideConversationActivity, sideConversationSnapshot, sideQueue, sideTurnContent } from "./sideConversation";
import { ComposerEditor, type ComposerEditorHandle, type ComposerTrigger } from "./ComposerEditor";
import { useDictation } from "./useDictation";
import { useDictationHold } from "./useDictationHold";
import { useDictationUpgrade } from "./DictationUpgradeDialog";
import { ComposerSuggestMenu } from "./ComposerSuggestMenu";
import { rankFiles, rankSkills, moveHighlight } from "./composerSuggest";
import { DEFAULT_CHAT_PLACEHOLDER, clipboardFiles, PASTED_TEXT_ATTACHMENT_CHARS, pastedTextFileName } from "./ChatComposer";
import { ChatAnnotationSummary, type ChatAnnotationSummaryItem } from "./ChatAnnotationSummary";
import { emptySideChatDraft, mergeSideChatDraft, parseSideChatDraft, sideDeliveryHoldsPath, type SideChatDraft, type SideDeliveryReceipt } from "./sideChatDraft";
import type { AgentSwitchProps } from "./AgentSwitchPicker";
import { sideChatChoices } from "./sideChatModels";
import { TurnSettingsBar } from "./TurnSettingsBar";
import { QueuedMessageDock, type QueuedMessage } from "./QueuedMessageDock";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { TabCloseButton, TerminalTabFrame, terminalTabRenameInputClassName } from "../TerminalTabFrame";
import { ConfirmDialog } from "../ConfirmDialog";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "../ui/context-menu";
import { handleTabListKeyDown } from "../../lib/terminal-tabs";
import { daemonSideChatBackend, type SideChatBackend, type SideChatResult, type SideChatSnapshot } from "./sideChatBackend";
import { useTabScrollEdges } from "../../hooks/useTabScrollEdges";
import { MAX_SESSION_DISPLAY_NAME_LEN } from "../../hooks/useSessionRename";
import { beginOptimisticRename, queueRenameWrite, renamedTitle, renameReadStarted, settleOptimisticRename } from "../../hooks/optimistic-renames";
import { appI18n } from "../../i18n";
import { raceAbort } from "../../lib/cloud-cp/transport";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { useUiStore } from "../../stores/ui-store";
import { INLINE_ATTACHMENT_BYTES, readBlobAsBase64, type OutgoingAttachment } from "../../lib/attachment-uploads";

const sideChatRenameKey = (sessionId: string, sideId: string) => `side-chat:${sessionId}:${sideId}`;

type Side = components["schemas"]["SideConversation"];
type Snapshot = SideChatSnapshot;
type SideFile = { sideId: string; file: File; controller: AbortController };
const sideImage = (file: File) => /^image\/(png|jpeg|gif|webp)$/i.test(file.type);

async function settleRequest(answer: Promise<SideChatResult<unknown>>): Promise<SideChatResult<unknown>> {
	const result = await answer;
	return result.error && apiErrorCode(result.error) === "CHAT_REQUEST_NOT_PENDING" ? {} : result;
}

export function appendReference(draft: SideChatDraft, excerpt: ChatDraftExcerptReference): { draft: SideChatDraft; error?: string } {
	const duplicate = draft.references.find(ref => ref.conversationId === excerpt.conversationId &&
		ref.messageId === excerpt.messageId && ref.revision === excerpt.revision && ref.text === excerpt.text &&
		JSON.stringify(ref.snapshot?.sourceRange) === JSON.stringify(excerpt.snapshot?.sourceRange) &&
		JSON.stringify(ref.snapshot?.renderedRange) === JSON.stringify(excerpt.snapshot?.renderedRange) &&
		JSON.stringify(ref.snapshot?.diagramRange) === JSON.stringify(excerpt.snapshot?.diagramRange));
	if (duplicate) {
		if (!excerpt.comment || excerpt.comment === duplicate.comment) return { draft };
		return { draft: { ...draft, references: draft.references.map(ref => (ref === duplicate ? { ...ref, comment: excerpt.comment } : ref)) } };
	}
	const error = excerptSizeError([...draft.references, excerpt]);
	if (error) return { draft, error };
	const order = excerpt.order ?? Math.max(Date.now(), ...draft.references.map(ref => (ref.order ?? 0) + 1));
	return { draft: { ...draft, references: [...draft.references, { ...excerpt, order }] } };
}

/** What a surface adds to its side composer: `@` file completion, pasting files and the main composer's model picker. */
export type SideComposerOptions = { filePaths?: readonly string[]; onFileQuery?: (query: string | undefined) => void; pasteAsFiles?: boolean; harness?: string; agentSwitch?: AgentSwitchProps; configOptions?: ChatConfigOption[] };
const NO_COMPOSER_OPTIONS: SideComposerOptions = {};

export function SideComposer({
	attachmentSource,
	draft,
	onChange,
	onSend,
	onInterrupt,
	onAttach,
	files,
	stagedFiles = [],
	onRemoveFile,
	ready,
	running,
	willQueue = false,
	sending,
	deliveryPending = false,
	models,
	skills,
	side,
	onSettings,
	onRemoveReference,
	onRemoveAllReferences,
	onFocusSide,
	onCompact,
	focusKey,
	queuedDock,
	onNavigate,
	filePaths,
	onFileQuery,
	pasteAsFiles = false,
	harness,
	agentSwitch,
	configOptions,
}: {
	attachmentSource?: { sessionId: string; apiBaseUrl: string | null };
	draft: SideChatDraft;
	onChange: (text: string) => void;
	onSend: (text: string) => void;
	onInterrupt: () => void;
	onAttach: (files: File[]) => void;
	files: File[];
	stagedFiles?: { path: string; file: File }[];
	onRemoveFile: (index: number) => void;
	ready: boolean;
	running: boolean;
	willQueue?: boolean;
	sending: boolean;
	deliveryPending?: boolean;
	models: ChatModel[];
	skills: ChatSkill[];
	side: Side;
	onSettings: (model: string, effort: string) => void;
	onRemoveReference: (id: string) => void;
	onRemoveAllReferences: () => void;
	onFocusSide?: () => void;
	onCompact?: () => void;
	focusKey: number;
	queuedDock?: ReactNode;
	onNavigate?: (annotation: ChatAnnotationSummaryItem) => void;
	/** Workspace paths `@` completes from; absent, `@` stays plain text. */
	filePaths?: readonly string[];
	onFileQuery?: (query: string | undefined) => void;
	/** Pasted files, and long pasted text, attach as files, as in the main chat. */
	pasteAsFiles?: boolean;
	harness?: string;
	agentSwitch?: AgentSwitchProps;
	/** The main composer's provider options, which hold Claude's models. */
	configOptions?: ChatConfigOption[];
}) {
	const { t } = useTranslation();
	const { urls: previews, startPreviews } = useLocalImageUrls([...files, ...stagedFiles.map(({ file }) => file)].filter(sideImage));
	const attach = (picked: File[]) => {
		startPreviews(picked.filter(sideImage));
		onAttach(picked);
	};
	const stagedPreviews = new Map(stagedFiles.map(({ file, path }) => [path, previews.get(file)]));
	const unified = Boolean(agentSwitch && models.length > 0);
	const choices = useMemo(
		() => unified ? sideChatChoices(models, harness, configOptions, { model: side.model, effort: side.effort }) : { models },
		[unified, models, harness, configOptions, side.model, side.effort],
	);
	const editor = useRef<ComposerEditorHandle>(null);
	const enterSends = useUiStore((state) => state.chatSendKeyMode === "enter");
	const dictationEnabled = useUiStore((state) => state.dictation);
	const dictationUpgrade = useDictationUpgrade(side.id);
	const dictation = useDictation({
		// The composer is reused when the active side changes: end the run with its side.
		ownerKey: side.id,
		onText: (text) => editor.current?.dictate(text),
		onEnd: (keep) => editor.current?.endDictation(keep),
	});
	const dictating = dictation.phase !== "idle";
	const hold = useDictationHold(dictation);
	const holdStartedHere = useRef(false);
	const [submitted, setSubmitted] = useState<{ sideId: string; text: string }>();
	const filePicker = useRef<HTMLInputElement>(null);
	const compactHandled = useRef(false);
	const [highlighted, setHighlighted] = useState(0);
	const highlightedRef = useRef(0);
	const previousTriggerRef = useRef<ComposerTrigger | undefined>(undefined);
	const [dismissed, setDismissed] = useState<string>();
	const [trigger, setTrigger] = useState<ComposerTrigger>();
	const commands = useMemo(
		() => [
			...(onFocusSide ? ["btw"].map((name) => ({ name, displayName: name, description: "Opens a side chat", source: "AO" })) : []),
			...(onCompact ? [{
				name: "compact",
				displayName: "compact",
				description: "Compacts this side chat",
				source: "AO",
			}] : []),
			...skills.filter((skill) => (!onCompact || skill.name !== "compact") && (!onFocusSide || skill.name !== "btw")),
		],
		[skills, onFocusSide, onCompact],
	);
	const rank = (next: ComposerTrigger | undefined) => next?.kind === "skill" ? rankSkills(commands, next.query)
		: next?.kind === "file" && filePaths ? rankFiles(filePaths, next.query) : [];
	const suggestions = trigger && trigger.key !== dismissed ? rank(trigger) : [];
	const choose = (value: string) => {
		const previous = previousTriggerRef.current;
		editor.current?.flushPendingSnapshot();
		const liveTrigger = editor.current?.getSnapshot().trigger;
		if (!liveTrigger || liveTrigger.key === dismissed) return;
		const liveMatch = rank(liveTrigger).find((item) => item.value === value);
		const staleMatch = !liveMatch && previous && previous.key === liveTrigger.key && previous.kind === liveTrigger.kind
			? rank(previous).find((item) => item.value === value)
			: undefined;
		if (!liveMatch && !staleMatch) return;
		editor.current?.insertToken(liveTrigger, value);
	};
	const submit = (text: string) => {
		setSubmitted({ sideId: side.id, text });
		setTrigger(undefined);
		onSend(text);
	};
	const clearingSubmission = sending && submitted?.sideId === side.id && submitted.text === draft.text;
	const editorText = clearingSubmission ? "" : draft.text;
	const previousEditorText = useRef<{ sideId: string; text: string } | undefined>(undefined);
	const typed = useRef<{ sideId: string; texts: string[] }>({ sideId: side.id, texts: [] });
	useEffect(() => {
		const previous = previousEditorText.current;
		previousEditorText.current = { sideId: side.id, text: editorText };
		if (!clearingSubmission && previous?.sideId === side.id && previous.text === editorText) return;
		// A render behind the typing brings back what the editor itself reported; writing it would move the caret.
		const echoed = !clearingSubmission && typed.current.sideId === side.id ? typed.current.texts.indexOf(editorText) : -1;
		typed.current = { sideId: side.id, texts: echoed < 0 ? [] : typed.current.texts.slice(echoed) };
		if (echoed >= 0 || editor.current?.getSnapshot().text === editorText) return;
		// Loading a draft must not move keyboard focus out of the tab strip.
		editor.current?.setText(editorText, undefined, undefined, { preserveFocus: true });
		// The composer is reused across sides: two equal drafts still need the destination's text.
	}, [editorText, side.id, clearingSubmission]);
	useEffect(() => {
		if (focusKey && ready) editor.current?.focus();
	}, [focusKey, ready]);
	const canSend =
		ready &&
		!sending &&
		!deliveryPending &&
		!dictating &&
		Boolean(draft.text.trim() || draft.attachments.length || draft.references.length);
	return (
		<div className="cursor-chat-composer-dock shrink-0 px-4 pb-3">
			<div className="mx-auto w-full max-w-3xl">
				{queuedDock}
				<form
					className="cursor-chat-composer relative mx-auto flex w-full max-w-3xl cursor-text flex-col gap-1.5 px-3 pt-3 pb-3"
					onSubmit={(event) => {
						event.preventDefault();
						const text = editor.current?.getSnapshot().text ?? draft.text;
						if (onCompact && text.trim() === "/compact") {
							onCompact();
							return;
						}
						if (canSend) {
							editor.current?.focus();
							submit(text);
						}
					}}
					onClick={(event) => {
						if (event.target === event.currentTarget) editor.current?.focus();
					}}
				>
					{suggestions.length && trigger ? (
						<ComposerSuggestMenu
							id="side-chat-completions"
							kind={trigger.kind}
							items={suggestions}
							highlighted={Math.min(highlighted, suggestions.length - 1)}
							onPick={choose}
						/>
					) : null}
					{draft.references.length || draft.attachments.length || files.length ? (
						<div className="flex flex-wrap items-center gap-1.5" data-testid="side-chat-attachments-and-annotations">
							<ChatAnnotationSummary
								annotations={draft.references}
								onSelect={onNavigate}
								onRemove={(ref) => ref.id && onRemoveReference(ref.id)}
								onRemoveAll={onRemoveAllReferences}
								disabled={sending || deliveryPending}
							/>
							{draft.attachments.length ? (
								<ul className="contents" aria-label={t("sideChat.stagedFiles")}>
									{draft.attachments.map((file, index) => (
										<li
											key={file.id}
											className="flex items-center gap-1.5 rounded border border-border px-2 py-1 text-caption"
										>
											{stagedPreviews.get(file.path) ? (
												<img src={stagedPreviews.get(file.path)} alt="" className="size-10 rounded-md object-cover" />
											) : null}
											<AttachmentPreviewButton path={file.path} name={file.name} mimeType={file.mimeType} source={attachmentSource} />
											<Button
												type="button"
												variant="destructive-ghost"
												size="icon-xs"
												className="-my-1 -mr-1.5"
												aria-label={t("sideChat.remove", { value1: file.name })}
												onClick={() => onRemoveFile(index)}
											>
												<X className="size-icon-xs" />
											</Button>
										</li>
									))}
								</ul>
							) : null}
							{files.length ? (
								<ul className="contents" aria-label={t("sideChat.attachedFiles")}>
									{files.map((file, index) => (
										<li
											key={`${file.name}-${index}`}
											className="flex items-center gap-1.5 rounded border border-border bg-background px-2 py-1 text-caption"
										>
											<span role="status" aria-label={t("terminal.drop.attachingOne", { name: file.name })} className="relative">
												{previews.has(file) ? <img src={previews.get(file)} alt="" className="size-10 rounded-md object-cover" /> : null}
												<Loader2 aria-hidden="true" className="absolute bottom-0 left-0 size-icon-xs rounded-full bg-background motion-safe:animate-spin" />
											</span>
											<span className="max-w-[120px] truncate" title={file.name}>
												{file.name}
											</span>
											<Button
												type="button"
												variant="destructive-ghost"
												size="icon-xs"
												className="-my-1 -mr-1.5"
												aria-label={t("sideChat.remove", { value1: file.name })}
												onClick={() => onRemoveFile(index + draft.attachments.length)}
											>
												<X className="size-icon-xs" />
											</Button>
										</li>
									))}
								</ul>
							) : null}
						</div>
					) : null}
					<ComposerEditor
						ref={editor}
						enterSends={enterSends}
						disabled={dictating}
						dictating={dictating}
						dictationStage={dictation.stage}
						label="Side chat question"
						placeholder={
							ready
								? sending || running || willQueue
									? t("sideChat.nextMessageQueued")
									: DEFAULT_CHAT_PLACEHOLDER
								: t("sideChat.theControllerIsNotConnected")
						}
						menuOpen={suggestions.length > 0}
						menuId="side-chat-completions"
						activeIndex={Math.min(highlighted, suggestions.length - 1)}
						onChange={(next) => {
							if (next.text !== editorText) {
								if (submitted) setSubmitted(undefined);
								typed.current.texts.push(next.text);
								onChange(next.text);
							}
							previousTriggerRef.current = next.trigger;
							setTrigger(next.trigger);
							onFileQuery?.(next.trigger?.kind === "file" ? next.trigger.query : undefined);
							setDismissed(undefined);
							highlightedRef.current = 0;
							setHighlighted(0);
						}}
						onComplete={(next, key) => {
							const liveTrigger = next.trigger;
							const matches = liveTrigger && liveTrigger.key !== dismissed ? rank(liveTrigger) : [];
							const same =
								previousTriggerRef.current?.key === liveTrigger?.key &&
								previousTriggerRef.current?.end === liveTrigger?.end &&
								previousTriggerRef.current?.query === liveTrigger?.query &&
								previousTriggerRef.current?.kind === liveTrigger?.kind;
							const chosen = matches[same ? Math.min(highlightedRef.current, matches.length - 1) : 0];
							if (onCompact && chosen?.value === "compact" && key === "Enter" && next.text.trim() === "/compact") {
								compactHandled.current = true;
								onCompact();
								return undefined;
							}
							return chosen?.value;
						}}
						onEnter={(next, event) => {
							// The final wording is not in yet; the send waits for it.
							if (dictating) return true;
							if (event.shiftKey) return false;
							if (compactHandled.current) {
								compactHandled.current = false;
								return true;
							}
							if (/^\/btw$/i.test(next.text.trim()) && onFocusSide) {
								onChange("");
								onFocusSide();
								return true;
							}
							if (onCompact && next.text.trim() === "/compact") {
								onCompact();
								return true;
							}
							if (
								ready &&
								!sending &&
								!deliveryPending &&
								(next.text.trim() || draft.attachments.length || draft.references.length)
							)
								submit(next.text);
							return true;
						}}
						onCompositionChange={() => {}}
						onKeyDown={(event) => {
							if (event.key === "ArrowDown" || event.key === "ArrowUp") {
								const liveTrigger = editor.current?.getSnapshot().trigger;
								const liveSuggestions = liveTrigger && liveTrigger.key !== dismissed ? rank(liveTrigger) : [];
								event.preventDefault();
								const next = moveHighlight(
									Math.min(highlightedRef.current, Math.max(0, liveSuggestions.length - 1)),
									event.key === "ArrowDown" ? 1 : -1,
									liveSuggestions.length,
								);
								highlightedRef.current = next;
								setHighlighted(next);
							}
						}}
						onPaste={(event) => {
							if (!ready || sending) return;
							const clipboard = event.clipboardData;
							const pasted = clipboardFiles(clipboard).filter((file) => pasteAsFiles || file.type.startsWith("image/"));
							const text = typeof clipboard?.getData === "function" ? clipboard.getData("text/plain") : "";
							const textAsFile = pasteAsFiles && text.length >= PASTED_TEXT_ATTACHMENT_CHARS;
							if (textAsFile) pasted.push(new globalThis.File([text], pastedTextFileName(text, [...draft.attachments.map((file) => file.name), ...files.map((file) => file.name), ...pasted.map((file) => file.name)]), { type: "text/plain" }));
							else if (pasted.length === 0) return;
							if (text === "" || textAsFile) event.preventDefault();
							attach(pasted);
						}}
					/>
					{dictation.error ? (
						<p role="status" className="px-1.5 text-xs leading-snug text-warning">
							{dictation.error}
						</p>
					) : null}
					<div className="flex h-7 items-center gap-1.5">
						<div
							role="group"
							aria-label={t("sideChat.messageTools")}
							className="flex min-w-0 flex-1 items-center gap-0.5"
						>
							<input
								ref={filePicker}
								type="file"
								multiple
								hidden
								onChange={(event) => {
									attach(Array.from(event.target.files ?? []));
									event.target.value = "";
								}}
							/>
							<Button
								type="button"
								variant="quiet"
								size="icon-sm"
								shape="pill"
								disabled={!ready || sending}
								aria-label={t("sideChat.attachAFile")}
								onClick={() => filePicker.current?.click()}
								className="shrink-0"
							>
								<Plus aria-hidden="true" className="size-icon-sm" />
							</Button>
							<TurnSettingsBar
								key={side.id}
								models={choices.models}
								harness={unified ? harness : undefined}
								agentSwitch={unified ? agentSwitch : undefined}
								configOptions={choices.configOptions}
								onChangeConfigOption={choices.configOptions ? (id, choice) => {
									if (!("value" in choice) || !choice.value) return;
									if (id === "effort") onSettings(side.model ?? "", choice.value);
									else onSettings(choice.value, "");
								} : undefined}
								settings={{ model: side.model, reasoningEffort: side.effort }}
								onChange={(next) => onSettings(next.model ?? "", next.reasoningEffort ?? "")}
								onClearEffort={unified && side.effort ? () => onSettings(side.model ?? "", "") : undefined}
								showApprovalMode={false}
								disabled={!ready || sending}
							/>
						</div>
						{dictationEnabled ? (
							<Button
								type="button"
								variant={dictating ? "primary" : "quiet"}
								size="icon-sm"
								shape="pill"
								disabled={!dictating && (!ready || sending)}
								// Keep focus in the editor, where the words appear.
								onMouseDown={(event) => event.preventDefault()}
								onPointerDown={
									hold.enabled && !dictating
										? (event) => {
												event.preventDefault();
												event.currentTarget.setPointerCapture(event.pointerId);
												holdStartedHere.current = hold.press();
												if (!holdStartedHere.current) return;
												editor.current?.focus();
												void dictationUpgrade.requestStart(dictation.toggle);
											}
										: undefined
								}
								onPointerUp={hold.enabled ? () => hold.release() : undefined}
								onPointerCancel={hold.enabled ? () => hold.release() : undefined}
								onLostPointerCapture={hold.enabled ? () => hold.release() : undefined}
								onClick={(event) => {
									// Only a pointer press that started the run is handled above; a click that
									// stops a keyboard-started recording still falls through.
									if (hold.enabled && event.detail !== 0 && holdStartedHere.current) {
										holdStartedHere.current = false;
										return;
									}
									hold.reset();
									editor.current?.focus();
									if (dictating) dictation.toggle();
									else void dictationUpgrade.requestStart(dictation.toggle);
								}}
								aria-label={dictating ? t("sideChat.stopDictation") : t("sideChat.dictate")}
								aria-pressed={dictating}
								className="shrink-0"
							>
								{dictating ? (
									<span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-current/10">
										<span className="size-2 rounded-(--radius-swatch) bg-current" />
									</span>
								) : (
									<Mic aria-hidden="true" className="size-icon-sm" />
								)}
							</Button>
						) : null}
						<Button
							type={running && !canSend ? "button" : "submit"}
							variant="primary"
							size="icon-sm"
							shape="pill"
							aria-label={running && !canSend ? t("sideChat.stopTurn") : t("sideChat.sendMessage")}
							onClick={running && !canSend ? onInterrupt : undefined}
							loading={sending && !running && !canSend}
							disabled={!running && !canSend}
						>
							{running && !canSend ? (
								<Square aria-hidden="true" className="size-icon-glyph fill-current" />
							) : (
								<ArrowUp aria-hidden="true" className="size-icon-sm" />
							)}
						</Button>
					</div>
				</form>
			</div>
			{dictationUpgrade.dialog}
		</div>
	);
}

async function sideFilePayload(file: File): Promise<OutgoingAttachment> {
	const mimeType = file.type || "application/octet-stream";
	// A large file is not read: staging streams it from disk to the daemon.
	if (file.size > INLINE_ATTACHMENT_BYTES) return { mimeType, data: "", file };
	return { mimeType, data: await readBlobAsBase64(file) };
}

async function sideImagePayloads(sessionId: string, staged: ChatDraftAttachment[], files: { path: string; file: File }[]) {
	const images = await Promise.all(staged.filter(file => /^image\/(png|jpeg|gif|webp)$/i.test(file.mimeType) && file.bytes <= INLINE_ATTACHMENT_BYTES).map(async saved => {
		const live = files.find(file => file.path === saved.path)?.file;
		if (live) return live.size <= INLINE_ATTACHMENT_BYTES ? sideFilePayload(live) : undefined;
		const response = await fetch(attachmentURL(getApiBaseUrl(), sessionId, saved.path));
		if (!response.ok) throw new Error(`Could not load attached image: ${saved.name}`);
		const blob = await response.blob();
		return blob.size <= INLINE_ATTACHMENT_BYTES ? sideFilePayload(new File([blob], saved.name, { type: saved.mimeType })) : undefined;
	}));
	return images.filter((image): image is OutgoingAttachment => image !== undefined);
}

function sameSides(previous: Side[], next: Side[]) {
	return previous.length === next.length && previous.every((side, index) => side === next[index] || JSON.stringify(side) === JSON.stringify(next[index]));
}

function tooManyAttachments(max: number) {
	return new AoError("SIDE_CHAT_TOO_MANY_ATTACHMENTS", appI18n.t("sideChat.tooManyAttachments", { max }));
}

export function useIndependentSideChats(
	sessionId: string,
	models: ChatModel[],
	skills: ChatSkill[],
	stageAttachments: (items: OutgoingAttachment[], signal?: AbortSignal) => Promise<string[]>,
	nativeImages: boolean,
	enabled = true,
	onNavigate?: (annotation: ChatAnnotationSummaryItem) => void,
	_onHide?: () => void,
	canCreate = true,
	// Releases a removed draft file's lease and renews the files a side draft
	// still holds; see useAttachmentLeases. Absent, staged files are only kept.
	updateAttachmentLeases?: (release: string[], renew?: string[]) => Promise<string[]>,
	backend: SideChatBackend = daemonSideChatBackend,
	composerOptions: SideComposerOptions = NO_COMPOSER_OPTIONS,
	/** What the main chat runs on now, a pick no turn has used included: a new side chat starts on it. */
	mainSettings?: { model?: string; reasoningEffort?: string },
	/** Whether the panel is on screen; the chat keeps it mounted behind a closed sidebar or another tab. */
	panelShown = true,
	onTabsChange?: (tabs: SideChatTabs) => void,
	docked = false,
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void,
) {
	const { t } = useTranslation();
	const translateDraft = useChatDraftTranslation();
	const [sides, setSidesState] = useState<Side[]>([]);
	const sidesRef = useRef(sides);
	const setSides = useCallback((update: Side[] | ((current: Side[]) => Side[])) => {
		const previous = sidesRef.current;
		const next = typeof update === "function" ? update(previous) : update;
		sidesRef.current = next;
		setSidesState(next);
		setActiveId(selected => selectedSideAfterUpdate(selected, previous, next));
	}, []);
	// The session whose side list has loaded, so "none yet" is not read as "none". A
	// surface reused for another session reads as unloaded until that session's list lands,
	// rather than reporting the previous session's list for one render.
	const [loadedFor, setLoadedFor] = useState<string>();
	const [activeId, setActiveId] = useState<string>();
	const [visible, setVisible] = useState(false);
	const panelShownRef = useRef(panelShown);
	panelShownRef.current = panelShown;
	const [liveSnapshot, setSnapshot] = useState<Snapshot>();
	const liveSnapshotRef = useRef(liveSnapshot);
	liveSnapshotRef.current = liveSnapshot;
	const retainedSnapshots = useRef(new Map<string, { snapshot: Snapshot; olderPages: Snapshot[] }>());
	const [snapshotRefreshKey, setSnapshotRefreshKey] = useState(0);
	const [older, setOlder] = useState<{ sideId?: string; pages: Snapshot[] }>({ pages: [] });
	const olderPages = useMemo(() => older.sideId === activeId ? older.pages : (activeId && retainedSnapshots.current.get(activeId)?.olderPages) || [], [older, activeId]);
	const olderPagesRef = useRef(olderPages);
	olderPagesRef.current = olderPages;
	const [drafts, setDraftsState] = useState<Record<string, SideChatDraft>>({});
	const draftsRef = useRef(drafts);
	const setDrafts = useCallback((update: Record<string, SideChatDraft> | ((current: Record<string, SideChatDraft>) => Record<string, SideChatDraft>)) => {
		const next = typeof update === "function" ? update(draftsRef.current) : update;
		draftsRef.current = next;
		setDraftsState(next);
	}, []);
	const draftLoads = useRef(new Map<string, { scope: object; saved?: SideChatDraft; ready: boolean; promise?: Promise<SideChatDraft> }>());
	const editedDraftText = useRef(new Set<string>());
	const recreations = useRef(new Map<string, Promise<void>>());
	const [, setRecreationRevision] = useState(0);
	const [pendingImages, setPendingImages] = useState<SideFile[]>([]);
	const [attachments, setAttachments] = useState<Record<string, { path: string; file: File }[]>>({});
	const [localEchos, setLocalEchos] = useState<Record<string, ConversationLocalEcho[]>>({});
	const localEchosRef = useRef(localEchos);
	const settingsWrites = useRef(new Map<string, Promise<{ error?: unknown }>>());
	const mainSettingsRef = useRef(mainSettings);
	mainSettingsRef.current = mainSettings;
	const [chosenSettings, setChosenSettings] = useState<Record<string, { model: string; effort: string }>>({});
	const updateSettingsRef = useRef<(sideId: string, model: string, effort: string) => Promise<unknown> | undefined>(() => undefined);
	const refreshSnapshotRef = useRef<(sideId: string) => Promise<void>>(async () => undefined);
	localEchosRef.current = localEchos;
	useEffect(() => {
		if (!liveSnapshot?.turns?.length) return;
		const id = liveSnapshot.side.id;
		const accepted = new Set(liveSnapshot.turns.map(turn => turn.clientMessageId));
		setLocalEchos(current => {
			const entries = current[id];
			if (!entries?.some(echo => accepted.has(echo.clientMessageId))) return current;
			return { ...current, [id]: entries.filter(echo => !accepted.has(echo.clientMessageId)) };
		});
	}, [liveSnapshot]);
	const [focusKey, setFocusKey] = useState(0);
	const [renameText, setRenameText] = useState<string>();
	const [renameId, setRenameId] = useState<string>();
	const renameIdRef = useRef(renameId);
	renameIdRef.current = renameId;
	const renameCancelled = useRef(false);
	type CloseDialog = { id: string; sideId: string; requestId: string; scope: { active: boolean } };
	const [confirmClose, setConfirmCloseState] = useState<CloseDialog>();
	const confirmCloseRef = useRef(confirmClose);
	const setConfirmClose = useCallback((update: CloseDialog | undefined | ((current: CloseDialog | undefined) => CloseDialog | undefined)) => {
		const next = typeof update === "function" ? update(confirmCloseRef.current) : update;
		confirmCloseRef.current = next;
		setConfirmCloseState(next);
	}, []);
	const tabRowRef = useRef<HTMLElement>(null);
	// The side transcript renders through the main chat's Timeline, which owns
	// selection, source navigation, and scroll follow. Same-side annotations from
	// the composer navigate through it.
	const timelineNavigationRef = useRef<((annotation: ChatAnnotationSummaryItem) => void) | null>(null);
	const [loadingOlder, setLoadingOlder] = useState(false);
	const [error, setError] = useState<string>();
	const [listError, setListError] = useState<string>();
	const [sideErrors, setSideErrors] = useState<Record<string, Record<string, string>>>({});
	const setSideError = useCallback((error?: { id: string; message: string; kind?: string }) => setSideErrors(current => {
		if (!error) return {};
		const kind = error.kind ?? "mutation";
		const owned = { ...current[error.id] };
		delete owned[kind];
		return { ...current, [error.id]: { ...owned, [kind]: error.message } };
	}), []);
	const clearSideError = useCallback((id: string, kind?: string) => setSideErrors(current => {
		if (!current[id] || (kind && !(kind in current[id]))) return current;
		const next = { ...current };
		if (!kind) delete next[id];
		else { next[id] = { ...next[id] }; delete next[id][kind]; }
		return next;
	}), []);
	const [pending, setPending] = useState(false);
	const [sendingRevision, setSendingRevision] = useState(0);
	const sendingRef = useRef(new Map<string, symbol>());
	const sending = Boolean(activeId && sendingRef.current.has(activeId));
	const [queuedEditors, setQueuedEditors] = useState<Record<string, { turnId: string; text: string }>>({});
	const editingTurnId = activeId ? queuedEditors[activeId]?.turnId : undefined;
	const editingText = activeId ? queuedEditors[activeId]?.text ?? "" : "";
	const activeIdRef = useRef(activeId);
	activeIdRef.current = activeId;
	// The open side's draft files are renewed whenever they change, so a draft
	// kept open does not lose them to lease expiry.
	const activeImages = pendingImages.filter(item => item.sideId === activeId);
	const activeDraftPaths = (activeId ? drafts[activeId]?.attachments ?? [] : []).map((file) => file.path).join("\n");
	// A file the daemon has already reclaimed (its draft expired or gave it up
	// elsewhere) is dropped from the draft, but only while the same side is
	// still the open one.
	useEffect(() => {
		if (!updateAttachmentLeases || !activeDraftPaths || !activeId) return;
		const sideId = activeId;
		let cancelled = false;
		void updateAttachmentLeases([], activeDraftPaths.split("\n")).then((missing) => {
			if (cancelled || activeIdRef.current !== sideId || !missing.length) return;
			const gone = new Set(missing);
			setDrafts((current) => {
				const draft = current[sideId];
				if (!draft?.attachments.some((file) => gone.has(file.path))) return current;
				return { ...current, [sideId]: { ...draft, attachments: draft.attachments.filter((file) => !gone.has(file.path)) } };
			});
			setAttachments((current) => current[sideId]?.some((item) => gone.has(item.path))
				? { ...current, [sideId]: current[sideId].filter((item) => !gone.has(item.path)) }
				: current);
		}).catch(() => undefined);
		return () => { cancelled = true; };
	}, [activeId, activeDraftPaths, updateAttachmentLeases, setDrafts]);
	const activationRevision = useRef({ id: activeId, revision: 0 });
	if (activationRevision.current.id !== activeId) {
		activationRevision.current = { id: activeId, revision: activationRevision.current.revision + 1 };
	}
	const [closeRevision, setCloseRevision] = useState(0);
	const closeProjection = useRef(emptyCloseProjection(sessionId));
	const closeInvocations = useRef(new Map<string, string>());
	const sideRevisions = useRef(new Map<string, number>());
	const projectClose = useCallback((next: SideCloseProjection) => {
		const previous = closeProjection.current;
		if (next === previous) return;
		const ids = new Set([...sidesRef.current.map(side => side.id), ...Object.keys(previous.entries), ...Object.keys(next.entries), ...Object.keys(previous.attempts), ...Object.keys(next.attempts)]);
		for (const id of ids) {
			if (canMutateSide(previous, id) !== canMutateSide(next, id) || closeStatus(previous, id) !== closeStatus(next, id) || previous.entries[id]?.version !== next.entries[id]?.version || previous.epoch !== next.epoch) {
				sideRevisions.current.set(id, (sideRevisions.current.get(id) ?? 0) + 1);
				if (activeIdRef.current === id && !canMutateSide(next, id)) {
					const loaded = liveSnapshotRef.current;
					if (loaded?.side.id === id) retainedSnapshots.current.set(id, { snapshot: loaded, olderPages: olderPagesRef.current });
					olderGeneration.current++;
					loadingOlderRef.current = false;
					setLoadingOlder(false);
				}
				if (!canMutateSide(next, id)) {
					sendingRef.current.delete(id);
					if (renameIdRef.current === id) {
						renameCancelled.current = true;
						renameIdRef.current = undefined;
						setRenameId(undefined);
						setRenameText(undefined);
					}
				}
			}
		}
		closeProjection.current = next;
		setCloseRevision(value => value + 1);
	}, []);
	// These are derived permission views, not independent lifecycle state.
	const closedSidesRef = { current: { has: (id: string) => closeStatus(closeProjection.current, id) === "closed" } };
	const closingSidesRef = { current: { has: (id: string) => !canMutateSide(closeProjection.current, id) } };
	const isClosing = (id: string) => closeInvocations.current.has(id) || closeStatus(closeProjection.current, id) === "closing";
	const closing = Boolean(confirmClose && (closeInvocations.current.get(confirmClose.sideId) === confirmClose.requestId || (closeProjection.current.attempts[confirmClose.sideId]?.requestId === confirmClose.requestId && closeProjection.current.attempts[confirmClose.sideId]?.busy)));
	const loadedSnapshot = liveSnapshot?.side.id === activeId ? liveSnapshot : activeId ? retainedSnapshots.current.get(activeId)?.snapshot : undefined;
	const listedSide = sides.find(side => side.id === activeId && canMutateSide(closeProjection.current, side.id));
	const unreadable = Boolean(activeId && sideErrors[activeId]?.read);
	const snapshot = useMemo<Snapshot | undefined>(() => loadedSnapshot ?? (listedSide && (listedSide.state === "draft" || !unreadable) ? { side: listedSide, turns: [], messages: [], activities: [], hasMore: false } : undefined), [loadedSnapshot, listedSide, unreadable]);
	const transcriptLoading = !loadedSnapshot && snapshot !== undefined && snapshot.side.state !== "draft";
	const lifecycleRevision = useRef(0);
	const listRequests = useRef(0);
	const appliedCloseStateRequest = useRef(0);
	const closeStateRequests = useRef(0);
	const appliedListRequest = useRef(0);
	const localCreates = useRef(new Map<string, Side>());
	// Rows recovered only from close state may learn their title after startup.
	// Once HTTP/create supplies a row, its label wins over the recovery copy.
	const closePlaceholders = useRef(new Set<string>());
	const queuedCloseSummary = useRef(new Map<string, SideCloseState>());
	const inventoryKnown = useRef(false);
	/** When the list last loaded; 0 when it has not, or its newest read failed. */
	const listLoadedAt = useRef(0);
	const closeWaiters = useRef(new Map<string, { sideId: string; expectedVersion: number; current: () => boolean; resolve: (state: SideCloseState) => void }>());
	const loadingOlderRef = useRef(false);
	const olderGeneration = useRef(0);
	const olderScope = useRef("");
	const nextOlderScope = JSON.stringify([sessionId, activeId, enabled]);
	if (olderScope.current !== nextOlderScope) {
		olderScope.current = nextOlderScope;
		olderGeneration.current++;
		loadingOlderRef.current = false;
	}
	useEffect(() => {
		setLoadingOlder(false);
	}, [sessionId, activeId, enabled]);
	const baseUrl = useSyncExternalStore(subscribeApiBaseUrl, getApiBaseUrl, getApiBaseUrl);
	const attachmentSource = backend === daemonSideChatBackend ? { sessionId, apiBaseUrl: baseUrl } : undefined;
	const [attachmentRevision, setAttachmentRevision] = useState(0);
	const sessionRef = useRef(sessionId);
	sessionRef.current = enabled ? sessionId : "";
	const creationScope = useMemo(() => ({ active: true, pending: new Set<symbol>(), answers: new Map<string, Promise<unknown>>() }), [sessionId, enabled, baseUrl, attachmentRevision]);
	const creationScopeRef = useRef(creationScope);
	creationScopeRef.current = creationScope;
	// Keep acknowledgements across receipt copies, within this controller generation.
	const acceptedDeliveries = useMemo(() => new Map<string, Set<string>>(), [creationScope]);
	const operationCurrent = useCallback((sideId: string) => {
		const scope = creationScopeRef.current;
		const revision = sideRevisions.current.get(sideId);
		return () => scope.active && creationScopeRef.current === scope && sessionRef.current === sessionId && revision === sideRevisions.current.get(sideId) && !closedSidesRef.current.has(sideId) && !closingSidesRef.current.has(sideId);
	}, [sessionId]);
	const loadDraft = useCallback((sideId: string): Promise<SideChatDraft> => {
		const scope = creationScopeRef.current;
		const available = operationCurrent(sideId);
		if (!available()) return Promise.reject(new Error("Side chat is no longer active."));
		const previous = draftLoads.current.get(sideId);
		if (previous?.scope === scope) {
			if (previous.ready) return Promise.resolve(draftsRef.current[sideId] ?? previous.saved!);
			if (previous.promise) return previous.promise;
		}
		const load: { scope: object; saved?: SideChatDraft; ready: boolean; promise?: Promise<SideChatDraft> } = { scope, ready: false };
		draftLoads.current.set(sideId, load);
		load.promise = (async () => {
			const { data, error } = await backend.readDraft(sessionId, sideId);
			if (error) throw error;
			if (!available() || draftLoads.current.get(sideId) !== load) throw new Error("Side chat is no longer active.");
			const saved = parseSideChatDraft(data?.contentJson ?? "");
			const next = mergeSideChatDraft(saved, draftsRef.current[sideId]);
			load.saved = saved;
			load.ready = true;
			setDrafts(current => ({ ...current, [sideId]: next }));
			clearSideError(sideId, "draft-read");
			return next;
		})().finally(() => {
			load.promise = undefined;
			if (!load.ready && draftLoads.current.get(sideId) === load) draftLoads.current.delete(sideId);
		});
		return load.promise;
	}, [sessionId, operationCurrent, setDrafts, clearSideError, backend]);
	// Capture local choices at Send, then fill in saved context when hydration ends.
	// Changes made during the wait belong to the next draft, not this submission.
	const loadSubmissionDraft = useCallback(async (sideId: string) => {
		const edited = draftsRef.current[sideId];
		const previous = draftLoads.current.get(sideId);
		const ready = previous?.scope === creationScopeRef.current && previous.ready;
		await loadDraft(sideId);
		return ready ? edited ?? emptySideChatDraft() : mergeSideChatDraft(draftLoads.current.get(sideId)!.saved!, edited);
	}, [loadDraft]);
	const acceptDelivery = useCallback(async (sideId: string, receipt: SideDeliveryReceipt, opening: boolean) => {
		const available = operationCurrent(sideId);
		const current = draftsRef.current[sideId];
		if (!available() || current?.pendingDelivery?.clientMessageId !== receipt.clientMessageId) return;
		const accepted = acceptedDeliveries.get(sideId) ?? new Set<string>();
		accepted.add(receipt.clientMessageId);
		acceptedDeliveries.set(sideId, accepted);
		const { pendingDelivery: _, ...rest } = current;
		const next: SideChatDraft = {
			...rest,
			followUp: undefined,
			text: !current.followUp && current.text === receipt.submitted.text ? "" : current.text,
			attachments: current.attachments.filter(file => !receipt.submitted.attachments.some(sent => JSON.stringify(sent) === JSON.stringify(file))),
			references: current.references.filter(ref => !receipt.submitted.references.some(sent => JSON.stringify(sent) === JSON.stringify(ref))),
			openingDelivery: opening ? {
				clientMessageId: receipt.clientMessageId, createdAt: receipt.createdAt,
				submitted: receipt.submitted,
				request: { text: receipt.request.text, clientMessageId: receipt.clientMessageId, resources: receipt.request.resources },
			} : current.openingDelivery,
			lastHandoffDelivery: receipt.handoff ? { ...receipt, failure: undefined, recreateRequired: undefined } : current.lastHandoffDelivery,
		};
		setDrafts(drafts => ({ ...drafts, [sideId]: next }));
		setAttachments(files => ({ ...files, [sideId]: (files[sideId] ?? []).filter(file => next.attachments.some(saved => saved.path === file.path)) }));
		clearSideError(sideId, "delivery");
		sendingRef.current.delete(sideId);
		setSendingRevision(version => version + 1);
		try {
			const saved = await backend.saveDraft(sessionId, sideId, JSON.stringify(next), available);
			if (saved.error) throw saved.error;
			if (available() && draftsRef.current[sideId] === next) clearSideError(sideId, "draft-save");
			if (available()) await backend.capture().catch(() => undefined);
		} catch (cause) {
			// The daemon already owns this message. A failed local save must never resend it.
			if (available()) setSideError({ id: sideId, message: apiErrorMessage(cause), kind: "draft-save" });
		}
	}, [sessionId, operationCurrent, setDrafts, clearSideError, setSideError, acceptedDeliveries, backend]);
	useEffect(() => {
		creationScope.active = true;
		closeInvocations.current.clear();
		setPending(false);
		sendingRef.current.clear();
		setSendingRevision(value => value + 1);
		olderGeneration.current++;
		loadingOlderRef.current = false;
		setLoadingOlder(false);
		return () => { creationScope.active = false; };
	}, [creationScope]);
	useEffect(() => {
		return backend.onConnectionChanged(() => {
			creationScopeRef.current.active = false;
			projectClose(unavailableCloseProjection(closeProjection.current, true));
			queuedCloseSummary.current.clear();
			setConfirmClose(undefined);
			setAttachmentRevision(value => value + 1);
		});
	}, [backend]);
	useEffect(() => {
		sessionRef.current = enabled ? sessionId : "";
		return () => { sessionRef.current = ""; };
	}, [sessionId, enabled]);
	// Before paint, so kept side chats show without a blank frame.
	useLayoutEffect(() => {
		projectClose(emptyCloseProjection(sessionId));
		queuedCloseSummary.current.clear();
		inventoryKnown.current = false;
		listLoadedAt.current = 0;
		retainedSnapshots.current.clear();
		localCreates.current.clear();
		closePlaceholders.current.clear();
		sideRevisions.current.clear();
		setSideError(undefined);
		lifecycleRevision.current++;
		setSides([]);
		setLoadedFor(undefined);
		setActiveId(undefined);
		setVisible(false);
		setSnapshot(undefined);
		setOlder({ pages: [] });
		setDrafts({});
		draftLoads.current.clear();
		editedDraftText.current.clear();
		recreations.current.clear();
		setAttachments({});
		setPendingImages([]);
		setLocalEchos({});
		settingsWrites.current.clear();
		setChosenSettings({});
		setRenameId(undefined);
		setRenameText(undefined);
		setConfirmClose(undefined);
		setQueuedEditors({});
		setError(undefined);
		setListError(undefined);
		setPending(false);
		const kept = enabled ? backend.kept?.(sessionId) : undefined;
		if (!kept) return;
		for (const snapshot of kept.snapshots) retainedSnapshots.current.set(snapshot.side.id, { snapshot, olderPages: [] });
		setSides(kept.sides);
		if (kept.sides.some(side => side.id === kept.activeId)) setActiveId(kept.activeId);
		setLoadedFor(sessionId);
	}, [sessionId, enabled]);
	useEffect(() => {
		if (enabled && loadedFor === sessionId) backend.keep?.(sessionId, sides, activeId);
	}, [sessionId, enabled, loadedFor, sides, activeId, backend]);

	const removeSide = useCallback((sideId: string) => {
		lifecycleRevision.current++;
		localCreates.current.delete(sideId);
		acceptedDeliveries.delete(sideId);
		closePlaceholders.current.delete(sideId);
		retainedSnapshots.current.delete(sideId);
		clearSideError(sideId);
		setQueuedEditors(current => { const next = { ...current }; delete next[sideId]; return next; });
		const current = sidesRef.current;
		const targetFocused = document.activeElement?.closest("[data-side-id]")?.getAttribute("data-side-id") === sideId;
		const scope = creationScopeRef.current;
		const remaining = current.filter(side => side.id !== sideId);
		setSides(remaining);
		setSnapshot(current => current?.side.id === sideId ? undefined : current);
		setDrafts(current => { const next = { ...current }; delete next[sideId]; return next; });
		setPendingImages(current => current.filter(item => item.sideId !== sideId));
		setAttachments(current => { const next = { ...current }; delete next[sideId]; return next; });
		setLocalEchos(current => { const next = { ...current }; delete next[sideId]; return next; });
		setChosenSettings(current => { const next = { ...current }; delete next[sideId]; return next; });
		setError(undefined);
		settingsWrites.current.delete(sideId);
		draftLoads.current.delete(sideId);
		editedDraftText.current.delete(sideId);
		setConfirmClose(current => current?.sideId === sideId ? undefined : current);
		if (targetFocused) window.setTimeout(() => {
			if (!scope.active || creationScopeRef.current !== scope || confirmCloseRef.current || document.activeElement !== document.body) return;
			const header = tabRowRef.current;
			(header?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-tab-strip-action] button:not(:disabled)') ?? header)?.focus();
		}, 0);
	}, [setSides, clearSideError, setConfirmClose, acceptedDeliveries]);

	const reconcileCloseSummary = useCallback((summary: SideCloseState, adoptEpoch = false) => {
		const previous = closeProjection.current;
		const next = applyCloseSummary(previous, summary, adoptEpoch);
		if (next === previous) return;
		projectClose(next);
		for (const waiter of closeWaiters.current.values()) {
			const entry = next.entries[waiter.sideId];
			if (waiter.current() && ((entry && entry.status !== "closing" && entry.version > waiter.expectedVersion) || next.recovery === "unavailable")) waiter.resolve(summary);
		}
		for (const entry of Object.values(next.entries)) {
			if (entry.status === "closed") { if (sidesRef.current.some(side => side.id === entry.id)) removeSide(entry.id); continue; }
			if (entry.status !== "rejected_open" && !sidesRef.current.some(side => side.id === entry.id)) {
				closePlaceholders.current.add(entry.id);
				setSides(current => [...current, { id: entry.id, sessionId: entry.sessionId, label: entry.label, state: "closing", mainConversationId: "", contextMode: "", hasWork: false, createdAt: "", updatedAt: "" }]);
			} else if (closePlaceholders.current.has(entry.id) && entry.label && sidesRef.current.some(side => side.id === entry.id && side.label !== entry.label)) {
				setSides(current => current.map(side => side.id === entry.id ? { ...side, label: entry.label } : side));
			}
			if (entry.status !== "closing") setConfirmClose(dialog => dialog?.sideId === entry.id && previous.attempts[entry.id]?.requestId === dialog.requestId && !next.attempts[entry.id] ? undefined : dialog);
		}
	}, [projectClose, removeSide, setSides, setConfirmClose]);

	const refreshList = useCallback(async (reportErrors = true) => {
		if (!enabled) return;
		const scope = creationScopeRef.current;
		const revision = lifecycleRevision.current;
		const request = ++listRequests.current;
		const current = () => scope.active && creationScopeRef.current === scope && sessionRef.current === sessionId && revision === lifecycleRevision.current && request > appliedListRequest.current;
		// A rename confirmed while this read is out shows over what it returns.
		const readStartedAt = renameReadStarted();
		try {
			const { data, error: requestError } = await backend.list(sessionId);
			if (!current()) return;
			appliedListRequest.current = request;
			listLoadedAt.current = 0;
			if (requestError) { if (reportErrors) setListError(apiErrorMessage(requestError)); return; }
			if (!Array.isArray(data?.sides)) { if (reportErrors) setListError("Could not load side chats."); return; }
			inventoryKnown.current = true;
			listLoadedAt.current = Date.now();
			setListError(undefined);
			const nextSides = data.sides.filter(side => !closedSidesRef.current.has(side.id)).map((side) => {
				const label = renamedTitle(sideChatRenameKey(sessionId, side.id), readStartedAt);
				return label === undefined || label === side.label ? side : { ...side, label };
			});
			for (const side of nextSides) closePlaceholders.current.delete(side.id);
			for (const [id, side] of localCreates.current) {
				if (nextSides.some(current => current.id === id)) localCreates.current.delete(id);
				else if (!closedSidesRef.current.has(id)) nextSides.push(side);
			}
			for (const side of sidesRef.current) {
				if (closingSidesRef.current.has(side.id) && !closedSidesRef.current.has(side.id) && !nextSides.some(current => current.id === side.id)) nextSides.push(side);
			}
			// The 2 s poll returns a fresh array; an unchanged list must not re-render the chat surface.
			if (!sameSides(sidesRef.current, nextSides)) setSides(nextSides);
			setLoadedFor(sessionId);
		} catch (cause) {
			if (current()) { appliedListRequest.current = request; listLoadedAt.current = 0; if (reportErrors) setListError(apiErrorMessage(cause)); }
		}
	}, [sessionId, enabled, setSides, creationScope, backend]);

	const refreshCloseState = useCallback(async () => {
		if (!enabled) return;
		const scope = creationScopeRef.current;
		const request = ++closeStateRequests.current;
		const current = () => scope.active && creationScopeRef.current === scope && sessionRef.current === sessionId && request > appliedCloseStateRequest.current;
		try {
			const summary = await withWatchdog(backend.closeState(sessionId), SIDE_CLOSE_QUERY_TIMEOUT_MS);
			if (!current()) return;
			appliedCloseStateRequest.current = request;
			const queued = queuedCloseSummary.current.get(summary.epoch);
			reconcileCloseSummary(queued && queued.epoch === summary.epoch && queued.revision > summary.revision ? queued : summary, true);
			for (const side of sidesRef.current) {
				if (canMutateSide(closeProjection.current, side.id)) clearSideError(side.id, "close-preflight");
			}
		} catch {
			if (current()) projectClose(unavailableCloseProjection(closeProjection.current));
		}
	}, [enabled, sessionId, creationScope, reconcileCloseSummary, projectClose, clearSideError, backend]);

	useEffect(() => {
		if (!enabled) return;
		const scope = creationScopeRef.current;
		const unsubscribe = backend.onCloseStateChanged(summary => {
			if (!scope.active || creationScopeRef.current !== scope || (summary.sessionId !== null && summary.sessionId !== sessionId)) return;
			const previous = queuedCloseSummary.current.get(summary.epoch);
			if (!previous || summary.revision > previous.revision) queuedCloseSummary.current.set(summary.epoch, summary);
			if (closeProjection.current.epoch) reconcileCloseSummary(summary);
			void refreshList();
		});
		void refreshCloseState();
		void refreshList();
		const poll = () => {
			if (typeof document !== "undefined" && document.hidden) return;
			void refreshCloseState();
			const quiet = !panelShownRef.current && !sidesRef.current.some((side) => side.hasWork);
			if (quiet && Date.now() - listLoadedAt.current < (backend.quietListPollMs ?? 0)) return;
			void refreshList();
		};
		const onVisibilityChange = () => {
			if (!document.hidden) {
				void refreshCloseState();
				void refreshList();
			}
		};
		const timer = window.setInterval(poll, 2000);
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			unsubscribe();
			window.clearInterval(timer);
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
		};
	}, [enabled, sessionId, creationScope, refreshCloseState, refreshList, reconcileCloseSummary, backend]);

	useEffect(() => {
		if (liveSnapshot && liveSnapshot.side.id === activeId && !closingSidesRef.current.has(activeId!)) {
			retainedSnapshots.current.set(liveSnapshot.side.id, { snapshot: liveSnapshot, olderPages });
		}
	}, [liveSnapshot, olderPages, activeId]);

	useEffect(() => {
		if (!enabled || !activeId) {
			setSnapshot(undefined);
			return;
		}
		if (closingSidesRef.current.has(activeId) || closedSidesRef.current.has(activeId)) return;
		let alive = true;
		const available = operationCurrent(activeId);
		let lastApplied = 0;
		let issued = 0;
		const refresh = async () => {
			if (!alive || !available()) return;
			const requestNumber = ++issued;
			const { data, error: requestError } = await backend.snapshot(sessionId, activeId);
			if (!alive || !available() || requestNumber < lastApplied) return;
			lastApplied = requestNumber;
			if (requestError) {
				setSideError({ id: activeId, message: apiErrorMessage(requestError), kind: "read" });
				return;
			}
			if (data?.snapshot) {
				const next = data.snapshot;
				const shown = liveSnapshotRef.current;
				const held = shown?.side.id === next.side.id ? shown : retainedSnapshots.current.get(next.side.id)?.snapshot;
				const continues = !next.hasMore || next.turns?.some((turn) => held?.turns?.some((known) => known.id === turn.id));
				// More turns arrived than one page holds: keeping the earlier ones would hide the gap.
				if (held && !continues) {
					olderGeneration.current++;
					loadingOlderRef.current = false;
					setLoadingOlder(false);
					setOlder({ sideId: next.side.id, pages: [] });
				}
				setSnapshot((live) => {
					const current = !continues ? undefined : live?.side.id === next.side.id ? live : held;
					if (!current) return next;
					// The latest page moves forward as turns arrive. Retain its
					// previously loaded tail so it cannot leave a gap above older pages.
					return {
						...next,
						hasMore: current.hasMore,
						turns: [
							...new Map([...(current.turns ?? []), ...(next.turns ?? [])].map((turn) => [turn.id, turn])).values(),
						].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
						messages: [
							...new Map(
								[...(current.messages ?? []), ...(next.messages ?? [])].map((message) => [message.id, message]),
							).values(),
						],
						activities: [
							...new Map(
								[...(current.activities ?? []), ...(next.activities ?? [])].map((activity) => [activity.id, activity]),
							).values(),
						],
					};
				});
				clearSideError(activeId, "read");
			}
		};
		const refreshSafely = () =>
			void refresh().catch((error) => {
				if (alive && available()) setSideError({ id: activeId, message: String(error), kind: "read" });
			});
		let timer = 0;
		const schedule = () => {
			window.clearTimeout(timer);
			timer = window.setTimeout(() => { pollSnapshot(); schedule(); }, backend.pollMs(stream?.live ?? Boolean(stream)));
		};
		refreshSafely();
		refreshSnapshotRef.current = async (sideId) => { if (sideId === activeId) await refresh(); };
		const stream = backend.watch(sessionId, activeId, baseUrl, () => { refreshSafely(); if (alive) schedule(); });
		const pollSnapshot = () => {
			if (typeof document !== "undefined" && document.hidden) return;
			refreshSafely();
		};
		const onVisibilityChange = () => {
			if (!document.hidden) refreshSafely();
		};
		schedule();
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
		return () => {
			alive = false;
			window.clearTimeout(timer);
			if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
			stream?.close();
		};
	}, [sessionId, activeId, baseUrl, snapshotRefreshKey, enabled, closeRevision, operationCurrent, creationScope, backend]);
	useEffect(() => {
		if (!liveSnapshot || liveSnapshot.side.id !== activeId || liveSnapshot.side.sessionId !== sessionId) return;
		const id = liveSnapshot.side.id;
		const load = draftLoads.current.get(id);
		const receipt = drafts[id]?.pendingDelivery;
		if (!receipt || !load?.ready || load.scope !== creationScope) return;
		// Attachment/excerpt-only sends get their display text from the daemon.
		const turn = liveSnapshot.turns?.find(turn => turn.clientMessageId === receipt.clientMessageId && (turn.text === receipt.request.text || !receipt.request.text.trim()));
		if (turn) void acceptDelivery(id, receipt, turn.id === liveSnapshot.side.openingTurnId);
	}, [liveSnapshot, activeId, sessionId, drafts, creationScope, closeRevision, acceptDelivery]);

	const loadOlder = useCallback(async () => {
		if (!activeId || !snapshot || loadingOlderRef.current || closingSidesRef.current.has(activeId)) return;
		const oldest = olderPages.at(-1)?.turns?.[0]?.createdAt ?? snapshot.turns?.[0]?.createdAt;
		if (!oldest) return;
		loadingOlderRef.current = true;
		setLoadingOlder(true);
		const generation = ++olderGeneration.current;
		const scope = olderScope.current;
		const available = operationCurrent(activeId);
		const current = () => available() && olderGeneration.current === generation && olderScope.current === scope;
		try {
			const { data, error: requestError } = await backend.snapshot(sessionId, activeId, { before: oldest, limit: 50 });
			if (!current()) return;
			if (requestError) {
				setSideError({ id: activeId, message: apiErrorMessage(requestError) });
				return;
			}
			if (data?.snapshot && current()) setOlder({ sideId: activeId, pages: [...olderPages, data.snapshot] });
		} catch (cause) {
			if (current()) setSideError({ id: activeId, message: apiErrorMessage(cause), kind: "draft" });
		} finally {
			if (current()) {
				loadingOlderRef.current = false;
				setLoadingOlder(false);
			}
		}
	}, [sessionId, activeId, snapshot, olderPages, operationCurrent, backend]);

	useEffect(() => {
		if (!activeId || !enabled || closingSidesRef.current.has(activeId) || closedSidesRef.current.has(activeId)) return;
		const available = operationCurrent(activeId);
		void loadDraft(activeId)
			.catch((error) => {
				if (available()) setSideError({ id: activeId, message: apiErrorMessage(error), kind: "draft-read" });
			});
	}, [sessionId, activeId, enabled, creationScope, closeRevision, operationCurrent, loadDraft]);

	const create = useCallback(
		async (excerpt?: ChatDraftExcerptReference, forceNew = false, idempotencyKey: string = crypto.randomUUID(),
			options?: { isCurrent?: () => boolean; shouldActivate: () => boolean }) => {
			if (!enabled) throw new Error("Side chats are currently available only for local Orchestrator-managed sessions.");
			if (!canCreate) throw new Error("The current provider does not support resumable side chats.");
			if (excerpt) {
				const sizeError = excerptSizeError([excerpt]);
				if (sizeError) throw new Error(sizeError);
			}
			const owned = () => creationScope.active && creationScopeRef.current === creationScope && sessionRef.current === sessionId;
			const current = () => owned() && (options?.isCurrent?.() ?? true);
			if (!current()) throw new Error("Side chat is no longer active.");
			const activation = activationRevision.current.revision;
			const request = Symbol();
			creationScope.pending.add(request);
			setPending(true);
			setError(undefined);
			try {
				const { data, error: requestError } = await backend.create(sessionId, {
					idempotencyKey,
					forceNew,

					reference: excerpt
						? {
								conversationId: excerpt.conversationId,
								messageId: excerpt.messageId,
								revision: excerpt.revision,
								text: excerpt.text,
								snapshot: excerpt.snapshot,
							}
						: undefined,
				});
				if (requestError || !data) throw requestError;
				const available = () => current() && !["closing", "unconfirmed", "cleanup_pending", "closed"].includes(closeStatus(closeProjection.current, data.side.id) ?? "");
				if (!available())
					throw new Error("Side chat is no longer active.");
				void backend.capture().catch(() => undefined);
				if (!available()) throw new Error("Side chat is no longer active.");
				if (excerpt) {
					if (!canMutateSide(closeProjection.current, data.side.id)) throw new Error("Side chat status is unavailable.");
					// An unconfirmed create can recover an existing, inactive side. Load
					// its draft before appending, and save without focusing any composer.
					const draft = await loadDraft(data.side.id);
					if (!available()) throw new Error("Side chat is no longer active.");
					// Commit a functional merge before saving: another side (or this
					// one) may have an edit queued in the same React batch as the read.
					const loadedDraft = draft;
					let nextDraft = loadedDraft;
					let appendError: string | undefined;
					flushSync(() => setDrafts(currentDrafts => {
						const latest = currentDrafts[data.side.id] ?? loadedDraft;
						const result = appendReference(latest, excerpt);
						appendError = result.error;
						if (appendError) return currentDrafts;
						nextDraft = result.draft;
						return { ...currentDrafts, [data.side.id]: nextDraft };
					}));
					if (!available()) throw new Error("Side chat is no longer active.");
					if (appendError) throw new Error(appendError);
					const { error: draftError } = await backend.saveDraft(sessionId, data.side.id, JSON.stringify(nextDraft), available);
					if (draftError) throw draftError;
					if (!available()) throw new Error("Side chat is no longer active.");
				}
				const main = mainSettingsRef.current;
				const inherits = main?.model && data.side.state === "draft" && !sidesRef.current.some(side => side.id === data.side.id)
					&& (data.side.model !== main.model || (data.side.effort ?? "") !== (main.reasoningEffort ?? ""));
				lifecycleRevision.current++;
				localCreates.current.set(data.side.id, data.side);
				closePlaceholders.current.delete(data.side.id);
				setSides((current) =>
					current.some((side) => side.id === data.side.id)
						? current.map((side) => (side.id === data.side.id ? data.side : side))
						: [...current, data.side],
				);
				if (inherits) {
					void updateSettingsRef.current(data.side.id, main.model!, main.reasoningEffort ?? "");
					const write = settingsWrites.current.get(data.side.id);
					const forget = () => { if (settingsWrites.current.get(data.side.id) === write) settingsWrites.current.delete(data.side.id); };
					void write?.then(result => { if (result.error) forget(); }, forget);
				}
				if (activationRevision.current.revision === activation && (options?.shouldActivate() ?? true)) {
					setActiveId(data.side.id);
					setVisible(true);
					setFocusKey((key) => key + 1);
				}
				return { id: data.side.id };
			} catch (cause) {
				if (current()) setError(apiErrorMessage(cause));
				throw cause;
			} finally {
				creationScope.pending.delete(request);
				if (owned()) setPending(creationScope.pending.size > 0);
			}
		},
		[sessionId, enabled, canCreate, creationScope, loadDraft, backend],
	);

	const updateDraft = useCallback((sideId: string, text: string) => {
		if (closingSidesRef.current.has(sideId) || closedSidesRef.current.has(sideId)) return;
		// The editor mounts before its draft read completes. Its initial empty
		// value must not replace staged attachments or a recovered delivery.
		if (!text && !Object.hasOwn(draftsRef.current, sideId)) return;
		if (text !== (draftsRef.current[sideId]?.text ?? "")) editedDraftText.current.add(sideId);
		setDrafts((current) => ({
			...current,
			[sideId]: {
				...(current[sideId] ?? emptySideChatDraft()),
				text,
				followUp: sendingRef.current.has(sideId) || Boolean(current[sideId]?.pendingDelivery || current[sideId]?.pendingCommand) || undefined,
			},
		}));
	}, []);
	const replaceDraft = useCallback(
		async (sideId: string, draft: SideChatDraft) => {
			if (closingSidesRef.current.has(sideId) || closedSidesRef.current.has(sideId)) throw new Error("Side chat is closing.");
			const available = operationCurrent(sideId);
			if (!available()) return;
			await loadDraft(sideId);
			if (!available()) return;
			const next = {
				...draft,
				pendingDelivery: draftsRef.current[sideId]?.pendingDelivery,
				pendingCommand: draftsRef.current[sideId]?.pendingCommand,
				lastHandoffDelivery: draftsRef.current[sideId]?.lastHandoffDelivery,
				openingDelivery: draftsRef.current[sideId]?.openingDelivery,
			};
			// Apply the edit before awaiting I/O so its response cannot overwrite a newer receipt.
			draftsRef.current = { ...draftsRef.current, [sideId]: next };
			setDrafts((current) => ({ ...current, [sideId]: next }));
			setAttachments((current) => ({ ...current, [sideId]: [] }));
			setFocusKey((key) => key + 1);
			try {
				const { error: requestError } = await backend.saveDraft(sessionId, sideId, JSON.stringify(next), available);
				if (!available()) return;
				if (requestError) throw requestError;
				await backend.capture();
			} catch (cause) { if (available()) throw cause; }
		},
		[sessionId, operationCurrent, loadDraft, backend],
	);

	const addReference = useCallback(async (sideId: string, excerpt: ChatDraftExcerptReference) => {
		if (closingSidesRef.current.has(sideId) || closedSidesRef.current.has(sideId)) throw new Error("Side chat is closing.");
		const available = operationCurrent(sideId);
		if (!available()) return;
		await loadDraft(sideId);
		if (!available()) return;
		const draft = draftsRef.current[sideId] ?? emptySideChatDraft();
		const result = appendReference(draft, excerpt);
		if (result.error) throw new Error(result.error);
		draftsRef.current = { ...draftsRef.current, [sideId]: result.draft };
		setDrafts(current => ({ ...current, [sideId]: result.draft }));
		try {
			const { error: requestError } = await backend.saveDraft(sessionId, sideId, JSON.stringify(result.draft), available);
			if (!available()) return;
			if (requestError) throw requestError;
			setFocusKey(key => key + 1);
		} catch (cause) { if (available()) throw cause; }
	}, [sessionId, operationCurrent, loadDraft, backend]);

	// Uploads still staging per side; a send waits for them so pasted files join the question.
	const stagingRef = useRef(new Map<string, Set<Promise<boolean>>>());
	const stagingFiles = useRef(new Set<SideFile>());
	const settleStaging = useCallback(async (sideId: string) => {
		const pending = [...(stagingRef.current.get(sideId) ?? [])];
		return (await Promise.all(pending)).every(Boolean);
	}, []);
	const stageFiles = useCallback(
		async (sideId: string, files: SideFile[], signal: AbortSignal): Promise<boolean> => {
			const available = operationCurrent(sideId);
			const reserved = stagingFiles.current;
			try {
				await loadDraft(sideId);
				if (!available()) return false;
				const picked = files.filter(({ controller }) => !controller.signal.aborted);
				if (!picked.length) return true;
				const max = backend.maxAttachments;
				const ahead = [...reserved].filter(item => item.sideId === sideId).length;
				if (max !== undefined && (draftsRef.current[sideId]?.attachments.length ?? 0) + ahead + picked.length > max) throw tooManyAttachments(max);
				for (const item of picked) reserved.add(item);
				const prepared = await Promise.all(picked.map(async ({ file, controller }) => {
					try {
						const payload = await raceAbort(sideFilePayload(file), controller.signal);
						return { file, signal: controller.signal, payload: { ...payload, name: file.name } };
					} catch (cause) {
						if (!controller.signal.aborted) throw cause;
						return undefined;
					}
				}));
				if (!available()) return false;
				const uploading = prepared.flatMap(item => item && !item.signal.aborted ? [item] : []);
				if (!uploading.length) return true;
				const paths = await stageAttachments(uploading.map(({ payload }) => payload), signal);
				const dropped = paths.filter((_, index) => uploading[index]?.signal.aborted);
				if (dropped.length) void updateAttachmentLeases?.(dropped).catch(() => undefined);
				if (!available()) return false;
				if (paths.length !== uploading.length) throw new Error("Could not stage every attached file.");
				const kept = uploading.flatMap(({ file, signal }, index) => signal.aborted ? [] : [{ file, path: paths[index]! }]);
				if (!kept.length) return true;
				setDrafts((current) => ({
					...current,
					[sideId]: {
						...(current[sideId] ?? emptySideChatDraft()),
						attachments: [
							...(current[sideId]?.attachments ?? []),
							...kept.map(({ file, path }) => ({
								id: crypto.randomUUID(),
								path,
								name: file.name,
								mimeType: file.type || "application/octet-stream",
								bytes: file.size,
							})),
						],
					},
				}));
				setAttachments((current) => ({
					...current,
					[sideId]: [...(current[sideId] ?? []), ...kept],
				}));
				return true;
			} catch (cause) {
				if (files.every(({ controller }) => controller.signal.aborted)) return true;
				if (available()) setSideError({ id: sideId, message: apiErrorMessage(cause) });
				return false;
			} finally {
				for (const item of files) reserved.delete(item);
			}
		},
		[stageAttachments, operationCurrent, loadDraft, backend, updateAttachmentLeases],
	);
	const attachFiles = useCallback(
		async (sideId: string, files: File[]) => {
			if (files.length === 0 || closingSidesRef.current.has(sideId) || closedSidesRef.current.has(sideId)) return;
			const batch = files.map((file) => ({ sideId, file, controller: new AbortController() }));
			const images = batch.filter(({ file }) => sideImage(file));
			if (images.length) setPendingImages(current => [...current, ...images]);
			const upload = new AbortController();
			for (const item of images) {
				item.controller.signal.addEventListener("abort", () => {
					stagingFiles.current.delete(item);
					if (batch.every(file => file.controller.signal.aborted)) upload.abort();
				}, { once: true });
			}
			const staging = raceAbort(stageFiles(sideId, batch, upload.signal), upload.signal).catch(() => upload.signal.aborted);
			const pending = stagingRef.current.get(sideId) ?? new Set<Promise<boolean>>();
			pending.add(staging);
			stagingRef.current.set(sideId, pending);
			await staging;
			if (images.length) setPendingImages(current => current.filter(item => !images.includes(item)));
			pending.delete(staging);
			if (pending.size === 0 && stagingRef.current.get(sideId) === pending) stagingRef.current.delete(sideId);
		},
		[stageFiles],
	);

	useEffect(() => {
		if (!activeId || drafts[activeId] === undefined || closingSidesRef.current.has(activeId)) return;
		const available = operationCurrent(activeId);
		const draft = drafts[activeId];
		const save = () => {
			if (!available() || (sendingRef.current.has(activeId) && activeIdRef.current === activeId && sessionRef.current === sessionId)) return;
			const load = draftLoads.current.get(activeId);
			if (!load?.ready || load.scope !== creationScopeRef.current) return;
			const currentDraft = draftsRef.current[activeId] ?? draft;
			void backend.saveDraft(sessionId, activeId, JSON.stringify(currentDraft), available)
				.then(({ error: requestError }) => {
					if (requestError) throw requestError;
					if (available() && draftsRef.current[activeId] === currentDraft) clearSideError(activeId, "draft-save");
					if (available()) return backend.capture();
					return;
				})
				.catch((cause) => {
					if (available())
						setSideError({ id: activeId, message: apiErrorMessage(cause), kind: "draft-save" });
				});
		};
		const timer = window.setTimeout(() => {
			save();
		}, 350);
		return () => {
			window.clearTimeout(timer);
			if (
				!closedSidesRef.current.has(activeId) &&
				(activeIdRef.current !== activeId || sessionRef.current !== sessionId)
			)
				save();
		};
	}, [sessionId, activeId, drafts, sendingRevision, closeRevision, operationCurrent, clearSideError, backend]);

	const cancelHandoff = useCallback(async (sideId: string) => {
		const pending = draftsRef.current[sideId]?.pendingCommand;
		if (!pending || sendingRef.current.has(sideId) || closedSidesRef.current.has(sideId) || closingSidesRef.current.has(sideId)) return;
		const token = Symbol();
			sendingRef.current.set(sideId, token);
		setSendingRevision(version => version + 1);
		const command = { ...pending, cancelRequested: true };
		const available = operationCurrent(sideId);
		const apply = (remove: boolean) => {
			if (!available()) throw new Error("Side chat is no longer active.");
			const current = draftsRef.current[sideId];
			if (!current || (current.pendingCommand && current.pendingCommand.creationKey !== command.creationKey)) throw new Error("Side chat handoff changed.");
			const { pendingCommand: _, ...rest } = current;
			const next = remove ? rest : { ...rest, pendingCommand: command };
			draftsRef.current = { ...draftsRef.current, [sideId]: next };
			setDrafts(current => ({ ...current, [sideId]: next }));
			return next;
		};
		const persist = async (draft: SideChatDraft) => {
			const saved = await backend.saveDraft(sessionId, sideId, JSON.stringify(draft), available);
			if (saved.error) throw saved.error;
			await backend.capture();
		};
		try {
			// A remount/crash after this capture can only finish cancellation, never send.
			await persist(apply(false));
			await persist(apply(true));
			if (available()) clearSideError(sideId, "delivery");
		} catch (cause) {
			if (available()) {
				if (!draftsRef.current[sideId]?.pendingCommand || draftsRef.current[sideId].pendingCommand?.creationKey === command.creationKey) apply(false); // Preserve newer edits and cancellation intent.
				setSideError({ id: sideId, message: apiErrorMessage(cause), kind: "delivery" });
			}
		} finally {
			if (sendingRef.current.get(sideId) === token) sendingRef.current.delete(sideId);
			setSendingRevision(version => version + 1);
		}
	}, [sessionId, backend]);

	const send = useCallback(
		async (
			sideId: string,
			text: string,
			extraAttachments: { mimeType: string; data: string }[] = [],
			overrideReferences?: ChatDraftExcerptReference[],
			propagateError = false,
			handoffClientMessageId?: string,
			preparedReceipt?: SideDeliveryReceipt,
			canDispatch?: () => boolean,
		): Promise<void> => {
			// Pasted or picked files still uploading belong to this question; a failed upload keeps it unsent.
			if (!preparedReceipt && !(await settleStaging(sideId))) {
				if (propagateError) throw new AoError("SIDE_CHAT_STAGING_FAILED", "Could not stage every attached file.");
				return;
			}
			if (!preparedReceipt && draftsRef.current[sideId]?.pendingCommand?.cancelRequested) { await cancelHandoff(sideId); return; }
			if (closingSidesRef.current.has(sideId) || closedSidesRef.current.has(sideId)) {
				if (propagateError) throw new Error("Side chat is closing.");
				return;
			}
			const btw = preparedReceipt ? null : /^\/btw(?:\s+|$)/i.exec(text);
			if (!preparedReceipt && (btw || (!text && draftsRef.current[sideId]?.pendingCommand))) {
				if (sendingRef.current.has(sideId)) return;
				const token = Symbol();
			sendingRef.current.set(sideId, token);
				setSendingRevision((version) => version + 1);
				let command = draftsRef.current[sideId]?.pendingCommand;
				const available = operationCurrent(sideId);
				const persist = async () => {
					if (!available()) throw new Error("Side chat is no longer active.");
					const next = { ...(draftsRef.current[sideId] ?? emptySideChatDraft()), pendingCommand: command };
					draftsRef.current = { ...draftsRef.current, [sideId]: next };
					setDrafts((current) => ({ ...current, [sideId]: next }));
					const saved = await backend.saveDraft(sessionId, sideId, JSON.stringify(next), available, true);
					if (saved.error) throw saved.error;
					await backend.capture();
				};
				try {
					const draft = await loadSubmissionDraft(sideId);
					if (!available()) return;
					command = draft.pendingCommand;
					if (command?.cancelRequested) {
						if (sendingRef.current.get(sideId) === token) sendingRef.current.delete(sideId);
						await cancelHandoff(sideId);
						return;
					}
					if (draft.pendingDelivery || (command && text && text !== command.receipt.submitted.text))
						throw new Error("Retry the original handoff before sending another question.");
					if (!command) {
						if (backend.maxAttachments !== undefined && draft.attachments.length + extraAttachments.length > backend.maxAttachments) throw tooManyAttachments(backend.maxAttachments);
						const submitted = { text, attachments: [...draft.attachments], references: fitExcerptContext((overrideReferences ?? draft.references).map(upgradeExcerpt), text, LOCAL_CHAT_MESSAGE_BYTES) };
						const parentId = sides.find((side) => side.id === sideId)?.mainConversationId;
						if (submitted.references.some((ref) => ref.conversationId !== parentId))
							throw new Error("References from another side cannot be transferred. Remove them before creating a new side.");
						const images = nativeImages ? [...extraAttachments, ...await sideImagePayloads(sessionId, draft.attachments, attachments[sideId] ?? [])] : [];
						if (!available()) return;
						const staged = extraAttachments.length ? await stageAttachments(extraAttachments) : [];
						if (staged.length !== extraAttachments.length) throw new Error("Could not stage every attached file.");
						const clientMessageId = crypto.randomUUID();
						command = {
							creationKey: crypto.randomUUID(),
							receipt: {
								clientMessageId, submitted,
								request: {
									clientMessageId,
									text: text.slice(btw?.[0].length ?? 0).trim(),
									resources: [...submitted.attachments.map((file) => file.path), ...staged].map((path) => ({ uri: path, name: path.split(/[\\/]/).at(-1) || "Attachment" })),
									attachments: nativeImages ? images : [],
									references: submitted.references.map(({ conversationId, messageId, revision, text, comment, snapshot, id, order }) => ({ conversationId, messageId, revision, text, comment, snapshot, id, order })),
								},
							},
						};
					}
					await persist();
					if (!available()) return;
					if (!command.destinationId) {
						const destination = await create(undefined, true, command.creationKey);
						command = { ...command, destinationId: destination.id };
						await persist();
					}
					if (!available()) return;
					if (!command.accepted) {
						const request = command.receipt.request;
						if (request.text || request.resources?.length || request.attachments?.length || request.references?.length)
							await send(command.destinationId!, request.text, [], [], true, command.receipt.clientMessageId, command.receipt, available);
						command = { ...command, accepted: true };
						await persist();
					}
					if (!available()) return;
					const current = draftsRef.current[sideId];
					const original = command.receipt.submitted;
					const { pendingCommand: _, ...rest } = current;
					const next = {
						...rest,
						followUp: undefined,
						text: !current.followUp && current.text === original.text ? "" : current.text,
						attachments: current.attachments.filter((file) => !original.attachments.some((submitted) => JSON.stringify(submitted) === JSON.stringify(file))),
						references: current.references.filter((reference) => !original.references.some((submitted) => JSON.stringify(submitted) === JSON.stringify(reference))),
					};
					draftsRef.current = { ...draftsRef.current, [sideId]: next };
					setDrafts((current) => ({ ...current, [sideId]: next }));
					const saved = await backend.saveDraft(sessionId, sideId, JSON.stringify(next), available);
					if (saved.error) {
						await persist();
						throw saved.error;
					}
					setAttachments((current) => ({
						...current,
						[sideId]: (current[sideId] ?? []).filter(({ path }) => !original.attachments.some((submitted) => submitted.path === path)),
					}));
					await backend.capture().catch(() => undefined);
				} catch (cause) {
					if (available()) setSideError({ id: sideId, message: apiErrorMessage(cause), kind: "delivery" });
					if (propagateError) throw cause;
				} finally {
					if (sendingRef.current.get(sideId) === token) sendingRef.current.delete(sideId);
					setSendingRevision((version) => version + 1);
				}
				return;
			}
			if (draftsRef.current[sideId]?.pendingCommand) {
				const cause = new Error("Retry the original handoff before sending another question.");
				setSideError({ id: sideId, message: cause.message, kind: "delivery" });
				if (propagateError) throw cause;
				return;
			}

			if (sendingRef.current.has(sideId)) {
				if (propagateError) throw new Error("Side chat delivery is still in progress. Try again after it finishes.");
				return;
			}
			const available = operationCurrent(sideId);
			const dispatchAvailable = () => {
				if (available()) return true;
				if (propagateError) throw new Error("Side chat is no longer active.");
				return false;
			};
			if (!dispatchAvailable()) return;
			const token = Symbol();
			sendingRef.current.set(sideId, token);
			setSendingRevision((version) => version + 1);
			clearSideError(sideId, "delivery");
			const sendScope = creationScopeRef.current;
			let dispatchStarted = false;
			const submittedSettings = settingsWrites.current.get(sideId);
			let failureKind: "rejected" | "unconfirmed" = "unconfirmed";
			let receipt = draftsRef.current[sideId]?.pendingDelivery ?? preparedReceipt;
			let inheritedReceipt = Boolean(receipt);
			const existingEchos = localEchosRef.current[sideId] ?? [];
			const currentSnapshot = liveSnapshotRef.current?.side.id === sideId ? liveSnapshotRef.current : retainedSnapshots.current.get(sideId)?.snapshot;
			const listed = sidesRef.current.find(side => side.id === sideId);
			const draftOpening = listed?.state === "draft" && !currentSnapshot?.turns?.length;
			const previousOpening = draftOpening ? existingEchos.find(echo => echo.opening && !echo.turnId) : undefined;
			let deliveryId = receipt?.clientMessageId ?? handoffClientMessageId ?? previousOpening?.clientMessageId ?? crypto.randomUUID();
			const sentAt = receipt?.createdAt ?? previousOpening?.createdAt ?? new Date().toISOString();
			const opening = draftOpening && (!existingEchos.length || Boolean(previousOpening));
			const echo: ConversationLocalEcho = {
				clientMessageId: deliveryId, text: receipt?.request.text || text, createdAt: sentAt, opening,
				queued: !opening && Boolean((currentSnapshot ? sideQueue(currentSnapshot, backend.supports.retry).busy : listed?.hasWork) || existingEchos.some(entry => !currentSnapshot?.turns?.some(turn => turn.clientMessageId === entry.clientMessageId))),
				excerpts: overrideReferences ?? draftsRef.current[sideId]?.references,
			};
			const updateEcho = (update: Partial<ConversationLocalEcho>) => {
				if (!available()) return;
				const entries = localEchosRef.current[sideId] ?? [];
				const previous = entries.find(entry => entry.clientMessageId === echo.clientMessageId);
				const next = [...entries.filter(entry => entry.clientMessageId !== echo.clientMessageId), { ...echo, ...previous, ...update }];
				localEchosRef.current = { ...localEchosRef.current, [sideId]: next };
				setLocalEchos(localEchosRef.current);
			};
			updateEcho({ text: echo.text, excerpts: echo.excerpts, delivery: undefined });
			try {
				const draft = await loadSubmissionDraft(sideId);
				if (!dispatchAvailable()) return;
				if (receipt && acceptedDeliveries.get(sideId)?.has(receipt.clientMessageId)) return;
				receipt = draft.pendingDelivery ?? preparedReceipt;
				if (receipt && acceptedDeliveries.get(sideId)?.has(receipt.clientMessageId)) return;
				inheritedReceipt = Boolean(receipt);
				if (receipt && receipt.clientMessageId !== deliveryId) {
					const entries = localEchosRef.current[sideId] ?? [];
					localEchosRef.current = { ...localEchosRef.current, [sideId]: entries.filter(entry => entry.clientMessageId !== deliveryId) };
					deliveryId = receipt.clientMessageId;
					echo.clientMessageId = deliveryId;
				}
				updateEcho({ text: receipt?.request.text ?? text, excerpts: receipt?.submitted.references ?? overrideReferences ?? draft.references, createdAt: receipt?.createdAt ?? sentAt });
				if (draft.pendingCommand) throw new Error("Retry the original handoff before sending another question.");
				if (!receipt && handoffClientMessageId && draft.lastHandoffDelivery?.clientMessageId === handoffClientMessageId)
					receipt = draft.lastHandoffDelivery;
				inheritedReceipt = Boolean(receipt);
				if (receipt && handoffClientMessageId && receipt.clientMessageId !== handoffClientMessageId)
					throw new Error("This side chat has a different pending delivery.");
				const files = attachments[sideId] ?? [];
				if (!receipt) {
					if (backend.maxAttachments !== undefined && draft.attachments.length + extraAttachments.length > backend.maxAttachments) throw tooManyAttachments(backend.maxAttachments);
					const imagePayloads = [
						...extraAttachments,
						...nativeImages ? await sideImagePayloads(sessionId, draft.attachments, files) : [],
					];
					if (!dispatchAvailable()) return;
					const paths = extraAttachments.length ? await stageAttachments(extraAttachments) : [];
					if (paths.length !== extraAttachments.length) throw new Error("Could not stage every attached file.");
					const allPaths = [...draft.attachments.map((file) => file.path), ...paths];

					const clientMessageId = deliveryId;
					receipt = {
						clientMessageId, createdAt: sentAt,
						submitted: {
							text,
							attachments: draft.attachments,
							references: overrideReferences ?? draft.references,
						},
						request: {
							text,
							resources: allPaths.map((path) => ({
								uri: path,
								name: path.split(/[\\/]/).at(-1) || "Attachment",
							})),
							clientMessageId,
							attachments: nativeImages ? imagePayloads : [],
							references: fitExcerptContext((overrideReferences ?? draft.references).map(upgradeExcerpt), text, LOCAL_CHAT_MESSAGE_BYTES).map((ref) => ({
								conversationId: ref.conversationId,
								messageId: ref.messageId,
								revision: ref.revision,
								text: ref.text, comment: ref.comment, snapshot: ref.snapshot, id: ref.id, order: ref.order,
							})),
						},
					};
				}
				if (!dispatchAvailable()) return;
				const frozen = { ...receipt, failure: undefined, handoff: receipt.handoff || Boolean(handoffClientMessageId) || undefined };
				receipt = frozen;
				const pending = {
					...(draftsRef.current[sideId] ?? draft),
					pendingDelivery: frozen,
				};
				draftsRef.current = { ...draftsRef.current, [sideId]: pending };
				setDrafts((current) => ({
					...current,
					[sideId]: { ...(current[sideId] ?? draft), pendingDelivery: frozen },
				}));
				// Persist the receipt before dispatch so reconnect can retry the exact request.
				const saved = await backend.saveDraft(sessionId, sideId, JSON.stringify(pending), available, true);
				if (saved.error) throw saved.error;
				await backend.capture();
				const settings = await submittedSettings;
				if (settings?.error) throw settings.error;
				if (acceptedDeliveries.get(sideId)?.has(frozen.clientMessageId)) return;
				if (!available() || (canDispatch && !canDispatch())) {
					if (propagateError) throw new Error("Side chat is no longer active.");
					return;
				}
				dispatchStarted = true;
				const { data: accepted, error: requestError, response } = await backend.send(sessionId, sideId, frozen.request);
				if (acceptedDeliveries.get(sideId)?.has(frozen.clientMessageId)) return;
				if (!available()) {
					if (propagateError && requestError) throw requestError;
					return;
				}
				if (requestError) {
					// A rejected opening still owns its question and files. Repairable
					// conflicts retry that receipt; invalid input recreates an editable draft.
					const code = typeof requestError === "object" && "code" in requestError ? requestError.code : undefined;
					let conflictConfirmed = false;
					if (code === "CHAT_SIDE_IDEMPOTENCY_CONFLICT") {
						const result = await backend.snapshot(sessionId, sideId);
						if (!available()) return;
						conflictConfirmed = Boolean(result.data?.snapshot?.turns?.some(turn => turn.clientMessageId === deliveryId));
						if (conflictConfirmed) void refreshSnapshotRef.current(sideId).catch(() => undefined);
					}
					const rejected = conflictConfirmed || Boolean(response && response.status < 500 && response.status !== 408 && response.status !== 429 && code !== "CHAT_SIDE_IDEMPOTENCY_CONFLICT");
					failureKind = rejected ? "rejected" : "unconfirmed";
					if (opening && (response?.status === 400 || code === "CHAT_SIDE_UNSUPPORTED" || code === "CHAT_SIDE_RECREATE_REQUIRED")) {
						setDrafts(current => {
							const d = current[sideId];
							return d?.pendingDelivery === frozen ? { ...current, [sideId]: { ...d, pendingDelivery: { ...frozen, recreateRequired: true } } } : current;
						});
					} else if (rejected && !opening || conflictConfirmed) {
						localEchosRef.current = { ...localEchosRef.current, [sideId]: (localEchosRef.current[sideId] ?? []).filter(entry => entry.clientMessageId !== deliveryId) };
						setLocalEchos(localEchosRef.current);
						setDrafts((current) => {
							const d = current[sideId];
							if (!d || d.pendingDelivery !== frozen) return current;
							const { pendingDelivery: _, ...rest } = d;
							return { ...current, [sideId]: rest };
						});
					}
					throw requestError;
				}
				if (accepted?.turn) updateEcho({ turnId: accepted.turn.id });
				void refreshSnapshotRef.current(sideId).catch(() => undefined);
				await backend.capture().catch(() => undefined);
				if (!available()) return;
				await acceptDelivery(sideId, frozen, opening);
				// The first accepted question may have named this tab. A list refresh
				// failure must not turn an accepted delivery into a failed send.
				void refreshList(false).catch(() => undefined);
			} catch (cause) {
				if (available() && !acceptedDeliveries.get(sideId)?.has(deliveryId)) {
					const message = apiErrorMessage(cause);
					if (!dispatchStarted && !inheritedReceipt) failureKind = "rejected";
					const retainedEcho = localEchosRef.current[sideId]?.find(entry => entry.clientMessageId === deliveryId);
					if (retainedEcho && !retainedEcho.turnId) updateEcho({ delivery: failureKind === "rejected" ? "failed" : "uncertain" });
					setSideError({ id: sideId, message, kind: "delivery" });
					const current = draftsRef.current[sideId];
					const failedText = receipt?.submitted.text ?? text;
					if (current?.pendingDelivery?.clientMessageId === deliveryId) {
						const next = { ...current, pendingDelivery: { ...current.pendingDelivery, failure: { kind: failureKind, message } } };
						setDrafts(drafts => ({ ...drafts, [sideId]: next }));
					} else if (failureKind === "rejected" && current?.followUp && !opening) {
						const next = { ...current, followUp: undefined, failedQuestions: failedText ? [...(current.failedQuestions ?? []), failedText] : current.failedQuestions };
						setDrafts(drafts => ({ ...drafts, [sideId]: next }));
					}
					const settled = draftsRef.current[sideId];
					if (settled && draftLoads.current.get(sideId)?.ready && (settled.pendingDelivery?.clientMessageId === deliveryId || failureKind === "rejected")) {
						await backend.saveDraft(sessionId, sideId, JSON.stringify(settled), available)
							.then(({ error }) => { if (error) throw error; return backend.capture(); })
							.catch(() => undefined);
					}
				}
				if (propagateError && !acceptedDeliveries.get(sideId)?.has(deliveryId)) throw cause;
			} finally {
				// A failed local read/staging step owns no delivery. Do not leave a
				// fresh follow-up bubble that later sends mistake for queued work.
				// Existing uncertain receipts keep their bubble and stable identity.
				if (!dispatchStarted && !opening && sendScope.active && creationScopeRef.current === sendScope && sessionRef.current === sessionId && draftsRef.current[sideId]?.pendingDelivery?.clientMessageId !== deliveryId && !existingEchos.some(entry => entry.clientMessageId === deliveryId)) {
					const entries = localEchosRef.current[sideId] ?? [];
					if (entries.some(entry => entry.clientMessageId === deliveryId)) {
						localEchosRef.current = { ...localEchosRef.current, [sideId]: entries.filter(entry => entry.clientMessageId !== deliveryId) };
						setLocalEchos(localEchosRef.current);
					}
				}
				if (sendingRef.current.get(sideId) === token) sendingRef.current.delete(sideId);
				setSendingRevision((version) => version + 1);
			}
		},
		[sessionId, attachments, stageAttachments, nativeImages, create, sides, cancelHandoff, refreshList, loadSubmissionDraft, acceptDelivery, acceptedDeliveries, backend, settleStaging],
	);

	const close = useCallback(async (sideId: string, requestId: string = crypto.randomUUID()) => {
		const scope = creationScopeRef.current;
		const current = () => scope.active && creationScopeRef.current === scope && sessionRef.current === sessionId;
		if (!current() || closedSidesRef.current.has(sideId) || closeInvocations.current.has(sideId) || closeProjection.current.attempts[sideId]?.busy) return;
		closeInvocations.current.set(sideId, requestId);
		setCloseRevision(value => value + 1);
		clearSideError(sideId, "close-preflight");
		let closeStarted = false;
		try {
			if (!closeProjection.current.hydrated) await refreshCloseState();
			if (!current() || closedSidesRef.current.has(sideId)) return;
			const state = closeProjection.current;
			if (!state.hydrated || state.recovery === "unavailable" || !state.epoch) throw new Error("Side chat status is unavailable.");
			const expectedVersion = state.entries[sideId]?.version ?? 0;
			projectClose(beginClose(state, sideId, requestId));
			closeStarted = true;
			lifecycleRevision.current++;
			clearSideError(sideId);
			let resolveTerminal!: (state: SideCloseState) => void;
			const terminal = new Promise<SideCloseState>(resolve => { resolveTerminal = resolve; });
			closeWaiters.current.set(requestId, { sideId, expectedVersion, resolve: resolveTerminal, current });
			// The main process owns dispatch, classification and cleanup even if this
			// view disappears or its IPC reply is lost.
			const response = backend.requestClose({ sessionId, sideId, requestId, epoch: state.epoch, expectedVersion });
			const settled = response.then(summary => {
				if (current()) reconcileCloseSummary(summary);
				const entry = summary.sides.find(entry => entry.id === sideId && entry.sessionId === sessionId);
				return entry?.status === "closing" ? terminal : summary;
			});
			const summary = await withWatchdog(Promise.race([settled, terminal]), SIDE_CLOSE_OPERATION_TIMEOUT_MS + 5000);
			if (!current()) return;
			reconcileCloseSummary(summary);
			if (closeStatus(closeProjection.current, sideId) !== "closed") throw new Error("Side chat shutdown is not confirmed.");
		} catch (cause) {
			if (current() && !closeStarted && !closedSidesRef.current.has(sideId)) {
				setSideError({ id: sideId, kind: "close-preflight", message: t("sideChat.sideChatIsUnavailable") });
			}
			throw cause;
		} finally {
			closeWaiters.current.delete(requestId);
			if (closeInvocations.current.get(sideId) === requestId) closeInvocations.current.delete(sideId);
			if (current()) {
				setCloseRevision(value => value + 1);
				projectClose(uncertainClose(closeProjection.current, sideId, requestId));
				void refreshCloseState();
			}
		}
	}, [sessionId, refreshCloseState, projectClose, clearSideError, reconcileCloseSummary, setSideError, t, backend]);

	const mutationTokens = useRef(new Map<string, symbol>());
	const runSideMutation = useCallback(async (sideId: string, kind: string, action: () => Promise<{ error?: unknown }>, success?: () => void): Promise<unknown> => {
		const available = operationCurrent(sideId);
		if (!available()) return new Error("Side chat is no longer active.");
		const key = JSON.stringify([sessionId, sideId, kind]);
		const token = Symbol();
		mutationTokens.current.set(key, token);
		const current = () => available() && mutationTokens.current.get(key) === token;
		clearSideError(sideId, kind);
		try {
			const response = await action();
			if (!current()) return response.error;
			if (response.error) { setSideError({ id: sideId, message: apiErrorMessage(response.error), kind }); return response.error; }
			success?.();
			return undefined;
		} catch (cause) {
			if (current()) setSideError({ id: sideId, message: apiErrorMessage(cause), kind });
			return cause;
		} finally {
			if (mutationTokens.current.get(key) === token) mutationTokens.current.delete(key);
		}
	}, [sessionId, operationCurrent, clearSideError, setSideError]);
	const interrupt = useCallback((sideId: string) => runSideMutation(sideId, "interrupt", () => backend.interrupt(sessionId, sideId)), [sessionId, runSideMutation, backend]);
	const compact = useCallback((sideId: string) => runSideMutation(sideId, "compact", () => backend.compact(sessionId, sideId), () => updateDraft(sideId, "")), [sessionId, runSideMutation, updateDraft, backend]);
	const [, setAnswersRevision] = useState(0);
	const answerRequest = useCallback((sideId: string, kind: string, send: () => Promise<SideChatResult<unknown>>) => {
		const key = JSON.stringify([sideId, kind]);
		const inFlight = creationScope.answers.get(key);
		if (inFlight) return inFlight;
		const answer = runSideMutation(sideId, kind, () => settleRequest(send())).finally(() => {
			creationScope.answers.delete(key);
			setAnswersRevision(value => value + 1);
		});
		creationScope.answers.set(key, answer);
		setAnswersRevision(value => value + 1);
		return answer;
	}, [creationScope, runSideMutation]);
	const resolveApproval = useCallback((sideId: string, requestId: string, decisionId: string) => answerRequest(sideId, "approval:" + requestId, () => backend.resolveApproval(sessionId, sideId, requestId, decisionId)), [sessionId, answerRequest, backend]);
	const resolveInput = useCallback(async (sideId: string, requestId: string, action: InputAction, content: Record<string, unknown> = {}) => {
		const failure = await answerRequest(sideId, "input:" + requestId, () => backend.resolveInput(sessionId, sideId, requestId, action, content));
		if (failure) throw apiErrorException(failure);
	}, [sessionId, answerRequest, backend]);
	const updateSettings = useCallback((sideId: string, model: string, effort: string) => {
		const available = operationCurrent(sideId);
		if (!available()) return;
		const previous = settingsWrites.current.get(sideId);
		const request = Promise.resolve(previous).catch(() => undefined).then(() => {
			if (!available()) throw new Error("Side chat is no longer active.");
			return backend.settings(sessionId, sideId, model, effort);
		});
		const chosen = { model, effort };
		settingsWrites.current.set(sideId, request);
		setChosenSettings(current => ({ ...current, [sideId]: chosen }));
		const settle = () => setChosenSettings(current => {
			if (current[sideId] !== chosen) return current;
			const next = { ...current };
			delete next[sideId];
			return next;
		});
		return runSideMutation(sideId, "settings", async () => {
			try {
				const result = await request;
				if (!result.error) await refreshSnapshotRef.current(sideId).catch(() => undefined);
				return result;
			} finally {
				settle();
			}
		});
	}, [sessionId, runSideMutation, operationCurrent, backend]);
	updateSettingsRef.current = updateSettings;
	const retry = useCallback((sideId: string, turnId: string) => runSideMutation(sideId, "retry:" + turnId, () => backend.retry(sessionId, sideId, turnId)), [sessionId, runSideMutation, backend]);
	const recover = useCallback((sideId: string) => runSideMutation(sideId, "recover", () => backend.recover(sessionId, sideId)), [sessionId, runSideMutation, backend]);
	const recreate = useCallback((sideId: string): Promise<void> => {
		const previous = recreations.current.get(sideId);
		if (previous) return previous;
		const available = operationCurrent(sideId);
		const activation = activationRevision.current.revision;
		clearSideError(sideId, "recreate");
		const action = (async () => {
			const draft = await loadDraft(sideId);
			if (!available()) return;
			const receipt = draft.openingDelivery ?? draft.pendingDelivery;
			// Activate only after copying, so the replacement's editor cannot
			// accept edits that a late draft read or the copy would overwrite.
			const destination = await create(undefined, true, undefined, { isCurrent: available, shouldActivate: () => false });
			const activate = () => {
				if (!available() || !operationCurrent(destination.id)() || activationRevision.current.revision !== activation) return;
				setActiveId(destination.id);
				setVisible(true);
				setFocusKey(key => key + 1);
			};
			if (!receipt) { activate(); return; }
			if (!available() || !operationCurrent(destination.id)()) return;
			await loadDraft(destination.id);
			if (!available() || !operationCurrent(destination.id)()) return;
			const destinationDraft = draftsRef.current[destination.id];
			// A tab can be selected manually before its recovery copy completes.
			// Once the reader submits there, that submission owns the destination.
			if (sendingRef.current.has(destination.id) || destinationDraft.pendingDelivery || destinationDraft.pendingCommand || destinationDraft.openingDelivery || sidesRef.current.some(side => side.id === destination.id && side.state !== "draft")) return;
			const next = { ...emptySideChatDraft(), text: receipt.request.text, attachments: receipt.submitted.attachments, references: receipt.submitted.references };
			for (const resource of receipt.request.resources ?? []) {
				if (next.attachments.some(file => file.path === resource.uri)) continue;
				const extension = resource.uri.split(".").at(-1)?.toLowerCase();
				const mimeType = extension === "jpg" || extension === "jpeg" ? "image/jpeg" : ["png", "gif", "webp"].includes(extension ?? "") ? `image/${extension}` : "application/octet-stream";
				next.attachments = [...next.attachments, { id: crypto.randomUUID(), path: resource.uri, name: resource.name || "Attachment", mimeType, bytes: 0 }];
			}
			const copied = mergeSideChatDraft(next, { ...destinationDraft, text: editedDraftText.current.has(destination.id) ? destinationDraft.text : next.text });
			setDrafts(current => ({ ...current, [destination.id]: copied }));
			const saved = await backend.saveDraft(sessionId, destination.id, JSON.stringify(copied), operationCurrent(destination.id));
			if (saved.error) throw saved.error;
			await backend.capture();
			activate();
		})().catch(cause => {
			if (available()) setSideError({ id: sideId, message: apiErrorMessage(cause), kind: "recreate" });
			throw cause;
		}).finally(() => {
			if (recreations.current.get(sideId) === action) recreations.current.delete(sideId);
			setRecreationRevision(value => value + 1);
		});
		recreations.current.set(sideId, action);
		setRecreationRevision(value => value + 1);
		return action;
	}, [sessionId, create, operationCurrent, loadDraft, setDrafts, setSideError, clearSideError, backend]);
	const cancelQueuedTurn = useCallback((sideId: string, turnId: string) => runSideMutation(sideId, "cancel:" + turnId, () => backend.cancelTurn(sessionId, sideId, turnId)), [sessionId, runSideMutation, backend]);
	const saveQueuedEdit = useCallback(async (sideId: string) => {
		const editor = queuedEditors[sideId];
		if (!editor?.text.trim()) return;
		await runSideMutation(sideId, "edit:" + editor.turnId, () => backend.editTurn(sessionId, sideId, editor.turnId, editor.text), () => setQueuedEditors(current => { if (current[sideId] !== editor) return current; const next = { ...current }; delete next[sideId]; return next; }));
	}, [sessionId, queuedEditors, runSideMutation, backend]);

	const currentActiveId = sides.some((side) => side.id === activeId && side.sessionId === sessionId)
		? activeId
		: undefined;
	// The main chat's Timeline renders the side transcript, so live status,
	// "Worked for", and scroll follow behave exactly as they do in the main chat.
	// Stable per side: the Timeline's draft effects depend on this identity.
	const timelineDraftScope = useMemo(
		() => (activeId ? { sessionId: `side:${activeId}`, incarnation: activeId } : undefined),
		[activeId],
	);
	const readOnly = Boolean(activeId && closingSidesRef.current.has(activeId));
	const status = activeId ? closeStatus(closeProjection.current, activeId) : undefined;
	const warning = activeId && status && !canMutateSide(closeProjection.current, activeId) && status !== "closing" ? (status === "cleanup_pending" ? "cleanup_pending" : "unconfirmed") : status === "rejected_open" ? "open" : undefined;
	// Like the main chat, the transcript shows answered requests and the pending
	// ones wait beside the composer, where the reader acts on them.
	const pendingInteractions = (snapshot?.side.id === activeId ? snapshot?.activities ?? [] : []).filter(
		(activity) =>
			activity.status === "pending" &&
			activity.requestId &&
			(activity.kind === "approval" || ((activity.kind === "user_input" || activity.kind === "input") && activity.input)),
	);
	const activeError = error || listError || (activeId ? Object.entries(sideErrors[activeId] ?? {}).filter(([kind]) => !kind.startsWith("input:") && (!kind.startsWith("approval:") || pendingInteractions.some((activity) => kind.endsWith(`:${activity.requestId}`)))).at(-1)?.[1] : undefined);
	const { next: nextTurn, busy } = useMemo(() => snapshot ? sideQueue(snapshot, backend.supports.retry) : { next: undefined, busy: false }, [snapshot, backend]);
	const activeEchos = useMemo(() => {
		const known = new Set(snapshot?.turns?.map(turn => turn.clientMessageId));
		const sent = activeId ? localEchos[activeId] ?? [] : [];
		const entries = busy || !sent.some(echo => echo.queued) ? sent
			: sent.map(echo => echo.queued && !sent.some(other => other !== echo && !known.has(other.clientMessageId) && other.createdAt <= echo.createdAt) ? { ...echo, queued: false } : echo);
		const receipt = activeId ? drafts[activeId]?.pendingDelivery : undefined;
		if (!receipt || entries.some(echo => echo.clientMessageId === receipt.clientMessageId) || snapshot?.turns?.some(turn => turn.clientMessageId === receipt.clientMessageId)) return entries;
		return [...entries, { clientMessageId: receipt.clientMessageId, text: receipt.request.text, createdAt: receipt.createdAt ?? snapshot?.side.openingStartedAt ?? snapshot?.side.createdAt ?? new Date().toISOString(), opening: snapshot?.side.state === "draft", queued: busy, excerpts: receipt.submitted.references, delivery: receipt.failure ? receipt.failure.kind === "rejected" ? "failed" as const : "uncertain" as const : undefined }];
	}, [activeId, localEchos, drafts, snapshot, busy]);
	const queuedMessages = useMemo((): QueuedMessage[] => {
		if (!snapshot) return [];
		const known = new Set(snapshot.turns?.map(turn => turn.clientMessageId));
		return [
			...(snapshot.turns ?? []).filter(turn => turn.state === "queued" && turn !== nextTurn).map((turn, index): QueuedMessage => ({
				turnId: turn.id,
				message: { kind: "message", id: `queued-${turn.id}`, turnId: turn.id, clientMessageId: turn.clientMessageId, sequence: index + 1, revision: 1, role: "user", origin: "human", text: turn.text, content: sideTurnContent(turn), streaming: false, createdAt: turn.createdAt },
			})),
			...activeEchos.filter(echo => echo.queued && !echo.opening && !known.has(echo.clientMessageId)).map((echo): QueuedMessage => ({
				turnId: echo.turnId ?? `local:${echo.clientMessageId}`, pending: true,
				message: { kind: "message", id: `local:${echo.clientMessageId}`, turnId: echo.turnId ?? `local:${echo.clientMessageId}`, clientMessageId: echo.clientMessageId, sequence: (snapshot.turns?.length ?? 0) + 1, revision: 0, role: "user", origin: "human", text: echo.text, content: localEchoContent(echo), streaming: false, delivery: "queued", createdAt: echo.createdAt },
			})),
		];
	}, [snapshot, activeEchos, nextTurn]);
	const openingTurn = snapshot?.turns?.find(turn => turn.id === snapshot.side.openingTurnId);
	const pendingDelivery = activeId ? drafts[activeId]?.pendingDelivery : undefined;
	const pendingAccepted = Boolean(pendingDelivery && snapshot?.turns?.some(turn => turn.clientMessageId === pendingDelivery.clientMessageId));
	const recreateOpening = Boolean(snapshot?.side.recreateRequired || !pendingAccepted && pendingDelivery?.recreateRequired);
	const restoredOpening = Boolean(pendingDelivery && !pendingAccepted && !sending && (pendingDelivery.failure || pendingDelivery.recreateRequired || !activeId || !localEchos[activeId]?.some(echo => echo.clientMessageId === pendingDelivery.clientMessageId)));
	const openingFailure = !readOnly && !transcriptLoading && (snapshot?.side.state === "failed" && Boolean(snapshot.side.openingTurnId) && openingTurn?.state !== "completed" || activeEchos.some(echo => echo.opening) && Boolean(restoredOpening || activeId && sideErrors[activeId]?.delivery));
	const openingError = snapshot?.side.errorMessage || (!pendingAccepted ? pendingDelivery?.failure?.message : undefined) || (activeId ? sideErrors[activeId]?.delivery : undefined) || (restoredOpening ? t("sideChat.deliveryIsUnconfirmedRetryTheOriginalQuestionBeforeSendingAnother") : undefined);
	const openingInFlight = openingTurn ? ["queued", "running"].includes(openingTurn.state) : activeEchos.some(echo => echo.opening);
	const conversation = useMemo(
		() => (snapshot && snapshot.side.id === activeId ? sideConversationSnapshot(snapshot, readOnly ? retainedSnapshots.current.get(snapshot.side.id)?.olderPages ?? [] : olderPages, backend.supports.retry) : undefined),
		[snapshot, olderPages, activeId, readOnly, backend],
	);
	const navigateAnnotation = useCallback(
		(annotation: ChatAnnotationSummaryItem) => {
			if (annotation.conversationId === activeId) timelineNavigationRef.current?.(annotation);
			else onNavigate?.(annotation);
		},
		[activeId, onNavigate],
	);
	const {
		scrollRef: tabStripRef,
		scrollToEnd,
	} = useTabScrollEdges([sides.length, visible]);
	const previousTabCount = useRef(sides.length);
	useEffect(() => {
		if (sides.length > previousTabCount.current) scrollToEnd();
		previousTabCount.current = sides.length;
	}, [sides.length, scrollToEnd]);
	useEffect(() => {
		const strip = tabStripRef.current;
		const selected = strip?.querySelector<HTMLElement>('[aria-selected="true"]');
		if (!strip || !selected) return;
		const bounds = strip.getBoundingClientRect(),
			rect = selected.getBoundingClientRect();
		if (rect.left < bounds.left) strip.scrollLeft += rect.left - bounds.left;
		else if (rect.right > bounds.right) strip.scrollLeft += rect.right - bounds.right;
	}, [currentActiveId, sides.length]);
	const beginRename = (side: Side) => {
		if (!operationCurrent(side.id)()) return;
		renameCancelled.current = false;
		renameIdRef.current = side.id;
		setRenameId(side.id);
		setRenameText(side.label);
	};
	const saveRename = async () => {
		if (renameCancelled.current || !renameId || renameIdRef.current !== renameId) return;
		const id = renameId,
			label = renameText?.trim();
		setRenameId(undefined);
		renameIdRef.current = undefined;
		setRenameText(undefined);
		const previous = sides.find((side) => side.id === id)?.label ?? "";
		if (!label || label === previous) return;
		const available = operationCurrent(id);
		if (!available()) return;
		// The tab shows the new label as its editor closes. Every attempt settles,
		// so a newer rename wins over an older one's answer and a failure rolls
		// back only its own label.
		const key = sideChatRenameKey(sessionId, id);
		const token = beginOptimisticRename(key, label, previous);
		setSides((current) => current.map((side) => (side.id === id ? { ...side, label } : side)));
		clearSideError(id, "rename");
		let failure: string | undefined;
		try {
			// After any earlier rename of this tab, so the newest is the one stored.
			const { error: renameError } = await queueRenameWrite(key, () => backend.rename(sessionId, id, label));
			if (renameError) failure = apiErrorMessage(renameError);
		} catch (cause) {
			failure = apiErrorMessage(cause);
		}
		const settled = settleOptimisticRename(key, token, failure === undefined);
		if (!settled?.latest) return;
		// Said wherever the user is now: the inline error shows only on the active
		// side, and this tab bar may be hidden or gone (the session closed or opened
		// again, when the next list poll shows the stored label).
		if (failure !== undefined) useUiStore.getState().showGlobalToast(appI18n.t("shell.renameFailed", { name: label }), failure, "error");
		if (!available()) return;
		if (failure !== undefined) {
			setSides((current) => current.map((side) => (side.id === id ? { ...side, label: settled.title } : side)));
			setSideError({ id, message: failure, kind: "rename" });
		}
		void refreshList();
	};

	const inlineTabs = !onTabsChange || docked;
	const items = sides.filter(side => side.sessionId === sessionId).map((side) => {
		const renaming = renameId === side.id;
		const closingTab = isClosing(side.id);
		const closeDisabled = renaming || closingTab || closeStatus(closeProjection.current, side.id) === "cleanup_pending";
		const label = side.label?.trim() || t("sideChat.defaultLabel");
		const requestClose = () => {
			if (isClosing(side.id) || closeStatus(closeProjection.current, side.id) === "cleanup_pending") return;
			setFocusKey(0);
			setConfirmClose({ id: crypto.randomUUID(), sideId: side.id, requestId: crypto.randomUUID(), scope: creationScopeRef.current });
		};
		const select = () => {
			setActiveId(side.id);
			setFocusKey(0);
		};
		const render: SideChatTabs["items"][number]["render"] = (active, onSelect, navigate) => {
			const tabClass = inlineTabs ? "browser-panel__tab" : "flex h-full [&>[data-terminal-tab-frame]]:max-w-shell-tab-min";
			const frame = (
				<TerminalTabFrame
					action={
						closeDisabled ? undefined : (
							<TabCloseButton label={t("sideChat.closeNamed", { name: side.label })} onClose={requestClose} />
						)
					}
					buttonRef={inlineTabs ? undefined : button => {
						if (button) tabRowRef.current = button.closest<HTMLElement>('[role="tablist"]');
					}}
					actionPinned={inlineTabs}
					active={active}
					buttonProps={{
						"aria-keyshortcuts": "F2",
						"aria-selected": active,
						"aria-busy": closingTab || undefined,
						onFocus: () => setFocusKey(0),
						onClick: (event) => {
							if (event.detail <= 1) onSelect();
						},
						onDoubleClick: (event) => {
							event.preventDefault();
							if (!closingSidesRef.current.has(side.id)) beginRename(side);
						},
						onKeyDown: (event) => {
							if (event.key !== "F2") return navigate(event);
							event.preventDefault();
							if (!closingSidesRef.current.has(side.id)) beginRename(side);
						},
						role: "tab",
						tabIndex: active ? 0 : -1,
						title: side.label,
						type: "button",
					}}
					editingContent={
						renaming ? (
							<input
								autoFocus
								aria-label={t("sideChat.renameSideChat")}
								data-field="inline"
								className={terminalTabRenameInputClassName}
								maxLength={MAX_SESSION_DISPLAY_NAME_LEN}
								onFocus={(event) => event.currentTarget.select()}
								onBlur={() => void saveRename()}
								value={renameText ?? ""}
								onChange={(event) => setRenameText(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Enter") {
										event.preventDefault();
										event.currentTarget.blur();
									}
									if (event.key === "Escape") {
										event.preventDefault();
										renameCancelled.current = true;
										setRenameId(undefined);
										setRenameText(undefined);
									}
								}}
							/>
						) : undefined
					}
					editingValue={renameText}
					icon={closingTab ? <><Loader2 aria-hidden="true" className="size-icon-sm animate-spin" /><span role="status" className="sr-only">{t("sideChat.deleting")}</span></> : <MessageSquare aria-hidden="true" className="size-icon-sm" />}
					label={label}
					onClose={closeDisabled ? undefined : requestClose}
				/>
			);
			if (renaming) {
				return (
					<div key={side.id} data-side-id={side.id} className={tabClass}>
						{frame}
					</div>
				);
			}
			return (
				<ContextMenu key={side.id}>
					<ContextMenuTrigger asChild disabled={closingSidesRef.current.has(side.id)}>
						<div data-side-id={side.id} className={tabClass}>{frame}</div>
					</ContextMenuTrigger>
					<ContextMenuContent className="min-w-44">
						<ContextMenuItem disabled={closingSidesRef.current.has(side.id)} onSelect={() => beginRename(side)}>
							<Pencil aria-hidden="true" />
							{t("sideChat.rename")}
						</ContextMenuItem>
					</ContextMenuContent>
				</ContextMenu>
			);
		};
		return { id: side.id, label, select, close: closeDisabled ? undefined : requestClose, render };
	});
	const closeStates = items.map(item => closeStatus(closeProjection.current, item.id) + ":" + isClosing(item.id)).join(",");
	const currentTabItems = useLatestCallback(() => items);
	useLayoutEffect(() => () => onTabsChange?.({ items: [] }), [onTabsChange]);
	useLayoutEffect(() => {
		if (!onTabsChange) return;
		onTabsChange(enabled ? {
			items: currentTabItems(),
			activeId: currentActiveId,
			create: canCreate && !pending ? () => void create(undefined, true).catch(() => undefined) : undefined,
		} : { items: [] });
	}, [onTabsChange, currentTabItems, enabled, sessionId, sides, currentActiveId, canCreate, pending, create, closeStates, closeRevision, renameId, renameText, inlineTabs, t]);

	const tabBar = enabled && inlineTabs ? (
		<header ref={tabRowRef} tabIndex={-1} className="browser-panel__tab-row">
			<div className="browser-panel__tab-bar">
				<div className="browser-panel__tab-region">
					<div
						ref={tabStripRef}
						role="tablist"
						aria-label={t("sideChat.tabs")}
						onKeyDown={handleTabListKeyDown}
						className="browser-panel__tab-strip edge-fade edge-fade-x"
						data-tab-strip
					>
						{items.map(item => item.render(item.id === currentActiveId, item.select, () => undefined))}
					</div>
				</div>
				{/* The session strip's New terminal button, in its action slot. */}
				<div className="workspace-topbar-actions shrink-0 pl-(--gap-topbar-control)" data-tab-strip-action>
					<Button
						type="button"
						size="icon-sm"
						variant="quiet"
						disabled={!canCreate || pending}
						aria-label={t("sideChat.newSideChat")}
						onClick={() => void create(undefined, true).catch(() => undefined)}
					>
						<Plus aria-hidden="true" className="size-icon-sm" />
					</Button>
				</div>
			</div>
		</header>
	) : null;
	const closeDialog = (
		<ConfirmDialog
			key={confirmClose?.id ?? "closed"}
			open={Boolean(confirmClose)}
			title={t("sideChat.deleteConfirm")}
			description={t("sideChat.deleteExplanation")}
			confirmLabel={t("sideChat.delete")}
			cancelLabel={t("confirm.cancel")}
			busy={closing}
			busyLabel={t("sideChat.deleting")}
			onCloseAutoFocus={(event) => {
				event.preventDefault();
				const dialog = confirmClose;
				window.setTimeout(() => {
					if (!dialog || !dialog.scope.active || creationScopeRef.current !== dialog.scope || (confirmCloseRef.current && confirmCloseRef.current.id !== dialog.id)) return;
					if (document.activeElement !== document.body && document.activeElement?.isConnected) return;
					const header = tabRowRef.current;
					(header?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-tab-strip-action] button:not(:disabled)') ?? header)?.focus();
				}, 0);
			}}
			onOpenChange={(open) => {
				if (!open && !closing) setConfirmClose(current => current?.id === confirmClose?.id ? undefined : current);
			}}
			onConfirm={() => {
				if (!confirmClose || closing) return;
				const dialog = confirmClose;
				const scope = creationScopeRef.current;
				const current = () => scope.active && creationScopeRef.current === scope;
				void close(dialog.sideId, dialog.requestId)
					.catch(() => undefined)
					.finally(() => {
						if (!current()) return;
						setConfirmClose(selected => selected?.id === dialog.id ? undefined : selected);
					});
			}}
		/>
	);
	const renderPendingInteraction = (activity: (typeof pendingInteractions)[number]) => {
		if (!activeId) return null;
		const requestId = activity.requestId!;
		const answering = creationScope.answers.has(JSON.stringify([activeId, `${activity.kind === "approval" ? "approval" : "input"}:${requestId}`]));
		if (activity.kind === "approval")
			return (
				<ApprovalCard
					key={activity.id}
					activity={sideConversationActivity(activity)}
					busy={answering}
					onDecide={(id, decisionId) => void resolveApproval(activeId, id, decisionId)}
				/>
			);
		return (
			<ElicitationDock
				key={activity.id}
				activity={sideConversationActivity(activity)}
				harness={composerOptions.harness}
				onResolve={answering ? undefined : (id, action, content) => resolveInput(activeId, id, action, content)}
			/>
		);
	};
	const chosen = activeId ? chosenSettings[activeId] : undefined;
	const shownSide = useMemo(() => snapshot && (chosen ? { ...snapshot.side, model: chosen.model || undefined, effort: chosen.effort || undefined } : snapshot.side), [snapshot, chosen]);
	const waitingLabel = snapshot?.waitingTurnId ? t("sideChat.waitingForAnother") : undefined;
	const transcriptSkeleton = (
		<div role="status" className="mx-auto flex w-full max-w-3xl min-h-0 flex-1 flex-col gap-3 overflow-hidden px-4 py-6">
			<span className="sr-only">{t("sideChat.openingSideChat")}</span>
			<Skeleton className="h-9 w-2/3 self-end motion-reduce:animate-none" />
			<Skeleton className="h-3 w-full motion-reduce:animate-none" />
			<Skeleton className="h-3 w-5/6 motion-reduce:animate-none" />
			<Skeleton className="h-3 w-1/2 motion-reduce:animate-none" />
		</div>
	);
	const panel =
		enabled && currentActiveId && visible ? (
			<aside
				data-side-id={activeId}
				data-chat-find-scope=""
				aria-label={t("sideChat.sideChats")}
				className="cursor-chat-surface relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background [font-size:14px]"
			>
				{tabBar}
				{closeDialog}
				{warning ? <div role="alert" className="shrink-0 border-b border-border bg-surface px-4 py-3 text-xs text-warning">{t(warning === "open" ? "sideChat.closeFailedOpen" : warning === "cleanup_pending" ? "sideChat.closeCleanupPending" : "sideChat.closeUnconfirmed")}</div> : null}
				{snapshot && snapshot.side.id === activeId ? (
					<>
						{!readOnly && !transcriptLoading && (snapshot.side.state === "recovering" && !openingInFlight || snapshot.side.state === "failed" && !openingFailure) ? (
							<p className="border-b border-border px-4 py-2 text-xs text-muted-foreground" role="status">
								{snapshot.side.errorMessage ||
									t("sideChat.reconnecting")}
							</p>
						) : null}
						{conversation ? (
							<div className="relative flex min-h-0 flex-1 flex-col">
								{transcriptLoading && !activeEchos.length ? transcriptSkeleton : !readOnly && conversation.items.length === 0 && !activeEchos.length ? (
									// The Timeline draws nothing for an empty transcript.
									<div className="mx-auto flex max-w-sm flex-1 flex-col items-center justify-center gap-2 px-4 py-8 text-center text-sm">
										<h3 className="font-medium">{t("sideChat.askASideQuestion")}</h3>
										<p className="text-xs leading-relaxed text-muted-foreground">{t("sideChat.emptyDescription")}</p>
									</div>
								) : null}
								{transcriptLoading && !activeEchos.length ? null : <Timeline
									sideChat
									key={activeId}
									snapshot={conversation}
									localEchos={readOnly ? [] : activeEchos}
									openingStartedAt={readOnly || openingFailure || !openingInFlight ? undefined : snapshot.side.openingStartedAt ?? activeEchos.find(echo => echo.opening)?.createdAt}
									pendingTurnLabel={waitingLabel}
									openingStartupLabel={waitingLabel ?? (["draft", "opening", "recovering"].includes(snapshot.side.state) ? t("sideChat.starting") : undefined)}
									startup={openingFailure ? {
										failed: true, steps: [], agentName: "", label: t("sideChat.sideChatIsUnavailable"),
										openingTurnId: snapshot.side.openingTurnId ?? (activeEchos.find(echo => echo.opening) ? `local:${activeEchos.find(echo => echo.opening)!.clientMessageId}` : undefined),
										error: openingError,
										retrying: sending || recreations.current.has(activeId),
										retryLabel: recreateOpening ? t("sideChat.newSideChat") : undefined,
										onRetry: recreateOpening || (snapshot.side.state === "failed" && !backend.supports.recover) ? () => void recreate(activeId).catch(() => undefined) : () => snapshot.side.state === "failed" ? void recover(activeId) : void send(activeId, drafts[activeId]?.pendingDelivery ? "" : activeEchos.find(echo => echo.opening)?.text ?? ""),
									} : undefined}
									annotationNavigationRef={timelineNavigationRef}
									draftScope={timelineDraftScope!}
									draftPersistenceAvailable={false}
									hasOlder={!readOnly && conversation.hasMoreBefore}
									loadingOlder={loadingOlder}
									onLoadOlder={() => void loadOlder()}
									excerptsEnabled={!readOnly}
									newWorkDisabled={readOnly}
									onAddToChat={(excerpt) => addReference(activeId, excerpt)}
									annotations={drafts[activeId]?.references}
									onAnnotationsChange={(references) => {
										if (!operationCurrent(activeId)()) return;
										setDrafts((current) => ({
											...current,
											[activeId]: { ...(current[activeId] ?? emptySideChatDraft()), references },
										}));
									}}
									onForeignAnnotation={(annotation) => onNavigate?.(annotation)}
									onOpenArtifact={onOpenArtifact}
									onDecide={readOnly ? undefined : (requestId, decisionId) => void resolveApproval(activeId, requestId, decisionId)}
									busy={!readOnly && conversation.controller.state === "busy"}
									retryControl={readOnly || openingFailure || !backend.supports.retry ? undefined : { retry: (turnId) => retry(activeId, turnId) }}
								/>}
							</div>
						) : null}
						{!readOnly && pendingInteractions.length ? (
							<div className="shrink-0 px-4 pb-2">
								<div className="mx-auto flex w-full max-w-3xl flex-col gap-2">
									{pendingInteractions.map(renderPendingInteraction)}
								</div>
							</div>
						) : null}
						{!readOnly && !transcriptLoading && snapshot.side.state === "failed" && snapshot.side.recreateRequired ? (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => void recreate(activeId).catch(() => undefined)}
								disabled={!canCreate || pending || recreations.current.has(activeId)}
							>
								{t("sideChat.newSideChat")}
							</Button>
						) : !readOnly && !transcriptLoading && snapshot.side.state === "failed" && !openingFailure && backend.supports.recover ? (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => void recover(activeId)}
							>
								{t("sideChat.retryConnection")}
							</Button>
						) : null}
						{!readOnly && !openingFailure && (drafts[activeId]?.pendingDelivery || drafts[activeId]?.pendingCommand) && !sendingRef.current.has(activeId) ? (
							<div className="px-3 text-xs text-muted-foreground">
								<p>{t("sideChat.deliveryIsUnconfirmedRetryTheOriginalQuestionBeforeSendingAnother")}</p>
								<Button
									type="button"
									size="sm"
									variant="ghost"
									disabled={sending}
									onClick={() => void send(activeId, "")}
								>
									{drafts[activeId]?.pendingCommand?.cancelRequested ? t("sideChat.finishCancellation") : t("sideChat.retryDelivery")}
								</Button>
								{drafts[activeId]?.pendingCommand ? <>
									<p>{t("sideChat.cancelHandoffHelp")}</p>
									{!drafts[activeId]?.pendingCommand?.cancelRequested ? <Button type="button" size="sm" variant="ghost" disabled={sending} onClick={() => void cancelHandoff(activeId)}>{t("sideChat.cancelHandoff")}</Button> : null}
								</> : null}
							</div>
						) : null}
						{!readOnly && drafts[activeId]?.failedQuestions?.length ? (
							<div className="max-h-32 shrink-0 overflow-y-auto px-4 py-2 text-xs">
								{drafts[activeId].failedQuestions?.map((question, index) => (
									<div key={index} className="flex items-start gap-2">
										<p className="min-w-0 flex-1 select-text whitespace-pre-wrap break-words text-destructive">{question}</p>
										<Button type="button" variant="destructive-ghost" size="icon-xs" aria-label={t("sideChat.remove", { value1: question })} onClick={() => {
											if (!operationCurrent(activeId)()) return;
											setDrafts(current => ({
												...current,
												[activeId]: { ...current[activeId], failedQuestions: current[activeId].failedQuestions?.filter((_, i) => i !== index) },
											}));
										}}>
											<X className="size-icon-xs" />
										</Button>
									</div>
								))}
							</div>
						) : null}
						{!readOnly ? <SideComposer
							{...composerOptions}
							attachmentSource={attachmentSource}
							onNavigate={navigateAnnotation}
							draft={drafts[activeId] ?? emptySideChatDraft()}
							onChange={(text) => updateDraft(activeId, text)}
							onSend={(text) => void send(activeId, text)}
							onCompact={backend.supports.compact ? () => void compact(activeId) : undefined}
							onInterrupt={() => void (snapshot.waitingTurnId ? cancelQueuedTurn(activeId, snapshot.waitingTurnId) : interrupt(activeId))}
							onAttach={(files) => void attachFiles(activeId, files)}
							onRemoveFile={(index) => {
								if (!operationCurrent(activeId)()) return;
								const stagedCount = (drafts[activeId]?.attachments ?? []).length;
								if (index >= stagedCount) {
									const image = activeImages[index - stagedCount];
									image?.controller.abort();
									setPendingImages(current => current.filter(item => item !== image));
								} else {
									const path = drafts[activeId]?.attachments[index]?.path;
									setDrafts((current) => ({
										...current,
										[activeId]: {
											...(current[activeId] ?? emptySideChatDraft()),
											attachments: (current[activeId]?.attachments ?? []).filter((_, i) => i !== index),
										},
									}));
									setAttachments((current) => ({
										...current,
										[activeId]: (current[activeId] ?? []).filter((item) => item.path !== path),
									}));
									if (path && !sideDeliveryHoldsPath(drafts[activeId], path) && !sendingRef.current.has(activeId))
										void updateAttachmentLeases?.([path]).catch(() => undefined);
								}
							}}
							files={activeImages.map(({ file }) => file)}
							stagedFiles={attachments[activeId]}
							ready={["draft", "opening", "ready"].includes(snapshot.side.state)}
							deliveryPending={Boolean(drafts[activeId]?.pendingDelivery || drafts[activeId]?.pendingCommand)}
							skills={skills}
							focusKey={focusKey}
							onFocusSide={canCreate ? () => void create(undefined, true).catch(() => undefined) : undefined}
							onRemoveReference={(id) =>
								operationCurrent(activeId)() && setDrafts((current) => ({
									...current,
									[activeId]: {
										...(current[activeId] ?? emptySideChatDraft()),
										references: (current[activeId]?.references ?? []).filter((ref) => ref.id !== id),
									},
								}))
							}
							onRemoveAllReferences={() =>
								operationCurrent(activeId)() && setDrafts((current) => ({
									...current,
									[activeId]: {
										...(current[activeId] ?? emptySideChatDraft()),
										references: [],
									},
								}))
							}
							willQueue={busy || snapshot.side.state === "opening" || activeEchos.some(echo => !echo.delivery)}
							running={(snapshot.turns ?? []).some((turn) => turn.state === "running") || snapshot.waitingTurnId !== undefined}
							sending={sending}
							models={models}
							side={shownSide!}
							onSettings={(model, effort) => void updateSettings(activeId, model, effort)}
							queuedDock={
								queuedMessages.length ? (
									<>
										<QueuedMessageDock
											attachmentSource={attachmentSource}
											messages={queuedMessages}
											onCancelQueuedTurn={(turnId) => cancelQueuedTurn(activeId, turnId)}
											onBeginQueuedEdit={backend.supports.editQueued ? (turnId, text) => {
												if (!operationCurrent(activeId)()) return;
												setQueuedEditors(current => ({ ...current, [activeId]: { turnId, text } }));
											} : undefined}
										/>
										{editingTurnId ? (
											<div className="border-x border-border bg-surface px-3 py-2 text-xs">
												<p className="mb-1 text-muted-foreground">{t("sideChat.editingQueuedMessage")}</p>
												<textarea
													aria-label={t("sideChat.editQueuedSideQuestion")}
													data-field="textarea"
													className="w-full rounded border border-border bg-background p-2"
													value={editingText}
													onChange={(event) => { const text = event.target.value; if (operationCurrent(activeId)()) setQueuedEditors(current => ({ ...current, [activeId]: { turnId: editingTurnId!, text } })); }}
												/>
												<div className="flex gap-2">
													<Button type="button" size="sm" onClick={() => void saveQueuedEdit(activeId)}>
														{t("sideChat.save")}
													</Button>
													<Button type="button" size="sm" variant="ghost" onClick={() => setQueuedEditors(current => { const next = { ...current }; if (activeId) delete next[activeId]; return next; })}>
														{t("sideChat.cancel")}
													</Button>
												</div>
											</div>
										) : null}
									</>
								) : null
							}
						/> : null}
					</>
				) : readOnly && status ? <div className="min-h-0 flex-1" /> : (
					<div
						className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
						role="status"
					>
						{activeError ? (
							<MessageSquare aria-hidden="true" className="size-icon-lg text-muted-foreground" />
						) : (
							<Loader2 aria-hidden="true" className="size-icon-lg animate-spin text-muted-foreground" />
						)}
						<p className="text-sm font-medium">
							{activeError ? t("sideChat.sideChatIsUnavailable") : t("sideChat.openingSideChat")}
						</p>
						<p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
							{activeError
								? t(
										"sideChat.yourDraftStaysInThisThreadTryLoadingItAgainOrReturnToTheMainChatWhileTheConnectionRetriesAutomatically",
									)
								: t("sideChat.preparingThisSeparateThreadYouCanKeepWorkingInTheMainChat")}
						</p>
						{activeError ? (
							<Button
								type="button"
								variant="secondary"
								size="sm"
								onClick={() => {
									if (activeId) clearSideError(activeId, "read");
									setSnapshotRefreshKey((key) => key + 1);
								}}
							>
								{t("sideChat.retryLoading")}
							</Button>
						) : null}
					</div>
				)}
				{activeError ? (
					<div className="shrink-0 border-t border-border bg-surface px-4 py-3 text-xs" role="alert">
						<p className="break-words text-destructive">{translateDraft(activeError!)}</p>
						{activeId && sideErrors[activeId]?.["draft-read"] ? (
							<Button type="button" size="sm" variant="ghost" onClick={() => {
								const available = operationCurrent(activeId);
								void loadDraft(activeId).catch(cause => {
									if (available()) setSideError({ id: activeId, message: apiErrorMessage(cause), kind: "draft-read" });
								});
							}}>{t("sideChat.retryLoading")}</Button>
						) : null}
					</div>
				) : null}
			</aside>
		) : enabled && currentActiveId ? null : (
			<div className="flex h-full min-h-0 flex-col bg-background">
				{tabBar}
				{closeDialog}
				{pending ? transcriptSkeleton : <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-xs text-muted-foreground">
					<p>
						{!enabled ? t("sideChat.sideChatsAreAvailableOnlyForLocalDesktopChatSessions") : inventoryKnown.current && closeProjection.current.hydrated && closeProjection.current.recovery === "ready" ? t("sideChat.noneOpen") : t("sideChat.sideChatIsUnavailable")}
					</p>
					{activeError ? <p role="alert">{translateDraft(activeError)}</p> : null}
				</div>}
			</div>
		);

	return {
		create,
		panel,
		closeDialog,
		pending,
		error: activeError,
		send,
		attachFiles,
		cancelHandoff,
		setQuestionDraft: updateDraft,
		replaceDraft,
		addReference,
		sides,
		loaded: loadedFor === sessionId,
		activeId: currentActiveId,
		visible,
		show: (sideId?: string) => {
			if (sideId) setActiveId(sideId);
			setVisible(true);
			setFocusKey((key) => key + 1);
		},
		hide: () => setVisible(false),
		close,
	};
}
