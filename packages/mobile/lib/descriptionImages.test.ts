import { describe, expect, it } from "vitest";
import { safeMarkdown } from "./chat/automationMessages";
import { parseBlocks } from "./chat/markdownBlocks";
import { descriptionImages, descriptionParts, descriptionSegments, imageAddress, type DescriptionPart } from "./descriptionImages";

const RAW = "https://raw.githubusercontent.com/acme/shots/abc";
const parts = (body: string): DescriptionPart[] => descriptionSegments(body).flatMap((segment) => segment.kind === "markdown" ? descriptionParts(segment.text) : []);
/** Each part as its text, or its images as `caption|alt|file`. */
const brief = (body: string) => parts(body).map((part) => part.kind === "text" ? part.text
	: part.images.map((image) => `${image.caption}|${image.alt}|${image.url.split("/").pop()}`));

describe("imageAddress", () => {
	it("trusts only images GitHub hosts", () => {
		for (const url of [
			`${RAW}/a.png`,
			"https://user-images.githubusercontent.com/1/a.png",
			"https://github.com/user-attachments/assets/0a1b",
			"https://github.com/acme/repo/raw/main/a.png",
			"https://github.com/acme/repo/assets/1/0a1b",
		]) expect(imageAddress(url)?.trusted, url).toBe(true);
		for (const url of [
			"https://images.example.com/a.png",
			"https://githubusercontent.com.evil.example/a.png",
			"https://evilgithubusercontent.com/a.png",
			"https://raw.githubusercontent.com:8443/a.png",
			"https://acme.github.io/a.png",
			"https://github.com/acme/repo/issues/1",
		]) expect(imageAddress(url)?.trusted, url).toBe(false);
	});

	it("refuses anything but a plain https address, and hands back the host it checked", () => {
		for (const url of ["http://raw.githubusercontent.com/a.png", "data:image/png;base64,AA", "file:///etc/passwd", "./shot.png", "https://raw.githubusercontent.com@evil.example/a.png"]) expect(imageAddress(url), url).toBeUndefined();
		// Parsers disagree on a backslash, so the loader gets the parsed address.
		expect(imageAddress("https://raw.githubusercontent.com\\@evil.example/a.png")?.url).toBe("https://raw.githubusercontent.com/@evil.example/a.png");
		expect(imageAddress("https://evil.example\\@raw.githubusercontent.com/a.png")).toMatchObject({ host: "evil.example", trusted: false });
	});
});

