// @vitest-environment node
import type * as Notifications from "expo-notifications";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationActivity } from "./chat/types";

const mocks = vi.hoisted(() => ({
	storage: new Map<string, string>(),
	page: vi.fn(),
	send: vi.fn(async () => {}),
	resolve: vi.fn(async () => {}),
	approve: vi.fn(async () => {}),
	resume: vi.fn(async () => {}),
	connect: vi.fn(),
	notify: vi.fn(async () => ""),
	dismiss: vi.fn(async () => {}),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => mocks.storage.get(key) ?? null,
	setItem: async (key: string, value: string) => { mocks.storage.set(key, value); },
} }));
vi.mock("expo-notifications", () => ({ scheduleNotificationAsync: mocks.notify, dismissNotificationAsync: mocks.dismiss }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("./api", () => ({ resumeSessionAgent: mocks.resume, ApiError: class extends Error { constructor(readonly status: number, message: string, readonly code?: string) { super(message); } } }));
vi.mock("./chat/api", () => ({ getConversationPage: mocks.page, resolveApproval: mocks.approve, resolveInput: mocks.resolve, sendConversationMessage: mocks.send }));
vi.mock("./connectRuntime", () => ({ connectToHost: mocks.connect }));
vi.mock("./connectionError", () => ({ userFacingError: (error: Error) => error.message, UnreachableError: class extends Error {} }));

const config = { host: "h", httpPort: "1", muxPort: "", password: "p" };
const question = (requestId: string, written = true): ConversationActivity => ({
	kind: "activity", id: requestId, sequence: 5, turnId: "t", activityKind: "user_input", status: "pending", summary: "Which colour?", requestId,
	detail: { message: "Which colour?", schema: { properties: {
		question_0: { type: "string", enum: ["Teal", "Amber (Recommended)"] },
		...(written ? { question_0_custom: { type: "string", _meta: { _askUserQuestionCustomAnswer: { isCustomAnswer: true, questionId: "question_0" } } } } : {}),
	} } },
}) as unknown as ConversationActivity;
let id = 0;
const typed = (userText: string, type: string, questionId = type === "needs_input" ? "q1" : "", actionIdentifier = "reply") => ({
	actionIdentifier, userText,
	notification: { date: 1, request: { identifier: `n${++id}`, content: { data: { type, hostId: "mac", sessionId: "s1", notificationId: `r${id}`, questionId, askSessionId: questionId && "s1" } } } },
}) as unknown as Notifications.NotificationResponse;
const page = (items: unknown[], state = "ready") => ({ items, harness: "claude-code", controller: { state } });

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout"] }).setTimerTickMode("nextTimerAsync");
	vi.clearAllMocks();
	vi.resetModules();
	mocks.storage.clear();
	mocks.connect.mockResolvedValue({ ok: true, config });
	mocks.page.mockResolvedValue(page([]));
});

const load = () => import("./notificationReply");

