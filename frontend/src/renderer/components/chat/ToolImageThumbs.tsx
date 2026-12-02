/**
 * Small pictures of the images a step read, beside its row or its group's summary,
 * so a reader sees at a glance which screenshots or images the agent looked at.
 *
 * A harness keeps an image result's size but not its bytes, so the picture comes
 * from the file the step read, through the workspace's image route. Only a file
 * inside the session's workspace has one: anything else draws no picture.
 */

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { ConversationActivity } from "../../types/conversation";
import { mediaCrossOrigin } from "../../lib/file-media";
import { useChatArtifactFiles, useChatImageSrc, useChatSessionId } from "./chat-image-source";
import { AttachmentLightbox } from "./AttachmentLightbox";

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** The workspace-relative path of the image a tool call read, when it read one inside the session's workspace. */
export function toolImagePath(activity: ConversationActivity): string | undefined {
	if (activity.activityKind !== "mcp_tool" || activity.status !== "completed") return undefined;
	const detail = activity.detail;
	if (!detail || !Array.isArray(detail.content) || !JSON.stringify(detail.content).includes('"type":"image"')) return undefined;
	const input = detail.input && typeof detail.input === "object" ? (detail.input as Record<string, unknown>) : {};
	const locations = (detail as { locations?: unknown }).locations;
	const located = Array.isArray(locations) ? (locations[0] as { path?: unknown } | undefined)?.path : undefined;
	const path = [input.file_path, input.path, input.filePath, input.absolute_path, input.absolutePath, located].find(
		(value): value is string => typeof value === "string" && value !== "",
	);
	if (!path || !IMAGE_PATH.test(path)) return undefined;
	return workspaceRelative(path, detail.cwd);
}

/** A path as the workspace names it: relative already, under the step's folder, or under an Orchestrator worktree. */
function workspaceRelative(path: string, cwd: string | undefined): string | undefined {
	const normalized = path.replace(/\\/g, "/");
	if (!normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized)) return normalized.replace(/^\.\//, "");
	const root = cwd?.replace(/\\/g, "/").replace(/\/$/, "");
	if (root && normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
	// ~/.ao/…/worktrees/<project>/<session>/<path>
	return /\/\.ao\/(?:[^/]+\/)*worktrees\/[^/]+\/[^/]+\/(.+)$/.exec(normalized)?.[1];
}

/** Up to `max` of the images these steps read, once each. */
function toolImagePaths(activities: readonly ConversationActivity[], max: number): string[] {
	const paths: string[] = [];
	for (const activity of activities) {
		const path = toolImagePath(activity);
		if (path && !paths.includes(path)) paths.push(path);
		if (paths.length === max) break;
	}
	return paths;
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
	const cloud = Boolean(useChatArtifactFiles()?.cloud);
	const paths = sessionId && !cloud ? toolImagePaths(activities, max) : [];
	if (paths.length === 0) return <>{children(false)}</>;
	return (
		// The line past the pictures is the row's too, as it is for a row without them.
		<div
			className="group/cmdrow flex min-h-7 min-w-0 cursor-pointer items-center"
			onClick={(event) => {
				if (event.target === event.currentTarget) onToggle?.();
			}}
		>
			{children(true)}
			<span data-tool-image-thumbs="" className="ml-1 flex shrink-0 items-center gap-1">
				{paths.map((path) => <ToolImageThumb key={path} path={path} />)}
			</span>
		</div>
	);
}

function ToolImageThumb({ path }: { path: string }) {
	const { t } = useTranslation();
	const src = useChatImageSrc(path);
	const [failed, setFailed] = useState(false);
	const [open, setOpen] = useState(false);
	if (!src || failed) return null;
	const name = path.split("/").pop() || path;
	return (
		<>
			<button
				type="button"
				onClick={() => setOpen(true)}
				aria-label={t("chat.image.open", { name })}
				title={name}
				className="block shrink-0 cursor-zoom-in rounded-[3px] outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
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
					onError={() => setFailed(true)}
					className="block h-5 w-8 rounded-[3px] bg-surface object-cover object-top ring-1 ring-border"
				/>
			</button>
			<AttachmentLightbox open={open} onOpenChange={setOpen} kind="image" src={src} name={name} />
		</>
	);
}
