/**
 * Small pictures of the images a step read, beside its row or its group's summary,
 * so a reader sees at a glance which screenshots or images the agent looked at.
 *
 * A harness keeps an image result's size but not its bytes, so the picture comes
 * from the file the step read, through the workspace's image route. Only a file
 * inside the session's workspace has one: anything else draws no picture.
 */

import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ConversationActivity } from "../../types/conversation";
import { mediaCrossOrigin } from "../../lib/file-media";
import { MediaGalleryProvider, useMediaGalleryItem } from "../MediaViewer";
import { useCanInspectLocalFile, useChatArtifactFiles, useChatSessionId, useChatWorkspaceFileImageSrc, useCloudWorkspaceImageSrc, useLocalFileImageSrc } from "./chat-image-source";
import { AttachmentLightbox } from "./AttachmentLightbox";
import { Pressable } from "../ui/pressable";

const IMAGE_PATH = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|webp|svg)$/i;

export type ToolReadImage = {
	path: string;
	name: string;
	workspacePath?: string;
	bytes?: number;
};

function isAbsoluteLocalPath(path: string): boolean {
	return path.startsWith("/") || path.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(path);
}

/** The image a completed read step inspected, whether inside the workspace or at an absolute local path. */
export function toolReadImage(activity: ConversationActivity, sessionId: string): ToolReadImage | undefined {
	if (activity.activityKind !== "mcp_tool" || activity.status !== "completed") return undefined;
	const detail = activity.detail;
	if (!detail || detail.error) return undefined;
	const imageBytes = imageContentBytes(detail.content);
	if (imageBytes === undefined && detail.providerToolName !== "imageView") return undefined;
	// Hermes moves the input to `arguments`, which wins over `input` as in mcp-tool.ts.
	const args = (detail as { arguments?: unknown }).arguments;
	const input = (args && typeof args === "object" ? args : detail.input && typeof detail.input === "object" ? detail.input : {}) as Record<string, unknown>;
	const locations = (detail as { locations?: unknown }).locations;
	const located = Array.isArray(locations) ? (locations[0] as { path?: unknown } | undefined)?.path : undefined;
	const summaryPath = /^File\s+(.+)$/.exec(activity.summary.trim())?.[1]?.trim();
	const path = [input.file_path, input.path, input.filePath, input.absolute_path, input.absolutePath, input.Path, located, summaryPath].find(
		(value): value is string => typeof value === "string" && value !== "",
	);
	if (!path || !IMAGE_PATH.test(path)) return undefined;
	const workspacePath = workspaceRelative(path, detail.cwd, sessionId);
	if (!workspacePath && (!isAbsoluteLocalPath(path) || /\.svg$/i.test(path))) return undefined;
	const name = path.split(/[\\/]/).pop() || path;
	return { path, name, workspacePath, bytes: imageBytes && imageBytes > 0 ? imageBytes : undefined };
}

/** The workspace-relative path of the image a tool call read, when it read one inside this session's workspace. */
export function toolImagePath(activity: ConversationActivity, sessionId: string): string | undefined {
	return toolReadImage(activity, sessionId)?.workspacePath;
}

/**
 * Whether a tool's result holds an image, by its shape: a result can be a whole file's
 * text, so it is never serialized to look. Items are `{type: "image"}` or wrap one as
 * `{type: "content", content: {type: "image"}}`.
 */
export function hasImageContent(content: unknown): boolean {
	return imageContentBytes(content) !== undefined;
}

function imageContentBytes(content: unknown): number | undefined {
	if (!Array.isArray(content)) return undefined;
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const record = item as { type?: unknown; bytes?: unknown; content?: unknown };
		if (record.type === "image") return typeof record.bytes === "number" ? record.bytes : 0;
		const inner = record.content as { type?: unknown; bytes?: unknown } | undefined;
		if (inner && typeof inner === "object" && inner.type === "image") {
			return typeof inner.bytes === "number" ? inner.bytes : 0;
		}
	}
	return undefined;
}

/**
 * An Orchestrator worktree path: the session it belongs to, and the rest. A project
 * orchestrator's worktree sits one level deeper, under `orchestrator/`.
 */
const AO_WORKTREE = /^.*\/\.ao\/(?:[^/]+\/)*worktrees\/[^/]+\/(?:orchestrator\/)?([^/]+)(?:\/(.*))?$/;

/**
 * A path as this session's workspace names it, from its root. Another session's
 * worktree has files of the same names, so only this session's is taken. A relative
 * path is relative to the step's folder, which may be a subfolder of the workspace.
 */
