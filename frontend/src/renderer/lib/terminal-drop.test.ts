// @vitest-environment node
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { droppedPathsText, posixShellQuote } from "./terminal-drop";

// File names a person may drop, each carrying something a shell would act on.
const hostileNames = [
	"it's a test.txt",
	'say "hi".txt',
	"a$(id)b.txt",
	"semi;`id`.txt",
	"x & y.txt",
	"x | y.txt",
	"plain name with  spaces.txt",
	"'$(touch pwned)'.txt",
	"tail\\'.txt",
];

describe("posixShellQuote", () => {
	it("wraps every value in single quotes and writes an embedded quote as '\\''", () => {
		expect(posixShellQuote("/workspace/.ao/attachments/notes.txt")).toBe("'/workspace/.ao/attachments/notes.txt'");
		expect(posixShellQuote("it's")).toBe("'it'\\''s'");
		expect(posixShellQuote("a$(id)b")).toBe("'a$(id)b'");
		expect(posixShellQuote("semi;`id`")).toBe("'semi;`id`'");
	});

	it.skipIf(process.platform === "win32")("reaches a POSIX shell as exactly the name, with nothing run", () => {
		for (const name of hostileNames) {
			const path = `/workspace/.ao/attachments/${name}`;
			const echoed = execFileSync("/bin/sh", ["-c", `printf '%s' ${posixShellQuote(path)}`], { encoding: "utf8" });
			expect(echoed).toBe(path);
		}
	});
});

describe("droppedPathsText", () => {
	it("always quotes sandbox paths, one argument each", () => {
		const paths = hostileNames.map((name) => `/workspace/.ao/attachments/${name}`);
		const options = { sandbox: true, windows: true };
		const text = droppedPathsText(paths, options);
		expect(text.endsWith(" ")).toBe(true);
		expect(text).toBe(`${paths.map(posixShellQuote).join(" ")} `);
		expect(droppedPathsText(["/workspace/a.txt"], options)).toBe("'/workspace/a.txt' ");
	});

	it.skipIf(process.platform === "win32")("types sandbox and local POSIX paths as one argument per file", () => {
		for (const { paths, sandbox, windows } of [
			{ paths: hostileNames.map((name) => `/workspace/.ao/attachments/${name}`), sandbox: true, windows: true },
			{ paths: ["/tmp/Sam's files/.ao/electron/terminal-drops/1-notes.txt"], sandbox: false, windows: false },
		]) {
			const echoed = execFileSync("/bin/sh", ["-c", `printf '%s\\n' ${droppedPathsText(paths, { sandbox, windows })}`], { encoding: "utf8" });
			expect(echoed).toBe(paths.map((path) => `${path}\n`).join(""));
		}
	});

	it("keeps a local Windows path bare, or quoted around whitespace", () => {
		const options = { sandbox: false, windows: true };
		expect(droppedPathsText([String.raw`C:\Users\Demo\notes.txt`], options)).toBe(String.raw`C:\Users\Demo\notes.txt `);
		expect(droppedPathsText([String.raw`C:\Users\Demo User\notes.txt`], options)).toBe(String.raw`'C:\Users\Demo User\notes.txt' `);
	});
});
