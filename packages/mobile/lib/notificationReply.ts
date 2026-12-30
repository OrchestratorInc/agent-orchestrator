import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { AoError } from "../../shared/telemetry/ao-error";
import { ApiError, resumeSessionAgent } from "./api";
import { getConversationPage, resolveInput, sendConversationMessage } from "./chat/api";
import { cardQuestions, plainOption, withAnswer, type InputAnswers } from "./chat/orchestratorQuestion";
import type { ConversationActivity } from "./chat/types";
import type { ServerConfig } from "./config";
import { connectToHost } from "./connectRuntime";
import { UnreachableError, userFacingError } from "./connectionError";
import { contentHash } from "./contentHash";
import { notificationResponseKey, REPLY_ACTION } from "./launchNotification";

/** The daemon puts this category on what takes a written answer (replyCategoryID in its push dispatcher). */
export const REPLY_CATEGORY = "reply";

const REPLIED_KEY = "ao.notification.replied.v1";
const REPLIES_REMEMBERED = 20;
const OPEN_THE_CHAT = "Open the chat to answer.";
/** iOS lets a closed app run for about 30 s. A reply not on its way by then must not go out when the app next opens. */
const SEND_WITHIN_MS = 25_000;
const REDRAW_MS = 1_000;
const UNCONFIRMED = "REPLY_UNCONFIRMED";

type ReplyData = { type?: string; hostId?: string; sessionId?: string; notificationId?: string; questionId?: string };

/** The background task gets the content as native keeps it, its data still a string. */
function replyData(content: Notifications.NotificationContent & { dataString?: string }): Record<string, unknown> {
	return content.data ?? (content.dataString ? JSON.parse(content.dataString) as Record<string, unknown> : {});
}

export async function registerReplyCategory(): Promise<void> {
	await Notifications.setNotificationCategoryAsync(REPLY_CATEGORY, [{
		identifier: REPLY_ACTION,
		buttonTitle: "Reply",
		textInput: { submitButtonTitle: "Send", placeholder: "Message" },
		options: { opensAppToForeground: false, isAuthenticationRequired: true },
	}]);
}

/** What a typed answer gives the question: the option it names, else its own words where the question takes them. */
export function writtenAnswer(activity: ConversationActivity, harness: string | undefined, text: string): InputAnswers | undefined {
	const questions = cardQuestions(activity, harness);
	const question = questions?.length === 1 ? questions[0] : undefined;
	if (!question) return undefined;
	const said = text.toLowerCase();
	const option = question.options.find(({ value, label }) => [value, label, plainOption(label)].some((name) => name.toLowerCase() === said));
	if (option) return withAnswer({}, question, question.name, question.multi ? [option.value] : option.value);
	if (!question.other || (question.other.maxLength !== undefined && text.length > question.other.maxLength)) return undefined;
	return withAnswer({}, question, question.other.name, text);
}

async function deliver(config: ServerConfig, data: ReplyData & { sessionId: string }, text: string, clientMessageId: string, sendBy: number): Promise<void> {
	const send = async (request: () => Promise<unknown>) => {
		await request().catch((cause: unknown) => {
			throw cause instanceof UnreachableError || (cause instanceof ApiError && cause.code === "CHAT_REPLY_UNCONFIRMED") ? new AoError(UNCONFIRMED, "Check the chat.", { cause }) : cause;
		});
	};
	const page = await getConversationPage(config, data.sessionId);
	const open = [...(page.openQuestions ?? []), ...page.items].flatMap((item) => item.kind === "activity" && item.status === "pending" && (item.activityKind === "approval" || item.activityKind === "user_input") ? [item] : []);
	const wake = async () => { if (page.controller.state === "stopped") await resumeSessionAgent(config, data.sessionId); };
	if (data.type === "needs_input") {
		const question = open.find(({ id, activityKind }) => activityKind === "user_input" && id === data.questionId);
		if (!question?.requestId) throw new AoError("REPLY_QUESTION_CLOSED", "This question is no longer open.");
		const answers = writtenAnswer(question, page.harness, text);
		if (!answers) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
		await wake();
		const { requestId } = question;
		await send(() => resolveInput(config, data.sessionId, requestId, "accept", answers, sendBy));
		return;
	}
	if (open.length) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
	await wake();
	await send(() => sendConversationMessage(config, data.sessionId, { text, clientMessageId }, sendBy));
}

