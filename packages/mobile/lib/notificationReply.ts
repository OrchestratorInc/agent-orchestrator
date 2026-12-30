import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { AoError } from "../../shared/telemetry/ao-error";
import { ApiError, resumeSessionAgent } from "./api";
import { getConversationPage, resolveApproval, resolveInput, sendConversationMessage } from "./chat/api";
import { inputOptions, validateInput } from "./chat/elicitationModel";
import { isWrittenAnswerTo, plainOption, type InputAnswers } from "./chat/orchestratorQuestion";
import { approvalLayout } from "./chat/requestDockModel";
import type { ConversationActivity } from "./chat/types";
import type { ServerConfig } from "./config";
import { connectToHost } from "./connectRuntime";
import { UnreachableError, userFacingError } from "./connectionError";
import { contentHash } from "./contentHash";
import { APPROVE_ACTION, DENY_ACTION, notificationResponseKey, REPLY_ACTION } from "./launchNotification";

/** The daemon names one of these on a notification that can be answered in place (domain.NotificationAnswer). */
const REPLY_CATEGORY = "reply";
const APPROVAL_CATEGORY = "approval";
/** From Android 12 a notification button can ask for the phone to be unlocked first. */
const ANDROID_LOCKED_BUTTONS = 31;

const REPLIED_KEY = "ao.notification.replied.v1";
const REPLIES_REMEMBERED = 20;
const OPEN_THE_CHAT = "Open the chat to answer.";
/** iOS lets a closed app run for about 30 s. An answer not on its way by then must not go out when the app next opens. */
const SEND_WITHIN_MS = 25_000;
const REDRAW_MS = 1_000;
const UNCONFIRMED = "REPLY_UNCONFIRMED";

type ReplyData = { type?: string; hostId?: string; sessionId?: string; notificationId?: string; questionId?: string; askSessionId?: string };

/** The background task gets the content as native keeps it, its data still a string. */
function replyData(content: Notifications.NotificationContent & { dataString?: string }): Record<string, unknown> {
	return content.data ?? (content.dataString ? JSON.parse(content.dataString) as Record<string, unknown> : {});
}

export async function registerAnswerCategories(): Promise<void> {
	await Notifications.setNotificationCategoryAsync(REPLY_CATEGORY, [{
		identifier: REPLY_ACTION,
		buttonTitle: "Reply",
		textInput: { submitButtonTitle: "Send", placeholder: "Message" },
		options: { opensAppToForeground: false, isAuthenticationRequired: true },
	}]);
	if (Platform.OS === "android" && Platform.Version < ANDROID_LOCKED_BUTTONS) return;
	await Notifications.setNotificationCategoryAsync(APPROVAL_CATEGORY, [
		{ identifier: APPROVE_ACTION, buttonTitle: "Approve", options: { opensAppToForeground: false, isAuthenticationRequired: true } },
		{ identifier: DENY_ACTION, buttonTitle: "Deny", options: { opensAppToForeground: false, isAuthenticationRequired: true, isDestructive: true } },
	]);
}

const ONLY_DIGITS = /^[\d\s]*$/;

/** The options a reply picks, by name or by the number the notification gives each. */
function pickedOptions(options: ReturnType<typeof inputOptions>, multi: boolean, text: string): string[] | undefined {
	const named = (name: string) => options.find(({ label }) => [label, plainOption(label)].some((each) => each.trim().toLowerCase() === name.toLowerCase()));
	const whole = named(text);
	if (whole) return [whole.value];
	const numbered = !options.some(({ label }) => ONLY_DIGITS.test(label));
	const parts = text.split(/\s*(?:,|&|\band\b)\s*|\s+(?=\d)/i).filter(Boolean);
	const picked = parts.map((part) => named(part) ?? (numbered && /^\d+[.)]?$/.test(part) ? options[parseInt(part, 10) - 1] : undefined));
	if (picked.length && (multi || picked.length === 1) && picked.every((option) => option !== undefined)) return [...new Set(picked.map(({ value }) => value))];
	if (numbered && options.length && /^[\d\s,.)&]+$/.test(text)) {
		throw new AoError("REPLY_NOT_A_CHOICE", multi ? `Choose from 1 to ${options.length}.` : `Choose one, from 1 to ${options.length}.`);
	}
	return undefined;
}

const WRITTEN_FIELD = /^(?:question_\d+_custom|q\d+_other|codex_other_\d+_*)$/;

/** What a typed answer gives the question: the options it picks, else its own words where the question takes them. */
export function writtenAnswer(activity: ConversationActivity, text: string): InputAnswers | undefined {
	if (activity.detail?.inputMode === "url") return undefined;
	const properties = Object.entries(activity.detail?.schema?.properties ?? {});
	const asked = properties.filter(([name]) => !WRITTEN_FIELD.test(name));
	if (asked.length !== 1) return undefined;
	const [name, property] = asked[0];
	const options = inputOptions(property);
	const multi = property.type === "array";
	const picked = pickedOptions(options, multi, text);
	if (picked) return { [name]: multi ? picked : picked[0] };
	const [field, written] = options.length ? properties.find(([each]) => each !== name) ?? [] : asked[0];
	if (!field || !written || (written.type ?? "string") !== "string" || validateInput(written, text)) return undefined;
	const required = activity.detail?.schema?.required ?? [];
	if (field !== name && required.includes(name) && !isWrittenAnswerTo(written, name)) return undefined;
	return { [field]: text };
}

