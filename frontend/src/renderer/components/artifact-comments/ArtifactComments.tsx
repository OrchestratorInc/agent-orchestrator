import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MessageSquare } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { SharedArtifactFrame } from "../SharedArtifactFrame";
import { mediaPlayback } from "../../lib/media-playback";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { PanelMessage } from "../WorkspaceDiffView";
import { ArtifactCommentsMedia } from "./ArtifactCommentsMedia";
import { ArtifactCommentsPanel, ArtifactCommentsReadOnlyList } from "./ArtifactCommentsPanel";
import {
	artifactCommentAnchorKey,
	artifactCommentMarkers,
	groupArtifactCommentThreads,
	placeCommentsPopover,
	type CommentsSelectionRect,
	type ArtifactCommentAnchor,
	type ArtifactCommentGroup,
	type ArtifactCommentsPickKind,
	videoCommentAnchor,
} from "../../../shared/artifact-comments";
import type { ArtifactCommentsSendTarget } from "./SendThreadToAgentDialog";
import { useArtifactComments } from "./useArtifactComments";
import { useCommentBridge } from "./useCommentBridge";

const POPOVER_CLASS = "absolute top-2 right-2 z-overlay max-h-[calc(100%-1rem)] max-w-[calc(100%-1rem)] rounded-lg border border-(--color-border-overlay) bg-overlay text-popover-foreground shadow-(--shadow-popover) transition-[top] duration-normal ease-out motion-reduce:transition-none animate-popover-in";

/**
 * How a published file takes comments: on elements of a Markdown or HTML
 * page and on lines of a text or table page (the bridge in the frame picks),
 * or on a point, rectangle or moment of an image or video (the app picks).
 */
export type ArtifactCommentsKind = ArtifactCommentsPickKind | "image" | "video";

// The share host's rendering (control plane shareRenderOf): images and
// videos are served as uploaded; audio, PDF and Mermaid take no comments;
// any other file is a text or table page.
/** How long comment mode waits for the viewer's own image or video before showing the published copy. */
const LOCAL_MEDIA_WAIT = 2500;
const IMAGE_FILE = /\.(apng|avif|bmp|gif|ico|jpe?g|png|webp|svg)$/i;
const VIDEO_FILE = /\.(m4v|mov|mp4|ogv|webm|avi|mkv)$/i;
const NO_COMMENTS_FILE = /\.(aac|flac|m4a|mp3|oga|ogg|opus|wav|pdf|mmd|mermaid)$/i;

export function artifactCommentsKind(path: string): ArtifactCommentsKind | null {
	if (/\.(md|markdown)$/i.test(path)) return "markdown";
	if (/\.html?$/i.test(path)) return "html";
	if (IMAGE_FILE.test(path)) return "image";
	if (VIDEO_FILE.test(path)) return "video";
	if (NO_COMMENTS_FILE.test(path)) return null;
	return "text";
}

/**
 * The viewer header's Comments button, between Publish and Full screen, with
 * the published version's open-thread count. Pressed while comments are open.
 */
export function ArtifactCommentsButton({ onToggle, open, slug }: { onToggle: () => void; open: boolean; slug: string }) {
	const { t } = useTranslation();
	const { openCount } = useArtifactComments(slug);
	const label = openCount > 0 ? t("artifactComments.buttonCount", { n: openCount }) : t("artifactComments.button");
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={label}
					aria-pressed={open}
					className={cn("relative", open && "bg-(--color-accent-weak) text-foreground")}
					onClick={onToggle}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					<MessageSquare aria-hidden="true" className="size-icon-sm" />
					{openCount > 0 ? (
						<span
							aria-hidden="true"
							className="pointer-events-none absolute -top-0.5 -right-0.5 min-w-3.5 rounded-full bg-logo-accent px-1 text-center text-[10px] leading-3.5 font-medium text-logo-accent-foreground tabular-nums"
							data-testid="artifact-comments-count"
						>
							{openCount}
						</span>
					) : null}
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{t("artifactComments.button")}</TooltipContent>
		</Tooltip>
	);
}

/**
 * The open file's published page in comment mode: the same bytes the link
 * shows, framed from its share host with this account's view token. Elements
 * with comments carry a count; the page outlines what's under the pointer.
 * Clicking an element's count opens a popover beside it with that element's
 * comments; clicking the element itself opens one with a box for a new
 * comment on it; nothing else pops up. On a page the bridge can't run in,
 * every thread is listed read-only instead, with a notice saying why. Comments
 * belong to the published version, so the local file is not shown meanwhile;
 * a notice says so when the local file has changed since publishing.
 */
