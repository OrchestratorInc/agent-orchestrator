import { describe, expect, it } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { actionDetails, describeConversationActivity, dropRepeatedTerminations, isFailedSpawn, isOrdinaryActivity, isSpawnFailure, isStandaloneSessionRename, mergeFailedSpawns, summarizeAOActions } from "./activity-action";
import { activityCommandStep } from "./activity-step";

function activity(overrides: Partial<ConversationActivity>): ConversationActivity {
	return {
		kind: "activity",
		id: "activity-1",
		sequence: 1,
		revision: 1,
		activityKind: "ao_action",
		status: "completed",
		summary: "Spawned an agent",
		createdAt: "2026-10-10T00:00:00Z",
		...overrides,
	};
}

describe("describeConversationActivity", () => {
	it("labels confirmed actions and keeps metadata out of the short label", () => {
		const descriptor = describeConversationActivity(activity({
			detail: {
				action: "session.spawned",
				operationId: "child-1",
				displayName: "Reviewer",
				harness: "codex",
				href: "ao://sessions/mer/child-1",
			},
		}));
		expect(descriptor?.label).toBe("Spawned an agent");
		expect(descriptor?.label).not.toContain("Reviewer");
		expect(descriptor?.batchPolicy).toBe("ordinary");
		expect(descriptor?.href).toBe("ao://sessions/mer/child-1");
		expect(descriptor?.operationId).toBe("child-1");
		expect(descriptor?.state).toBe("success");
		expect(descriptor?.ariaLabel).toContain("Reviewer");
	});

	it.each([
		["failed", "failed"],
		["cancelled", "cancelled"],
		["recovered", "recovered"],
		["running", "running"],
		["pending", "pending"],
	] as const)("keeps %s distinct", (status, state) => {
		expect(describeConversationActivity(activity({ status }))?.state).toBe(state);
	});

	it("rejects unsafe links and unknown actions without reading prose", () => {
		expect(describeConversationActivity(activity({
			detail: { action: "session.spawned", href: "javascript:alert(1)" },
		}))?.href).toBeUndefined();
		expect(describeConversationActivity(activity({
			summary: "Created a pull request",
			detail: { action: "custom.unlisted" },
		}))?.label).toBe("ao action");
		expect(describeConversationActivity(activity({
			activityKind: "command",
			summary: "ao spawn reviewer",
			detail: { command: "ao spawn reviewer --harness codex" },
		}))).toBeUndefined();
		expect(describeConversationActivity(activity({
			activityKind: "mcp_tool",
			summary: "create_pull_request",
			detail: { toolName: "create_pull_request", result: "https://github.com/acme/repo/pull/1" },
		}))).toBeUndefined();
	});

	it("keeps the same operation identity when the revision changes", () => {
		const first = describeConversationActivity(activity({
			revision: 1,
			detail: { action: "pull_request.claimed", operationId: "claim-1", href: "https://github.com/acme/repo/pull/7" },
		}));
		const replay = describeConversationActivity(activity({
			revision: 4,
			status: "failed",
			detail: { action: "pull_request.claimed", operationId: "claim-1", href: "https://github.com/acme/repo/pull/7", error: "taken" },
		}));
		expect(replay?.operationId).toBe(first?.operationId);
		expect(replay?.state).toBe("failed");
	});

	it("shows a readable switch failure for legacy activity codes", () => {
		const switched = activity({
			status: "failed",
			detail: { action: "session.agent_switched", error: "target_binary_missing" },
		});
		expect(actionDetails(switched).notes).toContain("Agent switch failed");
		expect(actionDetails(activity({
			status: "failed",
			detail: { action: "session.agent_switched", error: "future_switch_failure" },
		})).notes).toContain("Agent switch failed");
		expect(actionDetails(activity({
			status: "failed",
			detail: { action: "pull_request.claimed", error: "Claim failed because the PR is closed" },
		})).notes).toContain("Claim failed because the PR is closed");
	});

	it("lists mixed actions instead of a generic performed count", () => {
		const summary = summarizeAOActions([
			activity({ detail: { action: "session.spawned" } }),
			activity({ id: "activity-2", detail: { action: "session.agent_switched" } }),
		]);
		expect(summary).toBe("Spawned an agent · Switched the agent");
	});

	it("keeps a repeated action as one counted part inside a mixed group", () => {
		const summary = summarizeAOActions([
			activity({ detail: { action: "session.spawned" } }),
			activity({ id: "activity-2", detail: { action: "session.spawned" } }),
			activity({ id: "activity-3", detail: { action: "session.agent_switched" } }),
		]);
		expect(summary).toBe("Spawned 2 agents · Switched the agent");
	});

	it("omits Open session when an action targets the same session it was recorded on", () => {
		const selfRename = describeConversationActivity(activity({
			detail: {
				action: "session.renamed",
				sourceSessionId: "mer-1",
				targetSessionId: "mer-1",
				href: "ao://sessions/mer/mer-1",
			},
		}));
		expect(selfRename?.href).toBeUndefined();
		expect(selfRename?.linkLabelKey).toBeUndefined();

		const otherRename = describeConversationActivity(activity({
			detail: {
				action: "session.renamed",
				sourceSessionId: "parent",
				targetSessionId: "mer-1",
				href: "ao://sessions/mer/mer-1",
			},
		}));
		expect(otherRename?.href).toBe("ao://sessions/mer/mer-1");
		expect(otherRename?.linkLabelKey).toBe("chat.action.openSession");

		// PR links on the same session stay intact.
		const selfClaim = describeConversationActivity(activity({
			detail: {
				action: "pull_request.claimed",
				sourceSessionId: "mer-1",
				targetSessionId: "mer-1",
				href: "https://github.com/acme/repo/pull/7",
			},
		}));
		expect(selfClaim?.href).toBe("https://github.com/acme/repo/pull/7");
		expect(selfClaim?.linkLabelKey).toBe("chat.action.openPullRequest");
	});

	it("identifies only legacy self-linked turn-less session.renamed actions as standalone human renames", () => {
		expect(isStandaloneSessionRename(activity({
			detail: {
				action: "session.renamed",
				sourceSessionId: "mer-1",
				targetSessionId: "mer-1",
				href: "ao://sessions/mer/mer-1",
			},
		}))).toBe(true);
		// Turn-scoped renames stay visible.
		expect(isStandaloneSessionRename(activity({
			turnId: "turn-1",
			detail: {
				action: "session.renamed",
				sourceSessionId: "mer-1",
				targetSessionId: "mer-1",
				href: "ao://sessions/mer/mer-1",
			},
		}))).toBe(false);
		// New turn-less agent self-renames omit href and stay visible.
		expect(isStandaloneSessionRename(activity({
			detail: {
				action: "session.renamed",
				sourceSessionId: "mer-1",
				targetSessionId: "mer-1",
			},
		}))).toBe(false);
		// New turn-less parent renames target a different session and stay visible.
		expect(isStandaloneSessionRename(activity({
			detail: {
				action: "session.renamed",
				sourceSessionId: "parent",
				targetSessionId: "mer-1",
				href: "ao://sessions/mer/mer-1",
			},
		}))).toBe(false);
		expect(isStandaloneSessionRename(activity({ detail: { action: "session.agent_switched" } }))).toBe(false);
	});

	it("batches AO actions with ordinary tool calls and keeps boundaries", () => {
		expect(isOrdinaryActivity(activity({ detail: { action: "session.renamed" } }))).toBe(true);
		expect(isOrdinaryActivity(activity({ activityKind: "command", detail: { command: "rg foo" } }))).toBe(true);
		expect(isOrdinaryActivity(activity({ activityKind: "approval", status: "pending" }))).toBe(false);
		expect(isOrdinaryActivity(activity({ activityKind: "system", detail: { event: "compaction" } }))).toBe(false);
		expect(isOrdinaryActivity(activity({ activityKind: "error", status: "failed" }))).toBe(false);
		expect(isOrdinaryActivity({ kind: "message", id: "m", sequence: 1, revision: 1, role: "assistant", origin: "provider", text: "hi", streaming: false, createdAt: "" })).toBe(false);
	});
});

