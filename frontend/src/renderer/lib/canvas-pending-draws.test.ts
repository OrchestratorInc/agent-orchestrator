// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConversationActivity, ConversationTurn } from "../types/conversation";
import { conversationCanvasDraws, type PlacedCanvasFrame, pendingCanvasDraws } from "./canvas-pending-draws";

const STARTED = "2026-12-10T00:01:00Z";
const BEFORE = "2026-12-10T00:00:00Z";
const AFTER = "2026-12-10T00:02:00Z";

/** A Claude Code canvas call over ACP, as the conversation records it. */
function call(tool: string, input: unknown, overrides: Partial<ConversationActivity> = {}): ConversationActivity {
	return {
		kind: "activity",
		id: "call-1",
		turnId: "turn-1",
		sequence: 1,
		revision: 1,
		activityKind: "mcp_tool",
		status: "running",
		summary: `mcp__ao__${tool}`,
		detail: { providerToolName: `mcp__ao__${tool}`, input },
		createdAt: STARTED,
		...overrides,
	};
}

function frame(id: string, x: number, overrides: Partial<PlacedCanvasFrame> = {}): PlacedCanvasFrame {
	return { id, title: id, x, y: 0, width: 720, height: 520, updatedAt: BEFORE, ...overrides };
}

const row = [frame("a", 0), frame("b", 800), frame("c", 1600)];
const running = new Set(["turn-1"]);
const newFrame = (title: string) => ({ title, x: 9999, y: 0, width: 720, height: 520, html: "<p>x</p>" });

describe("pendingCanvasDraws", () => {
	it("puts a new frame's skeleton where the canvas will place it, not at the agent's x and y", () => {
		const { pendingFrames } = pendingCanvasDraws([call("canvas_put_frames", { frames: [newFrame("Next")] })], running, row);
		expect(pendingFrames).toEqual([{ id: "pending:call-1:0", title: "Next", x: 0, y: 600, width: 720, height: 520 }]);
	});

	it("places each new frame of one call after the ones before it", () => {
		const { pendingFrames } = pendingCanvasDraws([call("canvas_put_frames", { frames: [newFrame("One"), newFrame("Two")] })], running, row);
		expect(pendingFrames.map(({ x, y }) => [x, y])).toEqual([[0, 600], [800, 600]]);
	});

	it("shows one frame the size of the last before the call's arguments arrive", () => {
		const last = frame("tall", 2400, { width: 390, height: 844 });
		const { pendingFrames } = pendingCanvasDraws([call("canvas_put_frames", undefined)], running, [...row, last]);
		expect(pendingFrames).toHaveLength(1);
		expect(pendingFrames[0]).toMatchObject({ title: undefined, width: 390, height: 844 });
	});

	it("drops the skeleton once the call's frame is on the board", () => {
		const landed = [...row, frame("next", 0, { title: "Next", y: 600, updatedAt: AFTER })];
		expect(pendingCanvasDraws([call("canvas_put_frames", { frames: [newFrame("Next")] })], running, landed).pendingFrames).toEqual([]);
		const named = { ...newFrame("Next"), id: "next" };
		expect(pendingCanvasDraws([call("canvas_put_frames", { frames: [named] })], running, landed).pendingFrames).toEqual([]);
	});

	it("keeps the placeholder when another frame is saved meanwhile", () => {
		const saved = row.map((entry) => (entry.id === "b" ? { ...entry, updatedAt: AFTER } : entry));
		expect(pendingCanvasDraws([call("canvas_put_frames", undefined)], running, saved).pendingFrames).toHaveLength(1);
	});

	it("matches a frame named by id only by that id", () => {
		const home = frame("home", 0, { title: "Home", y: 600, updatedAt: AFTER });
		const copy = { ...newFrame("Home"), id: "home-2" };
		expect(pendingCanvasDraws([call("canvas_put_frames", { frames: [copy] })], running, [...row, home]).pendingFrames).toHaveLength(1);
	});

	it("places skeletons after the moves and resizes earlier in the call", () => {
		const resize = { id: "a", width: 1440 };
		const { pendingFrames } = pendingCanvasDraws([call("canvas_put_frames", { frames: [resize, newFrame("Next")] })], running, [frame("a", 0)]);
		expect(pendingFrames.map(({ x, y }) => [x, y])).toEqual([[0, 600]]);
	});

	it("reads frame ids and sizes from a call whose pages were too long to keep", () => {
		const truncated = { truncated: true, frames: [{ id: "b" }, { title: "Next", width: 720, height: 520 }] };
		const draws = pendingCanvasDraws([call("canvas_put_frames", truncated)], running, row);
		expect([...draws.editingFrameIds]).toEqual(["b"]);
		expect(draws.pendingFrames.map(({ x, y, title }) => [x, y, title])).toEqual([[0, 600, "Next"]]);
	});

	it("ignores calls whose turn is no longer running", () => {
		const stuck = call("canvas_put_frames", { frames: [newFrame("Next")] });
		expect(pendingCanvasDraws([stuck], new Set(), row).pendingFrames).toEqual([]);
		expect(pendingCanvasDraws([stuck], new Set(["turn-2"]), row).pendingFrames).toEqual([]);
		expect(pendingCanvasDraws([{ ...stuck, status: "completed" }], running, row).pendingFrames).toEqual([]);
	});

	it("marks frames being rewritten until the write lands", () => {
		const edit = call("canvas_edit_frame", { id: "b", edits: [] });
		const put = call("canvas_put_frames", { frames: [{ id: "c", html: "<p>new</p>" }, { id: "a", x: 40 }] }, { id: "call-2" });
		expect([...pendingCanvasDraws([edit, put], running, row).editingFrameIds]).toEqual(["b", "c"]);
		const written = row.map((entry) => ({ ...entry, updatedAt: AFTER }));
		expect(pendingCanvasDraws([edit, put], running, written).editingFrameIds.size).toBe(0);
	});
});

describe("pendingCanvasDraws within one call", () => {
	// The store makes "a", then the second entry moves the frame it just made.
	it("moves the skeleton of a frame made earlier in the call instead of adding another", () => {
		const { pendingFrames } = pendingCanvasDraws([call("canvas_put_frames", { frames: [
			{ id: "a", title: "A", width: 720, height: 520, html: "<p>A</p>" },
			{ id: "a", x: 4000, y: 3000 },
		] })], running, []);
		expect(pendingFrames).toEqual([{ id: "pending:call-1:0", title: "A", x: 4000, y: 3000, width: 720, height: 520 }]);
	});
});

describe("conversationCanvasDraws", () => {
	const turn = (state: string) => ({ id: "turn-1", state }) as ConversationTurn;
	const draw = call("canvas_put_frames", { frames: [newFrame("Next")] });

	it("draws while the live page holds the turn running", () => {
		expect(conversationCanvasDraws([{ turns: [turn("running")], items: [draw] }], row).pendingFrames).toHaveLength(1);
	});

	// An older page can keep a turn the live page has since ended, with its
	// canvas call still marked running: the newest copy wins.
	it("stops drawing once the live page ends the turn, whatever an older page holds", () => {
		const live = { turns: [turn("failed")], items: [] };
		const older = { turns: [turn("running")], items: [draw] };
		expect(conversationCanvasDraws([live, older], row).pendingFrames).toEqual([]);
	});

	it("takes an item's newest copy", () => {
		const live = { turns: [turn("running")], items: [{ ...draw, status: "completed" as const }] };
		const older = { turns: [turn("running")], items: [draw] };
		const { pendingFrames } = conversationCanvasDraws([live, older], row);
		expect(pendingFrames).toEqual([]);
	});
});
