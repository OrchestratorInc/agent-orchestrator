// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createDaemonStderrForwarder } from "./daemon-stderr";

function recorder() {
	const out = { error: [] as string[], warn: [] as string[], passthrough: [] as string[] };
	const forwarder = createDaemonStderrForwarder({
		error: (line) => out.error.push(line),
		warn: (line) => out.warn.push(line),
		passthrough: (line) => out.passthrough.push(line),
	});
	return { out, ...forwarder };
}

describe("createDaemonStderrForwarder", () => {
	it("keeps INFO and DEBUG lines out of the desktop.log sinks", () => {
		const r = recorder();
		r.write('time=2026-12-03T10:00:00Z level=INFO msg="ready"\ntime=2026-12-03T10:00:01Z level=DEBUG msg="tick"\n');
		expect(r.out.passthrough).toHaveLength(2);
		expect(r.out.error).toEqual([]);
		expect(r.out.warn).toEqual([]);
	});

	it("routes WARN to warn and ERROR to error", () => {
		const r = recorder();
		r.write('time=t level=WARN msg="slow"\ntime=t level=ERROR msg="failed"\n');
		expect(r.out.warn).toEqual(['time=t level=WARN msg="slow"']);
		expect(r.out.error).toEqual(['time=t level=ERROR msg="failed"']);
	});

	it("treats lines that are not slog output as errors", () => {
		const r = recorder();
		r.write("panic: boom\ngoroutine 1 [running]:\r\nmain.main()\n");
		expect(r.out.error).toEqual(["panic: boom", "goroutine 1 [running]:", "main.main()"]);
		expect(r.out.passthrough).toEqual([]);
	});

	it("routes a level with an offset by its base level", () => {
		const r = recorder();
		r.write('time=t level=INFO+2 msg="offset"\ntime=t level=WARN-1 msg="offset warn"\n');
		expect(r.out.passthrough).toEqual(['time=t level=INFO+2 msg="offset"']);
		expect(r.out.warn).toEqual(['time=t level=WARN-1 msg="offset warn"']);
		expect(r.out.error).toEqual([]);
	});

	it("keeps a panic line containing level=INFO on the error sink", () => {
		const r = recorder();
		r.write("panic: bad state level=INFO x\n");
		expect(r.out.error).toEqual(["panic: bad state level=INFO x"]);
		expect(r.out.passthrough).toEqual([]);
	});

	it("keeps a non-slog line on the error sink even when its message contains level=", () => {
		const r = recorder();
		r.write("panic: unexpected level=INFO value in config\n");
		r.write('  caused by: time=t level=INFO msg="ok" is not the header\n');
		expect(r.out.error).toHaveLength(2);
		expect(r.out.passthrough).toEqual([]);
	});

	it("reassembles a line split across chunks and routes it once", () => {
		const r = recorder();
		r.write('time=2026-12-03T10:00:00Z level=INF');
		expect(r.out.passthrough).toEqual([]);
		r.write('O msg="split"\n');
		expect(r.out.passthrough).toEqual(['time=2026-12-03T10:00:00Z level=INFO msg="split"']);
		expect(r.out.error).toEqual([]);
	});

	it("reassembles a CRLF split between chunks", () => {
		const r = recorder();
		r.write('time=t level=WARN msg="a"\r');
		r.write('\ntime=t level=INFO msg="b"\n');
		expect(r.out.warn).toEqual(['time=t level=WARN msg="a"']);
		expect(r.out.passthrough).toEqual(['time=t level=INFO msg="b"']);
	});

	it("flushes an unterminated final line when the stream ends", () => {
		const r = recorder();
		r.write('time=t level=WARN msg="last"');
		expect(r.out.warn).toEqual([]);
		r.flush();
		expect(r.out.warn).toEqual(['time=t level=WARN msg="last"']);
		r.flush();
		expect(r.out.warn).toHaveLength(1);
	});

	it("skips blank lines and drops a whitespace-only tail", () => {
		const r = recorder();
		r.write('time=t level=INFO msg="a"\n\n  \ntime=t level=WARN msg="b"\n   ');
		r.flush();
		expect(r.out.passthrough).toHaveLength(1);
		expect(r.out.warn).toHaveLength(1);
		expect(r.out.error).toEqual([]);
	});

	it("keeps separate forwarders independent", () => {
		const a = recorder();
		const b = recorder();
		a.write("time=t level=INFO msg=\"partial");
		b.write('time=t level=WARN msg="whole"\n');
		expect(b.out.warn).toHaveLength(1);
		a.write('"\n');
		expect(a.out.passthrough).toHaveLength(1);
	});
});
