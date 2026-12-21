// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { installShellDownloadGuard, shellDownloadAllowed } from "./shell-downloads";

const APP = ["app://renderer"];

describe("shellDownloadAllowed", () => {
	it("lets a click save anything", () => {
		expect(shellDownloadAllowed("https://abc123.share.example/report.pdf", true, APP)).toBe(true);
		expect(shellDownloadAllowed("blob:null/6f1c2d", true, APP)).toBe(true);
		expect(shellDownloadAllowed("data:text/csv,a,b", true, APP)).toBe(true);
	});

	it("refuses a shared page's downloads that no click started", () => {
		// A file on the link's host, by script (location = "data.csv").
		expect(shellDownloadAllowed("https://abc123.share.example/data.csv", false, APP)).toBe(false);
		// A sandboxed frame's own blob: and data: downloads have no origin to tell them by.
		expect(shellDownloadAllowed("blob:null/6f1c2d", false, APP)).toBe(false);
		expect(shellDownloadAllowed("data:text/csv,a,b", false, APP)).toBe(false);
		expect(shellDownloadAllowed("not a url", false, APP)).toBe(false);
	});

	it("lets the app save what it makes itself", () => {
		expect(shellDownloadAllowed("blob:app://renderer/6f1c2d", false, APP)).toBe(true);
		expect(shellDownloadAllowed("blob:APP://Renderer/6f1c2d", false, APP)).toBe(true);
		expect(shellDownloadAllowed("blob:http://localhost:5173/6f1c2d", false, ["app://renderer", "http://localhost:5173"])).toBe(true);
	});

	it("lets the loopback daemon's files save", () => {
		expect(shellDownloadAllowed("http://127.0.0.1:3001/api/v1/sessions/s/media/m", false, APP)).toBe(true);
		expect(shellDownloadAllowed("http://[::1]:3001/file", false, APP)).toBe(true);
		expect(shellDownloadAllowed("https://127.0.0.1.example/file", false, APP)).toBe(false);
	});
});

describe("installShellDownloadGuard", () => {
	function fire(url: string, gesture: boolean) {
		let listener: ((event: { preventDefault: () => void }, item: unknown) => void) | undefined;
		const target = { on: vi.fn((_name: string, fn: typeof listener) => { listener = fn; }) };
		installShellDownloadGuard(target as never, APP);
		expect(target.on).toHaveBeenCalledWith("will-download", expect.any(Function));
		const event = { preventDefault: vi.fn() };
		listener?.(event, { getURL: () => url, hasUserGesture: () => gesture });
		return event.preventDefault;
	}

	it("cancels a download no click started", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(fire("blob:null/6f1c2d", false)).toHaveBeenCalledOnce();
		warn.mockRestore();
	});

	it("leaves a clicked download to Electron's save dialog", () => {
		expect(fire("https://abc123.share.example/report.pdf", true)).not.toHaveBeenCalled();
	});
});
