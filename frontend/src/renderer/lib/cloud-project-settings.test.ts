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

	it("sends workers-request-review and the issue intake fields that changed", () => {
		const before = cloudProjectSettingsDraft(project({ trackerIntake: { enabled: false, assignee: "octo" } }));
		expect(before.intake).toEqual({ enabled: false, repo: "", assignee: "octo", label: "" });
		const after = { ...before, workersRequestReview: true, intake: { ...before.intake, enabled: true, repo: " acme/app " } };
		expect(cloudProjectSettingsPatch(before, after)).toEqual({
			config: { workersRequestReview: true, trackerIntake: { enabled: true, repo: "acme/app" } },
		});
	});

	it("sends an intake field only when this page changed it, so a stale page keeps another admin's edits", () => {
		const before = cloudProjectSettingsDraft(project({ trackerIntake: { enabled: true, assignee: "*", label: "self-merge-candidate" } }));
		expect(cloudProjectSettingsPatch(before, { ...before, intake: { ...before.intake, assignee: " octo " } })).toEqual({
			config: { trackerIntake: { assignee: "octo" } },
		});
		expect(cloudProjectSettingsPatch(before, { ...before, intake: { ...before.intake, label: "" } })).toEqual({
			config: { trackerIntake: { label: "" } },
		});
		expect(cloudProjectSettingsPatch(before, { ...before, intake: { ...before.intake, label: " fix-me " } })).toEqual({
			config: { trackerIntake: { label: "fix-me" } },
		});
		expect(cloudProjectSettingsPatch(before, { ...before, intake: { ...before.intake, enabled: false, label: "fix,me" } })).toEqual({
			config: { trackerIntake: { enabled: false } },
		});
	});

	it("names the App a commit co-author unless the project turned it off, and sends only a change", () => {
		const before = cloudProjectSettingsDraft(project({}));
		expect(before.coAuthorCommits).toBe(true);
		expect(cloudProjectSettingsDraft(project({ coAuthorCommits: false })).coAuthorCommits).toBe(false);
		expect(cloudProjectSettingsPatch(before, { ...before, coAuthorCommits: false })).toEqual({ config: { coAuthorCommits: false } });
	});

	it("shows whether the orchestrator may approve as it stands, and sends its own setting only when it changed", () => {
		const effective = (config: CloudCpProject["config"]) => cloudProjectSettingsDraft(project(config)).orchestratorApproval;
		expect(effective({})).toBe(true);
		expect(effective({ allowPullRequestApproval: false })).toBe(false);
		expect(effective({ allowPullRequestApproval: true, allowOrchestratorPullRequestApproval: false })).toBe(false);
		expect(effective({ allowPullRequestApproval: false, allowOrchestratorPullRequestApproval: true })).toBe(true);
		const before = cloudProjectSettingsDraft(project({ allowPullRequestApproval: true }));
		expect(cloudProjectSettingsPatch(before, before)).toEqual({});
		expect(cloudProjectSettingsPatch(before, { ...before, orchestratorApproval: false })).toEqual({ config: { allowOrchestratorPullRequestApproval: false } });
	});
});
