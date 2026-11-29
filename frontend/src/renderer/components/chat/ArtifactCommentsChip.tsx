import { useTranslation } from "react-i18next";
import { MessageSquare, X } from "@/components/app-icons";
import { sendArtifactComments } from "../../hooks/useArtifactCommentQueue";
import {
	artifactCommentsSessionKey,
	useArtifactCommentsStore,
	usePendingArtifactComments,
	type ArtifactCommentSender,
	type FocusedArtifact,
	unsentArtifactComments,
} from "../../stores/artifact-comments-store";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";

/** The artifact open in this session's viewer, when it has unsent comments. */
export function useFocusedArtifactComments(sessionId: string): { artifact: FocusedArtifact; count: number } | null {
	const artifact = useArtifactCommentsStore((state) => state.focused[artifactCommentsSessionKey(sessionId)]);
	const count = usePendingArtifactComments(artifact?.key ?? null).length;
	return artifact && count > 0 ? { artifact, count } : null;
}

/**
 * Before the chat sends a message, the open artifact's unsent comments go to
 * the agent first, as their own message, so the agent has them when it reads
 * what was typed. `send` replaces the artifact's own send (a steer, while a
 * turn runs). A failed send leaves them and stops the message.
 */
export async function sendFocusedArtifactComments(sessionId: string, send?: ArtifactCommentSender): Promise<void> {
	const state = useArtifactCommentsStore.getState();
	const artifact = state.focused[artifactCommentsSessionKey(sessionId)];
	if (!artifact) return;
	const comments = unsentArtifactComments(state, artifact.key);
	await sendArtifactComments(artifact.key, artifact.path, artifact.name, comments, send ?? artifact.send);
}

/**
 * In the chat box, first in its attachment row: the open artifact's unsent
 * comments, which go along with the next message. Pressing it opens their
 * list in the artifact view; the cross drops them.
 */
export function ArtifactCommentsChip({ artifact, count }: { artifact: FocusedArtifact; count: number }) {
	const { t } = useTranslation();
	const setReviewOpen = useArtifactCommentsStore((state) => state.setReviewOpen);
	const clear = useArtifactCommentsStore((state) => state.clear);
	const label = t("artifactComments.local.count", { count });
	return (
		<div className="relative inline-flex w-fit max-w-64 min-w-0 shrink-0 self-start rounded-md bg-interactive-hover transition-colors has-[>button:first-child:hover]:bg-interactive-active" data-testid="artifact-comments-chip">
			<Pressable
				aria-label={t("artifactComments.local.chipLabel", { comments: label, name: artifact.name })}
				className="inline-flex h-7 w-full min-w-0 select-none items-center gap-1.5 rounded-md pr-7 pl-1.5 text-xs leading-tight text-muted-foreground transition-colors hover:text-foreground"
				onClick={() => setReviewOpen(artifact.key)}
				title={t("artifactComments.local.withMessage")}
			>
				<MessageSquare aria-hidden="true" className="size-3.5 shrink-0" />
				<span className="shrink-0 font-medium text-foreground">{label}</span>
				<span className="min-w-0 truncate">· {artifact.name}</span>
			</Pressable>
			<Button
				aria-label={t("artifactComments.local.discardAll")}
				className="absolute top-1/2 right-1 -translate-y-1/2 before:hidden transition-none focus-visible:ring-1 focus-visible:ring-ring"
				onClick={() => clear(artifact.key)}
				size="icon-xs"
				title={t("artifactComments.local.discardAll")}
				type="button"
				variant="quiet"
			>
				<X aria-hidden="true" className="size-3" />
			</Button>
		</div>
	);
}
