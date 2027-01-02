import { describe, expect, it } from "vitest";
import { activityStepLabel, fileBasename, liveStepText, stepTense } from "../../../shared/chat/activity-summary";
import { parseUrlHost, readsHostAsSpec, urlHost } from "../../../shared/chat/url-host";
import { stepOutcome } from "./stepOutcome";
import type { ConversationActivity } from "./types";

function step(kind: ConversationActivity["activityKind"], status: ConversationActivity["status"], detail: ConversationActivity["detail"], summary = ""): ConversationActivity {
	return { kind: "activity", id: "a", sequence: 1, revision: 1, activityKind: kind, status, summary, detail, createdAt: "" };
}

describe("step labels on the phone", () => {
	it("names Claude Code's built-in tools by what they did", () => {
		const read = step("mcp_tool", "completed", { providerToolName: "Read", input: { file_path: "/repo/lib/chat/ChatTimeline.tsx" } });
		expect(activityStepLabel(read)).toMatchObject({ verb: "Read", target: "ChatTimeline.tsx", icon: "read" });
		const grep = step("mcp_tool", "running", { providerToolName: "Grep", input: { pattern: "useTheme" } });
		expect(liveStepText(grep)).toBe("Searching for useTheme");
	});

	it("names a shell chain by the step that did the work", () => {
		const chain = step("command", "completed", { command: "cd packages/mobile && npx vitest run" });
		expect(activityStepLabel(chain)?.verb).toBe("Ran tests");
		const git = step("command", "completed", { command: "git status --short" });
		expect(activityStepLabel(git)?.verb).toBe("Checked git status");
	});

	it("keeps the present tense when the past would claim a result that did not happen", () => {
		const removing = step("command", "failed", { command: "rm -rf build", exitCode: 1 });
		const removed = activityStepLabel(removing);
		expect(removed?.verb.startsWith("Delet")).toBe(true);
		expect(stepTense(removing)).toBe("live");
	});

	it("names a file edit and its file", () => {
		const edit = step("file_change", "completed", { files: [{ path: "lib/chat/ChatTimeline.tsx", status: "modified", additions: 4, deletions: 1 }] });
		expect(activityStepLabel(edit)).toMatchObject({ verb: "Edited", target: "ChatTimeline.tsx" });
		const creating = step("file_change", "running", { files: [{ path: "lib/new.ts", status: "added", additions: 10, deletions: 0 }] });
		expect(activityStepLabel(creating)?.verb).toBe("Creating");
	});

	it("names a tool server call by its tool, its target and its server", () => {
		const issue = step("mcp_tool", "completed", { server: "linear", toolName: "create_issue", arguments: { title: "Fix login" } });
		expect(activityStepLabel(issue)).toMatchObject({ verb: "Create issue", target: "Fix login" });
		const fetch = step("mcp_tool", "completed", { server: "web", toolName: "fetch_page", arguments: { url: "https://Docs.GitHub.com:443/en/actions" } });
		expect(activityStepLabel(fetch)?.target).toBe("docs.github.com");
	});
});

// `urlHost` is `URL.host` where the runtime has it (Node, so here, and the
// desktop); `parseUrlHost` is what the phone runs. Both must read the same.
describe.each([["urlHost", urlHost], ["parseUrlHost", parseUrlHost]] as const)("%s", (_name, urlHost) => {
	it("reads a host as URL.host does", () => {
		expect(urlHost("https://user:pw@Example.com/a?b#c")).toBe("example.com");
		// The userinfo runs to the authority's last `@`, as `URL` reads it.
		expect(urlHost("http://a@b@evil.com/")).toBe("evil.com");
		expect(urlHost("http://user:p@ss@host:8080/")).toBe("host:8080");
		expect(urlHost("https://example.com/x@y?q=a@b#c@d")).toBe("example.com");
		// Nothing after the last `@` is no host, as `URL` rejects it; nor is a stray bracket.
		expect(urlHost("http://user@/x")).toBeUndefined();
		expect(urlHost("http://[example.com/")).toBeUndefined();
		// A long run of `@`s is cut once, not backtracked over.
		const started = performance.now();
		expect(urlHost(`http://${"@".repeat(100_000)}:bad`)).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(50);
		expect(urlHost("http://localhost:3000/x")).toBe("localhost:3000");
		expect(urlHost("http://example.com:80")).toBe("example.com");
		expect(urlHost("https://[::1]:8443/")).toBe("[::1]:8443");
		expect(urlHost("ftp://example.com")).toBeUndefined();
		expect(urlHost("not a url")).toBeUndefined();
	});

	it("ends the host at a backslash and reads ports as numbers, as URL does", () => {
		expect(urlHost("https://example.com\\docs\\guide")).toBe("example.com");
		expect(urlHost("https://example.com:00443/a")).toBe("example.com");
		expect(urlHost("https://example.com:08443/a")).toBe("example.com:8443");
		expect(urlHost("https://example.com:70000/a")).toBeUndefined();
	});

	it("decodes a host's escapes and refuses what a domain may not hold, as URL does", () => {
		expect(urlHost("https://%65xample.com/a")).toBe("example.com");
		expect(urlHost("http://a b/x")).toBeUndefined();
		expect(urlHost("http://a%20b/x")).toBeUndefined();
		expect(urlHost("http://a|b/x")).toBeUndefined();
		expect(urlHost("http://%zz/x")).toBeUndefined();
	});
});

