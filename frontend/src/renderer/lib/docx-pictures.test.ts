import { parseAsync, renderDocument } from "docx-preview";
import JSZip from "jszip";
import { expect, it, vi } from "vitest";
import { sharePictures } from "./docx-pictures";

const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const rels = (...entries: [id: string, type: string, target: string][]) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${RELATIONSHIPS}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
const picture = (id: string) => `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="${id}"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="9525" cy="9525"/></a:xfrm></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

// The real library: this rests on how it reads pictures, which its types do not say.
it("reads a picture once however often a document uses it", async () => {
	const zip = new JSZip();
	zip.file("[Content_Types].xml", '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="png" ContentType="image/png"/></Types>');
	zip.file("_rels/.rels", rels(["r1", "officeDocument", "word/document.xml"]));
	zip.file("word/_rels/document.xml.rels", rels(["logo", "image", "media/logo.png"], ["again", "image", "media/logo.png"], ["other", "image", "media/other.png"]));
	zip.file("word/media/logo.png", "logo");
	zip.file("word/media/other.png", "other");
	zip.file("word/document.xml", `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${RELATIONSHIPS}" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>${picture("logo").repeat(20)}${picture("again")}${picture("other")}</w:body></w:document>`);
	const options = { useBase64URL: true };
	const parsed = await parseAsync(await zip.generateAsync({ type: "uint8array" }), options);
	const read = vi.spyOn(parsed, "blobToURL");
	sharePictures(parsed);
	const body = document.createElement("div");
	body.append(...await renderDocument(parsed, options));
	const sources = Array.from(body.querySelectorAll("img"), (image) => image.src);
	expect(sources).toHaveLength(22);
	expect(new Set(sources).size).toBe(2);
	expect(sources.every((source) => source.startsWith("data:image/png"))).toBe(true);
	expect(read).toHaveBeenCalledTimes(2);
});
