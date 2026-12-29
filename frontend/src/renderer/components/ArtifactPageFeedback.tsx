import { MessageSquarePlus } from "@/components/app-icons";
import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useArtifactCommentQueue, useQueuedArtifactAnnotation, type ArtifactIdentity } from "../hooks/useArtifactCommentQueue";
import { useFileAnnotation } from "../hooks/useFileAnnotation";
import type { ArtifactMenuActions } from "../lib/artifact-menu";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { LocalUnplacedNote } from "./artifact-comments/LocalArtifactComments";
import { LocalArtifactThreadsFooter } from "./artifact-comments/LocalArtifactThreadsFooter";
import { LocalArtifactPageComments } from "./artifact-comments/LocalArtifactPageComments";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { cancelFileAnnotations, FileAnnotationComposer } from "./WorkspaceDiffView";

/** The framed page is in another origin, so feedback is on the whole file, not a selection in it. */
export function ArtifactPageFeedback({
	artifact,
	children,
	feedbackRequestKey,
	hostId,
	menuActions,
	name,
	onFeedbackRequestConsumed,
	path,
	publishedSlug = null,
	noFeedback = false,
	canSend = true,
	onSent,
	sendMessage,
	sessionId,
}: {
	/** Who the page is beyond its path, so its comments follow a rename. */
	artifact?: ArtifactIdentity;
	children: ReactNode;
	feedbackRequestKey?: number;
	hostId?: string;
	/** The header's file menu, which also takes the feedback action. */
	menuActions: ArtifactMenuActions;
	name: string;
	onFeedbackRequestConsumed?: (key: number) => void;
	path: string;
	/** The page's published link, whose threads its comments are. */
	publishedSlug?: string | null;
	/** Takes no new comments, as a file not registered as an artifact; the ones it has still show, to reply to, resolve or delete. */
	noFeedback?: boolean;
	/** The session takes messages: unset for an archived or deleted one, whose comments stay but cannot be sent. */
	canSend?: boolean;
	/** Runs once comments were sent from here, as the Artifacts page opens the session. */
	onSent?: () => void;
	/** Sends feedback to the worker; without it feedback goes through the daemon. */
	sendMessage?: (message: string) => Promise<void>;
	sessionId: string;
}) {
	const { t } = useTranslation();
	const boxes = useFileAnnotation(sessionId, { hostId, source: name, sendMessage });
	// The page's comments, on its elements or the whole file, are threads on it (on its link once published).
	const queue = useArtifactCommentQueue({ artifact, canSend, hostId, name, noFeedback, onSent, path, publishedSlug, sendMessage, sessionId });
	const annotation = useQueuedArtifactAnnotation(boxes, queue);
	// A box left open on a page that no longer takes new comments closes.
	useEffect(() => {
		if (noFeedback) cancelFileAnnotations(boxes, (open) => open.path === path);
	}, [boxes, noFeedback, path]);
	const pageRef = useRef<HTMLDivElement>(null);
	// Comment mode ends with the page.
	const queueKey = queue.key;
	useEffect(() => () => {
		if (useArtifactCommentsStore.getState().pickingFor === queueKey) useArtifactCommentsStore.getState().setPicking(null);
	}, [queueKey]);
	const begin = annotation.begin;
	useEffect(() => {
		if (feedbackRequestKey === undefined) return;
		if (!noFeedback) begin({ path, side: "file", surface: "focused" });
		onFeedbackRequestConsumed?.(feedbackRequestKey);
	}, [feedbackRequestKey, onFeedbackRequestConsumed, path]);
	const feedbackLabel = t("files.addFeedback");
	useLayoutEffect(() => {
		if (noFeedback) return;
		menuActions.current = [{ id: "feedback", label: feedbackLabel, icon: <MessageSquarePlus aria-hidden="true" />, onSelect: () => begin({ path, side: "file", surface: "focused" }) }];
		return () => { menuActions.current = []; };
	}, [begin, feedbackLabel, menuActions, noFeedback, path]);
	const target = annotation.targets.find((item) => item.surface !== "review" && item.path === path && item.side === "file" && item.line == null && item.quote == null && item.element == null);
	return (
		<div className="relative flex h-full min-h-0 flex-col">
			{!noFeedback ? (
				<div className="absolute top-2 right-2 z-10" data-artifact-comment-ui="">
					<Tooltip>
						<TooltipTrigger asChild>
							<Button aria-label={feedbackLabel} onClick={() => begin({ path, side: "file", surface: "focused" })} size="icon-sm" type="button" variant="quiet">
								<MessageSquarePlus aria-hidden="true" className="size-icon-sm" />
							</Button>
						</TooltipTrigger>
						<TooltipContent side="bottom">{feedbackLabel}</TooltipContent>
					</Tooltip>
				</div>
			) : null}
			{target && !noFeedback ? <div data-artifact-comment-ui=""><FileAnnotationComposer annotation={annotation} target={target} /></div> : null}
			<div className="relative min-h-0 flex-1 overflow-hidden" ref={pageRef}>{children}</div>
			<LocalArtifactPageComments annotation={annotation} path={path} queue={queue} wrapperRef={pageRef} />
			<LocalUnplacedNote elementsDrawn queue={queue} />
			<LocalArtifactThreadsFooter key={queue.key} queue={queue} />
		</div>
	);
}