export function ArtifactCommentsWorkspace({ kind, mediaKey, onClose, onShown, outdated, sendTarget, slug, title }: {
	kind: ArtifactCommentsKind;
	/** Leaves comment mode. */
	onClose: () => void;
	/** Called once there is something to see: the published page loaded, or a message in its place. */
	onShown?: () => void;
	/** The local file changed since it was published (the amber dot on Publish). */
	outdated: boolean;
	sendTarget?: ArtifactCommentsSendTarget;
	slug: string;
	title: string;
	/** The viewer's image or video for this file (see media-playback): shown here too while it is the published version. */
	mediaKey?: string;
}) {
	const { t } = useTranslation();
	// The file the viewer already has, at once and where it was; the published copy if it fails to load.
	const [localMedia] = useState(() => (mediaKey ? mediaPlayback(mediaKey) : undefined));
	const [localFailed, setLocalFailed] = useState(false);
	// The local file can wait on the browser's few connections to the app's
	// server (long-lived streams and other players hold them): if it hasn't
	// shown soon, the published copy, from its own host.
	const usingLocal = Boolean(localMedia && !outdated && !localFailed && (kind === "image" || kind === "video"));
	const localShown = useRef(false);
	useEffect(() => {
		if (!usingLocal) return;
		const timer = window.setTimeout(() => {
			if (!localShown.current) setLocalFailed(true);
		}, LOCAL_MEDIA_WAIT);
		return () => window.clearTimeout(timer);
	}, [usingLocal]);
	const comments = useArtifactComments(slug, { panelOpen: true });
	const [frame, setFrame] = useState<HTMLIFrameElement | null>(null);
	// The element whose comments are open: a picked one brings its anchor for a
	// new comment; a video's seek-bar badge brings every group at it (keys).
	const [element, setElement] = useState<{ path: string; anchor: ArtifactCommentAnchor | null; keys?: string[] } | null>(null);
	// Where the selected element is in the frame, from the bridge: the popover sits beside it.
	const [selection, setSelection] = useState<({ path: string } & CommentsSelectionRect) | null>(null);
	const closePopover = useCallback(() => setElement(null), []);
	// The thread open in the popover, by anchor key: a video outlines only its box on the frame.
	const [openThreadKey, setOpenThreadKey] = useState<string | null>(null);
	// From a new comment to the element's threads, once it is posted.
	const showThreads = useCallback(() => setElement((current) => current && { path: current.path, anchor: null }), []);
	const elementRef = useRef(element);
	elementRef.current = element;
	const bridge = useCommentBridge(frame, {
		onPick: (anchor) => setElement({ path: anchor.path, anchor }),
		onMarker: (path) => setElement({ path, anchor: null }),
		onSelection: ({ path, top, bottom }) => setSelection(path === null ? null : { path, top, bottom }),
		// Esc closes the popover first, then leaves comment mode.
		onEscape: () => {
			if (elementRef.current === null) onClose();
			else setElement(null);
		},
	});
	const { setAnchors, setMode, select, unsupported } = bridge;
	const media = kind === "image" || kind === "video" ? kind : null;
	// A new comment on a place that already has comments (an image's pin, a video's moment).
	const writeOn = useCallback((anchor: ArtifactCommentAnchor) => setElement({ path: artifactCommentAnchorKey(anchor), anchor }), []);
	useEffect(() => {
		if (!media) setMode({ type: "mode", on: true, kind: kind as ArtifactCommentsPickKind });
	}, [kind, media, setMode]);

	const threads = comments.snapshot?.threads;
	const groups = useMemo(() => groupArtifactCommentThreads(threads ?? []), [threads]);
	// A video badge with several moments at it: the popover shows them all, as one group.
	const pointKeys = element && !element.anchor && element.keys && element.keys.length > 1 ? element.keys : null;
	const popoverGroups = useMemo(() => {
		if (!pointKeys || !element) return groups;
		const merge = (list: ArtifactCommentGroup[]) => {
			const at = list.filter((group) => pointKeys.includes(group.path));
			if (at.length === 0) return list;
			const merged: ArtifactCommentGroup = {
				...at[0]!,
				path: element.path,
				threads: at.flatMap((group) => group.threads),
				openCount: at.reduce((n, group) => n + group.openCount, 0),
			};
			return [merged, ...list.filter((group) => !pointKeys.includes(group.path))];
		};
		return { ...groups, open: merge(groups.open), resolved: merge(groups.resolved) };
	}, [element, groups, pointKeys]);
	// Counts on the elements; a picked element without comments is sent too, so the bridge can find it.
	const pickedAnchor = element?.anchor ?? null;
	const anchorsKey = useMemo(() => {
		const markers = artifactCommentMarkers(threads ?? []);
		if (pickedAnchor && !markers.some((marker) => marker.path === pickedAnchor.path)) markers.push({ path: pickedAnchor.path, textHash: pickedAnchor.textHash, count: 0 });
		return JSON.stringify(markers);
	}, [pickedAnchor, threads]);
	useEffect(() => setAnchors(JSON.parse(anchorsKey)), [anchorsKey, setAnchors]);
	const selectedPath = element?.path ?? null;
	useEffect(() => select(selectedPath), [select, selectedPath]);

	// The popover's place: beside the selected element, so the element, its
	// highlight and the popover all show.
	const stageRef = useRef<HTMLDivElement>(null);
	const [stageHeight, setStageHeight] = useState(0);
	const [popoverHeight, setPopoverHeight] = useState(0);
	useEffect(() => {
		const stage = stageRef.current;
		if (!stage || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => setStageHeight(stage.clientHeight));
		observer.observe(stage);
		setStageHeight(stage.clientHeight);
		return () => observer.disconnect();
	}, []);
	const placement = stageHeight > 0
		? placeCommentsPopover(selection && selection.path === selectedPath ? selection : null, stageHeight, popoverHeight)
		: null;

	const lostAccess = comments.lostAccess;
	const onShownRef = useRef(onShown);
	onShownRef.current = onShown;
	useEffect(() => {
		if (lostAccess) onShownRef.current?.();
	}, [lostAccess]);
	const shown = useCallback(() => onShownRef.current?.(), []);

	if (lostAccess) {
		return (
			<PanelMessage>
				<span className="font-medium text-foreground">{t("artifactComments.lostAccess")}</span>
				<br />
				{t("artifactComments.lostAccessHint")}
			</PanelMessage>
		);
	}
	const version = comments.snapshot?.currentVersion;
	const mediaProps = (src: string, mediaShown: () => void) => ({
		kind: media!,
		focused: element && !element.anchor ? openThreadKey : null,
		onPick: (anchor: ArtifactCommentAnchor) => setElement({ path: artifactCommentAnchorKey(anchor), anchor }),
		onSelect: (key: string, keys?: string[]) => setElement({ path: key, anchor: null, keys }),
		onSelection: (rect: CommentsSelectionRect | null) => setSelection(rect && selectedPath !== null ? { path: selectedPath, ...rect } : null),
		onShown: mediaShown,
		picked: element?.anchor ?? null,
		selected: selectedPath,
		selectedKeys: element?.keys ?? null,
		src,
		threads: threads ?? [],
		title,
	});
	return (
		<div className="flex h-full min-h-0 flex-col" data-testid="artifact-comments-workspace">
			{outdated && version !== undefined ? (
				<p className="shrink-0 border-b border-border px-3 py-1.5 text-caption text-muted-foreground" role="status">
					{t("artifactComments.publishedVersion", { version })}
				</p>
			) : null}
			<div className="relative min-h-0 min-w-0 flex-1" data-testid="artifact-comments-stage" ref={stageRef}>
				{media && localMedia && !outdated && !localFailed ? (
					<ArtifactCommentsMedia {...mediaProps(localMedia.src, () => { localShown.current = true; shown(); })} crossOrigin={localMedia.crossOrigin} onError={() => setLocalFailed(true)} positionKey={mediaKey} />
				) : <SharedArtifactFrame
					frameRef={setFrame}
					linkId={slug}
					onShown={shown}
					renderMedia={media ? (contentUrl, mediaShown, source) => (
						<ArtifactCommentsMedia {...mediaProps(contentUrl, mediaShown)} source={source} />
					) : undefined}
					title={title}
				/>}
				{unsupported && !media ? (
					<ArtifactCommentsReadOnlyList
						className={POPOVER_CLASS}
						comments={comments}
						groups={groups}
						onClose={onClose}
						onNaturalHeight={setPopoverHeight}
						style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : undefined}
					/>
				) : element ? (
					<ArtifactCommentsPanel
						className={POPOVER_CLASS}
						comments={comments}
						element={element}
						groups={popoverGroups}
						onAddComment={() => {
							const group = [...groups.open, ...groups.unanchored, ...groups.resolved].find((item) => item.path === element.path);
							if (!group) return;
							// A video's footer is about the frame: a new comment on the whole frame; drag a box for a place on it.
							writeOn(media === "video" ? videoCommentAnchor(group.anchor.time ?? 0) : group.anchor);
						}}
						onOpenThread={setOpenThreadKey}
						onClose={closePopover}
						onNaturalHeight={setPopoverHeight}
						onPosted={showThreads}
						sendTarget={sendTarget}
						style={placement ? { top: placement.top, maxHeight: placement.maxHeight } : undefined}
					/>
				) : null}
			</div>
		</div>
	);
}