function workspaceRelative(path: string, cwd: string | undefined, sessionId: string): string | undefined {
	const normalized = path.replace(/\\/g, "/");
	if (normalized === "~" || normalized.startsWith("~/")) return undefined;
	const dir = cwd?.replace(/\\/g, "/").replace(/\/$/, "");
	const inWorktree = dir ? AO_WORKTREE.exec(dir) : null;
	// Where the step ran, within this session's worktree ("" at its root).
	const sub = inWorktree && inWorktree[1] === sessionId ? (inWorktree[2] ?? "") : undefined;
	if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) {
		// Relative to another session's worktree, it names that session's file.
		if (inWorktree && inWorktree[1] !== sessionId) return undefined;
		const relative = normalized.replace(/^\.\//, "");
		return sub ? `${sub}/${relative}` : relative;
	}
	const own = AO_WORKTREE.exec(normalized);
	if (own) return own[1] === sessionId && own[2] ? own[2] : undefined;
	// A step outside an Orchestrator worktree ran in the workspace itself.
	if (dir && !inWorktree && normalized.startsWith(`${dir}/`)) return normalized.slice(dir.length + 1);
	return undefined;
}

/** Up to `max` of the images these steps read, once each. */
function toolReadImages(activities: readonly ConversationActivity[], sessionId: string, max: number, includeLocal: boolean): ToolReadImage[] {
	const items: ToolReadImage[] = [];
	const seen = new Set<string>();
	for (const activity of activities) {
		const image = toolReadImage(activity, sessionId);
		if (!image || (!image.workspacePath && !includeLocal)) continue;
		const key = image.workspacePath ?? image.path;
		if (seen.has(key)) continue;
		seen.add(key);
		items.push(image);
		if (items.length === max) break;
	}
	return items;
}

/**
 * A step row's button with small pictures of the images its steps read beside it.
 * Each picture opens its image in the same preview as a composer attachment, so it
 * sits next to the row's button rather than inside it; a click on the rest of the
 * line still opens the row. `children` gets whether pictures follow, so the button
 * can stop filling the line.
 */
export function ToolImageThumbsRow({
	activities,
	onToggle,
	max = 3,
	children,
}: {
	activities: readonly ConversationActivity[];
	onToggle?: () => void;
	max?: number;
	children: (withThumbs: boolean) => ReactNode;
}) {
	const sessionId = useChatSessionId();
	const canInspectLocal = useCanInspectLocalFile();
	// Looked up again only when the steps change, not on every live tick.
	const items = useMemo(
		() => (sessionId ? toolReadImages(activities, sessionId, max, canInspectLocal) : []),
		[activities, sessionId, max, canInspectLocal],
	);
	if (items.length === 0) return <>{children(false)}</>;
	return (
		// The line past the pictures is the row's too, as it is for a row without them.
		<div
			className="group/cmdrow flex min-h-7 min-w-0 items-center"
			data-pointer-control={onToggle ? "" : undefined}
			onClick={(event) => {
				if (event.target === event.currentTarget) onToggle?.();
			}}
		>
			{children(true)}
			<span data-tool-image-thumbs="" className="ml-1 flex shrink-0 items-center gap-1">
				<MediaGalleryProvider>
					{items.map((item) => <ToolImageThumb key={item.workspacePath ?? item.path} item={item} />)}
				</MediaGalleryProvider>
			</span>
		</div>
	);
}

function ToolImageThumb({ item }: { item: ToolReadImage }) {
	if (useChatArtifactFiles()?.cloud) {
		return item.workspacePath ? <CloudToolImageThumb path={item.workspacePath} name={item.name} /> : null;
	}
	return <LocalToolImageThumb item={item} />;
}

function LocalToolImageThumb({ item }: { item: ToolReadImage }) {
	const workspaceSrc = useChatWorkspaceFileImageSrc(item.workspacePath);
	const local = useLocalFileImageSrc(item.workspacePath ? undefined : item.path);
	return <ToolImageThumbView name={item.name} src={workspaceSrc ?? local.src} />;
}

function CloudToolImageThumb({ path, name }: { path: string; name: string }) {
	return <ToolImageThumbView name={name} src={useCloudWorkspaceImageSrc(path)} />;
}

function ToolImageThumbView({ name, src }: { name: string; src: string | undefined }) {
	const { t } = useTranslation();
	// The source that failed, not a flag: a repaired image's new source gets its own attempt.
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const galleryId = useId();
	const usable = Boolean(src && src !== failedSrc);
	const openInGallery = useMediaGalleryItem(
		galleryId,
		usable && src ? { kind: "image", src, name } : null,
		triggerRef,
	);
	if (!src || src === failedSrc) return null;
	return (
		<>
			<Pressable
				ref={triggerRef}
				type="button"
				onClick={() => {
					if (openInGallery) openInGallery();
					else setOpen(true);
				}}
				aria-label={t("chat.image.open", { name })}
				title={name}
				className="text-center block shrink-0 cursor-zoom-in rounded-xs outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
			>
				<img
					// The daemon serves workspace files only to the app's own requests, so ask as the
					// chat's other images do; a plain image request is refused.
					crossOrigin={mediaCrossOrigin(src)}
					src={src}
					alt=""
					loading="lazy"
					decoding="async"
					draggable={false}
					onError={() => setFailedSrc(src)}
					className="block h-5 w-8 rounded-xs bg-surface object-cover object-top ring-1 ring-border"
				/>
			</Pressable>
			{openInGallery ? null : <AttachmentLightbox open={open} onOpenChange={setOpen} kind="image" src={src} name={name} />}
		</>
	);
}
