import { useTranslation } from "react-i18next";
import { MessageSquareQuote, X } from "@/components/app-icons";
import { sendArtifactComments } from "../../hooks/useArtifactCommentQueue";
import {
	artifactCommentsSessionKey,
	useArtifactCommentsStore,
	usePendingArtifactComments,
	type FocusedArtifact,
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
 * what was typed. A failed send puts them back and stops the message.
 */
export async function sendFocusedArtifactComments(sessionId: string): Promise<void> {
	const state = useArtifactCommentsStore.getState();
	const artifact = state.focused[artifactCommentsSessionKey(sessionId)];
	if (!artifact) return;
	const comments = state.pending[artifact.key]?.comments ?? [];
	await sendArtifactComments(artifact.key, artifact.path, artifact.name, comments, artifact.send);
}

/**
 * Above the chat box: the open artifact's unsent comments, which go along with
 * the next message. Pressing it opens their list in the artifact view; the
 * cross drops them.
 */
export function ArtifactCommentsBand({ artifact, count }: { artifact: FocusedArtifact; count: number }) {
	const { t } = useTranslation();
	const setReviewOpen = useArtifactCommentsStore((state) => state.setReviewOpen);
	const clear = useArtifactCommentsStore((state) => state.clear);
	return (
		<div className="flex min-h-10 min-w-0 items-center gap-2 py-1.5 pr-1.5 pl-3 text-sm leading-5" data-testid="artifact-comments-band">
			<MessageSquareQuote aria-hidden="true" className="size-4 shrink-0 text-logo-accent" />
			<Pressable className="min-w-0 flex-1 truncate text-left" onClick={() => setReviewOpen(artifact.key)}>
				<span className="font-medium text-foreground">{t("artifactComments.local.count", { count })}</span>
				<span className="text-muted-foreground"> · {artifact.name} · {t("artifactComments.local.withMessage")}</span>
			</Pressable>
			<Button aria-label={t("artifactComments.local.discardAll")} onClick={() => clear(artifact.key)} size="icon-xs" title={t("artifactComments.local.discardAll")} type="button" variant="quiet">
				<X aria-hidden="true" className="size-3.5" />
			</Button>
		</div>
	);
}
