import { BotReplyRow } from "./BotReplyRow";
import { uiUsage } from "../../lib/ui-usage-telemetry";
import { AppLink } from "../AppLink";
import { TurnForkButton } from "../SessionForkControls";
import { useAgentAccountLabel } from "../../hooks/useAgentAccounts";
/**
 * Timeline entries for the Chat surface.
 *
 * One component per durable item shape, keyed by sequence so a streaming rewrite
 * updates a message in place instead of remounting it. Every component is a pure
 * function of a domain item: no lifecycle decisions, no capability checks, no
 * re-sorting. Those belong to the daemon.
 */

import { stagedAttachmentParts, attachmentURL, IMAGE_ATTACHMENT_PATH, splitInlineImagePaths } from "./messageAttachments";
import { ChatImage } from "./ChatImage";
import { ToolImageThumbsRow } from "./ToolImageThumbs";
import { useSentAttachmentPreview } from "../../lib/sent-attachment-previews";
import { CloudMessageAttachments } from "./CloudMessageAttachments";
import { splitCloudAttachmentReferences } from "../../lib/cloud-attachments";
import { createContext, Fragment, lazy, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, Suspense, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type ComponentPropsWithRef, type CSSProperties, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { getI18n, useTranslation } from "react-i18next";
import type { MessageKey } from "../../i18n";
import { chatFailureReason } from "../../lib/chat-failure-reason";
import type { TFunction } from "i18next";
import { agentModelsQueryOptions } from "../../hooks/useAgentModelsQuery";
import { agentLabel } from "../../lib/agent-options";
import { recordedModelName } from "../../lib/agent-model-choices";
import { formatEffortLabel } from "../settings/EffortPicker";
import { useChatArtifactFiles, useChatRemoteHost, useChatSessionId } from "./chat-image-source";
import { ArtifactTileThumbnail } from "../ArtifactSnapshotThumbnail";
import { splitTurnArtifacts, type TurnArtifact } from "../../lib/turn-artifacts";
import { artifactTitle, type ArtifactRow } from "../../lib/artifacts";
import { artifactTypeLabel } from "../artifact-file-icon";
import { useChatEntrance } from "./chat-entrance";
import { pageHidden } from "../../lib/page-hidden";
import { fetchActivityOutput } from "../../hooks/useConversation";
import { useEdgeFade, useEdgeFadeRef } from "../../hooks/useEdgeFade";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
	AlertTriangle,
	ToolBoxJson,
	ToolBoxText,
	Bot,
	Box,
	ArrowRight,
	ArrowRightLeft,
	Ban,
	Brain,
	ChevronDown,
	Check,
	ChevronRight,
	CircleAlert,
	CircleCheck,
	CircleDot,
	CircleHelp,
	CircleStop,
	Clock,
	Cloud,
	Copy,
	CornerDownLeft,
	CornerDownRight,
	Database,
	FileDiff,
	FilePen,
	FilePlus,
	FileSearch,
	FileText,
	FlaskConical,
	FolderOpen,
	FolderPlus,
	Gauge,
	GitBranch,
	GitCommitHorizontal,
	GitPullRequest,
	Globe,
	Hand,
	Hammer,
	History,
	Hourglass,
	KeyRound,
	Keyboard,
	ListChecks,
	Loader2,
	SpinningIcon,
	MessageSquare,
	Package,
	Paintbrush,
	Pencil,
	Plug,
	RotateCw,
	ScrollText,
	Search,
	ShieldCheck,
	ShieldQuestion,
	ShieldX,
	Slack,
	SquareTerminal,
	Tag,
	ToolQuestion,
	Trash2,
	Undo2,
	User,
	Wrench,
	X,
} from "@/components/app-icons";

/** The mark beside a command, tool or file-edit step, by what the step did. */
const stepIcon: Record<StepIcon, typeof SquareTerminal> = {
	list: FolderOpen,
	read: FileText,
	search: Search,
	find: FileSearch,
	git: GitBranch,
	commit: GitCommitHorizontal,
	pr: GitPullRequest,
	issue: CircleDot,
	release: Tag,
	web: Globe,
	"folder-new": FolderPlus,
	"file-new": FilePlus,
	write: FilePen,
	move: ArrowRightLeft,
	copy: Copy,
	delete: Trash2,
	test: FlaskConical,
	install: Package,
	build: Hammer,
	check: CircleCheck,
	format: Paintbrush,
	wait: Clock,
	container: Box,
	database: Database,
	cloud: Cloud,
	tool: Wrench,
	run: SquareTerminal,
};

/** Fixed icon column, matching the prototype's row anatomy. */
const activityIcon: Record<ActivityKind, typeof SquareTerminal> = {
	command: SquareTerminal,
	file_change: FileDiff,
	plan: ListChecks,
	reasoning: Brain,
	approval: ShieldQuestion,
	usage: Gauge,
	error: AlertTriangle,
	system: CircleAlert,
	mcp_tool: Plug,
	auto_review: ShieldCheck,
	user_input: Keyboard,
	ao_action: Bot,
};
import { opensInMainView } from "../../lib/session-panel";
import { cn } from "../../lib/utils";
import { caretNotation, stripAnsi } from "../../lib/ansi";
import { apiErrorMessage, getApiBaseUrl } from "../../lib/api-client";
import { readArtifactRef, readMediaRef, readRenderRef } from "../../lib/render-frame";
import { aoToolView, formatMcpToolDisplay, mcpToolArguments, mcpToolName, type AOToolView, type McpIconKind } from "../../lib/mcp-tool";
import { isWebLink, openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { useComposerTokenRenderer } from "./sentComposerTokens";
import { isSessionLink } from "../../lib/session-links";
import { ActivityTitle, ArtifactLinkReport, ChatMarkdown, ReplyArtifactCards, SessionLabelLink, TurnArtifactPaths, useChatFileDefaultOpen, UserMarkdown } from "./ChatMarkdown";
import { HighlightedCode } from "./HighlightedCode";
import { ProviderMark } from "./ProviderMark";
import { QuickReplies, QuickReplyStrip } from "./QuickReplyStrip";
import { BotMessageAction, BotMessageActions, BotReactionMarker, BotReplyPreview, ChatBotIdentity, REPLY_PREFIX } from "./BotMessageActions";
import { CopyButton } from "./CopyButton";
import { CHAT_BOX_CLASS, ChatBoxHeader } from "./ChatBox";
import { BubbleReplies } from "./BubbleReplies";
import { LINK_CHIP_CLASS, LinkSiteChipContent } from "./LinkSiteChip";
import { FileDiffCard, FileReadCard, fileCardPath, readFileLines } from "./ChatFileCard";
import { ChatFileIcon } from "./ChatFileIcon";
import { CollapsibleHumanBody } from "./CollapsibleHumanBody";
import { MentionedText, MentionTintContext } from "./MentionChip";
import { asideBoxClass, markdownPreviewLines, NO_MENTION_TINT, useAsideMarker } from "./AsideMarker";
import { BubbleCopyMenu, BubbleMoreMenu } from "./BubbleCopyMenu";
import { CHAT_BUBBLE_SHAPE, REPLY_BUBBLE_CLASS, tightBubbleRef } from "./chatBubble";
import { CommandRunOutput, CommandSourceContext, RunCommandButton, useCanRunCommand, useCommandSourceId } from "./CommandRuns";
import { commandLines, commandToRun, replyBubbleParts, shortCodeLines } from "./replyBubbleParts";
import type { TimelineMention } from "../../lib/cloud-mentions";
import { WorkingSweep } from "./WorkingSweep";
import { BotWorkingBubble, workingPhrase } from "./BotWorkingBubble";
import { LatticeLoader } from "./LatticeLoader";
import { ScriptRunPanel } from "../ScriptRunPanel";
import { HumanMessageEditor } from "./HumanMessageEditor";
import { RenderFrame } from "./RenderFrame";
import { InlineMedia } from "./InlineMedia";
import { ReportedArtifactRow } from "./ReportedArtifactRow";
import { ConversationBranchNavigator } from "./ConversationBranchNavigator";
import { ConversationContentItems } from "./ConversationContentItems";
import { AttachmentStrip, StagedAttachmentItems } from "./StagedAttachmentItems";
import { CanvasCommentTile } from "./ComposerAttachmentTile";
import { CANVAS_COMMENTS_PATH, splitCanvasComments } from "../../lib/canvas-comments";
import { UsageLimitMarker, UsageLimitNotice } from "./UsageLimitNotice";
import {
	ACTIVITY_SUMMARY_BUTTON_CLASS,
	commandBinaryLabel,
	isNonzeroCommandExit,
} from "./activity-command";
import { activityCommandStep, activityToolStep, describeCommandStep, fileBasename, pastTenseHoldsOnFailure, ranCommand, summaryShellCommand, webSearchActionFromOutput, type CommandStep, type StepIcon } from "./activity-step";
import { actionDetails, describeConversationActivity, isSpawnFailure } from "./activity-action";
import { ActionWorkerRow, ChatProject, SpawnedAgentRow, spawnedWorker } from "./WorkerUpdates";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { formatTimeCompact } from "../../lib/format-time";
import { Pressable } from "../ui/pressable";
import { ChatAnnotationSummary, SentAnnotations, type ChatAnnotationSummaryItem } from "./ChatAnnotationSummary";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import {
	fileChangeFiles,
	reviewedPaths,
	type ActivityKind,
	type ConversationActivity,
	type ConversationBranchPoint,
	type ConversationMessage,
	type ConversationTurn,
	type ConversationUsageLimit,
	type DecisionOption,
	type DeliveryState,
	type DiffStatus,
	type FileChangeFile,
	type ConversationItem,
	orchestratorMessageText,
	type OrchestratorMessageDetail,
	type SessionEndedBy,
	type TurnStoppedBy,
	type TurnArtifactChange,
	type TurnDiff,
} from "../../types/conversation";
import { slackPlaceLabel } from "./slack-labels";
import { SLACK_NEEDED_EVENT, slackPlaceOf, type SlackSent } from "../../../../../packages/shared/chat/slack";
import { resolveTurnFilePath, turnFileOpenPath, turnPathHints } from "../../lib/turn-file-open-path";
import { WorkspacePathSegments } from "../ChangedFilesList";
import { WorkspaceEntryIcon } from "../WorkspaceEntryIcon";
import { namedPath } from "../../lib/workspace-file-path";
import { artifactDragProps } from "../../lib/reference-drag";
import { parseArtifactCommentMessage, type ArtifactCommentBatch } from "../../../shared/artifact-comment-batch";
import { ArtifactCommentsLine } from "./AutomationMessage";
import { EASE_OUT, MOTION_S } from "@/lib/motion";

const timeFormatter = new Intl.DateTimeFormat(undefined, {
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
	month: "short",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});
const yearDateTimeFormatter = new Intl.DateTimeFormat(undefined, {
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

const ORIGIN_REPORT_PREVIEW_LENGTH = 240;

/**
 * The start of a long markdown message, cut at a fixed length. A code fence the cut
 * leaves open is closed, so the rest of the preview is not read as code.
 */
export function markdownPreview(text: string): string {
	const cut = text.slice(0, ORIGIN_REPORT_PREVIEW_LENGTH).trimEnd();
	// A fence closes only on a run of its own marker, at least as long, with nothing
	// after it but spaces; a ``` inside a ~~~~ block, say, is code.
	let open: string | undefined;
	let endsOnClose = false;
	for (const line of cut.split("\n")) {
		endsOnClose = false;
		const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (!fence) continue;
		const [, marker, rest] = fence as unknown as [string, string, string];
		if (open === undefined) {
			// A backtick fence's info string cannot hold a backtick.
			if (marker[0] !== "`" || !rest.includes("`")) open = marker;
		} else if (marker[0] === open[0] && marker.length >= open.length && rest.trim() === "") {
			open = undefined;
			endsOnClose = true;
		}
	}
	// The ellipsis goes after the cut, which is scanned without it: on a closing fence's
	// line it would stop that fence closing, so there it takes a line of its own.
	if (open !== undefined) return `${cut}…\n${open}`;
	return endsOnClose ? `${cut}\n…` : `${cut}…`;
}

/**
 * Each update reveals the share of the backlog that decays over the settle time, so
 * bursts of provider text spread across the gap before the next one instead of landing
 * at once. The settle time follows how far apart the bursts arrive: a stream that
 * lands every ~50ms settles in STREAM_SETTLE_MS, while one that lands a second at a
 * time (a slow link, a polled transcript) is spread over most of that second rather
 * than revealed in a fraction of it and then left still. Updates are capped at ~30 Hz:
 * every one re-parses the message's markdown.
 */
const STREAM_SETTLE_MS = 140;
const STREAM_MAX_SETTLE_MS = 700;
// The share of the gap between bursts the reveal is spread over; less than all of it,
// so text stays close behind the stream instead of trailing a whole burst.
const STREAM_SETTLE_GAP_SHARE = 0.6;
const STREAM_MAX_GAP_MS = 1_500;
const STREAM_MIN_FRAME_MS = 32;
const STREAM_MAX_FRAME_DELTA_MS = 100;
// Long open Markdown blocks are reparsed on each reveal. Beyond this size,
// coalesce provider snapshots rather than adding intermediate renders.
const STREAM_SMOOTH_MAX_CHARS = 4000;
const STREAM_LONG_UPDATE_MS = 100;
// No frame for this long means the tab was occluded or throttled: nobody watched the
// animation, so show the current text instead of replaying it.
const STREAM_STALL_MS = 1000;
// Once the reply is done, what is still unrevealed plays out quickly rather than
// landing at once; a backlog beyond this is shown whole.
const STREAM_FINISH_SETTLE_MS = 90;
const STREAM_FINISH_MAX_BACKLOG = 2000;
const STREAM_OPENING_IMMEDIATE_CHARS = 32;
const STREAM_GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export interface StreamGraphemeCache {
	text: string;
	graphemes: string[];
}

function streamGraphemes(text: string): string[] {
	return Array.from(STREAM_GRAPHEME_SEGMENTER.segment(text), ({ segment }) => segment);
}

function hasOpeningVisibleChars(text: string, threshold: number): boolean {
	let visible = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i]!.trim().length > 0) {
			visible++;
			if (visible >= threshold) return true;
		}
	}
	return false;
}

function openingImmediatePrefix(graphemes: string[], threshold: number): { text: string; count: number } {
	let visible = 0;
	let count = 0;
	let text = "";
	for (const grapheme of graphemes) {
		text += grapheme;
		count++;
		visible += grapheme.trim().length;
		if (visible >= threshold) break;
	}
	return { text, count };
}

export function updateStreamGraphemes(cache: StreamGraphemeCache, nextText: string): string[] {
	if (cache.text === nextText) return cache.graphemes;
	if (cache.graphemes.length > 0 && nextText.startsWith(cache.text)) {
		const suffix = nextText.slice(cache.text.length);
		const lastCodeUnit = cache.text.charCodeAt(cache.text.length - 1);
		const completesSurrogate =
			lastCodeUnit >= 0xd800 &&
			lastCodeUnit <= 0xdbff &&
			suffix.length > 0 &&
			suffix.charCodeAt(0) >= 0xdc00 &&
			suffix.charCodeAt(0) <= 0xdfff;
		if (!completesSurrogate) {
			const seam = cache.graphemes.pop()! + suffix;
			for (const { segment } of STREAM_GRAPHEME_SEGMENTER.segment(seam)) {
				cache.graphemes.push(segment);
			}
			cache.text = nextText;
			return cache.graphemes;
		}
	}
	cache.graphemes = streamGraphemes(nextText);
	cache.text = nextText;
	return cache.graphemes;
}

function reconciledStreamPrefix(visibleText: string, targetGraphemes: string[]) {
	let boundary = 0;
	let count = 0;
	for (const grapheme of targetGraphemes) {
		const nextBoundary = boundary + grapheme.length;
		if (nextBoundary > visibleText.length) break;
		boundary = nextBoundary;
		count++;
	}
	return { text: visibleText.slice(0, boundary), count };
}

/**
 * Whether replies pace their reveal to how far apart bursts arrive and play
 * out their last burst (Cloud chat, whose text can arrive a poll at a time).
 * Elsewhere a reply settles in STREAM_SETTLE_MS and shows whole once done.
 */
export const AdaptiveStreamPacingContext = createContext(false);

function useSmoothStreamingText(message: ConversationMessage, settled = false): string {
	const adaptive = useContext(AdaptiveStreamPacingContext);
	const [reducedMotion, setReducedMotion] = useState(
		() => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches,
	);
	// A snapshot can first reach the renderer after the provider has already emitted
	// text. Keep that first durable burst visible; only later deltas need smoothing.
	const [visibleText, setVisibleText] = useState(() => message.text);
	const visibleRef = useRef(visibleText);
	const targetRef = useRef(message.text);
	const graphemeCacheRef = useRef<StreamGraphemeCache>({ text: "", graphemes: [] });
	const visibleGraphemeCountRef = useRef(0);
	const targetGraphemesRef = useRef<string[]>([]);
	const messageIdRef = useRef(message.id);
	const openingDoneRef = useRef<boolean | null>(null);
	const frameRef = useRef<number | undefined>(undefined);
	const lastFrameAtRef = useRef<number | undefined>(undefined);
	const snapshotTimerRef = useRef<number | undefined>(undefined);
	const settleMsRef = useRef(STREAM_SETTLE_MS);
	const lastGrowthAtRef = useRef<number | undefined>(undefined);
	const gapMsRef = useRef<number | undefined>(undefined);
	const finishingRef = useRef(false);

	useEffect(() => {
		const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
		const update = () => setReducedMotion(mediaQuery.matches);
		mediaQuery.addEventListener("change", update);
		return () => mediaQuery.removeEventListener("change", update);
	}, []);

	const cancelDrain = useCallback(() => {
		if (snapshotTimerRef.current !== undefined) {
			window.clearTimeout(snapshotTimerRef.current);
			snapshotTimerRef.current = undefined;
		}
		if (frameRef.current !== undefined) {
			window.cancelAnimationFrame(frameRef.current);
			frameRef.current = undefined;
		}
		lastFrameAtRef.current = undefined;
	}, []);

	const endFinishing = useCallback(() => {
		if (!finishingRef.current) return;
		finishingRef.current = false;
		graphemeCacheRef.current = { text: "", graphemes: [] };
		targetGraphemesRef.current = [];
		visibleGraphemeCountRef.current = 0;
	}, []);

	const scheduleDrain = useCallback(() => {
		if (frameRef.current !== undefined) return;
		const scheduledAt = performance.now();

		const tick = (now: number) => {
			frameRef.current = undefined;
			const target = targetGraphemesRef.current;
			const currentCount = visibleGraphemeCountRef.current;
			const backlog = target.length - currentCount;
			if (backlog <= 0) {
				lastFrameAtRef.current = undefined;
				endFinishing();
				return;
			}

			if (document.hidden || now - (lastFrameAtRef.current ?? scheduledAt) > STREAM_STALL_MS) {
				visibleRef.current = targetRef.current;
				visibleGraphemeCountRef.current = target.length;
				setVisibleText(targetRef.current);
				cancelDrain();
				endFinishing();
				return;
			}

			const previousFrameAt = lastFrameAtRef.current;
			if (previousFrameAt !== undefined && now - previousFrameAt < STREAM_MIN_FRAME_MS) {
				frameRef.current = window.requestAnimationFrame(tick);
				return;
			}
			lastFrameAtRef.current = now;
			const elapsedMs = Math.min(STREAM_MAX_FRAME_DELTA_MS, previousFrameAt === undefined ? STREAM_MIN_FRAME_MS : now - previousFrameAt);
			const settleMs = finishingRef.current ? STREAM_FINISH_SETTLE_MS : settleMsRef.current;
			const count = Math.ceil(backlog * (1 - Math.exp(-elapsedMs / settleMs)));
			const nextCount = Math.min(target.length, currentCount + count);
			const next = visibleRef.current + target.slice(currentCount, nextCount).join("");
			visibleRef.current = next;
			visibleGraphemeCountRef.current = nextCount;
			setVisibleText(next);
			if (nextCount < target.length) frameRef.current = window.requestAnimationFrame(tick);
			else {
				lastFrameAtRef.current = undefined;
				endFinishing();
			}
		};

		frameRef.current = window.requestAnimationFrame(tick);
	}, [cancelDrain, endFinishing]);

	useLayoutEffect(() => {
		const resetGraphemes = () => {
			graphemeCacheRef.current = { text: "", graphemes: [] };
			targetGraphemesRef.current = [];
			visibleGraphemeCountRef.current = 0;
		};
		if (openingDoneRef.current === null) {
			openingDoneRef.current = hasOpeningVisibleChars(visibleRef.current, STREAM_OPENING_IMMEDIATE_CHARS);
		}
		const markOpeningDone = (text: string) => {
			if (!openingDoneRef.current && hasOpeningVisibleChars(text, STREAM_OPENING_IMMEDIATE_CHARS)) {
				openingDoneRef.current = true;
			}
		};
		const showWhole = () => {
			cancelDrain();
			resetGraphemes();
			visibleRef.current = message.text;
			markOpeningDone(message.text);
			setVisibleText(message.text);
			endFinishing();
		};
		if (message.id !== messageIdRef.current) {
			cancelDrain();
			endFinishing();
			resetGraphemes();
			messageIdRef.current = message.id;
			targetRef.current = message.text;
			lastGrowthAtRef.current = undefined;
			gapMsRef.current = undefined;
			settleMsRef.current = STREAM_SETTLE_MS;
			visibleRef.current = message.text;
			openingDoneRef.current = hasOpeningVisibleChars(message.text, STREAM_OPENING_IMMEDIATE_CHARS);
			setVisibleText(message.text);
			return;
		}

		const grew = message.text !== targetRef.current && message.text.startsWith(targetRef.current);
		targetRef.current = message.text;
		// A hidden window draws no frames, so a reveal would stall and replay once the
		// reader is back. Show what arrived now; the fade treats it as settled too.
		if (settled || reducedMotion || pageHidden()) {
			showWhole();
			return;
		}
		if (!message.streaming) {
			// The reply is done. A short remainder plays out; anything else, a reply
			// too long to reveal smoothly, or one that was never being revealed,
			// shows whole.
			const remaining = message.text.startsWith(visibleRef.current) ? message.text.length - visibleRef.current.length : -1;
			if (!adaptive || remaining <= 0 || remaining > STREAM_FINISH_MAX_BACKLOG || message.text.length > STREAM_SMOOTH_MAX_CHARS) {
				showWhole();
				return;
			}
			if (!finishingRef.current) {
				finishingRef.current = true;
			}
		}
		if (adaptive && grew && message.streaming) {
			// Spread each burst over most of the gap since the last one.
			const now = performance.now();
			if (lastGrowthAtRef.current !== undefined) {
				// A pause (the agent running a tool) is not a burst rhythm; past a
				// second and a half it counts as no longer than that.
				const gap = Math.min(now - lastGrowthAtRef.current, STREAM_MAX_GAP_MS);
				gapMsRef.current = gapMsRef.current === undefined ? gap : gapMsRef.current * 0.6 + gap * 0.4;
				settleMsRef.current = Math.min(STREAM_MAX_SETTLE_MS, Math.max(STREAM_SETTLE_MS, gapMsRef.current * STREAM_SETTLE_GAP_SHARE));
			}
			lastGrowthAtRef.current = now;
		}
		// A provider correction or rollback can replace the current prefix. In that
		// case the durable snapshot is authoritative and should be shown immediately.
		if (!message.text.startsWith(visibleRef.current)) {
			showWhole();
			return;
		}
		if (message.text.length > STREAM_SMOOTH_MAX_CHARS) {
			if (frameRef.current !== undefined) cancelDrain();
			resetGraphemes();
			if (visibleRef.current === message.text) return;
			if (visibleRef.current.length <= STREAM_SMOOTH_MAX_CHARS) {
				visibleRef.current = message.text;
				markOpeningDone(message.text);
				setVisibleText(message.text);
			} else if (snapshotTimerRef.current === undefined) {
				snapshotTimerRef.current = window.setTimeout(() => {
					snapshotTimerRef.current = undefined;
					visibleRef.current = targetRef.current;
					markOpeningDone(targetRef.current);
					setVisibleText(targetRef.current);
				}, STREAM_LONG_UPDATE_MS);
			}
			return;
		}
		if (message.text === visibleRef.current) {
			cancelDrain();
			resetGraphemes();
			endFinishing();
			return;
		}
		const targetGraphemes = updateStreamGraphemes(graphemeCacheRef.current, message.text);
		targetGraphemesRef.current = targetGraphemes;
		if (!openingDoneRef.current) {
			const opening = openingImmediatePrefix(targetGraphemes, STREAM_OPENING_IMMEDIATE_CHARS);
			if (opening.count >= targetGraphemes.length) {
				showWhole();
				return;
			}
			visibleRef.current = opening.text;
			visibleGraphemeCountRef.current = opening.count;
			markOpeningDone(opening.text);
			setVisibleText(opening.text);
			scheduleDrain();
			return;
		}
		// A later combining mark or ZWJ can merge the last visible grapheme into a
		// different target grapheme. Reconcile that trailing fragment before using
		// the old grapheme count, otherwise the drain can skip the merged suffix.
		const reconciled = reconciledStreamPrefix(visibleRef.current, targetGraphemes);
		visibleGraphemeCountRef.current = reconciled.count;
		if (reconciled.text !== visibleRef.current) {
			visibleRef.current = reconciled.text;
			setVisibleText(reconciled.text);
		}
		if (visibleGraphemeCountRef.current < targetGraphemes.length) scheduleDrain();
		else endFinishing();
	}, [adaptive, cancelDrain, endFinishing, message.id, message.text, message.streaming, reducedMotion, scheduleDrain, settled]);

	useEffect(
		() => cancelDrain,
		[cancelDrain],
	);

	return visibleText;
}

/** A status message followed by a full-width rule, with no text inside the rule. */
function TwoRowTimelineMarker({
	message,
	detail,
	detailTone = "text-passive",
	wrapDetail = false,
}: {
	message: string;
	detail?: string;
	detailTone?: string;
	/** The detail is an instruction the reader needs whole, so it wraps instead of truncating. */
	wrapDetail?: boolean;
}) {
	return (
		<div className="flex min-w-0 flex-col gap-1 py-1">
			<div className={cn("flex min-w-0 items-baseline gap-x-2 gap-y-0.5 text-xs text-passive", wrapDetail && "flex-wrap")}>
				<span className="shrink-0">{message}</span>
				{detail ? (
					<span
						className={cn("min-w-0", wrapDetail ? "text-pretty" : "truncate", detailTone)}
						title={detail}
					>
						{detail}
					</span>
				) : null}
			</div>
			<span aria-hidden="true" className="h-px w-full bg-border" />
		</div>
	);
}

/**
 * Where the agent summarized earlier history to free context: the summary mark, what
 * happened, and what it freed ("−41.2k · 12% full"), or why it could not.
 *
 * While a compaction runs in a live turn the live row says so (see
 * LiveResponseStatus); this row is what stays in the turn. It has the live row's
 * height, slot and type, so the handoff between the two moves nothing. In a chat
 * drawn as bubbles it is a quiet reply bubble, as the usage limit's line is.
 */
export function CompactionMarker({ activity }: { activity: ConversationActivity }) {
	const { t } = useTranslation();
	const bubbles = useContext(BubbleReplies);
	const running = activity.status === "running";
	const failed = activity.status === "failed" || activity.status === "cancelled";
	const label = running
		? t("chat.compaction.running")
		: failed
			? t("chat.compaction.failed")
			: activity.detail?.restartsFromSummary
				? t("chat.compaction.restarted")
				: activity.detail?.idle
					? t("chat.compaction.idle")
					: t("chat.compaction.done");
	const detail = running
		? undefined
		: failed
			? activity.detail?.error || (activity.status === "cancelled" ? t("chat.compaction.stopped") : undefined)
			: compactionFigures(activity, t);
	return (
		<div
			data-chat-activity-id={activity.id}
			data-testid="compaction-row"
			data-compaction-failed={failed || undefined}
			className={bubbles
				? cn(REPLY_BUBBLE_CLASS, "flex min-w-0 select-none items-center gap-2 text-muted-foreground")
				: "-mx-1 flex h-7 min-w-0 select-none items-center gap-2 px-1 text-sm text-muted-foreground"}
		>
			<span aria-hidden="true" className={STEP_MARK_SLOT_CLASS}>
				<ScrollText className="size-icon-xs" />
			</span>
			<span className={bubbles ? "min-w-0" : "contents"}>
				<span className={bubbles ? undefined : "shrink-0"}>{label}</span>
				{detail ? (
					<span className={cn("tabular-nums text-passive", bubbles ? "ml-2" : "min-w-0 truncate")} title={detail}>
						{detail}
					</span>
				) : null}
			</span>
		</div>
	);
}

/** "−41.2k · 12% full": what a compaction freed and how full the context is now, as far as known. */
function compactionFigures(activity: ConversationActivity, t: TFunction): string | undefined {
	const reclaimed = activity.detail?.tokensReclaimed;
	const after = activity.detail?.tokensAfter;
	const contextWindow = activity.detail?.contextWindow;
	const parts = [
		reclaimed ? `−${formatTokens(reclaimed)}` : undefined,
		after && contextWindow ? t("chat.compaction.full", { percent: Math.round((after / contextWindow) * 100) }) : undefined,
	].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The remote host a chat's session runs on, whose catalogs name its models. */
export const ChatHostId = createContext<string | undefined>(undefined);

/** One side of a handoff: the agent's mark, then its model by name when one was recorded, else the agent's name. */
function HandoffSide({ harness, model, effort, compactWindow, bright }: { harness: string; model?: string; effort?: string; compactWindow?: string; bright?: boolean }) {
	const { t } = useTranslation();
	// The marker stores the model id. Its name comes from the agent's catalog on the session's host.
	const hostId = useContext(ChatHostId);
	const catalog = useQuery({ ...agentModelsQueryOptions(harness, "", hostId), enabled: Boolean(model) }).data;
	const name = model ? recordedModelName(harness, model, catalog?.models ?? []) : agentLabel(harness);
	return (
		<span className={cn("flex min-w-0 items-center gap-1.5", bright ? "text-foreground" : undefined)}>
			<ProviderMark provider={harness} />
			<span className="truncate">{name.replace(/\s*\b1M\b/g, "")}</span>
			{effort ? <span className="shrink-0 text-muted-foreground">{formatEffortLabel(effort, t)}</span> : null}
			{compactWindow ? <span className="shrink-0 text-muted-foreground" title="Compacts on its own at this size">· {compactWindow.toUpperCase()}</span> : null}
		</span>
	);
}

/** Where one agent handed the conversation to another. */
export function ProviderSwitchMarker({ activity, response }: {
	activity: ConversationActivity | Pick<ConversationActivity, "detail" | "createdAt">;
	response?: "resuming" | "resumed";
}) {
	const { t } = useTranslation();
	const detail = activity.detail;
	const switching = Boolean(detail?.switching);
	const named = Boolean(detail?.sourceHarness && detail.targetHarness);
	// A switched row only seconds old is the one just made, so it opens from closed; older ones start open.
	const [open, setOpen] = useState(() => switching || !(Date.now() - Date.parse(activity.createdAt) < 8000));
	useEffect(() => {
		if (switching || open) return;
		let inner = 0;
		const outer = requestAnimationFrame(() => { inner = requestAnimationFrame(() => setOpen(true)); });
		return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner); };
	}, [switching, open]);
	const revealed = !switching && open;
	if (activity.detail?.event === "context_reset") {
		return <div role="separator" className="flex items-center gap-3 py-3 text-xs text-muted-foreground"><span className="h-px flex-1 bg-border" /><span>New session</span><span className="h-px flex-1 bg-border" /></div>;
	}
	const status = response === "resuming" ? t("agentSwitch.resumingResponse") : response === "resumed" ? t("agentSwitch.responseResumed") : undefined;
	const label = switching
		? t("agentSwitch.switching")
		: named
			? t("agentSwitch.switchedFromTo", { from: agentLabel(detail?.sourceHarness ?? ""), to: agentLabel(detail?.targetHarness ?? "") })
			: t("agentSwitch.switched");
	return (
		<div role="separator" aria-label={status ? `${label} · ${status}` : label} aria-busy={switching || undefined} className="flex min-w-0 items-center gap-3 py-2 text-caption text-muted-foreground">
			<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
			<div className="flex min-w-0 flex-wrap items-center justify-center gap-y-1">
				<span className={cn("inline-block shrink-0", switching ? "chat-working-shimmer" : undefined)}>
					{switching ? t("agentSwitch.switching") : t("agentSwitch.switched")}
				</span>
				{named ? (
					// Closed while the switch runs, then its width grows from 0 to its own.
					<div
						className={cn(
							"grid min-w-0 transition-[grid-template-columns] duration-slow ease-out motion-reduce:transition-none",
							revealed ? "grid-cols-[1fr]" : "grid-cols-[0fr]",
						)}
					>
						<div className="min-w-0 overflow-hidden">
							<span className="flex min-w-0 items-center gap-3 whitespace-nowrap pl-3">
								<HandoffSide harness={detail?.sourceHarness ?? ""} model={detail?.sourceModel} />
								<ArrowRight aria-hidden="true" className="size-icon-xs shrink-0" />
								<HandoffSide harness={detail?.targetHarness ?? ""} model={detail?.targetModel} effort={detail?.targetEffort} compactWindow={detail?.targetAutoCompactWindow} bright />
							</span>
						</div>
					</div>
				) : null}
				{status ? <span key={status} className="pl-2 motion-safe:animate-in motion-safe:fade-in duration-normal">· {status}</span> : null}
			</div>
			<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
		</div>
	);
}

/** Where a bot's chat went back to the project's orchestrator (Orchestrator V2 turned off): the bot's chat stays above it as it was. */
export function OrchestratorV1Marker() {
	const { t } = useTranslation();
	return (
		<div role="separator" aria-label={t("projectBots.switchMarker.back")} className="flex min-w-0 items-center gap-3 py-2 text-caption text-muted-foreground">
			<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
			<span aria-hidden="true" className="min-w-0 truncate">{t("projectBots.switchMarker.back")}</span>
			<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
		</div>
	);
}

/** Switch lines that opened in this window, so a remount (a windowed chat scrolling) does not open one again. */
const openedSwitchLines = new Set<string>();

/** The id of the switch line whose orchestrator is still on the turn it had before the switch. */
export const PendingV2Marker = createContext<string | undefined>(undefined);

/**
 * Where a project's orchestrator became a bot (Orchestrator V2): one line across
 * the chat, like a harness switch, with the chat above it as it was and the bot's
 * bubbles below. A line only seconds old is the switch just made, so the bot's
 * name opens from closed; older ones start open.
 */
export function OrchestratorV2Marker({ activity }: { activity: ConversationActivity }) {
	const { t } = useTranslation();
	const bot = useContext(ChatBotIdentity);
	const pending = useContext(PendingV2Marker) === activity.id;
	const label = pending ? t("projectBots.switchMarker.pending") : bot && activity.detail?.continues ? t("projectBots.switchMarker.continues", { name: bot.name }) : bot ? t("projectBots.switchMarker.named", { name: bot.name }) : t("projectBots.switchMarker.label");
	const reducedMotion = useReducedMotion();
	const [reveal, setReveal] = useState<"closed" | "opening" | "open">(() => {
		const age = Date.now() - Date.parse(activity.createdAt);
		return !reducedMotion && !openedSwitchLines.has(activity.id) && age >= 0 && age < 8000 ? "closed" : "open";
	});
	useEffect(() => {
		if (reveal !== "closed") return;
		let inner = 0;
		const outer = requestAnimationFrame(() => {
			inner = requestAnimationFrame(() => {
				openedSwitchLines.add(activity.id);
				setReveal("opening");
			});
		});
		return () => { cancelAnimationFrame(outer); cancelAnimationFrame(inner); };
	}, [activity.id, reveal]);
	return (
		<div
			role="separator"
			aria-label={label}
			className="flex min-w-0 items-center gap-3 py-2 text-caption text-muted-foreground"
		>
			<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
			<div aria-hidden="true" className="flex min-w-0 items-center">
				{bot && !pending ? <span className="mr-1.5 flex shrink-0 items-center">{bot.face}</span> : null}
				{bot ? (
					<div
						className={cn("grid min-w-0 transition-[grid-template-columns] duration-slow ease-out motion-reduce:transition-none", reveal === "closed" ? "grid-cols-[0fr]" : "grid-cols-[1fr]")}
						onTransitionEnd={() => setReveal("open")}
					>
						<div className="min-w-0 overflow-hidden">
							{/* Whole while it slides out, so the reveal clips it; truncated once open. */}
							<span className={cn("block whitespace-nowrap", reveal === "open" ? "truncate" : "w-max")}>{label}</span>
						</div>
					</div>
				) : (
					<span className="shrink-0">{label}</span>
				)}
			</div>
			<span aria-hidden="true" className="h-px min-w-4 flex-1 bg-border" />
		</div>
	);
}

export interface TurnOutcomeRetryControl {
	onRetry: () => void;
	pending?: boolean;
	error?: string;
	disabled?: boolean;
}

