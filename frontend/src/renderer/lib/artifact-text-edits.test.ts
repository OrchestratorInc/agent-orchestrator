import { describe, expect, it } from "vitest";
import { fillSourceElement } from "./artifact-source-edits";
import { applyArtifactTextChanges } from "./artifact-text-edits";
import { changeSlide, changeSlideNotes, drawnDeck, readSlideDeck } from "./slide-deck";
import { cleanNotes, slideNotes } from "./slide-notes";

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

	it("fills an empty box only while the file shows it is the same one", () => {
		const older = deck("<p></p>", "<p></p>");
		const target = { path: "body>section:2>p:1", tag: "p" };
		// A slide with an empty box added in front: the path now reaches the other box.
		const shifted = deck("<p></p>", "<p></p>", "<p></p>");
		expect(fillSourceElement(shifted, target, "Hi")).not.toBeNull();
		expect(fillSourceElement(shifted, target, "Hi", older)).toBeNull();
		const elsewhere = `${older}<!-- the agent wrote here -->`;
		expect(fillSourceElement(elsewhere, target, "Hi", older)).toBe(elsewhere.replace("</section><section><p></p>", "</section><section><p>Hi</p>"));
		const pair = deck("<h1>A</h1><p></p>", "<h1>B</h1><p></p>");
		expect(fillSourceElement(deck("<h1>B</h1><p></p>", "<h1>A</h1><p></p>"), target, "Hi", pair)).toBeNull();
		const retitled = deck("<h1>A</h1><p></p>", "<h1>B2</h1><p></p>");
		expect(fillSourceElement(retitled, target, "Hi", pair)).toBe(retitled.replace("B2</h1><p></p>", "B2</h1><p>Hi</p>"));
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

	it("keeps a slide's notes with it and finds the slide by what it draws", () => {
		const noted = changeSlideNotes(deck, [one, two, three], 1, "", "<p>Say <b>hi</b></p>")!.source;
		const slide = readSlideDeck(noted)!.slides[1]!;
		expect(slide).toBe("<section data-slide><h1>Two</h1>\n    <template data-notes>\n      <p>Say <b>hi</b></p>\n    </template>\n  </section>");
		expect(drawnDeck(noted)).toBe(drawnDeck(deck));
		const moved = changeSlide(noted, 1, two, { kind: "move", by: 1 })!.source;
		expect(readSlideDeck(moved)!.slides.map(slideNotes)).toEqual(["", "", "<p>Say <b>hi</b></p>"]);
		expect(readSlideDeck(changeSlide(moved, 2, two, { kind: "duplicate" })!.source)!.slides[3]).toBe(slide);
		expect(slideNotes(readSlideDeck(changeSlideNotes(moved, [one, three, two], 2, "<p>Say <b>hi</b></p>", "")!.source)!.slides[2]!)).toBe("");
	});

	it("keeps notes the file got while others were typed, on the slide they were typed on", () => {
		const slides = [one, two, three];
		const theirs = changeSlideNotes(deck, slides, 1, "", "<p>A</p><p>agent</p><p>C</p>")!.source;
		const typed = (source: string, before: string, html: string) => {
			const { both, html: notes } = changeSlideNotes(source, slides, 1, before, html)!;
			return { both, notes };
		};
		expect(typed(theirs, "<p>A</p><p>B</p><p>C</p>", "<p>A</p><p>mine</p><p>C</p>")).toEqual({ both: true, notes: "<p>A</p><p>agent</p><p>mine</p><p>C</p>" });
		expect(typed(theirs, "<p>A</p><p>B</p><p>C</p>", "<p>A</p><p>B</p><p>C</p><p>mine</p>")).toEqual({ both: false, notes: "<p>A</p><p>agent</p><p>C</p><p>mine</p>" });
		expect(typed(deck, "<p>A</p>", "<p>A mine</p>")).toEqual({ both: false, notes: "<p>A mine</p>" });
		expect(typed(theirs.replace("Two", "2"), "<p>A</p><p>agent</p><p>C</p>", "<p>mine</p>").notes).toBe("<p>mine</p>");
		expect(changeSlideNotes(deckOf(one, three), slides, 1, "", "<p>mine</p>")).toBeNull();
		expect(changeSlideNotes(deckOf(one, three.replace("Three", "3"), two.replace("Two", "2")), slides, 1, "", "<p>mine</p>")).toBeNull();
	});

	it("lets only text, bold, italic and lists out of notes an agent wrote", () => {
		expect(cleanNotes('<p onclick="x()">A <em style="color:red">b</em><img src=x onerror="x()"></p><script>x()</script><h2>C &lt;i&gt;</h2><ol><li>1<ul><li><a href="javascript:x()">2</a></li></ul></li></ol>'))
			.toBe("<p>A <i>b</i></p><p>C &lt;i&gt;</p><ol><li>1<ul><li>2</li></ul></li></ol>");
		expect(cleanNotes("<ul><li>Price</li><ul><li>R$&amp;D $$$</li></ul></ul>")).toBe("<ul><li>Price<ul><li>R$&amp;D $$$</li></ul></li></ul>");
	});

	it("refuses a page whose slides are not where the source has them", () => {
		expect(readSlideDeck("<body><p>No slides</p></body>")).toBeNull();
		expect(readSlideDeck("<body><div><section data-slide>In a box</section></div></body>")).toBeNull();
		expect(readSlideDeck("<body><section data-slide>Open</body>")).toBeNull();
	});
});
