import type { RefObject } from "react";
import type { NewTaskLink } from "../../shared/deep-links";
import type { ChatComposerHandle } from "../components/chat/ChatComposer";
import { hasFileAttachments, purgeFileAttachments } from "../hooks/useFileAttachments";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { chatDraftScopeKey, getChatComposerMutation, newChatDraftScope, readChatSessionDraft, writeChatAttachments, writeChatComposerText, writeChatExcerptReferences, writeChatFileReferences } from "./chat-drafts";
import { sessionUiKey } from "./hosts";

/** Each host's open new chat composer, so nothing replaces typing that was not saved. */
export const openNewChatComposers = new Map<string, RefObject<ChatComposerHandle | null>>();

/** What a link would meet in this computer's New task box. */
export function newTaskDraftState(): "empty" | "in-use" | "sending" {
	const scope = newChatDraftScope();
	const open = openNewChatComposers.get("local")?.current;
	const unsaved = open?.hasUnsavedText?.();
	const { composer } = readChatSessionDraft(scope);
	if (useUiStore.getState().newChatSending || composer.delivery || getChatComposerMutation(scope).pending) return "sending";
	const used = unsaved || composer.text.trim() || composer.attachments.length || composer.excerpts?.length || composer.fileReferences?.length ||
		open?.isEmpty() === false || hasFileAttachments(chatDraftScopeKey(scope));
	return used ? "in-use" : "empty";
}

/** Opens New task with the link's text in place of the draft. False when the draft could not be saved. */
export function fillNewTaskFromLink(link: NewTaskLink, localWorkspaces: readonly WorkspaceSummary[] | undefined): boolean {
	const scope = newChatDraftScope();
	const ui = useUiStore.getState();
	const previous = ui.newTaskLinks.local ?? null;
	if (!ui.setNewTaskLink(link)) return false;
	if (!writeChatComposerText(scope, link.prompt).ok) {
		ui.setNewTaskLink(previous);
		return false;
	}
	purgeFileAttachments(chatDraftScopeKey(scope));
	writeChatAttachments(scope, []);
	writeChatExcerptReferences(scope, []);
	writeChatFileReferences(scope, []);
	const project = localWorkspaces?.find((workspace) => workspace.id === link.projectId && workspace.kind !== CLOUD_PROJECT_KIND && !workspace.standaloneAgent && !workspace.shared);
	useUiStore.setState((state) => ({ newChatDraftRevision: state.newChatDraftRevision + 1 }));
	ui.leaveSettings();
	ui.requestNewTask(project && !ui.provisioningProjectIds.has(sessionUiKey(project.id)) ? project.id : STANDALONE_WORKSPACE_ID, undefined, { cloudProject: false });
	return true;
}
