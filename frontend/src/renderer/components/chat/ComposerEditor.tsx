import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
	$addUpdateTag,
	$createRangeSelectionFromDom,
	$getNodeByKey,
	$getRoot,
	$getSelection,
	$isElementNode,
	$isLineBreakNode,
	$isRangeSelection,
	$isTextNode,
	$setSelection,
	$createLineBreakNode,
	$createParagraphNode,
	$createTextNode,
	CLEAR_HISTORY_COMMAND,
	COMMAND_PRIORITY_HIGH,
	COMMAND_PRIORITY_LOW,
	DecoratorNode,
	getDOMSelectionFromTarget,
	HISTORY_MERGE_TAG,
	HISTORY_PUSH_TAG,
	KEY_ARROW_LEFT_COMMAND,
	KEY_ARROW_RIGHT_COMMAND,
	KEY_BACKSPACE_COMMAND,
	KEY_ENTER_COMMAND,
	KEY_ESCAPE_COMMAND,
	KEY_TAB_COMMAND,
	PASTE_COMMAND,
	SKIP_DOM_SELECTION_TAG,
	TextNode,
	UNDO_COMMAND,
	type BaseSelection,
	type EditorConfig,
	type EditorState,
	type LexicalEditor,
	type LexicalNode,
	type NodeKey,
	type RangeSelection,
	type SerializedLexicalNode,
	type SerializedTextNode,
	type Spread,
} from "lexical";
import {
	createContext,
	forwardRef,
	memo,
	useCallback,
	useContext,
	useEffect,
	useImperativeHandle,
	useId,
	useLayoutEffect,
	useRef,
	useState,
	type ClipboardEvent,
	type JSX,
	type KeyboardEvent,
} from "react";
import { Image as ImageIcon } from "@/components/app-icons";
import { useTranslation } from "react-i18next";
import { continuesMentionName, countMentionText, mentionSplitter, mentionText, uniqueMentions, type ComposerMention } from "../../lib/cloud-mentions";
import { cn } from "../../lib/utils";
import { AOMascot } from "../AOMascot";
import type { DictationStage } from "./useDictation";
import { isWebLink } from "../../lib/external-link-policy";
import { createDraftFaviconWarmer } from "../../lib/link-preload";
import { readPullRequestLink } from "../../lib/pull-request-link";
import { AgentAvatar } from "../AgentAvatar";
import { AppLink } from "../AppLink";
import { BubbleReplies } from "./BubbleReplies";
import { ComposerLinkProvider, InlineLinkFavicon, MARKDOWN_LINK_CLASS, SessionLabelLink, useChatBrowserOpen } from "./ChatMarkdown";
import { githubLinkLabel, LINK_CHIP_CLASS, LinkSiteChipContent } from "./LinkSiteChip";
import { markComposerTyping } from "./chat-entrance";
import { LinkedSessionMark } from "./LinkedSession";
import { COMPOSER_CHIP_CLASS, ComposerChip, ComposerChipPreview, ComposerChipSourcesContext, IMAGE_CHIP_CLASS, IMAGE_CHIP_THUMB_CLASS } from "./ComposerChip";
import { MentionChip } from "./MentionChip";
import { PULL_REQUEST_CHIP_CLASS, PullRequestChipContent, PullRequestHoverCard } from "./PullRequestLink";
import {
	codeRangesInText,
	continuesComposerUrl,
	isCodeFenceLine,
	isInsideInlineCode,
	mayContainComposerUrl,
	precedesComposerUrlInvalidly,
	splitComposerLinks,
} from "./composerLinks";
import { FEATURE_CHIP_PREFIX, type ComposerFeature } from "./composerFeatures";
import { findActiveTrigger, skillCommandName, splitSecretMentions, type ComposerReference, type TriggerKind } from "./composerSuggest";
import { listBackspace, listEnter, listIndent, type LinePrefixEdit } from "./composerLists";
import { splitInlineImagePaths } from "./messageAttachments";
import type { ComposerSentToken } from "./sentComposerTokens";

export type ComposerTrigger = {
	kind: TriggerKind;
	key: string;
	nodeKey: string;
	start: number;
	end: number;
	query: string;
};

export type ComposerEditorSnapshot = {
	text: string;
	hasText: boolean;
	trigger?: ComposerTrigger;
	/** The caret's offset into text; undefined without a selection in the editor. */
	caret?: number;
	/** The people and teams the draft's chips name, each once, in order. */
	mentions?: ComposerMention[];
	/**
	 * Every chip, in document order, a person named twice twice: what restores
	 * the draft's chips (setText) so two people who share a name stay distinct.
	 */
	mentionChips?: ComposerMention[];
};

export type ComposerPromptSuggestion = { id: string; text: string; onDismiss?: () => void };

export type ComposerEditorHandle = {
	focus(): void;
	clear(): void;
	/** Replaces the text with the caret at its end (or start); `mentions` names its chips (else the draft's saved ones; [] for none). */
	setText(
		text: string,
		caret?: "start" | "end",
		mentions?: readonly ComposerMention[],
		options?: { preserveFocus?: boolean },
	): void;
	/** Where a collapsed caret sits relative to the whole text; undefined for a range. */
	caretBoundary(): { atStart: boolean; atEnd: boolean } | undefined;
	/** Replaces the trigger with a chip: a file, folder or skill by its value, a person or team, or a session or pull request. */
	insertToken(trigger: ComposerTrigger, value: ComposerTokenValue): void;
	appendText(text: string): void;
	/** Removes the typed `/query` or `@query`, for a completion that runs instead of inserting. */
	removeTrigger(trigger: ComposerTrigger): void;
	/**
	 * Shows a dictation transcript at the caret (or the end), replacing the one
	 * shown before it, so the words appear as they are recognized.
	 */
	dictate(text: string): void;
	/** Ends the dictated run: kept as ordinary text, or removed. */
	endDictation(keep: boolean): void;
	/** Undoes the last history step, which is the whole dictated run while it is the latest. */
	undo(): void;
	/** Inserts a file reference chip at the caret (or the end) that sends `wire`. */
	insertReference(path: string, display: string, wire: string): void;
	/** Inserts a session or pull request chip at the caret (or the end), as the `@` menu would. */
	insertChip(reference: ComposerReference | ComposerMention): void;
	/** Types text at the caret (or the end), as if the person had: `@` opens the mention menu. */
	insertText(text: string): void;
	/**
	 * Hold the caret's place for images still being staged. Returns a reservation
	 * for fillImages, so the chips land where the user pasted, not wherever the
	 * caret has moved by the time staging finishes.
	 */
	reserveImages(): string | undefined;
	/** Replace a reservation with one chip per staged image path (none removes it). */
	fillImages(reservation: string, paths: string[]): void;
	/** Drop every inline chip for an image that left the attachment list. */
	removeImage(path: string): void;
	/**
	 * Drop chips whose image is not in `attached` (an undo can restore a chip
	 * after its image was removed). Typed text is never touched.
	 */
	pruneImages(attached: string[]): boolean;
	getSnapshot(): ComposerEditorSnapshot;
	flushPendingSnapshot(): void;
	/** The skill and file chips in the text, so the sent message can draw them again. */
	getTokens(): ComposerSentToken[];
};

/** What an inline image chip shows for a staged path; the path itself is the wire text. */
export type ComposerImage = { path: string; name: string; src?: string };

const ComposerImages = createContext<ComposerImage[]>([]);

/** An empty path is a reservation whose image is still being staged. */
function ComposerImageChip({ path }: { path: string }) {
	const { t } = useTranslation();
	const images = useContext(ComposerImages);
	const index = images.findIndex((candidate) => candidate.path === path);
	const image = images[index];
	if (!path) {
		return (
			<span
				data-composer-token="image-pending"
				contentEditable={false}
				className={cn(COMPOSER_CHIP_CLASS, "rounded-sm border border-dashed border-border-strong bg-transparent leading-4.5 text-muted-foreground select-none")}
			>
				<ImageIcon aria-hidden="true" className="size-icon-xs shrink-0 self-center" />
				…
			</span>
		);
	}
	return (
		<span
			data-composer-token="image"
			data-value={path}
			contentEditable={false}
			title={image?.name}
			className={cn(IMAGE_CHIP_CLASS, !image?.src && "pl-1.5", "max-w-48 select-none")}
		>
			{image?.src ? (
				<img src={image.src} alt="" className={IMAGE_CHIP_THUMB_CLASS} />
			) : (
				<ImageIcon aria-hidden="true" className="size-icon-sm shrink-0 self-center" />
			)}
			{/* Numbered like the sent message will be; the file name stays in the tooltip. */}
			<span className="min-w-0 overflow-clip text-ellipsis">
				{image ? t("chat.image.numbered", { index: index + 1 }) : t("chat.image.untitled")}
			</span>
		</span>
	);
}

/**
 * A pasted or typed link drawn the same way a sent user message draws it: a chip
 * for a pull request, an issue, a commit or a place in the app, and for a web link the site's chip in
 * a bot's chat, else its favicon and address.
 */
function ComposerLinkChip({ href }: { href: string }) {
	const chatBrowserOpen = useChatBrowserOpen();
	const siteChip = useContext(BubbleReplies) || githubLinkLabel(href) !== undefined;
	if (!isWebLink(href)) {
		return (
			<span data-composer-token="link" data-value={href} contentEditable={false} className="select-none">
				<ComposerLinkProvider>
					<SessionLabelLink href={href} labelText={href}>{href}</SessionLabelLink>
				</ComposerLinkProvider>
			</span>
		);
	}
	const pullRequest = readPullRequestLink(href);
	if (pullRequest) {
		return (
			<AppLink
				href={href}
				data-composer-token="link"
				data-value={href}
				contentEditable={false}
				onBrowserOpen={chatBrowserOpen}
				title={pullRequest.plain ? undefined : href}
				hoverPreview={() => <PullRequestHoverCard url={pullRequest.url} onBrowserOpen={chatBrowserOpen} />}
				target="_blank"
				rel="noreferrer noopener"
				className={cn(PULL_REQUEST_CHIP_CLASS, "select-none")}
			>
				<PullRequestChipContent href={pullRequest.url} number={pullRequest.number} />
			</AppLink>
		);
	}
	return (
		<AppLink
			href={href}
			data-composer-token="link"
			data-value={href}
			contentEditable={false}
			onBrowserOpen={chatBrowserOpen}
			target="_blank"
			rel="noreferrer noopener"
			{...(siteChip
				? { "data-link-chip": "", title: href, className: cn(LINK_CHIP_CLASS, "select-none") }
				: { className: cn(MARKDOWN_LINK_CLASS, "[overflow-wrap:anywhere]") })}
		>
			{siteChip ? <LinkSiteChipContent url={href} /> : (
				<>
					<InlineLinkFavicon href={href} />
					{href}
				</>
			)}
		</AppLink>
	);
}

type TokenKind = "skill" | "file" | "image" | "person" | "team" | "bot" | "link" | "session" | "secret";

export type ComposerTokenValue = string | ComposerMention | ComposerReference | ComposerFeature;

