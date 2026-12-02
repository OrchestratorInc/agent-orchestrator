// Reads an Excel file off the render thread: a full sheet takes seconds. One
// worker reads one file and is then terminated (see lib/read-xlsx). The cast
// is explained in diff-parser.worker.
import { readXlsx, type XlsxWorkbook } from "../lib/xlsx-model";

export type XlsxParserResponse = { ok: true; workbook: XlsxWorkbook } | { ok: false; error: string };

const worker = self as unknown as Worker;

worker.addEventListener("message", (event: MessageEvent<Uint8Array>) => {
	readXlsx(event.data).then(
		(workbook) => worker.postMessage({ ok: true, workbook } satisfies XlsxParserResponse),
		(error: unknown) => worker.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) } satisfies XlsxParserResponse),
	);
});