describe("descriptionParts", () => {
	it("draws a before and after row side by side under its column names", () => {
		expect(brief([
			"Intro.",
			"",
			"| Before | After |",
			"| --- | --- |",
			`| <img src="${RAW}/b.png" width="260" alt="Old page"> | <img src="${RAW}/a.png" width="260" alt="New page"> |`,
			`| ![image](${RAW}/b2.png) | ![](${RAW}/a2.png) |`,
			"",
			"Outro.",
		].join("\n"))).toEqual(["Intro.", ["Before|Old page|b.png", "After|New page|a.png"], ["Before||b2.png", "After||a2.png"], "Outro."]);
	});

	it("keeps a row's words: a name above it, words for a missing picture, and a cell's own under its picture", () => {
		expect(brief([
			"| Screen | Before | After |",
			"| --- | --- | --- |",
			`| Home | — | ![](${RAW}/home.png) |`,
			`| Draft | No draft state | ![](${RAW}/ios.gif) ![](${RAW}/android.gif) |`,
			`| Menu | <img src="${RAW}/menu.png"> <br>Pink \`row\` | ![](${RAW}/menu2.png) |`,
		].join("\n"))).toEqual([
			"Home", ["After||home.png"],
			"Draft\n\n**Before:** No draft state", ["After||ios.gif", "After||android.gif"],
			"Menu", ["Before · Pink row||menu.png", "After||menu2.png"],
		]);
	});

	it("leaves a table with no images alone, and keeps a mixed table's plain rows as a table", () => {
		const plain = "| A | B |\n| --- | --- |\n| 1 | 2 |";
		expect(brief(`${plain}\n\n![](${RAW}/a.png)`)).toEqual([plain, ["||a.png"]]);
		expect(brief(`${plain}\n| ![](${RAW}/a.png) | x |`)).toEqual([plain + "\n\nx", ["A||a.png"]]);
	});

	it("reads images in a header row, captioned by the row under them", () => {
		expect(brief(`| ![](${RAW}/l.png) | ![](${RAW}/d.png) |\n|---|---|\n| Light | Dark |`)).toEqual([["Light||l.png", "Dark||d.png"]]);
	});

	it("keeps the words of a header column with no picture", () => {
		expect(brief(`| ![](${RAW}/l.png) | Plain |\n|---|---|\n| Light | Dark |`)).toEqual(["**Plain:** Dark", ["Light||l.png"]]);
		expect(brief(`| ![](${RAW}/l.png) | Plain |\n|---|---|`)).toEqual(["Plain", ["||l.png"]]);
	});

	it("splits more than three on a line into pairs", () => {
		expect(brief([1, 2, 3, 4].map((n) => `![](${RAW}/${n}.png)`).join(" "))).toEqual([["||1.png", "||2.png"], ["||3.png", "||4.png"]]);
	});

	it("takes an image out of its line and leaves no empty bullet, link or emphasis behind", () => {
		expect(brief(`Tapping it: ![shot](${RAW}/a.png "title")\n- ![](${RAW}/b.png)\n**![](${RAW}/c.png)**\n[![](${RAW}/d.png)](${RAW}/d.png)\n<p align="center"><a href="${RAW}/e.png"><img src="${RAW}/e.png"></a></p>`))
			.toEqual(["Tapping it:", ["|shot|a.png"], ["||b.png"], ["||c.png"], ["||d.png"], ["||e.png"]]);
	});

	it("never reads code as an image", () => {
		const fence = `\`\`\`md\n![x](${RAW}/a.png)\n\`\`\``;
		expect(brief(`Use \`![x](${RAW}/a.png)\`.\n\n${fence}\n\n<pre>&lt;img src="${RAW}/b.png"&gt;</pre>`).flat().every((part) => typeof part === "string")).toBe(true);
		expect(descriptionImages(descriptionSegments(`Use \`![x](${RAW}/a.png)\`.\n\n${fence}`))).toEqual([]);
	});

	it("never reads a longer run of backticks as an image either", () => {
		for (const code of [`\`\`![x](${RAW}/a.png)\`\``, `\`\` a \` ![x](${RAW}/a.png) \`\``]) expect(brief(`Use ${code}.`)).toEqual([`Use ${code}.`]);
		expect(safeMarkdown(`Use \`\`![x](${RAW}/a.png)\`\`.`)).toBe(`Use \`\`![x](${RAW}/a.png)\`\`.`);
	});

	it("sizes an icon in pixels, not percent", () => {
		expect(brief(`<img src="${RAW}/shot.png" width="20%" alt="Shot">`)).toEqual([["|Shot|shot.png"]]);
		expect(brief(`<img src="${RAW}/i.png" width="20px" alt="Minor">`)).toEqual(["Minor"]);
	});

	it("keeps icons, badges and addresses it can't load as their words", () => {
		expect(brief([
			`<img src="${RAW}/i.png" width="16" height="16" alt="">Minor`,
			'<a href="https://cursor.com/open"><img src="https://cursor.com/badge.png" alt="Open in Cursor" height="28"></a>',
			'<img src="http://old.example/a.png" alt="Old shot">',
		].join("\n\n"))).toEqual(["Minor\n\n[Open in Cursor](https://cursor.com/open)\n\nOld shot"]);
	});

	it("marks another host's image to ask first, named by its host", () => {
		expect(parts("![Diagram](https://images.example.com/d.png)")).toEqual([
			{ kind: "images", images: [{ url: "https://images.example.com/d.png", alt: "Diagram", caption: "", host: "images.example.com", trusted: false }] },
		]);
	});
});

it("lists every image once in reading order, those in a folded section too", () => {
	const body = `![](${RAW}/1.png)\n\n<details><summary>More</summary>\n\n![](${RAW}/2.png)\n\n</details>\n\n![](${RAW}/1.png) ![](${RAW}/3.png)`;
	expect(descriptionImages(descriptionSegments(body)).map((image) => image.url.split("/").pop())).toEqual(["1.png", "2.png", "3.png"]);
});

it("leaves no image in the text for the chat renderer to load", () => {
	expect(parts("![](https://gitlab.com/o/r/a(b).png)")).toMatchObject([{ kind: "images", images: [{ host: "gitlab.com", trusted: false }] }]);
	const pieces = ["![", "!", "\\", "[", "]", "](", "(", ")", "x", " ", "\n", "`", "``", "> ", "- ", "| ", "<", ">", "https://gitlab.com/o/r/a", "https://github.com/o/r/a.png", "![](https://gitlab.com/o/r/a(b.png)", "![x](https://github.com/o/r/b.png)"];
	let seed = 7;
	const next = () => (seed = (seed * 48271) % 2147483647);
	for (let run = 0; run < 20_000; run++) {
		const body = Array.from({ length: 1 + (next() % 9) }, () => pieces[next() % pieces.length]).join("");
		for (const part of parts(body)) {
			if (part.kind === "text") expect(parseBlocks(safeMarkdown(part.text)).filter((block) => block.kind === "image"), JSON.stringify(body)).toEqual([]);
		}
	}
});

it("reads a hostile body in one pass", () => {
	for (const unit of ["[", "[x](", "[x](https://", "<https://", "`", ")", "![", "![a](", "![a](x ", "* ", "| ![](x) ", "|<br>", '<img src="https://a.b/c">']) {
		const body = `| a |\n| - |\n| ${unit.repeat(64_000 / unit.length)} ![](${RAW}/a.png) x |\n${unit.repeat(64_000 / unit.length)}`;
		const started = performance.now();
		const segments = descriptionSegments(body);
		descriptionImages(segments);
		for (const segment of segments) if (segment.kind === "markdown") for (const part of descriptionParts(segment.text)) if (part.kind === "text") safeMarkdown(part.text);
		expect(performance.now() - started, unit).toBeLessThan(1_000);
	}
});
