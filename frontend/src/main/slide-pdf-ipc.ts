/**
 * Saves a slide deck as a PDF, one 1920x1080 page a slide.
 *
 * A hidden window loads the deck's own page, as the viewer's frame does, and
 * prints its slides from there, so fonts and backgrounds are the page's own.
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserWindow, Dialog, IpcMain, WebContents } from "electron";
import { isInlineArtifactUrl } from "../shared/agent-page-url";
import type { SlidePdfRequest } from "../shared/slide-pdf";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { chatImageFileName } from "./chat-image-ipc";

const WIDTH = 1920;
const HEIGHT = 1080;
const CSS_PIXELS_PER_INCH = 96;
const MAX_SLIDES = 2_000;
/** The page's DOM without its globals, so nothing the page defines changes what is read or drawn here. */
const PRINT_WORLD_ID = 998;
/** Fonts and pictures get this long; a deck is printed without one that never arrives. */
const SETTLE_LIMIT_MS = 10_000;
const DEADLINE_MS = 90_000;

type SlidePdfDeps = {
	BrowserWindow: typeof BrowserWindow;
	ipcMain: Pick<IpcMain, "handle">;
	dialog: Pick<Dialog, "showSaveDialog">;
	daemonPort: () => number | undefined;
	downloadsDirectory: () => string;
	isTrustedSender: (sender: WebContents) => boolean;
	prefersDark: () => boolean;
};

function isDaemonFile(url: string, port: number): boolean {
	if (!URL.canParse(url)) return false;
	const { hostname, pathname, port: at, protocol } = new URL(url);
	return protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost") && at === String(port) && pathname.startsWith("/api/v1/sessions/");
}

/** Whether the deck's file is still the one the slides and notes were picked from. */
async function unchanged({ url, content }: SlidePdfRequest["file"]): Promise<boolean> {
	const response = await fetch(url, { cache: "no-store" });
	return response.ok && await response.text() === content;
}

function readRequest(input: unknown, port: number | undefined): SlidePdfRequest | undefined {
	const { file, name, page, slides } = (input ?? {}) as Partial<SlidePdfRequest>;
	if (typeof name !== "string" || typeof page !== "string" || !isInlineArtifactUrl(page) || port === undefined || new URL(page).port !== String(port)) return undefined;
	if (typeof file?.url !== "string" || typeof file.content !== "string" || !isDaemonFile(file.url, port)) return undefined;
	if (!Array.isArray(slides) || slides.length === 0 || slides.length > MAX_SLIDES) return undefined;
	const valid = slides.every((slide) => Number.isSafeInteger(slide?.index) && slide.index >= 0
		&& (slide.notes === undefined || (typeof slide.notes?.title === "string" && typeof slide.notes.html === "string")));
	return valid ? { file, name, page, slides } : undefined;
}

const NOTES_CSS = `
	main { box-sizing: border-box; width: ${WIDTH}px; padding: 96px 120px; background: #fff; color: #18181b; font: 32px/1.5 system-ui, sans-serif; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
	h1 { margin: 0 0 32px; font-size: 28px; font-weight: 400; color: #71717a; }
	p, ul, ol { margin: 0 0 16px; }
	li > ul, li > ol { margin: 0; }
	p, li { orphans: 2; widows: 2; }`;

