import { describe, expect, it } from "vitest";
import { fillSourceElement } from "./artifact-source-edits";
import { applyArtifactTextChanges } from "./artifact-text-edits";
import { changeSlide, readSlideDeck } from "./slide-deck";

const page = `<!doctype html>
<html><head><title>a > b</title><style>p > b { content: "<p>Hi</p>" }</style></head>
<body data-note="1 > 0">
  <!-- <p>Hi</p> -->
  <p>
    Tom &amp; Ann <b>won</b> today
  </p>
  <p>Same</p><p>Same</p>
  <table><tr><td>Cell</td></tr></table>
  <script>document.title = "<p>Hi</p>";</script>
</body></html>`;

describe("applyArtifactTextChanges", () => {
	it("changes only the edited text, escaped, and keeps the rest of the source as written", () => {
		expect(applyArtifactTextChanges(page, [
			{ path: "body>p:1", turn: 0, before: "\n    Tom & Ann ", after: "\n    Tom <3 Ann " },
			{ path: "body>p:1>b:1", turn: 0, before: "won", after: "lost" },
			{ path: "body>table:1>tbody:1>tr:1>td:1", turn: 0, before: "Cell", after: "A & B" },
		])).toBe(page.replace("Tom &amp; Ann", "Tom &lt;3 Ann").replace("won", "lost").replace("Cell", "A &amp; B"));
	});

	it("tells equal texts apart by their place", () => {
		expect(applyArtifactTextChanges(page, [{ path: "body>p:3", turn: 0, before: "Same", after: "Other" }]))
			.toBe(page.replace("<p>Same</p><p>Same</p>", "<p>Same</p><p>Other</p>"));
	});

	it("follows a text a script moved only when it is the only one", () => {
		expect(applyArtifactTextChanges(page, [{ path: "body>div:1>td:4", turn: 0, before: "Cell", after: "New" }])).toBe(page.replace("Cell", "New"));
		expect(applyArtifactTextChanges(page, [{ path: "body>p:9", turn: 0, before: "Same", after: "New" }])).toBeNull();
	});

	it("refuses text the markup does not hold", () => {
		expect(applyArtifactTextChanges(page, [{ path: "body>p:1", turn: 0, before: "Hi", after: "Bye" }])).toBeNull();
	});
});

describe("a change made on a page older than the file", () => {
	const deck = (...slides: string[]) => `<!doctype html><html><body>${slides.map((slide) => `<section>${slide}</section>`).join("")}</body></html>`;

	it("goes into the newer file when the agent changed another slide", () => {
		const newer = deck("<h1>Hello</h1>", "<h1>Title</h1>", "<h1>Plan</h1>");
		expect(applyArtifactTextChanges(newer, [{ path: "body>section:3>h1:1", turn: 0, before: "Plan", after: "Plan B" }], true))
			.toBe(newer.replace("Plan", "Plan B"));
	});

	it("is refused when a slide added before it puts another element with the same text in its place", () => {
		// The person edits the second "Title"; the agent adds a slide in front, so that place now holds the first one.
		const newer = deck("<h1>Title</h1>", "<h1>Title</h1>", "<h1>Title</h1>", "<h1>Plan</h1>");
		const change = { path: "body>section:2>h1:1", turn: 0, before: "Title", after: "Menu" };
		expect(applyArtifactTextChanges(newer, [change], true)).toBeNull();
		// The same slide added before a text that only appears once: its place moved, so it is refused, never written elsewhere.
		expect(applyArtifactTextChanges(deck("<h1>New</h1>", "<h1>Title</h1>", "<h1>Plan</h1>"), [{ path: "body>section:2>h1:1", turn: 0, before: "Plan", after: "Plan B" }], true)).toBeNull();
	});

	it("is refused when the agent rewrote the element and another one now reads as it did", () => {
		// Without the strict match, the only other "Alpha" would be written.
		const newer = deck("<h1>Gamma</h1>", "<h1>Alpha</h1>");
		const change = { path: "body>section:1>h1:1", turn: 0, before: "Alpha", after: "Alpha!" };
		expect(applyArtifactTextChanges(newer, [change])).toBe(newer.replace("<h1>Alpha</h1>", "<h1>Alpha!</h1>"));
		expect(applyArtifactTextChanges(newer, [change], true)).toBeNull();
	});

	it("fills an empty box only while the file has as many of its elements as the page", () => {
		const older = deck("<p></p>", "<p></p>");
		const target = { path: "body>section:2>p:1", tag: "p" };
		// A slide with an empty box added in front: the path now reaches the other box.
		const shifted = deck("<p></p>", "<p></p>", "<p></p>");
		expect(fillSourceElement(shifted, target, "Hi")).not.toBeNull();
		expect(fillSourceElement(shifted, target, "Hi", older)).toBeNull();
		const elsewhere = `${older}<!-- the agent wrote here -->`;
		expect(fillSourceElement(elsewhere, target, "Hi", older)).toBe(elsewhere.replace("</section><section><p></p>", "</section><section><p>Hi</p>"));
	});
});

describe("changeSlide", () => {
	const one = '<section data-slide id="a" class="dark"><h1>One</h1><section>inner</section></section>';
	const two = "<section data-slide><h1>Two</h1></section>";
	const three = "<section data-slide><h1>Three</h1></section>";
	const deckOf = (...slides: string[]) => `<!doctype html>\n<style>section { color: red }</style>\n<body>\n  <!-- <section data-slide> -->${slides.map((slide) => `\n  ${slide}`).join("")}\n</body>\n`;
	const deck = deckOf(one, two, three);

	it("moves, copies, adds and deletes one slide and keeps the rest of the source as written", () => {
		expect(readSlideDeck(deck)?.slides).toEqual([one, two, three]);
		expect(changeSlide(deck, 2, three, { kind: "move", by: -2 })).toEqual({ source: deckOf(three, one, two), index: 0 });
		expect(changeSlide(deck, 1, two, { kind: "duplicate" })).toEqual({ source: deckOf(one, two, two, three), index: 2 });
		expect(changeSlide(deck, 1, two, { kind: "delete" })).toEqual({ source: deckOf(one, three), index: 1 });
		const added = changeSlide(deck, 0, one, { kind: "add", title: "A & B", text: "Text" });
		expect(readSlideDeck(added!.source)?.slides[1]).toBe('<section data-slide class="dark">\n    <h1>A &amp; B</h1>\n    <p>Text</p>\n  </section>');
		expect(changeSlide(added!.source, 1, readSlideDeck(added!.source)!.slides[1]!, { kind: "delete" })?.source).toBe(deck);
	});

	it("finds the slide the person meant after the file changed, or changes nothing", () => {
		expect(changeSlide(deckOf(three, one, two), 1, two, { kind: "delete" })?.source).toBe(deckOf(three, one));
		expect(changeSlide(deckOf(one, three), 1, two, { kind: "delete" })).toBeNull();
		expect(changeSlide(deckOf(one, two, two), 0, two, { kind: "delete" })).toBeNull();
		expect(changeSlide(deckOf(one), 0, one, { kind: "delete" })).toBeNull();
	});

	it("refuses a page whose slides are not where the source has them", () => {
		expect(readSlideDeck("<body><p>No slides</p></body>")).toBeNull();
		expect(readSlideDeck("<body><div><section data-slide>In a box</section></div></body>")).toBeNull();
		expect(readSlideDeck("<body><section data-slide>Open</body>")).toBeNull();
	});
});
