import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { aoBridge } from "../../lib/bridge";
import { rememberSentAttachments, resetSentAttachmentPreviewsForTest } from "../../lib/sent-attachment-previews";
import { rememberAttachmentName } from "../../lib/chat-attachment-names";
import { AttachmentStrip, StagedAttachmentItems } from "./StagedAttachmentItems";
import { attachmentURL, pendingAttachmentPath, stagedAttachmentParts } from "./messageAttachments";

const API = "http://127.0.0.1:4000";
const IMAGE = ".ao/attachments/attachment-shot.png";
const NOTES = ".ao/attachments/attachment-notes.txt";

// A just-sent file's tile draws from the composer's object URL. The packaged app's
// CSP once blocked those, and the tile stopped on "Image 1" instead of reading the
// daemon's copy, which was there all along.
describe("StagedAttachmentItems with a just-sent local copy", () => {
	const originalCreate = URL.createObjectURL;
	const originalRevoke = URL.revokeObjectURL;
	let created = 0;

	beforeEach(() => {
		created = 0;
		URL.createObjectURL = vi.fn(() => `blob:app/${++created}`);
		URL.revokeObjectURL = vi.fn();
	});

	afterEach(() => {
		resetSentAttachmentPreviewsForTest();
		URL.createObjectURL = originalCreate;
		URL.revokeObjectURL = originalRevoke;
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("draws an image tile from the local copy, then the daemon's when that fails", () => {
		rememberSentAttachments([{ path: IMAGE, mimeType: "image/png", bytes: 3, file: new Blob(["png"], { type: "image/png" }) }]);
		render(<StagedAttachmentItems paths={[IMAGE]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);
		expect(screen.getByRole("img")).toHaveAttribute("src", "blob:app/1");

		fireEvent.error(screen.getByRole("img"));
		expect(screen.getByRole("img")).toHaveAttribute("src", attachmentURL(API, "s1", IMAGE));
		expect(screen.queryByText("Image 1")).toBeNull();
	});

	it("keeps an image tile's node and picture when its upload's placeholder becomes the staged file", () => {
		const file = new Blob(["png"], { type: "image/png" });
		const placeholder = pendingAttachmentPath("f1", "image/png");
		rememberSentAttachments([{ path: placeholder, mimeType: "image/png", bytes: 3, file }]);
		const { rerender } = render(<StagedAttachmentItems paths={[placeholder]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);
		const tile = screen.getByRole("img");
		rememberSentAttachments([{ path: IMAGE, mimeType: "image/png", bytes: 3, file }]);
		rerender(<StagedAttachmentItems paths={[IMAGE]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);
		expect(screen.getByRole("img")).toBe(tile);
		expect(tile).toHaveAttribute("src", "blob:app/1");
		expect(URL.createObjectURL).toHaveBeenCalledOnce();
	});

	it("reads a text preview from the daemon when the local copy cannot be read", async () => {
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private readonly callback: IntersectionObserverCallback) {}
			observe() {
				this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
			}
			disconnect() {}
		});
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			if (String(input).startsWith("blob:")) throw new TypeError("Failed to fetch");
			return new Response("from the daemon", { status: 206 });
		});
		vi.stubGlobal("fetch", fetch);
		rememberSentAttachments([{ path: NOTES, mimeType: "text/plain", bytes: 5, file: new Blob(["local"], { type: "text/plain" }) }]);

		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		expect(await screen.findByText("from the daemon")).toBeInTheDocument();
		await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
		expect(String(fetch.mock.calls[0]?.[0])).toBe("blob:app/1");
		expect(String(fetch.mock.calls[1]?.[0])).toBe(`${attachmentURL(API, "s1", NOTES)}?raw=true`);
	});

	it("reads nothing of a file that usually holds secrets until it is opened", async () => {
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private readonly callback: IntersectionObserverCallback) {}
			observe() {
				this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
			}
			disconnect() {}
		});
		const fetch = vi.fn(async () => new Response("KEY=made-up"));
		vi.stubGlobal("fetch", fetch);
		const names = [".env", ".env.local", ".env.old copy.html", "prod.env", "credentials.prod.json", "secrets.yaml", "credentials.pdf"];
		const paths = names.map((name, index) => {
			const path = `.ao/attachments/attachment-secret${index}.txt`;
			rememberAttachmentName(path, name);
			return path;
		});

		render(<StagedAttachmentItems paths={paths} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);
		for (const name of names) expect(screen.getByRole("button", { name })).toBeInTheDocument();
		expect(fetch).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole("button", { name: ".env" }));
		expect(await within(screen.getByRole("dialog", { name: ".env" })).findByText("KEY=made-up")).toBeInTheDocument();
	});

	it("reads only the start of a large local copy for its text preview", async () => {
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private readonly callback: IntersectionObserverCallback) {}
			observe() {
				this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
			}
			disconnect() {}
		});
		// A file with no end: the tile must stop once it has enough to draw.
		let pulls = 0;
		const cancel = vi.fn();
		const chunk = new TextEncoder().encode("x".repeat(1024));
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("first line\n"));
			},
			pull(controller) {
				pulls += 1;
				controller.enqueue(chunk);
			},
			cancel,
		});
		vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
		rememberSentAttachments([{ path: NOTES, mimeType: "text/plain", bytes: 5 * 1024 ** 3, file: new Blob(["local"], { type: "text/plain" }) }]);

		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		expect(await screen.findByText(/^first line/)).toBeInTheDocument();
		await waitFor(() => expect(cancel).toHaveBeenCalled());
		expect(pulls).toBeLessThan(8);
	});
});