/** Lays the wanted slides out one under another, a page each, with a slide's notes after it; answers how many there were. */
function layoutScript(slides: SlidePdfRequest["slides"]): string {
	return `(async () => {
	const wanted = ${JSON.stringify(slides)};
	const all = Array.from(document.body.children).filter((el) => el.matches("section[data-slide]"));
	const painted = [document.body, document.documentElement].map((el) => getComputedStyle(el))
		.find((css) => css.backgroundImage !== "none" || !/^(transparent|rgba\\(.*, 0\\))$/.test(css.backgroundColor));
	const canvas = painted ? painted.background : "#fff";
	let pages = 0, order = 0;
	for (const { index, notes } of wanted) {
		const slide = all[index];
		if (!slide) continue;
		slide.setAttribute("data-ao-print", pages++ ? "" : "first");
		slide.style.setProperty("order", ++order, "important");
		if (!notes) continue;
		const host = document.createElement("div");
		host.setAttribute("data-ao-print", "");
		const root = host.attachShadow({ mode: "closed" });
		root.innerHTML = "<style>" + ${JSON.stringify(NOTES_CSS)} + "</style><main><h1></h1><div></div></main>";
		root.querySelector("h1").textContent = notes.title;
		root.querySelector("div").innerHTML = notes.html;
		// Last in the page and placed by order: between two slides it would undo the deck's section + section rules.
		host.style.setProperty("order", ++order, "important");
		document.body.append(host);
	}
	// Ahead of the deck's own styles, so any background a slide has wins over the page's.
	const base = document.createElement("style");
	base.textContent = ":where(body>section[data-ao-print]){background:" + canvas + "}";
	document.head.prepend(base);
	const style = document.createElement("style");
	style.textContent = "@page{size:${WIDTH}px ${HEIGHT}px;margin:0}" +
		"html,body{margin:0!important;padding:0!important;border:0!important;width:${WIDTH}px!important;max-width:none!important;height:auto!important;min-height:0!important;overflow:visible!important;background:transparent!important;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}" +
		"html{background:#fff!important}" +
		"body{display:flex!important;flex-flow:column!important;align-items:flex-start!important;gap:0!important;position:static!important}" +
		"body>:not([data-ao-print]){display:none!important}" +
		"body>[data-ao-print]{flex:none!important}" +
		"body>section[data-ao-print]{position:relative!important;inset:auto!important;float:none!important;margin:0!important;box-sizing:border-box!important;" +
		"width:${WIDTH}px!important;height:${HEIGHT}px!important;min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;overflow:hidden!important;transform:none!important;break-inside:avoid!important}" +
		"body>div[data-ao-print]{all:initial;flex:none!important;display:block!important}" +
		"body>[data-ao-print]:not([data-ao-print=first]){break-before:page!important}";
	document.head.append(style);
	const pictures = Array.from(document.images, (img) => {
		img.loading = "eager";
		return img.decode().catch(() => undefined);
	});
	const settled = Promise.all([document.fonts.ready, ...pictures]).then(() => new Promise((done) => setTimeout(done, 300)));
	await Promise.race([settled, new Promise((done) => setTimeout(done, ${SETTLE_LIMIT_MS}))]);
	for (const animation of document.getAnimations()) try { animation.finish(); } catch { /* one that never ends stays where it is */ }
	return pages;
})()`;
}

async function printSlides(window: BrowserWindow, { file, page, slides }: SlidePdfRequest, dark: boolean): Promise<Buffer> {
	const contents = window.webContents;
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
	contents.on("will-navigate", (event) => event.preventDefault());
	contents.setAudioMuted(true);
	await contents.loadURL(page);
	if (!await unchanged(file)) throw new AoError("SLIDES_EXPORT_DECK_CHANGED", "The deck has changed since its slides were picked.");
	// Paper is light and has rules of its own: the slides print as the screen shows them.
	contents.debugger.attach("1.3");
	await contents.debugger.sendCommand("Emulation.setEmulatedMedia", { media: "screen", features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
	const pages: unknown = await contents.executeJavaScriptInIsolatedWorld(PRINT_WORLD_ID, [{ code: layoutScript(slides) }]);
	if (pages !== slides.length) throw new AoError("SLIDES_EXPORT_DECK_CHANGED", "The deck no longer has the slides to export.");
	return contents.printToPDF({
		printBackground: true,
		preferCSSPageSize: true,
		pageSize: { width: WIDTH / CSS_PIXELS_PER_INCH, height: HEIGHT / CSS_PIXELS_PER_INCH },
		margins: { top: 0, bottom: 0, left: 0, right: 0 },
	});
}

async function renderPdf(deps: SlidePdfDeps, request: SlidePdfRequest): Promise<Buffer> {
	const window = new deps.BrowserWindow({
		show: false,
		width: WIDTH,
		height: HEIGHT,
		useContentSize: true,
		enableLargerThanScreen: true,
		webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
	});
	let deadline: ReturnType<typeof setTimeout> | undefined;
	const printing = printSlides(window, request, deps.prefersDark());
	try {
		return await Promise.race([
			printing,
			new Promise<never>((_resolve, reject) => {
				deadline = setTimeout(() => reject(new AoError("SLIDES_EXPORT_TIMED_OUT", "The deck took too long to export.")), DEADLINE_MS);
			}),
		]);
	} finally {
		clearTimeout(deadline);
		printing.catch(() => undefined);
		if (!window.isDestroyed()) window.destroy();
	}
}

/** Saves the slides where the person picks: true once saved, false when they cancel. */
export function registerSlidePdfIpc(deps: SlidePdfDeps): void {
	deps.ipcMain.handle("slides:exportPdf", async (event, input: unknown): Promise<boolean> => {
		if (!deps.isTrustedSender(event.sender)) throw new AoError("SLIDES_EXPORT_UNTRUSTED", "Untrusted slide export request.");
		const request = readRequest(input, deps.daemonPort());
		if (!request) throw new AoError("SLIDES_EXPORT_INVALID_REQUEST", "Invalid slide export request.");
		const { canceled, filePath } = await deps.dialog.showSaveDialog({
			defaultPath: path.join(deps.downloadsDirectory(), chatImageFileName(`${request.name}.pdf`)),
			filters: [{ name: "PDF", extensions: ["pdf"] }],
		});
		if (canceled || !filePath) return false;
		await writeFile(filePath, await renderPdf(deps, request));
		return true;
	});
}
