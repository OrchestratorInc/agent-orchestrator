// The daemon writes slog text lines (`time=… level=INFO msg=…`) to stderr and
// tees the same lines to daemon.log. Re-emitting every chunk with
// console.error made desktop.log tag all of it `[error]` and duplicate
// daemon.log, so route each line by its real level instead.

export type DaemonStderrSinks = {
	/** Goes to console.error, so desktop.log records it as `[error]`. */
	error(line: string): void;
	/** Goes to console.warn, so desktop.log records it as `[warn]`. */
	warn(line: string): void;
	/**
	 * Terminal only, so INFO/DEBUG stay out of desktop.log. This assumes
	 * daemon.log holds them. That is not guaranteed: if the daemon cannot open
	 * its log file it logs to stderr only, and these lines then reach no file.
	 * Accepted trade-off; a follow-up can forward INFO once that fallback is seen.
	 */
	passthrough(line: string): void;
};

// A slog text record starts with `time=<stamp> level=<LEVEL>`, and the level can
// carry an offset such as `INFO+2`. Only a line with this header is classified
// by level; anything else stays an error, even if its message contains `level=`.
const SLOG_HEADER = /^time=\S+ level=(DEBUG|INFO|WARN|ERROR)(?:[+-]\d+)?(?:\s|$)/;

export type DaemonStderrForwarder = {
	/** Feed one stderr chunk. Each stream needs its own forwarder. */
	write(text: string): void;
	/** Call when the stream ends to emit a final line that had no newline. */
	flush(): void;
};

export function createDaemonStderrForwarder(sinks: DaemonStderrSinks): DaemonStderrForwarder {
	// A chunk can end partway through a line, so keep the unfinished tail until
	// its newline arrives. Routing it early would split one record into two.
	let pending = "";

	const route = (line: string) => {
		if (line.trim() === "") return;
		switch (SLOG_HEADER.exec(line)?.[1]) {
			case "DEBUG":
			case "INFO":
				sinks.passthrough(line);
				break;
			case "WARN":
				sinks.warn(line);
				break;
			default:
				sinks.error(line);
		}
	};

	return {
		write(text) {
			const lines = (pending + text).split(/\r?\n/);
			pending = lines.pop() ?? "";
			for (const line of lines) route(line);
		},
		flush() {
			const rest = pending;
			pending = "";
			route(rest);
		},
	};
}
