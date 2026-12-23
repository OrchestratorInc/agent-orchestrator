import type { ShareSend, ShareSendMemo } from "../share/sendShare";
import type { PickedSpawnAttachment } from "../spawn-attachments";
import type { StagedFiles } from "../spawnDraft";
import type { OrchestratorBackend } from "./backend";
import { waitForOrchestratorChat } from "./ensureChat";

/** Where the orchestrator lives: bringing it to Chat, and sending into that chat. */
export type AskTarget = {
	ensureChat: OrchestratorBackend["ensureChat"];
	/** Its chat when it is known to be there already, asleep or not: a message wakes it. */
	chatSessionId?: string;
	send(message: ShareSend, memo: ShareSendMemo, onStaged: (paths: string[]) => Promise<void>): Promise<void>;
};

/**
 * New task for a V2 orchestrator: the text goes to it, as a message in its
 * chat, and it decides who does the work. Answers the chat's session, or
 * `project` when the orchestrator's agent cannot chat.
 */
export async function askOrchestrator(target: AskTarget, input: {
	projectId: string;
	text: string;
	files: readonly PickedSpawnAttachment[];
	clientMessageId: string;
	/** What an earlier try of the same message staged; another session's files are staged again. */
	staged?: StagedFiles;
	onStaged?(staged: StagedFiles): Promise<void>;
}): Promise<{ kind: "sent"; sessionId: string } | { kind: "project" }> {
	const chat = target.chatSessionId ? { kind: "open" as const, sessionId: target.chatSessionId } : await waitForOrchestratorChat(() => target.ensureChat(input.projectId));
	if (chat.kind === "project") return chat;
	// A machine stages files in its workspace and names them in the message; images aren't sent inline.
	const memo = input.staged?.sessionId === chat.sessionId ? { paths: input.staged.paths } : {};
	await target.send({ sessionId: chat.sessionId, text: input.text, files: input.files, takesImages: false, clientMessageId: input.clientMessageId }, memo,
		async (paths) => { await input.onStaged?.({ sessionId: chat.sessionId, paths }); });
	return { kind: "sent", sessionId: chat.sessionId };
}
