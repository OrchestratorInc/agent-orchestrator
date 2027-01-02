import { beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ sendMessage: vi.fn(), alert: vi.fn() }));
vi.mock("react-native", () => ({ Alert: { alert: fixtures.alert } }));
vi.mock("../haptics", () => ({ haptics: { success: vi.fn(), error: vi.fn() } }));
vi.mock("../connectionError", () => ({ userFacingError: (cause: unknown, fallback?: string) => fallback ?? String((cause as Error).message) }));
vi.mock("../api", () => {
	class ApiError extends Error {
		constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
	}
	return { ApiError, sendMessage: fixtures.sendMessage };
});

import type { BrowserAnnotationContext } from "../../../shared/browser/browser-annotations";
import { ApiError } from "../api";
import type { ServerConfig } from "../config";
import { sendPreviewComments } from "./previewCommentSender";
import { addPreviewComment, previewComments, removePreviewComments, updatePreviewComment } from "./previewComments";

const target = { host: "desktop.local", port: 3001 } as unknown as ServerConfig;
const KEY = "host-1|session-1";
const context = (url: string, overrides: Partial<BrowserAnnotationContext> = {}): BrowserAnnotationContext => ({
	url, title: "Todo app", tag: "button", classes: [], selector: "button#save", size: { width: 80, height: 32 }, rect: { x: 0, y: 0, width: 80, height: 32 }, visibleText: "Save", computedStyle: {}, ...overrides,
});
const queued = () => previewComments(KEY);

beforeEach(() => {
	removePreviewComments(KEY, queued().map((comment) => comment.id));
	fixtures.sendMessage.mockReset().mockResolvedValue(undefined);
	fixtures.alert.mockReset();
});

it("sends one message per page in the desktop's format and clears what went", async () => {
	addPreviewComment(KEY, context("http://app/"), "Green");
	addPreviewComment(KEY, context("http://app/about"), "Bigger");
	expect(await sendPreviewComments(target, "session-1", KEY, queued())).toEqual({ ok: true });
	expect(fixtures.sendMessage).toHaveBeenCalledTimes(2);
	const [config, session, message, options] = fixtures.sendMessage.mock.calls[0];
	expect([config, session, options]).toEqual([target, "session-1", { userAuthored: true }]);
	expect(message).toMatch(/^<browser_annotations>/);
	expect(message).toContain("Comment: Green");
	expect(fixtures.sendMessage.mock.calls[1][2]).toContain("about");
	expect(queued()).toHaveLength(0);
});

it("keeps the comments and says why when nothing went", async () => {
	fixtures.sendMessage.mockRejectedValue(new Error("offline"));
	addPreviewComment(KEY, context("http://app/"), "Green");
	expect(await sendPreviewComments(target, "session-1", KEY, queued())).toEqual({ ok: false, error: "Couldn't send the comments. Try again." });
	expect(queued()).toHaveLength(1);
});

it("says how many went when a later message fails, and keeps the rest", async () => {
	fixtures.sendMessage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
	addPreviewComment(KEY, context("http://app/"), "Green");
	addPreviewComment(KEY, context("http://app/about"), "Bigger");
	const result = await sendPreviewComments(target, "session-1", KEY, queued());
	expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/^Sent 1 of 2\. offline The rest are still here\.$/) });
	expect(queued().map((comment) => comment.body)).toEqual(["Bigger"]);
});

it("does not keep comments the agent received without confirming, and says to check the session", async () => {
	fixtures.sendMessage.mockRejectedValueOnce(new ApiError(409, "409 Conflict", "SESSION_DELIVERY_UNCONFIRMED"));
	addPreviewComment(KEY, context("http://app/"), "Green");
	expect(await sendPreviewComments(target, "session-1", KEY, queued())).toMatchObject({ ok: false });
	expect(fixtures.alert.mock.lastCall?.[0]).toBe("Check the session");
	expect(queued()).toHaveLength(0);
});

it("keeps a comment too long to send and says so", async () => {
	const page = `http://app/?q=${"界".repeat(600)}`;
	addPreviewComment(KEY, context(page, { selector: `div.${"界".repeat(150)}`, visibleText: "t".repeat(700) }), "评".repeat(470));
	expect(await sendPreviewComments(target, "session-1", KEY, queued())).toEqual({ ok: false, error: "A comment is too long to send with this page's details. Shorten it and send again." });
	expect(queued()).toHaveLength(1);
});

it("sends nothing without a connection", async () => {
	addPreviewComment(KEY, context("http://app/"), "Green");
	expect(await sendPreviewComments(null, "session-1", KEY, queued())).toMatchObject({ ok: false });
	expect(fixtures.sendMessage).not.toHaveBeenCalled();
	expect(queued()).toHaveLength(1);
});

it("keeps a comment edited while it was being sent", async () => {
	let finish!: () => void;
	fixtures.sendMessage.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
	const comment = addPreviewComment(KEY, context("http://app/"), "Green");
	const sending = sendPreviewComments(target, "session-1", KEY, queued());
	updatePreviewComment(KEY, comment.id, "Red");
	finish();
	await sending;
	expect(queued().map((queuedComment) => queuedComment.body)).toEqual(["Red"]);
});
