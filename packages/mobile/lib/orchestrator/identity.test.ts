import { describe, expect, it } from "vitest";
import { orchestratorPresentation, parseOrchestratorIdentity } from "./identity";

describe("orchestrator identity", () => {
	it("reads the machine's identity, trimming and keeping only what it sent", () => {
		expect(parseOrchestratorIdentity({ name: " PR Reviewer ", nameSet: true, color: "violet.listener", setUp: true, orchestratorId: "orc-1", objective: "Review PRs", objectiveTemplate: "pr-reviewer", objectiveRules: "- Review daily" }))
			.toEqual({ orchestratorId: "orc-1", name: "PR Reviewer", nameSet: true, color: "violet.listener", objective: "Review PRs", objectiveTemplate: "pr-reviewer", objectiveRules: "- Review daily", setUp: true, chatUnsupported: false });
		expect(parseOrchestratorIdentity({ name: "app", color: "", nameSet: false, setUp: false }))
			.toEqual({ name: "app", nameSet: false, color: "", setUp: false, chatUnsupported: false });
	});

	it("has none from a daemon before V2, or without a name", () => {
		expect(parseOrchestratorIdentity(undefined)).toBeUndefined();
		expect(parseOrchestratorIdentity("violet")).toBeUndefined();
		expect(parseOrchestratorIdentity({ name: "  ", color: "violet" })).toBeUndefined();
	});

	it("shows a V2 machine's orchestrator under its own name and face", () => {
		const identity = parseOrchestratorIdentity({ name: "QA", color: "teal.tuner", nameSet: true, setUp: true, objective: "Keep tests green" });
		expect(orchestratorPresentation("v2", "app", identity)).toEqual({ kind: "orchestrator", name: "QA", look: "teal.tuner", character: "tuner", objective: "Keep tests green" });
	});

	it("gives an orchestrator the machine sent no colour for the Conductor in the first colour", () => {
		const identity = parseOrchestratorIdentity({ name: "app", color: "", nameSet: false, setUp: false });
		expect(orchestratorPresentation("v2", "app", identity)).toEqual({ kind: "orchestrator", name: "app", look: "red", character: "conductor" });
	});

	it("keeps the project on a V1 machine, without an identity, and for an agent that cannot chat", () => {
		const identity = parseOrchestratorIdentity({ name: "QA", color: "teal", setUp: true, nameSet: true });
		expect(orchestratorPresentation("v1", "app", identity)).toEqual({ kind: "project", name: "app" });
		expect(orchestratorPresentation("v2", "app", undefined)).toEqual({ kind: "project", name: "app" });
		expect(orchestratorPresentation("v2", "app", { ...identity!, chatUnsupported: true })).toEqual({ kind: "project", name: "app" });
	});
});
