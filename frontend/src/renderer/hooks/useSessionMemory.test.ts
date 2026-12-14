import { describe, expect, it } from "vitest";
import { appI18n } from "../i18n";
import { formatCPU, formatMemory } from "./useSessionMemory";
import { formatDuration, processKind } from "../components/SessionMemoryPanel";

describe("formatMemory", () => {
	it("shows whole megabytes and switches to GB at a thousand, in 1024s", () => {
		expect(formatMemory(641_728_512)).toBe("612 MB");
		expect(formatMemory(2_254_857_830)).toBe("2.1 GB");
	});
});

describe("formatCPU", () => {
	it("is a whole percent of one core", () => {
		expect(formatCPU(82.4)).toBe("82%");
		expect(formatCPU(0.34)).toBe("0%");
	});
});

describe("processKind", () => {
	it("names the kind of process, keeping AO's subcommand", () => {
		expect(processKind("/tmp/.mount_x/resources/daemon/ao chat-host s1 /home/u")).toBe("ao chat-host");
		expect(processKind("/usr/bin/git status --short")).toBe("git");
		expect(processKind("sh -c go test ./...")).toBe("sh");
		expect(processKind("")).toBe("?");
	});
});

describe("formatDuration", () => {
	it("reads as seconds, then minutes, then hours, in the app language", () => {
		const ja = appI18n.getFixedT("ja");
		expect([38_400, 250_000, 300_000, 3_720_000].map((ms) => formatDuration(ms, appI18n.t))).toEqual(["38s", "4m 10s", "5m 0s", "1h 2m"]);
		expect([38_400, 250_000, 300_000, 3_720_000].map((ms) => formatDuration(ms, ja))).toEqual(["38 秒", "4 分 10 秒", "5 分 0 秒", "1 時間 2 分"]);
	});
});
