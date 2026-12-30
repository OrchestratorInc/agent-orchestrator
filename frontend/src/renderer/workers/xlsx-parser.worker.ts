// Reads an Excel file off the render thread: a full sheet takes seconds. One
// worker reads one file and is then terminated (see lib/read-xlsx). The cast
// is explained in diff-parser.worker.
import { readXlsx, type XlsxWorkbook } from "../lib/xlsx-model";

export type XlsxParserResponse = { ok: true; workbook: XlsxWorkbook } | { ok: false; error: string };

const worker = self as unknown as Worker;

const failure = (error: unknown): XlsxParserResponse => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

worker.addEventListener("message", (event: MessageEvent<Uint8Array>) => {
	readXlsx(event.data).then(
		(workbook) => {
			try {
				worker.postMessage({ ok: true, workbook } satisfies XlsxParserResponse);
			} catch (error) {
				// The workbook could not be copied back, as when memory runs out.
				worker.postMessage(failure(error));
			}
		},
		(error: unknown) => worker.postMessage(failure(error)),
	);
});
