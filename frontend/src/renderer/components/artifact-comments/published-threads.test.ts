// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ArtifactCommentPlace } from "../../../shared/artifact-comment-batch";
import { artifactAnchorTextHash, imageCommentAnchor, isArtifactCommentAnchor, videoCommentAnchor, type ArtifactCommentThread } from "../../../shared/artifact-comments";
import { publishedAnchor, publishedPlace, publishedThreadAsLocal, publishedThreadFor, publishedThreadShown } from "./published-threads";
import { withKeptText } from "../../stores/artifact-comments-store";

describe("published threads", () => {
	it.each<[string, ArtifactCommentPlace, string]>([
		["selected text", { kind: "selection", quote: "Ship on Friday." }, "plan.md"],
		["a code line", { kind: "line", line: 3, code: "const a = 1;" }, "main.ts"],
		["code lines", { kind: "line", line: 3, endLine: 5, code: "const a = 1;" }, "main.ts"],
		["a picked element", { kind: "described", where: "the picked img" }, "page.html"],
		["the whole file", { kind: "file" }, "plan.md"],
		["a box on a picture", { kind: "media", anchor: imageCommentAnchor({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }) }, "shot.png"],
	])("finds %s on the file again from its anchor on the link", async (_what, place, path) => {
		const anchor = await publishedAnchor(place, path);
		expect(isArtifactCommentAnchor(anchor)).toBe(true);
		expect(publishedPlace(anchor)).toEqual(place);
	});

	it("keeps a selection's quote as the link takes it: no NUL, and nothing blank to the link at either end", async () => {
		const anchor = await publishedAnchor({ kind: "selection", quote: "\u0085 Ship\0 on Friday. \u0085" }, "plan.md");
		expect(anchor).toMatchObject({ quote: "Ship on Friday.", excerpt: "Ship on Friday." });
		expect(isArtifactCommentAnchor(anchor)).toBe(true);
		const blank = await publishedAnchor({ kind: "selection", quote: "\u0085\0\u0085" }, "plan.md");
		expect(blank.quote).toBeUndefined();
		expect(isArtifactCommentAnchor(blank)).toBe(true);
		expect(isArtifactCommentAnchor({ ...anchor, quote: "\u0085" })).toBe(false);
		expect(isArtifactCommentAnchor({ ...anchor, quote: "a\0b" })).toBe(false);
	});

	it("finds a range of lines by its first line, as the page's anchors are", async () => {
		const anchor = await publishedAnchor({ kind: "line", line: 3, endLine: 5, code: "const a = 1;\nconst b = 2;\nconst c = 3;" }, "main.ts");
		expect(anchor).toEqual(await publishedAnchor({ kind: "line", line: 3, endLine: 5, code: "const a = 1;" }, "main.ts"));
		expect(publishedPlace(anchor)).toEqual({ kind: "line", line: 3, endLine: 5, code: "const a = 1;" });
	});

	const LONG = `const all = [${"1, ".repeat(80)}];`;
	it.each<[string, ArtifactCommentPlace, string]>([
		["several lines of code", { kind: "line", line: 3, endLine: 5, code: "\tconst a = 1;\n\n\tconst secret = 3;" }, "main.ts"],
		["a long line of code", { kind: "line", line: 3, code: LONG }, "main.ts"],
		["a page's source", { kind: "line", line: 12, endLine: 13, code: `${LONG}\n<p>secret</p>` }, "page.html"],
		["a picture's source", { kind: "selection", quote: LONG }, "chart.svg"],
		["long selected text", { kind: "selection", quote: LONG }, "plan.md"],
	])("puts no more than the excerpt of %s in the comment on the link, and gives the agent what is kept here", async (_what, place, path) => {
		const { anchor, body } = await publishedThreadFor(place, path, "Name these");
		const said = body.replace(/^> /, "").replace(/…?\n\nName these$/, "");
		expect(said === "Name these" || said.length <= 120).toBe(true);
		expect(body).not.toContain("secret");
		const { quote: _gone, ...older } = anchor;
		const thread = threadOn(older, body);
		expect(publishedThreadShown(thread).comments[0]!.body).not.toContain("secret");
		const full = place.kind === "line" ? place.code! : (place as { quote: string }).quote;
		const whole = withKeptText(publishedThreadAsLocal(thread)!, full);
		expect(JSON.stringify([whole.place, whole.comments[0]!.body.replaceAll("\n> ", "\n")])).toContain(JSON.stringify(full).slice(1, -1));
		expect(whole.comments[0]!.body.endsWith("Name these")).toBe(true);
		expect(withKeptText(whole, undefined)).toBe(whole);
	});

	it("puts a whole picture or video where its page shows comments", async () => {
		expect(await publishedAnchor({ kind: "file" }, "shot.png")).toEqual(imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 }));
		expect(await publishedAnchor({ kind: "file" }, "demo.mp4")).toEqual(videoCommentAnchor(0));
	});

	it("puts a table's row on its text, and quotes a picture's source in the comment", async () => {
		const row = await publishedAnchor({ kind: "line", line: 4, code: "Bob,42" }, "people.csv");
		expect(publishedPlace(row)).toEqual({ kind: "selection", quote: "Bob,42" });
		expect(await publishedThreadFor({ kind: "line", line: 2, code: "<rect/>" }, "chart.svg", "Wider")).toEqual({
			anchor: imageCommentAnchor({ x: 0, y: 0, w: 1, h: 1 }),
			body: "> <rect/>\n\nWider",
		});
	});

	it("puts a comment on a page's source line on the whole page, quoting the line in the comment", async () => {
		for (const path of ["page.html", "plan.md"]) {
			expect(await publishedThreadFor({ kind: "line", line: 12, code: "<div class=\"hero\">" }, path, "Too tall")).toEqual({
				anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" },
				body: "> <div class=\"hero\">\n\nToo tall",
			});
		}
	});

	it("finds an older thread with no quote by its excerpt, and an element with neither by what it is", () => {
		const base = { path: "body>main:1>p:2", tag: "p", textHash: "000000000000000a" };
		expect(publishedPlace({ ...base, excerpt: "Ship on Friday." })).toEqual({ kind: "selection", quote: "Ship on Friday." });
		expect(publishedPlace({ ...base, excerpt: "" })).toEqual({ kind: "described", where: "the picked p", path: base.path });
		expect(publishedPlace({ ...base, excerpt: "", kind: "unknown-kind" } as never)).toBeNull();
	});

	const threadOn = (anchor: Partial<ArtifactCommentThread["anchor"]>, body: string, first = {}) => ({
		id: "t1", version: 1, status: "open", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "", ...anchor },
		createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T00:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
		comments: [{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "sam", name: "Sam" }, body, createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false, ...first }],
	}) as unknown as ArtifactCommentThread;

	it.each<[string, ArtifactCommentPlace, string]>([
		["selected text", { kind: "selection", quote: "Ship on Friday." }, "> Ship on Friday.\n\nWhich one?"],
		["a picked element", { kind: "described", where: "the picked image \"Revenue chart\"" }, "> the picked image \"Revenue chart\"\n\nWhich one?"],
	])("says what a comment on %s is about in its body, for people reading the link on the web, and shows it here once", async (_what, place, body) => {
		const start = await publishedThreadFor(place, "page.html", "Which one?");
		expect(start.body).toBe(body);
		// The anchor still says it too.
		expect(start.anchor).toEqual(await publishedAnchor(place, "page.html"));
		const thread = threadOn(start.anchor, start.body);
		expect(publishedThreadAsLocal(thread)).toMatchObject({ place, comments: [{ body: "Which one?" }] });
		expect(publishedThreadShown(thread).comments[0]!.body).toBe("Which one?");
	});

	it("puts a picked element with no text on its own place on the page, still described for readers on the web", async () => {
		const place: ArtifactCommentPlace = { kind: "described", where: "the picked image \"Revenue chart\"", path: "body>main:1>img:2", signature: "img#revenue", linkText: "" };
		const start = await publishedThreadFor(place, "page.html", "Label the axis");
		expect(start).toEqual({
			anchor: { path: "body>main:1>img:2", tag: "img", textHash: "e3b0c44298fc1c14", excerpt: "the picked image \"Revenue chart\"" },
			body: "> the picked image \"Revenue chart\"\n\nLabel the axis",
		});
		expect(isArtifactCommentAnchor(start.anchor)).toBe(true);
		const { where, path } = place;
		expect(publishedThreadAsLocal(threadOn(start.anchor, start.body))).toMatchObject({ place: { kind: "described", where, path }, comments: [{ body: "Label the axis" }] });
		// The link's page hashes an SVG's own styles as its text: without them, it would pin another graphic.
		const svg = { ...place, where: "the picked graphic", path: "body>svg:1" };
		expect((await publishedAnchor({ ...svg, linkText: ".a{fill:red}" }, "page.html")).textHash).toBe(await artifactAnchorTextHash(".a{fill:red}"));
		expect(await publishedAnchor({ ...svg, linkText: undefined }, "page.html")).toMatchObject({ path: "body" });
	});

	it("reads a whole-file comment an earlier app moved to the link as on the whole file", () => {
		const long = `Shorten the intro please, ${"it repeats the summary ".repeat(8)}`.trim();
		for (const body of ["Shorten the intro please", long, "the picked colours are too dark"]) {
			expect(publishedThreadAsLocal(threadOn({ excerpt: body.slice(0, 120) }, body))).toMatchObject({ place: { kind: "file" }, comments: [{ body }] });
		}
		// Edited or deleted since, its old text is not taken for the file's.
		expect(publishedThreadAsLocal(threadOn({ excerpt: "Shorten the intro" }, "Shorten it", { editedAt: "2026-12-21T01:00:00Z" }))?.place).toEqual({ kind: "file" });
		expect(publishedThreadAsLocal(threadOn({ excerpt: "Shorten the intro" }, "", { deleted: true }))?.place).toEqual({ kind: "file" });
	});

	it("reads a comment on text an earlier app moved to the link as on that text, once", () => {
		const text = `Ship on Friday ${"after the release notes are reviewed ".repeat(6)}and not before`;
		expect(publishedThreadAsLocal(threadOn({ excerpt: text.slice(0, 120) }, `> ${text}\n\nWhich Friday?`))).toMatchObject({ place: { kind: "selection", quote: text }, comments: [{ body: "Which Friday?" }] });
	});

	it("draws a published thread with each comment's author, a deleted one empty, and resolved as resolved", () => {
		const thread = {
			id: "t1", version: 1, status: "resolved", anchor: { path: "body", tag: "body", textHash: "e3b0c44298fc1c14", excerpt: "" },
			createdAt: "2026-12-21T00:00:00Z", updatedAt: "2026-12-21T01:00:00Z", resolvedBy: null, resolvedAt: null, sentToAgentAt: null, sentToAgentCount: 0,
			comments: [
				{ id: "c1", threadId: "t1", clientId: "k1", author: { id: "sam", name: "Sam" }, body: "Tighten it", createdAt: "2026-12-21T00:00:00Z", editedAt: null, deleted: false },
				{ id: "c2", threadId: "t1", clientId: "k2", author: { id: "ana", name: "Ana" }, body: "gone", createdAt: "2026-12-21T00:30:00Z", editedAt: null, deleted: true },
			],
		} as unknown as ArtifactCommentThread;
		const local = publishedThreadAsLocal(thread);
		expect(local?.place).toEqual({ kind: "file" });
		expect(local?.resolvedAt).toBe("2026-12-21T01:00:00Z");
		expect(local?.comments.map((comment) => [comment.author, comment.body])).toEqual([["Sam", "Tighten it"], ["Ana", ""]]);
	});
});