/** Where the user continued a stopped turn: a marker in place of the continue message. */
export function ContinuedMarker() {
	return (
		// Closer to the stopped turn above and the turn it starts below: the marker joins
		// them, so it should not sit apart from either.
		<div className="-mb-1 -mt-2.5">
			<TwoRowTimelineMarker message="Continued" />
		</div>
	);
}

const TURN_OUTCOME_COPY = {
	recovered: {
		label: "This turn was recovered from an earlier session",
		icon: History,
		tone: "text-muted-foreground",
		iconTone: "text-passive",
	},
	interrupted: {
		label: "The agent was interrupted by you",
		icon: CircleStop,
		tone: "text-muted-foreground",
		iconTone: "text-passive",
	},
	// A Cloud session ended under the turn (deleted, or killed by its orchestrator):
	// nobody stopped it. The label names who ended it (sessionEndedLabel).
	session_ended: {
		label: "Stopped when the session ended",
		icon: CircleStop,
		tone: "text-muted-foreground",
		iconTone: "text-passive",
	},
	failed: {
		label: "The agent ran into a problem",
		icon: CircleAlert,
		tone: "font-medium text-destructive",
		iconTone: "text-destructive",
	},
	// It ended before the agent started on it; the reason follows in the turn's voice.
	not_run: {
		label: "This message was not run",
		icon: Ban,
		tone: "text-muted-foreground",
		iconTone: "text-passive",
	},
	// The controller went away mid-turn, so nothing reported how it ended.
	unknown: {
		label: "The agent stopped before this turn finished",
		icon: CircleHelp,
		tone: "text-muted-foreground",
		iconTone: "text-passive",
	},
} as const;

/** What a turn a person stopped says, by who stopped it. */
export function turnStoppedLabel(stoppedBy: TurnStoppedBy): string {
	if (stoppedBy.kind === "you") return "You stopped the agent";
	return stoppedBy.name ? `${stoppedBy.name} stopped the agent` : "Someone else stopped the agent";
}

/** What an interrupted turn says when its session's end cut it off, by who ended the session. */
export function sessionEndedLabel(endedBy: SessionEndedBy): string {
	switch (endedBy.kind) {
		case "orchestrator":
			return "The orchestrator ended this session";
		case "automation":
			return "An automation ended this session";
		case "you":
			return "You ended this session";
		case "user":
			return endedBy.name ? `${endedBy.name} ended this session` : "Someone else ended this session";
		default:
			return TURN_OUTCOME_COPY.session_ended.label;
	}
}

export type TurnEnding = {
	state: "completed" | keyof typeof TURN_OUTCOME_COPY;
	sentAgain?: boolean;
	sessionEnded?: SessionEndedBy;
	stoppedBy?: TurnStoppedBy;
};

/** How a turn stopped, for when its row is scrolled out of the page. */
export function turnOutcomeLabel({ state, sentAgain, sessionEnded, stoppedBy }: TurnEnding): string | undefined {
	if (state === "completed" || sentAgain) return undefined;
	if (state === "interrupted" && sessionEnded) return sessionEndedLabel(sessionEnded);
	if (state === "interrupted" && stoppedBy) return turnStoppedLabel(stoppedBy);
	return TURN_OUTCOME_COPY[state].label;
}

