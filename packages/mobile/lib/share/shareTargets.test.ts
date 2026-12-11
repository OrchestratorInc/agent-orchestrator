// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { DashboardSession } from "../api";
import type { ConversationItem } from "../chat/types";
import type { HostedProjectRow } from "../hostedRows";
import { CLOUD_HOST_ID } from "../cloud/mapping";
import { addToDraft, holdOrder, inlineImages, lastReplyMarkdown, shareableOrchestrator, shareableWorker, shareTail } from "./shareTargets";

const session = (overrides: Partial<DashboardSession> & { hostId?: string } = {}) =>
	({ id: "s1", projectId: "p1", status: "working", mode: "chat", kind: "worker", ...overrides }) as DashboardSession & { hostId?: string };

const reply = (role: "user" | "assistant", text: string): ConversationItem =>
	({ kind: "message", id: `${role}-${text}`, sequence: 1, revision: 1, role, origin: "provider", text, streaming: false }) as ConversationItem;

describe("shareableWorker", () => {
	it("takes running chat workers", () => {
		expect(shareableWorker(session({ hostId: "mac" }))).toBe(true);
	});
	it("takes Cloud chat workers too", () => {
		expect(shareableWorker(session({ hostId: CLOUD_HOST_ID }))).toBe(true);
		expect(shareableWorker(session({ hostId: CLOUD_HOST_ID, mode: "tui" }))).toBe(false);
	});
	it("leaves out terminal, archived and orchestrator sessions", () => {
		expect(shareableWorker(session({ mode: "tui" }))).toBe(false);
		expect(shareableWorker(session({ status: "terminated" }))).toBe(false);
		expect(shareableWorker(session({ kind: "orchestrator" }))).toBe(false);
	});
});

describe("shareableOrchestrator", () => {
	const row = (action: string, hostId = "mac", id: string | null = "o1") =>
		({ action, link: id ? { id } : null, project: { id: "p1", name: "ao", hostId, hostName: "Mac" } }) as unknown as HostedProjectRow;
	it("takes running orchestrators on paired machines and in Cloud", () => {
		expect(shareableOrchestrator(row("open"))).toBe(true);
		expect(shareableOrchestrator(row("open", CLOUD_HOST_ID))).toBe(true);
	});
	it("leaves out ones not running", () => {
		expect(shareableOrchestrator(row("start"))).toBe(false);
		expect(shareableOrchestrator(row("open", "mac", null))).toBe(false);
	});
});

describe("holdOrder", () => {
	it("keeps the opening order and puts newcomers after it", () => {
		expect(holdOrder(["c", "new", "a", "b"], (key) => key, ["a", "b", "c"])).toEqual(["a", "b", "c", "new"]);
	});
});

describe("lastReplyMarkdown", () => {
	it("is the newest assistant message, whole and as written", () => {
		const items = [reply("assistant", "old"), reply("assistant", "## Done\n\nFixed **the bug** in `api.ts`.\n- see [PR](https://x)"), reply("user", "thanks")];
		expect(lastReplyMarkdown(items)).toBe("## Done\n\nFixed **the bug** in `api.ts`.\n- see [PR](https://x)");
	});
	it("skips empty replies and is empty before any reply", () => {
		expect(lastReplyMarkdown([reply("assistant", "real"), reply("assistant", "  \n ")])).toBe("real");
		expect(lastReplyMarkdown([reply("user", "hi")])).toBe("");
	});
	it("keeps a long reply whole", () => {
		const long = "word ".repeat(200).trim();
		expect(lastReplyMarkdown([reply("assistant", long)])).toBe(long);
	});
});

describe("addToDraft", () => {
	const files = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({ name: `${prefix}${index}.png`, mimeType: "image/png", readData: async () => "" }));

	it("keeps every file already held and counts the new ones with no room", () => {
		const next = addToDraft({ text: "first", files: files(9, "held") }, { text: "second", files: files(1, "new") });
		expect(next.files.map((file) => file.name)).toEqual(files(9, "held").map((file) => file.name));
		expect(next.left).toBe(1);
		expect(next.text).toBe("first\n\nsecond");
	});

	it("adds what fits", () => {
		const next = addToDraft({ text: "", files: files(6, "held") }, { text: "", files: files(3, "new") });
		expect(next.files).toHaveLength(8);
		expect(next.left).toBe(1);
	});
});

it("finds what a later share added to an earlier one", () => {
	const file = (name: string) => ({ name, mimeType: "image/png", readData: async () => "" });
	const seen = { text: "first", files: [file("a.png")] };
	expect(shareTail(seen, { text: "first\n\nsecond", files: [file("a.png"), file("b.png")] })).toMatchObject({ text: "second", files: [{ name: "b.png" }] });
	expect(shareTail(seen, seen)).toEqual({ text: "", files: [] });
});
