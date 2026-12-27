import { expect, it, vi } from "vitest";
import { withoutExternalRelationships, withPlainColors } from "./pptx-external-targets";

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

const slide = (content: string) => `<p:sld xmlns:p="p" xmlns:a="a">${content}</p:sld>`;

it("makes any color that is not hex digits or a name black", () => {
	const cleaned = withPlainColors(slide([
		'<a:srgbClr val="1F4E79"/>', '<a:schemeClr val="accent1"><a:lumMod val="75000"/></a:schemeClr>',
		'<a:srgbClr val="000 url(https://tracker.invalid/a-gradient.png)"/>',
		"<a:sysClr val='windowText' lastClr='0 u&#x72;l(//tracker.invalid/b-gradient)'/>",
		'<x:srgbClr xmlns:x="a" val="url(https://tracker.invalid/c)"><a:alpha val="50000"/></x:srgbClr>',
	].join("")));
	expect(cleaned).not.toContain("tracker");
	expect(cleaned).toContain('val="1F4E79"');
	expect(cleaned).toContain('val="accent1"');
	expect(cleaned).toContain('lastClr="000000"');
	expect(cleaned).toContain('<a:alpha val="50000"/>');
});

it("parses a part whose entities could hide a color", () => {
	const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
	withPlainColors(`<!DOCTYPE p:sld [<!ENTITY c "red">]>${slide("")}`);
	expect(parse).toHaveBeenCalledTimes(1);
	parse.mockRestore();
});

it("leaves a part with plain colors as it is, without parsing it", () => {
	const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
	const xml = slide('<a:srgbClr val="FF0000"><a:alpha val="5"/></a:srgbClr><a:sysClr val="window" lastClr="FFFFFF"/><a:prstClr val = \'red\' />').repeat(2);
	expect(withPlainColors(xml)).toBe(xml);
	expect(parse).not.toHaveBeenCalled();
	parse.mockRestore();
});
