// The daemon writes slog text lines (`time=… level=INFO msg=…`) to stderr and
// tees the same lines to daemon.log. Re-emitting every chunk with
// console.error made desktop.log tag all of it `[error]` and duplicate
// daemon.log, so route each line by its real level instead.

export type DaemonStderrSinks = {
	/** Goes to console.error, so desktop.log records it as `[error]`. */
	error(line: string): void;
	/** Goes to console.warn, so desktop.log records it as `[warn]`. */
	warn(line: string): void;
	/** Terminal only: daemon.log already holds INFO/DEBUG lines. */
	passthrough(line: string): void;
};

const SLOG_LEVEL = /(?:^|\s)level=(DEBUG|INFO|WARN|ERROR)(?:\s|$)/;

export function forwardDaemonStderr(text: string, sinks: DaemonStderrSinks): void {
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "") continue;
		switch (SLOG_LEVEL.exec(line)?.[1]) {
			case "DEBUG":
			case "INFO":
				sinks.passthrough(line);
				break;
			case "WARN":
				sinks.warn(line);
				break;
			// ERROR, and anything that is not an slog line (panics, stack traces,
			// startup failures), stays an error so it is never lost.
			default:
				sinks.error(line);
		}
	}
}
