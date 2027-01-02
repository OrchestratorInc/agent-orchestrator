// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { OfficeChunkError } from "./office-chunk";
import { readXlsxInWorker } from "./read-xlsx";

const worker = vi.hoisted(() => ({ event: (): Event => new Event("error"), terminated: 0 }));
vi.mock("../workers/xlsx-parser.worker?worker", () => ({
	default: class extends EventTarget {
		postMessage() {
			queueMicrotask(() => this.dispatchEvent(worker.event()));
		}
		terminate() {
			worker.terminated += 1;
		}
	},
}));

describe("readXlsxInWorker", () => {
	it("offers a reload when the reader does not load, and reports one that throws as a read error", async () => {
		await expect(readXlsxInWorker(new Uint8Array(), new AbortController().signal)).rejects.toBeInstanceOf(OfficeChunkError);
		worker.event = () => new ErrorEvent("error", { message: "Uncaught RangeError" });
		await expect(readXlsxInWorker(new Uint8Array(), new AbortController().signal)).rejects.toMatchObject({ code: "XLSX_READ_ERROR" });
		expect(worker.terminated).toBe(2);
	});
});
