import { ensureOrchestratorChat } from "../api";
import type { ServerConfig } from "../config";
import { sendShare } from "../share/sendShare";
import type { PickedSpawnAttachment } from "../spawn-attachments";
import type { StagedFiles } from "../spawnDraft";
import { waitForOrchestratorChat } from "./ensureChat";

/**
 * New task on a V2 machine: the text goes to the project's orchestrator, as a
 * message in its chat, and it decides who does the work. Answers the chat's
 * session, or `project` when the orchestrator's agent cannot chat.
 */
export async function askOrchestrator(cfg: ServerConfig, input: {
	projectId: string;
	text: string;
	files: readonly PickedSpawnAttachment[];
	clientMessageId: string;
	/** What an earlier try of the same message staged; another session's files are staged again. */
	staged?: StagedFiles;
	onStaged?(staged: StagedFiles): Promise<void>;
}): Promise<{ kind: "sent"; sessionId: string } | { kind: "project" }> {
	const chat = await waitForOrchestratorChat(() => ensureOrchestratorChat(cfg, input.projectId));
	if (chat.kind === "project") return chat;
	// Files are staged in its workspace and named in the message; images aren't sent inline.
	const memo = input.staged?.sessionId === chat.sessionId ? { paths: input.staged.paths } : {};
	await sendShare(cfg, { sessionId: chat.sessionId, text: input.text, files: input.files, takesImages: false, clientMessageId: input.clientMessageId }, memo,
		async (paths) => { await input.onStaged?.({ sessionId: chat.sessionId, paths }); });
	return { kind: "sent", sessionId: chat.sessionId };
}
