import { describe, expect, it } from "vitest";
import { applyBoardChange, boardDifference, guarded, readBoard, type BoardChange } from "./board-file";

const page = (lines: string) => `<!doctype html>\n<html><body>\n<!-- keep -->\n<main data-board>\n${lines}\n</main>\n</body></html>\n`;
const FILE = page(`  <div id="a" data-type="box" data-x="0" data-y="0">One</div>
  <div id="b" data-type="note" data-x="300" data-y="0">Two</div>
  <div id="ab" data-type="arrow" data-from="a" data-to="b"></div>`);
const made = (source: string, change: BoardChange) => guarded(readBoard(source)!, change);
const text = (source: string, id: string) => readBoard(source)?.items.find((item) => item.id === id)?.text;

describe("a whiteboard changed by the person and the agent at once", () => {
	const move = made(FILE, [{ kind: "set", id: "a", fields: { x: 80, y: 40 } }]);

	it("keeps both when they are to different items, and nothing else changes", () => {
		const agent = FILE.replace("Two", "Two by agent");
		expect(applyBoardChange(agent, move)).toEqual({ source: agent.replace('data-x="0" data-y="0"', 'data-x="80" data-y="40"'), lost: [], refused: false });
	});

	it("leaves the agent's place alone and says so", () => {
		const agent = FILE.replace('data-x="0"', 'data-x="500"');
		expect(applyBoardChange(agent, move)).toEqual({ source: agent, lost: [], refused: true });
	});

	it("hands back typed words that have nowhere to go", () => {
		const typed: BoardChange = [{ kind: "text", id: "b", before: "Two", after: "Mine <now>" }];
		for (const agent of [FILE.replace("Two", "Theirs"), FILE.replace(/ {2}<div id="b".*\n/, "")]) {
			expect(applyBoardChange(agent, typed)).toEqual({ source: agent, lost: ["Mine <now>"], refused: true });
		}
		expect(text(applyBoardChange(FILE, typed)!.source, "b")).toBe("Mine <now>");
	});

	it("does not remove an item whose words the agent has changed", () => {
		const agent = FILE.replace("Two", "Theirs");
		const change: BoardChange = [{ kind: "remove", id: "b", text: "Two" }];
		expect(applyBoardChange(agent, change)).toMatchObject({ source: agent, refused: true });
	});

	it("writes a change once, also when it is sent again after a lost answer", () => {
		const change: BoardChange = [...move, { kind: "add", item: { id: "c", kind: "note", text: "New", x: 8, y: 8 } }, { kind: "remove", id: "b", text: "Two" }];
		const once = applyBoardChange(FILE, change)!.source;
		expect(readBoard(once)?.items.map(({ id }) => id)).toEqual(["a", "c"]);
		expect(applyBoardChange(once, change)?.source).toBe(once);
	});

	it("undoes the person's own step and keeps what the agent has added since", () => {
		const change: BoardChange = [...move, { kind: "add", item: { id: "c", kind: "note", text: "New", x: 8, y: 8 } }];
		const after = applyBoardChange(FILE, change)!.source;
		expect(applyBoardChange(after, boardDifference(after, FILE)!)?.source).toBe(FILE);
		const agent = after.replace("</main>", '  <div id="d" data-type="box">By agent</div>\n</main>').replace("Two", "Two by agent");
		const undone = applyBoardChange(agent, boardDifference(after, FILE)!)!.source;
		expect(readBoard(undone)?.items.map(({ id }) => id)).toEqual(["a", "b", "ab", "d"]);
		expect(text(undone, "b")).toBe("Two by agent");
		expect(readBoard(undone)?.items[0]).toMatchObject({ x: 0, y: 0 });
	});

	it("takes a file with an item left open for no board", () => {
		expect(readBoard(page('<div id="a" data-type="box">One'))).toBeNull();
		expect(applyBoardChange("", move)).toBeNull();
	});
});