describe("which URL reads the host", () => {
	it("trusts this runtime's URL and not React Native's loose one", () => {
		expect(readsHostAsSpec(URL)).toBe(true);
		// React Native 0.88's URL.host, as react-native/Libraries/Blob/URL.js has it.
		class ReactNativeUrl {
			constructor(private readonly url: string) {}
			get host(): string {
				const hostMatch = this.url.match(/^https?:\/\/(?:[^@]+@)?([^:/?#]+)/);
				const portMatch = this.url.match(/:(\d+)(?=[/?#]|$)/);
				return hostMatch ? hostMatch[1] + (portMatch ? `:${portMatch[1]}` : "") : "";
			}
		}
		expect(readsHostAsSpec(ReactNativeUrl as unknown as typeof URL)).toBe(false);
	});
});

describe("an international host", () => {
	it("is URL's punycode where URL has a host, and its own letters on the phone", () => {
		expect(urlHost("https://bücher.example/x")).toBe("xn--bcher-kva.example");
		expect(parseUrlHost("https://bücher.example/x")).toBe("bücher.example");
	});
});

describe("fileBasename", () => {
	it("names the file in a POSIX or a Windows path", () => {
		expect(fileBasename("/repo/src/main.ts")).toBe("main.ts");
		expect(fileBasename("C:\\repo\\src\\main.ts")).toBe("main.ts");
		expect(fileBasename("src/lib/")).toBe("lib");
	});
});

describe("how a step ended", () => {
	const twoFiles = { files: [{ path: "a.ts", status: "modified" as const, additions: 3, deletions: 1 }, { path: "b.ts", status: "modified" as const, additions: 0, deletions: 0 }] };

	it("keeps an interrupted multi-file edit's outcome", () => {
		expect(stepOutcome(step("file_change", "cancelled", twoFiles), false)).toEqual({ tone: "stopped", text: "stopped" });
		expect(stepOutcome(step("file_change", "recovered" as ConversationActivity["status"], twoFiles), false)).toEqual({ tone: "stopped", text: "outcome unknown" });
		expect(stepOutcome(step("file_change", "failed", twoFiles), true)).toEqual({ tone: "failed", text: "failed" });
	});

	it("says nothing for an edit that finished fine", () => {
		expect(stepOutcome(step("file_change", "completed", twoFiles), false)).toBeUndefined();
	});

	it("names a non-zero exit before anything else", () => {
		expect(stepOutcome(step("command", "failed", { command: "grep x", exitCode: 1 }), true)).toEqual({ tone: "exit", text: "exit 1" });
	});
});

it("keeps an unknown Cloud outcome distinct from success, failure and a stop", () => {
	for (const kind of ["command", "file_change", "mcp_tool"] as const) {
		const activity = step(kind, "recovered", { command: "rm build", files: [{ path: "build", status: "deleted", additions: 0, deletions: 1 }] });
		expect(stepOutcome(activity, false)).toEqual({ tone: "stopped", text: "outcome unknown" });
		expect(stepTense(activity)).toBe("live");
	}
});
