// @vitest-environment node
import { describe, expect, it } from "vitest";
import { forwardDaemonStderr } from "./daemon-stderr";

function route(text: string) {
	const out = { error: [] as string[], warn: [] as string[], passthrough: [] as string[] };
	forwardDaemonStderr(text, {
		error: (line) => out.error.push(line),
		warn: (line) => out.warn.push(line),
		passthrough: (line) => out.passthrough.push(line),
	});
	return out;
}

describe("forwardDaemonStderr", () => {
	it("keeps INFO and DEBUG lines out of the desktop.log sinks", () => {
		const out = route('time=2026-12-03T10:00:00Z level=INFO msg="ready"\ntime=2026-12-03T10:00:01Z level=DEBUG msg="tick"\n');
		expect(out.passthrough).toHaveLength(2);
		expect(out.error).toEqual([]);
		expect(out.warn).toEqual([]);
	});

	it("routes WARN to warn and ERROR to error", () => {
		const out = route('time=t level=WARN msg="slow"\ntime=t level=ERROR msg="failed"\n');
		expect(out.warn).toEqual(['time=t level=WARN msg="slow"']);
		expect(out.error).toEqual(['time=t level=ERROR msg="failed"']);
	});

	it("treats lines that are not slog output as errors", () => {
		const out = route("panic: boom\ngoroutine 1 [running]:\r\nmain.main()\n");
		expect(out.error).toEqual(["panic: boom", "goroutine 1 [running]:", "main.main()"]);
		expect(out.passthrough).toEqual([]);
	});

	it("only reads level= as a standalone slog field", () => {
		const out = route('time=t level=INFO msg="saw level=ERROR in a message"\ntime=t level=INFO msg="x" sublevel=ERROR\n');
		expect(out.passthrough).toHaveLength(2);
		expect(out.error).toEqual([]);
	});

	it("splits a multi-line chunk and skips blank lines", () => {
		const out = route('time=t level=INFO msg="a"\n\n  \ntime=t level=WARN msg="b"\n');
		expect(out.passthrough).toHaveLength(1);
		expect(out.warn).toHaveLength(1);
	});
});