const running = new Map<string, Promise<void>>();

/**
 * Android hands one reply to both the background task and the app's listener,
 * and again to the next launch when the app was closed, so each is taken once.
 */
export function replyFromNotification(response: Notifications.NotificationResponse): Promise<void> {
	const key = `${notificationResponseKey(response)}:${contentHash(response.userText ?? "")}`;
	const started = running.get(key);
	if (started) return started;
	const run = reply(response, key);
	running.set(key, run);
	return run;
}

/** A reply the phone took. `sendBy` stays until it is settled, so a later launch can't give it more time. */
type TakenReply = { key: string; sendBy?: number };

async function takenReplies(): Promise<TakenReply[]> {
	try {
		return JSON.parse(await AsyncStorage.getItem(REPLIED_KEY) ?? "[]") as TakenReply[];
	} catch {
		return [];
	}
}

let remembering = Promise.resolve();

/** One at a time, so two replies at once keep both records. */
function remember(reply: TakenReply): Promise<void> {
	remembering = remembering.then(async () => {
		const others = (await takenReplies()).filter(({ key }) => key !== reply.key);
		await AsyncStorage.setItem(REPLIED_KEY, JSON.stringify([...others, reply].slice(-REPLIES_REMEMBERED))).catch(() => {});
	});
	return remembering;
}

/** Notifications that now say a reply was not sent. Another reply that went must not clear them. */
const saysNotSent = new Set<string>();

/** Android keeps a replied-to notification on screen when it is only dismissed, so a silent copy without the reply box takes its place first. */
async function dropReplyBox(identifier: string, { title, body }: Notifications.NotificationContent, data: Record<string, unknown>): Promise<void> {
	await Notifications.scheduleNotificationAsync({ identifier, content: { title, body, data: { ...data, replySent: true }, sound: false }, trigger: { channelId: "default" } }).catch(() => {});
	await new Promise((redrawn) => setTimeout(redrawn, REDRAW_MS));
}

async function reply(response: Notifications.NotificationResponse, key: string): Promise<void> {
	const now = Date.now();
	const taken = (await takenReplies()).find((earlier) => earlier.key === key);
	if (taken && taken.sendBy === undefined) return;
	const sendBy = taken?.sendBy ?? now + SEND_WITHIN_MS;
	const { identifier, content } = response.notification.request;
	const text = response.userText?.trim();
	if (!text) return;
	if (!taken) await remember({ key, sendBy });
	let raw: Record<string, unknown> = {};
	try {
		raw = replyData(content);
		const data = raw as ReplyData;
		if (now > sendBy) throw new AoError(UNCONFIRMED, "Check the chat.");
		if (!data.hostId || !data.sessionId) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
		const connected = await connectToHost(data.hostId, { refreshEndpoints: false });
		if (!connected.ok) throw new AoError("MACHINE_UNREACHABLE", connected.reason === "unknown-host" ? "This phone is no longer paired with that machine." : "Your machine didn't answer.");
		await deliver(connected.config, { ...data, sessionId: data.sessionId }, text, `notification-${data.notificationId ?? identifier}-${contentHash(text)}`, sendBy);
		await remember({ key });
		if (Platform.OS === "android" && !saysNotSent.has(identifier)) await dropReplyBox(identifier, content, raw);
		if (!saysNotSent.has(identifier)) await Notifications.dismissNotificationAsync(identifier).catch(() => {});
		return;
	} catch (cause) {
		saysNotSent.add(identifier);
		// It speaks for the app, so it drops the name an orchestrator's own notification is shown under.
		const { orchestratorName: _, ...rest } = raw;
		// In the same notification's place: Android keeps showing one that was replied to, as if the reply had gone.
		await Notifications.scheduleNotificationAsync({
			identifier,
			content: {
				title: cause instanceof AoError && cause.code === UNCONFIRMED ? "Reply may not have been sent" : "Reply not sent",
				body: `${userFacingError(cause)}\n“${text}”`,
				data: { ...rest, replyNotSent: true },
			},
			trigger: Platform.OS === "android" ? { channelId: "default" } : null,
		}).catch(() => {});
	}
	await remember({ key });
}