describe("mergeFailedSpawns", () => {
	const reason = "The default account is signed out or now holds another login, and no other account is signed in.";
	const spawnCall = (id: string, sequence: number, status: ConversationActivity["status"] = "failed"): ConversationActivity => activity({
		id, sequence, activityKind: "command", status, summary: "ao spawn --name 'snapshot'",
		detail: { command: "ao spawn --project market-place --name 'snapshot'", exitCode: status === "failed" ? 1 : 0 },
	});
	const record = (id: string, sequence: number, status: ConversationActivity["status"] = "failed"): ConversationActivity => activity({
		id, sequence, status, summary: "Spawned an agent",
		detail: { action: "session.spawned", operationId: `failed:${id}`, ...(status === "failed" ? { error: reason } : { targetSessionId: "s-2" }) },
	});

	it("folds a failed spawn record into its failed call, which carries the reason and counts as failed", () => {
		const merged = mergeFailedSpawns([spawnCall("c1", 1), record("r1", 3)]);
		expect(merged.map((each) => each.id)).toEqual(["c1"]);
		expect(merged[0]!.detail).toMatchObject({ error: reason, exitCode: undefined });
		expect(isSpawnFailure(merged[0]!)).toBe(true);
	});

	it("pairs each record with the failed call before it, whatever order the records come in", () => {
		const merged = mergeFailedSpawns([spawnCall("c1", 1), spawnCall("c2", 10), record("r2", 11), record("r1", 2)]);
		expect(merged.map((each) => each.id)).toEqual(["c1", "c2"]);
		expect(merged.every(isSpawnFailure)).toBe(true);
	});

	it("gives two failed spawns their own reasons when a record lands nearer the next call", () => {
		const failed = (id: string, sequence: number, error: string) => ({ ...record(id, sequence), detail: { action: "session.spawned", operationId: `failed:${id}`, error } });
		const merged = mergeFailedSpawns([spawnCall("c1", 1), failed("r1", 7, "first reason"), spawnCall("c2", 10), failed("r2", 11, "second reason")]);
		expect(merged.map((each) => [each.id, each.detail?.error])).toEqual([["c1", "first reason"], ["c2", "second reason"]]);
	});

	it("keeps the call's own error when the record gives no reason", () => {
		const call = { ...spawnCall("c1", 1), detail: { command: "ao spawn --name 'snapshot'", exitCode: 1, error: "spawn: no account" } };
		const bare = { ...record("r1", 2), detail: { action: "session.spawned", operationId: "failed:r1" } };
		const merged = mergeFailedSpawns([call, bare]);
		expect(merged.map((each) => each.id)).toEqual(["c1"]);
		expect(merged[0]!.detail).toMatchObject({ error: "spawn: no account", exitCode: undefined });
		expect(isSpawnFailure(merged[0]!)).toBe(true);
	});

	it("takes a failed command for a spawn only when it runs `ao spawn`", () => {
		const search = { ...spawnCall("c1", 1), summary: "grep -rn 'ao spawn' docs/", detail: { command: "grep -rn 'ao spawn' docs/", exitCode: 1 } };
		expect(isFailedSpawn(search)).toBe(false);
		const activities = [search, record("r1", 2)];
		expect(mergeFailedSpawns(activities)).toBe(activities);
	});

	it("leaves a record with no failed call beside it, and every successful spawn", () => {
		const lone = [record("r1", 3)];
		expect(mergeFailedSpawns(lone)).toBe(lone);
		const succeeded = [spawnCall("c1", 1, "completed"), record("r1", 2, "completed")];
		expect(mergeFailedSpawns(succeeded)).toBe(succeeded);
		expect(mergeFailedSpawns([spawnCall("c1", 1, "completed"), record("r1", 2)]).map((each) => each.id)).toEqual(["c1", "r1"]);
	});
});