describe("AttachmentStrip", () => {
	// The composer's row scrolls sideways; a file added past its end would land
	// out of sight behind the fade.
	it("glides to its end when a tile is added, and stays put otherwise", () => {
		const tiles = (count: number) => Array.from({ length: count }, (_, index) => <span key={index}>tile {index}</span>);
		const { rerender } = render(<AttachmentStrip itemCount={2} data-testid="strip">{tiles(2)}</AttachmentStrip>);
		const strip = screen.getByTestId("strip");
		Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 900 });
		expect(strip).toHaveClass("edge-fade", "edge-fade-x", "overflow-x-auto");
		expect(strip.scrollLeft).toBe(0);

		rerender(<AttachmentStrip itemCount={3} data-testid="strip">{tiles(3)}</AttachmentStrip>);
		expect(strip.scrollLeft).toBe(900);

		strip.scrollLeft = 120;
		rerender(<AttachmentStrip itemCount={2} data-testid="strip">{tiles(2)}</AttachmentStrip>);
		expect(strip.scrollLeft).toBe(120);
	});
});

const VIEWER_BYTES = 4 * 1024 * 1024;

function tileRead(init?: RequestInit): boolean {
	return (init?.headers as Record<string, string> | undefined)?.Range === "bytes=0-2047";
}

