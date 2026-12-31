import { describe, expect, it } from "vitest";
import { applyArtifactTextChanges } from "./artifact-text-edits";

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
