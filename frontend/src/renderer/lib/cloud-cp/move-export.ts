import Assembler from "stream-json/assembler.js";
import parser, { type Token } from "stream-json/web/parser.js";
import { MAX_TRANSCRIPT_UPLOAD_BYTES } from "../../../shared/cloud-binary";
import { CloudCpError } from "./errors";
import type { CloudCpMoveExportResponse } from "./types";

export async function readMoveExport(body: ReadableStream<Uint8Array>): Promise<CloudCpMoveExportResponse> {
	const result = new Assembler<CloudCpMoveExportResponse>();
	const parts: Blob[] = [];
	const invalid = () => new CloudCpError("Invalid conversation in the Cloud export.", { status: 200 });
	let text = "";
	let gzip = false;
	let size = 0;
	function flush() {
		size += text.length;
		if (size > 4 * Math.ceil(MAX_TRANSCRIPT_UPLOAD_BYTES / 3) || /[^A-Za-z0-9+/=]/.test(text)) throw invalid();
		parts.push(new Blob([text]));
		text = "";
	}
	const decoder = new TextDecoder();
	const utf8 = new TransformStream<Uint8Array, string>({
		transform(chunk, controller) { controller.enqueue(decoder.decode(chunk, { stream: true })); },
		flush(controller) { controller.enqueue(decoder.decode()); },
	});
	const tokens = parser.asWebStream({ streamKeys: false, streamNumbers: false, packStrings: false });
	await body.pipeThrough(utf8).pipeThrough(tokens).pipeTo(new WritableStream<Token>({
		write(token) {
			if (token.name === "startString") {
				gzip = result.key === "transcriptGzip" && result.path.length === 1 && result.path[0] === "transcript";
				if (gzip && parts.length) throw invalid();
			} else if (token.name === "stringChunk") {
				text += token.value;
				if (gzip && text.length >= 1024 * 1024) flush();
			} else if (token.name === "endString") {
				if (gzip && parts.length) flush();
				result.consume({ name: "stringValue", value: text });
				text = "";
			} else {
				result.consume(token);
			}
		},
	}));
	if (!result.done || !result.current) throw invalid();
	delete result.current.transcriptBase64;
	if (parts.length) {
		if (result.current.transcript?.transcriptGzip !== "") throw invalid();
		result.current.transcriptBase64 = new Blob(parts);
	}
	return result.current;
}