async function deliver(config: ServerConfig, data: ReplyData & { sessionId: string }, action: string, text: string, clientMessageId: string, sendBy: number): Promise<void> {
	const send = async (request: () => Promise<unknown>) => {
		await request().catch((cause: unknown) => {
			throw cause instanceof UnreachableError || (cause instanceof ApiError && cause.code === "CHAT_REPLY_UNCONFIRMED") ? new AoError(UNCONFIRMED, "Check the chat.", { cause }) : cause;
		});
	};
	// A subagent's request comes in its parent's notification, and is answered in its own chat.
	const sessionId = data.askSessionId || data.sessionId;
	const page = await getConversationPage(config, sessionId);
	const open = [...(page.openQuestions ?? []), ...page.items].flatMap((item) => item.kind === "activity" && item.status === "pending" && (item.activityKind === "approval" || item.activityKind === "user_input") ? [item] : []);
	const wake = async () => { if (page.controller.state === "stopped") await resumeSessionAgent(config, sessionId); };
	if (action !== REPLY_ACTION) {
		const approval = open.find(({ id, activityKind }) => activityKind === "approval" && id === data.questionId);
		if (!approval?.requestId) throw new AoError("REPLY_APPROVAL_CLOSED", "This request is no longer open.");
		const { allow, deny } = approvalLayout(approval.decisions ?? []);
		const decision = action === APPROVE_ACTION ? allow : deny;
		if (!decision) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
		await wake();
		const { requestId } = approval;
		await send(() => resolveApproval(config, sessionId, requestId, decision.id, sendBy));
		return;
	}
	if (data.type === "needs_input") {
		const question = open.find(({ id, activityKind }) => activityKind === "user_input" && id === data.questionId);
		if (!question?.requestId) throw new AoError("REPLY_QUESTION_CLOSED", "This question is no longer open.");
		const answers = writtenAnswer(question, text);
		if (!answers) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
		await wake();
		const { requestId } = question;
		await send(() => resolveInput(config, sessionId, requestId, "accept", answers, sendBy));
		return;
	}
	if (open.length) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
	await wake();
	await send(() => sendConversationMessage(config, sessionId, { text, clientMessageId }, sendBy));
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

const FAILED: Record<string, [notSent: string, unconfirmed: string]> = {
	[REPLY_ACTION]: ["Reply not sent", "Reply may not have been sent"],
	[APPROVE_ACTION]: ["Not approved", "May not have been approved"],
	[DENY_ACTION]: ["Not denied", "May not have been denied"],
};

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
	const action = response.actionIdentifier;
	const text = response.userText?.trim() ?? "";
	if (action === REPLY_ACTION && !text) return;
	if (!taken) await remember({ key, sendBy });
	let raw: Record<string, unknown> = {};
	try {
		raw = replyData(content);
		const data = raw as ReplyData;
		if (now > sendBy) throw new AoError(UNCONFIRMED, "Check the chat.");
		if (!data.hostId || !data.sessionId) throw new AoError("REPLY_NEEDS_CHAT", OPEN_THE_CHAT);
		const connected = await connectToHost(data.hostId, { refreshEndpoints: false });
		if (!connected.ok) throw new AoError("MACHINE_UNREACHABLE", connected.reason === "unknown-host" ? "This phone is no longer paired with that machine." : "Your machine didn't answer.");
		await deliver(connected.config, { ...data, sessionId: data.sessionId }, action, text, `notification-${data.notificationId ?? identifier}-${contentHash(text)}`, sendBy);
		await remember({ key });
		if (Platform.OS === "android" && action === REPLY_ACTION && !saysNotSent.has(identifier)) await dropReplyBox(identifier, content, raw);
		if (!saysNotSent.has(identifier)) await Notifications.dismissNotificationAsync(identifier).catch(() => {});
		return;
	} catch (cause) {
		saysNotSent.add(identifier);
		const [notSent, unconfirmed] = FAILED[action] ?? FAILED[REPLY_ACTION];
		// It speaks for the app, so it drops the name an orchestrator's own notification is shown under.
		const { orchestratorName: _, ...rest } = raw;
		// In the same notification's place: Android keeps showing one that was replied to, as if the reply had gone.
		await Notifications.scheduleNotificationAsync({
			identifier,
			content: {
				title: cause instanceof AoError && cause.code === UNCONFIRMED ? unconfirmed : notSent,
				body: text ? `${userFacingError(cause)}\n“${text}”` : userFacingError(cause),
				data: { ...rest, replyNotSent: true },
			},
			trigger: Platform.OS === "android" ? { channelId: "default" } : null,
		}).catch(() => {});
	}
	await remember({ key });
}