describe("a reply typed in a notification", () => {
	it("is sent to the chat once, however often Android hands it over", async () => {
		const response = typed(" ship it ", "turn_finished");
		const first = await load();
		await Promise.all([first.replyFromNotification(response), first.replyFromNotification(response)]);
		vi.resetModules();
		await (await load()).replyFromNotification(response);
		expect(mocks.send).toHaveBeenCalledTimes(1);
		expect(mocks.send).toHaveBeenCalledWith(config, "s1", { text: "ship it", clientMessageId: expect.stringContaining(`notification-r${id}-`) }, expect.any(Number));
		expect(mocks.notify).toHaveBeenCalledTimes(1);
		expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ sound: false, data: expect.objectContaining({ replySent: true }) }) }));
	});

	it("reads the data as Android's background task gets it, and sends a second reply to the same notification", async () => {
		const response = typed("first", "turn_finished");
		const { data, ...content } = response.notification.request.content;
		const raw = (userText: string) => ({ ...response, userText, notification: { ...response.notification, request: { ...response.notification.request, content: { ...content, dataString: JSON.stringify(data) } } } }) as unknown as Notifications.NotificationResponse;
		const { replyFromNotification } = await load();
		await replyFromNotification(raw("first"));
		await replyFromNotification(raw("second"));
		expect(mocks.connect).toHaveBeenCalledWith("mac", expect.anything());
		expect(mocks.send).toHaveBeenCalledTimes(2);
	});

	it("wakes a stopped agent before a message or an answer", async () => {
		mocks.page.mockResolvedValue(page([], "stopped"));
		await (await load()).replyFromNotification(typed("go on", "turn_finished"));
		expect(mocks.resume).toHaveBeenCalledBefore(mocks.send);
		mocks.page.mockResolvedValue(page([question("q1")], "stopped"));
		await (await load()).replyFromNotification(typed("teal", "needs_input"));
		expect(mocks.resume).toHaveBeenCalledTimes(2);
		expect(mocks.resume).toHaveBeenCalledBefore(mocks.resolve);
	});

	it.each([
		["amber", { question_0: "Amber (Recommended)" }],
		["2.", { question_0: "Amber (Recommended)" }],
		["dark green", { question_0_custom: "dark green" }],
	])("answers the question it shows with %s, not a newer one", async (text, answers) => {
		mocks.page.mockResolvedValue(page([question("q1"), { ...question("q2"), sequence: 9 }]));
		await (await load()).replyFromNotification(typed(text, "needs_input"));
		expect(mocks.resolve).toHaveBeenCalledWith(config, "s1", "q1", "accept", answers, expect.any(Number));
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it.each([
		["1, 2", ["a", "b"]],
		["flat and rounded", ["b", "a"]],
	])("takes several choices from %s", async (text, picked) => {
		const several = question("q1");
		several.detail!.schema!.properties!.question_0 = { type: "array", items: { anyOf: [{ const: "a", title: "Rounded" }, { const: "b", title: "Flat" }] } };
		mocks.page.mockResolvedValue(page([several]));
		await (await load()).replyFromNotification(typed(text, "needs_input"));
		expect(mocks.resolve).toHaveBeenCalledWith(config, "s1", "q1", "accept", { question_0: picked }, expect.any(Number));
	});

	it("reads a number as itself where the choices are numbers", async () => {
		const retries = question("q1");
		retries.detail!.schema!.properties!.question_0 = { type: "string", oneOf: [{ const: "3", title: "3" }, { const: "1", title: "1" }] };
		mocks.page.mockResolvedValue(page([retries]));
		await (await load()).replyFromNotification(typed("1", "needs_input"));
		expect(mocks.resolve).toHaveBeenCalledWith(config, "s1", "q1", "accept", { question_0: "1" }, expect.any(Number));
	});

	it("sends a number no choice has back, not as the user's own words", async () => {
		mocks.page.mockResolvedValue(page([question("q1")]));
		await (await load()).replyFromNotification(typed("7", "needs_input"));
		expect(mocks.resolve).not.toHaveBeenCalled();
		expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ body: "Choose one, from 1 to 2.\n“7”" }) }));
	});

	const approval = (requestId: string, kinds = ["allow_always", "allow_once", "reject_once"]) => ({
		kind: "activity", id: requestId, activityKind: "approval", status: "pending", requestId, decisions: kinds.map((kind) => ({ id: `do-${kind}`, label: kind, kind })),
	});
	it.each([["approve", "do-allow_once"], ["deny", "do-reject_once"]])("answers %s for that request only, in the chat that asked, within 25 seconds of the tap", async (action, decision) => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		mocks.page.mockResolvedValue(page([approval("a0"), approval("a1")]));
		const response = typed("", "needs_input", "a1", action);
		response.notification.request.content.data!.askSessionId = "subagent";
		await (await load()).replyFromNotification(response);
		now.mockRestore();
		expect(mocks.approve).toHaveBeenCalledTimes(1);
		expect(mocks.approve).toHaveBeenCalledWith(config, "subagent", "a1", decision, 26_000);
	});

	it.each([
		["the request is closed", [approval("a2")]],
		["it can only be allowed for good", [approval("a1", ["allow_always", "reject_once"])]],
	])("approves nothing when %s", async (_why, items) => {
		mocks.page.mockResolvedValue(page(items));
		await (await load()).replyFromNotification(typed("", "needs_input", "a1", "approve"));
		expect(mocks.approve).not.toHaveBeenCalled();
		expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "Not approved" }) }));
	});

	it.each([
		["an approval is open", "turn_finished", [{ kind: "activity", activityKind: "approval", status: "pending" }]],
		["the question takes only its options", "needs_input", [question("q1", false)]],
		["the question is closed", "needs_input", [question("q2")]],
		["a question opened after the reply it follows", "turn_finished", [question("q1")]],
	])("never guesses when %s: it hands the words back", async (_why, type, items) => {
		mocks.page.mockResolvedValue(page(items));
		await (await load()).replyFromNotification(typed("yes do it", type));
		expect(mocks.resolve).not.toHaveBeenCalled();
		expect(mocks.send).not.toHaveBeenCalled();
		expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "Reply not sent", body: expect.stringContaining("“yes do it”") }) }));
	});

	it("answers an open question older than the page it reads", async () => {
		mocks.page.mockResolvedValue({ ...page([]), openQuestions: [question("q1")] });
		await (await load()).replyFromNotification(typed("teal", "needs_input"));
		expect(mocks.resolve).toHaveBeenCalledTimes(1);
	});

	it.each(["the machine went quiet", "the machine could not tell"])("does not say a reply failed when %s after it was sent", async (why) => {
		const { UnreachableError } = await import("./connectionError");
		const { ApiError } = await import("./api");
		mocks.send.mockRejectedValueOnce(why === "the machine went quiet" ? new UnreachableError("timeout") : new ApiError(409, "unconfirmed", "CHAT_REPLY_UNCONFIRMED"));
		await (await load()).replyFromNotification(typed("ship it", "turn_finished"));
		expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "Reply may not have been sent", body: "Check the chat.\n“ship it”" }) }));
	});

	it("remembers both of two replies sent at once", async () => {
		const [first, second] = [typed("one", "turn_finished"), typed("two", "turn_finished")];
		const { replyFromNotification } = await load();
		await Promise.all([replyFromNotification(first), replyFromNotification(second)]);
		vi.resetModules();
		const relaunched = await load();
		await relaunched.replyFromNotification(first);
		await relaunched.replyFromNotification(second);
		expect(mocks.send).toHaveBeenCalledTimes(2);
	});

	it("keeps saying a reply was not sent when another to the same notification was", async () => {
		const [went, failed] = [typed("yes", "turn_finished"), typed("no", "turn_finished")];
		failed.notification.request.identifier = went.notification.request.identifier;
		mocks.send.mockImplementationOnce(async () => {}).mockImplementationOnce(async () => { throw new Error("Refused."); });
		const { replyFromNotification } = await load();
		await Promise.all([replyFromNotification(went), replyFromNotification(failed)]);
		expect(mocks.notify).toHaveBeenLastCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "Reply not sent" }) }));
		expect(mocks.dismiss).not.toHaveBeenCalled();
	});

	it("does not send a reply late when the phone stopped the app before it went", async () => {
		const response = typed("ship it", "turn_finished");
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
		mocks.connect.mockReturnValueOnce(new Promise(() => {}));
		void (await load()).replyFromNotification(response);
		await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalled());
		vi.resetModules();
		now.mockReturnValue(60_000);
		await (await load()).replyFromNotification(response);
		now.mockRestore();
		expect(mocks.send).not.toHaveBeenCalled();
		expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ content: expect.objectContaining({ title: "Reply may not have been sent" }) }));
	});

	it("says so when the machine doesn't answer", async () => {
		mocks.connect.mockResolvedValue({ ok: false, reason: "unreachable" });
		await (await load()).replyFromNotification(typed("hello", "turn_finished"));
		expect(mocks.notify).toHaveBeenCalledTimes(1);
	});
});
