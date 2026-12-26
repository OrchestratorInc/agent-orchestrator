import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocxView } from "./DocxView";

const { parseAsync, renderDocument } = vi.hoisted(() => ({ parseAsync: vi.fn(), renderDocument: vi.fn() }));
vi.mock("docx-preview", () => ({ parseAsync, renderDocument }));

const bytes = new Uint8Array([1]);
/** The frame's document, which jsdom does not load from srcdoc. */
let frameDocument: Document;
const loaded = () => {
	const next = document.implementation.createHTMLDocument();
	next.body.innerHTML = "<div></div>";
	return next;
};

describe("DocxView", () => {
	beforeEach(() => {
		parseAsync.mockReset().mockImplementation(async () => ({ loadDocumentImage: vi.fn() }));
		renderDocument.mockReset().mockImplementation(async () => [document.createTextNode("drawn")]);
		vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(() => frameDocument);
	});
	afterEach(() => { vi.restoreAllMocks(); });

	it("waits for the frame, whose document has no body until it loads", async () => {
		frameDocument = document.implementation.createDocument(null, null) as unknown as Document;
		const onShown = vi.fn();
		const onError = vi.fn();
		render(<DocxView bytes={bytes} onError={onError} onShown={onShown} path="a.docx" />);
		expect(parseAsync).not.toHaveBeenCalled();
		frameDocument = loaded();
		fireEvent.load(screen.getByTitle("a.docx"));
		await waitFor(() => expect(onShown).toHaveBeenCalled());
		expect(frameDocument.body.textContent).toContain("drawn");
		expect(onError).not.toHaveBeenCalled();
	});

	it("draws again when the frame loads again", async () => {
		frameDocument = loaded();
		render(<DocxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="a.docx" />);
		fireEvent.load(screen.getByTitle("a.docx"));
		await waitFor(() => expect(renderDocument).toHaveBeenCalledTimes(1));
		frameDocument = loaded();
		fireEvent.load(screen.getByTitle("a.docx"));
		await waitFor(() => expect(frameDocument.body.textContent).toContain("drawn"), { timeout: 5_000 });
	});

	it("runs no scripts in the frame and leaves embedded HTML out", async () => {
		frameDocument = loaded();
		render(<DocxView bytes={bytes} onError={vi.fn()} onShown={vi.fn()} path="a.docx" />);
		const frame = screen.getByTitle("a.docx");
		expect(frame).toHaveAttribute("sandbox", "allow-same-origin");
		expect(frame.getAttribute("srcdoc")).toContain("default-src 'none'");
		fireEvent.load(frame);
		await waitFor(() => expect(renderDocument).toHaveBeenCalled());
		for (const options of [parseAsync.mock.calls[0][1], renderDocument.mock.calls[0][1]]) expect(options).toMatchObject({ renderAltChunks: false, useBase64URL: true });
	});

	it("reports a file that cannot be drawn", async () => {
		parseAsync.mockRejectedValue(new Error("bad"));
		frameDocument = loaded();
		const onError = vi.fn();
		render(<DocxView bytes={bytes} onError={onError} onShown={vi.fn()} path="a.docx" />);
		fireEvent.load(screen.getByTitle("a.docx"));
		await waitFor(() => expect(onError).toHaveBeenCalled());
	});

	it("normalizes Symbol-font private-use bullets before rendering", async () => {
		const sharedStyle = { "font-family": "Symbol" };
		const domNumberings = [
			{ format: "bullet", levelText: "\uF0B7", rStyle: sharedStyle },
			{ format: "bullet", levelText: "\uF0B7", rStyle: sharedStyle },
			{ format: "bullet", levelText: "\uF0B7", rStyle: { "font-family": "'Symbol', Arial" } },
			{ format: "bullet", levelText: "\uF0A7", rStyle: { "font-family": "Symbol" } },
			{ format: "bullet", levelText: "\uF0B7", rStyle: { "font-family": "Arial" } },
			{ format: "decimal", levelText: "\uF0B7", rStyle: { "font-family": "Symbol" } },
		];
		const parsed = { loadDocumentImage: vi.fn(), numberingPart: { domNumberings } };
		parseAsync.mockResolvedValue(parsed);
		frameDocument = loaded();
		const onShown = vi.fn();
		render(<DocxView bytes={bytes} onError={vi.fn()} onShown={onShown} path="report.docx" />);
		fireEvent.load(screen.getByTitle("report.docx"));
		await waitFor(() => expect(onShown).toHaveBeenCalled());
		expect(domNumberings).toEqual([
			{ format: "bullet", levelText: "•", rStyle: {} },
			{ format: "bullet", levelText: "•", rStyle: {} },
			{ format: "bullet", levelText: "•", rStyle: { "font-family": "Arial" } },
			{ format: "bullet", levelText: "\uF0A7", rStyle: { "font-family": "Symbol" } },
			{ format: "bullet", levelText: "\uF0B7", rStyle: { "font-family": "Arial" } },
			{ format: "decimal", levelText: "\uF0B7", rStyle: { "font-family": "Symbol" } },
		]);
		expect(sharedStyle).toEqual({ "font-family": "Symbol" });
	});
});
