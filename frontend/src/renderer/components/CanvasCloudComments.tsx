import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, Send, X } from "@/components/app-icons";
import { type ArtifactCommentGroups, type ArtifactCommentThread, formatArtifactCommentMessage, groupArtifactCommentThreads } from "../../shared/artifact-comments";
import { useSendToSessionWorker } from "../hooks/useSendToSessionWorker";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { ArtifactCommentsCountButton } from "./artifact-comments/ArtifactCommentsCountButton";
import { ThreadView, type Viewer } from "./artifact-comments/ArtifactCommentsPanel";
import { isPendingId, useArtifactComments } from "./artifact-comments/useArtifactComments";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";
import { RetryButton } from "./WorkspaceDiffView";

export function CanvasCloudCommentsButton({ onToggle, open, slug }: { onToggle: () => void; open: boolean; slug: string }) {
	const { t } = useTranslation();
	const { openCount } = useArtifactComments(slug);
	return (
		<ArtifactCommentsCountButton
			count={openCount}
			countTestId="canvas-cloud-comments-count"
			label={openCount > 0 ? t("artifactComments.buttonCount", { n: openCount }) : t("artifactComments.title")}
			onToggle={onToggle}
			pressed={open}
			tooltip={t("artifactComments.title")}
		/>
	);
}

function SendThreadButton({ markSent, session, thread }: { markSent: (threadId: string) => Promise<unknown>; session: WorkspaceSession; thread: ArtifactCommentThread }) {
	const { t } = useTranslation();
	const send = useSendToSessionWorker(session);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const [busy, setBusy] = useState(false);
	const onSend = async () => {
		setBusy(true);
		try {
			await send(formatArtifactCommentMessage(thread, { path: "Canvas.json", version: thread.version }), t("remote.sendFailed"));
			await markSent(thread.id).catch(() => undefined);
			showGlobalToast(t("browser.sent"), undefined, "success");
		} catch (cause) {
			showGlobalToast(cause instanceof Error && cause.message ? cause.message : t("remote.sendFailed"), undefined, "error");
		} finally {
			setBusy(false);
		}
	};
	return (
		<Button className="self-start" disabled={busy} onClick={() => void onSend()} size="xs" type="button" variant="quiet">
			<Send aria-hidden="true" />
			{t("artifactComments.local.sendInChat")}
		</Button>
	);
}

/** The published canvas link's threads, over the board they are about. */
export function CanvasCloudCommentsOverlay({ onClose, session, slug }: { onClose: () => void; session?: WorkspaceSession; slug: string }) {
	const { t } = useTranslation();
	const comments = useArtifactComments(slug, { panelOpen: true });
	const { snapshot } = comments;
	const groups = useMemo(() => groupArtifactCommentThreads(snapshot?.threads ?? []), [snapshot?.threads]);
	const viewer: Viewer = snapshot?.you ?? { userId: "", isOwner: false };
	const [showResolved, setShowResolved] = useState(false);
	const open = [...groups.open, ...groups.unanchored];
	const resolvedCount = groups.resolved.reduce((count, group) => count + group.threads.length, 0);
	const section = (group: ArtifactCommentGroups["open"][number]) => (
		<section className="flex flex-col gap-1.5" key={group.path}>
			{group.anchor.excerpt ? <p className="truncate border-l-2 border-border pl-2 text-caption text-muted-foreground">{group.anchor.excerpt}</p> : null}
			<div className="flex flex-col gap-3">
				{group.threads.map((thread) => (
					<div className="flex flex-col gap-1.5" key={thread.id}>
						<ThreadView comments={comments} thread={thread} viewer={viewer} />
						{session && viewer.isOwner && thread.status === "open" && !isPendingId(thread.id) ? <SendThreadButton markSent={comments.markSent} session={session} thread={thread} /> : null}
					</div>
				))}
			</div>
		</section>
	);
	return (
		<div className="pointer-events-none absolute inset-2 z-overlay flex items-start justify-end" data-canvas-chrome="" onDoubleClick={(event) => event.stopPropagation()}>
			<aside
				aria-label={t("artifactComments.title")}
				className="pointer-events-auto flex max-h-full w-85 max-w-full flex-col rounded-lg border border-(--color-border-overlay) bg-overlay text-popover-foreground shadow-(--shadow-popover) animate-popover-in"
				onKeyDown={(event) => {
					if (event.key !== "Escape" || event.defaultPrevented || (event.target instanceof HTMLTextAreaElement && event.target.value.trim())) return;
					event.preventDefault();
					onClose();
				}}
			>
				<div className="flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 pl-3">
					<h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{t("artifactComments.title")}</h2>
					<Button aria-label={t("common.close")} onClick={onClose} size="icon-sm" type="button" variant="quiet">
						<X aria-hidden="true" className="size-icon-sm" />
					</Button>
				</div>
				<div className="board-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2.5">
					{!snapshot && comments.unreachable ? (
						<div className="flex flex-col items-center gap-2 p-4 text-center text-xs text-muted-foreground" role="alert">
							{t("artifactComments.loadError")}
							<RetryButton onClick={() => void comments.refetch()} />
						</div>
					) : null}
					{snapshot && open.length === 0 ? <p className="text-caption text-muted-foreground">{t("artifactComments.local.noThreads")}</p> : null}
					{open.map(section)}
					{resolvedCount > 0 ? (
						<div className={cn("flex flex-col gap-3", open.length > 0 && "border-t border-border pt-2.5")}>
							<Pressable
								aria-expanded={showResolved}
								className="-mx-1 flex items-center justify-between rounded-md px-1 py-0.5 text-left text-caption text-muted-foreground outline-none hover:bg-interactive-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
								onClick={() => setShowResolved((current) => !current)}
								type="button"
							>
								{t("artifactComments.local.showResolved", { count: resolvedCount })}
								{showResolved ? <ChevronDown aria-hidden="true" className="size-icon-sm" /> : <ChevronRight aria-hidden="true" className="size-icon-sm" />}
							</Pressable>
							{showResolved ? groups.resolved.map(section) : null}
						</div>
					) : null}
				</div>
			</aside>
		</div>
	);
}