const completionHandledEvents = new WeakSet<Event>();
const PROGRAMMATIC_TEXT_UPDATE_TAG = "ao:composer-programmatic-text";
const IMMEDIATE_SNAPSHOT_TAG = "ao:composer-immediate-snapshot";
const KEEP_ATTACHMENTS_TAG = "ao:composer-keep-attachments";
const FLUSH_BEFORE_KEYS = new Set(["Enter", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

type SerializedComposerTokenNode = Spread<
	{
		kind: TokenKind;
		value: string;
		display: string;
		wire: string;
	},
	SerializedLexicalNode
>;

/** Reserves the scrollbar edge so classic scrollbars do not reflow text or push the left edge past the toolbar. */
const COMPOSER_SCROLL_GUTTER = "chat-composer-scrollbar [scrollbar-gutter:stable]";

const DICTATION_PLACEHOLDERS = {
	idle: "chat.dictation.placeholder",
	starting: "chat.dictation.starting",
	listening: "chat.dictation.placeholder",
	loading: "chat.dictation.loading",
	finishing: "chat.dictation.transcribing",
} as const satisfies Record<DictationStage, string>;

/**
 * One letter of a dictation in progress, kept apart from the draft's own text
 * until recording ends, when the run becomes plain text.
 */
class DictationLetterNode extends TextNode {
	static override getType(): string {
		return "dictation-letter";
	}

	static override clone(node: DictationLetterNode): DictationLetterNode {
		return new DictationLetterNode(node.__text, node.__key);
	}

	static override importJSON(serialized: SerializedTextNode): DictationLetterNode {
		return new DictationLetterNode(serialized.text).updateFromJSON(serialized);
	}

	override createDOM(config: EditorConfig): HTMLElement {
		const dom = super.createDOM(config);
		// Still being recognized: the final transcript replaces these with plain text.
		dom.setAttribute("data-dictation-pending", "true");
		dom.classList.add("text-muted-foreground");
		return dom;
	}
}

class ComposerTokenNode extends DecoratorNode<JSX.Element> {
	__kind: TokenKind;
	__value: string;
	__display: string;
	__wire: string;

	static override getType(): string {
		return "composer-token";
	}

	static override clone(node: ComposerTokenNode): ComposerTokenNode {
		return new ComposerTokenNode(
			node.__kind,
			node.__value,
			node.__display,
			node.__wire,
			node.__key,
		);
	}

	static override importJSON(serialized: SerializedComposerTokenNode): ComposerTokenNode {
		return new ComposerTokenNode(
			serialized.kind,
			serialized.value,
			serialized.display,
			serialized.wire,
		);
	}

	constructor(kind: TokenKind, value: string, display: string, wire: string, key?: NodeKey) {
		super(key);
		this.__kind = kind;
		this.__value = value;
		this.__display = display;
		this.__wire = wire;
	}

	override exportJSON(): SerializedComposerTokenNode {
		return {
			...super.exportJSON(),
			type: "composer-token",
			version: 1,
			kind: this.__kind,
			value: this.__value,
			display: this.__display,
			wire: this.__wire,
		};
	}

	override createDOM(_config: EditorConfig): HTMLElement {
		return document.createElement("span");
	}

	override updateDOM(): false {
		return false;
	}

	override isInline(): true {
		return true;
	}

	override isKeyboardSelectable(): false {
		return false;
	}

	override getTextContent(): string {
		return this.__wire;
	}

	override decorate(): JSX.Element {
		if (this.__kind === "image") return <ComposerImageChip path={this.__value} />;
		if (this.__kind === "link") return <ComposerLinkChip href={this.__value} />;
		if (this.__kind === "person" || this.__kind === "team" || this.__kind === "bot") {
			return (
				<MentionChip
					look={readMention(this)?.look}
					className="select-none"
					contentEditable={false}
					data-composer-token={this.__kind}
					data-value={this.__value}
					kind={this.__kind}
					name={this.__display}
				/>
			);
		}
		const session = this.__kind === "session" ? sessionChipValue(this.__value) : undefined;
		// The same chip a sent message draws, with the same hover card.
		return (
			<ComposerChipPreview kind={this.__kind} value={this.__value} label={this.__display} href={session?.href}>
				<ComposerChip
					data-composer-token={this.__kind}
					data-value={this.__value}
					contentEditable={false}
					className="select-none"
					kind={this.__kind}
					value={this.__value}
					label={this.__display}
					mark={session?.href ? <ComposerSessionMark href={session.href} provider={session.provider} /> : undefined}
				/>
			</ComposerChipPreview>
		);
	}
}

function ComposerSessionMark({ href, provider }: { href: string; provider?: string }) {
	const { sessionHostId, sessionSourceKind } = useContext(ComposerChipSourcesContext);
	return (
		<LinkedSessionMark
			href={href}
			sourceHostId={sessionHostId}
			sourceKind={sessionSourceKind}
			fallback={provider ? <AgentAvatar provider={provider} decorative className="size-icon-sm! shrink-0 self-center" /> : <AOMascot className="size-icon-sm shrink-0 self-center" />}
		/>
	);
}

function $createComposerTokenNode(kind: TokenKind, value: string): ComposerTokenNode {
	if (kind === "image" || kind === "link") return new ComposerTokenNode(kind, value, value, value);
	const wire = kind === "skill" ? `/${value}` : /\s/.test(value) ? `"${value}"` : value;
	// A folder ends in a slash and reads as its own name: `chat/`.
	const slash = value.lastIndexOf("/", value.length - 2);
	// A `skill:` command reads as `/name` like every other agent's; the wire still
	// carries the command the agent runs.
	const skillName = skillCommandName(value);
	const display = kind === "skill" ? (skillName ? `/${skillName}` : wire) : slash >= 0 ? value.slice(slash + 1) : value;
	return new ComposerTokenNode(kind, value, display, wire);
}

/** A person or team chip; its value carries the whole mention, so a restore or send reads it back. */
function $createMentionNode(mention: ComposerMention): ComposerTokenNode {
	return new ComposerTokenNode(mention.kind, JSON.stringify(mention), mention.name, mentionText(mention));
}

/**
 * A session's chip reads as its title beside its agent's logo; the message
 * carries a link the agent and the sent message both resolve.
 */
function $createSessionNode({ href, title, provider }: Extract<ComposerReference, { kind: "session" }>): ComposerTokenNode {
	const label = title.replace(/\s+/g, " ").trim().replace(/[\\[\]`*_~<&]/g, "\\$&");
	return new ComposerTokenNode("session", JSON.stringify({ href, provider }), title, label ? `[${label}](${href})` : href);
}

function sessionChipValue(value: string): { href?: string; provider?: string } {
	try {
		const { href, provider } = JSON.parse(value) as { href?: unknown; provider?: unknown };
		return {
			href: typeof href === "string" && href ? href : undefined,
			provider: typeof provider === "string" && provider ? provider : undefined,
		};
	} catch {
		return {};
	}
}

function $createTokenNode(kind: TriggerKind, value: ComposerTokenValue): ComposerTokenNode {
	if (typeof value === "string") return $createComposerTokenNode(kind, value);
	if (value.kind === "link") return $createComposerTokenNode("link", value.href);
	if (value.kind === "session") return $createSessionNode(value);
	if (value.kind === "secret") return new ComposerTokenNode("secret", value.name, value.name, value.wire);
	// Reads as the feature's name and sends the agent its instruction.
	if (value.kind === "feature") return new ComposerTokenNode("skill", `${FEATURE_CHIP_PREFIX}${value.id}`, value.label, value.wire);
	return $createMentionNode(value);
}

function readMention(node: ComposerTokenNode): ComposerMention | undefined {
	if (node.__kind !== "person" && node.__kind !== "team" && node.__kind !== "bot") return undefined;
	try {
		const value = JSON.parse(node.__value) as Partial<ComposerMention>;
		if (value.kind !== node.__kind || typeof value.id !== "string" || typeof value.name !== "string") return undefined;
		return value as ComposerMention;
	} catch {
		return undefined;
	}
}

/**
 * Whether a mention chip reads as its name where it stands, as a reader's copy
 * draws mentions (splitByMentions): at the start or after a space, and not
 * run on by a letter, digit or underscore.
 */
function $chipStandsAlone(node: ComposerTokenNode): boolean {
	const before = node.getPreviousSibling()?.getTextContent() ?? "";
	const after = node.getNextSibling()?.getTextContent() ?? "";
	return (before === "" || /\s$/.test(before)) && !continuesMentionName(after, 0);
}

/** A mention chip as the plain text it reads as (its mention goes with it). */
function $unchip(node: ComposerTokenNode): void {
	node.replace($createTextNode(node.getTextContent()));
}

/**
 * Every mention chip in the draft, in document order (a person named twice is
 * there twice). A chip that does not read as its name where it stands (see
 * $chipStandsAlone) is not one: what is sent mentions only what readers see.
 */
function $mentionChips(): ComposerMention[] {
	const found: Array<{ mention: ComposerMention; before: string }> = [];
	let text = "";
	const visit = (node: LexicalNode) => {
		if ($isElementNode(node)) {
			for (const child of node.getChildren()) visit(child);
			return;
		}
		if (node instanceof ComposerTokenNode) {
			const mention = readMention(node);
			if (mention && $chipStandsAlone(node)) found.push({ mention, before: text });
		}
		// The restore reads the text after an image from its start, so a name there counts.
		const image = node instanceof ComposerTokenNode && node.__kind === "image";
		text += image ? ` ${node.getTextContent()} ` : node.getTextContent();
	};
	for (const paragraph of $getRoot().getChildren()) {
		visit(paragraph);
		text += "\n";
	}
	const names = found.map(({ mention }) => mention.name);
	return found.map(({ mention, before }) => mention.kind === "bot"
		? { ...mention, at: countMentionText(before, names, mention.name) }
		: mention);
}

function $insertComposerReference(path: string, display: string, wire: string): void {
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) {
		$getRoot().selectEnd();
		selection = $getSelection();
	}
	if (!$isRangeSelection(selection)) return;
	selection.insertNodes([new ComposerTokenNode("file", path, display, wire), $createTextNode(" ")]);
}

function $insertComposerChip(reference: ComposerReference | ComposerMention): void {
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) {
		$getRoot().selectEnd();
		selection = $getSelection();
	}
	if (!$isRangeSelection(selection)) return;
	// A chip reads as its name only on its own, so it is kept off the word before it.
	const { anchor } = selection;
	const before = anchor.type === "text" ? anchor.getNode().getTextContent().slice(0, anchor.offset) : "";
	const nodes: LexicalNode[] = [$createTokenNode("file", reference), $createTextNode(" ")];
	if (before && !/\s$/.test(before)) nodes.unshift($createTextNode(" "));
	selection.insertNodes(nodes);
}

function $serializeComposer(): string {
	return $getRoot()
		.getChildren()
		.map((child) => child.getTextContent())
		.join("\n");
}

function $isComposerEmpty(): boolean {
	const root = $getRoot();
	const count = root.getChildrenSize();
	if (count === 0) return true;
	if (count > 1) return false;
	const first = root.getFirstChild();
	if (!first) return true;
	if ($isElementNode(first)) {
		const child = first.getFirstChild();
		if (!child) return true;
		if (child === first.getLastChild() && $isTextNode(child)) return child.getTextContentSize() === 0;
	}
	return first.getTextContent().length === 0;
}

function $composerTokens(): ComposerSentToken[] {
	return $getRoot()
		.getChildren()
		.flatMap((paragraph) => ($isElementNode(paragraph) ? paragraph.getChildren() : []))
		.flatMap<ComposerSentToken>((child) =>
			// Mentions travel as their own tokens beside the text (see $mentionChips).
			child instanceof ComposerTokenNode && (child.__kind === "skill" || child.__kind === "file" || child.__kind === "secret")
				? [{ kind: child.__kind, value: child.__value, display: child.__display, wire: child.__wire }]
				: [],
		);
}

/**
 * What onComplete returns for a choice that runs at once rather than becoming a
 * chip, such as AO's `/model`: the typed trigger is removed and nothing inserted.
 */
export const CONSUME_TRIGGER = Symbol("consume-trigger");

/**
 * What onComplete returns when the key acted inside the menu, such as opening a
 * folder or going back a level: the typed trigger stays and nothing is inserted.
 */
export const KEEP_TRIGGER = Symbol("keep-trigger");

function $removeComposerTrigger(trigger: ComposerTrigger): boolean {
	const node = $getNodeByKey<LexicalNode>(trigger.nodeKey);
	if (!$isTextNode(node)) return false;
	const text = node.getTextContent();
	const expected = `${trigger.kind === "skill" ? "/" : "@"}${trigger.query}`;
	if (text.slice(trigger.start, trigger.end) !== expected) return false;
	const before = text.slice(0, trigger.start);
	// Drop the space after the trigger too, so no gap is left where it was.
	const after = text.slice(trigger.end).replace(/^ /, "");
	node.setTextContent(before + after);
	node.select(before.length, before.length);
	return true;
}

function $insertComposerToken(trigger: ComposerTrigger, value: ComposerTokenValue): boolean {
	const node = $getNodeByKey<LexicalNode>(trigger.nodeKey);
	if (!$isTextNode(node)) return false;
	const text = node.getTextContent();
	const expected = `${trigger.kind === "skill" ? "/" : "@"}${trigger.query}`;
	if (text.slice(trigger.start, trigger.end) !== expected) return false;

	const before = text.slice(0, trigger.start);
	const after = text.slice(trigger.end);
	const token = $createTokenNode(trigger.kind, value);
	const tail = $createTextNode(/^\s/.test(after) ? after : ` ${after}`);
	if (before) {
		const head = $createTextNode(before);
		node.replace(head);
		head.insertAfter(token);
	} else {
		node.replace(token);
	}
	token.insertAfter(tail);
	tail.select(1, 1);
	return true;
}

/** Whether `node` sits inside an open triple-backtick fenced code block. */
function $isNodeInCodeFence(node: LexicalNode): boolean {
	const top = node.getTopLevelElement();
	if (!top) return false;
	let inFence = false;
	for (const block of $getRoot().getChildren()) {
		if (block.is(top)) break;
		for (const line of block.getTextContent().split("\n")) {
			if (isCodeFenceLine(line)) inFence = !inFence;
		}
	}
	if ($isElementNode(top)) {
		let before = "";
		for (const child of top.getChildren()) {
			if (child.is(node)) break;
			before += child.getTextContent();
		}
		const lines = before.split("\n");
		// Only completed lines before `node`'s line can toggle a fence for it.
		for (let i = 0; i < lines.length - 1; i++) {
			if (isCodeFenceLine(lines[i]!)) inFence = !inFence;
		}
	}
	return inFence;
}

/** Text on the current line preceding `node` (stopping at the previous newline). */
function $textBeforeInLine(node: LexicalNode): string {
	const parent = node.getParent();
	if (!$isElementNode(parent)) return "";
	let text = "";
	for (const child of parent.getChildren()) {
		if (child.is(node)) break;
		const content = child.getTextContent();
		const newline = content.lastIndexOf("\n");
		text = newline >= 0 ? content.slice(newline + 1) : text + content;
	}
	return text;
}

/**
 * Code ranges (fenced blocks, closed multi-line inline code spans, or an
 * unclosed inline code span before `node`) expressed as offsets within `node`.
 */
function $codeRangesForNode(node: TextNode): Array<readonly [number, number]> {
	const root = $getRoot();
	let nodeStart = 0;
	let found = false;
	for (const paragraph of root.getChildren()) {
		if (paragraph.is(node) || ($isElementNode(paragraph) && paragraph.isParentOf(node))) {
			nodeStart += $textBefore(paragraph, node);
			found = true;
			break;
		}
		nodeStart += paragraph.getTextContent().length + 1;
	}
	if (!found) return [];

	const doc = $serializeComposer();
	const nodeLen = node.getTextContentSize();
	const nodeEnd = nodeStart + nodeLen;
	const ranges: Array<readonly [number, number]> = [];
	for (const [from, to] of codeRangesInText(doc)) {
		if (to <= nodeStart || from >= nodeEnd) continue;
		ranges.push([Math.max(from - nodeStart, 0), Math.min(to - nodeStart, nodeLen)]);
	}
	// If the caret is typing inside an unclosed inline backtick span that opened
	// earlier in the same paragraph (before a blank line), treat the node as code.
	if (ranges.length === 0) {
		const paraStart = doc.lastIndexOf("\n\n", Math.max(nodeStart - 1, 0));
		const before = doc.slice(paraStart < 0 ? 0 : paraStart + 2, nodeStart);
		if (isInsideInlineCode(before, before.length)) return [[0, nodeLen]];
	}
	return ranges;
}

/**
 * The `[start, end]` character offsets of `selection` within `node` if the
 * selection touches `node` (collapsed caret or intersecting range), else undefined.
 */
function $selectionRangeInTextNode(
	selection: BaseSelection | null,
	node: TextNode,
): readonly [number, number] | undefined {
	if (!$isRangeSelection(selection)) return undefined;
	const startPoint = selection.isBackward() ? selection.focus : selection.anchor;
	const endPoint = selection.isBackward() ? selection.anchor : selection.focus;
	const startsInNode = startPoint.type === "text" && startPoint.getNode().is(node);
	const endsInNode = endPoint.type === "text" && endPoint.getNode().is(node);
	if (startsInNode && endsInNode) return [startPoint.offset, endPoint.offset];
	if (!startsInNode && !endsInNode && !selection.getNodes().some((candidate) => candidate.is(node))) return undefined;
	return [
		startsInNode ? startPoint.offset : 0,
		endsInNode ? endPoint.offset : node.getTextContentSize(),
	];
}

/** Text on the current line before the start of `selection`, plus whether it is in a fenced code block. */
function $selectionLineContext(selection: RangeSelection): { beforeInLine: string; inCodeFence: boolean } {
	const start = selection.isBackward() ? selection.focus : selection.anchor;
	const node = start.getNode();
	let inCodeFence = $isNodeInCodeFence(node);
	let beforeInLine = "";
	if (start.type === "text" && $isTextNode(node)) {
		beforeInLine = $textBeforeInLine(node) + node.getTextContent().slice(0, start.offset);
	} else if ($isElementNode(node)) {
		for (const child of node.getChildren().slice(0, start.offset)) {
			const content = child.getTextContent();
			const newline = content.lastIndexOf("\n");
			beforeInLine = newline >= 0 ? content.slice(newline + 1) : beforeInLine + content;
		}
	}
	const lines = beforeInLine.split("\n");
	for (let i = 0; i < lines.length - 1; i++) {
		if (isCodeFenceLine(lines[i]!)) inCodeFence = !inCodeFence;
	}
	return { beforeInLine: lines[lines.length - 1] ?? "", inCodeFence };
}

function $afterSelectionStartsWithSpace(selection: RangeSelection): boolean {
	const end = selection.isBackward() ? selection.anchor : selection.focus;
	const node = end.getNode();
	let nextText = "";
	if (end.type === "text" && $isTextNode(node)) {
		nextText = node.getTextContent().slice(end.offset);
		if (!nextText) nextText = node.getNextSibling()?.getTextContent() ?? "";
	} else if ($isElementNode(node)) {
		nextText = node.getChildAtIndex(end.offset)?.getTextContent() ?? "";
	}
	return /^[ \t]/.test(nextText);
}

function $replaceEditorText(text: string, attached: string[] = [], caret: "start" | "end" = "end", mentions: readonly ComposerMention[] = []): void {
	const root = $getRoot();
	root.clear();
	// The draft is saved as text, its chips beside it in order: each `@Name`
	// becomes the chip that was there, across every line.
	const split = mentionSplitter(mentions);
	// Compute fenced and multi-line inline code ranges across the full draft so
	// URLs inside a multi-line code span stay plain text on restore.
	const allCodeRanges = codeRangesInText(text);
	let lineOffset = 0;
	for (const line of text.split("\n")) {
		const paragraph = $createParagraphNode();
		let cursor = lineOffset;
		// A restored draft is plain text; paths of still-attached images become chips
		// again, and so do the mentions and web links it held. Any other path stays
		// the text the user typed.
		for (const segment of splitInlineImagePaths(line, (path) => attached.includes(path))) {
			if (segment.path !== undefined) {
				paragraph.append($createComposerTokenNode("image", segment.path));
				cursor += segment.path.length;
				continue;
			}
			for (const part of split(segment.text).flatMap<ReturnType<typeof splitSecretMentions>[number] | ComposerMention>((piece) => typeof piece === "string" ? splitSecretMentions(piece) : [piece])) {
				if (typeof part !== "string") {
					const chip = $createTokenNode("skill", part);
					paragraph.append(chip);
					cursor += chip.getTextContent().length;
					continue;
				}
				const partStart = cursor;
				const partEnd = partStart + part.length;
				const partCodeRanges: Array<readonly [number, number]> = [];
				for (const [from, to] of allCodeRanges) {
					if (to <= partStart || from >= partEnd) continue;
					partCodeRanges.push([Math.max(from - partStart, 0), Math.min(to - partStart, part.length)]);
				}
				for (const linkSegment of splitComposerLinks(part, partCodeRanges)) {
					paragraph.append(
						linkSegment.href
							? $createComposerTokenNode("link", linkSegment.href)
							: $createTextNode(linkSegment.text),
					);
				}
				cursor = partEnd;
			}
		}
		root.append(paragraph);
		lineOffset += line.length + 1;
	}
	if (caret === "start") root.selectStart();
	else root.selectEnd();
}

/** True when nothing precedes (or follows) the point in the whole document. */
function $isAtDocumentEdge(point: RangeSelection["anchor"], edge: "start" | "end"): boolean {
	let node: LexicalNode = point.getNode();
	const size = $isTextNode(node) ? node.getTextContentSize() : $isElementNode(node) ? node.getChildrenSize() : 0;
	if (point.offset !== (edge === "start" ? 0 : size)) return false;
	for (let parent = node.getParent(); parent; node = parent, parent = node.getParent()) {
		if ((edge === "start" ? node.getPreviousSibling() : node.getNextSibling()) !== null) return false;
	}
	return true;
}

/**
 * Read from the DOM: Lexical adopts a native caret move on `selectionchange`, which
 * can still be queued when the next arrow key arrives.
 */
function $caretBoundary(editor: LexicalEditor): { atStart: boolean; atEnd: boolean } | undefined {
	const selection = $createRangeSelectionFromDom(getDOMSelectionFromTarget(editor.getRootElement()), editor) ?? $getSelection();
	if (!$isRangeSelection(selection) || !selection.isCollapsed()) return undefined;
	return {
		atStart: $isAtDocumentEdge(selection.anchor, "start"),
		atEnd: $isAtDocumentEdge(selection.anchor, "end"),
	};
}

/** The text just after the selection's focus, on its line. */
function $textAfterCaret(selection: RangeSelection): string {
	const { focus } = selection;
	const node = focus.getNode();
	return $isTextNode(node)
		? node.getTextContent().slice(focus.offset) || (node.getNextSibling()?.getTextContent() ?? "")
		: $isElementNode(node)
			? (node.getChildAtIndex(focus.offset)?.getTextContent() ?? "")
			: "";
}

/** True when the character before the point would run into an inserted chip's text. */
function $joinsPreviousWord(point: RangeSelection["anchor"]): boolean {
	const node = point.getNode();
	const before = $isTextNode(node)
		? node.getTextContent().slice(0, point.offset) || (node.getPreviousSibling()?.getTextContent() ?? "")
		: $isElementNode(node) && point.offset > 0
			? (node.getChildAtIndex(point.offset - 1)?.getTextContent() ?? "")
			: "";
	return /\S$/.test(before);
}

/** Scripts that run words together, so text beside them takes no word space. */
const NO_WORD_SEPARATOR = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff66-\uff9f]/;

/**
 * Whether a space keeps `right` a separate word from `left`. Accented Latin
 * letters are ordinary words, and scripts without word separators (CJK, Thai)
 * are never split, so intentional spacing there is left alone.
 */
function $needsWordSpace(left: string, right: string): boolean {
	if (!left || !right || /\s$/.test(left) || /^\s/.test(right)) return false;
	if (/^[.,!?;:)\]}]/.test(right)) return false;
	return !NO_WORD_SEPARATOR.test(left.slice(-1)) && !NO_WORD_SEPARATOR.test(right.slice(0, 1));
}

/** The text just before and after a dictated run, leaving out its own letters. */
function $runSurroundings(run: { anchor: NodeKey; keys: NodeKey[] }): { before: string; after: string } | undefined {
	const anchor = $getNodeByKey(run.anchor);
	const parent = anchor?.getParent();
	if (!anchor || !$isElementNode(parent)) return undefined;
	const own = new Set(run.keys);
	let before = "";
	let after = "";
	let seen = false;
	for (const child of parent.getChildren()) {
		if (child.is(anchor)) {
			seen = true;
			continue;
		}
		if (!seen) before += child.getTextContent();
		else if (!own.has(child.getKey())) after += child.getTextContent();
	}
	return { before, after };
}

function $reserveImages(): string | undefined {
	const reservation = $createComposerTokenNode("image", "");
	const nodes: LexicalNode[] = [reservation, $createTextNode(" ")];
	let selection = $getSelection();
	if (!$isRangeSelection(selection)) {
		// A drop or the file picker can leave no selection; the end is the natural place.
		$getRoot().selectEnd();
		selection = $getSelection();
	}
	if (!$isRangeSelection(selection)) return undefined;
	if (!selection.isCollapsed()) {
		const { focus } = selection;
		const node = focus.getNode();
		if ($isTextNode(node) || $isElementNode(node)) node.select(focus.offset, focus.offset);
		else $getRoot().selectEnd();
		selection = $getSelection();
	}
	if (!$isRangeSelection(selection)) return undefined;
	if ($joinsPreviousWord(selection.anchor)) nodes.unshift($createTextNode(" "));
	selection.insertNodes(nodes);
	return reservation.getKey();
}

function $fillImages(reservation: string, paths: string[]): void {
	const node = $getNodeByKey(reservation);
	// Deleted while staging: the user removed it on purpose, so add nothing back.
	if (!(node instanceof ComposerTokenNode)) return;
	if (paths.length === 0) {
		$removeChip(node);
		return;
	}
	let last: LexicalNode = node;
	paths.forEach((path, index) => {
		const chip = $createComposerTokenNode("image", path);
		if (index === 0) {
			node.replace(chip);
		} else {
			const space = $createTextNode(" ");
			last.insertAfter(space);
			space.insertAfter(chip);
		}
		last = chip;
	});
}

/** Remove a chip and one following space so the words around it don't double-space. */
function $removeChip(chip: LexicalNode): void {
	const next = chip.getNextSibling();
	if ($isTextNode(next) && next.getTextContent().startsWith(" ")) {
		if (next.getTextContent() === " ") next.remove();
		else next.setTextContent(next.getTextContent().slice(1));
	}
	chip.remove();
}

function $hasStaleImageTokens(attached: string[]): boolean {
	for (const paragraph of $getRoot().getChildren()) {
		if (!$isElementNode(paragraph)) continue;
		for (const child of paragraph.getChildren()) {
			if (child instanceof ComposerTokenNode && child.__kind === "image" && !attached.includes(child.__value)) {
				return true;
			}
		}
	}
	return false;
}

function $imageChipPaths(): Set<string> {
	const paths = new Set<string>();
	for (const paragraph of $getRoot().getChildren()) {
		if (!$isElementNode(paragraph)) continue;
		for (const child of paragraph.getChildren()) {
			if (child instanceof ComposerTokenNode && child.__kind === "image" && child.__value) paths.add(child.__value);
		}
	}
	return paths;
}

function $removeImageTokens(remove: (path: string) => boolean): void {
	for (const paragraph of $getRoot().getChildren()) {
		if (!$isElementNode(paragraph)) continue;
		for (const child of paragraph.getChildren()) {
			if (child instanceof ComposerTokenNode && child.__kind === "image" && remove(child.__value)) $removeChip(child);
		}
	}
}

// The text content of container's descendants before target, in document
// order, counted as $serializeComposer counts it.
function $textBefore(container: LexicalNode, target: LexicalNode): number {
	if (!$isElementNode(container)) return 0;
	let count = 0;
	for (const child of container.getChildren()) {
		if (child.is(target)) return count;
		if ($isElementNode(child) && child.isParentOf(target)) return count + $textBefore(child, target);
		count += child.getTextContent().length;
	}
	return count;
}

/** Where a point sits in $serializeComposer's text. */
function $pointOffset(point: RangeSelection["anchor"]): number | undefined {
	const node = point.getNode();
	let offset = 0;
	for (const paragraph of $getRoot().getChildren()) {
		if (paragraph.is(node) || ($isElementNode(paragraph) && paragraph.isParentOf(node))) {
			const within = point.type === "element" && $isElementNode(node)
				? node.getChildren().slice(0, point.offset).reduce((sum, child) => sum + child.getTextContent().length, 0)
				: point.offset;
			return offset + (paragraph.is(node) ? 0 : $textBefore(paragraph, node)) + within;
		}
		offset += paragraph.getTextContent().length + 1;
	}
	return undefined;
}

/** Where the selection's focus sits in $serializeComposer's text. */
function $caretOffset(): number | undefined {
	const selection = $getSelection();
	return $isRangeSelection(selection) ? $pointOffset(selection.focus) : undefined;
}

/** Where a node starts in $serializeComposer's text. */
function $nodeOffset(target: LexicalNode): number | undefined {
	let offset = 0;
	for (const paragraph of $getRoot().getChildren()) {
		if (paragraph.is(target)) return offset;
		if ($isElementNode(paragraph) && paragraph.isParentOf(target)) return offset + $textBefore(paragraph, target);
		offset += paragraph.getTextContent().length + 1;
	}
	return undefined;
}

function $pointInDictation(point: RangeSelection["anchor"], run: { anchor: NodeKey; keys: NodeKey[] }): boolean {
	const offset = $pointOffset(point);
	const anchor = $getNodeByKey(run.anchor);
	if (offset === undefined || !anchor) return false;
	const start = $nodeOffset(anchor);
	if (start === undefined) return false;
	const length = run.keys.reduce((sum, key) => sum + ($getNodeByKey(key)?.getTextContent().length ?? 0), 0);
	return offset >= start && offset <= start + length;
}

function $selectionInDictation(selection: BaseSelection | null, run: { anchor: NodeKey; keys: NodeKey[] }): boolean {
	return $isRangeSelection(selection) && $pointInDictation(selection.anchor, run) && $pointInDictation(selection.focus, run);
}

function $joinsPreviousWordAfterCleanup(point: RangeSelection["anchor"], run: { anchor: NodeKey; keys: NodeKey[] }): boolean {
	const offset = $pointOffset(point);
	const anchor = $getNodeByKey(run.anchor);
	const start = anchor ? $nodeOffset(anchor) : undefined;
	if (offset === undefined || start === undefined) return $joinsPreviousWord(point);
	const length = run.keys.reduce((sum, key) => sum + ($getNodeByKey(key)?.getTextContent().length ?? 0), 0);
	const text = $serializeComposer();
	const before = offset <= start ? text.slice(0, offset) : text.slice(0, start) + text.slice(start + length, offset);
	return /\S$/.test(before);
}

/**
 * The caret's line as $serializeComposer counts it, with the lines above it.
 * Only for a collapsed caret in the plain text node the line starts with, since
 * list keys rewrite the line's start; anything else keeps the default key.
 */
function $caretLine() {
	const selection = $getSelection();
	if (!$isRangeSelection(selection) || !selection.isCollapsed() || selection.anchor.type !== "text") return undefined;
	const node = selection.anchor.getNode();
	if (!$isTextNode(node) || node.getType() !== "text") return undefined;
	const caret = $caretOffset();
	if (caret === undefined) return undefined;
	const text = $serializeComposer();
	const start = caret === 0 ? 0 : text.lastIndexOf("\n", caret - 1) + 1;
	const column = caret - start;
	if (selection.anchor.offset !== column) return undefined;
	const end = text.indexOf("\n", caret);
	return {
		selection,
		node,
		column,
		line: text.slice(start, end < 0 ? undefined : end),
		previous: start === 0 ? [] : text.slice(0, start - 1).split("\n"),
	};
}

/** Rewrites the start of the caret's line as one undo step, keeping the caret on the same text. */
function $applyLinePrefixEdit(node: TextNode, column: number, edit: LinePrefixEdit): boolean {
	if (node.getTextContentSize() < edit.remove) return false;
	$addUpdateTag(HISTORY_PUSH_TAG);
	const selection = node.select(0, edit.remove);
	if (edit.insert) selection.insertText(edit.insert);
	else selection.removeText();
	const caret = Math.max(column - edit.remove, 0) + edit.insert.length;
	if (caret === edit.insert.length) return true;
	const after = $getSelection();
	const anchor = $isRangeSelection(after) ? after.anchor.getNode() : undefined;
	if ($isTextNode(anchor)) anchor.select(caret, caret);
	return true;
}

function editorSnapshot(): ComposerEditorSnapshot {
	const selection = $getSelection();
	const focusPoint = $isRangeSelection(selection) ? selection.focus : undefined;
	const focusNode = focusPoint?.getNode();
	const paragraphs = $getRoot().getChildren();
	let text = "";
	let caret: number | undefined;
	let offset = 0;
	for (let i = 0; i < paragraphs.length; i++) {
		const paragraph = paragraphs[i]!;
		if (i > 0) {
			text += "\n";
			offset += 1;
		}
		if (
			caret === undefined &&
			focusPoint &&
			focusNode &&
			focusPoint.type === "text" &&
			focusNode.getParent()?.is(paragraph) &&
			focusNode.getPreviousSibling() === null
		) {
			caret = offset + focusPoint.offset;
			const paraText = focusNode.getNextSibling() === null ? focusNode.getTextContent() : paragraph.getTextContent();
			text += paraText;
			offset += paraText.length;
			continue;
		}
		if (caret === undefined && focusPoint && focusNode) {
			const isParagraph = paragraph.is(focusNode);
			if (isParagraph || ($isElementNode(paragraph) && paragraph.isParentOf(focusNode))) {
				const within = focusPoint.type === "element" && $isElementNode(focusNode)
					? focusNode.getChildren().slice(0, focusPoint.offset).reduce((sum, child) => sum + child.getTextContent().length, 0)
					: focusPoint.offset;
				caret = offset + (isParagraph ? 0 : $textBefore(paragraph, focusNode)) + within;
			}
		}
		const paraText = paragraph.getTextContent();
		text += paraText;
		offset += paraText.length;
	}
	const mentionChips = text.includes("@") ? $mentionChips() : [];
	const mentions = mentionChips.length > 0 ? uniqueMentions(mentionChips) : mentionChips;
	const hasText = text.trim().length > 0;
	if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
		return { text, hasText, caret, mentions, mentionChips };
	}

	const anchor = selection.anchor;
	const node = anchor.getNode();
	if (!$isTextNode(node) || anchor.type !== "text") {
		return { text, hasText, caret, mentions, mentionChips };
	}

	const active = findActiveTrigger(node.getTextContent(), anchor.offset);
	if (!active) return { text, hasText, caret, mentions, mentionChips };
	return {
		text,
		hasText,
		caret,
		mentions,
		mentionChips,
		trigger: {
			...active,
			key: `${node.getKey()}:${active.start}`,
			nodeKey: node.getKey(),
			end: anchor.offset,
		},
	};
}

function focusEditor(editor: LexicalEditor): void {
	const root = editor.getRootElement();
	// An inert field cannot take focus, but its update would still pull the caret out of the one that has it.
	if (root?.closest("[inert]")) return;
	const native = getDOMSelectionFromTarget(root);
	// A native caret move can precede Lexical's queued selectionchange. Adopt it
	// before focus restores the editor selection, including background clicks.
	if (root && native?.anchorNode && native.focusNode && root.contains(native.anchorNode) && root.contains(native.focusNode)) {
		editor.update(() => {
			const selection = $createRangeSelectionFromDom(native, editor);
			if (selection) $setSelection(selection);
		}, { discrete: true });
	}
	editor.focus();
	if (root && document.activeElement !== root) root.focus({ preventScroll: true });
}

const EditorBridge = forwardRef<
	ComposerEditorHandle,
	{
		disabled?: boolean;
		enterSends: boolean;
		promptSuggestion?: ComposerPromptSuggestion;
		onDismissSuggestion: () => void;
		onEmptyChange: (empty: boolean) => void;
		/** Staged paths of the images attached right now. */
		attachedImages: () => string[];
		onImagesRemoved?: (paths: string[]) => void;
		/** The mentions a restored draft held, made chips again where their text is. */
		savedMentions: () => readonly ComposerMention[];
		onChange: (snapshot: ComposerEditorSnapshot) => void;
		trackCaret?: boolean;
		flushPendingHandleRef: { current: () => void };
		onComplete: (snapshot: ComposerEditorSnapshot, key: "Enter" | "Tab") => ComposerTokenValue | typeof CONSUME_TRIGGER | typeof KEEP_TRIGGER | undefined;
		onEnter: (snapshot: ComposerEditorSnapshot, event: globalThis.KeyboardEvent) => boolean;
	}
>(function EditorBridge({ disabled, enterSends, promptSuggestion, onDismissSuggestion, onEmptyChange, attachedImages, onImagesRemoved, savedMentions, onChange, trackCaret, flushPendingHandleRef, onComplete, onEnter }, ref) {
	const [editor] = useLexicalComposerContext();
	const imagesRemovedRef = useRef(onImagesRemoved);
	imagesRemovedRef.current = onImagesRemoved;
	/** The dictated letters, after an empty anchor node. */
	const dictation = useRef<{ anchor: NodeKey; keys: NodeKey[]; text: string; lost?: boolean; removedImages?: string[]; original: ReturnType<typeof editor.getEditorState> } | null>(null);
	useEffect(() => editor.registerMutationListener(ComposerTokenNode, (mutations, { updateTags, prevEditorState }) => {
		if (!imagesRemovedRef.current || updateTags.has(PROGRAMMATIC_TEXT_UPDATE_TAG) || updateTags.has(KEEP_ATTACHMENTS_TAG)) return;
		const destroyed = prevEditorState.read(() => [...mutations].flatMap(([key, mutation]) => {
			const node = mutation === "destroyed" ? $getNodeByKey(key) : null;
			return node instanceof ComposerTokenNode && node.__kind === "image" && node.__value ? [node.__value] : [];
		}));
		if (destroyed.length === 0) return;
		const kept = editor.getEditorState().read($imageChipPaths);
		const removed = destroyed.filter((path) => !kept.has(path));
		if (removed.length === 0) return;
		const run = dictation.current;
		if (run) run.removedImages = [...(run.removedImages ?? []), ...removed];
		else imagesRemovedRef.current(removed);
	}, { skipInitialization: true }), [editor]);
	/** TextNodes holding a web URL that stayed plain text only because the caret was inside it. */
	const pendingLinkNodes = useRef(new Set<NodeKey>());
	const trackCaretRef = useRef(Boolean(trackCaret));
	trackCaretRef.current = Boolean(trackCaret);
	const lastTriggerRef = useRef(false);

	useEffect(() => editor.setEditable(!disabled), [disabled, editor]);

	// Letters typed right against a mention chip (`@Alex` then `andra`) make
	// text that no longer reads as that name, for the sender or anyone who
	// reads the message: the chip turns into that plain text, and its mention goes.
	// Likewise, typing URL characters directly onto a link chip unchips it so the
	// user can keep editing the URL, and any completed web URL not touching the
	// active caret turns into a clickable link chip matching the sent message.
	useEffect(() => editor.registerNodeTransform(TextNode, (node) => {
		const prev = node.getPreviousSibling();
		const next = node.getNextSibling();
		if (prev instanceof ComposerTokenNode && readMention(prev) && !$chipStandsAlone(prev)) $unchip(prev);
		if (next instanceof ComposerTokenNode && readMention(next) && !$chipStandsAlone(next)) $unchip(next);
		if (node.getType() !== "text") return;

		const text = node.getTextContent();
		const prevLink = prev instanceof ComposerTokenNode && prev.__kind === "link" && continuesComposerUrl(text);
		const nextLink = !prevLink && next instanceof ComposerTokenNode && next.__kind === "link" && precedesComposerUrlInvalidly(text);
		if (!prevLink && !nextLink && !mayContainComposerUrl(text)) {
			if (pendingLinkNodes.current.size > 0) pendingLinkNodes.current.delete(node.getKey());
			return;
		}

		const selection = $getSelection();
		const selectionInNode = $selectionRangeInTextNode(selection, node);
		const caretInNode =
			selectionInNode && selectionInNode[0] === selectionInNode[1] ? selectionInNode[0] : undefined;

		if (prevLink) {
			const merged = $createTextNode(prev.__wire + text);
			prev.remove();
			node.replace(merged);
			if (caretInNode !== undefined) merged.select(prev.__wire.length + caretInNode, prev.__wire.length + caretInNode);
			return;
		}
		if (nextLink) {
			const merged = $createTextNode(text + next.__wire);
			next.remove();
			node.replace(merged);
			if (caretInNode !== undefined) merged.select(caretInNode, caretInNode);
			return;
		}
		const beforeInLine = $textBeforeInLine(node);
		const codeRanges = $codeRangesForNode(node);

		const segments = splitComposerLinks(text, codeRanges);
		if (selectionInNode !== undefined && selectionInNode[0] !== selectionInNode[1]) {
			const hasEligibleUrl = segments.some(
				(segment) =>
					segment.href && !(segment.start === 0 && beforeInLine !== "" && precedesComposerUrlInvalidly(beforeInLine)),
			);
			if (hasEligibleUrl) pendingLinkNodes.current.add(node.getKey());
			else pendingLinkNodes.current.delete(node.getKey());
			return;
		}
		let converted = false;
		let deferredForSelection = false;
		const pieces: Array<{ kind: "text"; text: string; start: number; end: number } | { kind: "link"; href: string }> = [];
		for (const segment of segments) {
			const invalidLead = segment.start === 0 && beforeInLine !== "" && precedesComposerUrlInvalidly(beforeInLine);
			const selectionTouching =
				caretInNode !== undefined && caretInNode >= segment.start && caretInNode <= segment.end;
			if (segment.href && !invalidLead && !selectionTouching) {
				pieces.push({ kind: "link", href: segment.href });
				converted = true;
			} else {
				if (segment.href && !invalidLead && selectionTouching) deferredForSelection = true;
				const last = pieces[pieces.length - 1];
				if (last?.kind === "text") {
					last.text += segment.text;
					last.end = segment.end;
				} else {
					pieces.push({ kind: "text", text: segment.text, start: segment.start, end: segment.end });
				}
			}
		}
		if (!converted) {
			if (deferredForSelection) pendingLinkNodes.current.add(node.getKey());
			else pendingLinkNodes.current.delete(node.getKey());
			return;
		}

		pendingLinkNodes.current.delete(node.getKey());
		let caretTarget: { node: TextNode; offset: number } | undefined;
		const replacement: LexicalNode[] = pieces.map((piece) => {
			if (piece.kind === "link") return $createComposerTokenNode("link", piece.href);
			const textNode = $createTextNode(piece.text);
			if (caretInNode !== undefined && caretInNode >= piece.start && caretInNode <= piece.end) {
				caretTarget = { node: textNode, offset: caretInNode - piece.start };
				if (deferredForSelection) pendingLinkNodes.current.add(textNode.getKey());
			}
			return textNode;
		});
		const [first, ...rest] = replacement;
		if (!first) return;
		node.replace(first);
		let cursorNode: LexicalNode = first;
		for (const item of rest) {
			cursorNode.insertAfter(item);
			cursorNode = item;
		}
		if (caretTarget) caretTarget.node.select(caretTarget.offset, caretTarget.offset);
	}), [editor]);

	// Pasted web links become clickable link chips immediately (no trailing space needed),
	// unless pasted inside a code block, inline code span, or markdown `[label](` target.
	useEffect(() => editor.registerCommand(PASTE_COMMAND, (event) => {
		const clipboard = "clipboardData" in event ? event.clipboardData : null;
		if (!clipboard || (clipboard.files && clipboard.files.length > 0)) return false;
		const raw = clipboard.getData("text/plain");
		if (!raw || !mayContainComposerUrl(raw)) return false;

		const selection = $getSelection();
		if (!$isRangeSelection(selection)) return false;
		const { beforeInLine, inCodeFence: startInFence } = $selectionLineContext(selection);
		if (startInFence || isInsideInlineCode(beforeInLine, beforeInLine.length)) return false;

		const normalized = raw.replace(/\r\n?/g, "\n");
		let hasLink = false;
		const nodes: LexicalNode[] = [];
		for (const segment of splitComposerLinks(normalized)) {
			const invalidLead = segment.start === 0 && beforeInLine !== "" && precedesComposerUrlInvalidly(beforeInLine);
			if (segment.href && !invalidLead) {
				nodes.push($createComposerTokenNode("link", segment.href));
				hasLink = true;
				continue;
			}
			const parts = segment.text.split("\n");
			parts.forEach((part, index) => {
				if (index > 0) nodes.push($createLineBreakNode());
				if (part) nodes.push($createTextNode(part));
			});
		}
		if (!hasLink) return false;

		const lastNode = nodes[nodes.length - 1];
		const trailingChip = lastNode instanceof ComposerTokenNode ? lastNode : undefined;
		const spaceAfter = Boolean(trailingChip && $afterSelectionStartsWithSpace(selection));
		if (trailingChip && !spaceAfter) nodes.push($createTextNode(" "));

		event.preventDefault();
		$addUpdateTag(HISTORY_PUSH_TAG);
		selection.insertNodes(nodes);
		if (trailingChip && spaceAfter) {
			const next = trailingChip.getNextSibling();
			if ($isTextNode(next) && /^[ \t]/.test(next.getTextContent())) next.select(1, 1);
		}
		return true;
	}, COMMAND_PRIORITY_LOW), [editor]);

	// Stepping into a link chip with Left/Right Arrow opens it as editable text at
	// the adjacent character instead of skipping the whole chip (which after a
	// line break also caused Chromium to snap the caret up to the previous line).
	// Moving the caret back out of the URL re-linkifies it via the TextNode transform.
	useEffect(() => {
		const isPlainArrow = (event: globalThis.KeyboardEvent | null): event is globalThis.KeyboardEvent =>
			event !== null &&
			!event.defaultPrevented &&
			!event.shiftKey &&
			!event.metaKey &&
			!event.ctrlKey &&
			!event.altKey &&
			!event.isComposing &&
			!editor.isComposing();

		const removeLeft = editor.registerCommand(KEY_ARROW_LEFT_COMMAND, (event) => {
			if (!isPlainArrow(event)) return false;
			const selection = $getSelection();
			if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
			const { anchor } = selection;
			const anchorNode = anchor.getNode();
			let prev: LexicalNode | null = null;
			if (anchor.type === "text" && anchor.offset === 0) {
				prev = anchorNode.getPreviousSibling();
			} else if (anchor.type === "element" && $isElementNode(anchorNode) && anchor.offset > 0) {
				prev = anchorNode.getChildAtIndex(anchor.offset - 1);
			}
			if (!(prev instanceof ComposerTokenNode) || prev.__kind !== "link") return false;
			event.preventDefault();
			const editable = $createTextNode(prev.__wire);
			prev.replace(editable);
			pendingLinkNodes.current.add(editable.getKey());
			const offset = Math.max(prev.__wire.length - 1, 0);
			editable.select(offset, offset);
			return true;
		}, COMMAND_PRIORITY_LOW);

		const removeRight = editor.registerCommand(KEY_ARROW_RIGHT_COMMAND, (event) => {
			if (!isPlainArrow(event)) return false;
			const selection = $getSelection();
			if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
			const { anchor } = selection;
			const anchorNode = anchor.getNode();
			let next: LexicalNode | null = null;
			if (anchor.type === "text" && anchor.offset === anchorNode.getTextContentSize()) {
				next = anchorNode.getNextSibling();
			} else if (anchor.type === "element" && $isElementNode(anchorNode)) {
				next = anchorNode.getChildAtIndex(anchor.offset);
			}
			// Stepping across a newline onto a line starting with a link chip lands
			// at offset 0 of that link on the new line instead of snapping back up.
			if ($isLineBreakNode(next)) {
				const afterBreak = next.getNextSibling();
				if (afterBreak instanceof ComposerTokenNode && afterBreak.__kind === "link") {
					event.preventDefault();
					const editable = $createTextNode(afterBreak.__wire);
					afterBreak.replace(editable);
					pendingLinkNodes.current.add(editable.getKey());
					editable.select(0, 0);
					return true;
				}
				return false;
			}
			if (!(next instanceof ComposerTokenNode) || next.__kind !== "link") return false;
			event.preventDefault();
			const editable = $createTextNode(next.__wire);
			next.replace(editable);
			pendingLinkNodes.current.add(editable.getKey());
			const offset = Math.min(1, next.__wire.length);
			editable.select(offset, offset);
			return true;
		}, COMMAND_PRIORITY_LOW);

		// Selection-only moves (arrowing or clicking out of an editable URL) do not
		// dirty the TextNode on their own; mark tracked nodes dirty once the caret
		// leaves their URL so the TextNode transform restores the link chip.
		const removeSelectionCheck = editor.registerUpdateListener(({ editorState }) => {
			if (pendingLinkNodes.current.size === 0) return;
			const dirtyKeys: NodeKey[] = [];
			editorState.read(() => {
				const selection = $getSelection();

				for (const key of [...pendingLinkNodes.current]) {
					const node = $getNodeByKey(key);
					if (!$isTextNode(node) || !node.isAttached()) {
						pendingLinkNodes.current.delete(key);
						continue;
					}
					const text = node.getTextContent();
					if (!mayContainComposerUrl(text)) {
						pendingLinkNodes.current.delete(key);
						continue;
					}
					const beforeInLine = $textBeforeInLine(node);
					const codeRanges = $codeRangesForNode(node);
					const inThisNode = $selectionRangeInTextNode(selection, node);
					if (inThisNode !== undefined && inThisNode[0] !== inThisNode[1]) continue;
					const caretInThisNode = inThisNode?.[0];
					const hasDetachedUrl = splitComposerLinks(text, codeRanges).some(
						(segment) =>
							segment.href &&
							!(segment.start === 0 && beforeInLine !== "" && precedesComposerUrlInvalidly(beforeInLine)) &&
							(caretInThisNode === undefined || caretInThisNode < segment.start || caretInThisNode > segment.end),
					);
					if (hasDetachedUrl) dirtyKeys.push(key);
				}
			});
			if (dirtyKeys.length === 0) return;
			editor.update(() => {
				for (const key of dirtyKeys) {
					const node = $getNodeByKey(key);
					if ($isTextNode(node) && node.isAttached()) node.markDirty();
				}
			}, { tag: HISTORY_MERGE_TAG });
		});

		return () => {
			removeLeft();
			removeRight();
			removeSelectionCheck();
		};
	}, [editor]);

	const faviconWarmerRef = useRef<ReturnType<typeof createDraftFaviconWarmer> | null>(null);
	const faviconWarmerHadUrlRef = useRef(false);
	const lastWarmTextRef = useRef<string | undefined>(undefined);
	const lastEmptyRef = useRef<boolean | undefined>(undefined);
	const pendingSnapshotRef = useRef<{ editorState: EditorState; selectionOnly: boolean } | null>(null);
	const pendingFrameRef = useRef<number | undefined>(undefined);
	const pendingTimerRef = useRef<number | undefined>(undefined);
	const flushPendingRef = useRef<() => void>(() => {});
	const cancelPendingSnapshot = useCallback(() => {
		if (pendingFrameRef.current !== undefined) window.cancelAnimationFrame(pendingFrameRef.current);
		if (pendingTimerRef.current !== undefined) window.clearTimeout(pendingTimerRef.current);
		pendingFrameRef.current = undefined;
		pendingTimerRef.current = undefined;
		pendingSnapshotRef.current = null;
	}, []);
	flushPendingHandleRef.current = () => flushPendingRef.current();

	// Links typed or pasted here load their site icons before they are sent.
	useEffect(() => {
		const warmer = createDraftFaviconWarmer();
		faviconWarmerRef.current = warmer;
		const initialText = editor.getEditorState().read($serializeComposer);
		lastWarmTextRef.current = initialText;
		if (mayContainComposerUrl(initialText)) {
			faviconWarmerHadUrlRef.current = true;
			warmer.update(initialText);
		} else {
			faviconWarmerHadUrlRef.current = false;
		}
		return () => {
			warmer.dispose();
			if (faviconWarmerRef.current === warmer) faviconWarmerRef.current = null;
			faviconWarmerHadUrlRef.current = false;
		};
	}, [editor]);

	useImperativeHandle(
		ref,
		() => ({
			focus: () => focusEditor(editor),
			clear: () => {
				editor.update(() => {
					$replaceEditorText("");
					editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
				}, {
					discrete: true,
					tag: PROGRAMMATIC_TEXT_UPDATE_TAG,
				});
			},
			setText: (text, caret, mentions, options) => {
				editor.update(() => {
					if (options?.preserveFocus) $addUpdateTag(SKIP_DOM_SELECTION_TAG);
					$replaceEditorText(text, attachedImages(), caret, mentions ?? savedMentions());
					editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
				}, {
					discrete: true,
					tag: PROGRAMMATIC_TEXT_UPDATE_TAG,
				});
			},
			insertToken: (trigger, value) => {
				flushPendingRef.current();
				editor.update(() => {
					const liveTrigger = editorSnapshot().trigger;
					const resolved = liveTrigger && liveTrigger.key === trigger.key && liveTrigger.kind === trigger.kind
						? liveTrigger
						: trigger;
					$insertComposerToken(resolved, value);
				}, { discrete: true, tag: IMMEDIATE_SNAPSHOT_TAG });
				flushPendingRef.current();
			},
			appendText: (text) => {
				editor.update(() => {
					if (document.activeElement !== editor.getRootElement()) $addUpdateTag(SKIP_DOM_SELECTION_TAG);
					$getRoot().selectEnd();
					const selection = $getSelection();
					if ($isRangeSelection(selection)) selection.insertRawText(text);
				}, { discrete: true });
				flushPendingRef.current();
			},
			removeTrigger: (trigger) => {
				flushPendingRef.current();
				editor.update(() => {
					const liveTrigger = editorSnapshot().trigger;
					const resolved = liveTrigger && liveTrigger.key === trigger.key && liveTrigger.kind === trigger.kind
						? liveTrigger
						: trigger;
					$removeComposerTrigger(resolved);
				}, { discrete: true, tag: IMMEDIATE_SNAPSHOT_TAG });
				flushPendingRef.current();
			},
			dictate: (text) => {
				const continuing = dictation.current !== null;
				const original = editor.getEditorState();
				editor.update(() => {
					let run = dictation.current;
					if (!run) {
						if (!text) return;
						let selection = $getSelection();
						if (!$isRangeSelection(selection)) {
							$getRoot().selectEnd();
							selection = $getSelection();
						}
						if (!$isRangeSelection(selection)) return;
						// Holds the run's place; it stays empty.
						const anchorNode = new DictationLetterNode("");
						selection.insertNodes([anchorNode]);
						run = { anchor: anchorNode.getKey(), keys: [], text: "", original };
						dictation.current = run;
					}
					// Once the user moves the caret out of the run, the words no longer follow it.
					const follow = !continuing || $selectionInDictation($getSelection(), run);
					const around = $runSurroundings(run) ?? { before: "", after: "" };
					const body = text.trim();
					// The words keep their distance from what is already on either side.
					const shown = `${$needsWordSpace(around.before, body) ? " " : ""}${body}${$needsWordSpace(body, around.after) ? " " : ""}`;
					const letters = Array.from(shown);
					run.text = body;
					const nodes = run.keys.map((key) => $getNodeByKey(key)).filter($isTextNode);
					let last: TextNode | null = $getNodeByKey<TextNode>(run.anchor);
					if (!last) {
						// The draft was replaced under the run: its words no longer have a place.
						run.lost = true;
						return;
					}
					const keys: NodeKey[] = [];
					letters.forEach((letter, index) => {
						let node = nodes[index];
						if (node) {
							if (node.getTextContent() !== letter) node.setTextContent(letter);
						} else {
							node = new DictationLetterNode(letter);
							last!.insertAfter(node);
						}
						last = node;
						keys.push(node.getKey());
					});
					for (const extra of nodes.slice(letters.length)) extra.remove();
					run.keys = keys;
					if (follow) last.selectEnd();
				}, continuing ? { discrete: true, tag: HISTORY_MERGE_TAG } : { discrete: true });
			},
			endDictation: (keep) => {
				const run = dictation.current;
				dictation.current = null;
				if (!run) return;
				const editable = editor.isEditable();
				// Reconcile the DOM caret too; read-only updates leave its old position behind.
				editor.setEditable(true);
				if (!keep) { editor.setEditorState(run.original, { tag: KEEP_ATTACHMENTS_TAG }); editor.setEditable(editable); flushPendingRef.current(); return; }
				editor.update(() => {
					const letters = run.keys.map((key) => $getNodeByKey(key)).filter($isTextNode);
					const anchor = $getNodeByKey(run.anchor);
					const text = letters.map((letter) => letter.getTextContent()).join("");
					const selection = $getSelection();
					// The words go where the caret is now, unless it is still in the run.
					const moved = !$selectionInDictation(selection, run);
					if (run.text && anchor && $isRangeSelection(selection) && moved && !run.lost) {
						const start = selection.isBackward() ? selection.focus : selection.anchor;
						const prefix = $joinsPreviousWordAfterCleanup(start, run) && !/^\s/.test(run.text) ? " " : "";
						const after = selection.isCollapsed() ? $textAfterCaret(selection) : "";
						const suffix = /^[\p{L}\p{N}]/u.test(after) && $needsWordSpace(run.text, after) ? " " : "";
						selection.insertText(prefix + run.text + suffix);
					} else if (text && anchor) {
						const plain = $createTextNode(text);
						anchor.insertAfter(plain);
						plain.selectEnd();
					}
					for (const node of [anchor, ...letters]) if (node?.isAttached()) node.remove();
				}, { discrete: true, tag: HISTORY_MERGE_TAG });
				if (run.removedImages) {
					const kept = editor.getEditorState().read($imageChipPaths);
					const gone = run.removedImages.filter((path) => !kept.has(path));
					if (gone.length > 0) imagesRemovedRef.current?.(gone);
				}
				editor.setEditable(editable);
				flushPendingRef.current();
			},
			undo: () => {
				editor.focus();
				editor.update(() => editor.dispatchCommand(UNDO_COMMAND, undefined), { discrete: true });
			},
			insertReference: (path, display, wire) => {
				editor.update(() => {
					$insertComposerReference(path, display, wire);
				}, { discrete: true });
				flushPendingRef.current();
			},
			insertChip: (reference) => {
				editor.update(() => {
					$insertComposerChip(reference);
				}, { discrete: true });
				flushPendingRef.current();
			},
			insertText: (text) => {
				editor.update(() => {
					let selection = $getSelection();
					if (!$isRangeSelection(selection)) {
						$getRoot().selectEnd();
						selection = $getSelection();
					}
					if ($isRangeSelection(selection)) selection.insertText(text);
				}, { discrete: true });
				flushPendingRef.current();
			},
			reserveImages: () => {
				let reservation: string | undefined;
				editor.update(() => {
					reservation = $reserveImages();
				}, { discrete: true });
				return reservation;
			},
			fillImages: (reservation, paths) => {
				editor.update(() => $fillImages(reservation, paths), { discrete: true });
				flushPendingRef.current();
			},
			removeImage: (path) => {
				editor.update(() => $removeImageTokens((candidate) => candidate === path), { discrete: true, tag: KEEP_ATTACHMENTS_TAG });
				flushPendingRef.current();
			},
			pruneImages: (attached) => {
				if (!editor.getEditorState().read(() => $hasStaleImageTokens(attached))) return false;
				editor.update(() => $removeImageTokens((candidate) => !attached.includes(candidate)), { discrete: true, tag: KEEP_ATTACHMENTS_TAG });
				flushPendingRef.current();
				return true;
			},
			getSnapshot: () => editor.getEditorState().read(editorSnapshot),
			flushPendingSnapshot: () => flushPendingRef.current(),
			getTokens: () => editor.getEditorState().read($composerTokens),
			caretBoundary: () => editor.read(() => $caretBoundary(editor)),
		}),
		[attachedImages, editor, savedMentions],
	);

	useLayoutEffect(() => {
		const syncEmpty = (empty: boolean) => {
			if (lastEmptyRef.current === empty) return;
			lastEmptyRef.current = empty;
			onEmptyChange(empty);
		};
		const syncWarmer = (text: string) => {
			if (text === lastWarmTextRef.current) return;
			lastWarmTextRef.current = text;
			const hasUrl = mayContainComposerUrl(text);
			if (hasUrl || faviconWarmerHadUrlRef.current) {
				faviconWarmerHadUrlRef.current = hasUrl;
				faviconWarmerRef.current?.update(text);
			}
		};
		const canSkipSelectionOnly = () => {
			const text = lastWarmTextRef.current;
			return !lastTriggerRef.current && !trackCaretRef.current && (!text || (!text.includes("@") && !text.includes("/")));
		};
		const publishSnapshot = (editorState: EditorState) => {
			const snapshot = editorState.read(editorSnapshot);
			lastTriggerRef.current = Boolean(snapshot.trigger);
			syncEmpty(snapshot.text.length === 0);
			syncWarmer(snapshot.text);
			onChange(snapshot);
		};
		const flushPending = () => {
			const pending = pendingSnapshotRef.current;
			cancelPendingSnapshot();
			if (!pending) return;
			if (pending.selectionOnly) {
				if (canSkipSelectionOnly()) return;
				const snapshot = pending.editorState.read(editorSnapshot);
				lastTriggerRef.current = Boolean(snapshot.trigger);
				onChange(snapshot);
				return;
			}
			publishSnapshot(pending.editorState);
		};
		flushPendingRef.current = flushPending;
		const scheduleSnapshotPublish = (editorState: EditorState, selectionOnly: boolean) => {
			const existing = pendingSnapshotRef.current;
			pendingSnapshotRef.current = {
				editorState,
				selectionOnly: existing ? existing.selectionOnly && selectionOnly : selectionOnly,
			};
			if (pendingFrameRef.current !== undefined || pendingTimerRef.current !== undefined) return;
			pendingFrameRef.current = window.requestAnimationFrame(() => {
				pendingFrameRef.current = undefined;
				if (!pendingSnapshotRef.current || typeof window === "undefined") return;
				pendingTimerRef.current = window.setTimeout(() => {
					pendingTimerRef.current = undefined;
					flushPendingRef.current();
				}, 0);
			});
		};
		const initialText = editor.getEditorState().read($serializeComposer);
		syncEmpty(initialText.length === 0);
		syncWarmer(initialText);
		const unregister = editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves, tags }) => {
			if (tags.has(PROGRAMMATIC_TEXT_UPDATE_TAG)) {
				cancelPendingSnapshot();
				const text = editorState.read($serializeComposer);
				lastTriggerRef.current = false;
				syncEmpty(text.length === 0);
				syncWarmer(text);
				return;
			}
			if (tags.has(IMMEDIATE_SNAPSHOT_TAG)) {
				cancelPendingSnapshot();
				publishSnapshot(editorState);
				return;
			}
			if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
				if (!pendingSnapshotRef.current && canSkipSelectionOnly()) return;
				scheduleSnapshotPublish(editorState, true);
				return;
			}
			syncEmpty(editorState.read($isComposerEmpty));
			scheduleSnapshotPublish(editorState, false);
		});
		return () => {
			unregister();
			flushPending();
		};
	}, [cancelPendingSnapshot, editor, onChange, onEmptyChange]);

	useEffect(() => {
		const complete = (event: globalThis.KeyboardEvent | null, key: "Enter" | "Tab") => {
			// The React capture handler owns send/menu keys before Lexical's native
			// bubble listener. A prevented event was already handled there and must not
			// also insert a newline or a second completion token.
			if (event?.defaultPrevented) return true;
			if (event?.isComposing || event?.keyCode === 229 || event?.shiftKey || editor.isComposing()) return false;
			if (key === "Enter" && !enterSends && !event?.metaKey && !event?.ctrlKey) return false;
			flushPendingRef.current();
			const snapshot = editorSnapshot();
			if (
				key === "Tab" && promptSuggestion && !snapshot.text &&
				!event?.altKey && !event?.ctrlKey && !event?.metaKey
			) {
				const selection = $getSelection();
				if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
				$addUpdateTag(HISTORY_PUSH_TAG);
				$addUpdateTag(IMMEDIATE_SNAPSHOT_TAG);
				// End a generated @path or /skill with a boundary, including after draft
				// restore. Outgoing text is trimmed; ordinary prose stays unchanged.
				const trailingTrigger = findActiveTrigger(promptSuggestion.text, promptSuggestion.text.length);
				selection.insertText(promptSuggestion.text + (trailingTrigger ? " " : ""));
				if (event) {
					completionHandledEvents.add(event);
					event.preventDefault();
				}
				return true;
			}
			const value = onComplete(snapshot, key);
			if (snapshot.trigger && value === KEEP_TRIGGER) {
				if (event) {
					completionHandledEvents.add(event);
					event.preventDefault();
				}
				return true;
			}
			if (snapshot.trigger && value === CONSUME_TRIGGER) {
				if (!$removeComposerTrigger(snapshot.trigger)) return false;
				$addUpdateTag(IMMEDIATE_SNAPSHOT_TAG);
				if (event) {
					completionHandledEvents.add(event);
					event.preventDefault();
				}
				return true;
			}
			// A file or skill by its value, or a person, team, session or pull request.
			if (snapshot.trigger && value && typeof value !== "symbol") {
				if (!$insertComposerToken(snapshot.trigger, value)) return false;
				$addUpdateTag(IMMEDIATE_SNAPSHOT_TAG);
				if (event) {
					completionHandledEvents.add(event);
					event.preventDefault();
				}
				return true;
			}
			if (key === "Enter" && event && onEnter(snapshot, event)) {
				completionHandledEvents.add(event);
				event.preventDefault();
				return true;
			}
			return false;
		};
		const removeEnter = editor.registerCommand(
			KEY_ENTER_COMMAND,
			(event) => {
				// Claim only the editor command: the browser must still confirm the IME
				// candidate, without Lexical inserting a newline or selecting a suggestion.
				if (event?.isComposing || event?.keyCode === 229) return true;
				if (event?.shiftKey || editor.isComposing()) return false;
				if (complete(event, "Enter")) return true;
				return false;
			},
			COMMAND_PRIORITY_HIGH,
		);
		const removeTab = editor.registerCommand(
			KEY_TAB_COMMAND,
			(event) => complete(event, "Tab"),
			COMMAND_PRIORITY_HIGH,
		);
		const removeEscape = editor.registerCommand(KEY_ESCAPE_COMMAND, (event) => {
			flushPendingRef.current();
			if (!promptSuggestion || $serializeComposer() || event.isComposing || editor.isComposing()) return false;
			onDismissSuggestion();
			completionHandledEvents.add(event);
			event.preventDefault();
			event.stopPropagation();
			return true;
		}, COMMAND_PRIORITY_HIGH);
		return () => {
			removeEnter();
			removeTab();
			removeEscape();
		};
	}, [editor, enterSends, onComplete, onDismissSuggestion, onEnter, promptSuggestion]);

	// Markdown list keys. They run after send and completion above decline the
	// key, so they only ever replace a plain newline, Tab focus move or Backspace.
	useEffect(() => {
		const plainKey = (event: globalThis.KeyboardEvent | null): event is globalThis.KeyboardEvent =>
			event !== null && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 &&
			!editor.isComposing() && !event.metaKey && !event.ctrlKey && !event.altKey;
		const handled = (event: globalThis.KeyboardEvent) => {
			event.preventDefault();
			return true;
		};
		const removeEnter = editor.registerCommand(KEY_ENTER_COMMAND, (event) => {
			if (!plainKey(event)) return false;
			const caret = $caretLine();
			const action = caret && listEnter(caret.line, caret.column, caret.previous);
			if (!caret || !action) {
				// Shift+Enter inserts a plain newline (PlainTextPlugin has no default handler).
				if (!event.shiftKey) return false;
				const selection = $getSelection();
				if (!$isRangeSelection(selection)) return false;
				$addUpdateTag(HISTORY_PUSH_TAG);
				selection.insertRawText("\n");
				return handled(event);
			}
			if (action.kind === "exit") return $applyLinePrefixEdit(caret.node, caret.column, action.edit) && handled(event);
			$addUpdateTag(HISTORY_PUSH_TAG);
			caret.selection.insertRawText(action.text);
			return handled(event);
		}, COMMAND_PRIORITY_LOW);
		const removeTab = editor.registerCommand(KEY_TAB_COMMAND, (event) => {
			if (!plainKey(event)) return false;
			const caret = $caretLine();
			const edit = caret && listIndent(caret.line, caret.previous, event.shiftKey);
			return Boolean(caret && edit && $applyLinePrefixEdit(caret.node, caret.column, edit)) && handled(event);
		}, COMMAND_PRIORITY_LOW);
		const removeBackspace = editor.registerCommand(KEY_BACKSPACE_COMMAND, (event) => {
			if (!plainKey(event) || event.shiftKey) return false;
			// A marker always ends in a space or tab; skip reading the draft on every other Backspace.
			const selection = $getSelection();
			if (!$isRangeSelection(selection) || !/[ \t]/.test(selection.anchor.getNode().getTextContent()[selection.anchor.offset - 1] ?? "")) return false;
			const caret = $caretLine();
			const edit = caret && listBackspace(caret.line, caret.column, caret.previous);
			return Boolean(caret && edit && $applyLinePrefixEdit(caret.node, caret.column, edit)) && handled(event);
		}, COMMAND_PRIORITY_LOW);
		return () => {
			removeEnter();
			removeTab();
			removeBackspace();
		};
	}, [editor]);

	return null;
});

/**
 * Fades a changing placeholder (the orchestrator's start-up steps) out, swaps
 * the text, and fades it back in. Fast on purpose. The first text mounts
 * directly.
 */
const PLACEHOLDER_FADE_MS = 80;

function FadingPlaceholder({ text }: { text: string }) {
	const [shown, setShown] = useState(text);
	useEffect(() => {
		if (text === shown) return;
		const timer = setTimeout(() => setShown(text), PLACEHOLDER_FADE_MS);
		return () => clearTimeout(timer);
	}, [text, shown]);
	const lead = shown.split(", ")[0];
	const short = lead && lead !== shown ? lead : undefined;
	return (
		<span
			data-slot="composer-placeholder"
			className="transition-opacity ease-out motion-reduce:transition-none"
			style={{ opacity: text === shown ? 1 : 0, transitionDuration: `${PLACEHOLDER_FADE_MS}ms` }}
		>
			{short ? (
				<>
					<span data-placeholder-full="">{shown}</span>
					<span data-placeholder-short="">{short}</span>
				</>
			) : shown}
		</span>
	);
}

const EMPTY_COMPOSER_IMAGES: ComposerImage[] = [];

export const ComposerEditor = memo(forwardRef<
	ComposerEditorHandle,
	{
		disabled?: boolean;
		/** Takes no input but looks exactly as usual: same text, no dimming. */
		readOnly?: boolean;
		enterSends: boolean;
		/** Hides the text while a send is in flight; the draft is still held for recovery. */
		concealed?: boolean;
		/** While dictating, the words arrive on their own: no caret or suggestion, and a placeholder says what is happening. */
		dictating?: boolean;
		dictationStage?: DictationStage;
		label: string;
		placeholder: string;
		promptSuggestion?: ComposerPromptSuggestion;
		menuOpen: boolean;
		menuId: string;
		activeIndex: number;
		images?: ComposerImage[];
		onImagesRemoved?: (paths: string[]) => void;
		/** The mentions a restored draft held; read when text is set, not at render. */
		savedMentions?: () => readonly ComposerMention[];
		/** A short box (one line at rest), for a reply rather than a message to the agent. */
		compact?: boolean;
		trackCaret?: boolean;
		onBlur?: () => void;
		onChange: (snapshot: ComposerEditorSnapshot) => void;
		onComplete: (snapshot: ComposerEditorSnapshot, key: "Enter" | "Tab") => ComposerTokenValue | typeof CONSUME_TRIGGER | typeof KEEP_TRIGGER | undefined;
		onEnter: (snapshot: ComposerEditorSnapshot, event: globalThis.KeyboardEvent) => boolean;
		onCompositionChange: (isComposing: boolean) => void;
		onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
		onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
	}
>(function ComposerEditor(
	{
		disabled,
		readOnly = false,
		enterSends,
		concealed,
		dictating,
		dictationStage = "listening",
		label,
		placeholder,
		promptSuggestion,
		menuOpen,
		menuId,
		activeIndex,
		images = EMPTY_COMPOSER_IMAGES,
		onImagesRemoved,
		savedMentions,
		compact = false,
		trackCaret,
		onBlur,
		onChange,
		onComplete,
		onEnter,
		onCompositionChange,
		onKeyDown,
		onPaste,
	},
	ref,
) {
	const { t } = useTranslation();
	const suggestionDescriptionId = useId();
	const [dismissedSuggestionId, setDismissedSuggestionId] = useState<string>();
	const [empty, setEmpty] = useState(true);
	const locked = Boolean(disabled) || readOnly;
	const suggestion = empty && !locked && !concealed && !dictating && promptSuggestion?.id !== dismissedSuggestionId
		? promptSuggestion
		: undefined;
	const dismissSuggestion = useCallback(() => {
		if (promptSuggestion) {
			setDismissedSuggestionId(promptSuggestion.id);
			promptSuggestion.onDismiss?.();
		}
	}, [promptSuggestion]);
	const initialConfig = {
		namespace: "AOChatComposer",
		nodes: [ComposerTokenNode, DictationLetterNode],
		editable: !locked,
		theme: { paragraph: "m-0" },
		onError(error: Error) {
			throw error;
		},
	};

	// Read at setText time, not render time, so a draft restore sees the
	// attachments it was restored with.
	const imagesRef = useRef(images);
	imagesRef.current = images;
	const attachedImages = useCallback(() => imagesRef.current.map((image) => image.path), []);
	const savedMentionsRef = useRef(savedMentions);
	savedMentionsRef.current = savedMentions;
	const readSavedMentions = useCallback(() => savedMentionsRef.current?.() ?? [], []);
	const flushPendingSnapshotRef = useRef<() => void>(() => {});
	const compositionEndedAtRef = useRef(0);

	const restingHeight = compact ? "min-h-9" : "min-h-14";
	const composerText = cn("px-[7px] text-body! leading-6", compact ? "py-1" : "pb-1");
	const placeholderNode = useCallback(
		() => (
			<div aria-hidden="true" data-composer-placeholder="" className={cn(
				composerText,
				"text-muted-foreground",
				suggestion
					? cn("whitespace-pre-wrap break-words", restingHeight)
					// Same gutter as the field below, so the first typed character lands where the placeholder began.
					: cn("pointer-events-none absolute inset-x-0 top-0 overflow-hidden", COMPOSER_SCROLL_GUTTER),
			)}>
				{suggestion ? (
					<span data-testid="prompt-suggestion">{suggestion.text}</span>
				) : dictating ? (
					<span>{t(DICTATION_PLACEHOLDERS[dictationStage])}</span>
				) : (
					<FadingPlaceholder text={placeholder} />
				)}
			</div>
		),
		[composerText, dictating, dictationStage, placeholder, restingHeight, suggestion, t],
	);

	return (
		<LexicalComposer initialConfig={initialConfig}>
			<ComposerImages.Provider value={images}>
			<div className="composer-field-frame">
			<div className={cn("composer-field relative", suggestion && cn("max-h-40 overflow-y-auto overscroll-contain", COMPOSER_SCROLL_GUTTER))}>
				<PlainTextPlugin
					placeholder={placeholderNode}
					contentEditable={
						<ContentEditable
							aria-label={label}
							// Like aria-placeholder, the hint describes only an empty field.
							aria-description={empty ? placeholder : undefined}
							aria-describedby={suggestion ? suggestionDescriptionId : undefined}
							aria-disabled={disabled || undefined}
							role="combobox"
							aria-expanded={menuOpen}
							aria-controls={menuOpen ? menuId : undefined}
							aria-activedescendant={
								menuOpen ? `${menuId}-option-${activeIndex}` : undefined
							}
							aria-autocomplete={suggestion ? "both" : "list"}
							onCompositionStart={() => onCompositionChange(true)}
							onCompositionEnd={(event) => {
								compositionEndedAtRef.current = event.nativeEvent.timeStamp;
								onCompositionChange(false);
							}}
							onBlur={() => {
								flushPendingSnapshotRef.current();
								onBlur?.();
							}}
							onKeyDownCapture={(event) => {
								if (event.nativeEvent.isComposing || event.keyCode === 229) return;
								if (FLUSH_BEFORE_KEYS.has(event.key)) flushPendingSnapshotRef.current();
							}}
							onKeyDown={(event) => {
								// IBus Hangul ends the composition first, then delivers the Escape that ended it as a plain key.
								if (event.key === "Escape" && (event.nativeEvent.isComposing || event.keyCode === 229 || event.nativeEvent.timeStamp <= compositionEndedAtRef.current)) {
									event.stopPropagation();
									return;
								}
								if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete")) {
									markComposerTyping();
								}
								if (!completionHandledEvents.has(event.nativeEvent)) onKeyDown(event);
							}}
							onPasteCapture={(event) => {
								onPaste(event);
								if (event.defaultPrevented) event.stopPropagation();
							}}
							className={cn(
								"max-h-40 w-full overflow-y-auto overscroll-contain bg-transparent text-foreground caret-foreground outline-none selection:bg-foreground selection:text-on-foreground",
								restingHeight,
								composerText,
								COMPOSER_SCROLL_GUTTER,
								suggestion && "absolute inset-0 overflow-visible overscroll-auto",
								dictating && "caret-transparent",
								concealed ? "invisible" : disabled && "opacity-50",
							)}
						/>
					}
					ErrorBoundary={LexicalErrorBoundary}
				/>
				{concealed ? <div aria-hidden="true">{placeholderNode()}</div> : null}
				{suggestion ? (
					<span id={suggestionDescriptionId} className="sr-only">
						{placeholder} {t("chat.promptSuggestion.description", { prompt: suggestion.text })}
					</span>
				) : null}
				<HistoryPlugin />
				<EditorBridge
					ref={ref}
					disabled={locked}
					enterSends={enterSends}
					promptSuggestion={suggestion}
					onDismissSuggestion={dismissSuggestion}
					onEmptyChange={setEmpty}
					attachedImages={attachedImages}
					onImagesRemoved={onImagesRemoved}
					savedMentions={readSavedMentions}
					trackCaret={trackCaret}
					flushPendingHandleRef={flushPendingSnapshotRef}
					onChange={onChange}
					onComplete={onComplete}
					onEnter={onEnter}
				/>
			</div>
			</div>
			</ComposerImages.Provider>
		</LexicalComposer>
	);
}));
