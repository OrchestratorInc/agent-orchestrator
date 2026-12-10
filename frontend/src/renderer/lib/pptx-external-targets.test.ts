import { expect, it } from "vitest";
import { withoutExternalRelationships } from "./pptx-external-targets";

const rel = (id: string, type: string, target: string, mode = "") => `<Relationship Id="${id}" Type="http://x/${type}" Target="${target}"${mode && ` TargetMode="${mode}"`}/>`;
const rels = (...entries: string[]) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.join("")}</Relationships>`;

it("drops resources from outside the file and keeps its own parts and hyperlinks", () => {
	const cleaned = withoutExternalRelationships(rels(
		rel("own", "image", "../media/image1.png"),
		rel("link", "hyperlink", "https://example.com", "External"),
		rel("beacon", "image", "https://tracker.invalid/p.png", "External"),
		rel("cased", "video", "clip.mp4", "EXTERNAL"),
		rel("modeless", "image", "https://tracker.invalid/q.png"),
		rel("relative", "image", "//tracker.invalid/r.png"),
		rel("file", "image", "file:///etc/passwd"),
	));
	expect(Array.from(cleaned.matchAll(/Id="(\w+)"/g), (match) => match[1])).toEqual(["own", "link"]);
});

it("returns a part with nothing external unchanged", () => {
	const xml = rels(rel("own", "image", "../media/image1.png"));
	expect(withoutExternalRelationships(xml)).toBe(xml);
});

it("drops every relationship of a part that does not parse", () => {
	expect(withoutExternalRelationships("<Relationships><oops")).not.toContain("oops");
});