describe("StagedAttachmentItems opening a text file", () => {
	beforeEach(() => {
		vi.stubGlobal("IntersectionObserver", class {
			constructor(private readonly callback: IntersectionObserverCallback) {}
			observe() {
				this.callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
			}
			disconnect() {}
		});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("shows a sent text file's whole saved copy with Copy", async () => {
		const whole = `first line\n${"middle\n".repeat(500)}last line`;
		const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
			new Response(tileRead(init) ? "first line" : whole, { status: 200 }));
		vi.stubGlobal("fetch", fetch);
		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		fireEvent.click(await screen.findByRole("button", { name: "attachment-notes.txt" }));

		const viewer = await screen.findByRole("dialog", { name: "attachment-notes.txt" });
		expect(await within(viewer).findByText(/last line$/)).toBeInTheDocument();
		expect(within(viewer).getByRole("button", { name: "Copy text" })).toBeInTheDocument();
		expect(fetch).toHaveBeenLastCalledWith(`${attachmentURL(API, "s1", NOTES)}?raw=true`, expect.objectContaining({ headers: { Range: `bytes=0-${VIEWER_BYTES}` } }));
	});

	it("opens a text file whose thumbnail couldn't be read", async () => {
		vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
			tileRead(init) ? new Response("", { status: 502 }) : new Response("first line\nlast line", { status: 200 })));
		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		fireEvent.click(await screen.findByRole("button", { name: "attachment-notes.txt" }));

		const viewer = await screen.findByRole("dialog", { name: "attachment-notes.txt" });
		expect(await within(viewer).findByText(/last line$/)).toBeInTheDocument();
		expect(within(viewer).getByRole("button", { name: "Copy text" })).toBeInTheDocument();
	});

	it("says when the whole file can't be read, and loads it on Retry", async () => {
		let reachable = false;
		vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (tileRead(init)) return new Response("first line", { status: 200 });
			return reachable ? new Response("first line\nlast line", { status: 200 }) : new Response("", { status: 502 });
		}));
		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		fireEvent.click(await screen.findByRole("button", { name: "attachment-notes.txt" }));

		const viewer = await screen.findByRole("dialog", { name: "attachment-notes.txt" });
		expect(await within(viewer).findByRole("alert")).toHaveTextContent("Couldn't load the whole file");
		expect(within(viewer).getByText("first line")).toBeInTheDocument();
		expect(within(viewer).queryByRole("button", { name: "Copy text" })).not.toBeInTheDocument();

		reachable = true;
		fireEvent.click(within(viewer).getByRole("button", { name: "Retry" }));

		expect(await within(viewer).findByText(/last line$/)).toBeInTheDocument();
		expect(within(viewer).getByRole("button", { name: "Copy text" })).toBeInTheDocument();
		expect(within(viewer).queryByRole("alert")).not.toBeInTheDocument();
	});

	it("copies all the text across a UTF-8 character cut by the preview limit, including its final newline", async () => {
		const whole = "x".repeat(VIEWER_BYTES - 1) + "🌊\r\n  last line\n";
		const bytes = new TextEncoder().encode(whole);
		const write = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (tileRead(init)) return new Response("first line");
			return init?.headers
				? new Response(bytes.slice(0, VIEWER_BYTES + 1), { status: 206, headers: { ETag: '"notes"', "Content-Range": `bytes 0-${VIEWER_BYTES}/${bytes.length}` } })
				: new Response(bytes, { headers: { ETag: 'W/"notes"' } });
		}));
		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		fireEvent.click(await screen.findByRole("button", { name: "attachment-notes.txt" }));

		const viewer = await screen.findByRole("dialog", { name: "attachment-notes.txt" });
		expect(await within(viewer).findByText("Showing the first 4.0 MB")).toBeInTheDocument();
		expect(viewer.querySelector("pre")?.textContent).toHaveLength(VIEWER_BYTES - 1);
		fireEvent.click(within(viewer).getByRole("button", { name: "Copy text" }));
		await waitFor(() => expect(write).toHaveBeenCalledWith(whole));
	});

	it.each(["partial", "changed"])("leaves the clipboard untouched if the whole-file response is %s", async (failure) => {
		const write = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
			!init?.headers && failure === "changed"
				? new Response("x".repeat(100))
				: new Response("prefix", { status: 206, headers: { "Content-Range": "bytes 0-5/100" } })));
		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);
		fireEvent.click(await screen.findByRole("button", { name: "attachment-notes.txt" }));
		fireEvent.click(await screen.findByRole("button", { name: "Copy text" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load the whole file");
		expect(write).not.toHaveBeenCalled();
	});

	it("saves the whole file from a viewer that showed only its start", async () => {
		const whole = "x".repeat(VIEWER_BYTES + 100);
		const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => new Response(tileRead(init) ? "first line" : whole, { status: 200 }));
		vi.stubGlobal("fetch", fetch);
		const save = vi.spyOn(aoBridge.chatImage, "save").mockResolvedValue(false);
		render(<StagedAttachmentItems paths={[NOTES]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		fireEvent.click(await screen.findByRole("button", { name: "attachment-notes.txt" }));
		const viewer = await screen.findByRole("dialog", { name: "attachment-notes.txt" });
		fireEvent.click(await within(viewer).findByRole("button", { name: "Save file" }));

		await waitFor(() => expect(save).toHaveBeenCalledOnce());
		const saved = save.mock.calls[0]![0];
		expect(saved.name).toBe("attachment-notes.txt");
		expect(new TextDecoder().decode(saved.bytes)).toBe(whole);
		expect(within(viewer).queryByRole("alert")).toBeNull();
	});

	it("opens a file by its original name when its staged copy lost the extension, and a Word file from its card", async () => {
		const source = ".ao/attachments/attachment-a.bin";
		const word = ".ao/attachments/attachment-b.docx";
		rememberAttachmentName(source, "main.swift");
		vi.stubGlobal("fetch", vi.fn(async () => new Response("let x = 1", { status: 200 })));
		render(<StagedAttachmentItems paths={[source, word, ".ao/attachments/attachment-c.zip"]} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);

		fireEvent.click(await screen.findByRole("button", { name: "main.swift" }));
		expect(await within(await screen.findByRole("dialog", { name: "main.swift" })).findByText("let x = 1")).toBeInTheDocument();
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

		fireEvent.click(screen.getByRole("button", { name: "attachment-b.docx" }));
		const viewer = await screen.findByRole("dialog", { name: "attachment-b.docx" });
		expect(await within(viewer).findByRole("alert", {}, { timeout: 10_000 })).toHaveTextContent("damaged or password protected");
		expect(screen.queryByRole("button", { name: "attachment-c.zip" })).not.toBeInTheDocument();
	}, 20_000);

	it("opens the sender's named file from the generated path without a local composer entry", async () => {
		const path = ".ao/attachments/attachment-1.txt";
		const { attachments, names } = stagedAttachmentParts(`Check this\n\nAttached files (read these files in the workspace for context):\n- ${path} (name "launch.txt")`);
		const fetch = vi.fn(async () => new Response("Friday", { status: 200 }));
		vi.stubGlobal("fetch", fetch);
		render(<StagedAttachmentItems paths={attachments} names={names} sessionId="s1" apiBaseUrl={API} ariaLabel="Attachments" />);
		fireEvent.click(await screen.findByRole("button", { name: "launch.txt" }));
		const viewer = await screen.findByRole("dialog", { name: "launch.txt" });
		expect(await within(viewer).findByText("Friday")).toBeInTheDocument();
		expect(fetch).toHaveBeenCalledWith(`${attachmentURL(API, "s1", path)}?raw=true`, expect.anything());
	});
});
