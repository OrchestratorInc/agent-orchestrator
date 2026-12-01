import contract from "./worker-report-envelope.json";

export const WORKER_REPORT_HEADER = contract.header;

const envelopeOpen = `\n\n${contract.open}\n`;
const prefix = `${envelopeOpen}${contract.header}\n`;
const suffix = `\n${contract.close}`;
// Go strings.TrimSpace recognizes U+0085 but not the JS whitespace U+FEFF.
const workerWhitespace = /[^\S\uFEFF]|\u0085/;

/** Matches the daemon's report envelope; a bare tag example is ordinary text. */
export function readWorkerReportEnvelope(message: string): { text: string; reports?: string } {
	// Match Go's Unicode whitespace rules, but always slice the original text.
	let end = message.length;
	while (end > 0 && workerWhitespace.test(message[end - 1]!)) end--;
	if (!message.slice(0, end).endsWith(suffix)) return { text: message };
	const start = message.lastIndexOf(prefix);
	if (start < 0) return { text: message };
	return { text: message.slice(0, start), reports: message.slice(start + envelopeOpen.length, end - suffix.length) };
}

export function humanVisibleText(message: string): string {
	return readWorkerReportEnvelope(message).text;
}
