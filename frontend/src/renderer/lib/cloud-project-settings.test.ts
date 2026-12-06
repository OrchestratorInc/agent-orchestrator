// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CloudCpProject } from "./cloud-cp";
import { cloudProjectSettingsDraft, cloudProjectSettingsPatch } from "./cloud-project-settings";

const project = (config: CloudCpProject["config"]): CloudCpProject => ({
	id: "p", orgId: "o", displayName: "P", repositoryUrl: "https://github.com/acme/app", defaultBranch: "main",
	createdAt: "now", updatedAt: "now", config,
});

describe("cloud project settings draft", () => {
	it("names Claude Code for a role without an agent without sending it until the role changes", () => {
		const before = cloudProjectSettingsDraft(project({}));
		expect(before.worker.agent).toBe("claude-code");
		expect(before.orchestrator.agent).toBe("claude-code");
		expect(cloudProjectSettingsPatch(before, cloudProjectSettingsDraft(project({})))).toEqual({});
	});

	it("sends workers-request-review and the whole issue intake rule when they change", () => {
		const before = cloudProjectSettingsDraft(project({ trackerIntake: { enabled: false, assignee: "octo" } }));
		expect(before.intake).toEqual({ enabled: false, repo: "", assignee: "octo", label: "" });
		const after = { ...before, workersRequestReview: true, intake: { ...before.intake, enabled: true, repo: " acme/app " } };
		expect(cloudProjectSettingsPatch(before, after)).toEqual({
			config: { workersRequestReview: true, trackerIntake: { enabled: true, repo: "acme/app", assignee: "octo" } },
		});
	});

	it("sends the intake label only when it is set or cleared", () => {
		const before = cloudProjectSettingsDraft(project({ trackerIntake: { enabled: true, assignee: "*" } }));
		const labelled = { ...before, intake: { ...before.intake, label: " self-merge-candidate " } };
		expect(cloudProjectSettingsPatch(before, labelled)).toEqual({
			config: { trackerIntake: { enabled: true, repo: "", assignee: "*", label: "self-merge-candidate" } },
		});
		const saved = cloudProjectSettingsDraft(project({ trackerIntake: { enabled: true, assignee: "*", label: "self-merge-candidate" } }));
		expect(cloudProjectSettingsPatch(saved, { ...saved, intake: { ...saved.intake, label: "" } })).toEqual({
			config: { trackerIntake: { enabled: true, repo: "", assignee: "*", label: "" } },
		});
	});

	it("names the App a commit co-author unless the project turned it off, and sends only a change", () => {
		const before = cloudProjectSettingsDraft(project({}));
		expect(before.coAuthorCommits).toBe(true);
		expect(cloudProjectSettingsDraft(project({ coAuthorCommits: false })).coAuthorCommits).toBe(false);
		expect(cloudProjectSettingsPatch(before, { ...before, coAuthorCommits: false })).toEqual({ config: { coAuthorCommits: false } });
	});
});