describe("dropRepeatedTerminations", () => {
	const kill = (command: string): ConversationActivity => activity({ id: "c1", activityKind: "command", summary: command, detail: { command, exitCode: 0 } });
	const record = (target: string, status: ConversationActivity["status"] = "completed"): ConversationActivity => activity({
		id: `r-${target}`, sequence: 2, status, summary: "Terminated an agent",
		detail: { action: "session.terminated", operationId: `${target}:generation:0`, targetSessionId: target },
	});

	it("drops the record of a kill the turn's own call made", () => {
		const items = [kill("ao session kill market-place-7 2>&1 | tail -2; sleep 5; ao session get standalone-2"), record("market-place-7")];
		expect(dropRepeatedTerminations(items).map((each) => each.id)).toEqual(["c1"]);
		expect(dropRepeatedTerminations([kill("bash -lc 'ao session kill s-1'"), record("s-1")]).map((each) => each.id)).toEqual(["c1"]);
	});

	it("keeps a failed record, one for another session, and one beside a mere mention", () => {
		const failed = [kill("ao session kill s-1"), record("s-1", "failed")];
		expect(dropRepeatedTerminations(failed)).toBe(failed);
		const other = [kill("ao session kill s-1"), record("s-2")];
		expect(dropRepeatedTerminations(other)).toBe(other);
		const mention = [kill("grep -rn 'ao session kill s-1' docs/"), record("s-1")];
		expect(dropRepeatedTerminations(mention)).toBe(mention);
	});

	it("keeps the record beside a kill call that failed, was cancelled or was recovered", () => {
		for (const status of ["failed", "cancelled", "recovered"] as const) {
			const items = [{ ...kill("ao session kill s-1 | grep never-matches"), status }, record("s-1")];
			expect(dropRepeatedTerminations(items)).toBe(items);
		}
	});

	it("keeps the record beside a help request or a function that never runs", () => {
		const help = [kill("ao session kill s-1 --help"), record("s-1")];
		expect(dropRepeatedTerminations(help)).toBe(help);
		const unused = [kill("function cleanup() { ao session kill s-1; }; printf ready"), record("s-1")];
		expect(dropRepeatedTerminations(unused)).toBe(unused);
		// `/bin/echo` runs the program, not the `echo` function that kills.
		const program = [kill("echo() { ao session kill s-1; }; /bin/echo ready"), record("s-1")];
		expect(dropRepeatedTerminations(program)).toBe(program);
		const called = [kill("cleanup() { echo bye; }; cleanup; ao session kill s-1"), record("s-1")];
		expect(dropRepeatedTerminations(called).map((each) => each.id)).toEqual(["c1"]);
	});

	it("keeps the record when the call's row names another program, not the kill", () => {
		for (const [command, label] of [
			["cleanup() { ao session kill s-1; }; cleanup", "Ran cleanup"],
			["function stop {\n  ao session kill s-1\n}\nstop", "Ran stop"],
			["printf '' | ao session kill s-1", "Ran printf"],
		] as const) {
			const items = [kill(command), record("s-1")];
			expect(dropRepeatedTerminations(items)).toBe(items);
			const step = activityCommandStep(items[0]!);
			expect(`${step.done} ${step.target}`).toBe(label);
		}
	});

	it("reads the command as its row does, from the wrapped original", () => {
		const wrapped = activity({ id: "c1", activityKind: "command", summary: "Stop the audit", detail: { rawCommand: "/bin/zsh -lc 'ao session kill s-1'", exitCode: 0 } });
		expect(dropRepeatedTerminations([wrapped, record("s-1")]).map((each) => each.id)).toEqual(["c1"]);
	});

	it("matches a record against the call in another part of the same turn", () => {
		const record1 = record("s-1");
		expect(dropRepeatedTerminations([record1], [kill("ao session kill s-1"), record1])).toEqual([]);
	});
});
