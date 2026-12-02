import XlsxParserWorker from "../workers/xlsx-parser.worker?worker";
import type { XlsxParserResponse } from "../workers/xlsx-parser.worker";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { XlsxWorkbook } from "./xlsx-model";

/** A workbook that takes longer is given up on, its worker stopped. */
const READ_TIMEOUT_MS = 30_000;

export function readXlsxInWorker(bytes: Uint8Array, signal: AbortSignal): Promise<XlsxWorkbook> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const worker = new XlsxParserWorker();
		const finish = (settle: () => void) => {
			clearTimeout(timer);
			signal.removeEventListener("abort", aborted);
			worker.terminate();
			settle();
		};
		const aborted = () => finish(() => reject(signal.reason));
		const timer = setTimeout(() => finish(() => reject(new AoError("XLSX_READ_ERROR", "Timed out reading the workbook"))), READ_TIMEOUT_MS);
		signal.addEventListener("abort", aborted);
		worker.addEventListener("message", (event: MessageEvent<XlsxParserResponse>) => {
			const response = event.data;
			finish(() => response.ok ? resolve(response.workbook) : reject(new AoError("XLSX_READ_ERROR", response.error)));
		});
		worker.addEventListener("error", () => finish(() => reject(new AoError("XLSX_READ_ERROR", "The workbook reader failed"))));
		worker.postMessage(bytes);
	});
}
