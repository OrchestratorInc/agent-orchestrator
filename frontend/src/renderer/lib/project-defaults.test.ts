import { beforeEach, describe, expect, it } from "vitest";
import { unknownAgentReadiness } from "./agent-select-options";
import { chosenProjectConfig, projectDefaultsConfig, readProjectDefaults, remoteProjectDefaults, saveProjectDefaults, withChosenAgents } from "./project-defaults";

describe("project defaults", () => {
	beforeEach(() => window.localStorage.clear());

	it("reads nothing until onboarding saves a choice, then reads it back", () => {
		expect(readProjectDefaults()).toBeNull();
		saveProjectDefaults({ review: true, reviewerAgent: "codex", assignedIssues: true, fixChecks: false });
		expect(readProjectDefaults()).toEqual({ review: true, reviewerAgent: "codex", assignedIssues: true, fixChecks: false, fixReviewComments: true });
	});

	it("keeps what earlier pages saved when a later one saves its own", () => {
		saveProjectDefaults({ orchestratorAgent: "codex", workerAgent: "claude-code" });
		expect(readProjectDefaults()).toMatchObject({ orchestratorAgent: "codex", workerAgent: "claude-code", fixChecks: true });
		saveProjectDefaults({ fixReviewComments: false });
		expect(readProjectDefaults()).toMatchObject({ orchestratorAgent: "codex", workerAgent: "claude-code", fixReviewComments: false });
	});

	it("ignores stored values of the wrong shape", () => {
		window.localStorage.setItem("ao.projectDefaults", JSON.stringify({ review: "yes", reviewerAgent: 4 }));
		expect(readProjectDefaults()).toEqual({ review: false, reviewerAgent: undefined, assignedIssues: false, fixChecks: true, fixReviewComments: true, orchestratorAgent: undefined, workerAgent: undefined });
		window.localStorage.setItem("ao.projectDefaults", "{");
		expect(readProjectDefaults()).toBeNull();
	});

	it("turns the choices into project config, falling back to the project's reviewer", () => {
		expect(projectDefaultsConfig(null)).toEqual({});
		expect(projectDefaultsConfig({ review: true, assignedIssues: false, fixChecks: true, fixReviewComments: false }, "opencode"))
			.toEqual({ autoInjectCI: true, autoInjectReview: false, autoReview: true, reviewers: [{ harness: "opencode" }] });
		expect(projectDefaultsConfig({ review: false, reviewerAgent: "codex", assignedIssues: false, fixChecks: false, fixReviewComments: true }))
			.toEqual({ autoInjectCI: false, autoInjectReview: true });
	});

	it("turns the choices into the config of a project added outside Add Project, agents included", () => {
		expect(chosenProjectConfig(null)).toEqual({});
		expect(chosenProjectConfig({ review: false, assignedIssues: false, fixChecks: true, fixReviewComments: true, orchestratorAgent: "codex", workerAgent: "codex" }))
			.toEqual({ worker: { agent: "codex" }, orchestrator: { agent: "codex" }, autoInjectCI: true, autoInjectReview: true });
		expect(chosenProjectConfig({ review: true, reviewerAgent: "claude-code", assignedIssues: false, fixChecks: false, fixReviewComments: false }))
			.toEqual({ autoInjectCI: false, autoInjectReview: false, autoReview: true, reviewers: [{ harness: "claude-code" }] });
	});

	it("starts projects on the chosen agents while they are ready, otherwise the ranked pick", () => {
		const ranked = { orchestratorAgent: "claude-code", workerAgent: "claude-code", reviewerAgent: "claude-code" };
		const agent = (id: string, effectiveReadiness: "ready" | "not_ready") => ({ ...unknownAgentReadiness(id, id), effectiveReadiness });
		const agents = [agent("claude-code", "ready"), agent("codex", "ready"), agent("amp", "not_ready")];
		const chosen = { ...readProjectDefaults(), review: true, assignedIssues: false, fixChecks: true, fixReviewComments: true };
		expect(withChosenAgents(ranked, agents, null)).toEqual(ranked);
		expect(withChosenAgents(ranked, agents, { ...chosen, orchestratorAgent: "codex", workerAgent: "amp" }))
			.toEqual({ orchestratorAgent: "codex", workerAgent: "claude-code", reviewerAgent: "claude-code" });
	});

	it("keeps a remote project on its host's reviewer, carrying over the rest", () => {
		const local = { review: true, reviewerAgent: "codex", assignedIssues: false, fixChecks: false, fixReviewComments: true, orchestratorAgent: "codex", workerAgent: "codex" };
		expect(remoteProjectDefaults(null)).toBeNull();
		expect(projectDefaultsConfig(remoteProjectDefaults(local), "claude-code"))
			.toEqual({ autoInjectCI: false, autoInjectReview: true, autoReview: true, reviewers: [{ harness: "claude-code" }] });
	});
});