const ACP_ERROR_PREFIX = /^ACP(?:\s+[^:\n]+)?:\s*/;
const NODE_RUNTIME_NOISE = /^\(node:\d+\)|^\(Use `node --trace-/;

type FormattedTurnFailure =
	| { kind: "stopped"; label: string }
	| { kind: "failed"; summary?: string; technicalDetails?: string };

/** Reads a balanced JSON object starting at index 0 of `text`, or undefined. */
function leadingJsonObject(text: string): { value: Record<string, unknown>; end: number } | undefined {
	if (!text.startsWith("{")) return undefined;
	let depth = 0;
	let inString = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inString) {
			if (char === "\\") index++;
			else if (char === "\"") inString = false;
			continue;
		}
		if (char === "\"") inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) {
			try {
				const value = JSON.parse(text.slice(0, index + 1)) as unknown;
				return value && typeof value === "object" && !Array.isArray(value)
					? { value: value as Record<string, unknown>, end: index + 1 }
					: undefined;
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

/**
 * Turns a raw stored turn failure string into a user-facing presentation.
 *
 * Cancellation and shutdown-stop errors (including historical ACP -32800
 * Request cancelled dumps and "controller ended before the turn completed")
 * read as a calm stop rather than an alarming error. Raw ACP JSON-RPC
 * envelopes surface their readable message and tuck the protocol dump behind
 * a collapsed "Technical details" disclosure.
 */
export function formatTurnFailure(error: string | undefined): FormattedTurnFailure {
	const raw = error?.trim();
	if (!raw) return { kind: "failed" };

	if (/^controller ended before the turn completed$/i.test(raw)) {
		return { kind: "stopped", label: TURN_OUTCOME_COPY.unknown.label };
	}

	const withoutPrefix = raw.replace(ACP_ERROR_PREFIX, "").trim();
	if (/^context canceled$/i.test(withoutPrefix) || /^request cancell?ed$/i.test(withoutPrefix)) {
		return { kind: "stopped", label: "Stopped before finishing" };
	}

	const envelope = leadingJsonObject(withoutPrefix);
	if (envelope) {
		const obj = envelope.value;
		const code = typeof obj.code === "number" ? obj.code : undefined;
		const rawMessage = typeof obj.message === "string" ? obj.message.trim() : "";
		const data = obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)
			? (obj.data as Record<string, unknown>)
			: undefined;
		const dataError = typeof data?.error === "string" ? data.error.trim() : "";
		const dataDetails = typeof data?.details === "string" ? data.details.trim() : "";
		const dataMessage = typeof data?.message === "string" ? data.message.trim() : "";

		if (
			code === -32800
			|| /^request cancell?ed$/i.test(rawMessage)
			|| (code === -32603 && data !== undefined && Object.keys(data).length === 1 && /context canceled/i.test(dataError))
		) {
			return { kind: "stopped", label: "Stopped before finishing" };
		}

		let summary = rawMessage;
		if (summary.startsWith("Internal error:")) {
			summary = summary.slice("Internal error:".length).trim();
		} else if (summary === "Internal error" || summary === "Request failed") {
			summary = "";
		}
		if (!summary) {
			summary = dataDetails || dataMessage || dataError;
		}
		if (!summary) {
			const trailing = withoutPrefix.slice(envelope.end).replace(/^\s*:/, "");
			summary = trailing
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line !== "" && !NODE_RUNTIME_NOISE.test(line))
				.join("\n")
				.replace(/:\s*$/, "")
				.trim();
		}
		return {
			kind: "failed",
			summary: summary || undefined,
			technicalDetails: raw,
		};
	}

	return { kind: "failed", summary: raw };
}

export type TurnErrorKind = "network" | "rate_limit" | "auth" | "overloaded" | "other";

const TURN_ERROR_PATTERNS: ReadonlyArray<readonly [Exclude<TurnErrorKind, "other">, RegExp]> = [
	["overloaded", /overloaded|\b529\b|\b503\b|service unavailable/i],
	["rate_limit", /rate[ _-]?limit|too many requests|\b429\b/i],
	["auth", /\b401\b|unauthori[sz]ed|authentication[ _](?:error|failed)|invalid (?:x-)?api[ _-]?key|api key (?:is )?(?:invalid|missing)|not logged in|\/login\b|token (?:has )?expired|invalid[_ ]grant/i],
	["network", /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b|can(?:'|’)?t reach|cannot reach|could not resolve host|getaddrinfo|fetch failed|socket hang up|network (?:error|is unreachable)|stream disconnected|error sending request|connection (?:refused|reset|error)|\boffline\b/i],
];

/** Which common failure a turn's error is, from its provider's text, for a plain-language title. */
export function classifyTurnError(error: string | undefined, failureCode?: ConversationTurn["failureCode"]): TurnErrorKind {
	if (failureCode === "auth_required") return "auth";
	const raw = error?.trim();
	// An exhausted quota is reported as a 429, but waiting won't fix it: the provider's reason says what will.
	if (!raw || chatFailureReason(raw) === "quota_exceeded") return "other";
	return TURN_ERROR_PATTERNS.find(([, pattern]) => pattern.test(raw))?.[0] ?? "other";
}

const TURN_ERROR_COPY = {
	network: { title: "chat.turnError.network.title", hint: "chat.turnError.network.hint" },
	rate_limit: { title: "chat.turnError.rateLimit.title", hint: "chat.turnError.rateLimit.hint" },
	auth: { title: "chat.turnError.auth.title", hint: "chat.turnError.auth.hint" },
	overloaded: { title: "chat.turnError.overloaded.title", hint: "chat.turnError.overloaded.hint" },
	other: { title: "chat.turnError.other.title", hint: undefined },
} as const satisfies Record<TurnErrorKind, { title: MessageKey; hint: MessageKey | undefined }>;

/**
 * A failed turn, the same for every agent and in every chat style: what went wrong
 * in plain words, Retry, and the provider's own text kept under Technical details.
 */
export function TurnErrorNotice({ error, failureCode, retry }: {
	error?: string;
	failureCode?: ConversationTurn["failureCode"];
	retry?: TurnOutcomeRetryControl;
}) {
	const { t } = useTranslation();
	const kind = classifyTurnError(error, failureCode);
	const copy = TURN_ERROR_COPY[kind];
	const formatted = formatTurnFailure(error);
	const summary = formatted.kind === "failed" ? formatted.summary : undefined;
	const technicalDetails = formatted.kind === "failed" ? formatted.technicalDetails : undefined;
	// A classified error says it in its own words, so the provider's text is only a detail.
	const reason = copy.hint ? t(copy.hint) : summary;
	const details = copy.hint ? technicalDetails ?? summary : technicalDetails;
	return (
		<div data-testid="turn-error" data-turn-error={kind} className="flex min-w-0 flex-col gap-1.5">
			<div className="flex min-w-0 items-start gap-2">
				<CircleAlert aria-hidden="true" className="mt-0.75 size-icon-sm shrink-0 text-destructive" />
				<span className="min-w-0 text-sm font-medium leading-5 text-destructive">{t(copy.title)}</span>
			</div>
			{reason ? (
				<div className="whitespace-pre-wrap wrap-anywhere pl-5.5 text-sm leading-relaxed text-muted-foreground">
					{copy.hint ? reason : linkifiedProviderErrorText(reason)}
				</div>
			) : null}
			{retry ? (
				<div className="flex min-w-0 flex-col gap-1 pl-5.5">
					<RetryTurnButton retry={retry} labelled />
					{retry.error ? (
						<p role="alert" className="text-pretty text-xs leading-snug text-destructive">{retry.error}</p>
					) : null}
				</div>
			) : null}
			{details ? (
				<details className="group/details pl-5.5 text-xs text-passive">
					<summary className="inline-flex list-none items-center gap-1 select-none transition-colors hover:text-muted-foreground [&::-webkit-details-marker]:hidden">
						<ChevronRight aria-hidden="true" className="size-icon-xs shrink-0 transition-transform group-open/details:rotate-90" />
						<span>{t("chat.turnError.details")}</span>
					</summary>
					<div className="mt-1.5 max-h-40 overflow-auto rounded-md border border-border/60 bg-surface/60 px-2.5 py-2 font-mono text-caption leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground">
						{linkifiedProviderErrorText(details)}
					</div>
				</details>
			) : null}
		</div>
	);
}

/**
 * How a turn ended when it did not end with an answer: in the answer's place, and
 * closing on the same action row a finished answer gets.
 *
 * It used to be three shapes for one ending — a status line drawn across a rule,
 * retry off at the far right, undo floating above on a row of its own. Now it reads
 * like a short reply (mark, what happened, the provider's reason) so a stopped or
 * failed turn keeps the outline of every other turn.
 */
export function TurnOutcome({
	state,
	sessionEnded,
	stoppedBy,
	error,
	failureCode,
	onConfigure,
	login,
	retry,
	usageLimit,
	copyText,
	onRollback,
	rollbackDisabled,
	timestamp,
}: {
	state: "recovered" | "interrupted" | "failed" | "unknown" | "not_run";
	/** An interrupted Cloud turn its session's end cut off: who ended the session, in place of "interrupted by you". */
	sessionEnded?: SessionEndedBy;
	/** An interrupted Cloud turn a person stopped, when the control plane says who: their Stop, in place of "interrupted by you". */
	stoppedBy?: TurnStoppedBy;
	error?: string;
	failureCode?: ConversationTurn["failureCode"];
	onConfigure?: () => void;
	/** The provider refused the agent's login: a quiet line in place of its CLI advice. */
	login?: TurnOutcomeLogin;
	usageLimit?: ConversationUsageLimit;
} & TurnActionsProps) {
	const bubble = useContext(BubbleReplies);
	const { t } = useTranslation();
	// No Stop in a bot's chat: an interrupted turn shows only when something else says why.
	if (bubble && state === "interrupted" && !sessionEnded && !stoppedBy && !error) return null;
	// A usage limit has its own notice, whose resume action stands in for Retry. The
	// turn still closes on the shared row, so copy and undo stay where they always are.
	if (state === "failed" && usageLimit) {
		const limitNotice = retry ? (
			<UsageLimitNotice
				usageLimit={usageLimit}
				onResume={retry.onRetry}
				pending={retry.pending}
				disabled={retry.disabled}
				error={retry.error}
			/>
		) : null;
		if (bubble) {
			return (
				<div className="group/message flex min-w-0 items-start gap-2" data-turn-outcome={state} data-outcome-bubble="">
					<div className="flex min-w-0 flex-1 flex-col gap-1.5">
						<div data-testid="usage-limit-marker" className={cn(REPLY_BUBBLE_CLASS, "whitespace-pre-wrap wrap-anywhere")}>
							{t("chat.usageLimit.botSaid")}
							{error ? <div className="mt-1.5 text-xs text-muted-foreground">{linkifiedProviderErrorText(error)}</div> : null}
						</div>
						{limitNotice}
						<TurnActions copyText={copyText} onRollback={onRollback} rollbackDisabled={rollbackDisabled} timestamp={timestamp} />
					</div>
				</div>
			);
		}
		return (
			<div className="group/message flex min-w-0 flex-col gap-2" data-turn-outcome={state}>
				<UsageLimitMarker />
				{error ? <div className="whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed text-foreground">{linkifiedProviderErrorText(error)}</div> : null}
				{limitNotice}
				<TurnActions
					copyText={copyText}
					onRollback={onRollback}
					rollbackDisabled={rollbackDisabled}
					timestamp={timestamp}
				/>
			</div>
		);
	}
	// A refused login is offered on the chat box, where the user was about to
	// write. The turn keeps one quiet line saying what happens to its message;
	// the provider's own advice ("run /login") is for its CLI and never shows.
	if (state === "failed" && failureCode === "auth_required" && login) {
		// A turn that did work still closes on the shared row, so its copy and undo
		// stay where they always are; the band sends the latest refusal again, so that
		// one has no Retry. One that did nothing else has its line under the message,
		// whose row has them.
		// An earlier refusal, past what the band offers, keeps its Retry like any failed turn.
		const closesTurn = login.align === "start";
		const ownRetry = login.ownRetry ? retry : undefined;
		return (
			<div data-turn-outcome={state} className={cn("flex min-w-0", closesTurn && "group/message flex-col gap-1.5")}>
				<LoginStatusNote status={login.status} retry={closesTurn ? undefined : ownRetry} />
				{closesTurn ? (
					<TurnActions
						className="-mt-1"
						retry={ownRetry}
						copyText={copyText}
						onRollback={onRollback}
						rollbackDisabled={rollbackDisabled}
						timestamp={timestamp}
					/>
				) : null}
			</div>
		);
	}
	const endedWithSession = state === "interrupted" && sessionEnded ? sessionEnded : undefined;
	const needsDeepSeekKey = state === "failed" && failureCode === "provider_key_missing" && onConfigure;
	const formattedFailure = state === "failed" && !needsDeepSeekKey ? formatTurnFailure(error) : undefined;
	const stoppedGracefully = formattedFailure?.kind === "stopped";
	const copy = endedWithSession ? TURN_OUTCOME_COPY.session_ended
		: stoppedGracefully ? TURN_OUTCOME_COPY.interrupted
		: TURN_OUTCOME_COPY[state];
	const stoppedByPerson = state === "interrupted" && !endedWithSession ? stoppedBy : undefined;
	const label = endedWithSession ? sessionEndedLabel(endedWithSession)
		: stoppedGracefully ? formattedFailure.label
		: stoppedByPerson ? turnStoppedLabel(stoppedByPerson)
		: copy.label;
	const Icon = copy.icon;
	// A failed turn is an error, not something the bot said: one notice in every chat
	// style, whose Retry is its own, so the closing row keeps only copy and undo.
	if (formattedFailure?.kind === "failed") {
		return (
			<div
				className={cn("group/message flex min-w-0 flex-col gap-1.5", !bubble && "-mt-1.5")}
				data-turn-outcome={state}
				data-outcome-bubble={bubble ? "" : undefined}
			>
				<TurnErrorNotice error={error} failureCode={failureCode} retry={retry} />
				<TurnActions copyText={copyText} onRollback={onRollback} rollbackDisabled={rollbackDisabled} timestamp={timestamp} />
			</div>
		);
	}
	const visibleError = stoppedGracefully ? undefined : error;
	const hasBody = Boolean(needsDeepSeekKey || visibleError);
	// A bubbles chat has no rows: the bot says how the turn ended, in a bubble like its replies.
	if (bubble && !needsDeepSeekKey) {
		return (
			<div className="group/message flex min-w-0 items-start gap-2" data-turn-outcome={state} data-outcome-bubble="">
				<div className="flex min-w-0 flex-1 flex-col gap-1.5">
					<div className={cn(REPLY_BUBBLE_CLASS, "whitespace-pre-wrap wrap-anywhere", state !== "failed" && "text-muted-foreground")}>
						{linkifiedProviderErrorText(visibleError ?? label)}
					</div>
					<TurnActions retry={retry} copyText={copyText} onRollback={onRollback} rollbackDisabled={rollbackDisabled} timestamp={timestamp} />
				</div>
			</div>
		);
	}
	return (
		// A stopped turn is three short lines, so they sit close: 4px under "Worked for",
		// as an answer's action row does, not the turn's 10px.
		<div className="group/message -mt-1.5 flex min-w-0 flex-col gap-1.5" data-turn-outcome={state}>
			<div className="flex min-w-0 items-start gap-2">
				<Icon aria-hidden="true" className={cn("mt-[3px] size-icon-sm shrink-0", copy.iconTone)} />
				<span className={cn("min-w-0 text-sm leading-5", copy.tone)}>
					{needsDeepSeekKey ? "DeepSeek needs an API key for this model route" : label}
				</span>
			</div>
			{needsDeepSeekKey ? (
				<>
					<p className="pl-[22px] text-sm text-foreground">Set up the key in DeepSeek Harness, then retry this turn.</p>
					<Button type="button" variant="primary" size="sm" onClick={onConfigure} className="ml-[22px] w-fit">Set up DeepSeek</Button>
					{error ? (
						<details className="pl-[22px] text-sm text-muted-foreground">
							<summary>Technical details</summary>
							<div className="whitespace-pre-wrap wrap-anywhere pt-1">{linkifiedProviderErrorText(error)}</div>
						</details>
					) : null}
				</>
			) : (
				<>
					{visibleError ? (
						<div className="whitespace-pre-wrap wrap-anywhere pl-[22px] text-sm leading-relaxed text-muted-foreground">
							{linkifiedProviderErrorText(visibleError)}
						</div>
					) : null}
				</>
			)}
			<TurnActions
				className={hasBody ? undefined : "-mt-1"}
				retry={retry}
				copyText={copyText}
				onRollback={onRollback}
				rollbackDisabled={rollbackDisabled}
				timestamp={timestamp}
			/>
		</div>
	);
}

const LOGIN_STATUS_ICON = { queued: Hourglass, waiting: Hourglass, sending: Loader2, resend: undefined, stopped: undefined } as const;

/**
 * What happens to a message the agent refused for its login. A message whose
 * turn did nothing else leads its own row under the bubble with it, before the
 * time and copy; otherwise it is the turn's last line.
 */
export function LoginStatusNote({ status, retry }: {
	status: TurnOutcomeLogin["status"];
	/** An earlier refusal's Retry, on the line itself when the message's row carries it. */
	retry?: TurnOutcomeRetryControl;
}) {
	const { t } = useTranslation();
	const Icon = LOGIN_STATUS_ICON[status];
	const note = (
		<div
			data-testid="login-status"
			data-login-status={status}
			className="flex min-w-0 items-center gap-1.5 text-xs leading-5 text-muted-foreground"
		>
			{Icon ? <Icon aria-hidden="true" className={cn("size-icon-sm shrink-0", status === "sending" && "animate-spin")} /> : null}
			<span className="min-w-0">{t(`chat.login.status.${status}`)}</span>
		</div>
	);
	if (!retry) return note;
	return (
		<div className="flex min-w-0 items-center gap-1">
			{note}
			<RetryTurnButton retry={retry} />
			{/* The row is one line, so a failed retry says why where its button is. */}
			{retry.error ? (
				<span role="alert" title={retry.error} className="min-w-0 truncate text-xs leading-5 text-destructive">
					{retry.error}
				</span>
			) : null}
		</div>
	);
}

/** How a message the agent refused for its login reads in the timeline. */
export interface TurnOutcomeLogin {
	/**
	 * queued: sends again by itself once the user logs in. waiting: the Agents
	 * page was opened and the login has not taken yet. sending: logged in, sending
	 * it again. resend: the user sends it again (it did work, or nothing watches
	 * the login). stopped: an earlier refusal, since sent again or moved past.
	 */
	status: "queued" | "waiting" | "sending" | "resend" | "stopped";
	/** On the message, under its bubble, when the turn did nothing else; otherwise the turn's last line. */
	align: "end" | "start";
	/** An earlier refusal the band no longer offers: it keeps its own Retry, as any failed turn does. */
	ownRetry?: boolean;
}

/** Sends a failed turn's prompt again as a new turn. */
// Failed turns already reported this launch, so a re-render, a scroll back or a
// return to the chat does not count the same failure twice.
const reportedFailures = new Set<string>();
const FRESH_FAILURE_MS = 2 * 60_000;

/**
 * Counts a failed turn as an error shown, once, when it failed moments ago (not
 * one read from history). Called by the turn's owner, so a failure counts however
 * it is shown: as the turn's outcome or as a login note under the message.
 * `failedAt` is when the turn ended; `failureKey` is the turn's id.
 */
export function useFreshFailureReport(state: string | undefined, failedAt: string | undefined, failureKey: string | undefined, failureCode: string | undefined) {
	useEffect(() => {
		if (state !== "failed" || !failedAt) return;
		const at = Date.parse(failedAt);
		if (!Number.isFinite(at) || Date.now() - at > FRESH_FAILURE_MS) return;
		const key = `${failureKey ?? failedAt}|${failureCode ?? ""}`;
		if (reportedFailures.has(key)) return;
		reportedFailures.add(key);
		uiUsage.errorShown("chat_turn_failed", "inline", "chat", failureCode ? failureCode.toUpperCase() : undefined);
	}, [failedAt, failureCode, failureKey, state]);
}

/** Icon-only beside copy and roll back; `labelled`, the failed-turn notice's own Retry. */
function RetryTurnButton({ retry, labelled = false }: { retry: TurnOutcomeRetryControl; labelled?: boolean }) {
	const { t } = useTranslation();
	const tip = retry.pending ? "Retrying…" : retry.disabled ? "Wait for the current turn to finish" : "Retry this turn";
	const blocked = Boolean(retry.pending || retry.disabled);
	const button = (
		// aria-disabled, not disabled: a disabled button takes no focus or pointer, so
		// its tooltip (why it can't retry now) could never be reached.
		<Button
			type="button"
			variant={labelled ? "secondary" : "quiet"}
			size={labelled ? "sm" : "icon-sm"}
			onClick={blocked ? undefined : retry.onRetry}
			aria-disabled={blocked || undefined}
			aria-label={retry.pending ? "Retrying…" : "Retry this turn"}
			aria-busy={retry.pending || undefined}
			// A blocked click sends nothing, so it is not counted as a retry.
			data-telemetry-id={blocked ? undefined : "chat.retry"}
			data-testid="retry-turn"
			className={cn("aria-disabled:cursor-default aria-disabled:opacity-50", labelled && "w-fit")}
		>
			<RotateCw
				aria-hidden="true"
				className={cn("size-icon-sm", retry.pending && "animate-spin motion-reduce:animate-none")}
			/>
			{labelled ? t(retry.pending ? "chat.turnError.retrying" : "chat.turnError.retry") : null}
		</Button>
	);
	return (
		<Tooltip>
			<TooltipTrigger asChild>{button}</TooltipTrigger>
			{/* A labelled button says what it does; its tooltip is only for why it can't now. */}
			{labelled && !blocked ? null : <TooltipContent side="bottom">{tip}</TooltipContent>}
		</Tooltip>
	);
}

interface TurnActionsProps {
	/** Present only when this failed turn is eligible for a new attempt. */
	retry?: TurnOutcomeRetryControl;
	/** The answer's stored markdown, so a paste gives back what the agent wrote. */
	copyText?: string;
	/** Discard this turn and everything after it. */
	onRollback?: () => void;
	/** Keep rollback mounted but inert while another turn is active. */
	rollbackDisabled?: boolean;
	/** When the answer was written, revealed on hover of the enclosing `group/message`. */
	timestamp?: string;
}

/**
 * The row a turn closes on: retry, copy, roll back, then the time on hover. How
 * long the turn ran heads it instead, in "Worked for".
 *
 * Every ending shares it — a finished answer, a tool-only turn, a stopped or failed
 * one — so the controls are always in the same place. The negative margin is on the
 * row rather than its first button, so the leading glyph lines up with the text
 * above whichever control comes first.
 */
export function TurnActions({
	retry,
	copyText,
	onRollback,
	rollbackDisabled = false,
	timestamp,
	className,
	messageActions,
}: TurnActionsProps & { className?: string; messageActions?: ReactNode }) {
	const copyOnly = useContext(TurnActionsCopyOnly);
	// Copy-only hides Roll back, so a turn with only that has no row at all.
	if (!messageActions && !retry && copyText === undefined && (!onRollback || copyOnly)) return null;
	const time = timestamp ? formatMessageTimestamp(timestamp) : "";
	return (
		<div className={cn("flex min-w-0 flex-col gap-1", className)}>
			<div className="-ml-1.5 flex h-7 items-center gap-0.5" data-turn-actions="">
				{messageActions}
				{retry ? <RetryTurnButton retry={retry} /> : null}
				{copyText !== undefined ? (
					<div className="size-7 shrink-0">
						<CopyButton
							text={copyText}
							label="Copy message as markdown"
							compact
						/>
					</div>
				) : null}
				{onRollback && !copyOnly ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="quiet"
								size="icon-sm"
								// aria-disabled keeps its tooltip reachable while it can't be used.
								onClick={rollbackDisabled ? undefined : onRollback}
								aria-disabled={rollbackDisabled || undefined}
								aria-label="Roll back to here"
								className="aria-disabled:cursor-default aria-disabled:opacity-50"
							>
								<Undo2 aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">Roll back to here</TooltipContent>
					</Tooltip>
				) : null}
				{copyOnly ? null : <TurnForkButton />}
				{time ? (
					<span
						className="w-auto shrink-0 px-1 text-caption tabular-nums text-passive opacity-0 transition-opacity duration-normal ease-out group-hover/message:opacity-100 group-focus-within/message:opacity-100 motion-reduce:transition-none"
						aria-label={`Sent ${time}`}
					>
						{time}
					</span>
				) : null}
			</div>
			{retry?.error ? (
				<p role="alert" className="text-pretty text-xs leading-snug text-destructive">
					{retry.error}
				</p>
			) : null}
		</div>
	);
}

function formatTokens(tokens: number): string {
	if (tokens < 1000) return `${tokens}`;
	return `${(tokens / 1000).toFixed(1)}k`;
}

/**
 * The bubble's text renderer: inline image chips when the message has images,
 * nothing otherwise, so a message without them keeps UserMarkdown's memo.
 */
function inlineImageRenderer(attachments: string[], sessionId: string, apiBaseUrl: string | null) {
	if (apiBaseUrl === null || !attachments.some((path) => IMAGE_ATTACHMENT_PATH.test(path))) return undefined;
	return (text: string) => (
		<ProseWithInlineImages text={text} attachments={attachments} sessionId={sessionId} apiBaseUrl={apiBaseUrl} renderText={(plain) => plain} />
	);
}

/**
 * The bubble's text renderer: skills and files it sent as chips in the accent
 * color, and inline image chips. Undefined when neither applies, which keeps
 * UserMarkdown's memo; stable while the message and its attachments are.
 */
function useUserTextRenderer(sessionId: string, body: string, attachments: string[], apiBaseUrl: string | null, mentions?: readonly TimelineMention[]) {
	const renderTokens = useComposerTokenRenderer(sessionId, body);
	const attachmentKey = attachments.join("\n");
	return useMemo(() => {
		const renderImages = inlineImageRenderer(attachmentKey ? attachmentKey.split("\n") : [], sessionId, apiBaseUrl);
		const render = renderTokens ? (text: string) => renderTokens(text, renderImages) : renderImages;
		// The people and teams a shared Cloud message named stay chips once sent.
		if (!mentions?.length) return render;
		return (text: string) => <MentionedText text={text} mentions={mentions} renderText={render} />;
	}, [renderTokens, attachmentKey, sessionId, apiBaseUrl, mentions]);
}

// A list, quote or code block at either end of a message sits flush with the
// bubble's padding instead of adding its own outer margin. Lines wrap normally:
// `text-wrap: pretty` pulls words down to avoid a short last line after the bubble
// has already sized itself to the full line, leaving empty room on the right.
export const USER_BODY_CLASS = "break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0";

const collapseWhitespace = (text: string) => text.replace(/\s+/g, "");

/**
 * Copying the whole of a rendered message gives back what the person typed, list
 * markers and backticks included, as the Copy button does. A partial selection
 * copies what it shows.
 */
function copyWholeMessageAsTyped(event: ClipboardEvent<HTMLDivElement>, typed: string) {
	const selected = window.getSelection()?.toString() ?? "";
	if (!selected.trim() || collapseWhitespace(selected) !== collapseWhitespace(event.currentTarget.textContent ?? "")) return;
	event.preventDefault();
	event.clipboardData.setData("text/plain", typed);
}

/**
 * Prose whose inline staged image paths (written by the composer's image chips)
 * render as chips that open the image. "Image N" counts images in attachment
 * order, the same label the attachment row and the composer use.
 */
function ProseWithInlineImages({
	text,
	attachments,
	sessionId,
	apiBaseUrl,
	renderText,
}: {
	text: string;
	attachments: string[];
	sessionId: string;
	apiBaseUrl: string | null;
	renderText: (text: string) => ReactNode;
}) {
	const { t } = useTranslation();
	const images = attachments.filter((path) => IMAGE_ATTACHMENT_PATH.test(path));
	if (apiBaseUrl === null || images.length === 0) return renderText(text);
	return splitInlineImagePaths(text, (path) => images.includes(path)).map((segment, index) =>
		segment.path === undefined ? (
			<Fragment key={index}>{renderText(segment.text)}</Fragment>
		) : (
			<InlineStagedImage
				key={index}
				path={segment.path}
				sessionId={sessionId}
				apiBaseUrl={apiBaseUrl}
				alt={t("chat.image.numbered", { index: images.indexOf(segment.path) + 1 })}
			/>
		),
	);
}

/** An inline image chip, drawn from the composer's copy while the file was just sent. */
function InlineStagedImage({ path, sessionId, apiBaseUrl, alt }: { path: string; sessionId: string; apiBaseUrl: string; alt: string }) {
	// A local copy that fails to draw hands the chip to the daemon's copy.
	const local = useSentAttachmentPreview(path, sessionId);
	return <ChatImage inline src={local.url ?? attachmentURL(apiBaseUrl, sessionId, path)} alt={alt} onError={local.onError} />;
}

/** Collapse the home directory so a long absolute path does not eat the row. */
function shortenPaths(text: string): string {
	return text.replace(/\/(?:Users|home)\/[^/\s]+/g, "~");
}

function formatDuration(ms: number): string {
	// Status labels are intentionally discrete: start at one second and advance
	// in whole seconds so the live and settled rows never show fractional time.
	if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}s`;
	const totalMinutes = Math.floor(ms / 60_000);
	if (totalMinutes < 60) return `${totalMinutes}m`;
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

function formatDecisionDuration(ms: number): string {
	if (ms < 1_000) return `${Math.max(0, Math.round(ms))}ms`;
	return `${(ms / 1_000).toFixed(1)}s`;
}

/**
 * The step rows' icon column (ACTIVITY_SUMMARY_BUTTON_CLASS: a 12px icon at the
 * turn's edge, then an 8px gap). The live row, its setup checklist and their marks
 * use the same box, so a mark sits on the step icons' left edge and the label
 * starts where the step labels do. The lattice is 13px across, a pixel wider than
 * the slot: it starts at the slot's left edge and overhangs into the gap. Centred,
 * it would sit half a pixel outside the column, where the live row clips it.
 */
export const STEP_MARK_SLOT_CLASS = "flex size-3 shrink-0 items-center justify-start";

/**
 * A running setup step's mark: the live row's lattice, so setup and work share one
 * "working" signal, in the step icons' slot (STEP_MARK_SLOT_CLASS).
 */
export function ResponseSpinner() {
	return (
		<span aria-hidden="true" data-testid="response-spinner" className={cn(STEP_MARK_SLOT_CLASS, "text-muted-foreground")}>
			<LatticeLoader />
		</span>
	);
}

/**
 * The live turn's working mark: a lattice of dots with a trail running round it
 * (see LatticeLoader), in the step icons' slot (STEP_MARK_SLOT_CLASS). Decorative
 * here, since the label and timer beside it carry the meaning.
 */
export function LiveWorkingMark() {
	return <ResponseSpinner />;
}

/**
 * Stands in for the live row's loader in a chat with a face of its own (a bot's
 * chat: its mascot). The label and its shimmer stay as they are.
 */
export const LiveWorkingMarkOverride = createContext<ReactNode>(undefined);

/** On in a chat whose turns offer Copy only, with no Roll back or Fork (a bot's chat). */
export const TurnActionsCopyOnly = createContext(false);

export { BubbleReplies };

/** AO Cloud: how a queued message is deleted while it is being steered. */
export const PendingSteerDelete = createContext<{
	canDelete: (turnId: string) => boolean;
	onDelete: (turnId: string) => Promise<unknown>;
	deletingTurnId?: string;
} | undefined>(undefined);

/** The user's queued messages drawn in the chat rather than the dock, by turn, with the dock's edit and delete. */
export type QueuedPromptAction = {
	onEdit?: () => void;
	onDelete?: () => Promise<unknown>;
	onSteer?: () => void;
	steerHint?: string;
	/** Reads as waiting: dashed, tagged "after this turn", with its actions in view. */
	waits?: boolean;
	error?: string;
	busy: boolean;
};
export const ShowMessageAuthors = createContext(true);
export const QueuedPromptActions = createContext<ReadonlyMap<string, QueuedPromptAction> | undefined>(undefined);

/** On in a bot's chat: a turn shows no changed-files card, since what it writes is scratch, not code to review. */
export const HideTurnChanges = createContext(false);


/** The reply the "New messages" line sits above: the first that arrived while the reader was away. */
export const FirstNewMessage = createContext<string | undefined>(undefined);
/** The messages that show the time above them (a chat drawn as bubbles), read per message so a new stamp redraws only its own message. */
export type TimeStamps = { has: (id: string) => boolean; subscribe: (onChange: () => void) => () => void };
const NO_TIME_STAMPS: TimeStamps = { has: () => false, subscribe: () => () => {} };
export const TimeStampedMessages = createContext<TimeStamps>(NO_TIME_STAMPS);

function useTimeStamped(id: string): boolean {
	const stamps = useContext(TimeStampedMessages);
	return useSyncExternalStore(stamps.subscribe, () => stamps.has(id));
}

/** One TimeStamps for the life of the chat, telling only the messages whose stamp came or went. */
export function useTimeStamps(stamped: ReadonlySet<string>): TimeStamps {
	const latest = useRef(stamped);
	latest.current = stamped;
	const [stamps] = useState(() => {
		const listeners = new Set<() => void>();
		return {
			listeners,
			has: (id: string) => latest.current.has(id),
			subscribe: (onChange: () => void) => {
				listeners.add(onChange);
				return () => {
					listeners.delete(onChange);
				};
			},
		};
	});
	useLayoutEffect(() => {
		for (const onChange of stamps.listeners) onChange();
	}, [stamped, stamps]);
	return stamps;
}

/** A bubble with its right-click Copy menu (BubbleCopyMenu), or as it is when there is no text to copy. */
function BubbleMenu({ text, children }: { text: string | undefined; children: ReactElement }) {
	return text ? <BubbleCopyMenu text={text}>{children}</BubbleCopyMenu> : children;
}

/**
 * The commands the turn ran, in order, for a bubbles chat: a command the reply
 * names shows whether it passed when the agent ran that same command.
 */
export const TurnCommandRuns = createContext<readonly { command: string; failed: boolean }[]>([]);

/**
 * A line of code the reply gives, as a row of its bubble in a bubbles chat. A command
 * carries the terminal mark and how its last run in this turn ended; any other
 * line, such as a file path, is plain.
 */
function ReplyCodeLine({ line: command, plain = false, action }: { line: string; plain?: boolean; action?: ReactNode }) {
	const { t } = useTranslation();
	const runs = useContext(TurnCommandRuns);
	// The agent often runs it from another folder, as `cd app && npm run build`.
	const run = plain ? undefined : runs.findLast((ran) => ran.command === command || ran.command.endsWith(`&& ${command}`));
	return (
		<div className="flex min-w-0 items-start gap-2 text-xs leading-body-md" data-reply-command={run ? (run.failed ? "failed" : "passed") : ""}>
			{plain ? null : <span className="flex h-lh shrink-0 items-center"><SquareTerminal aria-hidden="true" className="size-icon-sm text-muted-foreground" /></span>}
			{/* A code line keeps its indentation, which a YAML or Python line needs. */}
			<code className="min-w-0 flex-1 whitespace-pre-wrap font-mono text-foreground wrap-anywhere">{command}</code>
			{run ? (
				<span className={cn("flex shrink-0 items-center gap-1", run.failed ? "text-destructive" : "text-success")}>
					{run.failed ? <X aria-hidden="true" className="size-icon-xs" /> : <Check aria-hidden="true" className="size-icon-xs" />}
					{t(run.failed ? "pr.checks.status.failed" : "pr.checks.status.passed")}
				</span>
			) : null}
			{action ? <span className="flex h-lh shrink-0 items-center">{action}</span> : null}
		</div>
	);
}

/** A block's lines, as rows of one bubble. Its commands run together: a later line can depend on an earlier one. */
function ReplyCodeLines({ lines, block, plain, start, reserveRun = false }: { lines: readonly string[]; block: string; plain: boolean; start: number; reserveRun?: boolean }) {
	const [fence = "", ...body] = block.split("\n");
	const language = /^[`~]+\s*([\w+#-]+)/.exec(fence)?.[1];
	const sourceId = useCommandSourceId(start, language);
	const command = commandToRun(body.slice(0, -1).join("\n"));
	const canRun = useCanRunCommand(language, command);
	const run = sourceId ? <RunCommandButton command={command} sourceId={sourceId} /> : null;
	return (
		<>
			{lines.map((line, at) => <ReplyCodeLine key={at} line={line} plain={plain} action={lines.length === 1 ? run : undefined} />)}
			{lines.length > 1 && (run || (reserveRun && canRun)) ? (
				<div className="flex justify-end empty:hidden">
					{run ?? <div aria-hidden="true" className="h-control-sm" />}
				</div>
			) : null}
			{sourceId ? <CommandRunOutput command={command} sourceId={sourceId} /> : null}
		</>
	);
}

/** On while a chat keeps its "Setting up session" row out of view (a bot nobody has written to yet); a failed start still shows. "all" hides the whole working row, while a loader covers the chat. */
export const HideLiveStartup = createContext<boolean | "all">(false);

/** Set for a new orchestrator's chat: the chat calls it once its loader can go, with whether it opened without a hello when it can tell. */
export const ReportChatSetUp = createContext<((quiet?: boolean) => void) | undefined>(undefined);
/** How long a chat with nothing coming stays behind that loader. */
export const STALLED_SETUP_MS = 30_000;
/** A daemon that says hello starts it within a second of its chat being ready. */
export const QUIET_SETUP_MS = 5_000;

export { ChatBotIdentity } from "./BotMessageActions";

/**
 * Set on the orchestrator's own chat of a project that has been a bot: how the
 * bot's stretch of that chat is drawn (its face, and bubbles or the full chat).
 */
export const BotEraLook = createContext<{ face: ReactNode; bubbles: boolean } | undefined>(undefined);

export function formatTime(iso: string): string {
	const parsed = new Date(iso);
	return Number.isNaN(parsed.getTime()) ? "" : timeFormatter.format(parsed);
}

const stampTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const stampDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const stampDateWithYear = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const dayWordsByLanguage = new Map<string | undefined, Intl.RelativeTimeFormat>();
function dayWords(language: string | undefined): Intl.RelativeTimeFormat {
	let words = dayWordsByLanguage.get(language);
	if (!words) dayWordsByLanguage.set(language, (words = new Intl.RelativeTimeFormat(language, { numeric: "auto" })));
	return words;
}

function relativeDay(daysAgo: number, language: string | undefined): string {
	const day = dayWords(language).format(-daysAgo, "day");
	return `${day.charAt(0).toLocaleUpperCase(language)}${day.slice(1)}`;
}

/** The line above a message that opens a new stretch of a chat: "Today 4:12 pm", "Yesterday 9:30 am", "Dec 3, 9:30 am". The day word is in `language` (the app's), the time in the reader's locale and hour cycle. */
export function formatDayStamp(iso: string, now = new Date(), language?: string): string {
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return "";
	const daysAgo = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime()) / 86_400_000);
	if (daysAgo < 0 || daysAgo > 1) return (parsed.getFullYear() === now.getFullYear() ? stampDate : stampDateWithYear).format(parsed);
	return `${relativeDay(daysAgo, language)} ${stampTime.format(parsed)}`;
}

function formatStampTime(iso: string): string {
	const parsed = new Date(iso);
	return Number.isNaN(parsed.getTime()) ? "" : stampTime.format(parsed);
}

/** The time over a message that opens a new group in a bubbles chat: after a quiet spell, or the first of a day (chatTimeStamps). */
export function MessageTimeStamp({ createdAt, className }: { createdAt: string; className?: string }) {
	const { i18n } = useTranslation();
	return (
		<time className={cn("block w-full pb-2 text-center text-xs tabular-nums text-muted-foreground", className)} dateTime={createdAt} data-message-time-stamp="">
			{formatDayStamp(createdAt, undefined, i18n.language)}
		</time>
	);
}

export function formatMessageTimestamp(iso: string, now = new Date(), language: string | undefined = getI18n()?.language): string {
	const parsed = new Date(iso);
	if (Number.isNaN(parsed.getTime())) return "";

	const messageDay = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate()).getTime();
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const daysAgo = Math.round((today - messageDay) / 86_400_000);
	if (daysAgo === 0) return timeFormatter.format(parsed);
	if (daysAgo === 1) return `${relativeDay(daysAgo, language)} · ${timeFormatter.format(parsed)}`;
	return (parsed.getFullYear() === now.getFullYear() ? dateTimeFormatter : yearDateTimeFormatter).format(parsed);
}

/* -------------------------------------------------------------------------- */
/* messages                                                                    */
/* -------------------------------------------------------------------------- */

/** The user's bubble. A queued one reads as not-yet-sent rather than as sent-and-ignored. */
export function humanBubbleClass(queued?: boolean): string {
	return cn(
		"cursor-chat-human-message w-fit max-w-[min(78%,560px)] break-words",
		CHAT_BUBBLE_SHAPE,
		queued ? "border border-dashed border-border-strong bg-transparent text-muted-foreground" : "bg-raised text-foreground",
	);
}

/** The time a message was sent. `timeOnly` leaves the day out, for a chat whose day stamps already say it; a bubbles chat writes it as its stamps do. */
export function MessageTimestamp({ createdAt, timeOnly }: { createdAt: string; timeOnly?: boolean }) {
	const bubble = useContext(BubbleReplies);
	const text = timeOnly ? (bubble ? formatStampTime(createdAt) : formatTime(createdAt)) : formatMessageTimestamp(createdAt);
	return (
		<span className="shrink-0 px-0.5 text-caption tabular-nums text-passive" aria-label={`Sent ${text}`}>
			{text}
		</span>
	);
}

export function QueuedNote() {
	return (
		<div className="flex items-center gap-2 text-xs text-muted-foreground">
			<span>Queued · sends when the agent finishes</span>
		</div>
	);
}

/** What the user typed. Right-aligned and enclosed so it reads as theirs. */
const WORKER_REPORT_OPEN = "<ao-worker-reports>";
const WORKER_REPORT_CLOSE = "</ao-worker-reports>";

const ANNOTATION_PLACEHOLDER = /^Use the attached \d+ (?:chat excerpt|annotation)\(s\) as context$/;

export function withoutAnnotationPlaceholder(text: string, annotationCount: number): string {
	return annotationCount > 0 && ANNOTATION_PLACEHOLDER.test(text.trim()) ? "" : text;
}

type SteerContent = NonNullable<ConversationActivity["detail"]>["content"];

export function steerAnnotations(content: SteerContent = []): ChatAnnotationSummaryItem[] {
	return content.flatMap((item): ChatAnnotationSummaryItem[] => {
		if (item.type === "file_reference" && item.fileReference) {
			return [{ fileReference: item.fileReference, id: item.fileReference.id, order: item.fileReference.order, text: "" }];
		}
		if (item.type !== "excerpt") return [];
		const ref = item.excerpt?.reference;
		const text = item.excerpt?.selectedText || ref?.text || item.text || "";
		if (!text && !ref?.snapshot?.badgeOnly) return [];
		return [{
			id: ref?.id, order: ref?.order, text, comment: ref?.comment, snapshot: ref?.snapshot,
			conversationId: ref?.conversationId, messageId: ref?.messageId, revision: ref?.revision,
		}];
	});
}

const BOT_CONTEXT_OPEN = "<ao-bot-context>";
const BOT_CONTEXT_CLOSE = "</ao-bot-context>";

/**
 * Drops the bot-settings envelope an earlier build (the 2026-12-04 nightly) added to the end of a user's message.
 * Nothing writes it any more; this only hides it in messages stored then. Remove once no supported build can have stored one.
 */
export function withoutBotContext(text: string): string {
	if (!text.trimEnd().endsWith(BOT_CONTEXT_CLOSE)) return text;
	const start = text.lastIndexOf(`\n\n${BOT_CONTEXT_OPEN}\n`);
	if (start < 0) return text;
	return text.slice(0, start);
}

export function humanVisibleText(fullText: string): string {
	const text = withoutBotContext(fullText);
	if (!text.trimEnd().endsWith(WORKER_REPORT_CLOSE)) return text;
	const reportStart = text.lastIndexOf(`\n\n${WORKER_REPORT_OPEN}\n`);
	if (reportStart < 0) return text;
	return text.slice(0, reportStart);
}

function QueuedPromptButtons({ action }: { action: QueuedPromptAction }) {
	const { t } = useTranslation();
	const [error, setError] = useState<string>();
	const remove = action.onDelete;
	return (
		<>
			{error ?? action.error ? <span role="alert" className="text-xs text-destructive">{error ?? action.error}</span> : null}
			{action.onSteer ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<Button type="button" variant="ghost" size="sm" disabled={action.busy} onClick={action.onSteer} data-steer-waiting>
							<CornerDownLeft aria-hidden="true" className="size-icon-sm" />
							{t("chat.together.steer")}
						</Button>
					</TooltipTrigger>
					<TooltipContent className="max-w-64">{action.steerHint}</TooltipContent>
				</Tooltip>
			) : null}
			{action.onEdit ? (
				<Button type="button" variant="quiet" size="icon-sm" disabled={action.busy} onClick={action.onEdit} aria-label="Edit queued message">
					<Pencil aria-hidden="true" className="size-icon-sm" />
				</Button>
			) : null}
			{remove ? (
				<Button
					type="button"
					variant="destructive-ghost"
					size="icon-sm"
					disabled={action.busy}
					onClick={() => {
						setError(undefined);
						remove().catch((cause) => setError(apiErrorMessage(cause, "That action failed.")));
					}}
					aria-label={t("chat.steer.delete")}
				>
					<Trash2 aria-hidden="true" className="size-icon-sm" />
				</Button>
			) : null}
		</>
	);
}

/** The first comment the user wrote in the batches a message carries, not one from the file's published link. */
export const firstOwnComment = (batches: readonly ArtifactCommentBatch[] = []) =>
	batches.flatMap((batch) => batch.comments).find((comment) => comment.feedback && !comment.shared)?.feedback;

export function parseHumanMessageContent(message: ConversationMessage) {
	const visibleText = humanVisibleText(splitCloudAttachmentReferences(message.text).text);
	const outerComments = parseArtifactCommentMessage(visibleText);
	const carried = outerComments && outerComments.batches.every((batch) => batch.path !== CANVAS_COMMENTS_PATH) ? outerComments : null;
	const canvasParts = splitCanvasComments(carried ? carried.message : visibleText);
	const visibleMessageText = canvasParts.text;
	const excerptReferences = (message.content ?? []).filter(
		(content) => (content.type === "excerpt" && (Boolean(content.text) || content.snapshot?.badgeOnly === true)) || Boolean(content.fileReference),
	);
	const { body, attachments, names: stagedNames } = stagedAttachmentParts(withoutAnnotationPlaceholder(visibleMessageText, excerptReferences.length));
	const stripAttachments = attachments.length > 0 || Boolean(message.cloudAttachments?.length) || canvasParts.comments.length > 0;
	const hasAttachments = excerptReferences.length > 0 || stripAttachments;
	const hasLeadMedia = Boolean(carried) || hasAttachments;
	const showBubble = Boolean(body) || !hasLeadMedia;
	const comment = excerptReferences.find((excerpt) => excerpt.comment)?.comment ?? firstOwnComment(outerComments?.batches);
	return { comment, carried, canvasParts, visibleMessageText, excerptReferences, body, attachments, stagedNames, stripAttachments, hasAttachments, hasLeadMedia, showBubble };
}

export function humanMessageClusterShape(message: ConversationMessage): { showBubble: boolean; hasLeadMedia: boolean } {
	const { showBubble, hasLeadMedia } = parseHumanMessageContent(message);
	return { showBubble, hasLeadMedia };
}

export function HumanMessage({
	message,
	sessionId,
	apiBaseUrl = getApiBaseUrl(),
	queued,
	onEdit,
	editing = false,
	editText,
	onEditStart,
	onEditDraftChange,
	onEditCancel,
	onEditAbandonRecovery,
	editPending = false,
	editSendBlocked = false,
	editRecoveryLabel,
	editBusy = false,
	editError,
	branchPoint,
	onActivateBranch,
	activateBranchPending = false,
	activateBranchDisabled = false,
	activateBranchTarget,
	activateBranchError,
	onSelectAnnotation,
	status,
	joinedAbove = false,
	compactGapAbove = joinedAbove,
	joinedBelow = false,
}: {
	message: ConversationMessage;
	/** The staged paths are relative to this session's workspace. */
	sessionId: string;
	/** The live daemon origin; passed by the timeline so daemon restarts refresh images. */
	apiBaseUrl?: string | null;
	/** Typed while the agent was busy, and not sent yet. */
	queued?: boolean;
	onEdit?: (turnId: string, text: string) => Promise<unknown> | void;
	editing?: boolean;
	editText?: string;
	onEditStart?: () => void;
	onEditDraftChange?: (text: string) => void;
	onEditCancel?: () => void;
	onEditAbandonRecovery?: () => void;
	editPending?: boolean;
	editSendBlocked?: boolean;
	editRecoveryLabel?: string;
	editBusy?: boolean;
	editError?: string;
	branchPoint?: ConversationBranchPoint;
	onActivateBranch?: (branchId: string) => Promise<unknown> | void;
	activateBranchPending?: boolean;
	activateBranchDisabled?: boolean;
	activateBranchTarget?: string;
	activateBranchError?: string;
	onSelectAnnotation?: (annotation: { text: string; messageId?: string; revision?: number }) => void;
	/**
	 * Where the message stands (a refused login's). It leads the row under the
	 * bubble, and the row then stays in place with its time and actions in view.
	 */
	status?: ReactNode;
	joinedAbove?: boolean;
	compactGapAbove?: boolean;
	joinedBelow?: boolean;
}) {
	const slackPlace = slackPlaceOf(message);
	const fromSlack = slackPlace !== undefined;
	const showAuthors = useContext(ShowMessageAuthors);
	const authorName = showAuthors || fromSlack ? message.authorName : undefined;
	const { t } = useTranslation();
	const {
		carried,
		canvasParts,
		visibleMessageText,
		excerptReferences,
		body,
		attachments,
		stagedNames,
		stripAttachments,
		showBubble,
	} = parseHumanMessageContent(message);
	const annotations = excerptReferences.map((excerpt): ChatAnnotationSummaryItem => ({
		fileReference: excerpt.fileReference, id: excerpt.annotationId ?? excerpt.fileReference?.id, order: excerpt.annotationOrder ?? excerpt.fileReference?.order,
		text: excerpt.text ?? "",
		comment: excerpt.comment,
		conversationId: excerpt.sourceConversationId,
		messageId: excerpt.sourceMessageId,
		revision: excerpt.sourceRevision,
		snapshot: excerpt.snapshot,
	}));
	// The skills and files it sent as chips, drawn as colored text, and the people it named.
	const renderText = useUserTextRenderer(sessionId, body, attachments, apiBaseUrl, message.mentions);
	// A message that tags people started an aside: it draws as only a dashed box
	// with its text and chips (no author line, no fill, no tint), the same for
	// everyone. Its thread's marker is the comment icon in the right margin.
	const aside = useAsideMarker(message.asideId) && !editing ? message.asideId : undefined;
	// The time and actions keep their own line under the bubble, shown on hover, so
	// they never sit over the reply's "Worked for" line below. A status leads the
	// row and keeps it in view.
	const actionRowClass = cn("flex h-7 items-center gap-1", status ? "-mt-0.5" : "mt-1");
	// In a chat drawn as bubbles the time, Edit and Copy sit beside the bubble, on its left, as the reply's Copy sits on its right.
	const bubbleChat = useContext(BubbleReplies);
	// Only a turn drawn as bubbles: a bot's chat keeps the orchestrator's history above its switch line as it was.
	const timeStamped = useTimeStamped(message.id) && bubbleChat && !queued;
	const waiting = useContext(QueuedPromptActions)?.get(message.turnId ?? "");
	const waits = Boolean(waiting?.waits);
	const messageActions = (
		<>
			{waits ? null : <MessageTimestamp createdAt={message.createdAt} timeOnly={bubbleChat} />}
			{waiting ? <QueuedPromptButtons action={waiting} /> : null}
			{onEdit && onEditStart && message.turnId ? (
				<Button
					type="button"
					variant="quiet"
					size="icon-sm"
					onClick={onEditStart}
					aria-label="Edit user message"
				>
					<Pencil aria-hidden="true" className="size-icon-sm" />
				</Button>
			) : null}
			{!queued && !aside && !message.fromAside && body ? (
				<BotMessageActions message={message} text={body} start={message.text.indexOf(body)} />
			) : null}
			<CopyButton
				text={visibleMessageText}
				label="Copy user message"
				compact
			/>
		</>
	);
	const besideBubble = bubbleChat && showBubble && !aside && !message.fromAside;
	const clubbedPlain = !bubbleChat && showBubble && !aside && !message.fromAside && !editing && !status && !(branchPoint && onActivateBranch) && !queued && !waits && (joinedAbove || joinedBelow);
	const actionsBesideBubble = besideBubble || clubbedPlain;
	// The editor's Cancel and Send take that same line, so starting an edit moves nothing.
	const editActionRowClass = "mt-1 flex h-7 items-center gap-1";
	return (
		<div
			className={cn("group/message relative flex flex-col items-end gap-1", !bubbleChat && compactGapAbove && "-mt-1.5")}
			data-bubble-user={besideBubble ? "" : undefined}
			data-chat-message-id={!queued && !editing ? message.id : undefined}
			data-chat-focus-id={message.id}
			data-find-message-id={!queued && !editing && message.origin !== "automation" && message.origin !== "daemon" && !message.continuation ? message.id : undefined}
			data-chat-message-revision={!queued && !editing ? message.revision : undefined}
			data-chat-message-role={!queued && !editing ? message.role : undefined}
		>
			{timeStamped ? <MessageTimeStamp createdAt={message.createdAt} /> : null}
						{carried ? carried.batches.map((batch, index) => <ArtifactCommentsLine batch={batch} createdAt={message.createdAt} key={`${index}:${batch.path}`} queued={queued} />) : null}
			{waits || ((fromSlack || (authorName && !aside)) && (!joinedAbove || bubbleChat)) ? (
				<span className="flex max-w-full min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
					{authorName && (!joinedAbove || bubbleChat) ? <span className="min-w-0 truncate" data-chat-message-author>{authorName}</span> : null}
					{fromSlack && (!joinedAbove || bubbleChat) ? <span className="min-w-0 truncate">{slackPlaceLabel(t, slackPlace)}</span> : null}
					{waits ? <span className="shrink-0 rounded-full bg-muted px-2 text-caption leading-4.5" data-after-this-turn>{t("chat.automation.afterThisTurn")}</span> : null}
				</span>
			) : null}
			{/* A queued message reads as not-yet-sent rather than as sent-and-ignored:
			    the agent has not seen it, and the timeline should not imply it has. */}
			{editing ? (
				// The bubble itself becomes the editor: same box, text and attachments.
				<HumanMessageEditor
					text={editText ?? visibleMessageText}
					originalText={visibleMessageText}
					content={(message.content ?? []).filter((content) => !excerptReferences.includes(content))}
					sessionId={sessionId}
					apiBaseUrl={apiBaseUrl}
					className={humanBubbleClass()}
					actionsClassName={editActionRowClass}
					leading={annotations.length > 0 ? <ChatAnnotationSummary annotations={annotations} onSelect={onSelectAnnotation} /> : null}
					cloudAttachments={message.cloudAttachments?.length ? <CloudMessageAttachments attachments={message.cloudAttachments} className="contents" /> : undefined}
					pending={editPending}
					locked={Boolean(editRecoveryLabel)}
					recoveryLabel={editRecoveryLabel}
					sendBlocked={editSendBlocked}
					busy={editBusy}
					error={editError}
					onDraftChange={onEditDraftChange}
					onCancel={() => onEditCancel?.()}
					onAbandonRecovery={onEditAbandonRecovery}
					onSend={(text) => {
						if (!message.turnId || !onEdit) return;
						return onEdit(message.turnId, text);
					}}
				/>
			) : (
				<>
					{/* Attachments sit above the text they came with, outside its bubble and fold. */}
					<SentQuote annotations={annotations} onSelect={onSelectAnnotation} />
					{stripAttachments ? (
						<AttachmentStrip>
							<StagedAttachmentItems
								paths={attachments}
								names={stagedNames}
								sessionId={sessionId}
								apiBaseUrl={apiBaseUrl}
								ariaLabel="Attached files"
								className="contents"
							/>
							<CloudMessageAttachments attachments={message.cloudAttachments} className="contents" />
							{canvasParts.comments.length > 0 ? (
								<ul className="contents" aria-label="Canvas comments">
									{canvasParts.comments.map((comment) => (
										<CanvasCommentTile key={comment.id} text={comment.text} frame={comment.frame} target={comment.target} />
									))}
								</ul>
							) : null}
						</AttachmentStrip>
					) : null}
					{message.fromAside ? (
						<FromCommentThreadCard thread={message.fromAside} />
					) : aside ? (
						<div className="flex max-w-[min(78%,560px)] flex-col items-start gap-1" data-chat-aside={aside}>
							<div className={asideBoxClass(queued)} data-chat-aside-box="" data-queued={queued ? "" : undefined}>
								<MentionTintContext.Provider value={NO_MENTION_TINT}>
									<CollapsibleHumanBody stateKey={visibleMessageText}>
										{body ? (
											<div data-chat-message-body="" className={USER_BODY_CLASS} onCopy={(event) => copyWholeMessageAsTyped(event, body)}>
												<UserMarkdown text={body} renderText={renderText} />
											</div>
										) : null}
									</CollapsibleHumanBody>
								</MentionTintContext.Provider>
							</div>
						</div>
					) : showBubble ? (
						<div className={actionsBesideBubble ? "flex w-full min-w-0 items-center justify-end gap-1 data-swiping:relative" : "contents"} data-swipe-reply={besideBubble ? "left" : undefined}>
						{actionsBesideBubble ? (
							<div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none" data-bubble-actions="">
								{messageActions}
							</div>
						) : null}
						<BubbleMenu text={besideBubble ? visibleMessageText : undefined}>
						<div
							/* Themes draw sent and queued differently; light theme needs to tell them
							   apart in CSS because it paints an enclosure only around a sent one. */
							data-queued={queued || waits ? "" : undefined}
							data-bubble-side="user"
							className={humanBubbleClass(queued || waits)}
							ref={besideBubble ? tightBubbleRef : undefined}
						>
							<CollapsibleHumanBody stateKey={visibleMessageText}>
								{body ? (
									<div data-chat-message-body="" className={USER_BODY_CLASS} onCopy={(event) => copyWholeMessageAsTyped(event, body)}>
										<UserMarkdown
											text={body}
											renderText={renderText}
										/>
									</div>
								) : null}
							</CollapsibleHumanBody>
						</div>
						</BubbleMenu>
						</div>
					) : null}
				</>
			)}
			{editing || (actionsBesideBubble && !status && !(branchPoint && onActivateBranch)) ? null : (
				<div className={actionRowClass}>
					{status ? <div className="mr-1 flex items-center">{status}</div> : null}
					{actionsBesideBubble ? null : (
						<div className={cn("flex items-center gap-2", !status && !waits && "opacity-0 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/message:opacity-100 motion-reduce:transition-none")}>
							{messageActions}
						</div>
					)}
					{branchPoint && onActivateBranch ? (
						<ConversationBranchNavigator
							point={branchPoint}
							pending={activateBranchPending}
							disabled={activateBranchDisabled}
							error={
								!activateBranchTarget ||
								branchPoint.previousBranchId === activateBranchTarget ||
								branchPoint.nextBranchId === activateBranchTarget
									? activateBranchError
									: undefined
							}
							onActivate={onActivateBranch}
						/>
					) : null}
				</div>
			)}
			{queued ? <QueuedNote /> : null}
			{message.delivery && message.delivery !== "accepted" && message.delivery !== "sending" ? (
				<DeliveryNote state={message.delivery} />
			) : null}
		</div>
	);
}

/** How many comments a "From a comment thread" card shows before "Show all". */
export const FROM_THREAD_COMMENTS_SHOWN = 3;

/**
 * A message "Also send to agent" sent, in the sender's bubble: what the agent
 * was asked to do first, then what the thread is about (the quoted passage,
 * or the message), then the comments, the first few shown and the rest
 * behind "Show all". The agent got the same as framed text; this is drawn
 * from the event's fields, never from that text. A message from an older
 * control plane has no separate request (it was the last comment), so it
 * starts at the quote.
 */
export function FromCommentThreadCard({ thread, className }: { thread: NonNullable<ConversationMessage["fromAside"]>; className?: string }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const total = thread.commentCount ?? thread.comments.length + (thread.omittedComments ?? 0);
	const hidden = Math.max(0, thread.comments.length - FROM_THREAD_COMMENTS_SHOWN);
	const shown = expanded ? thread.comments : thread.comments.slice(0, FROM_THREAD_COMMENTS_SHOWN);
	// The control plane keeps the first comment and the newest ones; the gap is after the first.
	const omittedAt = thread.omittedComments ? 1 : -1;
	return (
		<div className={cn(humanBubbleClass(), "flex min-w-0 flex-col gap-1.5", className)} data-chat-message-body="" data-from-comment-thread={thread.asideId}>
			<div className="flex items-center gap-1.5 text-caption text-muted-foreground">
				<MessageSquare aria-hidden="true" className="size-icon-xs" />
				<span>{t("comment.fromThread")}</span>
				<span className="tabular-nums">· {t("comment.count", { count: total })}</span>
			</div>
			{thread.framed ? (
				<p className={cn("whitespace-pre-wrap break-words text-sm leading-body", thread.requestText ? "font-medium" : "text-muted-foreground")} data-from-comment-request="">
					{thread.requestText ?? t("comment.card.sentThread")}
				</p>
			) : null}
			{thread.quote || thread.anchorExcerpt ? (
				// Under a request, the quote is context: a few lines of it (the message is in the conversation).
				<div className={cn("border-l-2 border-(--color-comment-quote-edge) pl-2 text-control text-foreground", thread.framed && "line-clamp-3")} data-from-comment-quote="">
					{/* The answer's markdown reads as it is drawn: **bold** without its asterisks. */}
					{thread.quote ? `“${thread.quote}”` : markdownPreviewLines(thread.anchorExcerpt ?? "").join(" ")}
				</div>
			) : null}
			{thread.sinceSent ? (
				<p className="text-caption text-muted-foreground" data-from-comment-since="">
					{thread.previouslySentAt ? t("comment.card.earlierSentAt", { time: formatTimeCompact(thread.previouslySentAt) }) : t("comment.card.earlierSent")}
				</p>
			) : null}
			{shown.map((comment, index) => (
				<Fragment key={`${index}:${comment.authorName}`}>
					{index === omittedAt ? (
						<p className="text-caption text-muted-foreground" data-from-comment-omitted="">{t("comment.card.omitted", { count: thread.omittedComments ?? 0 })}</p>
					) : null}
					<p className={cn("whitespace-pre-wrap break-words leading-body", thread.framed ? "text-control text-foreground" : "text-sm")} data-from-comment-entry="">
						<span className="mr-1.5 font-medium text-foreground">{comment.authorName}</span>
						{comment.text}
					</p>
				</Fragment>
			))}
			{hidden > 0 ? (
				<Button
					aria-expanded={expanded}
					className="w-fit"
					data-from-comment-toggle=""
					onClick={() => setExpanded((value) => !value)}
					size="xs"
					type="button"
					variant="link"
				>
					{expanded ? t("comment.card.showFewer") : t("comment.card.showAll", { count: thread.comments.length })}
				</Button>
			) : null}
		</div>
	);
}

/**
 * A message from a worker, automation, or the daemon. Attribution comes from the
 * durable origin field, never from a prefix parsed out of the text.
 */
export function OriginMessage({ message, queued }: { message: ConversationMessage; queued?: boolean }) {
	const senderSessionId = message.senderSessionId?.trim();
	const senderProjectId = message.senderProjectId?.trim();
	const senderLabel = message.senderDisplayName?.trim() || senderSessionId;
	const senderHref = senderSessionId && senderProjectId
		? `ao://sessions/${encodeURIComponent(senderProjectId)}/${encodeURIComponent(senderSessionId)}`
		: undefined;
	const visibleText = senderSessionId ? stripSteerSenderPrefix(message.text, senderSessionId) : message.text;
	const label = senderSessionId ? (
		<>
			Message from{" "}
			{senderHref ? (
				<SessionLabelLink href={senderHref} className="relative z-10 font-medium text-foreground">
					{senderLabel}
				</SessionLabelLink>
			) : (
				<span className="font-medium text-foreground">{senderLabel}</span>
			)}
		</>
	) : (
		<span className="font-medium text-foreground">
			{message.senderLabel ?? (message.origin === "daemon" ? "System prompt" : "Automation update")}
		</span>
	);

	return (
		<AutomationMessageFrame
			label={label}
			createdAt={message.createdAt}
			queued={queued}
			icon={senderSessionId ? "agent" : "system"}
		>
			<ChatMarkdown text={visibleText} muted safeOrigin className="whitespace-pre-wrap text-sm leading-relaxed" />
		</AutomationMessageFrame>
	);
}

function AutomationMessageFrame({
	label,
	createdAt,
	queued = false,
	icon = "system",
	children,
}: {
	label: ReactNode;
	createdAt: string;
	queued?: boolean;
	icon?: "agent" | "system" | "steer";
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const [opened, setOpened] = useState(false);
	const bodyId = useId();
	const headingId = useId();
	const stateId = useId();
	const Icon = icon === "steer" ? CornerDownRight : icon === "agent" ? Bot : CircleAlert;
	const hoverText = "transition-colors duration-normal group-hover/origin-message:text-foreground motion-reduce:transition-none";
	const toggle = () => {
		setOpened(true);
		setOpen((current) => !current);
	};
	return (
		<div className="cursor-chat-origin-message min-w-0">
			<div className="group/origin-message relative flex min-h-7 w-full min-w-0 items-center justify-end gap-1.5 text-xs text-muted-foreground">
				<Pressable
					aria-expanded={open}
					aria-controls={bodyId}
					aria-labelledby={`${headingId} ${stateId}`}
					onClick={toggle}
					className="absolute inset-0 rounded-md focus-visible:ring-1 focus-visible:ring-ring"
				/>
				<Icon aria-hidden="true" className={cn("shrink-0", icon === "steer" ? "size-icon-xs" : "size-icon-sm", hoverText)} />
				<span id={headingId} className={cn("min-w-0 truncate", hoverText)}>
					{label}
				</span>
				<span aria-hidden="true" className="shrink-0 text-passive">·</span>
				{queued ? (
					<span id={stateId} className={cn("shrink-0", hoverText)}>
						{t("chat.automation.afterThisTurn")}
					</span>
				) : (
					<time id={stateId} className={cn("shrink-0 tabular-nums", hoverText)} dateTime={createdAt}>
						{formatMessageTimestamp(createdAt)}
					</time>
				)}
				<ChevronRight
					aria-hidden="true"
					className={cn("pointer-events-none size-icon-xs shrink-0 transition-transform duration-normal group-hover/origin-message:text-foreground motion-reduce:transition-none", open && "rotate-90")}
				/>
			</div>
			<div
				id={bodyId}
				inert={!open}
				className={cn(
					"grid min-w-0 transition-[grid-template-rows,opacity] duration-normal ease-out motion-reduce:transition-none",
					open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
				)}
			>
				<div className="min-h-0 min-w-0 overflow-hidden">
					{opened ? (
						<div className="mb-1 ml-auto mt-0.5 w-full max-w-lg rounded-lg bg-card px-3 py-2.5">
							{children}
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
}

/** The agent's prose. Streaming is represented by text arriving in place. */
export const AssistantMessage = memo(function AssistantMessage({
	message,
	showCopy = false,
	live = false,
	settled = false,
	onRollback,
	rollbackDisabled = false,
	beforeActions,
	retry,
}: {
	message: ConversationMessage;
	/** The final answer owns the copy action; it stays available while that answer streams. */
	showCopy?: boolean;
	/** The enclosing turn is still active, even if its last text chunk has landed. */
	live?: boolean;
	settled?: boolean;
	/**
	 * Discard this turn and everything after it. Lives next to copy so the finished
	 * answer owns both "keep this" and "undo from here".
	 */
	onRollback?: () => void;
	/** Keep the rollback action mounted while another response is streaming. */
	rollbackDisabled?: boolean;
	/** What the answer introduced, drawn under its prose and above its action row. */
	beforeActions?: ReactNode;
	/** Retry the failed turn this answer closes, when nothing below it offers that. */
	retry?: TurnOutcomeRetryControl;
}) {
	const visibleText = useSmoothStreamingText(message, settled);
	const bubble = useContext(BubbleReplies);
	const firstNew = useContext(FirstNewMessage) === message.id;
	const timeStamped = useTimeStamped(message.id) && bubble;
	// A reply that lands while the reader watches grows in, and so does each bubble it
	// adds as it streams (each mounts with the class); one read from history is just there.
	const bubblesEnter = useChatEntrance(`reply:${message.id}`, message.sequence);
	const { t } = useTranslation();
	const renderingStreaming = !settled && (message.streaming || visibleText.length < message.text.length);
	// In a bubbles chat, the parts a reply is drawn as: one for a short reply, several for a long one.
	// Always the same tree, so a reply that splits while it streams keeps the bubbles it already drew.
	// The artifacts the reply links to, shown as cards under its bubbles.
	const [artifactLinks, setArtifactLinks] = useState<readonly string[]>([]);
	const reportArtifact = useCallback((href: string) => setArtifactLinks((known) => (known.includes(href) ? known : [...known, href])), []);
	const bubbleParts = useMemo(() => {
		if (!bubble) return undefined;
		return replyBubbleParts(visibleText, renderingStreaming);
	}, [bubble, visibleText, renderingStreaming]);
	// Copy copies the stored markdown, so it need not wait for the typewriter to catch
	// up. Rollback acts on the turn, so it waits for it to settle. While the turn is
	// live the row below the answer is the live status; both actions take its place
	// when the turn settles, so nothing moves.
	// In a bubbles chat every reply is a message of its own, so each one copies, not only the turn's last.
	const copyReady = (showCopy || bubble) && (!message.streaming || settled) && !live;
	const rollbackReady = Boolean(onRollback) && !live && !renderingStreaming;
	const retryReady = Boolean(retry) && !live && !renderingStreaming;
	// A bubble carries its Copy beside it, shown on hover, so the row below is for the rest.
	const rowCopy = copyReady && !bubble;
	const botAction = useContext(BotMessageAction);
	const rowBotActions = botAction && !bubble && !live && !renderingStreaming && message.text.trim().length > 0;
	const showActions = rowCopy || rowBotActions || rollbackReady || retryReady;
	const offersReplies = useContext(QuickReplies)?.messageId === message.id && !live && !renderingStreaming;
	const selectable = !renderingStreaming && !message.streaming;
	return (
		<div
			className="group/message relative"
			data-chat-streaming-output={renderingStreaming ? "" : undefined}
			// Opening a comment thread on the answer from the threads view lands here.
			data-chat-focus-id={message.id}
			data-find-message-id={message.origin !== "automation" && message.origin !== "daemon" ? message.id : undefined}
			data-chat-message-id={selectable ? message.id : undefined}
			data-chat-message-revision={selectable ? message.revision : undefined}
			data-chat-message-role={selectable ? message.role : undefined}
		>
			{firstNew ? (
				// 12px on each side in a bubbles chat: the space above is set in styles.css.
				<div role="separator" className="flex items-center gap-3 pb-3 text-xs text-logo-accent-text" data-new-messages="">
					<span aria-hidden="true" className="h-px flex-1 bg-logo-accent" />
					{t("chat.newMessages")}
					<span aria-hidden="true" className="h-px flex-1 bg-logo-accent" />
				</div>
			) : null}
			{timeStamped ? <MessageTimeStamp createdAt={message.createdAt} /> : null}
			<div className={bubble ? "flex items-center gap-1" : "contents"}>
			<CommandSourceContext.Provider value={selectable ? message.id : undefined}>
			<ArtifactLinkReport.Provider value={bubble ? reportArtifact : undefined}>
			{bubbleParts ? (
				// A long reply reads as several small bubbles, and a table as a bubble of its own.
				// One body still holds them all, so find and comments read it as one message.
				<div data-chat-message-body="" data-bubble-parts="" className="flex min-w-0 flex-1 flex-col gap-1">
					{bubbleParts.map((part, index) => {
						const lines = part.kind === "command" ? commandLines(part.text) : part.kind === "code" ? shortCodeLines(part.text) : [];
						const cards = lines.length > 0 ? lines : undefined;
						const isCode = part.kind === "command" || part.kind === "code";
						return (
						// Each part reads as a message of its own, so each carries its own Copy, shown on hover.
						// Keyed by where it starts: text streaming into the last part never moves an earlier one.
						// A part that appears while the reply is being written grows in; one read from history is just there.
						<div key={part.start} className={cn("group/part flex min-w-0 items-center gap-1 data-swiping:relative", bubble && bubblesEnter && "chat-reply-enter")} data-bubble-row="" data-swipe-reply="right">
							{cards ? (
								// The lines are not the markdown's own nodes, so a comment on one quotes the whole block.
								<div data-bubble-part={part.kind} data-excerpt-start={part.start} data-excerpt-end={part.start + part.text.length} data-bubble-side="bot" className={cn(REPLY_BUBBLE_CLASS, "flex min-w-0 flex-col gap-0.5")}>
									<ReplyCodeLines lines={cards} block={part.text} plain={part.kind !== "command"} start={part.start} reserveRun={settled} />
								</div>
							) : (
							<BubbleMenu text={isCode ? undefined : part.text}>
							<div
								data-bubble-part={part.kind}
								// A reply keeps the width its text takes as it arrives, streaming or done, so it
								// never changes shape when it finishes.
								data-bubble-streaming={renderingStreaming && index === bubbleParts.length - 1 ? "" : undefined}
								data-bubble-code={isCode ? "" : undefined}
								data-bubble-side="bot"
								// A table or code sits in a bubble like any text, so it reads as something the bot said.
								className={cn(REPLY_BUBBLE_CLASS, isCode && "min-w-0")}
							>
								<ChatMarkdown text={part.text} sourceOffset={part.start} streaming={renderingStreaming && index === bubbleParts.length - 1} />
							</div>
							</BubbleMenu>
							)}
							<BotReactionMarker message={message} start={part.start} />
							{copyReady ? (
								<div className="flex shrink-0 items-center opacity-0 has-[[data-state=open]]:opacity-100 transition-opacity duration-normal ease-out focus-within:opacity-100 group-hover/part:opacity-100 motion-reduce:transition-none" data-bubble-copy="">
									{botAction && !renderingStreaming ? (
										<>
											<BotMessageActions message={message} text={part.text} start={part.start} />
											<BubbleMoreMenu text={cards ? cards.join("\n") : part.text}>
												<MessageTimestamp createdAt={message.createdAt} timeOnly />
											</BubbleMoreMenu>
										</>
									) : (
										<>
											<CopyButton text={cards ? cards.join("\n") : part.text} label={part.kind === "command" ? "Copy command" : "Copy message as markdown"} compact />
											<MessageTimestamp createdAt={message.createdAt} timeOnly />
										</>
									)}
								</div>
							) : null}
						</div>
					);})}
					<ReplyArtifactCards hrefs={artifactLinks} />
				</div>
			) : (
			<div data-chat-message-body="">
				<ChatMarkdown text={visibleText} streaming={renderingStreaming} />
			</div>
			)}
			</ArtifactLinkReport.Provider>
			</CommandSourceContext.Provider>
			</div>
			{offersReplies ? <QuickReplyStrip /> : null}
			{beforeActions ? <div className="mt-2.5">{beforeActions}</div> : null}
			{showActions ? (
				// One action row for the completed answer, not one after every prose
				// fragment the provider emitted while working. Copy and rollback stay
				// visible; only the wall-clock time reveals on hover.
				<TurnActions
					// Under a bubble the row keeps the gap the user's own row has under theirs.
					className={bubble ? "mt-2" : "mt-1"}
					retry={retryReady ? retry : undefined}
					copyText={rowCopy ? message.text : undefined}
					messageActions={rowBotActions ? (
						<>
							<BotReactionMarker message={message} start={0} />
							<div className="flex items-center opacity-0 focus-within:opacity-100 group-hover/message:opacity-100">
								<BotMessageActions message={message} text={message.text} start={0} />
							</div>
						</>
					) : undefined}
					onRollback={rollbackReady ? onRollback : undefined}
					rollbackDisabled={rollbackDisabled}
					// A bubble's time is beside its Copy, so the row does not repeat it.
					timestamp={bubble && copyReady ? undefined : message.createdAt}
				/>
			) : null}
		</div>
	);
});

interface LiveStepParts {
	verb: string;
	site?: string;
	target?: string;
	targetTitle?: string;
	extraCount?: number;
	icon?: StepIcon;
	fileChips?: StepTargetPart[];
}

/**
 * Structured verb + target chips for the live row, matching what the settled
 * row renders once the step moves up into the timeline.
 */
function liveStepParts(activity: ConversationActivity): LiveStepParts {
	if (activity.activityKind === "reasoning") return { verb: "Thinking" };
	if (activity.activityKind === "auto_review") return { verb: "Reviewing" };
	if (activity.activityKind === "mcp_tool") {
		const ao = aoToolView(activity);
		if (ao) return { verb: ao.label };
		const step = activityToolStep(activity);
		if (!step) {
			const display = formatMcpToolDisplay(activity);
			return {
				verb: display.label || "Using a tool",
				target: display.target,
				targetTitle: display.targetTitle,
				icon: display.iconKind === "edit" ? "write" : display.iconKind,
			};
		}
		return {
			verb: step[stepTense(activity, step)],
			site: step.site,
			target: step.target,
			targetTitle: step.targetTitle,
			extraCount: step.extraCount,
			icon: step.icon,
		};
	}
	const files = fileChangeFiles(activity);
	if (activity.activityKind === "file_change" && files.length === 1) {
		const file = files[0]!;
		const status = file.status ?? "modified";
		const tense = stepTense(activity);
		const name = fileBasename(file.path);
		return {
			verb: tense === "live" ? liveFileChangeVerb(status) : fileChangeVerb(status),
			target: name,
			targetTitle: file.path,
			icon: fileChangeIcon(status),
			fileChips: [{ kind: "file", path: file.path, text: name }],
		};
	}
	const { label, site, path, pathTitle, extraCount, icon } = splitSummary(activity);
	return { verb: label, site, target: path, targetTitle: pathTitle, extraCount, icon };
}

export function activityWorkingPhrase(activity: ConversationActivity) {
	const { icon, verb } = liveStepParts(activity);
	return workingPhrase({ kind: activity.activityKind, icon, verb }, undefined) ?? "working";
}

/**
 * What the live row says the agent is doing right now, in the words its own row
 * uses: "Reading" while the step is in progress, and "Read" for the moment a
 * finished one stays on the row before it moves up.
 */
export function liveTaskLabel(activity: ConversationActivity): string {
	const parts = liveStepParts(activity);
	return [
		parts.verb,
		parts.site,
		parts.target,
		parts.extraCount ? `+${parts.extraCount}` : undefined,
	].filter(Boolean).join(" ");
}

/**
 * A step still under way. Claude Code reports a tool call as pending and then done,
 * with nothing in between, so a pending step is in progress too: "Reading a.ts",
 * not "Read a.ts", and "Deleting build" while it waits for approval.
 */
export function stepInProgress(activity: ConversationActivity): boolean {
	return activity.status === "running" || activity.status === "pending";
}

/**
 * What the reader chose on the live row for a step, open or closed, by step id.
 * The step's own row starts from it once the step moves up from the live row, so
 * output the reader opened to follow stays open where it lands.
 */
export const LiveStepChoices = createContext<Map<string, boolean> | undefined>(undefined);
/** The activity a search match opened at: the folds that hold it open, and its row opens on its output. */
export const RevealedChatActivity = createContext<string | undefined>(undefined);

/**
 * Which form of a step's label to show. In progress reads in the present tense, and
 * so does a step that failed or stopped when its past tense would claim the result:
 * "Deleting build  failed", not "Deleted build  failed". "Ran tests  exit 1" is true
 * as it stands. `step` is absent for a file edit, whose past tense always claims it.
 */
function stepTense(activity: ConversationActivity, step?: CommandStep): "live" | "done" {
	if (stepInProgress(activity)) return "live";
	const unfinished = activity.status === "failed" || activity.status === "cancelled" || activity.status === "recovered";
	return unfinished && !(step && pastTenseHoldsOnFailure(step)) ? "live" : "done";
}

/**
 * A provider retry, split for display: the attempt count up front and the reason
 * behind it, so "Reconnecting… 4/5" reads as a state and the 401 as its detail.
 * Codex puts the whole error in the summary; Claude keeps the reason in `text`.
 */
export function reconnectCopy(activity: ConversationActivity): { label: string; detail?: string } {
	const summary = activity.summary.trim();
	const text = activity.detail?.text?.trim() || undefined;
	// Only a summary that is about reconnecting carries the attempt count; a count
	// elsewhere in some other error text is not one.
	const match = /^\W*(?:re-?connect|retry)/i.test(summary) ? /(\d+)\s*(?:\/|of)\s*(\d+)/.exec(summary) : null;
	if (!match) return { label: summary || "Reconnecting…", detail: text };
	const rest = summary.slice(match.index + match[0].length).replace(/^[\s.:,;—–-]+/, "").trim();
	return { label: `Reconnecting… ${match[1]}/${match[2]}`, detail: text ?? (rest || undefined) };
}

const LIVE_RECONNECT_CHIP =
	"inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-surface px-1.5 py-px text-xs tabular-nums text-muted-foreground";

/**
 * The live edge of a turn: the orb, what the agent is doing, and for how long.
 *
 * It sits at the end of the turn and follows the work down. It says only what the
 * reader cannot see for themselves: the orb is the liveness, the label the current
 * step (or the retry the provider is on), and one time beside it: the step's own
 * while a step runs, the turn's otherwise. No "Working for": when the turn settles
 * this row fades out where it is and "Worked for" opens at the top of the turn, with
 * the turn's total, so nothing appears to travel between the two.
 */
export function LiveResponseStatus({ entranceKey, startedAt, startupLabel, failed = false, task, step, call, planStep, stepStartedAt, blocked = false, compaction,
	typing, reconnect, startupPeek, children }: {
	/** Names this row across remounts (windowing), so its label's entrance plays once. */
	entranceKey?: string;
	startedAt?: string;
	/** Replaces the timer while the session is still being set up. */
	startupLabel?: string;
	failed?: boolean;
	/** What the agent is doing right now, named the way its activity row names it. */
	task?: string;
	/**
	 * The running step `task` names, when this row stands in for its own row. The
	 * row then opens onto the step's command and output, as that row would.
	 */
	step?: ConversationActivity;
	stepStartedAt?: string;
	/** The tool call a bot's row follows in a bubbles chat (useBotCall): under way, or just finished. */
	call?: ConversationActivity;
	/** The plan step under way, which a bot's row in a bubbles chat says in place of its phrase. */
	planStep?: string;
	/** The turn waits on the reader (a question or an approval); a bot's row says so. */
	blocked?: boolean;
	/**
	 * A compaction under way. The loader stays in front and the row says
	 * "Compacting conversation" with the compaction's own time in place of the
	 * task; the compaction's row joins the turn when it settles, and the loader
	 * carries on under it.
	 */
	compaction?: ConversationActivity;
	/** A visible reply is being written: all an Orchestrator V2 chat says of its background work. */
	typing?: boolean;
	/** The provider is retrying; the row says so in place of the task. */
	reconnect?: { label: string; detail?: string };
	/** Optional startup steps revealed when the reader clicks the single-line startup row. */
	startupPeek?: ReactNode;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const labelId = useId();
	const markOverride = useContext(LiveWorkingMarkOverride);
	const bubbles = useContext(BubbleReplies);
	const hideStartup = useContext(HideLiveStartup);
	// Setup and a provider retry still say so first; a compaction is the work.
	const compacting = Boolean(compaction && !startupLabel && !reconnect);
	// Per step: the row stays one line, even while the step prints, until the reader
	// opens it. The next step starts closed again.
	const [stepChoice, setStepChoice] = useState<{ id: string; open: boolean } | null>(null);
	const [startupPeekOpen, setStartupPeekOpen] = useState(false);
	const stepChoices = useContext(LiveStepChoices);
	const expandable = Boolean(step && !startupLabel && !reconnect && !compacting && liveStepHasDetail(step));
	const stepOpen = expandable && stepChoice?.id === step?.id && stepChoice!.open;
	const startupPeekable = Boolean(startupLabel && !failed && startupPeek);
	const showStartupPeek = startupPeekable && startupPeekOpen;
	// A finished step stays on the row for a moment before it moves up. It says what
	// it did ("Read a.ts"), and the shimmer that means "under way" stops.
	const stepSettled = Boolean(step && isLiveStepKind(step) && !stepInProgress(step));
	const started = useMemo(() => {
		const parsed = startedAt ? Date.parse(startedAt) : Date.now();
		return Number.isFinite(parsed) ? parsed : Date.now();
	}, [startedAt]);
	const labelStarted = Date.parse((compacting ? compaction?.createdAt : reconnect ? undefined : stepStartedAt) ?? "");
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, []);
	const elapsed = (from: number) => formatDuration(Math.max(0, now - from));
	const label = startupLabel ?? reconnect?.label ?? (compacting ? t("chat.compaction.running") : typing ? t("bots.working.typing") : task);
	const structuredStep = step && !startupLabel && !reconnect && !compacting ? liveStepParts(step) : undefined;
	const hasStructuredTarget = Boolean(structuredStep && (structuredStep.site || structuredStep.target || structuredStep.fileChips?.length));
	// The label is under way and shimmering (not the reconnect chip, not failed, not settled).
	const sweeping = !failed && !stepSettled && !(reconnect && !startupLabel) && typeof label === "string" && label !== "";
	// The provider re-saves its retry on every attempt, and the step label changes
	// with every tool call. Keyed by its text the label would remount, and replay its
	// entrance, each time; keyed by kind it updates in place and crossfades only when
	// the row changes what it is showing.
	const labelKind = startupLabel ? "startup" : reconnect ? "reconnect" : compacting ? "compaction" : typing || task ? "task" : undefined;
	// A row that mounts with its chat (a switch to a working session) shows the
	// label it opened with in place; any label after that fades in.
	const labelEnters = useChatEntrance(entranceKey ?? labelId);
	const quietLabelKind = useRef<string | null | undefined>(labelEnters ? null : labelKind);
	if (quietLabelKind.current !== null && quietLabelKind.current !== labelKind) quietLabelKind.current = null;
	const labelEntrance = quietLabelKind.current === null;
	// The mark takes the step rows' icon slot and gap (STEP_MARK_SLOT_CLASS), so the
	// dots sit on the step icons' left edge and the label starts where theirs do: a
	// step that moves up from here into its own row keeps both edges.
	const rowClass = "-mx-1 flex h-7 select-none items-center gap-2 px-1 py-0";
	// What a bot's working row says in a bubbles chat. It always has words ("Working on
	// it" with nothing more specific, as while its reply is written above) and stays one
	// line tall for the whole turn, following the tool call under way or just finished; while it
	// only waits (on something, or on the reader), the face rests.
	const said = startupLabel ?? (compacting ? t("chat.compaction.running") : typing ? t("bots.working.typing") : undefined);
	const callParts = call && !said && !blocked ? liveStepParts(call) : undefined;
	const callPhrase = call && callParts ? workingPhrase({ kind: call.activityKind, icon: callParts.icon, verb: callParts.verb }, task) : undefined;
	const heldWait = callPhrase === "waiting" && call && !stepInProgress(call);
	const stepPhrase = workingPhrase(step ? { kind: step.activityKind, icon: structuredStep?.icon, verb: structuredStep?.verb } : undefined, task);
	const phrase = said ? undefined : blocked ? "you" : (!heldWait && callPhrase) || (stepPhrase === "waiting" && stepSettled ? "thinking" : stepPhrase);
	// A bot's bubbles chat says what it is doing beside its face (the only place the face shows), and
	// nothing else. A failed start and a provider retry keep the row that explains them.
	if (bubbles && markOverride !== undefined && !failed && !(reconnect && !startupLabel)) {
		return (
			<div className="min-w-0" hidden={hideStartup === "all" || (hideStartup && Boolean(startupLabel))}>
				<BotWorkingBubble face={markOverride} label={said ?? (phrase !== "you" ? planStep?.trim() || undefined : undefined)} phrase={phrase} resting={typing || phrase === "you" || (phrase === "waiting" && !stepSettled)}
					time={compacting && Number.isFinite(labelStarted) ? elapsed(labelStarted) : undefined}
					immediate={Boolean(startupLabel) || compacting || phrase === "you"} enters={labelEnters && Boolean(entranceKey)} />
			</div>
		);
	}
	const row = (
		<>
			<span aria-hidden="true" className={markOverride && !failed ? "flex shrink-0 items-center" : STEP_MARK_SLOT_CLASS}>
				{failed ? <X className="size-icon-xs text-destructive" /> : markOverride ?? <LiveWorkingMark />}
			</span>
			<span
				id={labelId}
				role={failed ? "alert" : "status"}
				data-testid="live-working-label"
				className="flex min-w-0 items-center gap-2 text-control"
			>
				{/* Keyed by kind (and by step text during startup), so a new kind or
				    startup stage fades in cleanly while the live mark stays mounted. */}
				{label && labelKind ? (
					<span
						key={labelKind === "startup" ? `startup:${label}` : labelKind}
						className={cn(
							labelEntrance && "chat-live-label",
							hasStructuredTarget ? "flex min-w-0 items-center" : cn("min-w-0 truncate", sweeping && "chat-working-sweep-host"),
						)}
						data-testid="live-working-task"
					>
						{reconnect && !startupLabel ? (
							<span className={LIVE_RECONNECT_CHIP}>
								<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />
								<span className="truncate">{label}</span>
							</span>
						) : hasStructuredTarget && structuredStep ? (
							<span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
								<span className={cn("shrink-0 truncate", sweeping && "chat-working-sweep-host")}>
									<span className={cn(failed ? "text-destructive" : stepSettled ? "text-muted-foreground" : cn("chat-working-shimmer", sweeping && "chat-working-shimmer--swept"), !failed && stepSettled && expandable && "group-hover/live:text-foreground")}>
										{structuredStep.verb}
									</span>
									{sweeping ? <WorkingSweep text={structuredStep.verb} /> : null}
								</span>
								{" "}
								<StepTarget
									text={structuredStep.target}
									title={structuredStep.targetTitle}
									site={structuredStep.site}
									extraCount={structuredStep.extraCount}
									icon={structuredStep.icon}
									parts={structuredStep.fileChips ?? stepTargetParts(structuredStep.icon, structuredStep.target, structuredStep.targetTitle)}
									tooltip={false}
								/>
							</span>
						) : (
							<>
								<span className={cn(failed ? "text-destructive" : stepSettled ? "text-muted-foreground" : cn("chat-working-shimmer", sweeping && "chat-working-shimmer--swept"), !failed && stepSettled && expandable && "group-hover/live:text-foreground")}>
									{label}
								</span>
								{sweeping ? <WorkingSweep text={label} /> : null}
							</>
						)}
					</span>
				) : null}
				{/* One time, beside the label: the step's or the compaction's own while one
				    runs, the turn's otherwise ("Thinking · 31s"). "Waiting 6s · 10s": the dot
				    keeps the step's own numbers apart from its time. "Compacting conversation
				    1m" has no numbers of its own. */}
				{startupLabel ? null : (
					<>
						{label && labelKind && !compacting ? (
							<span aria-hidden="true" className="shrink-0 text-xs text-passive">
								·
							</span>
						) : null}
						<span className={cn("shrink-0 text-xs tabular-nums text-passive", expandable && "group-hover/live:text-foreground")} aria-live="off" data-testid="live-working-timer">
							{elapsed(Number.isFinite(labelStarted) ? labelStarted : started)}
						</span>
					</>
				)}
			</span>
			{expandable ? (
				<ChevronRight
					aria-hidden="true"
					className={cn(
						"size-icon-xs shrink-0 text-passive transition-transform group-hover/live:text-muted-foreground",
						stepOpen && "rotate-90",
					)}
				/>
			) : null}
		</>
	);
	return (
		<div className="min-w-0" hidden={hideStartup === "all" || (hideStartup && Boolean(startupLabel) && !failed)}>
			{/* The row is the same element whether or not it opens, so the loader's beat,
			    the label's entrance and the status region are not remounted each time a
			    step with details takes over from Thinking and hands back. When there is
			    something to open, the toggle lies over the whole row. */}
			<div className={cn(rowClass, "group/live relative")}>
				{row}
				{expandable && step ? (
					<Pressable
						onClick={() => {
							stepChoices?.set(step.id, !stepOpen);
							setStepChoice({ id: step.id, open: !stepOpen });
						}}
						aria-expanded={stepOpen}
						aria-labelledby={labelId}
						className="absolute inset-0"
						data-testid="live-working-row"
					/>
				) : startupPeekable ? (
					<Pressable
						onClick={() => setStartupPeekOpen((open) => !open)}
						aria-expanded={startupPeekOpen}
						aria-labelledby={labelId}
						className="absolute inset-0"
						data-testid="live-startup-row"
					/>
				) : null}
			</div>
			<AnimatePresence initial={false}>
				{stepOpen && step ? (
					<motion.div
						key="live-step-detail"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden rounded-lg"
					>
						<LiveStepDetail activity={step} />
					</motion.div>
				) : null}
			</AnimatePresence>
			{reconnect?.detail && !startupLabel ? (
				<p
					className="truncate pl-5 text-xs leading-5 text-muted-foreground"
					title={reconnect.detail}
					data-testid="live-turn-status"
				>
					{linkifiedProviderErrorText(reconnect.detail)}
				</p>
			) : null}
			<AnimatePresence initial={false}>
				{children ? (
					<motion.div
						key="startup-checklist"
						initial={false}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden"
					>
						{children}
					</motion.div>
				) : showStartupPeek ? (
					<motion.div
						key="startup-peek"
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden"
					>
						{startupPeek}
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

/**
 * Delivery state, stated rather than implied. `uncertain` is its own outcome:
 * the provider may have accepted the turn while AO lost the connection, and
 * pretending otherwise in either direction would be a lie.
 */
function DeliveryNote({ state }: { state: DeliveryState }) {
	const copy: Record<DeliveryState, string> = {
		queued: "Queued — will send when the agent is idle",
		held: "Sending when ready",
		sending: "Sending…",
		accepted: "Delivered",
		uncertain: "Delivery uncertain — not retried automatically",
		failed: "Not delivered",
	};
	return (
		<span
			className={cn(
				"text-caption leading-none",
				state === "uncertain" || state === "failed" ? "text-warning" : "text-muted-foreground",
			)}
		>
			{copy[state]}
		</span>
	);
}

/* -------------------------------------------------------------------------- */
/* activities                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One activity, routed to the renderer for its kind.
 *
 * The dispatch lives here rather than in the timeline because a run collapses
 * activities too, and both paths must agree about what an MCP call looks like. A
 * kind this build does not recognize still renders as a generic row — dropping it
 * would hide work the agent really did.
 */
export const ActivityRow = memo(function ActivityRow({
	activity,
	repeats,
}: {
	activity: ConversationActivity;
	/** Earlier calls with the same label, folded into this row. */
	repeats?: readonly ConversationActivity[];
}) {
	// A call already in the chat when it opened, or scrolled back into view, is
	// drawn in place; only a call that arrives fades in.
	const entering = useChatEntrance(`row:${activity.id}`, activity.sequence);
	const chatCloud = useChatArtifactFiles()?.cloud;
	const remoteHost = useChatRemoteHost();
	const renderSource = chatCloud?.orgId && !remoteHost ? "cloud" : "daemon";
	const toolActivity =
		activity.activityKind === "command" ||
		activity.activityKind === "file_change" ||
		activity.activityKind === "mcp_tool" ||
		activity.activityKind === "auto_review" ||
		activity.activityKind === "ao_action";
	// AO records pages as system rows; a page named by any other row is not
	// one this daemon serves. A cloud session's chat frames its control plane's
	// pages instead, and no other chat does.
	const renderRef = activity.activityKind === "system" ? readRenderRef(activity.detail, renderSource) : undefined;
	const mediaRef = activity.activityKind === "system" ? readMediaRef(activity.detail) : undefined;
	const artifactRef = activity.activityKind === "system" ? readArtifactRef(activity.detail) : undefined;
	const bubble = useContext(BubbleReplies);
	const timeStamped = useTimeStamped(activity.id) && bubble;

	let content: ReactNode;
	if (activity.activityKind === "mcp_tool") content = <McpToolRow activity={activity} />;
	else if (activity.activityKind === "auto_review") content = <AutoReviewRow activity={activity} />;
	else if (activity.activityKind === "reasoning") content = <ReasoningBlock activity={activity} />;
	else if (activity.activityKind === "error") content = <ErrorActivityRow activity={activity} />;
	// A worker the daemon recorded starting reads as it does under a reply: its row, not the record's details.
	else if (activity.activityKind === "ao_action") content = spawnedWorker(activity) ? <SpawnedStepRow activity={activity} /> : <AOActionRow activity={activity} />;
	// The model picker already names the model that answered.
	else if (isModelReroute(activity)) return null;
	else if (activity.detail?.event === "auth.reauth_required") content = <ReauthRow activity={activity} />;
	else if (activity.detail?.event === "workspace.script.run" && activity.detail.scriptRun) content = <ScriptRunPanel collapsible run={activity.detail.scriptRun} />;
	else if (activity.detail?.event === "workspace.setup") content = <ProjectSetupRow activity={activity} />;
	else if (activity.detail?.event === "account.switched") content = <AccountSwitchedRow accountId={activity.detail.accountId} />;
	else if (activity.detail?.event === "account.limit_handoff") content = <AccountHandoffRow accountId={activity.detail.accountId} retry={activity.detail.retry} />;
	else if (activity.detail?.event === "bot_reply" && activity.detail.botReply) content = (
		<BotReplyRow reply={activity.detail.botReply} createdAt={activity.createdAt} />
	);
	else if (activity.detail?.event === "slack_sent" && activity.detail.slackSent) content = <SlackSentRow sent={activity.detail.slackSent} />;
	else if (activity.detail?.event === SLACK_NEEDED_EVENT) content = <SlackNeededRow />;
	else if (activity.detail?.event === "orchestrator_message" && activity.detail.orchestratorMessage) content = <OrchestratorMessageRow activity={activity} message={activity.detail.orchestratorMessage} />;
	else if (renderRef || mediaRef || artifactRef) content = (
		<div className="min-w-0" data-chat-activity-id={activity.id}>
			{timeStamped ? <MessageTimeStamp createdAt={activity.createdAt} /> : null}
			{renderRef ? <RenderFrame render={renderRef} /> : mediaRef ? <InlineMedia media={mediaRef} /> : <ReportedArtifactRow artifact={artifactRef!} />}
		</div>
	);
	else content = <GenericActivityRow activity={activity} repeats={repeats} />;

	if (!toolActivity) return content;
	return (
		<ActivityTransition value={`${activity.revision}:${activity.summary}:${activity.status}`} enter={entering}>
			{content}
		</ActivityTransition>
	);
}, (prev, next) => {
	if (prev.activity !== next.activity) return false;
	if (prev.repeats === next.repeats) return true;
	if (!prev.repeats || !next.repeats || prev.repeats.length !== next.repeats.length) return false;
	for (let i = 0; i < prev.repeats.length; i++) {
		if (prev.repeats[i] !== next.repeats[i]) return false;
	}
	return true;
});

export function ActivityTransition({
	value,
	children,
	inline = false,
	enter = true,
}: {
	value: string;
	children: ReactNode;
	inline?: boolean;
	/** Fades in on mount. Off for content that was already on screen (see chat-entrance.ts). */
	enter?: boolean;
}) {
	const reducedMotion = useReducedMotion();
	const previousValue = useRef(value);
	const [settling, setSettling] = useState(false);

	useEffect(() => {
		if (previousValue.current === value) return;
		previousValue.current = value;
		// A change made while the window is hidden would dip on the reader's return.
		if (pageHidden()) return;
		setSettling(true);
	}, [value]);

	const MotionElement = inline ? motion.span : motion.div;
	return (
		<MotionElement
			initial={reducedMotion || !enter ? false : { opacity: 0 }}
			animate={
				reducedMotion || !settling
					? { opacity: 1 }
					: { opacity: 0.72 }
			}
			transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
			onAnimationComplete={() => setSettling(false)}
		>
			{children}
		</MotionElement>
	);
}

/** A recorded spawn among a turn's steps: the worker's row, with its own arrow only where no thread curves into it. */
function SpawnedStepRow({ activity }: { activity: ConversationActivity }) {
	const insideRail = useContext(InsideActivityRail);
	const spawn = spawnedWorker(activity);
	return spawn ? <SpawnedAgentRow as="div" spawn={spawn} arrow={!insideRail} /> : null;
}

function AOActionRow({ activity }: { activity: ConversationActivity }) {
	const { t } = useTranslation();
	const descriptor = describeConversationActivity(activity);
	const details = actionDetails(activity);
	const label = descriptor?.label ?? activity.summary;
	const href = descriptor?.href;
	const workerHref = href && isSessionLink(href) ? href : undefined;
	const pullRequestHref = href && !workerHref ? href : undefined;
	const pullRequest = details.pullRequest;
	// "Terminated an agent" in that agent's own chat says all there is.
	const bare = activity.detail?.action === "session.terminated" && activity.status === "completed" && !workerHref;
	const namesWorker = Boolean(details.worker || workerHref);
	const threaded = !bare && Boolean(namesWorker || pullRequest || details.notes.length > 0);
	const running = descriptor?.state === "running";
	const action = activity.detail?.action;
	const ActionIcon = action === "session.restored" ? RotateCw : action === "pull_request.claimed" ? Hand : CircleDot;
	return (
		<div className="flex min-w-0 max-w-full flex-col">
			<div data-thread-parent={threaded ? "" : undefined} className="flex min-h-7 min-w-0 items-center gap-2 py-0.5 pr-1">
				{running ? (
					<>
						<SpinningIcon aria-hidden="true" className="size-icon-sm shrink-0 animate-spin text-passive" icon={Loader2} />
						<span className="sr-only">{t("chat.action.status.running")}</span>
					</>
				) : (
					<ActionIcon aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
				)}
				<span className="min-w-0 truncate text-control font-normal text-muted-foreground">{label}</span>
				{descriptor?.state === "failed" ? (
					<span className="shrink-0 text-xs text-muted-foreground">{t("chat.action.status.failed")}</span>
				) : null}
				{descriptor?.state === "cancelled" ? (
					<span className="shrink-0 text-xs text-passive">{t("chat.action.status.cancelled")}</span>
				) : null}
			</div>
			{threaded ? (
				<ActivityRail className="chat-tree activity-action-thread flex flex-col">
					{namesWorker ? (
						<ActionWorkerRow
							sessionId={activity.detail?.targetSessionId}
							name={details.worker}
							harness={activity.detail?.harness}
							href={workerHref}
						/>
					) : null}
					{pullRequest ? (
						<div className="flex min-h-7 min-w-0 items-center gap-2 text-control text-muted-foreground">
							{pullRequestHref && pullRequest.number ? (
								<SessionLabelLink href={pullRequestHref} labelText={`#${pullRequest.number}`}>#{pullRequest.number}</SessionLabelLink>
							) : (
								<>
									{pullRequest.number ? <span className="shrink-0 font-medium text-foreground tabular-nums">#{pullRequest.number}</span> : null}
									{pullRequest.title ? <span className="min-w-0 truncate">{pullRequest.title}</span> : null}
								</>
							)}
						</div>
					) : null}
					{details.notes.map((note, index) => (
						<div key={index} className="flex min-h-7 min-w-0 items-center py-1 text-xs text-muted-foreground"><span className="min-w-0 break-words">{note}</span></div>
					))}
				</ActivityRail>
			) : null}
		</div>
	);
}

/**
 * A collapsed activity row: icon, label, target, state. Expands to its payload.
 *
 * A `running` activity with no completion is a real terminal state here, not a
 * spinner that hangs forever — a provider can start a command and supersede it.
 */
/** True under a thread or a step's own line: a spawned worker's row then draws no arrow of its own. */
const InsideActivityRail = createContext(false);

/**
 * The thread a row's children hang from: a run's steps, or an edit's files. The line
 * drops from the row's icon and curves into each child, ending at the last one
 * (`.activity-thread` in styles.css). One rule for every level, so nesting reads the same.
 */
export function ActivityRail({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<InsideActivityRail.Provider value={true}>
			<div data-activity-rail="" className={cn("activity-thread", className)}>
				{children}
			</div>
		</InsideActivityRail.Provider>
	);
}

/** The row marks itself `data-step-open` so styles.css starts this line under its icon without `:has()`. */
function ActivityStepBody({ children, list = false, className }: {
	children: ReactNode;
	/** A list of its own (an edit's files): it hangs on a thread of its own. */
	list?: boolean;
	className?: string;
}) {
	if (list) return <ActivityRail>{children}</ActivityRail>;
	return (
		<InsideActivityRail.Provider value={true}>
			<div data-activity-rail="" className={cn("activity-step-line", className)}>
				{children}
			</div>
		</InsideActivityRail.Provider>
	);
}

/** Where an opened step's line turns into a box (`.activity-step-branch` in styles.css). `plain`: the box has no header. */
function StepBranch({ children, plain = false, className }: { children: ReactNode; plain?: boolean; className?: string }) {
	return (
		<div data-step-branch={plain ? "plain" : ""} className={cn("activity-step-branch min-w-0", className)}>
			{children}
		</div>
	);
}

/** A box in an opened step's details, with the step's line turning into it. */
function StepBox({ plain, className, ...rest }: HTMLAttributes<HTMLDivElement> & { plain?: boolean }) {
	return (
		<StepBranch plain={plain}>
			<div {...rest} className={cn(CHAT_BOX_CLASS, "my-0", className)} />
		</StepBranch>
	);
}

function GenericActivityRow({
	activity,
	repeats = [],
}: {
	activity: ConversationActivity;
	repeats?: readonly ConversationActivity[];
}) {
	// Closed until the reader opens it, and their choice sticks: auto-collapsing a log
	// someone is reading is worse than leaving a finished row open. That goes for a
	// choice made on the live row too, which the row starts from when the step moves
	// up from there.
	const stepChoices = useContext(LiveStepChoices);
	// A folded row of repeated commands opens for a reveal of any call in it.
	const revealedId = useContext(RevealedChatActivity);
	const revealed = revealedId !== undefined
		&& (revealedId === activity.id || repeats.some((each) => each.id === revealedId));
	// A spawn that failed starts open: why it failed is the whole point of the row.
	const [open, setOpen] = useState(() => stepChoices?.get(activity.id) ?? (revealed || isSpawnFailure(activity)));
	useEffect(() => {
		if (revealed) setOpen(true);
	}, [revealed]);
	const toggle = (next: boolean) => {
		setOpen(next);
		// Kept current, so a later remount starts from the reader's latest choice.
		if (stepChoices?.has(activity.id)) stepChoices.set(activity.id, next);
	};
	const reducedMotion = useReducedMotion();
	const Icon = activityIcon[activity.activityKind] ?? SquareTerminal;
	const files = fileChangeFiles(activity);
	const { label, site, path, pathTitle, extraCount, icon: stepIconName } = splitSummary(activity);
	// Folded calls can differ: the row opens when any of them has something to show.
	const hasBody = [activity, ...repeats].some((each) => genericActivityHasBody(each));
	const StepMark = stepIcon[stepIconName ?? "run"];
	// Commands and file edits share the explore-style summary line: a small mark for
	// what the step did, muted label, compact chip target, always-visible chevron.
	// Everything else keeps the denser bordered activity row.
	const compactSummary =
		activity.activityKind === "command" || activity.activityKind === "file_change";
	// A provider retry ("Reconnecting… 4/5") is a note on the turn, not a row in a
	// list: no rule above it and no inset, so it lines up with the turn's text.
	const notice = activity.activityKind === "system" && activity.detail?.event === "provider.failure";
	// Only a retry with an attempt count splits; other provider notes keep their summary
	// whole, and their reason stays behind the disclosure like any other row's.
	const retry = notice ? reconnectCopy(activity) : undefined;
	const noticeLabel = retry?.label.startsWith("Reconnecting…") ? retry.label : undefined;
	const noticeDetail = noticeLabel ? retry?.detail : undefined;
	const singleEdit = activity.activityKind === "file_change" && files.length === 1 ? files[0] : undefined;
	// An edit of several files opens onto them hung on a thread from its row. Folded
	// repeats keep each call's list in its own body, so they draw the plain step line.
	const threadedFiles = activity.activityKind === "file_change" && files.length > 1 && repeats.length === 0;

	return (
		<div
			data-chat-activity-id={activity.id}
			className={cn(
				"min-w-0 max-w-full",
				compactSummary
					? "flex flex-col"
					: notice
						? "group/activity"
						: "group/activity border-t border-border first:border-t-0",
			)}
			// Where this row's icon is centred, for the line its opened details hang on: the
			// bordered row's icon sits after 11px of padding (11 + 15 / 2), a compact one at 7px.
			style={{ "--step-icon-x": compactSummary || notice ? "7px" : "18.5px" } as CSSProperties}
		>
			<Pressable
				onClick={() => toggle(!open)}
				disabled={!hasBody}
				aria-expanded={hasBody ? open : undefined}
				data-thread-parent={open && threadedFiles ? "" : undefined}
				data-step-open={open && hasBody && !threadedFiles ? "" : undefined}
				className={cn(
					compactSummary
						? ACTIVITY_SUMMARY_BUTTON_CLASS
						: notice
							? "flex min-h-7 w-full min-w-0 select-none items-center gap-2 py-1 text-left text-xs"
							: "flex min-h-[35px] w-full min-w-0 select-none items-center gap-[9px] px-[11px] py-2 text-left text-xs",
					"activity-row-toggle",
					hasBody && !compactSummary && "hover:text-foreground",
					!hasBody && "cursor-default",
				)}
			>
				{compactSummary ? (
					<StepMark aria-hidden="true" className="activity-row-icon size-icon-sm shrink-0 text-passive" />
				) : (
					<Icon
						aria-hidden="true"
						className="activity-row-icon w-[15px] shrink-0 text-center text-passive"
						size={14}
					/>
				)}
				{/* A compact row's label and its state ("exit 1", "failed") share alignment cleanly. */}
				<span className={compactSummary ? "flex min-w-0 items-center gap-2" : "contents"}>
				{singleEdit ? (
					<span className="flex min-w-0 items-center gap-1.5 text-control font-normal">
						<span className="activity-row-label shrink-0 text-muted-foreground">
							{stepTense(activity) === "live"
								? liveFileChangeVerb(singleEdit.status ?? "modified")
								: fileChangeVerb(singleEdit.status ?? "modified")}
						</span>
						<FileLocationLabel path={singleEdit.path} oldPath={singleEdit.oldPath} chip />
						{singleEdit.additions > 0 ? (
							<span className="shrink-0 font-mono text-xs tabular-nums text-success">
								+{singleEdit.additions}
						</span>
						) : null}
						{singleEdit.deletions > 0 ? (
							<span className="shrink-0 font-mono text-xs tabular-nums text-destructive">
								&minus;{singleEdit.deletions}
							</span>
						) : null}
					</span>
				) : compactSummary && (site || path) ? (
					// Verb and target sit together as one compact step line: muted verb + neutral chip(s).
					// The space keeps the accessible name "Read README.md" rather than "ReadREADME.md".
					<span className="flex min-w-0 items-center gap-1.5 text-control font-normal">
						<strong className="activity-row-label shrink-0 text-control font-normal text-muted-foreground group-hover/activity:text-foreground">
							<ActivityTitle text={label} />
						</strong>
						{" "}
						<StepTarget
							text={path}
							title={pathTitle}
							site={site}
							extraCount={extraCount}
							icon={stepIconName}
							parts={stepTargetParts(stepIconName, path, pathTitle)}
						/>
					</span>
				) : (
					// A provider that titles a command with the command line itself (agy and
					// other ACP agents) puts the whole line here, so the label truncates and
					// the line stays one hover away. A step label shown whole gets no tooltip.
					<strong
						className={cn(
							"min-w-0 truncate",
							compactSummary
								? "activity-row-label text-control font-normal text-muted-foreground group-hover/activity:text-foreground"
								: "font-medium",
							!compactSummary &&
								(notice
									? "font-normal text-muted-foreground"
									: "text-foreground"),
						)}
						title={compactSummary ? undefined : noticeLabel ?? label}
						onPointerEnter={compactSummary ? (event) => {
							const node = event.currentTarget;
							node.title = node.scrollWidth > node.clientWidth ? label : "";
						} : undefined}
					>
						<ActivityTitle text={noticeLabel ?? label} />
					</strong>
				)}
				{noticeDetail ? (
					<span className="min-w-0 flex-1 truncate text-xs text-passive">
						{noticeDetail}
					</span>
				) : path && !singleEdit && !compactSummary ? (
					<span
						className="min-w-0 flex-1 truncate font-mono text-caption text-muted-foreground group-hover/activity:text-foreground"
					>
						{path}
					</span>
				) : compactSummary ? null : (
					<span className="flex-1" />
				)}
				<ActivityState
					activity={activity}
					open={open}
					hasBody={hasBody}
					inlineFileStats={Boolean(singleEdit)}
					showDisclosure={!compactSummary}
				/>
				</span>
				{compactSummary && hasBody ? (
					<ChevronRight
						aria-hidden="true"
						className={cn(
							"size-icon-xs shrink-0 text-passive transition-transform group-hover/run:text-muted-foreground",
							open && "rotate-90",
						)}
					/>
				) : null}
			</Pressable>

			<AnimatePresence initial={false}>
				{open && hasBody ? (
					<motion.div
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden rounded-lg"
					>
						<ActivityStepBody list={threadedFiles}>
							{repeats.length > 0 ? (
								<div data-step-repeats="" className="flex flex-col gap-1">
									{/* The row itself is the last call's target; each earlier call's
									    output is its own, so a reveal finds and marks that call. */}
									{repeats.map((each) => (
										<div key={each.id} className="min-w-0" data-chat-activity-id={each.id}>
											<GenericActivityBody activity={each} />
										</div>
									))}
									<GenericActivityBody activity={activity} />
								</div>
							) : (
								<GenericActivityBody activity={activity} filesThreaded={threadedFiles} />
							)}
						</ActivityStepBody>
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

/**
 * Raw web-search query for a command-kind web search activity whose inline
 * chips cleaned or shortened the query, so the full query stays reachable on expand.
 */
function expandedSearchQuery(activity: ConversationActivity): string | undefined {
	if (activity.activityKind !== "command" || ranCommand(activity.detail)) return undefined;
	const step = activityCommandStep(activity);
	if (step.icon !== "web") return undefined;
	const fullQuery = activity.detail?.query?.trim() || step.targetTitle;
	if (!fullQuery) return undefined;
	return step.site || fullQuery !== step.target || fullQuery.length > 48 ? fullQuery : undefined;
}

/**
 * Whether a command or file-edit step has anything to open onto. A single edit
 * with no patch has nothing: the header already named the file. Multi-file edits
 * open onto a list, and a lone patch onto the diff itself.
 */
function genericActivityHasBody(activity: ConversationActivity): boolean {
	const detail = activity.detail;
	const files = fileChangeFiles(activity);
	const isFileChange = activity.activityKind === "file_change";
	const hasFileBody =
		files.length > 1 || (files.length === 1 && Boolean(fileChangePatch(files[0])));
	return Boolean(
		isSpawnFailure(activity) ||
		detail?.command ||
		ranCommand(detail) ||
		summaryCommand(activity) ||
		expandedSearchQuery(activity) ||
		(!isFileChange && (detail?.output || detail?.reason || detail?.text || detail?.terminalInput)) || hasFileBody,
	);
}

/**
 * A command a provider gave only as its backticked title (Claude Code), with no
 * command line in the detail. Prose titles never yield one.
 */
function summaryCommand(activity: ConversationActivity): string | undefined {
	return summaryShellCommand(activity);
}

/** What a step's row opens onto: the command and its output, a patch, or a file list. */
function GenericActivityBody({ activity, filesThreaded = false }: {
	activity: ConversationActivity;
	/** The row hangs an edit's several files on its thread, so the body is just their list. */
	filesThreaded?: boolean;
}) {
	const detail = activity.detail;
	const files = fileChangeFiles(activity);
	const isFileChange = activity.activityKind === "file_change";
	if (isSpawnFailure(activity)) {
		// The daemon's reason, in its words, under the step it explains.
		return <p className="pb-1 pl-5 text-xs leading-relaxed text-muted-foreground">{detail?.error}</p>;
	}
	if (
		activity.activityKind === "command" &&
		(detail?.command || ranCommand(detail) || detail?.output || detail?.terminalInput || summaryCommand(activity))
	) {
		const read = commandFileRead(activity);
		if (read) {
			return (
				<StepBranch className="my-1">
					<FileReadCard path={read.path} label={read.label} file={read.file} />
				</StepBranch>
			);
		}
		return <CommandExploreBody activity={activity} showCommand={true} />;
	}
	const searchQuery = expandedSearchQuery(activity);
	if (searchQuery) {
		return (
			<div className="mt-1 flex min-w-0 flex-col gap-1.5">
				<StepBox>
					<ChatBoxHeader label="Query" copyText={searchQuery} copyLabel="Copy query" />
					<pre data-no-swipe-nav="" className="scrollbar-none m-0 overflow-x-auto whitespace-pre-wrap break-words px-3 pt-1 pb-3 font-mono text-xs leading-normal text-foreground">
						{searchQuery}
					</pre>
				</StepBox>
			</div>
		);
	}
	// Several edited files: their own list, hung on the row's thread by the caller.
	if (filesThreaded && isFileChange && files.length > 1) return <FileChangeList files={files} cwd={detail?.cwd} />;
	// One edited file: open straight onto its card, which names the file. Listing the
	// same name again under "Edited name" is noise.
	if (isFileChange && files.length === 1 && fileChangePatch(files[0])) {
		return (
			<StepBranch className="my-1">
				<FileChangePatchCard file={files[0]!} hints={{ cwd: detail?.cwd, summary: activity.summary }} />
			</StepBranch>
		);
	}
	return (
		<div className="flex flex-col gap-1.5 pb-1 pt-0.5">
			{/* Files this step names that are not threaded from its row: a folded run of
			    edits, or a step that carries files beside its own details. */}
			{!isFileChange && files.length === 1 && fileChangePatch(files[0]) ? (
				<StepBranch className="my-1">
					<FileChangePatchCard file={files[0]!} hints={{ cwd: detail?.cwd, summary: activity.summary }} />
				</StepBranch>
			) : null}
			{files.length > 1 ? <FileChangeList files={files} cwd={detail?.cwd} /> : null}
			{!isFileChange && detail?.command ? (
				// Said explicitly rather than implied by the label: "Ran command"
				// alone never tells the reader what ran, and the collapsed row
				// deliberately keeps only the category.
				<StepBox>
					<ChatBoxHeader label="Command" copyText={ranCommand(detail) ?? detail.command} copyLabel="Copy command" />
					<pre data-no-swipe-nav="" className="scrollbar-none m-0 overflow-x-auto px-3 pt-1 pb-3 font-mono text-xs leading-normal text-foreground">
						{ranCommand(detail) ?? detail.command}
					</pre>
				</StepBox>
			) : null}
			{!isFileChange && (detail?.reason || detail?.text) ? (
				<div className="px-1" style={{ "--chat-readable-font-size": "var(--text-caption)" } as CSSProperties}>
					<ChatMarkdown text={detail.reason ?? detail.text ?? ""} muted className="whitespace-pre-wrap text-caption leading-relaxed" />
				</div>
			) : null}
			{!isFileChange && detail?.terminalInput ? (
				<StepBox plain className="px-3 py-2">
					<TerminalInput
						text={detail.terminalInput}
						truncated={detail.terminalInputTruncated}
					/>
				</StepBox>
			) : null}
			{!isFileChange && detail?.output ? <CommandOutput activity={activity} /> : null}
		</div>
	);
}

type FileRead = { path: string; label: string; file: NonNullable<ReturnType<typeof readFileLines>> };

/**
 * Parsed once per activity. The live turn re-renders about once a second, and a new
 * `file` each time would re-run the card's highlight over the whole read. An activity
 * is replaced, not mutated, when it changes, so its identity is the cache key.
 */
function cachedRead(read: (activity: ConversationActivity) => FileRead | undefined) {
	const cache = new WeakMap<ConversationActivity, FileRead | null>();
	return (activity: ConversationActivity): FileRead | undefined => {
		let hit = cache.get(activity);
		if (hit === undefined) {
			hit = read(activity) ?? null;
			cache.set(activity, hit);
		}
		return hit ?? undefined;
	};
}

/**
 * A finished command that printed one file and nothing else (`cat`, `cat -n`, `nl -ba`,
 * `head`, `sed -n 'A,Bp'`), as that file. Anything with a pipe, a redirect, a
 * second command or a cut output keeps the command card: its output is not the file.
 * A page's head-and-tail cut (outputBytes) reads the file from content when the row has it.
 */
const commandFileRead = cachedRead((activity) => {
	const detail = activity.detail;
	if (activity.status !== "completed" || typeof detail?.output !== "string") return undefined;
	// Only an exit the harness reported as clean: one that reports none may have
	// failed, and its error message must not read as the file.
	if (detail.exitCode !== 0 || detail.outputTruncated || detail.outputMayBePartial || detail.terminalInput) return undefined;
	const output = detail.outputBytes === undefined ? detail.output : toolContentText(detail.content);
	const command = ranCommand(detail);
	if (!command) return undefined;
	if (/[|;&<>$`\n]/.test(command)) return undefined;
	const words = command.split(/\s+/).map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
	const [binary, ...args] = words;
	const file = args.at(-1);
	// A quoted name with a space in it split above; it is not this word. A glob or a
	// brace (`src/*.ts`, `a.{ts,js}`) may name several files.
	if (!file || file.startsWith("-") || /['"*?[\]{}]/.test(file)) return undefined;
	const flags = args.slice(0, -1).join(" ");
	let start: number | undefined;
	// Only `cat -n` and `nl -ba` number their own lines; a plain copy's leading numbers are its text.
	let numbered = false;
	// How many lines a range asked for (`head -N`, `sed -n 'A,Bp'`), to check its numbers by.
	let expected: number | undefined;
	// A plain `cat` stays unnumbered: the harness trims an output's leading blank
	// lines, so counting from 1 would number every line after them wrong.
	if (binary === "cat" && (flags === "" || flags === "-n")) numbered = flags === "-n";
	// `nl -ba` numbers every line, so its numbers are the file's. A bare `nl` skips blank
	// lines, so its numbers are not: it keeps the Shell card.
	else if (binary === "nl" && /^(?:-ba|-b a)$/.test(flags)) numbered = true;
	else if (binary === "head" && /^(?:|-\d+|-n ?\d+)$/.test(flags)) {
		start = 1;
		expected = Number(/\d+/.exec(flags)?.[0] ?? 10);
	} else if (binary === "sed") {
		const range = /^-n (\d+)(?:,(\d+))?p$/.exec(flags);
		if (!range) return undefined;
		start = Number(range[1]);
		const end = range[2] === undefined ? start : Number(range[2]);
		expected = end >= start ? end - start + 1 : 1;
	} else return undefined;
	let lines = readFileLines(output, { numbered, start });
	if (!lines) return undefined;
	// Numbered output is the file only when every row carries the next number. `nl -ba`
	// restarts at a `\:\:` section delimiter (and drops that line), so a gap or a restart
	// keeps the Shell card.
	if (numbered && !lines.lines.every((line, index) => line.no !== undefined && (index === 0 || line.no === lines!.lines[index - 1]!.no! + 1))) return undefined;
	// A harness trims the blank lines an output starts and ends with, so a range that
	// came back short may have lost its first lines, and counting from its start would
	// number every line after them wrong. Without all its lines, it shows unnumbered.
	if (expected !== undefined && lines.lines.length !== expected) lines = readFileLines(output);
	if (!lines) return undefined;
	return { path: file, label: fileCardPath(file, { cwd: detail.cwd }), file: lines };
});

/** Claude Code's Read tool, finished: the lines it returned, as the file. */
const toolFileRead = cachedRead((activity) => {
	const detail = activity.detail;
	if (activity.status !== "completed" || !detail || detail.error || detail.success === false) return undefined;
	// More than Orchestrator stores is not the whole file; a page's head-and-tail cut reads content below.
	if (detail.outputTruncated) return undefined;
	const claudeRead = detail.providerToolName === "Read";
	// Another ACP agent names no tool; its read says so by kind.
	const agentRead = !detail.providerToolName && detail.toolKind === "read";
	if (!claudeRead && !agentRead) return undefined;
	// Hermes's input arrives as `arguments`.
	const args = mcpToolArguments(activity);
	const input = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	const locations = (detail as { locations?: unknown }).locations;
	// One card is one file: a read that names several paths keeps its own card.
	if (Array.isArray(input.paths) || (Array.isArray(locations) && locations.length > 1)) return undefined;
	const located = Array.isArray(locations) ? (locations[0] as { path?: unknown } | undefined)?.path : undefined;
	const path = [input.file_path, input.path, input.filePath, input.absolute_path, input.absolutePath, input.Path, located].find((value): value is string => typeof value === "string" && value !== "");
	if (!path) return undefined;
	// An image read keeps its card: there is no text to show.
	if (Array.isArray(detail.content) && JSON.stringify(detail.content).includes('"type":"image"')) return undefined;
	let raw = typeof detail.output === "string" && detail.output && detail.outputBytes === undefined ? detail.output : normalizeToolCode(toolContentText(detail.content));
	// Claude Code appends its own notes to a read, on unnumbered lines after the file's;
	// they are not the file. A reminder on a numbered line is the file's own text and stays.
	if (claudeRead) raw = raw.replace(/^[ \t]*<system-reminder>[\s\S]*?<\/system-reminder>/gm, "");
	// OpenCode wraps a read in <file>…</file> with a closing note after it. Only that
	// outer envelope is taken off, up to its last closing tag: a `</file>` inside the
	// file is text.
	const envelope = agentRead && raw.startsWith("<file>\n") && raw.lastIndexOf("</file>") > 0;
	if (envelope) raw = raw.slice("<file>\n".length, raw.lastIndexOf("</file>")).replace(/\n$/, "");
	// Claude's Read (`N→`) and OpenCode's envelope (`0000N| `) number their lines; any
	// other agent's read is the file as it is, so a TSV's leading numbers stay.
	const lines = readFileLines(raw, { numbered: claudeRead || envelope });
	if (!lines) return undefined;
	// Claude's Read numbers every line it returns; anything else from it (a notice) keeps its card.
	if (claudeRead && lines.lines.every((line) => line.no === undefined)) return undefined;
	return { path, label: fileCardPath(path, { cwd: detail.cwd, summary: activity.summary }), file: lines };
});

/**
 * The running step the live row names in place of its own row: a command, a file
 * edit, or a tool call. Other kinds keep their row.
 */
export function isLiveStepKind(activity: ConversationActivity): boolean {
	// AO's own tools answer the agent, so their row opens only onto what a reader can
	// use. The live row would open onto the raw answer.
	if (aoToolView(activity)) return false;
	return (
		activity.activityKind === "command" ||
		activity.activityKind === "file_change" ||
		activity.activityKind === "mcp_tool"
	);
}

/** Whether the step on the live row has details to open: command, output, patch, or payload. */
function liveStepHasDetail(activity: ConversationActivity): boolean {
	if (activity.activityKind === "mcp_tool") return mcpToolHasBody(activity);
	return isLiveStepKind(activity) && genericActivityHasBody(activity);
}

/** The step's details, opened from the live row. */
const LiveStepDetail = memo(function LiveStepDetail({ activity }: { activity: ConversationActivity }) {
	return activity.activityKind === "mcp_tool" ? <McpToolBody activity={activity} /> : <GenericActivityBody activity={activity} />;
});

/**
 * Expanded command body: the command as one `$` line,
 * then what it printed in a "Shell" card that copies its output. A long or
 * multi-line command stays one line and ends in an ellipsis; its title holds the
 * whole of it.
 */
function CommandExploreBody({ activity, showCommand = true }: { activity: ConversationActivity; showCommand?: boolean }) {
	const detail = activity.detail;
	const command = ranCommand(detail) ?? summaryCommand(activity);
	const reason = (detail?.reason ?? detail?.text)?.trim();
	const binary = command ? commandBinaryLabel(command) : undefined;
	const showPrompt = Boolean(reason && reason !== command);
	const hasShell = Boolean(detail?.output || detail?.terminalInput);
	const outputState = useCommandOutput(activity);

	return (
		<div className="mt-1 flex min-w-0 flex-col gap-1.5">
			{showPrompt ? (
				<p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-xs leading-relaxed text-foreground">
					<span className="min-w-0 break-words">{reason}</span>
					{binary ? <span className="shrink-0 font-mono text-caption text-passive">{binary}</span> : null}
				</p>
			) : null}

			{command && showCommand ? (
				<div data-command-line="" className="group/cmdline flex min-w-0 items-center">
					<pre data-no-swipe-nav="" title={command} className="m-0 min-w-0 truncate font-mono text-xs leading-normal text-muted-foreground">
						<span aria-hidden="true" className="select-none text-passive">$ </span>
						{command}
					</pre>
					{/* Instant reveal: animating the width would re-lay out the command every frame. */}
					<span
						data-command-copy=""
						className="flex w-0 shrink-0 justify-end overflow-hidden opacity-0 group-hover/cmdline:w-7 group-hover/cmdline:opacity-100 focus-within:w-7 focus-within:opacity-100 [@media(hover:none)]:w-7 [@media(hover:none)]:opacity-100"
					>
						<CopyButton compact size="icon-xs" text={command} label="Copy command" className="shrink-0 [&_svg]:size-icon-xs" />
					</span>
				</div>
			) : null}

			{hasShell ? (
				<StepBox data-command-shell="">
					<ChatBoxHeader
						label="Shell"
						copyText={detail?.output ? () => outputState.text : undefined}
						copyLabel="Copy output"
					/>
					{detail?.terminalInput ? (
						<div className={cn("px-3 py-2", detail?.output && "pb-0")}>
							<TerminalInput
								text={detail.terminalInput}
								truncated={detail.terminalInputTruncated}
							/>
						</div>
					) : null}
					{detail?.output ? <CommandOutputView activity={activity} embedded state={outputState} /> : null}
				</StepBox>
			) : null}
		</div>
	);
}

/**
 * What the agent typed into a running command's terminal.
 *
 * Shown apart from the output, and labelled as input, because it is the one thing in
 * the row the agent did rather than observed — usually `^C` on a command that was
 * never going to finish. The daemon keeps it out of `output` for the same reason it
 * is drawn separately here: the PTY echoes keystrokes, so merging them would print
 * the abort twice and leave no way to tell which was which.
 *
 * Control characters are spelled the way a terminal spells them. Stripping them
 * would leave an empty box where the interesting thing happened: an abort IS one
 * unprintable byte.
 */
function TerminalInput({ text, truncated }: { text: string; truncated?: boolean }) {
	const shown = useMemo(() => caretNotation(text), [text]);
	return (
		// A labelled section of the Shell box, not a box of its own inside it.
		<div className="flex flex-col gap-1">
			<p className="flex items-center gap-1.5 text-label text-muted-foreground">
				<Keyboard aria-hidden="true" className="size-icon-sm shrink-0" />
				Agent typed
			</p>
			<pre data-no-swipe-nav="" className="scrollbar-none m-0 overflow-x-auto font-mono text-xs leading-normal text-accent">
				{shown}
			</pre>
			{truncated ? (
				<p className="text-caption text-passive">
					Orchestrator stopped recording keystrokes at its cap; more were sent.
				</p>
			) : null}
		</div>
	);
}

/**
 * A command's output, with an honest account of what it is.
 *
 * The pre scrolls to its own end while the command runs, because output that
 * arrives below the fold is output nobody sees. It only auto-scrolls while the
 * activity is `running` and only when the reader has not scrolled up: hijacking
 * the viewport of someone reading back through a build log is worse than making
 * them scroll down once.
 *
 * The text is what a terminal would have shown, not the bytes: output arrives with
 * its escape sequences intact — nothing in the stack strips them — so a colourized
 * test run rendered here verbatim is a wall of `[0m`, and a progress bar is a
 * hundred stacked copies of itself. See `lib/ansi.ts` for why this is a text pass
 * rather than a terminal.
 */
/**
 * A command's output as a reader sees it: the stored excerpt, or the whole output once
 * "Show the whole output" fetched it. Shared by the output and its box's copy button,
 * so copy takes what is shown.
 */
function useCommandOutput(activity: ConversationActivity) {
	const hostId = useContext(ChatHostId);
	const sessionId = useChatSessionId();
	const [whole, setWhole] = useState<{ revision: number; output?: string; loading?: boolean }>();
	const wholeOutput = whole?.revision === activity.revision ? whole.output : undefined;
	const loading = whole?.revision === activity.revision && Boolean(whole.loading);
	const showWhole = () => {
		if (!sessionId) return;
		const revision = activity.revision;
		setWhole({ revision, loading: true });
		fetchActivityOutput(sessionId, hostId, activity.sequence, activity.id)
			.then((output) => setWhole({ revision, output }))
			.catch(() => setWhole(undefined));
	};
	// Older ACP-backed conversations may contain the provider's structured
	// rawOutput even though AO's view model promises a string. New events are
	// normalized at the adapter boundary; this compatibility read keeps those
	// already-durable rows from taking down the entire session surface.
	const raw = commandOutputText((wholeOutput ?? activity.detail?.output) as unknown);
	// Memoized per row: the timeline re-renders once a second while a turn runs, and
	// only the rows a reader has opened pay for this at all.
	const text = useMemo(() => stripAnsi(raw), [raw]);
	return { text, wholeOutput, loading, showWhole, canFetch: Boolean(sessionId) };
}

type CommandOutputState = ReturnType<typeof useCommandOutput>;

/** A command's output that reads its own text, for a row with no box header sharing it. */
function CommandOutput({ activity, embedded = false }: { activity: ConversationActivity; embedded?: boolean }) {
	const state = useCommandOutput(activity);
	return <CommandOutputView activity={activity} embedded={embedded} state={state} />;
}

function CommandOutputView({
	activity,
	embedded = false,
	state,
}: {
	activity: ConversationActivity;
	/** Inside the explore card: no second bordered surface. */
	embedded?: boolean;
	/** The output as read once by the caller, which may also copy it. */
	state: CommandOutputState;
}) {
	const { t } = useTranslation();
	const pre = useRef<HTMLPreElement>(null);
	const detail = activity.detail;
	// A remote page carries only the head and tail of a long output; outputBytes is its full size.
	const cutBytes = typeof detail?.outputBytes === "number" ? detail.outputBytes : undefined;
	const { text: output, wholeOutput, loading, showWhole, canFetch } = state;
	// A scroll container still lays out all its text. Bound both a single long
	// line and newline-heavy logs before Chromium measures the expanding row.
	const preview = useMemo(() => {
		let tail = output.slice(-64 * 1024);
		const first = tail.charCodeAt(0);
		if (first >= 0xdc00 && first <= 0xdfff) tail = tail.slice(1);
		return tail.split("\n").slice(-400).join("\n");
	}, [output]);
	const streaming = activity.status === "running";

	useEffect(() => {
		const node = pre.current;
		if (!node || !streaming) return;
		// Within a line of the bottom counts as "following along". Anything further
		// up is a deliberate scroll and is left alone.
		const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
		if (atBottom) node.scrollTop = node.scrollHeight;
	}, [output, streaming]);

	const box = (
		<pre data-no-swipe-nav=""
			ref={pre}
			aria-live={streaming ? "polite" : undefined}
			className={cn(
				"scrollbar-none max-h-64 overflow-auto font-mono text-xs leading-normal text-muted-foreground",
				embedded
					? "cursor-chat-explore-output px-3 pt-1 pb-3"
					: "rounded-[var(--radius-panel)] border border-border bg-background px-3 py-2.5",
			)}
		>
			{preview}
		</pre>
	);

	return (
		<>
			{embedded ? box : <StepBranch plain>{box}</StepBranch>}
			{preview.length < output.length ? (
				<p className="px-2.5 py-1 text-xs text-muted-foreground">
					Showing the end of this large output.
				</p>
			) : null}
			{cutBytes !== undefined && wholeOutput === undefined && canFetch ? (
				<Pressable
					type="button"
					disabled={loading}
					onClick={showWhole}
					className="text-center self-start px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-60"
				>
					{loading ? "Loading the whole output…" : `Show the whole output (${Math.ceil(cutBytes / 1024)} KB)`}
				</Pressable>
			) : null}
			{detail?.outputTruncated ? (
				<p className="text-xs leading-relaxed text-warning">
					{detail.outputSource === "tool"
						? t("chat.toolOutput.truncated")
						: t("chat.commandOutput.truncated")}
				</p>
			) : null}
		</>
	);
}

function commandOutputText(raw: unknown): string {
	if (typeof raw === "string") return raw;
	if (!raw || typeof raw !== "object") return "";

	const value = raw as Record<string, unknown>;
	for (const key of ["output", "text", "error", "metadata"]) {
		const text = commandOutputText(value[key]);
		if (text) return text;
	}

	try {
		return JSON.stringify(raw);
	} catch {
		return "";
	}
}

/**
 * Split a summary into an action and a muted target, which is how the row scans:
 * what happened, then what it happened to ("Read" README.md, "Searched for" TODO).
 * A step still in progress says it in the present tense ("Reading"). Anything
 * without a natural split keeps its whole label.
 */
function splitSummary(activity: ConversationActivity): { label: string; site?: string; path?: string; pathTitle?: string; extraCount?: number; icon?: StepIcon } {
	if (activity.activityKind === "command") {
		const step = activityCommandStep(activity);
		return {
			label: step[stepTense(activity, step)],
			site: step.site,
			path: step.target,
			pathTitle: step.targetTitle ?? step.target,
			extraCount: step.extraCount,
			icon: step.icon,
		};
	}
	const tense = stepTense(activity);
	const files = fileChangeFiles(activity);
	if (activity.activityKind === "file_change" && files.length === 1) {
		const status = files[0]!.status ?? "modified";
		// Basename sits in the chip next to the status verb; the full path is the hover.
		return {
			label: `${tense === "live" ? liveFileChangeVerb(status) : fileChangeVerb(status)} ${fileBasename(files[0]!.path)}`,
			icon: fileChangeIcon(status),
		};
	}
	// The provider sums up an edit of several files once it is done ("Edited 3 files");
	// while it is under way, the row says so itself.
	if (activity.activityKind === "file_change" && files.length > 1 && tense === "live") {
		const statuses = new Set(files.map((file) => file.status ?? "modified"));
		const verb = statuses.size === 1 ? liveFileChangeVerb([...statuses][0]!) : "Editing";
		return { label: `${verb} ${files.length} files`, icon: "write" };
	}
	if (activity.activityKind === "file_change") return { label: activity.summary, icon: "write" };
	return { label: activity.summary };
}

function ActivityState({
	activity,
	open,
	hasBody,
	inlineFileStats = false,
	showDisclosure = true,
}: {
	activity: ConversationActivity;
	open: boolean;
	hasBody: boolean;
	inlineFileStats?: boolean;
	showDisclosure?: boolean;
}) {
	const { status, detail } = activity;
	const files = fileChangeFiles(activity);

	if (status === "running") {
		return (
			<SpinningIcon
				aria-label="running"
				className="size-icon-xs shrink-0 animate-spin self-center text-passive"
				icon={Loader2}
			/>
		);
	}
	if (files.length && !inlineFileStats) {
		const additions = files.reduce((sum, file) => sum + file.additions, 0);
		const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
		return (
			<span className="shrink-0 font-mono text-xs tabular-nums text-passive">
				<span className="text-success">+{additions}</span>{" "}
				<span className="text-destructive">&minus;{deletions}</span>
			</span>
		);
	}
	// A spawn that failed reads in words, as its run line counts it, not as a process exit.
	if (isSpawnFailure(activity)) return <span className="activity-row-target shrink-0 text-xs text-muted-foreground">failed</span>;
	if (status === "failed") {
		const nonzeroExit = isNonzeroCommandExit(activity);
		return (
			<span
				className={cn(
					"activity-row-target shrink-0 text-xs",
					nonzeroExit ? "font-mono tabular-nums text-passive" : "text-muted-foreground",
				)}
			>
				{nonzeroExit ? `exit ${detail?.exitCode}` : "failed"}
			</span>
		);
	}
	if (status === "recovered") {
		return (
			<span className="activity-row-target shrink-0 font-mono text-xs text-passive">
				outcome unknown
			</span>
		);
	}
	if (status === "cancelled") {
		return (
			<span className="activity-row-target shrink-0 font-mono text-xs text-passive">
				stopped
			</span>
		);
	}
	// Everything else settled fine, which is the boring majority. A chevron on
	// hover is the whole affordance; a duration or timestamp on every row builds a
	// column of numbers nobody reads.
	if (hasBody && showDisclosure) {
		return (
			<ChevronRight
				aria-hidden="true"
				className={cn(
					"size-icon-xs shrink-0 self-center text-passive transition-[transform,opacity]",
					open ? "rotate-90 opacity-100" : "opacity-0 group-hover/activity:opacity-100",
				)}
			/>
		);
	}
	return null;
}

/**
 * The files one edit touched, and what it did to them.
 *
 * Styled like the explore summary's nested lines — "Edited FAQ.tsx +1 −1" — so an
 * expanded edit reads the same as the turn-level changed-files list. Hovering the
 * basename shows the full location; a file that carries a patch can still open it.
 */
export function FileChangeList({ files, cwd }: { files: FileChangeFile[]; cwd?: string }) {
	if (!files.length) return null;
	// Two files with one name (`src/a/index.ts`, `src/b/index.ts`) show their folder too.
	const names = new Map<string, number>();
	for (const file of files) names.set(fileBasename(file.path), (names.get(fileBasename(file.path)) ?? 0) + 1);
	return (
		<ul className="flex flex-col">
			{files.map((file) => (
				<FileChangeRow
					key={`${file.oldPath ?? ""}→${file.path}`}
					file={file}
					cwd={cwd}
					name={(names.get(fileBasename(file.path)) ?? 0) > 1 ? parentAndName(file.path) : undefined}
				/>
			))}
		</ul>
	);
}

/** A path's last folder and its name: `b/index.ts`. */
function parentAndName(path: string): string {
	const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
	return parts.slice(-2).join("/");
}

function FileChangeRow({ file, cwd, name }: {
	file: FileChangeFile;
	cwd?: string;
	/** Shown in place of the base name, when two files share it. */
	name?: string;
}) {
	const [open, setOpen] = useState(false);
	const status = diffStatusMark[file.status ?? "modified"] ?? diffStatusMark.modified;
	const hasPatch = Boolean(file.patch);
	const accessibleName = `${status.label} ${file.path}`;

	const line = (
		<>
			<span className="sr-only">{status.label}</span>
			<span className="activity-row-label shrink-0 text-control text-muted-foreground">
				{fileChangeVerb(file.status ?? "modified")}
			</span>
			<FileLocationLabel path={file.path} oldPath={file.oldPath} name={name} chip />
			<span className="shrink-0 font-mono text-xs tabular-nums text-success">
				+{file.additions}
			</span>
			<span className="shrink-0 font-mono text-xs tabular-nums text-destructive">
				&minus;{file.deletions}
			</span>
		</>
	);

	// A file with no patch is not a button: nothing opens, and a control that does
	// nothing when pressed is worse than plain text.
	if (!hasPatch) {
		return (
			<li className="activity-file-inset flex min-h-7 items-center gap-1.5 py-0.5 pr-1" aria-label={accessibleName}>
				{line}
			</li>
		);
	}

	return (
		<li className="flex flex-col">
			<Pressable
				onClick={() => setOpen((prev) => !prev)}
				aria-expanded={open}
				aria-label={accessibleName}
				className="activity-file-inset activity-row-toggle group/run flex min-h-7 items-center gap-1.5 rounded-sm py-0.5 pr-1 text-left"
			>
				{line}
				<ChevronRight
					aria-hidden="true"
					className={cn(
						"size-icon-xs shrink-0 text-passive transition-transform group-hover/run:text-muted-foreground",
						open && "rotate-90",
					)}
				/>
			</Pressable>
			{/* A file row has no icon for a step line, so its diff hangs on the edit's thread. */}
			{open ? (
				<div className="activity-file-inset">
					<FileChangePatchCard file={file} hints={{ cwd }} />
				</div>
			) : null}
		</li>
	);
}

/**
 * One file's patch, as the diff card reads it (`chatDiff`): built from the editor's
 * old and new text when it sent them, else the provider's own patch. An added file
 * from a tool that sends the file whole (Codex) is its plain contents, which the card
 * shows whole.
 */
function fileChangePatch(file: FileChangeFile | undefined): string | undefined {
	if (!file) return undefined;
	// The texts say exactly where each one ends; a patch made from them cannot (ACP
	// stores both while the change is under the cap).
	if (file.oldText === undefined && file.newText === undefined) return file.patch || undefined;
	const oldLines = textLines(file.oldText);
	const newLines = textLines(file.newText);
	const header = `--- ${file.path}\n+++ ${file.path}`;
	return [
		header,
		...oldLines.map((line) => `-${line}`),
		...newLines.map((line) => `+${line}`),
	].join("\n");
}

/**
 * A text's lines. Its own terminating newline ends its last line rather than starting
 * an empty one, so a reader never sees it as a blank line added or removed; a real
 * blank line stays.
 */
function textLines(text: string | undefined): string[] {
	if (!text) return [];
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

/**
 * Built once per file: a live turn re-renders about once a second, and an editor's
 * old and new text would otherwise be diffed again on each. A new revision of an
 * activity brings new file objects, so a cached patch never goes stale.
 */
const filePatches = new WeakMap<FileChangeFile, string | undefined>();
function cachedFileChangePatch(file: FileChangeFile): string | undefined {
	if (!filePatches.has(file)) filePatches.set(file, fileChangePatch(file));
	return filePatches.get(file);
}

function FileChangePatchCard({ file, hints }: { file: FileChangeFile; hints: { cwd?: string; summary?: string } }) {
	const patch = cachedFileChangePatch(file);
	if (!patch) return null;
	return (
		<FileDiffCard
			path={file.path}
			oldPath={file.oldPath}
			label={fileCardPath(file.path, hints)}
			patch={patch}
			status={file.status}
			additions={file.additions}
			deletions={file.deletions}
			truncated={file.patchTruncated}
			wholeFile={file.wholeFile}
		/>
	);
}

/* -------------------------------------------------------------------------- */
/* reasoning                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The model's own account of what it is doing.
 *
 * Rendered as prose on a rail rather than as a collapsed row, because a reader only
 * ever sees this after deliberately turning reasoning on — hiding it again behind a
 * second click would make the toggle do nothing. It is markdown: the provider writes
 * bolded section headers into its summaries, and showing those as literal asterisks
 * was the visible half of this being unread.
 *
 * The text streams. Earlier builds read a field the payload does not have, so these
 * rows arrived blank even when the provider was sending; it now lands in `text`
 * while the model works and is replaced by the provider's settled summary when the
 * item completes, so one field is read either way.
 */
function ReasoningBlock({ activity }: { activity: ConversationActivity }) {
	const text = activity.detail?.text ?? activity.detail?.reason ?? "";
	if (!text) return null;
	const streaming = activity.status === "running";

	return (
		<div className="flex gap-2.5 border-l-2 border-border-strong py-0.5 pl-3">
			<Brain aria-hidden="true" className="mt-[3px] size-icon-sm shrink-0 text-passive" />
			<div className="min-w-0 flex-1">
				<div className="flex items-center gap-2">
					<span className="text-caption text-passive">
						{streaming ? "Thinking" : "Thought"}
					</span>
					{streaming ? (
						<SpinningIcon
							aria-label="still thinking"
							className="size-icon-xs animate-spin text-passive"
							icon={Loader2}
						/>
					) : null}
				</div>
				<ChatMarkdown text={text} streaming={streaming} muted />
				{activity.detail?.textTruncated ? (
					<p className="mt-1 text-caption text-passive">
						This summary is longer than Orchestrator stores, so it stops early.
					</p>
				) : null}
			</div>
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* MCP tool calls                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Whether a tool payload field carries anything. The daemon stores an ACP tool
 * call's missing input or content as JSON null (Hermes rows have left it out
 * since #6635; other ACP providers and older Hermes rows still carry it), so
 * null counts as absent: printing it would show the word "null" as the body.
 */
function present(value: unknown): boolean {
	return value !== undefined && value !== null;
}

/**
 * A call to a tool served by an MCP server.
 *
 * Deliberately not shaped like a command row. These used to render as though the
 * agent had run something in the worktree, which is a different and more alarming
 * claim than "it asked a tool server a question": nothing was executed here, and the
 * cwd it appeared to run in did not exist. So the row names the server and the tool,
 * and opens onto the arguments and the answer rather than onto terminal output.
 */
function McpToolRow({ activity }: { activity: ConversationActivity }) {
	const aoView = aoToolView(activity);
	if (aoView) return aoView.hidden ? null : <AOToolRow view={aoView} />;
	return <GenericMcpToolRow activity={activity} />;
}

/** A tool call that asks the user a question: Claude's AskUserQuestion, or any call carrying questions. */
function isQuestionTool(activity: ConversationActivity): boolean {
	const detail = activity.detail;
	if (detail?.providerToolName === "AskUserQuestion") return true;
	const input = detail?.input;
	return Boolean(input && typeof input === "object" && Array.isArray((input as { questions?: unknown }).questions));
}

/** A tool's mark by the kind its harness gives it (ACP's read, edit, execute…); a call with none a wrench. */
function toolKindMark(kind: string | undefined): typeof SquareTerminal {
	switch (kind) {
		case "read":
			return FileText;
		case "edit":
			return FilePen;
		case "delete":
			return Trash2;
		case "move":
			return ArrowRightLeft;
		case "search":
			return Search;
		case "execute":
			return SquareTerminal;
		case "fetch":
			return Globe;
		default:
			return Wrench;
	}
}

function mcpIconMark(kind: McpIconKind): typeof SquareTerminal {
	switch (kind) {
		case "pr": return GitPullRequest;
		case "issue": return CircleDot;
		case "database": return Database;
		case "search": return Search;
		case "delete": return Trash2;
		case "edit": return FilePen;
		case "web": return Globe;
		case "read": return FileText;
		case "git": return GitBranch;
		default: return Wrench;
	}
}

function GenericMcpToolRow({ activity }: { activity: ConversationActivity }) {
	// A choice made on the live row carries over when the call moves up from there.
	const stepChoices = useContext(LiveStepChoices);
	const revealed = useContext(RevealedChatActivity) === activity.id;
	// One array per activity, so the thumbnail row's memo holds across renders.
	const single = useMemo(() => [activity], [activity]);
	const [open, setOpen] = useState(() => stepChoices?.get(activity.id) ?? revealed);
	useEffect(() => {
		if (revealed) setOpen(true);
	}, [revealed]);
	const toggle = () => {
		setOpen(!open);
		if (stepChoices?.has(activity.id)) stepChoices.set(activity.id, !open);
	};
	const reducedMotion = useReducedMotion();
	const detail = activity.detail;
	// An agent's built-in tool (a read, a web search) is named like a command step;
	// a call to an external MCP server humanizes its tool/server names and surfaces a primary target chip.
	const step = activityToolStep(activity);
	const name = mcpToolName(activity);
	const mcpDisplay = step ? undefined : formatMcpToolDisplay(activity);
	// Every tool row has a mark, so none reads as plain text: a built-in step its own,
	// a question the question mark, an ACP tool its kind, and an MCP tool its semantic mark.
	const StepMark = isQuestionTool(activity)
		? ToolQuestion
		: step
			? stepIcon[step.icon]
			: detail?.toolKind && detail.toolKind !== "other"
				? toolKindMark(detail.toolKind)
				: mcpIconMark(mcpDisplay?.iconKind ?? "tool");
	const tool = step ? step[stepTense(activity, step)] : (mcpDisplay?.label ?? name.tool);
	const toolTooltip = step ? tool : (name.tool !== tool ? `${tool} (${name.tool})` : tool);
	const serverLabel = mcpDisplay?.serverLabel;
	const mcpTarget = mcpDisplay?.target;
	const mcpTargetTitle = mcpDisplay?.targetTitle;
	const mcpTargetIcon: StepIcon | undefined = mcpDisplay
		? (mcpDisplay.iconKind === "edit" ? "write" : mcpDisplay.iconKind)
		: undefined;
	const progressLine = !step && !serverLabel && detail?.progress ? lastLine(detail.progress) : undefined;
	const failed = activity.status === "failed" || detail?.success === false || Boolean(detail?.error);
	const hasBody = mcpToolHasBody(activity);

	return (
		<div className="min-w-0 max-w-full" data-chat-activity-id={activity.id}>
			<ToolImageThumbsRow activities={single} onToggle={hasBody ? toggle : undefined}>
			{(withThumbs) => (
			<Pressable
				onClick={toggle}
				disabled={!hasBody}
				aria-expanded={hasBody ? open : undefined}
				data-step-open={open && hasBody ? "" : undefined}
				className={cn(
					ACTIVITY_SUMMARY_BUTTON_CLASS,
					"activity-row-toggle",
					!hasBody && "cursor-default",
					withThumbs && "w-auto min-w-0",
				)}
			>
				{StepMark ? <StepMark aria-hidden="true" className="activity-row-icon size-icon-sm shrink-0 text-passive" /> : null}
				<span className="flex min-w-0 items-center gap-2">
				{step?.site || step?.target ? (
					// Laid out like a command step: verb, then compact chip(s).
					<span className="flex min-w-0 items-center gap-1.5 text-control font-normal">
						<strong className="activity-row-label shrink-0 text-control font-normal text-muted-foreground group-hover/activity:text-foreground">
							{tool}
						</strong>
						{" "}
						<StepTarget
							text={step.target}
							title={step.targetTitle}
							site={step.site}
							extraCount={step.extraCount}
							icon={step.icon}
							parts={stepTargetParts(step.icon, step.target, step.targetTitle)}
						/>
					</span>
				) : mcpTarget ? (
					<span className="flex min-w-0 items-center gap-1.5 text-control font-normal">
						<strong
							className="activity-row-label shrink-0 text-control font-normal text-muted-foreground group-hover/activity:text-foreground"
							title={toolTooltip}
						>
							{tool}
						</strong>
						{" "}
						<StepTarget
							text={mcpTarget}
							title={mcpTargetTitle}
							icon={mcpTargetIcon}
							parts={stepTargetParts(mcpTargetIcon, mcpTarget, mcpTargetTitle)}
						/>
					</span>
				) : (
					<strong
						className="activity-row-label min-w-0 truncate text-control font-normal text-muted-foreground"
						title={toolTooltip}
					>
						<span>{tool}</span>
					</strong>
				)}
				{serverLabel ? (
					<>
						{" "}
						<span
							data-step-chip="server"
							className={cn(STEP_TARGET_CHIP_CLASS, "max-w-[10rem]")}
							title={name.server && name.server !== serverLabel ? name.server : undefined}
						>
							<span className="min-w-0 truncate">{serverLabel}</span>
						</span>
					</>
				) : progressLine ? (
					<>
						{" "}
						<span data-step-chip="progress" className={cn(STEP_TARGET_CHIP_CLASS, "max-w-[18rem]")}>
							<span className="min-w-0 truncate">{progressLine}</span>
						</span>
					</>
				) : null}
				{activity.status === "running" ? (
					<SpinningIcon
						aria-label="running"
						className="size-icon-xs shrink-0 animate-spin self-center text-passive"
						icon={Loader2}
					/>
				) : failed ? (
					<span className="activity-row-target shrink-0 text-xs text-muted-foreground">failed</span>
				) : activity.status === "recovered" ? (
					<span className="activity-row-target shrink-0 text-xs text-passive">outcome unknown</span>
				) : activity.status === "cancelled" ? (
					<span className="activity-row-target shrink-0 text-xs text-passive">stopped</span>
				) : null}
				{/* Anything that opens shows it, whatever its state says. */}
				{hasBody ? (
					<ChevronRight
						aria-hidden="true"
						className={cn("size-icon-xs shrink-0 self-center text-passive transition-transform group-hover/run:text-muted-foreground group-hover/cmdrow:text-muted-foreground", open && "rotate-90")}
					/>
				) : null}
				</span>
			</Pressable>
			)}
			</ToolImageThumbsRow>

			<AnimatePresence initial={false}>
				{open && hasBody ? (
					<motion.div
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden rounded-lg"
					>
						<ActivityStepBody>
							<McpToolBody activity={activity} />
						</ActivityStepBody>
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

function toolBodyContent(detail: ConversationActivity["detail"] | undefined): unknown {
	if (present(detail?.content)) return detail?.content;
	if (
		present(detail?.result) ||
		detail?.outputTruncated ||
		typeof detail?.output !== "string" ||
		!detail.output.trim() ||
		(detail.toolKind !== "fetch" && detail.providerToolName !== "WebSearch" && detail.providerToolName !== "web_search")
	) {
		return undefined;
	}
	const ws = webSearchActionFromOutput(detail.output);
	if (ws && ws.urls.length > 0) return ws.urls.join("\n");
	return undefined;
}

function mcpToolHasBody(activity: ConversationActivity): boolean {
	const detail = activity.detail;
	return Boolean(
		present(mcpToolArguments(activity)) ||
		present(detail?.result) ||
		present(toolBodyContent(detail)) ||
		detail?.outputSource === "tool" ||
		detail?.error ||
		detail?.progress,
	);
}

/** A tool result kept as text: a page carries its head and tail, and the whole is read on request. */
function StoredToolOutput({ activity }: { activity: ConversationActivity }) {
	const { t } = useTranslation();
	const state = useCommandOutput(activity);
	return (
		<div data-tool-box="output" className={cn(CHAT_BOX_CLASS, "my-0")}>
			<ChatBoxHeader
				icon={<ToolBoxText aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
				label={t("chat.toolOutput.result")}
				copyText={() => state.text}
				copyLabel={t("chat.toolOutput.copy")}
			/>
			<CommandOutputView activity={activity} embedded state={state} />
		</div>
	);
}

/** What a tool call opens onto: its error, arguments, result, content and progress. */
function McpToolBody({ activity }: { activity: ConversationActivity }) {
	const args = mcpToolArguments(activity);
	const read = toolFileRead(activity);
	if (read) {
		return (
			<StepBranch className="mt-1 mb-2.5">
				<FileReadCard path={read.path} label={read.label} file={read.file} />
			</StepBranch>
		);
	}
	return <McpToolPayloads activity={activity} args={args} />;
}

/** A tool call's error, arguments, result, content and progress. An image it returned without its data is named in the arguments' header. */
function McpToolPayloads({ activity, args }: { activity: ConversationActivity; args: unknown }) {
	const { t } = useTranslation();
	const detail = activity.detail;
	const bodyContent = toolBodyContent(detail);
	const result = useMemo(() => splitToolImages(detail?.result), [detail?.result]);
	const content = useMemo(() => splitToolImages(bodyContent), [bodyContent]);
	const unshown = [...result.images, ...content.images].filter((image) => !image.src).map((image) => toolImageLabel(image, t));
	return (
		<div className="flex flex-col gap-2 pb-2.5">
			{detail?.error ? (
				<StepBranch plain>
					<p className="whitespace-pre-wrap break-words rounded-[var(--radius-panel)] border border-border bg-background px-3 py-2 text-xs leading-relaxed text-muted-foreground">
						{detail.error}
					</p>
				</StepBranch>
			) : null}
			{present(args) ? (
				<JsonPayload
					label="Arguments"
					value={args}
					aside={unshown.length ? unshown.join(", ") : undefined}
				/>
			) : null}
			{present(detail?.result) ? <ToolContent result split={result} namedAbove={present(args)} /> : null}
			{detail?.outputSource === "tool" ? <StoredToolOutput activity={activity} /> : null}
			{present(bodyContent) ? <ToolContent split={content} namedAbove={present(args)} /> : null}
			{detail?.progress ? (
				<StepBox data-tool-box="progress">
					<ChatBoxHeader
						icon={<ToolBoxText aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
						label="Progress"
					/>
					<pre className="scrollbar-none max-h-40 overflow-auto px-3 pt-1 pb-3 font-mono text-xs leading-normal text-muted-foreground">
						{detail.progress}
					</pre>
				</StepBox>
			) : null}
		</div>
	);
}

/**
 * A call to one of AO's own tools, told in the user's words: what was done, and
 * what went wrong when something did. The tool's answer is written for the agent,
 * so it is never shown as is.
 */
function AOToolRow({ view }: { view: AOToolView }) {
	const [open, setOpen] = useState(false);
	const reducedMotion = useReducedMotion();
	const failed = view.state === "failed";
	const hasBody = Boolean((failed && view.error) || view.lines?.length || view.text);
	const hasMutedLines = Boolean(view.lines?.some((entry) => entry.tone !== "error"));

	return (
		<div className="min-w-0 max-w-full">
			<Pressable
				onClick={() => setOpen((prev) => !prev)}
				disabled={!hasBody}
				aria-expanded={hasBody ? open : undefined}
				data-step-open={open && hasBody ? "" : undefined}
				className={cn(ACTIVITY_SUMMARY_BUTTON_CLASS, "activity-row-toggle", !hasBody && "cursor-default")}
			>
				<Bot aria-hidden="true" className="activity-row-icon size-icon-sm shrink-0 text-passive" />
				<strong
					className="activity-row-label min-w-0 truncate text-control font-normal text-muted-foreground"
					title={view.label}
				>
					<span>{view.label}</span>
				</strong>
				{view.note ? (
					<span className="min-w-0 flex-1 truncate text-xs text-warning">{view.note}</span>
				) : null}
				{view.state === "running" ? (
					<SpinningIcon aria-label="running" className="size-icon-xs shrink-0 animate-spin text-passive" icon={Loader2} />
				) : hasBody ? (
					<ChevronRight
						aria-hidden="true"
						className={cn("size-icon-xs shrink-0 text-passive transition-transform group-hover/run:text-muted-foreground", open && "rotate-90")}
					/>
				) : null}
			</Pressable>

			<AnimatePresence initial={false}>
				{open && hasBody ? (
					<motion.div
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden"
					>
						<ActivityStepBody>
						<div className="flex flex-col gap-1 pb-1">
							{failed && view.error ? (
								<p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">
									{view.error}
								</p>
							) : null}
							{view.lines?.map((line, index) => (
								<p
									key={`${index}:${line.text}`}
									className={cn(
										"whitespace-pre-wrap break-words text-xs leading-relaxed",
										line.tone === "error" ? "font-medium text-foreground" : "text-muted-foreground",
									)}
								>
									{line.text}
									{line.tone === "error" && hasMutedLines ? (
										<span className="font-normal text-muted-foreground"> · failed</span>
									) : null}
								</p>
							))}
							{view.text ? (
								<StepBranch plain>
									<pre className="scrollbar-none m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-panel)] border border-border bg-background px-3 py-2.5 font-mono text-xs leading-normal text-muted-foreground">
										{view.text}
									</pre>
								</StepBranch>
							) : null}
						</div>
						</ActivityStepBody>
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

const TOOL_RASTER_MIME = /^image\/(?:png|apng|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon)$/i;

function inlineToolImageData(raw: unknown, kind: "content" | "structured" | "base64") {
	if (typeof raw !== "string") return undefined;
	const prefix = /^data:(image\/[a-z0-9.+-]{1,64});base64,/i.exec(raw);
	const data = raw.slice(prefix?.[0].length ?? 0).replace(/\s/g, "");
	const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
	const valid = /^[a-z0-9+/]+={0,2}$/i.test(data) && (padding ? data.length % 4 === 0 : data.length % 4 !== 1);
	const header = valid ? atob(data.slice(0, 256)) : "";
	const raster = /^(?:\x89PNG\r\n\x1a\n|\xff\xd8\xff|GIF8[79]a|BM|\0\0\x01\0)/.test(header);
	const webp = header.startsWith("RIFF") && header.slice(8, 12) === "WEBP";
	const avif = /^ftypavi[fs]/.test(header.slice(4));
	const previewable = raster || webp || avif;
	// Untagged structured data may be a bare asset name. Only infer a path
	// when the encoding and the file signature both leave room for one.
	const unsupported = /^(?:II[*+]\0|MM\0[*+]|\s*<(?:svg\b|\?xml\b))/i.test(header);
	if (kind !== "base64" && !prefix && !previewable && !unsupported) {
		const reference = /^(?:[a-z][a-z0-9+.-]*:|[.~\\])/i.test(data) || /\.[a-z0-9]+(?:[?#].*)?$/i.test(data);
		const path = !padding && (kind === "structured" || data.includes("/")) && /^[\w/-]+$/.test(data);
		if (reference || path || (kind === "structured" && !valid)) return undefined;
	}
	const bytes = data ? Math.max(0, Math.floor(data.length * 3 / 4) - padding) : undefined;
	return { mime: prefix?.[1], data: previewable ? data : undefined, bytes };
}

function toolImagePreview(payload: ReturnType<typeof inlineToolImageData>, declaredMime: unknown, truncated: unknown, declaredBytes?: unknown) {
	const mimeType = payload?.mime ?? declaredMime;
	const mime = typeof mimeType === "string" && /^image\/[a-z0-9.+-]{1,64}$/i.test(mimeType) ? mimeType : undefined;
	const bytes = typeof declaredBytes === "number" ? declaredBytes : payload?.bytes;
	const src = mime && TOOL_RASTER_MIME.test(mime) && payload?.data && !truncated
		? `data:${mime};base64,${payload.data}` : undefined;
	return { src, mime, bytes };
}

// Some MCP tools echo structuredContent as JSON text. Match the entire value
// regardless of key order so unrelated text stays untouched.
function sameToolJson(left: unknown, right: unknown): boolean {
	const pairs: [unknown, unknown][] = [[left, right]];
	while (pairs.length) {
		const [a, b] = pairs.pop()!;
		if (a === b) continue;
		if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
		if (Object.keys(a).length !== Object.keys(b).length) return false;
		for (const [key, value] of Object.entries(a)) {
			if (!Object.hasOwn(b, key)) return false;
			pairs.push([value, (b as Record<string, unknown>)[key]]);
		}
	}
	return true;
}

function splitToolImages(value: unknown) {
	const images: ToolImage[] = [];

	const sanitized = new WeakMap<object, unknown>();
	const retained = (block: unknown) => block && typeof block === "object" && sanitized.has(block) ? sanitized.get(block) : block;

	function withoutImages(block: object, structuredResult: boolean): unknown {
		if (Array.isArray(block)) {
			const items = block.map(retained);
			if (items.every((item, index) => item === block[index])) return block;
			const kept = items.filter((item) => item !== undefined);
			return kept.length ? kept : undefined;
		}
		const record = block as Record<string, unknown>;
		const sourceValue = retained(record.source);
		const source = sourceValue && typeof sourceValue === "object" ? sourceValue as Record<string, unknown> : undefined;
		const hasImageMime = typeof source?.media_type === "string" && /^image\//i.test(source.media_type);
		const kind = structuredResult ? "structured" : "content";
		const sourceData = hasImageMime ? inlineToolImageData(source.data, source.type === "base64" ? "base64" : kind) : undefined;
		const directData = record.type === "image" ? inlineToolImageData(record.data, kind) : undefined;
		const resourceData = typeof record.uri === "string" && typeof record.mimeType === "string" && /^image\//i.test(record.mimeType)
			? inlineToolImageData(record.blob, "base64") : undefined;
		const stub = record.type === "image" && record.data == null && (!structuredResult || record.truncated === true);
		const imageSource = hasImageMime && (sourceData !== undefined || (stub && source.type === "base64" && source.data == null));
		const imageBlock = (record.type === "image" && (directData !== undefined || (record.data == null && imageSource)))
			|| (stub && (typeof record.mimeType === "string" || typeof record.bytes === "number"));
		let rest: Record<string, unknown> | undefined;
		if (imageBlock || imageSource || resourceData) {
			const sourceOnly = imageSource && !directData;
			const direct = imageBlock && !sourceOnly
				? toolImagePreview(directData, record.mimeType, record.truncated, record.bytes) : undefined;
			const fromSource = imageSource ? toolImagePreview(
				sourceData,
				source.media_type,
				source.truncated || (sourceOnly && record.truncated),
				source.bytes ?? (sourceOnly && imageBlock ? record.bytes : undefined),
			) : undefined;
			const resource = resourceData && toolImagePreview(resourceData, record.mimeType, record.truncated);
			const candidates = [direct, fromSource, resource];
			const preview = candidates.find((candidate) => candidate?.src) ?? direct ?? fromSource ?? resource;
			if (preview) images.push(preview);
			rest = { ...record };
			if (resourceData) delete rest.blob;
			if (imageBlock) {
				for (const key of ["type", "data", "mimeType", "bytes", "truncated"]) delete rest[key];
			}
			if (imageSource) {
				const metadata = { ...source };
				for (const key of ["type", "data", "media_type", "truncated"]) delete metadata[key];
				if (Object.keys(metadata).length) rest.source = metadata;
				else delete rest.source;
			}
		}
		for (const [key, child] of Object.entries(rest ?? record)) {
			if (!child || typeof child !== "object") continue;
			const kept = retained(child);
			if (child === kept) continue;
			rest ??= { ...record };
			if (kept === undefined) delete rest[key];
			else rest[key] = kept;
		}
		if (!rest) return record;
		const structured = record.structuredContent;
		if (structured && rest.structuredContent !== structured && Array.isArray(rest.content)) {
			const cleaned = rest.structuredContent;
			rest.content = rest.content.map((item) => {
				const block = item?.type === "content" ? item.content : item;
				if (block?.type !== "text" || typeof block.text !== "string") return item;
				const text = block.text.trim();
				const parsed = leadingJsonObject(text);
				if (!parsed || parsed.end !== text.length || !sameToolJson(structured, parsed.value)) return item;
				const replacement = { ...block, text: JSON.stringify(cleaned ?? {}) };
				return block === item ? replacement : { ...item, content: replacement };
			});
		}
		const keys = Object.keys(rest);
		if (!keys.length || (keys.length === 1 && rest.type === "content")) return undefined;
		return rest;
	}

	// Visit children first without recursing on tool-supplied nesting. Reuse
	// unchanged branches and build the sanitized result on the way back up.
	const pending = [{ block: value, structured: false, visited: false }];
	while (pending.length) {
		const { block, structured, visited } = pending.pop()!;
		if (!block || typeof block !== "object") continue;
		if (visited) {
			sanitized.set(block, withoutImages(block, structured));
			continue;
		}
		pending.push({ block, structured, visited: true });
		const entries = Object.entries(block).reverse();
		for (const [key, child] of entries) {
			if (!child || typeof child !== "object") continue;
			const content = Array.isArray(block) || key === "content" || key === "output"
				|| (key === "resource" && "type" in block && block.type === "resource");
			pending.push({ block: child, structured: structured || !content, visited: false });
		}
	}
	return { images, kept: retained(value) };
}

type ToolImage = { src?: string; mime?: string; bytes?: number };

function toolImageLabel({ mime, bytes }: ToolImage, t: TFunction): string {
	return `${mime ?? t("chat.image.untitled")}${bytes === undefined ? "" : ` (${formatBytes(bytes)})`}`;
}

/** `namedAbove`: the arguments' header already names the images that have no picture to draw. */
function ToolContent({ split, result = false, namedAbove = false }: { split: ReturnType<typeof splitToolImages>; result?: boolean; namedAbove?: boolean }) {
	const { t } = useTranslation();
	const { images, kept } = split;
	return (
		<>
			{images.map((image, index) => (namedAbove && !image.src ? null : (
				<div key={index} className="min-w-0 text-xs text-muted-foreground">
					<ChatImage src={image.src} alt={toolImageLabel(image, t)} />
				</div>
			)))}
			{!present(kept) ? null : result ? <JsonPayload label="Result" value={kept} /> : <ToolOutput value={kept} />}
		</>
	);
}

function ToolOutput({ value }: { value: unknown }) {
	const text = normalizeToolCode(toolContentText(value));
	if (text && looksLikeUnifiedDiff(text)) return <ToolDiffCode text={text} />;
	// A payload past the daemon's cap is a note about it, not the tool's answer: said
	// plainly, with only the fields it kept shown and offered for copying, as
	// JsonPayload does.
	const { note, kept } = text ? { note: undefined, kept: undefined } : payloadCap(value);
	const body = text || (kept === undefined ? undefined : formatJson(kept));
	return (
		<StepBox data-tool-box="output">
			<ChatBoxHeader
				icon={text
					? <ToolBoxText aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
					: <ToolBoxJson aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
				label="Output"
				copyText={body}
				copyLabel="Copy output"
			/>
			{note ? (
				<p className={cn("px-3 pt-1 text-xs leading-relaxed text-muted-foreground", body === undefined ? "pb-3" : "pb-1")}>
					{note}
				</p>
			) : null}
			{body === undefined ? null : (
				<pre data-no-swipe-nav="" className="scrollbar-none max-h-64 overflow-auto whitespace-pre px-3 pt-1 pb-3">
					<code className={cn("block whitespace-pre font-mono text-xs leading-normal", text ? "text-muted-foreground" : "text-foreground")}>
						{body}
					</code>
				</pre>
			)}
		</StepBox>
	);
}

function normalizeToolCode(text: string): string {
	const fenced = text.match(/^\s*```[^\n]*\n([\s\S]*?)\n```\s*$/);
	return (fenced?.[1] ?? text).replace(/\r\n?/g, "\n");
}

function looksLikeUnifiedDiff(text: string): boolean {
	const lines = text.split("\n");
	return (
		lines.some((line) => line.startsWith("@@")) ||
		(lines.some((line) => line.startsWith("---")) && lines.some((line) => line.startsWith("+++"))) ||
		(lines.some((line) => line.startsWith("-")) && lines.some((line) => line.startsWith("+")))
	);
}

function ToolDiffCode({ text }: { text: string }) {
	return (
		<StepBox data-tool-box="output">
			<ChatBoxHeader
				icon={<ToolBoxText aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
				label="Output"
				copyText={text}
				copyLabel="Copy output"
			/>
			<div className="max-h-64 overflow-auto px-0 pt-1 pb-3 font-mono text-xs leading-[1.55]">
				{ text.split("\n").map((line, index) => {
					const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "context";
					const marker = kind === "add" ? "+" : kind === "del" ? "-" : " ";
					const content = kind === "context" ? line : line.slice(1);
					return (
						<div
							key={`${index}-${line}`}
							data-tool-diff-row=""
							className={cn(
								"flex min-w-max whitespace-pre px-2.5",
								kind === "add" && "bg-success/10",
								kind === "del" && "bg-error/10",
							)}
						>
							<span
								aria-hidden="true"
								className={cn(
									"w-4 shrink-0 select-none text-center",
									kind === "add" && "text-success",
									kind === "del" && "text-error",
								)}
							>
								{marker}
							</span>
							<span className="whitespace-pre text-foreground">{content}</span>
						</div>
					);
				})}
			</div>
		</StepBox>
	);
}

function toolContentText(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(toolContentText).filter(Boolean).join("\n");
	if (!value || typeof value !== "object") return "";
	const record = value as Record<string, unknown>;
	for (const key of ["text", "content", "output", "data"]) {
		const text = toolContentText(record[key]);
		if (text) return text;
	}
	return "";
}

/**
 * A tool's arguments or answer, as JSON.
 *
 * A payload the daemon could not store arrives as a stand-in object rather than as
 * the real thing, and printing that stand-in as if it were the tool's answer would
 * be a small lie with a confusing shape. It is recognized and said plainly instead.
 * An object past the cap may keep its short fields: those are shown, under a
 * note that its long text was left out.
 */
function JsonPayload({ label, value, aside }: { label: string; value: unknown; aside?: string }) {
	const { note, kept } = useMemo(() => payloadCap(value), [value]);
	const text = useMemo(() => (kept === undefined ? "" : formatJson(kept)), [kept]);

	return (
		<StepBox data-tool-box="json">
			<ChatBoxHeader
				icon={<ToolBoxJson aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />}
				label={aside ? (
					<>
						<span className="shrink-0">{label}</span>
						<span className="ml-auto min-w-0 self-center truncate pl-2.5 text-xs">{aside}</span>
					</>
				) : label}
				copyText={kept === undefined ? undefined : text}
				copyLabel={`Copy ${label.toLowerCase()}`}
			/>
			{note ? (
				<p
					className={cn(
						"px-3 pt-1 text-xs leading-relaxed text-muted-foreground",
						kept === undefined ? "pb-3" : "pb-1",
					)}
				>
					{note}
				</p>
			) : null}
			{kept === undefined ? null : (
				<pre data-no-swipe-nav="" className="scrollbar-none max-h-56 overflow-auto px-3 pt-1 pb-3">
					<code className="font-mono text-xs leading-normal text-foreground">
						<HighlightedCode code={text} language="json" />
					</code>
				</pre>
			)}
		</StepBox>
	);
}

const PAYLOAD_CAP_KEYS = new Set(["truncated", "bytes", "note"]);

/**
 * What to show of a payload: the payload, the daemon's stand-in for one past its
 * cap as a note, or the short fields an over-cap object kept with a note.
 */
function payloadCap(value: unknown): { note?: string; kept?: unknown } {
	if (!value || typeof value !== "object" || Array.isArray(value)) return { kept: value };
	const record = value as Record<string, unknown>;
	if (record.truncated !== true) return { kept: value };
	const bytes = typeof record.bytes === "number" ? ` (${formatBytes(record.bytes)})` : "";
	const rest = Object.fromEntries(Object.entries(record).filter(([key]) => !PAYLOAD_CAP_KEYS.has(key)));
	if (Object.keys(rest).length === 0) {
		return { note: `This payload${bytes} was larger than Orchestrator stores, so it was not kept.` };
	}
	return { note: `This payload${bytes} was larger than Orchestrator stores, so its long text was left out.`, kept: rest };
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatJson(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value, null, 2) ?? String(value);
	} catch {
		return String(value);
	}
}

/** The most recent line of a progress stream, for the collapsed row. */
function lastLine(text: string): string {
	const lines = text.trimEnd().split("\n");
	return lines[lines.length - 1] ?? "";
}

/* -------------------------------------------------------------------------- */
/* auto review                                                                 */
/* -------------------------------------------------------------------------- */

/** Only a risk worth stopping on takes a color; the rest read as the row's own detail. */
const ALARMING_RISK = new Set(["high", "critical"]);

/**
 * A decision the provider made instead of asking.
 *
 * This is not an approval card and must not read like one: nobody was asked, and
 * there is nothing to answer. What the row owes the user is the fact that a decision
 * was taken on their behalf, what it allowed, and — reachable rather than shouted —
 * the reasoning that allowed it. It is a step line like the calls around it: what
 * was decided and at what risk, opening onto the command and the reasoning. Denials
 * are called out more loudly than approvals, because a denial is why something the
 * user expected did not happen.
 */
function AutoReviewRow({ activity }: { activity: ConversationActivity }) {
	const [open, setOpen] = useState(false);
	const reducedMotion = useReducedMotion();
	const detail = activity.detail;
	const denied = (detail?.status ?? "").toLowerCase().includes("den");
	const Icon = denied ? ShieldX : ShieldCheck;
	const paths = reviewedPaths(activity);
	const command = detail?.command || activity.summary;
	const risk = detail?.riskLevel;
	const hasMeta = Boolean(detail?.cwd || detail?.host || paths.length || detail?.decisionSource);
	const hasBody = Boolean(command || detail?.rationale || hasMeta);
	// Said in full rather than implied by the label: "auto-approved" alone leaves it
	// ambiguous whether the user set something up that did this.
	const onYourBehalf = denied
		? "The agent asked to do this and the provider declined on your behalf. You were not asked."
		: "The agent asked to do this and the provider allowed it on your behalf. You were not asked.";

	return (
		<div className="flex min-w-0 max-w-full flex-col">
			<Pressable
				onClick={() => setOpen((prev) => !prev)}
				disabled={!hasBody}
				aria-expanded={hasBody ? open : undefined}
				className={cn(ACTIVITY_SUMMARY_BUTTON_CLASS, "activity-row-toggle", !hasBody && "cursor-default")}
			>
				<Icon
					aria-hidden="true"
					className={cn("size-icon-xs shrink-0", denied ? "text-destructive" : "activity-row-icon text-passive")}
				/>
				<strong className="shrink-0 text-xs font-medium text-foreground" title={onYourBehalf}>
					{denied ? "Auto-declined" : "Auto-approved"}
				</strong>
				{activity.summary ? (() => {
					const cmd = ranCommand(detail);
					const longOrChained = Boolean(cmd && (cmd.length > 48 || /(?:&&|\|\||\||\n)/.test(cmd)));
					const summarized = longOrChained && cmd ? describeCommandStep(cmd) : undefined;
					const shown = summarized
						? [
							summarized.done,
							summarized.site,
							summarized.target,
							summarized.extraCount ? `+${summarized.extraCount}` : undefined,
						].filter(Boolean).join(" ")
						: shortenPaths(activity.summary);
					return (
						<span
							data-step-chip="target"
							className={cn(STEP_TARGET_CHIP_CLASS, "max-w-[18rem]", !summarized && "font-mono")}
							title={activity.summary}
						>
							<span className="min-w-0 truncate">{shown}</span>
						</span>
					);
				})() : null}
				{risk ? (
					<span
						className={cn(
							"shrink-0 text-xs",
							ALARMING_RISK.has(risk.toLowerCase()) ? "text-destructive" : "activity-row-target text-muted-foreground",
						)}
						title={`Risk assessed as ${risk}`}
					>
						{risk} risk
					</span>
				) : null}
				{hasBody ? (
					<ChevronRight
						aria-hidden="true"
						className={cn(
							"size-icon-xs shrink-0 text-passive transition-transform group-hover/run:text-muted-foreground",
							open && "rotate-90",
						)}
					/>
				) : null}
			</Pressable>

			<AnimatePresence initial={false}>
				{open && hasBody ? (
					<motion.div
						initial={{ height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={{ height: 0, opacity: 0 }}
						transition={{ duration: reducedMotion ? 0 : MOTION_S.moderate, ease: EASE_OUT }}
						className="overflow-hidden"
					>
						<div className="flex min-w-0 flex-col gap-1 pb-1 pl-5">
							<p className="sr-only">{onYourBehalf}</p>
							{command ? (
								<p className="whitespace-pre-wrap break-all font-mono text-caption leading-relaxed text-muted-foreground">{command}</p>
							) : null}
							{detail?.rationale ? (
								<p className="text-xs leading-relaxed text-muted-foreground">{detail.rationale}</p>
							) : null}
							{hasMeta ? (
								<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-caption leading-relaxed text-muted-foreground">
									{detail?.cwd ? (
										<>
											<dt className="text-passive">cwd</dt>
											<dd className="min-w-0 break-all">{shortenPaths(detail.cwd)}</dd>
										</>
									) : null}
									{detail?.host ? (
										<>
											<dt className="text-passive">host</dt>
											<dd className="min-w-0 break-all">{detail.host}</dd>
										</>
									) : null}
									{paths.length ? (
										<>
											<dt className="text-passive">files</dt>
											<dd className="flex min-w-0 flex-wrap gap-1 font-sans">
												{paths.map((path) => {
													const named = namedPath(path, undefined, { known: true });
													return named ? (
														<Tooltip key={path}>
															<TooltipTrigger asChild>
																<StepChipView chip={{ kind: named.kind, path, text: shortenPaths(path) }} />
															</TooltipTrigger>
															<TooltipContent side="top" className="max-w-[min(28rem,90vw)] font-mono text-caption font-normal">
																{shortenPaths(path)}
															</TooltipContent>
														</Tooltip>
													) : (
														<span key={path} className="break-all font-mono">{shortenPaths(path)}</span>
													);
												})}
											</dd>
										</>
									) : null}
									{detail?.decisionSource ? (
										<>
											<dt className="text-passive">decided by</dt>
											<dd>
												{/* A model making the call is a materially different thing to be
												    told than a policy rule matching, so the provider's own word
												    for it is carried rather than flattened to "automatically". */}
												{detail.decisionSource}
												{detail.durationMs !== undefined && detail.durationMs > 0
													? ` · ${formatDecisionDuration(detail.durationMs)}`
													: ""}
											</dd>
										</>
									) : null}
								</dl>
							) : null}
						</div>
					</motion.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}

/* -------------------------------------------------------------------------- */
/* system events                                                               */
/* -------------------------------------------------------------------------- */

/** A provider's note that another model answered. Never drawn: the model picker already names that model. */
export function isModelReroute(item: ConversationItem): boolean {
	return item.kind === "activity" && item.detail?.event === "model.rerouted";
}

/**
 * A provider error item — reconnect storms, credit exhaustion, and similar.
 *
 * Codex (and peers) often put the whole JSON envelope in `message` / `summary`.
 * Rendering that as a generic activity label made one long unbreakable line that
 * widened the chat column under the sidebars, and five reconnect attempts painted
 * five walls of red JSON. This row unwraps the human parts and always wraps inside
 * the column.
 *
 * Not a live region: the turn's end is announced on its own (TurnEndAnnouncement), and the
 * controller banner announces a terminal failure. Marking every historical
 * reconnect row as `role="alert"` would interrupt a screen reader once per attempt.
 */
function ErrorActivityRow({ activity }: { activity: ConversationActivity }) {
	const { headline, detail } = providerErrorCopy(activity);
	const actionUrl = String(activity.detail?.actionUrl ?? "").trim();
	const standaloneActionUrl = actionUrl && !detail?.includes(actionUrl) ? actionUrl : undefined;
	return (
		<div className="flex min-w-0 max-w-full items-baseline overflow-hidden py-0.5 text-xs leading-snug text-muted-foreground">
			<span className="wrap-anywhere min-w-0 whitespace-pre-wrap">
				<span>{linkifiedProviderErrorText(headline)}</span>
				{detail ? (
					<>
						{" — "}
						<span className="text-passive">{linkifiedProviderErrorText(detail)}</span>
					</>
				) : null}
				{standaloneActionUrl ? (
					<>
						{detail ? " " : " — "}
						{isWebLink(standaloneActionUrl) ? (
							<ProviderErrorLink href={standaloneActionUrl} />
						) : (
							<span className="text-passive">{standaloneActionUrl}</span>
						)}
					</>
				) : null}
			</span>
		</div>
	);
}

const providerErrorWebUrlPattern = /\bhttps?:\/\/[^\s<>"'`]+/giu;
const trailingProviderUrlPunctuation = /[),.;!?}\]]+$/u;

function ProviderErrorLink({ href }: { href: string }) {
	const bubbles = useContext(BubbleReplies);
	return (
		<AppLink
			href={href}
			target="_blank"
			rel="noreferrer noopener"
			onClick={(event) => {
				event.preventDefault();
				void openLinkInSystemBrowser(href);
			}}
			// In a bot's chat a bare address reads as its site's chip, as it does in a reply; the whole
			// address is its tooltip and name, so two pages on one site tell apart.
			{...(bubbles
				? { "data-link-chip": "", className: LINK_CHIP_CLASS, title: href, "aria-label": href }
				: { className: "text-markdown-link underline decoration-markdown-link/45 underline-offset-2 transition-colors hover:text-markdown-link-hover hover:decoration-markdown-link-hover/75" })}
		>
			{bubbles ? <LinkSiteChipContent url={href} untrusted /> : href}
		</AppLink>
	);
}

/** Render provider prose verbatim, activating only literal HTTP(S) URLs. */
function linkifiedProviderErrorText(text: string): ReactNode[] {
	const parts: ReactNode[] = [];
	let cursor = 0;
	for (const match of text.matchAll(providerErrorWebUrlPattern)) {
		const start = match.index;
		const rawUrl = match[0];
		const href = rawUrl.replace(trailingProviderUrlPunctuation, "");
		if (start > cursor) parts.push(text.slice(cursor, start));
		if (href && isWebLink(href)) {
			parts.push(<ProviderErrorLink key={`${start}-${href}`} href={href} />);
			if (href.length < rawUrl.length) parts.push(rawUrl.slice(href.length));
		} else {
			parts.push(rawUrl);
		}
		cursor = start + rawUrl.length;
	}
	if (cursor < text.length) parts.push(text.slice(cursor));
	return parts;
}

/**
 * Prefer the provider's short status line and `additionalDetails` over a raw JSON
 * dump. Falls back to the stored text when it is already plain language.
 */
export function providerErrorCopy(activity: ConversationActivity): {
	headline: string;
	detail?: string;
} {
	const candidates = [activity.detail?.message, activity.summary, activity.detail?.error];
	for (const candidate of candidates) {
		const raw = String(candidate ?? "").trim();
		if (!raw) continue;
		const unwrapped = unwrapProviderErrorJson(raw);
		if (unwrapped) return unwrapped;
	}

	const headline = String(activity.detail?.message ?? activity.summary ?? "").trim();
	const extra = String(activity.detail?.error ?? "").trim();
	if (!headline) return { headline: extra || "Provider error" };
	if (extra && extra !== headline) return { headline, detail: extra };
	return { headline };
}

function unwrapProviderErrorJson(raw: string): { headline: string; detail?: string } | undefined {
	const parsed = parseJsonObjectSuffix(raw);
	const err = parsed
		? parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
			? (parsed.error as Record<string, unknown>)
			: parsed
		: undefined;
	const message =
		typeof err?.message === "string"
			? err.message.trim()
			: readJsonStringField(raw, "message");
	const additional =
		typeof err?.additionalDetails === "string"
			? err.additionalDetails.trim()
			: readJsonStringField(raw, "additionalDetails");
	if (!message && !additional) return undefined;
	if (message && additional && additional !== message) {
		return { headline: message, detail: additional };
	}
	return { headline: message || additional };
}

/** Read a complete string field from an envelope whose trailing JSON was truncated. */
function readJsonStringField(raw: string, field: "message" | "additionalDetails"): string {
	const match = new RegExp(`"${field}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`).exec(raw);
	if (!match?.[1]) return "";
	try {
		const value = JSON.parse(match[1]) as unknown;
		return typeof value === "string" ? value.trim() : "";
	} catch {
		return "";
	}
}

/** AO used to persist `provider error: {…}`; parse the JSON object even when prefixed. */
function parseJsonObjectSuffix(raw: string): Record<string, unknown> | undefined {
	const start = raw.indexOf("{");
	if (start < 0) return undefined;
	const slice = raw.slice(start).trim();
	const asObject = (value: unknown): Record<string, unknown> | undefined => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		return value as Record<string, unknown>;
	};
	try {
		return asObject(JSON.parse(slice));
	} catch {
		const end = slice.lastIndexOf("}");
		if (end <= 0) return undefined;
		try {
			return asObject(JSON.parse(slice.slice(0, end + 1)));
		} catch {
			return undefined;
		}
	}
}

/**
 * Where the provider stopped accepting work until someone signs in.
 *
 * The banner above the timeline is what the user acts on; this row is the record of
 * when it happened, so a turn that failed for this reason is not left looking like an
 * ordinary failure.
 */
/** Whole seconds for a short duration, minutes and seconds past a minute. */
function setupDuration(durationMs: number): { minutes: number; seconds: number } {
	const total = Math.max(0, Math.round(durationMs / 1000));
	return { minutes: Math.floor(total / 60), seconds: total % 60 };
}

/**
 * How the project's Setup commands (Project settings > Scripts) ended, before
 * the agent started. Compact like the other system rows; the failed step's
 * output (the tail the worker kept, already redacted) opens below it in
 * monospace. Workers that publish workspace.script.step events get the
 * ScriptRunPanel instead; this row stays for workers that predate them.
 */
function ProjectSetupRow({ activity }: { activity: ConversationActivity }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const detail = activity.detail;
	const status = detail?.setupStatus ?? (activity.status === "completed" ? "succeeded" : "failed");
	const step = detail?.setupStep ?? 1;
	const duration = typeof detail?.durationMs === "number" ? setupDuration(detail.durationMs) : undefined;
	const durationText = duration
		? duration.minutes > 0
			? t("chat.projectSetup.durationMinutes", { minutes: duration.minutes, seconds: duration.seconds })
			: t("chat.projectSetup.durationSeconds", { seconds: duration.seconds })
		: undefined;
	const headline = status === "succeeded"
		? durationText ? t("chat.projectSetup.succeededIn", { duration: durationText }) : t("chat.projectSetup.succeeded")
		: status === "timed_out"
			? t("chat.projectSetup.timedOut", { step })
			: typeof detail?.exitCode === "number" && detail.exitCode >= 0
				? t("chat.projectSetup.failedWithCode", { step, code: detail.exitCode })
				: t("chat.projectSetup.failed", { step });
	const failed = status !== "succeeded";
	const stepOutput = detail?.output?.trim() ? stripAnsi(detail.output) : undefined;
	// The failed step's command, who and where it ran, and its full log, one
	// fact per line above its output.
	const setupFailure = failed ? detail?.setupFailure : undefined;
	const contextLines: string[] = [];
	if (setupFailure?.command) contextLines.push(t("chat.projectSetup.stepCommand", { step, command: setupFailure.command }));
	if (setupFailure?.user) {
		contextLines.push(setupFailure.groups?.length
			? t("chat.projectSetup.ranAsWithGroups", { user: setupFailure.user, groups: setupFailure.groups.join(" ") })
			: t("chat.projectSetup.ranAs", { user: setupFailure.user }));
	}
	if (setupFailure?.dir) contextLines.push(t("chat.projectSetup.ranIn", { dir: setupFailure.dir }));
	if (setupFailure?.logPath) contextLines.push(t("chat.projectSetup.fullOutput", { path: setupFailure.logPath }));
	const context = contextLines.join("\n");
	const output = context ? (stepOutput ? `${context}\n\n${stepOutput}` : context) : stepOutput;
	const hint = failed ? detail?.setupHint?.trim() : undefined;
	const Icon = failed ? CircleAlert : SquareTerminal;
	return (
		<div className={cn("flex flex-col gap-1.5 rounded-md border bg-surface/60 px-3 py-2", failed ? "border-destructive/40" : "border-border")} data-testid="project-setup-row">
			<div className="flex items-center gap-2.5">
				<Icon aria-hidden="true" className={cn("size-icon-sm shrink-0", failed ? "text-destructive" : "text-muted-foreground")} />
				<span className={cn("min-w-0 flex-1 text-xs", failed ? "text-destructive" : "text-foreground")}>{headline}</span>
				{output ? (
					<Pressable
						aria-expanded={expanded}
						className="inline-flex shrink-0 items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground"
						onClick={() => setExpanded((value) => !value)}
					>
						{expanded ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronRight aria-hidden="true" className="size-icon-sm" />}
						{expanded ? t("chat.projectSetup.hideOutput") : t("chat.projectSetup.showOutput")}
					</Pressable>
				) : null}
			</div>
			{hint ? <p className="pl-6 text-xs text-muted-foreground">{hint}</p> : null}
			{output && expanded ? (
				<pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[var(--radius-panel)] border border-border bg-background px-3 py-2.5 font-mono text-label leading-normal text-muted-foreground select-text">{output}</pre>
			) : null}
		</div>
	);
}

/** Where an account switch stopped the turn: not a failure, the conversation
 * continues on the new account with the next message. */
function AccountSwitchedRow({ accountId }: { accountId?: string }) {
	const { t } = useTranslation();
	const label = useAgentAccountLabel(true, useContext(ChatHostId));
	return <TwoRowTimelineMarker message={t("chat.accountSwitched", { email: label(accountId) })} detail={t("chat.accountSwitchedDetail")} wrapDetail />;
}

/** Orchestrator V2: a tell, or background updates the user turned on, drawn as one of the orchestrator's own replies. */
function OrchestratorMessageRow({ activity, message }: { activity: ConversationActivity; message: OrchestratorMessageDetail }) {
	const text = orchestratorMessageText(message);
	const reply: ConversationMessage = {
		kind: "message", id: activity.id, turnId: activity.turnId, sequence: activity.sequence, revision: activity.revision,
		role: "assistant", origin: "provider", streaming: false, createdAt: activity.createdAt, text,
	};
	return <div data-orchestrator-message={message.kind}><AssistantMessage message={reply} showCopy /></div>;
}

const SlackNeeded = lazy(() => import("./SlackOffer").then((module) => ({ default: module.SlackNeeded })));

function SlackNeededRow() {
	const projectId = useContext(ChatProject);
	const hostId = useContext(ChatHostId);
	return projectId ? <Suspense fallback={null}><SlackNeeded projectId={projectId} hostId={hostId} /></Suspense> : null;
}

function SlackSentRow({ sent }: { sent: SlackSent }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const [clipped, setClipped] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const textId = useId();
	useLayoutEffect(() => {
		const element = box.current;
		if (!element || expanded) return;
		const measure = () => setClipped(element.scrollHeight > element.clientHeight);
		measure();
		const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
		observer?.observe(element);
		return () => observer?.disconnect();
	}, [sent.text, expanded]);
	return (
		<div className="flex min-w-0 flex-col gap-1.5 py-1" data-slack-sent="">
			<p className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
				<Slack aria-hidden="true" className="size-icon-sm shrink-0" />
				<span className="min-w-0 truncate">{sent.to === "me" ? t("chat.slack.sentToYou") : t("chat.slack.sentTo", { to: sent.to })}</span>
			</p>
			{sent.text ? (
				<div className="flex min-w-0 flex-col items-start gap-1 border-l-2 border-border pl-3">
					<div className={cn("w-full min-w-0", !expanded && "max-h-40 overflow-hidden")} id={textId} ref={box}>
						<ChatMarkdown inertImages safeOrigin text={sent.text} />
					</div>
					{clipped ? <div className="text-xs text-muted-foreground"><Button aria-controls={textId} aria-expanded={expanded} onClick={() => setExpanded(!expanded)} type="button" variant="link">{t(expanded ? "chat.fileAnnotationShowLess" : "chat.fileAnnotationShowMore")}</Button></div> : null}
				</div>
			) : null}
		</div>
	);
}

function AccountHandoffRow({ accountId, retry }: { accountId?: string; retry?: "sent" | "skipped" }) {
	const { t } = useTranslation();
	const label = useAgentAccountLabel();
	const detail = retry === "sent" ? t("chat.accountHandoffRetried") : retry === "skipped" ? t("chat.accountHandoffNotRetried") : undefined;
	return <TwoRowTimelineMarker message={t("chat.accountHandoff", { email: label(accountId) })} detail={detail} wrapDetail />;
}

function ReauthRow({ activity }: { activity: ConversationActivity }) {
	return (
		<div className="flex items-start gap-2.5 rounded-md border border-destructive/40 bg-surface px-3 py-2">
			<KeyRound aria-hidden="true" className="mt-px size-icon-sm shrink-0 text-destructive" />
			<div className="flex min-w-0 flex-col gap-0.5">
				<strong className="text-xs font-medium text-destructive">
					The provider asked you to sign in again
				</strong>
				{activity.detail?.reason ? (
					<span className="text-xs leading-snug text-muted-foreground">
						{activity.detail.reason}
					</span>
				) : null}
			</div>
		</div>
	);
}

/** A lone reply draws as the message it answers; other annotations as their chips. */
function SentQuote({ annotations, onSelect, className }: {
	annotations: readonly ChatAnnotationSummaryItem[];
	onSelect?: (annotation: ChatAnnotationSummaryItem) => void;
	className?: string;
}) {
	if (annotations.length === 1 && annotations[0].id?.startsWith(REPLY_PREFIX) && !annotations[0].comment) {
		return (
			<div className={cn("min-w-0 max-w-[min(78%,560px)]", className)} data-bot-reply-quote="">
				<BotReplyPreview quote={annotations[0]} onSelect={onSelect} />
			</div>
		);
	}
	return annotations.length > 0 ? <SentAnnotations annotations={annotations} onSelect={onSelect} className={className} /> : null;
}

/**
 * Guidance the user delivered into a turn that was already running.
 *
 * Drawn as the user's own words, because they are — the daemon records it as an
 * activity only because a message would have opened a second turn. It carries a
 * marker rather than looking identical to an ordinary message: a reader scrolling
 * back needs to see that this arrived mid-turn, since it explains why the agent
 * changed course without a new exchange starting.
 */

export function parseSteerContent(activity: ConversationActivity) {
	const annotations = steerAnnotations(activity.detail?.content);
	const rawText = withoutAnnotationPlaceholder(activity.detail?.text ?? activity.summary, annotations.length);
	const carried = parseArtifactCommentMessage(rawText);
	const text = carried ? carried.message : rawText;
	const senderSessionId = activity.detail?.senderSessionId?.trim();
	const visibleText = senderSessionId ? stripSteerSenderPrefix(text, senderSessionId) : humanVisibleText(text);
	const { body, attachments, names: stagedNames } = stagedAttachmentParts(visibleText);
	const cloudAttachments = activity.detail?.cloudAttachments ?? [];
	let stagedImagesToMatch = attachments.filter((path) => IMAGE_ATTACHMENT_PATH.test(path)).length;
	const remainingContent = (activity.detail?.content ?? []).filter((item) => {
		if (item.type === "excerpt" || item.type === "file_reference") return false;
		if (item.type !== "image" || stagedImagesToMatch === 0) return true;
		stagedImagesToMatch -= 1;
		return false;
	});
	const hasLeadMedia = Boolean(carried) || annotations.length > 0 || attachments.length > 0 || cloudAttachments.length > 0 || remainingContent.length > 0;
	const showBubble = Boolean(body) || !hasLeadMedia;
	const comment = annotations.find((annotation) => annotation.comment)?.comment ?? firstOwnComment(carried?.batches);
	return { comment, annotations, carried, senderSessionId, body, attachments, stagedNames, cloudAttachments, remainingContent, hasLeadMedia, showBubble };
}

export function steerActivityClusterShape(activity: ConversationActivity): { showBubble: boolean; hasLeadMedia: boolean } {
	const { showBubble, hasLeadMedia } = parseSteerContent(activity);
	return { showBubble, hasLeadMedia };
}

export function SteerMessage({
	activity,
	sessionId,
	apiBaseUrl = getApiBaseUrl(),
	onSelectAnnotation,
	joinedAbove = false,
	compactGapAbove = joinedAbove,
	hideFooter = false,
}: {
	activity: ConversationActivity;
	sessionId: string;
	apiBaseUrl?: string | null;
	onSelectAnnotation?: (annotation: { text: string; messageId?: string; revision?: number }) => void;
	joinedAbove?: boolean;
	compactGapAbove?: boolean;
	hideFooter?: boolean;
}) {
	const { t } = useTranslation();
	const slackPlace = slackPlaceOf(activity.detail ?? {});
	const fromSlack = slackPlace !== undefined;
	const showAuthors = useContext(ShowMessageAuthors);
	const authorName = showAuthors || fromSlack ? activity.detail?.authorName : undefined;
	const steerDelete = useContext(PendingSteerDelete);
	const [deleteError, setDeleteError] = useState<string>();
	const queuedTurnId = activity.detail?.pending ? activity.detail.queuedTurnId : undefined;
	const deletableTurnId = queuedTurnId && steerDelete?.canDelete(queuedTurnId) ? queuedTurnId : undefined;
	const deleting = Boolean(deletableTurnId && steerDelete?.deletingTurnId === deletableTurnId);
	// A bubbles chat sends every message straight in, so "Steered" marks nothing there.
	const bubbleChat = useContext(BubbleReplies);
	const {
		annotations,
		carried,
		senderSessionId,
		body,
		attachments,
		stagedNames,
		cloudAttachments,
		remainingContent,
		showBubble,
	} = parseSteerContent(activity);
	const senderProjectId = activity.detail?.senderProjectId?.trim();
	const senderLabel = activity.detail?.senderDisplayName?.trim() || senderSessionId;
	// From another AO session, or from the orchestrator that spawned this one (a Cloud
	// orchestrator's message steered into a busy worker names only its label).
	const automationSteer = Boolean(senderSessionId) || (activity.detail?.origin === "automation" && Boolean(senderLabel));
	const senderHref = senderSessionId && senderProjectId
		? `ao://sessions/${encodeURIComponent(senderProjectId)}/${encodeURIComponent(senderSessionId)}`
		: undefined;
	// Only the person's own steer is marked; a steer from another session is not theirs.
	const renderText = useUserTextRenderer(sessionId, body, attachments, apiBaseUrl, activity.detail?.mentions);
	// Guidance that tags people started an aside: a dashed box, as a message.
	const asideShown = useAsideMarker(activity.detail?.asideId);
	const aside = asideShown && !senderSessionId ? activity.detail?.asideId : undefined;
	const automationBody = (
		<>
			{body ? (
				<ChatMarkdown text={body} muted className="whitespace-pre-wrap text-sm leading-relaxed" />
			) : null}
				{annotations.length > 0 ? <SentAnnotations annotations={annotations} onSelect={onSelectAnnotation} className={cn("max-w-full items-start", body && "mt-2")} /> : null}
				<StagedAttachmentItems
					paths={attachments}
					names={stagedNames}
					sessionId={sessionId}
					apiBaseUrl={apiBaseUrl}
					ariaLabel="Steered attachments"
					className={cn((body || annotations.length > 0) && "mt-2")}
				/>
				<CloudMessageAttachments attachments={cloudAttachments} className={cn((body || annotations.length > 0) && "mt-2")} />
				<ConversationContentItems
					content={remainingContent}
					ariaLabel={attachments.length > 0 ? "Steered content" : "Steered attachments"}
					imageLabel="Image"
					imageAlt={(position) => `Steered attachment ${position}`}
					className={cn((body || attachments.length > 0) && "mt-2")}
				/>
		</>
	);
	// A steer shown as a bubble: no aside box, no artifact-comment line, none from another session or an automation.
	const steerBubble = bubbleChat && !aside && !carried && !automationSteer && !senderSessionId;
	const suppressFooter = hideFooter && !automationSteer && !activity.detail?.deliveredBeforeDelete && !activity.detail?.pending;
	return (
		<div
			className={cn("relative flex flex-col gap-1", automationSteer ? "items-stretch" : "items-end", !bubbleChat && compactGapAbove && "-mt-1.5")}
			data-bubble-user={steerBubble ? "" : undefined}
			data-chat-focus-id={activity.id}
		>
			{carried ? carried.batches.map((batch, index) => <ArtifactCommentsLine batch={batch} createdAt={activity.createdAt} key={`${index}:${batch.path}`} />) : null}
			{automationSteer ? (
				<AutomationMessageFrame
					label={
						<>
							Steered by{" "}
							{senderHref ? (
								<SessionLabelLink href={senderHref} className="relative z-10 font-medium text-foreground">
									{senderLabel}
								</SessionLabelLink>
							) : (
								<span className="font-medium text-foreground">{senderLabel}</span>
							)}
						</>
					}
					createdAt={activity.createdAt}
					icon="steer"
				>
					{automationBody}
				</AutomationMessageFrame>
			) : (
				<>
					{(authorName || fromSlack) && (!joinedAbove || bubbleChat) ? (
						<span className="flex max-w-full min-w-0 items-center gap-1.5 px-1 text-xs text-muted-foreground">
							{authorName ? <span className="min-w-0 truncate" data-chat-message-author>{authorName}</span> : null}
							{fromSlack ? <span className="min-w-0 truncate">{slackPlaceLabel(t, slackPlace)}</span> : null}
						</span>
					) : null}
					{/* As on a sent message: attachments above the text, outside its bubble. */}
					<SentQuote annotations={annotations} onSelect={onSelectAnnotation} />
					{attachments.length > 0 || cloudAttachments.length > 0 || remainingContent.length > 0 ? (
						<AttachmentStrip>
							<StagedAttachmentItems
								paths={attachments}
								names={stagedNames}
								sessionId={sessionId}
								apiBaseUrl={apiBaseUrl}
								ariaLabel="Steered attachments"
								className="contents"
							/>
							<CloudMessageAttachments attachments={cloudAttachments} className="contents" />
							<ConversationContentItems
								content={remainingContent}
								ariaLabel={attachments.length > 0 ? "Steered content" : "Steered attachments"}
								imageLabel="Image"
								imageAlt={(position) => `Steered attachment ${position}`}
								className="contents"
							/>
						</AttachmentStrip>
					) : null}
					{aside ? (
						<div className="flex max-w-[min(78%,560px)] flex-col items-start gap-1" data-chat-aside={aside}>
							<div className={cn(asideBoxClass(), "break-words")} data-chat-aside-box="">
								{body ? (
									<MentionTintContext.Provider value={NO_MENTION_TINT}>
										<div className={USER_BODY_CLASS} onCopy={(event) => copyWholeMessageAsTyped(event, body)}>
											<UserMarkdown text={body} renderText={renderText} />
										</div>
									</MentionTintContext.Provider>
								) : null}
							</div>
						</div>
					) : showBubble ? (
						<BubbleMenu text={bubbleChat ? body : undefined}>
						<div className={cn("w-fit max-w-[min(78%,560px)] break-words bg-raised text-foreground", CHAT_BUBBLE_SHAPE)} data-chat-focus-bubble="" data-bubble-side="user" ref={bubbleChat ? tightBubbleRef : undefined}>
							{body ? (
								<div className={USER_BODY_CLASS} onCopy={(event) => copyWholeMessageAsTyped(event, body)}>
									<UserMarkdown text={body} renderText={renderText} />
								</div>
							) : null}
						</div>
						</BubbleMenu>
					) : null}
				</>
			)}
			{bubbleChat && !automationSteer && !activity.detail?.deliveredBeforeDelete ? (
				activity.detail?.pending ? <span className="sr-only">{t("chat.steer.pending")}</span> : null
			) : suppressFooter ? null : (
			<span className="flex items-center gap-1 text-xs text-muted-foreground">
				<CornerDownRight aria-hidden="true" className="size-icon-xs" />
				{activity.detail?.deliveredBeforeDelete
					? "Steered: the agent took it before your delete could stop it"
					: activity.detail?.pending ? t(deleting ? "deleteSession.deleting" : "chat.steer.pending") : "Steered"}
				{deletableTurnId ? (
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="destructive-ghost"
								size="icon-xs"
								// The row keeps its height when the agent takes the steer.
								className="-my-1"
								disabled={deleting}
								onClick={() => {
									setDeleteError(undefined);
									steerDelete?.onDelete(deletableTurnId).catch((error: unknown) => setDeleteError(apiErrorMessage(error, t("chat.steer.deleteFailed"))));
								}}
								aria-label={t("chat.steer.delete")}
							>
								<Trash2 aria-hidden="true" className="size-icon-xs" />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("chat.steer.delete")}</TooltipContent>
					</Tooltip>
				) : null}
			</span>
			)}
			{deletableTurnId && deleteError ? <p role="alert" className="text-xs text-destructive">{deleteError}</p> : null}
		</div>
	);
}

export function stripSteerSenderPrefix(text: string, senderSessionId: string): string {
	const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	// AO Cloud names a worker in the prefix by the first 8 hex digits of its session id.
	const short = /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(senderSessionId) ? senderSessionId.replaceAll("-", "").slice(0, 8) : undefined;
	const ids = short ? `(?:${escape(senderSessionId)}|${escape(short)})` : escape(senderSessionId);
	const prefix = new RegExp(`^(?:\\[(?:from|via) (?:worker\\s+)?${ids}(?:\\s+"[^"]*")?\\]\\s*)+`);
	return text.replace(prefix, "");
}

/* -------------------------------------------------------------------------- */
/* approval                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * A decision the agent is blocked on.
 *
 * Decisions come from `activity.decisions` — the provider's own list — never from
 * a fixed set. The UI still presents common permission choices with AO/Codex copy
 * so provider-flavored labels do not leak into the chat surface.
 */
export function ApprovalCard({
	activity,
	onDecide,
	busy,
	lockedReason,
	embedded,
}: {
	activity: ConversationActivity;
	onDecide?: (requestId: string, decisionId: string) => void;
	busy?: boolean;
	lockedReason?: string;
	/** Render inside the shared chat composer instead of drawing another card shell. */
	embedded?: boolean;
}) {
	const resolved = activity.status !== "pending";
	const decisions = orderedApprovalDecisions(activity.decisions ?? []);
	const detail = activity.detail;
	const command = detail?.command ?? activity.summary;
	const subjectKind = approvalSubjectKind(activity);
	const rejectOnceDecision = decisions.find(
		(decision) => approvalDecisionKind(decision) === "reject_once",
	);
	const denyDecision =
		rejectOnceDecision ??
		decisions.find((decision) => approvalDecisionKind(decision) === "reject_always");
	const allowOnceDecision = decisions.find(
		(decision) => approvalDecisionKind(decision) === "allow_once",
	);
	const alternateAllowDecisions = allowOnceDecision
		? decisions.filter((decision) => approvalDecisionKind(decision) === "allow_always")
		: [];
	const otherDecisions = decisions.filter(
		(decision) =>
			decision !== denyDecision &&
			decision !== allowOnceDecision &&
			!alternateAllowDecisions.includes(decision),
	);
	// Some agents ask a question through a permission request, offering each
	// answer as its own option of the same kind. A generic per-kind label would
	// render identical buttons, so a kind offered more than once keeps the
	// provider's own wording.
	const repeatedKinds = repeatedDecisionKinds(decisions);
	// A plan exit (ACP switch_mode carrying the plan) is not a command: its options are
	// the agent's own ("No, keep planning"), so they keep the agent's wording.
	const plan = approvalPlanText(activity);
	const decisionLabel = (decision: DecisionOption) =>
		(plan !== undefined || repeatedKinds.has(approvalDecisionKind(decision) ?? "")) && decision.label.trim()
			? decision.label
			: approvalDecisionLabel(decision, subjectKind);
	const subject = detail?.rawCommand ?? command;
	const question = approvalQuestion(activity);
	const reason = approvalReason(activity);
	const questionId = useId();
	const subjectId = useId();
	const lockedReasonId = useId();
	const reasonId = useId();
	const requestId = activity.requestId ?? "";
	const cardRef = useRef<HTMLDivElement>(null);
	const bodyRef = useEdgeFadeRef<HTMLDivElement>();
	const reasonRef = useEdgeFadeRef<HTMLParagraphElement>();
	const questionRef = useEdgeFadeRef<HTMLDivElement>();

	useEffect(() => {
		if (!embedded || resolved || busy || !requestId) return;
		const card = cardRef.current;
		if (card && (document.activeElement === document.body || !document.activeElement)) card.focus();
	}, [busy, embedded, requestId, resolved]);

	const actions = (
		<>
			{denyDecision ? (
				<Button
					type="button"
					variant="secondary"
					size="sm"
					shape="pill"
					disabled={busy}
					onClick={() => onDecide?.(requestId, denyDecision.id)}
				>
					{decisionLabel(denyDecision)}
					{denyDecision === rejectOnceDecision ? (
						<kbd className="rounded-full bg-foreground/10 px-1.5 py-0.5 font-sans text-caption leading-none text-muted-foreground">
							Esc
						</kbd>
					) : null}
				</Button>
			) : null}

			{allowOnceDecision ? (
				<div className="flex">
					{/* Each half rounds its own outer end, so its raised bevel follows the shape it is
					    drawn in. Two square halves clipped to a pill showed their bevels as a square
					    behind it. */}
					<Button
						type="button"
						variant="accent"
						size="sm"
						className={alternateAllowDecisions.length > 0 ? "rounded-s-full rounded-e-none" : "rounded-full"}
						disabled={busy}
						onClick={() => onDecide?.(requestId, allowOnceDecision.id)}
					>
						{decisionLabel(allowOnceDecision)}
						<kbd className="rounded-full bg-logo-accent-foreground/15 p-0.5" aria-label="Press Return">
							<CornerDownLeft aria-hidden="true" className="size-icon-xs" />
						</kbd>
					</Button>
					{alternateAllowDecisions.length > 0 ? (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button
									type="button"
									variant="accent"
									size="icon-sm"
									aria-label="More approval options"
									className="button-split-menu rounded-s-none rounded-e-full"
									disabled={busy}
								>
									<ChevronDown aria-hidden="true" className="size-icon-sm" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent
								align="end"
								side="bottom"
								className="min-w-52"
								data-approval-menu=""
								onEscapeKeyDown={(event) => event.stopPropagation()}
							>
								{alternateAllowDecisions.map((decision) => (
									<DropdownMenuItem
										key={decision.id}
										disabled={busy}
										onSelect={() => onDecide?.(activity.requestId ?? "", decision.id)}
									>
										{decisionLabel(decision)}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					) : null}
				</div>
			) : null}
			{otherDecisions.map((decision) => (
				<Button
					key={decision.id}
					type="button"
					variant="secondary"
					size="sm"
					shape="pill"
					disabled={busy}
					onClick={() => onDecide?.(requestId, decision.id)}
				>
					{decisionLabel(decision)}
				</Button>
			))}
			{decisions.length === 0 ? (
				<p className="text-xs text-warning">
					The agent offered no decisions Orchestrator can present. Open diagnostics.
				</p>
			) : null}
		</>
	);

	if (resolved) {
		return <ResolvedApprovalRow activity={activity} command={command} />;
	}

	return (
		<div
			ref={cardRef}
			role="group"
			tabIndex={-1}
			title={lockedReason}
			aria-labelledby={questionId}
			aria-describedby={[reason && reasonId, subjectId, lockedReason && lockedReasonId].filter(Boolean).join(" ")}
			className={
				embedded
					? "approval-card-embedded flex select-text flex-col gap-1.5 outline-none"
					: "cursor-chat-activity-panel approval-card flex select-text flex-col rounded-lg border border-border px-3 py-2.5"
			}
			onKeyDownCapture={(event) => {
				if (event.key === "Enter" && event.repeat) {
					event.preventDefault();
					event.stopPropagation();
				}
			}}
			onKeyDown={(event) => {
				if (busy || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
				if (event.key === "Escape" && rejectOnceDecision) {
					event.preventDefault();
					onDecide?.(requestId, rejectOnceDecision.id);
					return;
				}
				const target = event.target;
				const interactive =
					target instanceof HTMLElement &&
					Boolean(target.closest("button, a, input, textarea, select, [contenteditable='true']"));
				if (event.key === "Enter" && !event.shiftKey && !interactive && allowOnceDecision) {
					event.preventDefault();
					onDecide?.(requestId, allowOnceDecision.id);
				}
			}}
		>
			{lockedReason ? <span id={lockedReasonId} className="sr-only">{lockedReason}</span> : null}
			{embedded ? (
				<>
					{/* Laid out like the composer it stands in for: what is asked about sits where
					    a draft sits, and the question and its answers sit in the toolbar row. */}
					<div key={activity.id} ref={bodyRef} className="edge-fade scrollbar-none flex min-h-0 flex-col gap-1.5 overflow-y-auto">
						<div className="relative flex shrink-0 flex-col has-[>[aria-expanded]]:min-h-25 has-[>[aria-expanded]]:shrink" data-approval-subject="">
							<ApprovalSubject key={activity.id} id={subjectId} foldedClassName="max-h-40" className="min-h-[4.5rem] py-1 pr-8 pl-[7px]">
								{plan !== undefined ? (
									<ChatMarkdown text={plan} inertImages linkPreviews={false} className="text-sm leading-relaxed text-foreground" />
								) : (
									<pre className="m-0 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-muted-foreground">
										{subject}
									</pre>
								)}
							</ApprovalSubject>
							<CopyButton
								compact
								size="icon-xs"
								text={plan ?? subject}
								label={plan !== undefined ? "Copy plan" : "Copy command"}
								className="absolute top-0.5 right-0 [&_svg]:size-icon-sm"
							/>
						</div>
						{reason ? <p ref={reasonRef} id={reasonId} className="approval-reason edge-fade scrollbar-none shrink-0 overflow-y-auto pl-1.75 text-xs leading-relaxed break-words text-foreground">{reason}</p> : null}
					</div>
					<div className="flex min-h-7 shrink-0 flex-wrap items-center justify-end gap-1.5">
						{/* Markdown like the reply, so its code, paths and links read as they do there. */}
						<div key={activity.id} ref={questionRef} id={questionId} className="approval-question edge-fade scrollbar-none mr-auto min-w-0 overflow-y-auto">
							<ChatMarkdown text={question} inertImages linkPreviews={false} className="pl-[7px] text-sm leading-[1.4] text-foreground" />
						</div>
						{actions}
					</div>
				</>
			) : (
				<>
					<div ref={bodyRef} className="edge-fade scrollbar-none flex min-h-0 flex-col overflow-y-auto">
						{/* Markdown like the reply, so its code, paths and links read as they do there. */}
						<div ref={questionRef} id={questionId} className="approval-question edge-fade scrollbar-none shrink-0 overflow-y-auto">
							<ChatMarkdown text={question} inertImages linkPreviews={false} className="text-sm leading-[1.4] text-foreground" />
						</div>
						{reason ? <p ref={reasonRef} id={reasonId} className="approval-reason edge-fade scrollbar-none mt-1 shrink-0 overflow-y-auto break-words text-xs leading-relaxed text-foreground">{reason}</p> : null}

						<div className={cn(CHAT_BOX_CLASS, "mt-2 mb-0 shrink-0 has-[>[aria-expanded]]:min-h-32 has-[>[aria-expanded]]:shrink")}>
							{plan !== undefined ? (
								<>
									<ChatBoxHeader label="Plan" copyText={plan} copyLabel="Copy plan" />
									<ApprovalSubject key={activity.id} id={subjectId} foldedClassName="max-h-64" className="px-3 pt-1 pb-3" toggleClassName="mx-1 mb-1">
										<ChatMarkdown text={plan} inertImages linkPreviews={false} className="text-sm leading-relaxed text-foreground" />
									</ApprovalSubject>
								</>
							) : (
								<>
									<ChatBoxHeader label="Command" copyText={subject} copyLabel="Copy command" />
									<ApprovalSubject key={activity.id} id={subjectId} foldedClassName="max-h-32" className="px-3 pt-1 pb-3" toggleClassName="mx-1 mb-1">
										<pre className="m-0 whitespace-pre-wrap break-words font-mono text-xs leading-normal text-muted-foreground">
											{subject}
										</pre>
									</ApprovalSubject>
								</>
							)}
						</div>
					</div>

					<div className="mt-2 flex shrink-0 flex-wrap justify-end gap-1.5">{actions}</div>
				</>
			)}
		</div>
	);
}

function ApprovalSubject({
	id,
	foldedClassName,
	className,
	toggleClassName,
	children,
}: {
	id: string;
	foldedClassName: string;
	className: string;
	toggleClassName?: string;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const viewportRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [folds, setFolds] = useState(false);
	useEdgeFade(viewportRef);
	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		const content = contentRef.current;
		if (!viewport || !content || open) return;
		const measure = () => setFolds(viewport.scrollHeight > viewport.clientHeight + 1);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(viewport);
		observer.observe(content);
		return () => observer.disconnect();
	}, [open]);
	return (
		<>
			<div
				ref={viewportRef}
				id={id}
				className={cn("edge-fade scrollbar-none overflow-y-auto", className, open ? "max-h-96" : foldedClassName)}
			>
				<div ref={contentRef}>{children}</div>
			</div>
			{folds ? (
				<Button
					type="button"
					variant="quiet"
					size="xs"
					aria-expanded={open}
					aria-controls={id}
					onClick={() => setOpen(!open)}
					className={cn("mt-1 flex w-fit", toggleClassName)}
				>
					{t(open ? "shell.showLess" : "shell.showMore")}
					<ChevronDown
						aria-hidden="true"
						className={cn("size-icon-sm transition-transform duration-normal ease-out motion-reduce:transition-none", open && "rotate-180")}
					/>
				</Button>
			) : null}
		</>
	);
}

/** The plan an agent asks to leave plan mode with: ACP switch_mode, the plan in its input. */
function approvalPlanText(activity: ConversationActivity): string | undefined {
	if (activity.detail?.toolKind !== "switch_mode") return undefined;
	const input = activity.detail?.input;
	const plan = input && typeof input === "object" ? (input as { plan?: unknown }).plan : undefined;
	return typeof plan === "string" && plan.trim() ? plan : undefined;
}

function approvalSubjectKind(activity: ConversationActivity): ActivityKind | undefined {
	if (activity.detail?.subjectKind) return activity.detail.subjectKind;
	if (activity.detail?.method === "item/fileChange/requestApproval") return "file_change";
	if (activity.detail?.method === "item/commandExecution/requestApproval") return "command";
	return undefined;
}

/** Untrusted plain text beside the question; Codex words its reason as the question itself. */
function approvalReason(activity: ConversationActivity): string | undefined {
	return activity.detail?.protocol === "acp" ? activity.detail.reason?.trim() || undefined : undefined;
}

function approvalQuestion(activity: ConversationActivity): string {
	const asked = activity.detail?.protocol === "acp" ? undefined : activity.detail?.reason;
	return asked ?? (approvalPlanText(activity) !== undefined ? activity.detail?.command ?? activity.summary : approvalPrompt(approvalSubjectKind(activity)));
}

/** What a pending approval asks, as one line to read aloud. */
export function approvalAnnouncement(activity: ConversationActivity): string {
	if (approvalPlanText(activity) !== undefined) return approvalQuestion(activity);
	const subject = activity.detail?.rawCommand ?? activity.detail?.command ?? activity.summary;
	const sentence = (text: string) => `${text}${/[.?!:]$/.test(text) ? "" : "."}`;
	const reason = approvalReason(activity);
	return `${sentence(approvalQuestion(activity).trim())}${reason ? ` ${sentence(reason)}` : ""} ${subject.length > 200 ? `${subject.slice(0, 200)}…` : subject}`;
}

function approvalPrompt(subjectKind?: ActivityKind): string {
	if (subjectKind === "mcp_tool") return "Do you want to use this tool?";
	return subjectKind === "file_change"
		? "Do you want to allow these file changes?"
		: "Do you want to run this command?";
}

function approvalDecisionKind(decision: DecisionOption): DecisionOption["kind"] | "unknown" {
	return decision.kind ?? "unknown";
}

function approvalDecisionRank(decision: DecisionOption): number {
	switch (approvalDecisionKind(decision)) {
		case "reject_once":
			return 10;
		case "reject_always":
			return 15;
		case "allow_once":
			return 20;
		case "allow_always":
			return 30;
		default:
			return 40;
	}
}

function approvalDecisionLabel(decision: DecisionOption, subjectKind?: ActivityKind): string {
	switch (approvalDecisionKind(decision)) {
		case "allow_always":
			return subjectKind === "file_change"
				? "Always allow these file changes"
				: "Always allow this command";
		case "allow_once":
			return "Allow once";
		case "reject_once":
			return "Deny";
		case "reject_always":
			return "Always deny";
		default:
			return decision.label;
	}
}

function repeatedDecisionKinds(decisions: DecisionOption[]): Set<string> {
	const seen = new Set<string>();
	const repeated = new Set<string>();
	for (const decision of decisions) {
		const kind = approvalDecisionKind(decision);
		if (!kind) continue;
		if (seen.has(kind)) repeated.add(kind);
		seen.add(kind);
	}
	return repeated;
}

function orderedApprovalDecisions(decisions: DecisionOption[]): DecisionOption[] {
	return decisions
		.map((decision, index) => ({ decision, index }))
		.sort((left, right) => {
			const byRank = approvalDecisionRank(left.decision) - approvalDecisionRank(right.decision);
			return byRank || left.index - right.index;
		})
		.map(({ decision }) => decision);
}

function ResolvedApprovalRow({
	activity,
	command,
}: {
	activity: ConversationActivity;
	command: string;
}) {
	const detail = activity.detail;
	const decision = typeof detail?.decision === "string" ? detail.decision : undefined;
	const decisionKind = activity.decisions?.find((option) => option.id === decision)?.kind;
	const outcome = resolvedApprovalOutcome(activity.status, decision, detail?.resolvedBy, decisionKind);

	const Mark = outcome.success ? ShieldCheck : ShieldX;
	// The row cuts a long command; its title has the whole of it, and where it ran.
	const title = detail?.cwd ? `${command}\n${detail.cwd}` : command;
	// A step row like a command's: its mark, what was decided, and the command.
	return (
		<div className="group/cmdrow flex min-w-0 items-center">
			<div className={cn(ACTIVITY_SUMMARY_BUTTON_CLASS, "w-auto min-w-0 flex-initial cursor-default")}>
				<Mark aria-hidden="true" className="activity-row-icon size-icon-sm shrink-0 text-passive" />
				<span className="flex min-w-0 items-baseline gap-2">
					<span className="activity-row-label shrink-0 text-control text-muted-foreground">{outcome.label}</span>
					<span className="activity-row-target min-w-0 truncate font-mono text-xs text-muted-foreground" title={title}>{command}</span>
				</span>
			</div>
		</div>
	);
}

function resolvedApprovalOutcome(
	status: ConversationActivity["status"],
	decision?: string,
	resolvedBy?: string,
	decisionKind?: DecisionOption["kind"],
): { label: string; success: boolean } {
	const value = decision?.toLowerCase() ?? "";
	if (status === "failed") return { label: "Approval expired", success: false };
	if (
		status === "cancelled" ||
		decisionKind === "reject_once" ||
		decisionKind === "reject_always" ||
		/(deny|decline|reject|cancel)/.test(value)
	) {
		return { label: "Cancelled", success: false };
	}
	if (decisionKind === "allow_always" || /(remember|always|amendment|policy)/.test(value)) {
		return { label: "Approved and remembered", success: true };
	}
	if (decisionKind === "allow_once" || /(allow|approve|accept)/.test(value)) {
		return { label: "Approved", success: true };
	}
	if (resolvedBy === "provider") return { label: "Resolved elsewhere", success: false };
	return { label: "Resolved", success: false };
}

/* -------------------------------------------------------------------------- */
/* turn diff                                                                   */
/* -------------------------------------------------------------------------- */

/** Single letter per change kind, which is how a diff list is normally read. */
const diffStatusMark: Record<DiffStatus, { mark: string; tone: string; label: string }> = {
	added: { mark: "A", tone: "text-success", label: "added" },
	modified: { mark: "M", tone: "text-accent", label: "modified" },
	deleted: { mark: "D", tone: "text-destructive", label: "deleted" },
	renamed: { mark: "R", tone: "text-muted-foreground", label: "renamed" },
};

/** Match the daemon's file_change summary verbs (Created/Deleted/Renamed/Edited). */
function fileChangeVerb(status: DiffStatus): string {
	switch (status) {
		case "added":
			return "Created";
		case "deleted":
			return "Deleted";
		case "renamed":
			return "Renamed";
		default:
			return "Edited";
	}
}

function liveFileChangeVerb(status: DiffStatus): string {
	switch (status) {
		case "added":
			return "Creating";
		case "deleted":
			return "Deleting";
		case "renamed":
			return "Renaming";
		default:
			return "Editing";
	}
}

function fileChangeIcon(status: DiffStatus): StepIcon {
	switch (status) {
		case "added":
			return "file-new";
		case "deleted":
			return "delete";
		case "renamed":
			return "move";
		default:
			return "write";
	}
}

/**
 * The end-of-turn results: deliverables the turn created or edited as preview
 * cards, then every other changed file in the changed-files card. An artifact
 * is the thing the reader asked for, not a code change to review, so it never
 * appears in both.
 */
export function TurnResults({
	children,
	diff,
	reportedArtifacts,
	items,
	onReview,
	onOpenFile,
	onOpenArtifact,
}: {
	children?: ReactNode;
	/** Absent for an agent that reports no diffs, or a turn that only wrote artifacts. */
	diff?: TurnDiff;
	/** The artifacts the daemon saw the turn create or edit. */
	reportedArtifacts?: TurnArtifactChange[];
	items?: ConversationItem[];
	onReview?: () => void;
	onOpenFile?: (path: string, line?: number) => void;
	/** Opens an artifact in the inspector's Artifacts tab, by its artifact path. */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
}) {
	const source = useChatArtifactFiles();
	const hideChanges = useContext(HideTurnChanges);
	const split = useMemo(() => {
		if (!diff && !reportedArtifacts?.length) return { artifacts: [], files: [] };
		const pathHints = turnPathHints(diff ? items : undefined);
		return splitTurnArtifacts(diff, source?.sessionId, source?.artifacts, (path) => resolveTurnFilePath(path, pathHints), reportedArtifacts);
	}, [diff, source?.sessionId, source?.artifacts, items, reportedArtifacts]);
	const files = useMemo<TurnDiff | undefined>(() => (diff ? { ...diff, files: split.files } : undefined), [diff, split.files]);
	const turnPaths = useMemo(() => source && split.artifacts.length
		? { sessionId: source.sessionId, paths: new Set(split.artifacts.map(({ artifact }) => artifact.path)) }
		: undefined, [source, split.artifacts]);
	return (
		<>
			<TurnArtifactPaths.Provider value={turnPaths}>{children}</TurnArtifactPaths.Provider>
			{split.artifacts.length > 0 && source ? (
				<TurnArtifacts artifacts={split.artifacts} sessionId={source.sessionId} cloud={source.cloud} onOpenArtifact={onOpenArtifact} />
			) : null}
			{files && !hideChanges ? <TurnChangedFiles diff={files} items={items} onReview={onReview} onOpenFile={onOpenFile} /> : null}
		</>
	);
}

/** Preview cards for the deliverables one turn created or edited. */
export function TurnArtifacts({
	artifacts,
	sessionId,
	cloud,
	onOpenArtifact,
}: {
	artifacts: TurnArtifact[];
	sessionId: string;
	cloud?: ArtifactRow["cloud"];
	/**
	 * Opens the artifact by its artifact path. Not the workspace-file opener: a
	 * cloud chat resolves that against workspace files, which never holds the
	 * artifact, so a card would open the wrong file or none.
	 */
	onOpenArtifact?: (target: { fullscreen?: boolean; path: string }) => void;
}) {
	const { t } = useTranslation();
	const hostId = useContext(ChatHostId);
	const heading = t("chat.turnArtifacts.count", { count: artifacts.length });
	return (
		<section aria-label={heading} className="flex min-w-0 flex-col gap-2">
			<span className="text-xs text-muted-foreground">
				{heading}
			</span>
			<ul className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-2.5">
				{artifacts.map(({ artifact, status }) => {
					const row: ArtifactRow = { ...artifact, sessionId, sessionTitle: "", cloud, hostId };
					const created = status === "added";
					const body = (
						<>
							<span className="relative block aspect-[5/4] overflow-hidden rounded-md bg-[var(--solid-muted,var(--muted))] ring-1 ring-border transition-shadow group-hover:ring-foreground/20 group-focus-visible:ring-foreground/20">
								<ArtifactTileThumbnail chat key={`${row.rawUrl}:${row.inlineUrl}:${row.updatedAt}`} row={row} />
							</span>
							<span className="flex min-w-0 flex-col">
								<span className="truncate text-caption font-medium leading-4 text-foreground">{artifactTitle(artifact.name)}</span>
								<span className="truncate text-caption leading-4 text-passive">{artifactTypeLabel(t, artifact)} · {t(created ? "chat.turnArtifacts.created" : "chat.turnArtifacts.edited")}</span>
							</span>
						</>
					);
					const tileClass = "group flex w-full min-w-0 flex-col gap-1.5 rounded-md text-left focus-visible:ring-1 focus-visible:ring-ring";
					return (
						<li key={artifact.path} className="min-w-0">
							{onOpenArtifact ? (
								<Pressable
									aria-label={t(created ? "chat.turnArtifacts.openCreated" : "chat.turnArtifacts.openEdited", { name: artifactTitle(artifact.name) })}
									className={tileClass}
									onClick={(event) => onOpenArtifact(opensInMainView(event) ? { fullscreen: true, path: artifact.path } : { path: artifact.path })}
									onKeyDown={(event) => {
										if (event.key !== "Enter" || !opensInMainView(event)) return;
										event.preventDefault();
										onOpenArtifact({ fullscreen: true, path: artifact.path });
									}}
									title={artifact.path}
									{...artifactDragProps(row)}
								>
									{body}
								</Pressable>
							) : (
								<div className={tileClass} title={artifact.path} {...artifactDragProps(row)}>{body}</div>
							)}
						</li>
					);
				})}
			</ul>
		</section>
	);
}

/**
 * What a turn changed on disk.
 *
 * A bordered summary card at the end of the turn (kept near rollback), not the
 * compact explore line used for mid-turn activity. Always shows the changed
 * files; Review opens the Files rail, and clicking a row focuses that path.
 *
 * Rendered only when the daemon reported a diff. An agent that cannot report one
 * gets no empty panel implying it changed nothing.
 */
export function TurnChangedFiles({
	diff,
	live,
	onReview,
	onOpenFile,
	items,
}: {
	diff: TurnDiff;
	live?: boolean;
	/** Opens the session Files inspector for the full workspace diff. */
	onReview?: () => void;
	/** Opens the Files inspector focused on this path. */
	onOpenFile?: (path: string, line?: number) => void;
	/**
	 * Timeline items from the same turn. Turn diffs often carry repo-relative
	 * basenames (`random_words.txt`); file_change rows and command cwds often
	 * carry the absolute worktree path the Edited tooltip already shows.
	 */
	items?: ConversationItem[];
}) {
	const { t } = useTranslation();
	const bubbleReplies = useContext(BubbleReplies);
	const [expanded, setExpanded] = useState(false);
	const openFileDefault = useChatFileDefaultOpen();
	const pathHints = useMemo(() => turnPathHints(items), [items]);
	if (diff.files.length === 0) return null;
	// A bubbles chat names the change in one card; the files themselves are in the Files panel it opens.
	if (bubbleReplies) {
		return (
			<Pressable
				onClick={onReview}
				disabled={!onReview}
				className="flex w-[min(78%,560px)] min-w-0 items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 transition-colors hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-ring/60"
				data-turn-changes=""
			>
				<GitCommitHorizontal aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" />
				<span className="shrink-0 text-sm text-foreground">{t("workbench.changes")}</span>
				<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{t("quickDetails.filesChanged", { count: diff.files.length })}</span>
				{onReview ? <ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-muted-foreground" /> : null}
			</Pressable>
		);
	}

	const previewLimit = 4;
	const hidden = Math.max(0, diff.files.length - previewLimit);
	const visible = expanded ? diff.files : diff.files.slice(0, previewLimit);

	return (
		<div className="overflow-hidden rounded-lg bg-surface">
			<div className="flex items-center gap-2 px-3 py-2">
				<span className="shrink-0 text-xs text-muted-foreground">
					{diff.files.length === 1 ? "1 File Changed" : `${diff.files.length} Files Changed`}
				</span>
				{live ? (
					<SpinningIcon
						aria-label="still changing"
						className="size-icon-xs shrink-0 animate-spin text-passive"
						icon={Loader2}
					/>
				) : null}
				<span className="flex-1" />
				{onReview ? (
					<Button
						type="button"
						variant="quiet"
						size="xs"
						onClick={onReview}
					>
						Review
					</Button>
				) : null}
			</div>

			<ul className="flex flex-col px-1.5 pb-1.5">
				{visible.map((file) => {
					const status = diffStatusMark[file.status] ?? diffStatusMark.modified;
					const rowClass =
						"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-interactive-hover";
					const tooltipPath = resolveTurnFilePath(file.path, pathHints);
					const tooltipOldPath = file.oldPath
						? resolveTurnFilePath(file.oldPath, pathHints)
						: undefined;
					const openPath = turnFileOpenPath(file.path, pathHints);
					const location = fileLocationLabel(tooltipPath, tooltipOldPath);

					const body = (
						<>
							<span className="sr-only">{status.label}</span>
							<WorkspaceEntryIcon kind="file" name={fileBasename(openPath)} />
							<span
								className="flex min-w-0 flex-1 text-xs"
								title=""
							>
								<WorkspacePathSegments path={openPath} nameClassName="text-foreground" />
							</span>
							{file.additions > 0 ? (
								<span className="shrink-0 font-mono text-caption tabular-nums text-success">
									+{file.additions}
								</span>
							) : null}
							{file.deletions > 0 ? (
								<span className="shrink-0 font-mono text-caption tabular-nums text-destructive">
									&minus;{file.deletions}
								</span>
							) : null}
							{file.additions === 0 && file.deletions === 0 ? (
								<span className="shrink-0 font-mono text-caption tabular-nums text-passive">
									0
								</span>
							) : null}
						</>
					);

					return (
						<li key={`${file.status}-${file.oldPath ?? ""}-${file.path}`}>
							{/* A file outside the worktree is still listed, since the turn
							    did write it, but the Files panel cannot open it, so it is
							    not offered as a link. */}
							{onOpenFile && !file.outsideWorkspace ? (
								<Tooltip>
									<TooltipTrigger asChild>
										<Pressable
											onClick={(event) => {
												if ((event.metaKey || event.ctrlKey) && !event.altKey && openFileDefault) {
													void openFileDefault(tooltipPath);
													return;
												}
												onOpenFile(tooltipPath);
											}}
											aria-label={`Open ${openPath} in Files`}
											className={rowClass}
										>
											{body}
										</Pressable>
									</TooltipTrigger>
									<TooltipContent side="top" className="max-w-[min(28rem,90vw)] font-mono text-caption font-normal">
										{location}
									</TooltipContent>
								</Tooltip>
							) : (
								<div
									className={rowClass}
									onClick={openFileDefault ? (event) => {
										if ((event.metaKey || event.ctrlKey) && !event.altKey) {
											event.preventDefault();
											void openFileDefault(tooltipPath);
										}
									} : undefined}
									onKeyDown={openFileDefault ? (event) => {
										if ((event.key === "Enter" || event.key === " ") && (event.metaKey || event.ctrlKey) && !event.altKey) {
											event.preventDefault();
											void openFileDefault(tooltipPath);
										}
									} : undefined}
								>
									<span className="sr-only">{status.label}</span>
									<WorkspaceEntryIcon kind="file" name={fileBasename(openPath)} />
									<FileLocationLabel
										path={openPath}
										showFullPath
										oldPath={file.oldPath}
										locationPath={tooltipPath}
										locationOldPath={tooltipOldPath}
										className="flex min-w-0 flex-1 text-xs"
										focusable={file.outsideWorkspace}
									/>
									{file.outsideWorkspace ? (
										<span className="shrink-0 text-caption text-passive">Outside workspace</span>
									) : null}
									{file.additions > 0 ? (
										<span className="shrink-0 font-mono text-caption tabular-nums text-success">
											+{file.additions}
										</span>
									) : null}
									{file.deletions > 0 ? (
										<span className="shrink-0 font-mono text-caption tabular-nums text-destructive">
											&minus;{file.deletions}
										</span>
									) : null}
									{file.additions === 0 && file.deletions === 0 ? (
										<span className="shrink-0 font-mono text-caption tabular-nums text-passive">
											0
										</span>
									) : null}
								</div>
							)}
						</li>
					);
				})}
			</ul>

			{hidden > 0 ? (
				<Pressable
					onClick={() => setExpanded((prev) => !prev)}
					aria-expanded={expanded}
					className="flex w-full items-center gap-1.5 px-3 pb-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
				>
					{expanded ? "Show less" : `Show ${hidden} more`}
				</Pressable>
			) : null}

			{diff.truncated ? (
				<p className="px-3 pb-2 text-xs leading-relaxed text-muted-foreground">
					{onReview
						? "Preview shortened. Open Review for the full diff."
						: "Preview shortened. Open the Files tab for the full diff."}
				</p>
			) : null}
		</div>
	);
}

/**
 * File path beside an edit or changed-file row. Hovering shows the
 * home-shortened worktree path in a monospace tooltip.
 */
function FileLocationLabel({
	path,
	oldPath,
	locationPath,
	locationOldPath,
	showFullPath,
	chip,
	name,
	className,
	focusable = false,
}: {
	path: string;
	oldPath?: string;
	/** The chip's text in place of the base name (`b/index.ts` beside another `index.ts`). */
	name?: string;
	/** Drawn as a step's file chip, with the file's icon. */
	chip?: boolean;
	/** Absolute/worktree path for the tooltip when `path` is only a basename. */
	locationPath?: string;
	locationOldPath?: string;
	showFullPath?: boolean;
	className?: string;
	/**
	 * Gives the label its own tab stop, for a row with no button of its own,
	 * so a keyboard user can still reach the path in its tooltip.
	 */
	focusable?: boolean;
}) {
	const location = fileLocationLabel(locationPath ?? path, locationOldPath ?? oldPath);
	// A rename chips both names. The tooltip holds the whole path, so two files of one
	// name can be told apart.
	if (chip) {
		const newChip = (
			<span className={cn(STEP_FILE_CHIP_CLASS, !oldPath && className)} data-step-file-chip="file" title="">
				<ChatFileIcon path={path} />
				<span className="min-w-0 truncate">{name ?? fileBasename(path)}</span>
			</span>
		);
		const chips = !oldPath || oldPath === path ? newChip : (
			<span className={cn("inline-flex min-w-0 items-center gap-1", className)}>
				<StepChipView chip={{ kind: "file", path: oldPath, text: fileBasename(oldPath) }} />
				<span className="shrink-0 text-muted-foreground">→</span>
				{newChip}
			</span>
		);
		return (
			<Tooltip>
				<TooltipTrigger asChild>{chips}</TooltipTrigger>
				<TooltipContent side="top" className="max-w-[min(28rem,90vw)] font-mono text-caption font-normal">
					{location}
				</TooltipContent>
			</Tooltip>
		);
	}

	return (
		<Tooltip>
			<TooltipTrigger asChild>
				{/* `title=""` blocks Chromium's native ellipsis tooltip so only the
				    worktree path tooltip below appears. */}
				<span
					className={cn(
						showFullPath ? "flex min-w-0 text-xs outline-none" : "min-w-0 truncate text-xs text-muted-foreground outline-none",
						focusable && "rounded-sm focus-visible:ring-1 focus-visible:ring-ring",
						className,
					)}
					tabIndex={focusable ? 0 : undefined}
					title=""
				>
					{showFullPath ? <WorkspacePathSegments path={path} nameClassName="text-foreground" /> : fileBasename(path)}
				</span>
			</TooltipTrigger>
			<TooltipContent side="top" className="max-w-[min(28rem,90vw)] font-mono text-caption font-normal">
				{location}
			</TooltipContent>
		</Tooltip>
	);
}

/**
 * What a command step acted on, after its verb: a file, a pattern, a PR number.
 * Styled like a file edit's name. A shortened target keeps the whole one in a tooltip.
 */
/**
 * A file or folder a step names, as a small neutral chip with its Files-panel icon.
 * It opens nothing, so it never takes the file tint that marks a chip you can
 * click; its tooltip holds the whole path.
 */
const STEP_FILE_CHIP_CLASS =
	"activity-row-target inline-flex min-w-0 max-w-[16rem] items-center gap-[5px] rounded bg-surface py-[2px] pr-[5px] pl-1 text-xs text-muted-foreground outline-none";

const STEP_TARGET_CHIP_CLASS =
	"activity-row-target inline-flex min-w-0 items-center gap-[5px] rounded bg-surface px-1.5 py-[2px] text-xs text-muted-foreground outline-none";

/** Icons whose target is a short code/CLI/git token that reads best in monospace. */
const MONO_TARGET_ICONS = new Set<StepIcon>(["search", "find", "git", "commit", "pr", "issue", "release", "run"]);

type StepChip = { kind: "file" | "dir"; path: string; text: string };
/** A step target drawn as chips, with the plain text (", ", " → ") between them. */
type StepTargetPart = StepChip | string;

function StepChipView({ chip, ...props }: ComponentPropsWithRef<"span"> & { chip: StepChip }) {
	// A tooltip trigger hands its ref and handlers to this span.
	return (
		<span {...props} data-step-file-chip={chip.kind} className={STEP_FILE_CHIP_CLASS} title="">
			{chip.kind === "dir" ? (
				<WorkspaceEntryIcon kind="dir" name={fileBasename(chip.path)} className="size-icon-sm shrink-0" />
			) : (
				<ChatFileIcon path={chip.path} />
			)}
			<span className="min-w-0 truncate">{chip.text}</span>
		</span>
	);
}

function StepSiteChipView({ site, ...props }: ComponentPropsWithRef<"span"> & { site: string }) {
	return (
		<span {...props} data-step-chip="site" className={cn(STEP_TARGET_CHIP_CLASS, "max-w-[14rem]")} title="">
			<Globe aria-hidden="true" className="size-icon-xs shrink-0 text-passive" />
			<span className="min-w-0 truncate">{site}</span>
		</span>
	);
}

function isWebHostTarget(icon: StepIcon | undefined, text: string | undefined, title: string | undefined): boolean {
	if (icon !== "web" || !text || text === "URL") return false;
	return Boolean(title && /^https?:\/\//i.test(title));
}

function StepTarget({ text, title, site, extraCount, icon, parts, tooltip = true }: {
	text?: string;
	title?: string;
	/** Optional domain chip shown before the query/target (e.g. `site:docs.github.com`). */
	site?: string;
	/** Remaining items when a multi-file target or long alternation is trimmed. */
	extraCount?: number;
	icon?: StepIcon;
	/** Set when the target names files or folders. */
	parts?: StepTargetPart[];
	/** Disable tooltip wrapper when the row itself handles pointer events (e.g. live row overlay). */
	tooltip?: boolean;
}) {
	const hasSite = Boolean(site);
	const mono = Boolean(icon && MONO_TARGET_ICONS.has(icon));
	const webHost = !hasSite && isWebHostTarget(icon, text, title);

	let content: ReactNode;
	if (parts) {
		content = parts.length === 1 && typeof parts[0] !== "string" && !extraCount ? (
			<StepChipView chip={parts[0]!} />
		) : (
			<span className="inline-flex min-w-0 items-center gap-1 overflow-hidden text-control text-muted-foreground">
				{parts.map((part, index) => typeof part === "string"
					? <span key={index} className="shrink-0 text-passive">{part.trim()}</span>
					: <StepChipView key={index} chip={part} />)}
				{extraCount ? (
					<span className="shrink-0 text-xs tabular-nums text-passive">+{extraCount}</span>
				) : null}
			</span>
		);
	} else if (webHost && text) {
		content = <StepSiteChipView site={text} />;
	} else if (hasSite && site) {
		content = (
			<span className="inline-flex min-w-0 items-center gap-1 overflow-hidden">
				<StepSiteChipView site={site} />
				{text ? (
					<>
						{" "}
						<span
							data-step-chip="query"
							className={cn(STEP_TARGET_CHIP_CLASS, "max-w-[15rem]")}
							title=""
						>
							<span className="min-w-0 truncate">{text}</span>
						</span>
					</>
				) : null}
			</span>
		);
	} else if (text) {
		const chip = (
			<span
				data-step-chip={icon === "web" ? "query" : "target"}
				className={cn(STEP_TARGET_CHIP_CLASS, mono ? "max-w-[18rem] font-mono" : "max-w-[20rem]")}
				title=""
			>
				<span className="min-w-0 truncate">{text}</span>
			</span>
		);
		content = extraCount ? (
			<span className="inline-flex min-w-0 items-center gap-1 overflow-hidden">
				{chip}
				<span className="shrink-0 text-xs tabular-nums text-passive">+{extraCount}</span>
			</span>
		) : chip;
	} else {
		return null;
	}

	const tooltipText = title ?? text ?? site;
	const needsTooltip = tooltip && Boolean(
		tooltipText && (
			(title && title !== text) ||
			hasSite ||
			Boolean(extraCount) ||
			(text?.length ?? 0) > 28
		),
	);
	if (!needsTooltip) return content;
	return (
		<Tooltip>
			<TooltipTrigger asChild>{content}</TooltipTrigger>
			<TooltipContent side="top" className="max-w-[min(28rem,90vw)] font-mono text-caption font-normal">
				{shortenPaths(tooltipText!)}
			</TooltipContent>
		</Tooltip>
	);
}

/** Steps whose target is files, and steps whose target is folders. */
const FILE_STEP_ICONS = new Set<StepIcon>(["read", "write", "file-new", "delete", "run"]);
const DIR_STEP_ICONS = new Set<StepIcon>(["list", "folder-new"]);

/**
 * A step's target as chips when it names files or folders: "Read" a.ts, b.ts;
 * "Listed" src; "Moved" a.ts → archive. Anything else (a pattern, a branch, a
 * command) stays text.
 */
function stepTargetParts(icon: StepIcon | undefined, target: string | undefined, title: string | undefined): StepTargetPart[] | undefined {
	if (!icon || !target) return undefined;
	const pieces = (text: string, full: string | undefined, separator: string) => {
		const shown = text.split(separator);
		const paths = full?.split(separator);
		return shown.map((piece, index) => ({ text: piece, path: paths && paths.length >= shown.length ? paths[index]! : piece }));
	};
	// A step's target is a real path, so a bare name is never taken for code. A name
	// that says neither file nor folder (`rm Makefile`, `ls src/*.ts`) stays text.
	const named = (path: string) => (/[*?[\]{}]/.test(path) ? undefined : namedPath(path, undefined, { known: true }));
	const fileChip = ({ text, path }: { text: string; path: string }): StepChip | undefined =>
		named(path)?.kind === "file" ? { kind: "file", path, text } : undefined;
	const anyChip = ({ text, path }: { text: string; path: string }): StepChip | undefined => {
		const kind = named(path)?.kind;
		return kind ? { kind, path, text } : undefined;
	};
	// A listed target is a folder unless it reads as a file (`ls package.json`); a
	// created one is always a folder, whatever its name (`mkdir src/cache.js`).
	const listedChip = ({ text, path }: { text: string; path: string }): StepChip | undefined => {
		if (/[*?[\]{}]/.test(path)) return undefined;
		return { kind: icon === "list" && named(path)?.kind === "file" ? "file" : "dir", path, text };
	};
	const join = (chips: (StepChip | undefined)[], separator: string): StepTargetPart[] | undefined => {
		if (chips.some((chip) => !chip)) return undefined;
		return chips.flatMap((chip, index) => (index === 0 ? [chip!] : [separator, chip!]));
	};
	if (icon === "move" || icon === "copy") {
		return join(pieces(target, title, " → ").map(anyChip), " → ");
	}
	if (FILE_STEP_ICONS.has(icon)) {
		return join(pieces(target, title, ", ").map(icon === "delete" ? anyChip : fileChip), ", ");
	}
	// A listing names one folder, and its name may hold ", " itself; only a created
	// target can be several folders.
	if (icon === "list") return join([listedChip({ text: target, path: title ?? target })], ", ");
	if (DIR_STEP_ICONS.has(icon)) {
		return join(pieces(target, title, ", ").map(listedChip), ", ");
	}
	return undefined;
}

function fileLocationLabel(path: string, oldPath?: string): string {
	return oldPath ? `${shortenPaths(oldPath)} → ${shortenPaths(path)}` : shortenPaths(path);
}

/* -------------------------------------------------------------------------- */
/* turn boundary                                                               */
/* -------------------------------------------------------------------------- */

/** Turn wall-clock duration, after "Worked for" at the head of a settled turn. */
export function TurnDuration({ durationMs }: { durationMs: number }) {
	if (durationMs <= 0) return null;
	// The summary's own color (and the fold's hover color) carries the number with the words.
	return <span className="shrink-0 font-sans text-sm leading-none tabular-nums">{formatDuration(durationMs)}</span>;
}

export { User };
