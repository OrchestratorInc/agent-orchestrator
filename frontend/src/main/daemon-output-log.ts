const SLOG_LINE = /^time=\S+ level=[A-Z]+(?:[+-]\d+)?(?:\s|$)/;
const MAX_PENDING_CHARS = 64 * 1024;

// daemon.log already holds every slog line; only output it never sees (a panic) is copied.
export function createDaemonOutputForwarder(log: (text: string) => void) {
	let pending = "";

	const emit = (lines: string[]) => {
		const kept = lines
			.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
			.filter((line) => line.trim() !== "" && !SLOG_LINE.test(line));
		if (kept.length > 0) log(kept.join("\n"));
	};

	const write = (text: string) => {
		const lines = (pending + text).split("\n");
		pending = lines.pop() ?? "";
		if (pending.length > MAX_PENDING_CHARS) {
			lines.push(pending);
			pending = "";
		}
		emit(lines);
	};

	const flush = () => {
		const rest = pending;
		pending = "";
		emit([rest]);
	};

	return { write, flush };
}

export function defaultDaemonLogLevel(opts: {
	isPackaged: boolean;
	env: NodeJS.ProcessEnv;
	shellEnv?: Record<string, string | undefined> | null;
}): "trace" | "info" | undefined {
	if (opts.env.AO_LOG_LEVEL || opts.shellEnv?.AO_LOG_LEVEL) return undefined;
	return opts.isPackaged ? "info" : "trace";
}
