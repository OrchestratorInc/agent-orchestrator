import { describe, expect, it } from "vitest";
import type { OrchestratorLink } from "../api";
import type { HostedProjectRow } from "../hostedRows";
import { orchestratorListSections, previewLine } from "./orchestratorList";

const identity = (name: string, color = "violet.listener") => ({ name, color, nameSet: true, setUp: true });

function row(id: string, hostId: string, link: Partial<OrchestratorLink> | null, withIdentity = true): HostedProjectRow {
	return {
		project: { id, name: id, hostId, hostName: hostId, ...(withIdentity ? { identity: identity(`${id} bot`) } : {}) } as HostedProjectRow["project"],
		link: link ? ({ id: `${id}-1`, projectId: id, projectName: id, mode: "chat", hasRuntime: true, isTerminal: false, ...link } as OrchestratorLink) : null,
		workers: [],
		section: "coordinating",
		action: link ? "open" : "start",
		detail: "",
		activityAt: null,
		urgency: 0,
	} as HostedProjectRow;
}

const v2 = (hostId: string) => (hostId === "mac" ? "v2" : "v1");

describe("orchestratorListSections", () => {
	it("lists a V2 machine's orchestrators newest first and keeps the rest as projects", () => {
		const older = row("site", "mac", { status: "idle", latestMessage: "Reviewed #812.\nBoth green.", activityAt: "2026-12-21T10:00:00Z", unread: true });
		const newer = row("release", "mac", { status: "idle", latestMessage: "Ship tonight?", activityAt: "2026-12-21T12:00:00Z" });
		const linux = row("infra", "linux", null);
		const { orchestrators, projects } = orchestratorListSections([older, linux, newer], v2);
		expect(orchestrators.map((entry) => [entry.name, entry.preview, entry.unread, entry.look])).toEqual([
			["release bot", "Ship tonight?", undefined, "violet.listener"],
			["site bot", "Reviewed #812.", "1", "violet.listener"],
		]);
		expect(projects).toEqual([linux]);
	});
	it("shows the newest message while it works or waits, and says when its chat has none", () => {
		const { orchestrators } = orchestratorListSections([
			row("a", "mac", { status: "working", latestMessage: "old", activityAt: "2026-12-21T12:00:00Z" }),
			row("b", "mac", { status: "needs_input", latestMessage: "old", activityAt: "2026-12-21T11:00:00Z" }),
			row("c", "mac", { status: "idle", activityAt: "2026-12-21T10:00:00Z" }),
			row("d", "mac", { status: "idle", latestMessage: "Hiii", activityAt: "2026-12-21T09:00:00Z" }),
			row("e", "mac", null),
		], v2, new Map([
			['["mac","a-1"]', { text: "Where are we?", at: "2026-12-21T12:30:00Z", replies: [], truncated: false }],
			['["mac","b-1"]', null],
			['["mac","c-1"]', null],
		]));
		expect(orchestrators.map((entry) => [entry.preview, entry.state, entry.at])).toEqual([
			["Where are we?", "working", "2026-12-21T12:30:00Z"],
			["No messages yet", "needs-you", "2026-12-21T11:00:00Z"],
			["No messages yet", "idle", "2026-12-21T10:00:00Z"],
			["Hiii", "idle", "2026-12-21T09:00:00Z"],
			["Not started", "off", null],
		]);
	});
});

describe("previewLine", () => {
	it("keeps the first line, without markdown marks, cut at a word", () => {
		expect(previewLine("\n**Done** and all green\nmore")).toBe("Done and all green");
		const long = `${"word ".repeat(40)}end`;
		const preview = previewLine(long);
		expect(preview.endsWith("…")).toBe(true);
		expect(preview.length).toBeLessThanOrEqual(141);
	});
	it("reads as the desktop's does: the first sentence, links by name, no addresses or digest mark", () => {
		expect(previewLine("[digest] Opened [Fix the login](https://github.com/acme/app/pull/12). Tests pass.")).toBe("Opened Fix the login.");
		expect(previewLine("See [the worker](ao://sessions/app/app-3) at https://www.example.com/a/b?c=1.")).toBe("See the worker at example.com.");
		expect(previewLine("Merge **ao://sessions/app/app-3**?", (id) => id === "app-3" ? "Fix login" : undefined)).toBe("Merge Fix login?");
		expect(previewLine("Two things need you:\n\n- **Merge** `v2.1`\n- Later")).toBe("Two things need you: Merge v2.1");
		expect(previewLine("---\n\n## Weekly\nmore")).toBe("Weekly");
		expect(previewLine("| Branch | Status |\n|---|---|\n| `main` | Ready |")).toBe("Branch · Status");
		expect(previewLine("Set snake_case_name to 2 * 3 * 4")).toBe("Set snake_case_name to 2 * 3 * 4");
	});
});
