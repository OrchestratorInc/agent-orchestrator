import { describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} } }));

const { cloudBoardKey, createCloudBoardSaver, parseCloudBoard, serializeCloudBoard } = await import("./cloudBoard");
const { BOARD_KEEP_MS } = await import("../boardSnapshot");

const board = (account = "u1", savedAt = 1_000) => ({
	account,
	savedAt,
	me: { user: { id: account, email: "u@example.com", displayName: "U" }, organizations: [] },
	org: { id: "o1", slug: "o", displayName: "O", role: "owner" },
	projects: [{ id: "p1", displayName: "web", repositoryUrl: "https://github.com/acme/web" }],
	sessions: [{ id: "s1", projectId: "p1" }],
}) as never;

describe("the Cloud account's saved board", () => {
	it("reads back what was saved, for that account only, while it is under a week old", () => {
		const text = serializeCloudBoard(board());
		expect(parseCloudBoard(text, "u1", 2_000)).toMatchObject({ account: "u1", org: { id: "o1" }, projects: [{ id: "p1" }], sessions: [{ id: "s1" }] });
		expect(parseCloudBoard(text, "u2", 2_000)).toBeNull();
		expect(parseCloudBoard(text, "u1", 1_000 + BOARD_KEEP_MS)).toBeNull();
	});

	it("drops a board not shaped as a live answer", () => {
		const broken = JSON.stringify({ ...JSON.parse(serializeCloudBoard(board())!), sessions: [{ title: "no id" }] });
		expect(parseCloudBoard(broken, "u1", 2_000)).toBeNull();
		expect(parseCloudBoard("not json", "u1", 2_000)).toBeNull();
	});

	it("writes the newest board, and none for an account forgotten while it waited", async () => {
		const writes: string[] = [];
		const saver = createCloudBoardSaver(async (key) => { writes.push(key); }, 60_000);
		saver.schedule(board("u1"));
		await saver.flush();
		expect(writes).toEqual([cloudBoardKey("u1")]);

		saver.schedule(board("u1"));
		await saver.forget("u1");
		await saver.flush();
		expect(writes).toEqual([cloudBoardKey("u1")]);
	});
});
