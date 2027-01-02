/**
 * What a chat message says, in the words the chat draws for it. The sidebar row's preview, the unread count and the
 * chat's minimap read messages here, and every rule comes from the function the chat draws that kind of message with.
 */
import { appI18n } from "../i18n";
import { automationOf, steeredAutomationOf, steeredBrowserFeedback, userActionText } from "../components/chat/AutomationMessage";
import { isOrchestratorMessage } from "../components/chat/background-turns";
import { botReactionOf } from "../components/chat/BotMessageActions";
import { parseHumanMessageContent, parseSteerContent } from "../components/chat/ChatTimelineItems";
import { stagedAttachmentParts } from "../components/chat/messageAttachments";
import { isOpeningBrief, relayedVia, sentFromAnotherMachine } from "../components/chat/WorkerUpdates";
import { isSteer, isUserQueuePrompt, orchestratorMessageText, type ConversationItem } from "../types/conversation";

export type ChatMessageWords = { text: string; attachments: boolean; /** The short headline a one-line preview reads instead. */ headline?: string };

/** What the daemon stores for a send that had attachments and no words (`chatUserMessage` in the conversations controller). */
const GENERATED_ATTACHMENT_TEXT = /^(?:Attached \d+ item\(s\) for context|Use the attached \d+ (?:annotation|chat excerpt)\(s\) as context)$/;

/** A message on the user's side, or a steer: its own words, without the header, attachment list or reports it travelled with. */
export function userSideWords(item: ConversationItem): ChatMessageWords {
	const steer = item.kind === "activity";
	const content = steer ? item.detail?.content : item.content;
	const files = steer ? item.detail?.cloudAttachments : item.cloudAttachments;
	const attached = Boolean(content?.length || files?.length);
	const words = (text: string, attachments: boolean): ChatMessageWords =>
		({ text: attachments && GENERATED_ATTACHMENT_TEXT.test(text.trim()) ? "" : text, attachments });
	const via = relayedVia(item);
	if (via) {
		const { body, attachments } = stagedAttachmentParts(via.body);
		return words(body, attached || attachments.length > 0);
	}
	const annotations = steer ? steeredBrowserFeedback(item) : null;
	const action = annotations ? { kind: "browserFeedback" as const, annotations }
		: steer ? steeredAutomationOf(item)
			: item.origin === "automation" ? automationOf(item) : null;
	if (action) return words(userActionText(action, appI18n.t) ?? "", false);
	const { body, comment, hasLeadMedia } = steer ? parseSteerContent(item) : parseHumanMessageContent(item);
	const own = words(body, attached || hasLeadMedia);
	return own.text.trim() ? own : { ...own, text: comment ?? "" };
}

/** Whether the user wrote it, here or through an outside tool, and not another session, wherever that one runs. */
function userWrote(item: ConversationItem): boolean {
	if (sentFromAnotherMachine(item) || botReactionOf(item)) return false;
	if (item.kind === "message") return isUserQueuePrompt(item) && !item.continuation && !isOpeningBrief(item);
	return isSteer(item) && !item.detail?.senderSessionId?.trim() && ((item.detail?.origin ?? "human") === "human" || item.detail?.authoredByUser === true);
}

/** The words of a message that is the user's or the orchestrator's; undefined for anything else the chat holds. */
export function chatMessageWords(item: ConversationItem): (ChatMessageWords & { role: "user" | "assistant" }) | undefined {
	if (item.kind === "message" && item.role === "assistant") return { role: "assistant", text: item.text, attachments: false };
	if (item.kind === "activity" && isOrchestratorMessage(item)) {
		const tell = item.detail?.orchestratorMessage;
		const reply = item.detail?.botReply;
		// A bot still working, or one that did not answer, has said nothing.
		const said = reply?.status === "answered" || reply?.status === "needs_input" ? reply.text : undefined;
		const text = tell ? orchestratorMessageText(tell) : said;
		const headline = tell?.full === undefined ? undefined : orchestratorMessageText({ ...tell, full: undefined });
		return text ? { role: "assistant", text, attachments: false, ...(headline ? { headline } : {}) } : undefined;
	}
	return userWrote(item) ? { role: "user", ...userSideWords(item) } : undefined;
}
