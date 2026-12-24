// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	checkLinuxAbi,
	compareVersions,
	DEFAULT_MAX_GLIBC,
	DEFAULT_MAX_GLIBCXX,
	parseVersionNeeds,
} from "./check-linux-abi.mjs";

const tempDirs = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-abi-test-"));
	tempDirs.push(dir);
	return dir;
}

describe("check-linux-abi", () => {
	it("compares dotted versions numerically", () => {
		expect(compareVersions("2.4", "2.14")).toBeLessThan(0);
		expect(compareVersions("2.2.5", "2.3")).toBeLessThan(0);
		expect(compareVersions("2.34", "2.34")).toBe(0);
		expect(compareVersions("2.38", "2.34")).toBeGreaterThan(0);
		expect(compareVersions("3.4.29", "3.4.30")).toBeLessThan(0);
	});

	it("parses only the .gnu.version_r section", () => {
		const sample = `
Version symbols section '.gnu.version' contains 4 entries:
  000:   0 (*local*)   2 (GLIBC_2.99)

Version needs section '.gnu.version_r' contains 2 entries:
 Addr: 0x0000000000006de8  Offset: 0x00006de8  Link: 4 (.dynstr)
  000000: Version: 1  File: libc.so.6  Cnt: 3
  0x0010:   Name: GLIBC_2.2.5  Flags: none  Version: 3
  0x0020:   Name: GLIBC_2.34  Flags: none  Version: 4
  0x0030:   Name: GLIBC_2.4  Flags: none  Version: 5
  0x0040: Version: 1  File: libstdc++.so.6  Cnt: 2
  0x0050:   Name: GLIBCXX_3.4.11  Flags: none  Version: 6
  0x0060:   Name: GLIBCXX_3.4.29  Flags: none  Version: 7
`;
		const parsed = parseVersionNeeds(sample);
		expect(parsed).toEqual({
			glibc: ["2.2.5", "2.4", "2.34"],
			glibcxx: ["3.4.11", "3.4.29"],
			maxGlibc: "2.34",
			maxGlibcxx: "3.4.29",
		});
	});

	it("reports violations when a binary exceeds the GLIBC or GLIBCXX ceiling", () => {
		const dir = makeTempDir();
		const okBin = path.join(dir, "tmux");
		const highGlibc = path.join(dir, "sub", "ao");
		const highGlibcxx = path.join(dir, "sub", "better_sqlite3.node");
		const nonElf = path.join(dir, "README.txt");
		mkdirSync(path.join(dir, "sub"), { recursive: true });
		for (const file of [okBin, highGlibc, highGlibcxx]) {
			writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
		}
		writeFileSync(nonElf, "not an elf");
		symlinkSync(okBin, path.join(dir, "tmux-link"));

		const fixtures = new Map([
			[okBin, { glibc: ["2.34"], glibcxx: [], maxGlibc: "2.34", maxGlibcxx: null }],
			[highGlibc, { glibc: ["2.38"], glibcxx: [], maxGlibc: "2.38", maxGlibcxx: null }],
			[highGlibcxx, { glibc: ["2.34"], glibcxx: ["3.4.32"], maxGlibc: "2.34", maxGlibcxx: "3.4.32" }],
		]);

		const result = checkLinuxAbi({
			targets: [dir],
			inspect: (file) => fixtures.get(file),
		});

		expect(result.checked).toBe(3);
		expect(result.maxGlibcSeen).toBe("2.38");
		expect(result.maxGlibcxxSeen).toBe("3.4.32");
		expect(result.violations).toEqual([
			{ file: highGlibc, symbol: "GLIBC", version: "2.38", limit: DEFAULT_MAX_GLIBC },
			{ file: highGlibcxx, symbol: "GLIBCXX", version: "3.4.32", limit: DEFAULT_MAX_GLIBCXX },
		]);
	});

	it("fails closed when no ELF binaries exist in the target", () => {
		const dir = makeTempDir();
		writeFileSync(path.join(dir, "notes.txt"), "plain text");
		expect(() => checkLinuxAbi({ targets: [dir] })).toThrow(/No ELF binaries found/);
	});

	it.skipIf(process.platform !== "linux")("fails closed when an ELF file is truncated", () => {
		const file = path.join(makeTempDir(), "ao");
		writeFileSync(file, readFileSync(process.execPath).subarray(0, 64));
		expect(() => checkLinuxAbi({ targets: [file] })).toThrow(/readelf could not read/);
	});
});
