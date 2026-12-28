import { describe, expect, it, vi } from "vitest";
import { CloudCpError, createCloudCpClient } from "./cloud-cp";
import { cloudReasoningEffort, MOVE_CANCELLED, MOVE_EXPORT_BUDGET_MS, MOVE_EXPORT_TIMED_OUT, MOVE_IN_PROGRESS, MoveError, moveLeftSessionAsItWas, moveSession, moveSessionHere, TRANSCRIPT_NOT_CAPTURED, type MoveCloudRequest, type MoveDeps, type MoveHereDeps, type MoveNewProject } from "./move-session";

type Reply = { data?: unknown; error?: unknown; response?: { status: number } };

// fakeDaemon answers requests by route and records each call in order.
function fakeDaemon(replies: Record<string, Reply>, calls: string[]) {
	const answer = vi.fn(async (route: string, init?: { body?: unknown }) => {
		calls.push(route);
		const reply = replies[route];
		if (!reply) throw new Error(`unexpected ${route}`);
		return { ...reply, request: init };
	});
	return { POST: answer, GET: answer, DELETE: answer } as unknown as MoveDeps["source"];
}

const exported = {
	manifest: { branch: "feat/move", tip: "abc", wip: true, harness: "claude-code", model: "opus", effort: "high", displayName: "Fix login" },
	handoffNote: "<ao-handoff-request>…</ao-handoff-request>",
	changes: 3,
};
const ok = (data: unknown = {}): Reply => ({ data });
// A daemon refusal; the move routes answer one with 409 unless status says otherwise.
const fail = (code: string, message = code, status = 409): Reply => ({ error: { code, message }, response: { status } });
const target = { orgId: "org-1", projectId: "proj-1", harness: "claude-code" };
const cloud = (
	impl: () => Promise<unknown> = async () => ({ session: { id: "cloud-9" } }),
	createProject: () => Promise<unknown> = async () => ({ project: { id: "cloud-new" } }),
	createGitHubProject: () => Promise<unknown> = async () => ({ project: { id: "cloud-app" } }),
	listProjects: (orgId: string, query?: { cursor?: string }) => Promise<unknown> = async () => ({ items: [], page: { hasMore: false } }),
) =>
	({ createSession: vi.fn(impl), createProject: vi.fn(createProject), createGitHubProject: vi.fn(createGitHubProject), listProjects: vi.fn(listProjects) }) as unknown as MoveDeps["cloud"] &
		Record<"createSession" | "createProject" | "createGitHubProject" | "listProjects", ReturnType<typeof vi.fn>>;

describe("moveSession", () => {
	it("stops, pushes, starts the Cloud session on the branch, then marks the source moved", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, calls);
		const cp = cloud();
		const steps: string[] = [];
		const result = await moveSession({ sessionId: "app-1", moveId: "m-2", target }, { source, cloud: cp, onStep: (step) => steps.push(step) });
		expect(result).toEqual({ projectId: "proj-1", sessionId: "cloud-9", conversation: "note" });
		expect(calls).toEqual([
			"/api/v1/sessions/{sessionId}/exit-agent",
			"/api/v1/sessions/{sessionId}/move/export",
			"/api/v1/sessions/{sessionId}/move/complete",
		]);
		expect(steps).toEqual(["stop", "export", "import", "complete"]);
		expect(cp.createSession).toHaveBeenCalledWith("org-1", {
			projectId: "proj-1", kind: "worker", harness: "claude-code", displayName: "Fix login",
			prompt: exported.handoffNote, branch: "feat/move", interfaceMode: "tui", model: "opus", reasoningEffort: "high",
		}, { idempotencyKey: "m-2" });
		const completeBody = (source.POST as ReturnType<typeof vi.fn>).mock.calls[2][1].body;
		expect(completeBody).toEqual({ moveId: "m-2", orgId: "org-1", sessionId: "cloud-9" });
	});

	it("caps the carried-over name at 100 code units without splitting an emoji", async () => {
		const moveNamed = async (displayName: string) => {
			const source = fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": ok(),
				"/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, manifest: { ...exported.manifest, displayName } }),
				"/api/v1/sessions/{sessionId}/move/complete": ok(),
			}, []);
			const cp = cloud();
			await moveSession({ sessionId: "app-1", moveId: "m-name", target }, { source, cloud: cp });
			return cp.createSession.mock.calls[0][1].displayName;
		};
		expect(await moveNamed(`${"a".repeat(99)}😀 done`)).toBe("a".repeat(99));
		expect(await moveNamed(`${"a".repeat(98)}😀 done`)).toBe(`${"a".repeat(98)}😀`);
	});

	it("keeps a session in Chat in Chat, with its approval mode, when Cloud runs its agent in Chat; otherwise in the terminal, and says so", async () => {
		const chatExport = { ...exported, manifest: { ...exported.manifest, mode: "chat", permissions: "accept-edits" } };
		const run = async (chat: boolean) => {
			const source = fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": ok(),
				"/api/v1/sessions/{sessionId}/move/export": ok(chatExport),
				"/api/v1/sessions/{sessionId}/move/complete": ok(),
			}, []);
			const cp = cloud();
			const result = await moveSession({ sessionId: "app-1", moveId: "m-chat", target: { ...target, chat } }, { source, cloud: cp });
			return { request: cp.createSession.mock.calls[0][1], result };
		};
		const inChat = await run(true);
		expect(inChat.request).toMatchObject({ interfaceMode: "chat", approvalMode: "accept-edits" });
		expect(inChat.result.warnings ?? []).toEqual([]);
		const inTerminal = await run(false);
		expect(inTerminal.request).toMatchObject({ interfaceMode: "tui", approvalMode: "accept-edits" });
		expect(inTerminal.result.warnings).toEqual([{ kind: "interface", reason: "claude-code" }]);
	});

	describe("a session of several repositories", () => {
		const repositories = [
			{ repoKey: "github.com/acme/web", url: "https://github.com/acme/web", directory: "web", main: true, tip: "a".repeat(40), wip: true },
			{ repoKey: "github.com/other/api", url: "https://github.com/other/api", directory: "api", tip: "b".repeat(40) },
		];
		const severalExport = ok({ ...exported, manifest: { ...exported.manifest, repositories } });
		const input = { sessionId: "app-1", moveId: "m-several", target, repositories: true };
		const daemonAnswers = (moved: Reply = severalExport) => ({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": moved,
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
		});
		const complete = "/api/v1/sessions/{sessionId}/move/complete";
		const resume = "/api/v1/sessions/{sessionId}/resume-agent";
		const placing = (...states: unknown[]) => {
			const getSessionStart = vi.fn(async () => {
				const next = states.length > 1 ? states.shift() : states[0];
				if (next instanceof Error) throw next;
				return next;
			});
			const deleteSession = vi.fn(async () => ({}));
			return Object.assign(cloud(), { getSessionStart, deleteSession });
		};
		const wait = async () => undefined;

		it("starts in Cloud with every repository, and is archived here only once all are in place", async () => {
			const calls: string[] = [];
			const cp = placing({ state: "starting" }, new CloudCpError("bad gateway", { status: 502 }), { state: "placed" });
			cp.getSessionStart.mockImplementation(((start) => async () => {
				expect(calls).not.toContain(complete);
				return start();
			})(cp.getSessionStart.getMockImplementation()!));
			const source = fakeDaemon(daemonAnswers(), calls);
			const result = await moveSession(input, { source, cloud: cp, wait });
			expect(result).toMatchObject({ sessionId: "cloud-9" });
			expect((source.POST as ReturnType<typeof vi.fn>).mock.calls[1][1].body).toEqual({ moveId: "m-several", repositories: true });
			expect(cp.createSession.mock.calls[0][1].repositories).toEqual([
				{ url: "https://github.com/acme/web", commit: "a".repeat(40) },
				{ url: "https://github.com/other/api", commit: "b".repeat(40) },
			]);
			expect(cp.getSessionStart).toHaveBeenCalledTimes(3);
			expect(calls.at(-1)).toBe(complete);
		});

		it("drops the Cloud session and resumes the agent here when Cloud cannot place one of them", async () => {
			const calls: string[] = [];
			const cp = placing({ state: "failed", error: { code: "repository_checkout_failed", message: "Orchestrator couldn't bring the work in other/api to this session." } });
			const state = {};
			const uploadArtifacts = vi.fn(async (importId: string) => ({ importId, left: [] }));
			const error = await moveSession(input, { source: fakeDaemon(daemonAnswers(), calls), cloud: cp, wait, cloudRequest: state, uploadArtifacts }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "import", code: "repository_checkout_failed", rolledBack: true, message: expect.stringContaining("other/api"), pushed: { wip: true, several: true } });
			expect(cp.deleteSession).toHaveBeenCalledWith("org-1", "cloud-9");
			expect(calls.at(-1)).toBe(resume);
			expect(calls).not.toContain(complete);
			const again = placing({ state: "placed" });
			await moveSession(input, { source: fakeDaemon(daemonAnswers(), []), cloud: again, wait, cloudRequest: state, uploadArtifacts });
			expect(again.createSession.mock.calls[0][2].idempotencyKey).not.toBe(cp.createSession.mock.calls[0][2].idempotencyKey);
			const [used, fresh] = uploadArtifacts.mock.calls.map(([id]) => id);
			expect(fresh).not.toBe(used);
			expect(again.createSession.mock.calls[0][1]).toMatchObject({ artifactImportId: fresh });
		});

		it("keeps both copies, neither running twice, while Cloud has not said that all are in place", async () => {
			const calls: string[] = [];
			const cp = placing({ state: "starting" });
			let clock = 0;
			const error = await moveSession(input, { source: fakeDaemon(daemonAnswers(), calls), cloud: cp, wait: async (ms) => { clock += ms; }, now: () => clock }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "import", rolledBack: false });
			const [, , options] = cp.getSessionStart.mock.calls[0] as unknown as [string, string, { signal: AbortSignal }];
			expect(options.signal).toBeInstanceOf(AbortSignal);
			expect(cp.deleteSession).not.toHaveBeenCalled();
			expect(calls).not.toContain(complete);
			expect(calls).not.toContain(resume);
		});

		it.each([
			["leaves them out", ok(exported)],
			["does not say where one is", ok({ ...exported, manifest: { ...exported.manifest, repositories: [repositories[0], { ...repositories[1], tip: undefined }] } })],
		])("starts nothing in Cloud when the export %s", async (_, answer) => {
			const calls: string[] = [];
			const cp = placing({ state: "placed" });
			const error = await moveSession(input, { source: fakeDaemon(daemonAnswers(answer), calls), cloud: cp, wait }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "export", rolledBack: true });
			expect(cp.createSession).not.toHaveBeenCalled();
			expect(calls.at(-1)).toBe(resume);
		});

		it("moves only into an existing Cloud project that has exactly the same repositories", async () => {
			const exists = async () => {
				throw new CloudCpError("exists", { status: 409, code: "project_repository_exists" });
			};
			const createProject: MoveNewProject = {
				kind: "github", repositoryKey: "github.com/acme/web", workspaceKeys: repositories.map((repo) => repo.repoKey), request: { githubRepositoryId: "1", displayName: "shop" },
			};
			const web = { id: "web-only", repositoryUrl: "https://github.com/acme/web", config: {} };
			const both = { id: "both", repositoryUrl: "https://github.com/other/api", config: { repos: [{ url: "https://github.com/Acme/web.git" }] } };
			const run = async (items: unknown[]) => {
				const cp = Object.assign(placing({ state: "placed" }), cloud(undefined, exists, exists, async () => ({ items, page: { hasMore: false } })));
				const outcome = await moveSession({ ...input, target: { ...target, projectId: "" }, createProject }, { source: fakeDaemon(daemonAnswers(), []), cloud: cp, wait }).catch((e: unknown) => e);
				return { cp, outcome };
			};
			expect((await run([web, both])).outcome).toMatchObject({ projectId: "both" });
			const refused = await run([web]);
			expect(refused.outcome).toMatchObject({ step: "project", rolledBack: true });
			expect(refused.cp.createSession).not.toHaveBeenCalled();
		});
	});

	describe("when Orchestrator Cloud has no project for the repository", () => {
		const appProject: MoveNewProject = { kind: "github", repositoryKey: "github.com/acme/app", request: { githubRepositoryId: "1333499888", displayName: "app" } };
		const tokenRequest = { displayName: "app", repositoryUrl: "https://github.com/acme/app", defaultBranch: "main" };
		const newProject: MoveNewProject = { kind: "token", repositoryKey: "github.com/acme/app", request: tokenRequest };
		const noProject = { ...target, projectId: "" };
		const moving = () => fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, []);

		it("connects a repository the GitHub App grants through the App, with no GitHub token", async () => {
			const cp = cloud();
			const steps: string[] = [];
			const onProjectCreated = vi.fn();
			const result = await moveSession(
				{ sessionId: "app-1", moveId: "m-2", target: noProject, createProject: appProject },
				{ source: moving(), cloud: cp, onStep: (step) => steps.push(step), onProjectCreated },
			);
			expect(steps).toEqual(["project", "stop", "export", "import", "complete"]);
			expect(cp.createGitHubProject).toHaveBeenCalledWith("org-1", appProject.request, { idempotencyKey: "m-2-github-project" });
			expect(cp.createProject).not.toHaveBeenCalled();
			expect(onProjectCreated).toHaveBeenCalledWith("cloud-app");
			expect(cp.createSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-app" });
			expect(result).toMatchObject({ projectId: "cloud-app", sessionId: "cloud-9" });
		});

		it("moves into the organization's existing project for the repository when Cloud answers it already has one", async () => {
			const exists = async () => {
				throw new CloudCpError("You already have a project for this repository in this workspace.", { status: 409, code: "project_repository_exists" });
			};
			// The project is on the second page, which this computer had not listed.
			const pages = async (_orgId: string, query?: { cursor?: string }) =>
				query?.cursor === "p2"
					? { items: [{ id: "cloud-old", repositoryUrl: "https://github.com/Acme/App.git" }], page: { hasMore: false } }
					: { items: [{ id: "other", repositoryUrl: "https://github.com/acme/other" }], page: { hasMore: true, nextCursor: "p2" } };
			for (const create of [appProject, newProject]) {
				const cp = cloud(undefined, exists, exists, pages);
				const onProjectCreated = vi.fn();
				const result = await moveSession({ sessionId: "app-1", moveId: "m-3", target: noProject, createProject: create }, { source: moving(), cloud: cp, onProjectCreated });
				expect(cp.listProjects).toHaveBeenCalledTimes(2);
				expect(onProjectCreated).toHaveBeenCalledWith("cloud-old");
				expect(cp.createSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-old" });
				expect(result).toMatchObject({ projectId: "cloud-old" });
			}
		});

		it("leaves the session here as it was when the existing project cannot be found", async () => {
			const calls: string[] = [];
			const exists = async () => {
				throw new CloudCpError("You already have a project for this repository in this workspace.", { status: 409, code: "project_repository_exists" });
			};
			const cp = cloud(undefined, exists, exists);
			const error = await moveSession({ sessionId: "app-1", target: noProject, createProject: appProject }, { source: fakeDaemon({}, calls), cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "project", code: "project_repository_exists", rolledBack: true });
			expect(calls).toEqual([]);
			expect(cp.createSession).not.toHaveBeenCalled();
		});

		it("creates it before stopping the agent, then starts the session in it", async () => {
			const calls: string[] = [];
			const source = fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": ok(),
				"/api/v1/sessions/{sessionId}/move/export": ok(exported),
				"/api/v1/sessions/{sessionId}/move/complete": ok(),
			}, calls);
			const cp = cloud();
			const steps: string[] = [];
			const onProjectCreated = vi.fn();
			const result = await moveSession(
				{ sessionId: "app-1", moveId: "m-2", target: noProject, createProject: newProject },
				{ source, cloud: cp, onStep: (step) => steps.push(step), onProjectCreated },
			);
			expect(steps).toEqual(["project", "stop", "export", "import", "complete"]);
			expect(cp.createProject).toHaveBeenCalledWith("org-1", tokenRequest, { idempotencyKey: "m-2-project" });
			expect(cp.createGitHubProject).not.toHaveBeenCalled();
			expect(onProjectCreated).toHaveBeenCalledWith("cloud-new");
			expect(cp.createSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-new" });
			expect(result).toMatchObject({ projectId: "cloud-new", sessionId: "cloud-9" });
		});

		it("leaves the session here as it was when Cloud refuses the project", async () => {
			const calls: string[] = [];
			const source = fakeDaemon({}, calls);
			const cp = cloud(undefined, async () => { throw new CloudCpError("The GitHub App cannot reach acme/app.", { status: 422, code: "repository_unavailable" }); });
			const error = await moveSession({ sessionId: "app-1", target: noProject, createProject: newProject }, { source, cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "project", code: "repository_unavailable", rolledBack: true, pushed: undefined, message: "The GitHub App cannot reach acme/app." });
			expect(calls).toEqual([]);
			expect(cp.createSession).not.toHaveBeenCalled();
		});
	});

	it("continues when the agent had already exited", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": fail("AGENT_EXITED"),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, calls);
		await expect(moveSession({ sessionId: "app-1", target }, { source, cloud: cloud() })).resolves.toMatchObject({ sessionId: "cloud-9" });
	});

	it("resumes the source agent when the push fails", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": fail("MOVE_REMOTE_AHEAD", "Origin's branch has commits this machine does not."),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
		}, calls);
		const cp = cloud();
		const error = await moveSession({ sessionId: "app-1", target }, { source, cloud: cp }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MoveError);
		expect(error).toMatchObject({ step: "export", code: "MOVE_REMOTE_AHEAD", rolledBack: true, pushed: undefined });
		expect(calls.at(-1)).toBe("/api/v1/sessions/{sessionId}/resume-agent");
		expect(cp.createSession).not.toHaveBeenCalled();
	});

	it("resumes the source agent when AO Cloud refuses the session", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
		}, calls);
		const cp = cloud(async () => { throw new CloudCpError("Another session holds feat/move.", { status: 409, code: "branch_in_use" }); });
		const error = await moveSession({ sessionId: "app-1", target }, { source, cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({
			step: "import", rolledBack: true, message: "Another session holds feat/move.",
			pushed: { branch: "feat/move", tip: "abc", wip: true },
		});
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/move/complete");
	});

	it("resumes the source agent when Cloud refuses the session for the organization's plan", async () => {
		for (const [status, code] of [[402, "PLAN_REQUIRED"], [409, "WORKER_SLOTS_FULL"], [429, "WEEKLY_LIMIT_REACHED"]] as const) {
			const calls: string[] = [];
			const source = fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": ok(),
				"/api/v1/sessions/{sessionId}/move/export": ok(exported),
				"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			}, calls);
			const cp = cloud(async () => { throw new CloudCpError("Choose a plan to use AO Cloud.", { status, code }); });
			const error = await moveSession({ sessionId: "app-1", target }, { source, cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "import", code, rolledBack: true });
			// Refused outright, so asked once, and the agent here runs again.
			expect(cp.createSession).toHaveBeenCalledTimes(1);
			expect(calls.at(-1)).toBe("/api/v1/sessions/{sessionId}/resume-agent");
			expect(calls).not.toContain("/api/v1/sessions/{sessionId}/move/complete");
		}
	});

	it("asks Cloud again under the same key when a create's answer is lost", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, calls);
		const cp = cloud();
		cp.createSession.mockRejectedValueOnce(new CloudCpError("Bad gateway", { status: 502 }));
		await expect(moveSession({ sessionId: "app-1", moveId: "m-4", target }, { source, cloud: cp })).resolves.toMatchObject({ sessionId: "cloud-9" });
		const [first, second] = cp.createSession.mock.calls;
		expect(second).toEqual(first);
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
	});

	it("keeps the agent here stopped when a refusal follows a lost answer, also on Try again", async () => {
		const calls: string[] = [];
		const replies = {
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		};
		const cloudRequest: MoveDeps["cloudRequest"] = {};
		const expired = new CloudCpError("Sign in again.", { status: 401, code: "unauthorized" });
		const cp = cloud();
		// The first create may have reached Cloud; the retry is refused because the sign-in expired.
		cp.createSession.mockRejectedValueOnce(new Error("network error")).mockRejectedValueOnce(expired);
		await expect(moveSession({ sessionId: "app-1", moveId: "m-6", target }, { source: fakeDaemon(replies, calls), cloud: cp, cloudRequest }))
			.rejects.toMatchObject({ step: "import", rolledBack: false, message: expect.stringContaining("Sign in again.") });
		// Try again is refused too, and still does not resume the agent.
		cp.createSession.mockRejectedValueOnce(expired);
		await expect(moveSession({ sessionId: "app-1", moveId: "m-6", target }, { source: fakeDaemon(replies, calls), cloud: cp, cloudRequest }))
			.rejects.toMatchObject({ rolledBack: false });
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
		// Once Cloud answers, the move finishes in the session the first create made.
		await expect(moveSession({ sessionId: "app-1", moveId: "m-6", target }, { source: fakeDaemon(replies, calls), cloud: cp, cloudRequest }))
			.resolves.toMatchObject({ sessionId: "cloud-9" });
	});

	it("asks Cloud for an unanswered create's session on Try again before exporting again", async () => {
		const cloudRequest: MoveDeps["cloudRequest"] = {};
		const cp = cloud(async () => { throw new Error("network error"); });
		const first: string[] = [];
		await expect(moveSession({ sessionId: "app-1", moveId: "m-7", target }, {
			source: fakeDaemon({ "/api/v1/sessions/{sessionId}/exit-agent": ok(), "/api/v1/sessions/{sessionId}/move/export": ok(exported) }, first),
			cloud: cp,
			cloudRequest,
		})).rejects.toMatchObject({ rolledBack: false });
		// The Cloud session has since pushed to the branch, so a new export would be refused.
		const retry: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/move/export": fail("MOVE_REMOTE_AHEAD", "Origin's branch has commits this machine does not."),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, retry);
		cp.createSession.mockImplementation(async () => ({ session: { id: "cloud-9" } }));
		const steps: string[] = [];
		await expect(moveSession({ sessionId: "app-1", moveId: "m-7", target }, { source, cloud: cp, cloudRequest, onStep: (step) => steps.push(step) }))
			.resolves.toMatchObject({ sessionId: "cloud-9" });
		expect(retry).toEqual(["/api/v1/sessions/{sessionId}/move/complete"]);
		expect(steps).toEqual(["import", "complete"]);
		expect(cp.createSession.mock.calls.at(-1)).toEqual(cp.createSession.mock.calls[0]);
	});

	it("never resumes the agent here while a create of the move is unsettled", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": fail("MOVE_REMOTE_AHEAD", "Origin's branch has commits this machine does not."),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
		}, calls);
		const error = await moveSession({ sessionId: "app-1", moveId: "m-8", target }, { source, cloud: cloud(), cloudRequest: { createUnsettled: true } }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", rolledBack: false, message: expect.stringContaining("An earlier attempt may already have started the session") });
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
	});

	it("leaves recording the move to the retry queue when this computer does not answer", async () => {
		// No reply for move/complete: the daemon client throws, as it does when the request gets no answer.
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
		}, []);
		const result = await moveSession({ sessionId: "app-1", moveId: "m-5", target }, { source, cloud: cloud() });
		expect(result).toMatchObject({ sessionId: "cloud-9", completeError: "unexpected /api/v1/sessions/{sessionId}/move/complete" });
	});

	it("resends the first Cloud request under the same key when a retry's export differs", async () => {
		const calls: string[] = [];
		const replies = {
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		};
		const cloudRequest: MoveDeps["cloudRequest"] = {};
		// The first creates reached AO Cloud, but their answers were lost.
		const cp = cloud(async () => { throw new Error("network error"); });
		await expect(moveSession({ sessionId: "app-1", moveId: "m-3", target }, { source: fakeDaemon(replies, calls), cloud: cp, cloudRequest }))
			.rejects.toMatchObject({ step: "import", rolledBack: false, message: expect.stringContaining("Orchestrator Cloud did not answer") });
		// The session may run in Cloud, so the agent here stays stopped.
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
		replies["/api/v1/sessions/{sessionId}/move/export"] = ok({ ...exported, handoffNote: "a later note", manifest: { ...exported.manifest, wip: false } });
		cp.createSession.mockImplementation(async () => ({ session: { id: "cloud-9" } }));
		await expect(moveSession({ sessionId: "app-1", moveId: "m-3", target }, { source: fakeDaemon(replies, calls), cloud: cp, cloudRequest }))
			.resolves.toMatchObject({ sessionId: "cloud-9" });
		const [first, second] = cp.createSession.mock.calls;
		expect(second).toEqual(first);
		expect(second[1]).toMatchObject({ prompt: exported.handoffNote });
		expect(second[2]).toEqual({ idempotencyKey: "m-3" });
	});

	it("keeps the session's approval mode in Orchestrator Cloud", async () => {
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, manifest: { ...exported.manifest, permissions: "bypass-permissions" } }),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, []);
		const cp = cloud();
		await moveSession({ sessionId: "app-1", moveId: "m-2", target }, { source, cloud: cp });
		expect(cp.createSession.mock.calls[0][1]).toMatchObject({ approvalMode: "bypass-permissions" });
		// Another agent's modes are its own, and an unknown one is left to Cloud.
		const other = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, manifest: { ...exported.manifest, permissions: "yolo" } }),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, []);
		await moveSession({ sessionId: "app-1", moveId: "m-3", target }, { source: other, cloud: cp });
		expect(cp.createSession.mock.calls[1][1]).not.toHaveProperty("approvalMode");
	});

	it("exports under the same move id on Try again after the export got no answer", async () => {
		const calls: string[] = [];
		const replies: Record<string, Reply> = {
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		};
		const source = fakeDaemon(replies, calls);
		const cp = cloud();
		await expect(moveSession({ sessionId: "app-1", moveId: "m-4", target }, { source, cloud: cp })).rejects.toMatchObject({ step: "export", followUp: "unknown" });
		replies["/api/v1/sessions/{sessionId}/move/export"] = ok(exported);
		await moveSession({ sessionId: "app-1", moveId: "m-4", target }, { source, cloud: cp });
		const exports = (source.POST as ReturnType<typeof vi.fn>).mock.calls.filter((call) => call[0] === "/api/v1/sessions/{sessionId}/move/export");
		expect(exports.map((call) => (call[1] as { body: { moveId: string } }).body.moveId)).toEqual(["m-4", "m-4"]);
		expect(cp.createSession.mock.calls[0][2]).toEqual({ idempotencyKey: "m-4" });
	});

	it("hands each Cloud request over before creating it, so a relaunch can finish the move", async () => {
		const order: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
		}, []);
		const cp = cloud(async () => { order.push("create"); return { session: { id: "cloud-9" } }; });
		const onCreate = vi.fn(() => { order.push("saved"); });
		await moveSession({ sessionId: "app-1", moveId: "m-2", target }, { source, cloud: cp, onCreate });
		expect(order).toEqual(["saved", "create"]);
		expect(onCreate).toHaveBeenCalledWith({
			request: cp.createSession.mock.calls[0][1], key: "m-2", pushed: { branch: "feat/move", tip: "abc", wip: true }, agentWasRunning: true,
		});
	});

	it("keeps the move when only marking the source fails", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/complete": fail("INTERNAL", "disk full"),
		}, calls);
		const result = await moveSession({ sessionId: "app-1", target }, { source, cloud: cloud() });
		expect(result).toMatchObject({ sessionId: "cloud-9", completeError: "disk full" });
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
	});

	describe("the agent's conversation", () => {
		const replies = {
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/move/transcript": ok({ agentSessionId: "aid-1", transcriptGzip: btoa("gz") }),
			"/api/v1/sessions/{sessionId}/move/complete": ok(),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
		};

		it("uploads it after the push and has Cloud resume it", async () => {
			const calls: string[] = [];
			const uploadTranscript = vi.fn(async () => {});
			const cp = cloud();
			const result = await moveSession({ sessionId: "app-1", moveId: "m-5", target }, { source: fakeDaemon(replies, calls), cloud: cp, uploadTranscript });
			expect(result).toEqual({ projectId: "proj-1", sessionId: "cloud-9", conversation: "transcript" });
			expect(calls.indexOf("/api/v1/sessions/{sessionId}/move/transcript")).toBe(calls.indexOf("/api/v1/sessions/{sessionId}/move/export") + 1);
			const [importId, harness, agentSessionId, gzip] = uploadTranscript.mock.calls[0] as unknown as [string, string, string, Uint8Array];
			expect([importId, harness, agentSessionId, Array.from(gzip)]).toEqual(["m-5", "claude-code", "aid-1", [103, 122]]);
			// The note stays the prompt: Cloud starts from it if it cannot place the conversation.
			expect(cp.createSession.mock.calls[0][1]).toMatchObject({ transcriptImportId: "m-5", prompt: exported.handoffNote });
		});

		it("separates a streamed sidecar across chunks and refuses an incomplete transfer", async () => {
			const transcriptLimits = { maxTranscriptBytes: 256 << 20, maxTranscriptUploadBytes: 128 << 20 };
			for (const truncated of [false, true]) {
				const response = new Response(new ReadableStream({
					start(controller) {
						controller.enqueue(Uint8Array.of(1, 2));
						controller.enqueue(Uint8Array.of(3, 4));
						if (!truncated) controller.enqueue(Uint8Array.of(5));
						controller.close();
					},
				}), { headers: {
					"Content-Type": "application/octet-stream", "X-AO-Agent-Session-ID": "example%2F1",
					"X-AO-Transcript-Bytes": "3", "X-AO-Sidecar-Bytes": "2",
				} });
				const source = fakeDaemon({ ...replies, "/api/v1/sessions/{sessionId}/move/transcript": { data: response.body, response } }, []);
				const uploadTranscript = vi.fn(async () => {});
				const uploadTranscriptSidecar = vi.fn(async () => {});
				const result = await moveSession({ sessionId: "app-1", moveId: "m-5", target }, { source, cloud: cloud(), transcriptLimits, uploadTranscript, uploadTranscriptSidecar });
				if (truncated) {
					expect(result.conversation).toBe("note");
					expect(uploadTranscript).not.toHaveBeenCalled();
				} else {
					expect(uploadTranscript).toHaveBeenCalledWith("m-5", "claude-code", "example/1", Uint8Array.of(1, 2, 3));
					expect(uploadTranscriptSidecar).toHaveBeenCalledWith("m-5", Uint8Array.of(4, 5));
				}
			}
		});

		it("uploads the sidecar folder after the transcript, and moves the transcript when that fails", async () => {
			const withSidecar = { ...replies, "/api/v1/sessions/{sessionId}/move/transcript": ok({ agentSessionId: "aid-1", transcriptGzip: btoa("gz"), sidecarGzip: btoa("tar") }) };
			const order: string[] = [];
			const uploadTranscript = vi.fn(async () => { order.push("transcript"); });
			const uploadTranscriptSidecar = vi.fn(async () => { order.push("sidecar"); throw new Error("over 32 MiB"); });
			const cp = cloud();
			const result = await moveSession({ sessionId: "app-1", moveId: "m-9", target }, { source: fakeDaemon(withSidecar, []), cloud: cp, uploadTranscript, uploadTranscriptSidecar });
			expect(order).toEqual(["transcript", "sidecar"]);
			const [importId, gzip] = uploadTranscriptSidecar.mock.calls[0] as unknown as [string, Uint8Array];
			expect([importId, Array.from(gzip)]).toEqual(["m-9", [116, 97, 114]]);
			expect(result.conversation).toBe("transcript");
			expect(cp.createSession.mock.calls[0][1]).toMatchObject({ transcriptImportId: "m-9" });
		});

		it("uploads an OpenCode 2 conversation for Cloud's opencode", async () => {
			const cp = cloud();
			const uploadTranscript = vi.fn(async () => {});
			const v2 = { ...replies, "/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, manifest: { ...exported.manifest, harness: "opencode-v2" } }) };
			const result = await moveSession({ sessionId: "app-1", moveId: "m-11", target: { ...target, harness: "opencode" } }, { source: fakeDaemon(v2, []), cloud: cp, uploadTranscript });
			expect((uploadTranscript.mock.calls[0] as unknown as string[])[1]).toBe("opencode");
			expect(result.conversation).toBe("transcript");
			expect(cp.createSession.mock.calls[0][1]).toMatchObject({ harness: "opencode", transcriptImportId: "m-11" });
		});

		it("is not uploaded when Cloud runs another agent", async () => {
			const cp = cloud();
			const uploadTranscript = vi.fn(async () => {});
			const result = await moveSession({ sessionId: "app-1", moveId: "m-10", target: { ...target, harness: "codex" } }, { source: fakeDaemon(replies, []), cloud: cp, uploadTranscript });
			expect(uploadTranscript).not.toHaveBeenCalled();
			expect(result.conversation).toBe("note");
		});

		it("says why when Cloud refuses the conversation, or its sidecar folder, never silently", async () => {
			const limit = "Too many uploaded conversations are waiting to be resumed. Finish or cancel a move, or wait a day.";
			const refused = await moveSession({ sessionId: "app-1", moveId: "m-20", target }, {
				source: fakeDaemon(replies, []), cloud: cloud(), uploadTranscript: vi.fn(async () => { throw new Error(limit); }),
			});
			expect(refused).toMatchObject({ conversation: "note", warnings: [{ kind: "transcript", reason: limit }] });

			const omitted = { ...replies, "/api/v1/sessions/{sessionId}/move/transcript": ok({ agentSessionId: "aid-1", transcriptGzip: btoa("gz"), sidecarOmitted: "too_large" }) };
			const uploadTranscriptSidecar = vi.fn(async () => {});
			const withoutSidecar = await moveSession({ sessionId: "app-1", moveId: "m-21", target }, {
				source: fakeDaemon(omitted, []), cloud: cloud(), uploadTranscript: vi.fn(async () => {}), uploadTranscriptSidecar,
			});
			expect(withoutSidecar).toMatchObject({ conversation: "transcript", warnings: [{ kind: "sidecar", reason: "It is over Orchestrator Cloud's upload limit." }] });
			expect(uploadTranscriptSidecar).not.toHaveBeenCalled();

			const withSidecar = { ...replies, "/api/v1/sessions/{sessionId}/move/transcript": ok({ agentSessionId: "aid-1", transcriptGzip: btoa("gz"), sidecarGzip: btoa("tar") }) };
			const sidecarFailed = await moveSession({ sessionId: "app-1", moveId: "m-22", target }, {
				source: fakeDaemon(withSidecar, []), cloud: cloud(), uploadTranscript: vi.fn(async () => {}),
				uploadTranscriptSidecar: vi.fn(async () => { throw new Error("The body is over 32 MiB."); }),
			});
			expect(sidecarFailed).toMatchObject({ conversation: "transcript", warnings: [{ kind: "sidecar", reason: "The body is over 32 MiB." }] });
		});

		it("says which artifact files stayed, as the export or else the preview counted them", async () => {
			const counted = { ...replies, "/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, artifacts: { files: 4, bytes: 40 } }) };
			const moved = await moveSession({ sessionId: "app-1", moveId: "m-30", target, artifacts: { files: 3, bytes: 30 } }, { source: fakeDaemon(counted, []), cloud: cloud() });
			expect(moved.warnings).toEqual([{ kind: "artifacts", files: 4, bytes: 40 }]);

			const cloudRequest = { current: { projectId: "cloud-proj" } as never, createUnsettled: true };
			const settled = await moveSession({ sessionId: "app-1", moveId: "m-31", target, artifacts: { files: 3, bytes: 30 } }, { source: fakeDaemon(counted, []), cloud: cloud(), cloudRequest });
			expect(settled.warnings).toEqual([{ kind: "artifacts", files: 3, bytes: 30 }]);

			// Try again after a create that got no answer does not export again, so it keeps that export's count.
			const lost = cloud();
			lost.createSession.mockRejectedValue(new Error("offline"));
			const retried = {};
			const deps = { source: fakeDaemon(counted, []), cloudRequest: retried };
			const input = { sessionId: "app-1", moveId: "m-32", target, artifacts: { files: 0, bytes: 0 } };
			await expect(moveSession(input, { ...deps, cloud: lost })).rejects.toMatchObject({ followUp: "settle" });
			expect((await moveSession(input, { ...deps, cloud: cloud() })).warnings).toEqual([{ kind: "artifacts", files: 4, bytes: 40 }]);
		});

		describe("when Cloud takes artifact files", () => {
			const replied = { ...replies, "/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, artifacts: { files: 2, bytes: 30 } }) };
			const artifacts = { files: 2, bytes: 30 };

			it("uploads them before the Cloud session starts with them, and names the ones that did not arrive", async () => {
				const cp = cloud();
				const source = fakeDaemon(replied, []);
				const uploadArtifacts = vi.fn(async (importId: string) => ({ importId, left: [{ path: "clips/teaser.mp4", size: 20, reason: "too_large" }] }));
				const steps: string[] = [];
				const moved = await moveSession({ sessionId: "app-1", moveId: "m-40", target, artifacts }, { source, cloud: cp, uploadArtifacts, onStep: (step) => steps.push(step) });
				expect(steps).toEqual(["stop", "export", "artifacts", "import", "complete"]);
				expect(cp.createSession.mock.calls[0][1]).toMatchObject({ artifactImportId: uploadArtifacts.mock.calls[0][0] });
				// The note the agent starts from says the files came along.
				const exportCall = (source.POST as ReturnType<typeof vi.fn>).mock.calls.find(([route]) => route.endsWith("/move/export"));
				expect(exportCall?.[1].body).toMatchObject({ artifactsCopied: true });
				expect(moved.warnings).toEqual([{ kind: "artifacts", files: 1, bytes: 20, paths: ["clips/teaser.mp4"] }]);
			});

			it("moves the session without them when none could be uploaded", async () => {
				const cp = cloud();
				const moved = await moveSession({ sessionId: "app-1", moveId: "m-41", target, artifacts }, { source: fakeDaemon(replied, []), cloud: cp, uploadArtifacts: async () => { throw new Error("offline"); } });
				expect(cp.createSession.mock.calls[0][1]).not.toHaveProperty("artifactImportId");
				expect(moved.warnings).toEqual([{ kind: "artifacts", files: 2, bytes: 30 }]);
			});

			it("still looks for files this computer could not count, and says so when that fails too", async () => {
				const uploadArtifacts = vi.fn(async (importId: string) => ({ importId, left: [] }));
				// The preview's count is from before the agent stopped.
				const move = { sessionId: "app-1", moveId: "m-44", target, artifacts: { files: 0, bytes: 0 } };
				expect((await moveSession(move, { source: fakeDaemon(replies, []), cloud: cloud(), uploadArtifacts })).warnings).toBeUndefined();
				expect(uploadArtifacts).toHaveBeenCalled();
				const failed = await moveSession(move, { source: fakeDaemon(replies, []), cloud: cloud(), uploadArtifacts: async () => { throw new Error("offline"); } });
				expect(failed.warnings).toEqual([{ kind: "artifacts", files: 0, bytes: 0 }]);
			});

			it("uploads under the same id after a refused create, and under another when Cloud no longer has the import", async () => {
				const idsAfter = async (code: string) => {
					const cp = cloud();
					cp.createSession.mockRejectedValueOnce(new CloudCpError("refused", { status: 422, code }));
					const uploadArtifacts = vi.fn(async (importId: string) => ({ importId, left: [] }));
					const deps = { source: fakeDaemon({ ...replied, "/api/v1/sessions/{sessionId}/resume-agent": ok() }, []), cloud: cp, uploadArtifacts, cloudRequest: {} };
					const move = { sessionId: "app-1", moveId: "m-42", target, artifacts };
					await expect(moveSession(move, deps)).rejects.toMatchObject({ rolledBack: true });
					expect((await moveSession(move, deps)).warnings).toBeUndefined();
					return uploadArtifacts.mock.calls.map(([id]) => id);
				};
				const [first, again] = await idsAfter("project_not_found");
				expect(again).toBe(first);
				const [expired, fresh] = await idsAfter("artifact_import_not_found");
				expect(fresh).not.toBe(expired);
			});

			it("tries again under the id the upload ended with", async () => {
				const cp = cloud();
				cp.createSession.mockRejectedValueOnce(new CloudCpError("refused", { status: 422, code: "project_not_found" }));
				const uploadArtifacts = vi.fn(async (_importId: string) => ({ importId: "import-2", left: [] }));
				const deps = { source: fakeDaemon({ ...replied, "/api/v1/sessions/{sessionId}/resume-agent": ok() }, []), cloud: cp, uploadArtifacts, cloudRequest: {} };
				const move = { sessionId: "app-1", moveId: "m-44", target, artifacts };
				await expect(moveSession(move, deps)).rejects.toMatchObject({ rolledBack: true });
				await moveSession(move, deps);
				expect(uploadArtifacts.mock.calls.map(([id]) => id)).toEqual(["m-44", "import-2"]);
			});

			it("sends the same request again after a lost answer, without uploading again", async () => {
				const lost = cloud();
				lost.createSession.mockRejectedValue(new Error("offline"));
				const uploadArtifacts = vi.fn(async (importId: string) => ({ importId, left: [{ path: "b.mp4", size: 20, reason: "unreachable" }] }));
				const deps = { source: fakeDaemon(replied, []), uploadArtifacts, cloudRequest: {} };
				const move = { sessionId: "app-1", moveId: "m-43", target, artifacts };
				await expect(moveSession(move, { ...deps, cloud: lost })).rejects.toMatchObject({ followUp: "settle" });
				const cp = cloud();
				const moved = await moveSession(move, { ...deps, cloud: cp });
				expect(uploadArtifacts).toHaveBeenCalledTimes(1);
				expect(cp.createSession.mock.calls[0][1]).toEqual(lost.createSession.mock.calls[0][1]);
				expect(moved.warnings).toEqual([{ kind: "artifacts", files: 1, bytes: 20, paths: ["b.mp4"] }]);
			});
		});

		it("moves the handoff note alone when the upload fails", async () => {
			const cp = cloud();
			const uploadTranscript = vi.fn(async () => { throw new Error("The file is larger than 32 MiB"); });
			const result = await moveSession({ sessionId: "app-1", moveId: "m-6", target }, { source: fakeDaemon(replies, []), cloud: cp, uploadTranscript });
			expect(result.conversation).toBe("note");
			expect(cp.createSession.mock.calls[0][1]).not.toHaveProperty("transcriptImportId");
		});

		it("moves the handoff note alone when reading the conversation gets no answer", async () => {
			const cp = cloud();
			const uploadTranscript = vi.fn(async () => {});
			const source = fakeDaemon({ ...replies, "/api/v1/sessions/{sessionId}/move/transcript": undefined as unknown as Reply }, []);
			const result = await moveSession({ sessionId: "app-1", moveId: "m-8", target }, { source, cloud: cp, uploadTranscript });
			expect(result).toEqual({
				projectId: "proj-1", sessionId: "cloud-9", conversation: "note",
				warnings: [{ kind: "transcript", reason: "This computer's Orchestrator did not answer." }],
			});
			expect(uploadTranscript).not.toHaveBeenCalled();
			expect(cp.createSession.mock.calls[0][1]).not.toHaveProperty("transcriptImportId");
		});

		it("is uploaded again under a fresh id when Try again follows Cloud's refusal", async () => {
			const uploadTranscript = vi.fn(async () => {});
			const cloudRequest: MoveDeps["cloudRequest"] = {};
			const cp = cloud(async () => { throw new CloudCpError("Another session holds feat/move.", { status: 409, code: "branch_in_use" }); });
			await expect(moveSession({ sessionId: "app-1", moveId: "m-12", target }, { source: fakeDaemon(replies, []), cloud: cp, cloudRequest, uploadTranscript }))
				.rejects.toMatchObject({ step: "import", rolledBack: true });
			// The agent here was resumed and may have gone on; the next export's note is newer.
			const later = { ...replies, "/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, handoffNote: "a later note" }) };
			cp.createSession.mockImplementation(async () => ({ session: { id: "cloud-9" } }));
			await moveSession({ sessionId: "app-1", moveId: "m-12", target }, { source: fakeDaemon(later, []), cloud: cp, cloudRequest, uploadTranscript });
			const [firstId, secondId] = uploadTranscript.mock.calls.map((call) => (call as unknown as string[])[0]);
			expect(firstId).toBe("m-12");
			expect(secondId).not.toBe("m-12");
			const [first, second] = cp.createSession.mock.calls;
			expect(first[2]).toEqual({ idempotencyKey: "m-12" });
			expect(second[1]).toMatchObject({ prompt: "a later note", transcriptImportId: secondId });
			expect(second[2]).toEqual({ idempotencyKey: secondId });
		});

		it("is not uploaded again when a retry resends the first Cloud request", async () => {
			const calls: string[] = [];
			const trimmed = { ...replies, "/api/v1/sessions/{sessionId}/move/transcript": ok({ agentSessionId: "aid-1", transcriptGzip: btoa("gz"), imagesOmitted: 2 }) };
			const uploadTranscript = vi.fn(async () => {});
			const cloudRequest: MoveDeps["cloudRequest"] = {};
			const cp = cloud(async () => { throw new CloudCpError("busy", { status: 503 }); });
			await expect(moveSession({ sessionId: "app-1", moveId: "m-7", target }, { source: fakeDaemon(trimmed, calls), cloud: cp, cloudRequest, uploadTranscript }))
				.rejects.toMatchObject({ step: "import" });
			cp.createSession.mockImplementation(async () => ({ session: { id: "cloud-9" } }));
			const result = await moveSession({ sessionId: "app-1", moveId: "m-7", target }, { source: fakeDaemon(trimmed, calls), cloud: cp, cloudRequest, uploadTranscript });
			expect(uploadTranscript).toHaveBeenCalledTimes(1);
			expect(result.conversation).toBe("transcript");
			expect(result.warnings).toEqual([{ kind: "images", reason: "too_large" }]);
			expect(cp.createSession.mock.calls[1][1]).toEqual(cp.createSession.mock.calls[0][1]);
		});
	});

	it("leaves an agent that had already exited stopped when the move rolls back", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": fail("AGENT_EXITED"),
			"/api/v1/sessions/{sessionId}/move/export": fail("MOVE_REMOTE_AHEAD", "origin has commits"),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/abandon": ok({ ended: true }),
		}, calls);
		const error = await moveSession({ sessionId: "app-1", target }, { source, cloud: cloud() }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", code: "MOVE_REMOTE_AHEAD", rolledBack: true });
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
		// The move is ended here all the same, so its id is not left behind.
		expect(calls).toContain("/api/v1/sessions/{sessionId}/move/abandon");
	});

	it("ends the move here when Cloud refuses the create and the agent had already exited", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": fail("AGENT_EXITED"),
			"/api/v1/sessions/{sessionId}/move/export": ok(exported),
			"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/abandon": ok({ ended: true }),
		}, calls);
		const refused = new CloudCpError("plan limit", { status: 409, code: "PLAN_LIMIT" });
		const state: MoveDeps["cloudRequest"] = {};
		const error = await moveSession({ sessionId: "app-1", target, moveId: "m-1" }, {
			source, cloud: cloud(async () => { throw refused; }), cloudRequest: state,
		}).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "import", rolledBack: true });
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
		const abandon = (source.POST as ReturnType<typeof vi.fn>).mock.calls.find(([route]) => route === "/api/v1/sessions/{sessionId}/move/abandon");
		expect(abandon?.[1]).toMatchObject({ params: { path: { sessionId: "app-1" } }, body: { moveId: "m-1" } });
		// A retry in this dialog sends a fresh key, since its request differs.
		expect(state?.key).toBeTruthy();
		expect(state?.key).not.toBe("m-1");
	});

	it("starts again an agent that was running when the move began, though Try again finds it stopped", async () => {
		const state = {};
		const first: string[] = [];
		await moveSession({ sessionId: "app-1", target, moveId: "m-1" }, {
			source: fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": ok(),
				// No answer from the export: nothing is resumed, and Try again follows.
			}, first),
			cloud: cloud(),
			cloudRequest: state,
		}).catch(() => undefined);
		const second: string[] = [];
		const error = await moveSession({ sessionId: "app-1", target, moveId: "m-1" }, {
			source: fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": fail("AGENT_EXITED"),
				"/api/v1/sessions/{sessionId}/move/export": fail("MOVE_REMOTE_AHEAD", "origin has commits"),
				"/api/v1/sessions/{sessionId}/resume-agent": ok(),
			}, second),
			cloud: cloud(),
			cloudRequest: state,
		}).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", rolledBack: true });
		expect(second).toContain("/api/v1/sessions/{sessionId}/resume-agent");
	});
});

describe("moveSessionHere", () => {
	const tip = "a".repeat(40);
	const cloudExport = {
		manifest: { sourceSessionId: "cloud-1", sourceLabel: "AO Cloud", repoKey: "github.com/acme/app", branch: "feat/login", tip, wip: true, harness: "claude-code" },
		handoffNote: "moved",
		transcript: { agentSessionId: "conv-1", projectDir: "/p", transcriptGzip: "H4sI" },
	};
	const settings = { autoReview: true, terminateOnPrMerge: false, autoInjectReview: true, autoInjectCI: false };
	const input = { orgId: "org-1", cloudSessionId: "cloud-1", projectId: "proj-1", moveId: "m-1", settings, cloudKeepsArtifacts: false };
	const cloudFake = (over: Partial<Record<"exportSessionMove" | "getSessionMoveExport" | "restartSessionAgent" | "deleteSession", () => Promise<unknown>>> = {}) => ({
		exportSessionMove: vi.fn(over.exportSessionMove ?? (async () => cloudExport)),
		getSessionMoveExport: vi.fn(over.getSessionMoveExport ?? (async () => cloudExport)),
		restartSessionAgent: vi.fn(over.restartSessionAgent ?? (async () => ({ requested: true }))),
		deleteSession: vi.fn(over.deleteSession ?? (async () => ({ session: { id: "cloud-1", desiredState: "deleted" } }))),
	}) as unknown as MoveHereDeps["cloud"] & Record<"exportSessionMove" | "getSessionMoveExport" | "restartSessionAgent" | "deleteSession", ReturnType<typeof vi.fn>>;
	const daemon = (reply: Reply, calls: string[] = []) => fakeDaemon({ "/api/v1/sessions/move/import": reply }, calls) as unknown as MoveHereDeps["daemon"];

	it("pushes in Cloud, starts the session here with the conversation, then deletes the Cloud session", async () => {
		const cp = cloudFake();
		const local = daemon(ok({ session: { id: "local-9" }, warnings: ["w"] }));
		const steps: string[] = [];
		const result = await moveSessionHere(input, { daemon: local, cloud: cp, onStep: (step) => steps.push(step) });
		expect(result).toEqual({ projectId: "proj-1", sessionId: "local-9", conversation: "transcript", warnings: ["w"] });
		expect(steps).toEqual(["stop", "import", "complete"]);
		const body = (local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1].body;
		expect(body).toEqual({
			projectId: "proj-1", moveId: "m-1", handoffNote: "moved", transcript: cloudExport.transcript,
			manifest: { ...cloudExport.manifest, ...settings },
		});
		expect(cp.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1");
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("streams a large conversation into the import with metadata on either side of the gzip", async () => {
		const transcript = { sidecarGzip: "YQ==", transcriptGzip: "A".repeat(1024 * 1024) + "YQ==", projectDir: "/sample", agentSessionId: "sample" };
		const file = { path: "gallery.png", registered: true };
		const artifacts = { complete: false, files: [{ ...file, size: 7, sha256: "a".repeat(64), modifiedAt: "2026-01-01T00:00:00Z" }] };
		const wire = JSON.stringify({ manifest: cloudExport.manifest, transcript, artifacts, handoffNote: "moved" });
		const split = wire.indexOf("transcriptGzip") + 4;
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test", getToken: async () => "token",
			fetchImpl: async () => new Response(new ReadableStream({
				start(controller) {
					for (const chunk of [wire.slice(0, split), wire.slice(split, 65536), wire.slice(65536)]) controller.enqueue(new TextEncoder().encode(chunk));
					controller.close();
				},
			})),
		});
		const result = await client.exportSessionMove("org", "sample");
		const cp = cloudFake({ exportSessionMove: async () => result });
		const local = daemon(ok({ session: { id: "local-9" } }));
		const moved = await moveSessionHere({ ...input, cloudKeepsArtifacts: true }, {
			daemon: local, cloud: cp,
			downloadArtifacts: async (files) => ({ files: files.map(({ path, registered }) => ({ path, registered })), left: [] }),
		});
		const init = (local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1];
		expect(JSON.parse(await init.bodySerializer(init.body).text())).toMatchObject({ transcript, artifacts: [file], handoffNote: "moved" });
		expect(moved.artifactsUnconfirmed).toBe(true);
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("brings back a session that moved into a project it connected through the GitHub App, with no GitHub token", async () => {
		// Out: the repository is connected through the App, and the session starts in that project.
		const out = cloud();
		const appProject: MoveNewProject = { kind: "github", repositoryKey: "github.com/acme/app", request: { githubRepositoryId: "1333499888", displayName: "app" } };
		const moved = await moveSession(
			{ sessionId: "app-1", moveId: "m-out", target: { ...target, projectId: "" }, createProject: appProject },
			{
				source: fakeDaemon({
					"/api/v1/sessions/{sessionId}/exit-agent": ok(),
					"/api/v1/sessions/{sessionId}/move/export": ok(exported),
					"/api/v1/sessions/{sessionId}/move/complete": ok(),
				}, []),
				cloud: out,
			},
		);
		expect(moved).toMatchObject({ projectId: "cloud-app", sessionId: "cloud-9" });
		expect(out.createProject).not.toHaveBeenCalled();
		// Back: Cloud stops and pushes, this computer imports the branch, then Cloud's copy goes.
		const cp = cloudFake();
		const local = daemon(ok({ session: { id: "local-9" } }));
		const back = await moveSessionHere({ ...input, cloudSessionId: moved.sessionId, moveId: "m-back" }, { daemon: local, cloud: cp });
		expect(back).toMatchObject({ projectId: "proj-1", sessionId: "local-9", conversation: "transcript" });
		expect(cp.exportSessionMove).toHaveBeenCalledWith("org-1", "cloud-9", {});
		expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1].body).toMatchObject({ projectId: "proj-1", moveId: "m-back", manifest: { branch: "feat/login", tip } });
		expect(cp.deleteSession).toHaveBeenCalledWith("org-1", "cloud-9");
	});

	describe("with artifact files in Cloud", () => {
		const files = [{ path: "report.html", size: 5, sha256: "a", registered: true }, { path: "clip.mp4", size: 20, sha256: "b" }];
		const back = async (options: { complete?: boolean; left?: { path: string; size: number; reason: string }[]; missing?: string[] } = {}) => {
			const left = options.left ?? [];
			const cp = cloudFake({ exportSessionMove: async () => ({ ...cloudExport, artifacts: { complete: options.complete ?? true, files } }) });
			const local = daemon(ok({ session: { id: "local-9" }, ...(options.missing ? { artifactsMissing: options.missing } : {}) }));
			const arrived = files.filter((file) => !left.some((other) => other.path === file.path)).map(({ path, registered }) => ({ path, registered: registered === true }));
			const downloadArtifacts = vi.fn(async () => ({ files: arrived, left }));
			const result = await moveSessionHere(input, { daemon: local, cloud: cp, downloadArtifacts });
			expect(downloadArtifacts).toHaveBeenCalledWith(files);
			expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1].body.artifacts).toEqual(arrived);
			return { cp, result };
		};

		it("downloads them for the import here, then deletes the Cloud session", async () => {
			const { cp, result } = await back();
			expect(result).not.toHaveProperty("artifactsLeft");
			expect(cp.deleteSession).toHaveBeenCalled();
		});

		it("keeps the Cloud session while it has files that are not here, or may have newer ones", async () => {
			const failed = await back({ left: [{ path: "clip.mp4", size: 20, reason: "unreachable" }] });
			expect(failed.result).toMatchObject({ artifactsLeft: { files: 1, bytes: 20, paths: ["clip.mp4"] } });
			expect(failed.cp.deleteSession).not.toHaveBeenCalled();
			const notPlaced = await back({ missing: ["report.html"] });
			expect(notPlaced.result).toMatchObject({ artifactsLeft: { files: 1, bytes: 5, paths: ["report.html"] } });
			expect(notPlaced.cp.deleteSession).not.toHaveBeenCalled();
			const unconfirmed = await back({ complete: false });
			expect(unconfirmed.result).toMatchObject({ artifactsUnconfirmed: true });
			expect(unconfirmed.cp.deleteSession).not.toHaveBeenCalled();
		});

		it("keeps the Cloud session, and says so, when Cloud keeps artifacts but listed none", async () => {
			const move = async (cloudKeepsArtifacts: boolean, artifacts?: { complete: boolean; files: [] }) => {
				const cp = cloudFake({ exportSessionMove: async () => ({ ...cloudExport, ...(artifacts ? { artifacts } : {}) }) });
				const result = await moveSessionHere({ ...input, cloudKeepsArtifacts }, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
				return { unlisted: result.artifactsUnlisted, deleted: cp.deleteSession.mock.calls.length > 0 };
			};
			expect(await move(true)).toEqual({ unlisted: true, deleted: false });
			// An empty list says there are none; so does a Cloud that keeps none.
			expect(await move(true, { complete: true, files: [] })).toEqual({ unlisted: undefined, deleted: true });
			expect(await move(false)).toEqual({ unlisted: undefined, deleted: true });
		});
	});

	it("starts the session here in the interface it had in Cloud", async () => {
		const bodyFor = async (cloudInterface?: "chat" | "terminal") => {
			const cp = cloudFake({ exportSessionMove: async () => ({ ...cloudExport, manifest: { ...cloudExport.manifest, ...(cloudInterface ? { interface: cloudInterface } : {}) } }) });
			const local = daemon(ok({ session: { id: "local-9" } }));
			await moveSessionHere(input, { daemon: local, cloud: cp });
			return (local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1].body.manifest;
		};
		const chat = await bodyFor("chat");
		expect(chat).toMatchObject({ mode: "chat" });
		expect(chat).not.toHaveProperty("interface");
		expect(await bodyFor("terminal")).toMatchObject({ mode: "tui" });
		// An older control plane says nothing: this computer's default.
		expect(await bodyFor()).not.toHaveProperty("mode");
	});

	it("starts the Cloud agent again when Cloud cannot push", async () => {
		const cp = cloudFake({ exportSessionMove: async () => { throw new CloudCpError("could not fetch origin", { status: 502, code: "WORKER_REQUEST_FAILED" }); } });
		const calls: string[] = [];
		const error = await moveSessionHere(input, { daemon: daemon(ok(), calls), cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", code: "WORKER_REQUEST_FAILED", rolledBack: true, pushed: undefined, message: "could not fetch origin" });
		expect(calls).toEqual([]);
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("starts the Cloud agent again and names the pushed commit when this computer refuses", async () => {
		const cp = cloudFake();
		const error = await moveSessionHere(input, { daemon: daemon(fail("MOVE_LOCAL_AHEAD", "feat/login here has commits")), cloud: cp }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MoveError);
		expect(error).toMatchObject({ step: "import", code: "MOVE_LOCAL_AHEAD", rolledBack: true, pushed: { branch: "feat/login", tip, wip: true } });
		expect(cp.restartSessionAgent).toHaveBeenCalledWith("org-1", "cloud-1");
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud agent stopped when this computer does not answer the import", async () => {
		const cp = cloudFake();
		// No reply for move/import: the daemon client throws.
		const error = await moveSessionHere(input, { daemon: fakeDaemon({}, []) as unknown as MoveHereDeps["daemon"], cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "import", rolledBack: false, pushed: { branch: "feat/login", tip, wip: true } });
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud agent stopped when the import fails with a server error", async () => {
		const cp = cloudFake();
		let unsettled = 0;
		const error = await moveSessionHere(input, {
			daemon: daemon(fail("MOVE_IMPORT_FAILED", "spawn failed", 500)), cloud: cp, onImportUnsettled: () => unsettled++,
		}).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "import", rolledBack: false, followUp: "settle", pushed: { branch: "feat/login", tip, wip: true } });
		expect(unsettled).toBe(1);
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud agent stopped when a retry cannot settle an earlier unanswered import", async () => {
		// The first import got no answer; this retry's replay fails with a 500.
		const cp = cloudFake();
		let unsettled = 0;
		const error = await moveSessionHere({ ...input, importUnsettled: true }, {
			daemon: daemon(fail("INTERNAL", "replay failed", 500)), cloud: cp, onImportUnsettled: () => unsettled++,
		}).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "import", rolledBack: false, followUp: "settle" });
		expect(unsettled).toBe(1);
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("keeps the Cloud agent stopped after an earlier unanswered import even when this one is refused", async () => {
		// A refusal now does not prove the earlier attempt started nothing.
		const cp = cloudFake();
		const error = await moveSessionHere({ ...input, importUnsettled: true }, { daemon: daemon(fail("MOVE_BRANCH_CHECKED_OUT")), cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "import", rolledBack: false, followUp: "settle" });
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("keeps the Cloud agent stopped when the replay finds this move's session still starting", async () => {
		const cp = cloudFake();
		for (const code of ["CLIENT_REQUEST_INCOMPLETE", "CLIENT_REQUEST_CONFLICT"]) {
			const error = await moveSessionHere(input, { daemon: daemon(fail(code)), cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "import", code, rolledBack: false, followUp: "settle" });
		}
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("drops a timed-out export's id after an unanswered import, and still starts nothing again", async () => {
		const timedOut = new CloudCpError("did not finish in time", { status: 504, code: "MOVE_EXPORT_TIMED_OUT", details: { moveId: "exp-1", branchMayBePushed: true } });
		const cp = cloudFake({ exportSessionMove: async () => { throw timedOut; } });
		const exportIds: (string | undefined)[] = [];
		const error = await moveSessionHere({ ...input, importUnsettled: true, exportMoveId: "exp-1" }, {
			daemon: daemon(ok()), cloud: cp, onExportMove: (id) => exportIds.push(id),
		}).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", rolledBack: false, followUp: "settle" });
		// Try again asks Cloud afresh instead of waiting on the expired export.
		expect(exportIds).toEqual([undefined]);
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();

		// Any other export failure keeps the id: that export may still answer.
		const other = cloudFake({ exportSessionMove: async () => { throw new CloudCpError("gateway", { status: 502, code: "WORKER_REQUEST_FAILED" }); } });
		const kept: (string | undefined)[] = [];
		await moveSessionHere({ ...input, importUnsettled: true, exportMoveId: "exp-1" }, { daemon: daemon(ok()), cloud: other, onExportMove: (id) => kept.push(id) }).catch(() => undefined);
		expect(kept).toEqual([]);
		expect(other.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("does not start the Cloud agent again on an export failure after an unanswered import", async () => {
		const cp = cloudFake({ exportSessionMove: async () => { throw new CloudCpError("worker gone", { status: 502, code: "WORKER_REQUEST_FAILED" }); } });
		const calls: string[] = [];
		const error = await moveSessionHere({ ...input, importUnsettled: true }, { daemon: daemon(ok(), calls), cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", rolledBack: false, followUp: "settle" });
		expect(calls).toEqual([]);
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("says the agent stayed stopped when Cloud cannot start it again", async () => {
		const cp = cloudFake({ restartSessionAgent: async () => { throw new Error("offline"); } });
		const error = await moveSessionHere(input, { daemon: daemon(fail("MOVE_IMPORT_FAILED")), cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "import", rolledBack: false });
	});

	it("keeps the session here when Cloud does not delete its copy", async () => {
		const cp = cloudFake({ deleteSession: async () => { throw new CloudCpError("busy", { status: 503 }); } });
		const result = await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
		expect(result).toMatchObject({ sessionId: "local-9", deleteError: "busy" });
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
	});

	it("keeps the Cloud session when part of the conversation did not move here", async () => {
		const cp = cloudFake();
		const warning = "Subagent transcripts and saved tool output stayed in Orchestrator Cloud: bad tar";
		const steps: string[] = [];
		const result = await moveSessionHere(input, {
			daemon: daemon(ok({ session: { id: "local-9" }, warnings: [warning], conversationIncomplete: true })),
			cloud: cp,
			onStep: (step) => steps.push(step),
		});
		expect(result).toEqual({ projectId: "proj-1", sessionId: "local-9", conversation: "transcript", warnings: [warning], keptInCloud: true });
		expect(steps).toEqual(["stop", "import"]);
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	describe("an export Orchestrator Cloud is still running (202)", () => {
		const running = (retryAfterMs?: number) => ({ status: "running", moveId: "exp-1", branchMayBePushed: true, ...(retryAfterMs ? { retryAfterMs } : {}) });

		it("is asked for again, honoring Retry-After within 3 to 5 s, until it answers with the move", async () => {
			const cp = cloudFake({ exportSessionMove: async () => running(10_000) });
			cp.getSessionMoveExport.mockResolvedValueOnce(running()).mockResolvedValueOnce(running(3_500)).mockResolvedValueOnce(cloudExport);
			const delays: number[] = [];
			const moves: (string | undefined)[] = [];
			const onExportRunning = vi.fn();
			const result = await moveSessionHere({ ...input, branch: "feat/login" }, {
				daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp, onExportRunning,
				onExportMove: (id) => moves.push(id), wait: async (ms) => { delays.push(ms); },
			});
			expect(result).toMatchObject({ sessionId: "local-9" });
			expect(delays).toEqual([5_000, 4_000, 3_500]);
			expect(cp.getSessionMoveExport).toHaveBeenCalledWith("org-1", "cloud-1", "exp-1");
			expect(onExportRunning).toHaveBeenCalledTimes(3);
			// Done: a later Try again asks Cloud again, without this moveId.
			expect(moves).toEqual(["exp-1", "exp-1", "exp-1", undefined]);
			expect(cp.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1");
		});

		it("names the branch that may be pushed when it times out, and restarts the Cloud agent", async () => {
			const timedOut = (branchMayBePushed: boolean) => new CloudCpError("AO Cloud started this move but did not finish it in time.", {
				status: 504, code: MOVE_EXPORT_TIMED_OUT, details: { moveId: "exp-1", branchMayBePushed },
			});
			const cp = cloudFake({ exportSessionMove: async () => running(), getSessionMoveExport: async () => { throw timedOut(true); } });
			const moves: (string | undefined)[] = [];
			const calls: string[] = [];
			const error = await moveSessionHere({ ...input, branch: "feat/login" }, {
				daemon: daemon(ok(), calls), cloud: cp, onExportMove: (id) => moves.push(id), wait: async () => {},
			}).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "export", code: MOVE_EXPORT_TIMED_OUT, mayBePushed: "feat/login", rolledBack: true });
			expect(cp.restartSessionAgent).toHaveBeenCalledWith("org-1", "cloud-1");
			// That export can no longer finish, so Try again starts another.
			expect(moves.at(-1)).toBeUndefined();
			expect(calls).toEqual([]);
			const notPushed = cloudFake({ exportSessionMove: async () => { throw timedOut(false); } });
			await expect(moveSessionHere({ ...input, branch: "feat/login" }, { daemon: daemon(ok()), cloud: notPushed }))
				.rejects.toMatchObject({ code: MOVE_EXPORT_TIMED_OUT, mayBePushed: undefined });
		});

		it("is adopted on Try again under its moveId, without a second export", async () => {
			const cp = cloudFake();
			const result = await moveSessionHere({ ...input, exportMoveId: "exp-1" }, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
			expect(result).toMatchObject({ sessionId: "local-9" });
			expect(cp.exportSessionMove).toHaveBeenCalledTimes(1);
			expect(cp.exportSessionMove).toHaveBeenCalledWith("org-1", "cloud-1", { moveId: "exp-1" });
		});

		it("keeps the Cloud agent stopped and its moveId when an answer is lost, or the lease runs out", async () => {
			const lost = cloudFake({ exportSessionMove: async () => running(), getSessionMoveExport: async () => { throw new CloudCpError("fetch failed", { status: 0 }); } });
			const moves: (string | undefined)[] = [];
			await expect(moveSessionHere(input, { daemon: daemon(ok()), cloud: lost, onExportMove: (id) => moves.push(id), wait: async () => {} }))
				.rejects.toMatchObject({ step: "export", rolledBack: false, followUp: "settle" });
			expect(lost.restartSessionAgent).not.toHaveBeenCalled();
			expect(moves.at(-1)).toBe("exp-1");

			let clock = 0;
			const slow = cloudFake({ exportSessionMove: async () => running(), getSessionMoveExport: async () => running() });
			await expect(moveSessionHere(input, {
				daemon: daemon(ok()), cloud: slow, now: () => clock, wait: async (ms) => { clock += ms * 30; },
			})).rejects.toMatchObject({ step: "export", followUp: "settle" });
			expect(clock).toBeGreaterThanOrEqual(MOVE_EXPORT_BUDGET_MS);
			expect(slow.restartSessionAgent).not.toHaveBeenCalled();
		});

		it("keeps waiting when Cloud will not restart the agent because the export runs after all, and Try again adopts it", async () => {
			// The export's answer is lost before its moveId came back, and the
			// restart that would keep the session in Cloud is refused: the export
			// still runs and holds the session.
			const lost = cloudFake({
				exportSessionMove: async () => { throw new CloudCpError("fetch failed", { status: 0 }); },
				restartSessionAgent: async () => { throw new CloudCpError("moving right now", { status: 409, code: MOVE_IN_PROGRESS }); },
			});
			const moves: (string | undefined)[] = [];
			const calls: string[] = [];
			const error = await moveSessionHere({ ...input, branch: "feat/login" }, {
				daemon: daemon(ok(), calls), cloud: lost, onExportMove: (id) => moves.push(id), wait: async () => {},
			}).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(MoveError);
			expect(error).toMatchObject({ step: "export", code: MOVE_IN_PROGRESS, rolledBack: false, followUp: "settle", mayBePushed: "feat/login" });
			expect(lost.restartSessionAgent).toHaveBeenCalledTimes(1);
			expect(calls).toEqual([]);
			expect(lost.deleteSession).not.toHaveBeenCalled();

			// Try again has no moveId to wait on; asked again, Cloud answers with
			// the move that holds the session, and the move finishes under it.
			const again = cloudFake({ exportSessionMove: async () => running() });
			again.getSessionMoveExport.mockResolvedValueOnce({ ...cloudExport, moveId: "exp-1" });
			const result = await moveSessionHere({ ...input, branch: "feat/login" }, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: again, wait: async () => {} });
			expect(result).toMatchObject({ sessionId: "local-9", exportMoveId: "exp-1" });
			expect(again.exportSessionMove).toHaveBeenCalledWith("org-1", "cloud-1", {});
			expect(again.getSessionMoveExport).toHaveBeenCalledWith("org-1", "cloud-1", "exp-1");
			expect(again.restartSessionAgent).not.toHaveBeenCalled();
			expect(again.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1", { moveId: "exp-1" });
		});

		it("finishes under the same move when Cloud answers a second export with the move that holds the session", async () => {
			// The export answered, but this computer did not answer the import.
			const held = { ...cloudExport, moveId: "exp-1" };
			const first = cloudFake({ exportSessionMove: async () => held });
			await expect(moveSessionHere(input, { daemon: fakeDaemon({}, []) as unknown as MoveHereDeps["daemon"], cloud: first }))
				.rejects.toMatchObject({ step: "import", rolledBack: false, followUp: "settle" });
			// Try again asks for an export again; Cloud answers with the same
			// move, and the import here returns the session it started.
			const again = cloudFake({ exportSessionMove: async () => held });
			const local = daemon(ok({ session: { id: "local-9" } }));
			const result = await moveSessionHere(input, { daemon: local, cloud: again });
			expect(result).toMatchObject({ sessionId: "local-9", exportMoveId: "exp-1" });
			expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1].body).toMatchObject({ moveId: "m-1" });
			expect(again.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1", { moveId: "exp-1" });
		});
	});

	it.each(["MOVE_TURNS_QUEUED", "INTERFACE_TRANSITION_IN_PROGRESS"])("leaves the Cloud session as it was, without a restart, when Cloud refuses the export with %s", async (code) => {
		const cp = cloudFake({ exportSessionMove: async () => { throw new CloudCpError("refused (CP text)", { status: 409, code }); } });
		const calls: string[] = [];
		const error = await moveSessionHere(input, { daemon: daemon(ok(), calls), cloud: cp }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MoveError);
		expect(error).toMatchObject({ step: "export", code, rolledBack: true, followUp: undefined });
		expect(moveLeftSessionAsItWas(error as MoveError)).toBe(true);
		// Nothing stopped, so nothing starts again; a restart could cut into a switch.
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
		expect(calls).toEqual([]);
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud session when its export leaves out the conversation its preview listed", async () => {
		const cp = cloudFake({ exportSessionMove: async () => ({ ...cloudExport, transcript: undefined }) });
		const result = await moveSessionHere({ ...input, expectTranscript: true }, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
		expect(result).toMatchObject({ sessionId: "local-9", conversation: "note", keptInCloud: true });
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud copy when the export reports an omitted conversation without a preview", async () => {
		const cp = cloudFake({ exportSessionMove: async () => ({ ...cloudExport, transcript: undefined, transcriptOmitted: "too_large" }) });
		const result = await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
		expect(result.keptInCloud).toBe(true);
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps the Cloud session when Cloud will not delete it for an unsaved conversation", async () => {
		const cp = cloudFake({ deleteSession: async () => { throw new CloudCpError("not saved yet", { status: 409, code: TRANSCRIPT_NOT_CAPTURED }); } });
		const result = await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
		expect(result).toMatchObject({ sessionId: "local-9", keptInCloud: true });
		expect(result.deleteError).toBeUndefined();
	});

	it("starts the Cloud agent again and imports nothing when Cloud could not save the conversation", async () => {
		const cp = cloudFake({ exportSessionMove: async () => { throw new CloudCpError("Try again.", { status: 409, code: TRANSCRIPT_NOT_CAPTURED }); } });
		const calls: string[] = [];
		const error = await moveSessionHere(input, { daemon: daemon(ok(), calls), cloud: cp }).catch((e: unknown) => e);
		expect(error).toMatchObject({ step: "export", code: TRANSCRIPT_NOT_CAPTURED, rolledBack: true });
		expect(calls).toEqual([]);
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("hands the project over before the import, so a relaunch returns the same session", async () => {
		const order: string[] = [];
		const local = fakeDaemon({ "/api/v1/sessions/move/import": ok({ session: { id: "local-9" } }) }, order) as unknown as MoveHereDeps["daemon"];
		await moveSessionHere(input, { daemon: local, cloud: cloudFake(), onImport: (projectId) => order.push(`saved ${projectId}`) });
		expect(order).toEqual(["saved proj-1", "/api/v1/sessions/move/import"]);
	});

	it("deletes only the copy its export left, and keeps a Cloud session used again since", async () => {
		const exportedWithId = { ...cloudExport, moveId: "exp-1" };
		const cp = cloudFake({ exportSessionMove: async () => exportedWithId });
		await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
		expect(cp.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1", { moveId: "exp-1" });

		const inUse = cloudFake({
			exportSessionMove: async () => exportedWithId,
			deleteSession: async () => { throw new CloudCpError("The session was used after the move.", { status: 409, code: "MOVE_COPY_IN_USE" }); },
		});
		const result = await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: inUse });
		expect(result).toMatchObject({ keptInCloud: true, copyInUse: true, exportMoveId: "exp-1" });
		expect(result.deleteError).toBeUndefined();
	});

	it("deletes the Cloud session when only a pull request or setting did not carry over", async () => {
		const cp = cloudFake();
		const result = await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" }, warnings: ["Could not claim https://github.com/acme/app/pull/1: gone"] })), cloud: cp });
		expect(result.keptInCloud).toBeUndefined();
		expect(cp.deleteSession).toHaveBeenCalledWith("org-1", "cloud-1");
	});

	describe("when no project here has the repository", () => {
		const clone = { remoteUrl: "https://github.com/acme/app", destinationParent: "~/ao/projects", repoKey: "github.com/acme/app" };
		const { projectId: _unused, ...rest } = input;
		const cloneInput = { ...rest, clone };
		const exists = { error: { code: "CLONE_DESTINATION_EXISTS", message: "exists", details: { path: "/Users/me/ao/projects/app" } } };
		const imported = ok({ session: { id: "local-9" } });

		it("clones it before anything in Cloud stops, then moves into the new project", async () => {
			const cp = cloudFake();
			const calls: string[] = [];
			const local = fakeDaemon({ "/api/v1/sessions/move/clone": ok({ projectId: "app" }), "/api/v1/sessions/move/import": imported }, calls) as unknown as MoveHereDeps["daemon"];
			const steps: string[] = [];
			const onCloned = vi.fn();
			const result = await moveSessionHere(cloneInput, { daemon: local, cloud: cp, onStep: (step) => steps.push(step), onCloned });
			expect(result).toMatchObject({ projectId: "app", sessionId: "local-9" });
			expect(steps).toEqual(["clone", "stop", "import", "complete"]);
			expect(onCloned).toHaveBeenCalledWith("app");
			expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[0][1].body).toEqual({ moveId: input.moveId, remoteUrl: clone.remoteUrl, destinationParent: "~/ao/projects" });
			expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[1][1].body.projectId).toBe("app");
		});

		it("joins a clone that still runs or whose answer was lost, and stops asking an Orchestrator that is gone", async () => {
			const answers: (() => Promise<Reply>)[] = [async () => ok({}), async () => { throw new Error("connection dropped"); }, async () => ok({ projectId: "app" }), async () => imported];
			const post = vi.fn((_route: string, _init?: { body?: unknown }) => answers[post.mock.calls.length - 1]());
			const wait = vi.fn(async () => undefined);
			await expect(moveSessionHere(cloneInput, { daemon: { POST: post } as unknown as MoveHereDeps["daemon"], cloud: cloudFake(), wait })).resolves.toMatchObject({ projectId: "app" });
			const asked = post.mock.calls.slice(0, 3);
			expect(asked.map(([route]) => route)).toEqual(Array(3).fill("/api/v1/sessions/move/clone"));
			expect(new Set(asked.map(([, init]) => JSON.stringify(init?.body))).size).toBe(1);

			const gone = vi.fn(async () => { throw new Error("connection refused"); });
			const cp = cloudFake();
			const error = await moveSessionHere(cloneInput, { daemon: { POST: gone } as unknown as MoveHereDeps["daemon"], cloud: cp, wait }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "clone", rolledBack: true });
			expect(cp.exportSessionMove).not.toHaveBeenCalled();
		});

		it("clones through an older Orchestrator, which has no clone for moves", async () => {
			const calls: string[] = [];
			const local = fakeDaemon({
				"/api/v1/sessions/move/clone": fail("ROUTE_NOT_FOUND", "no handler", 404),
				"/api/v1/projects/clone": ok({ project: { id: "app" } }),
				"/api/v1/sessions/move/import": imported,
			}, calls) as unknown as MoveHereDeps["daemon"];
			await expect(moveSessionHere(cloneInput, { daemon: local, cloud: cloudFake() })).resolves.toMatchObject({ projectId: "app" });
			expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[1][1].body).toEqual({ remoteUrl: clone.remoteUrl, destinationParent: "~/ao/projects" });
		});

		it("uses a checkout of the same repository already where the clone would go", async () => {
			const calls: string[] = [];
			const local = fakeDaemon({
				"/api/v1/sessions/move/clone": exists,
				"/api/v1/projects": ok({ project: { id: "app-2", repo: "git@github.com:Acme/App.git" } }),
				"/api/v1/sessions/move/import": imported,
			}, calls) as unknown as MoveHereDeps["daemon"];
			const result = await moveSessionHere(cloneInput, { daemon: local, cloud: cloudFake() });
			expect(result.projectId).toBe("app-2");
			expect((local.POST as ReturnType<typeof vi.fn>).mock.calls[1][1].body).toEqual({ path: "/Users/me/ao/projects/app" });
		});

		it("removes and refuses a folder there that holds another repository, leaving Cloud as it was", async () => {
			const cp = cloudFake();
			const calls: string[] = [];
			const local = fakeDaemon({
				"/api/v1/sessions/move/clone": exists,
				"/api/v1/projects": ok({ project: { id: "app-2", repo: "https://github.com/acme/other" } }),
				"/api/v1/projects/{id}": ok(),
			}, calls) as unknown as MoveHereDeps["daemon"];
			const error = await moveSessionHere(cloneInput, { daemon: local, cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "clone", rolledBack: true, message: "/Users/me/ao/projects/app holds another repository. Move or rename it, then try again." });
			expect(calls).toEqual(["/api/v1/sessions/move/clone", "/api/v1/projects", "/api/v1/projects/{id}"]);
			expect(cp.exportSessionMove).not.toHaveBeenCalled();
		});

		it("refuses a folder there that is already a project for another repository", async () => {
			const cp = cloudFake();
			const local = fakeDaemon({
				"/api/v1/sessions/move/clone": exists,
				"/api/v1/projects": fail("PATH_ALREADY_REGISTERED", "A project at this path is already registered"),
			}, []) as unknown as MoveHereDeps["daemon"];
			const error = await moveSessionHere(cloneInput, { daemon: local, cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "clone", message: "/Users/me/ao/projects/app holds another repository. Move or rename it, then try again." });
			expect(cp.exportSessionMove).not.toHaveBeenCalled();
		});

		it("leaves Cloud as it was when the clone fails", async () => {
			const cp = cloudFake();
			const local = fakeDaemon({ "/api/v1/sessions/move/clone": fail("CLONE_EMPTY_REPOSITORY", "Orchestrator needs a repository with at least one commit.") }, []) as unknown as MoveHereDeps["daemon"];
			const error = await moveSessionHere(cloneInput, { daemon: local, cloud: cp }).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "clone", code: "CLONE_EMPTY_REPOSITORY", message: "Orchestrator needs a repository with at least one commit." });
			expect(cp.exportSessionMove).not.toHaveBeenCalled();
			expect(cp.restartSessionAgent).not.toHaveBeenCalled();
		});
	});

	it("treats a Cloud session that is already gone as deleted", async () => {
		const cp = cloudFake({ deleteSession: async () => { throw new CloudCpError("not found", { status: 404 }); } });
		const result = await moveSessionHere(input, { daemon: daemon(ok({ session: { id: "local-9" } })), cloud: cp });
		expect(result.deleteError).toBeUndefined();
	});
});

describe("moveSession when this computer's Orchestrator does not answer", () => {
	const unknown = /did not answer, so the outcome is unknown\. Check the session before trying again\./;

	it.each([
		["stopping the agent", {}, "stop"],
		["the push", { "/api/v1/sessions/{sessionId}/exit-agent": ok() }, "export"],
	] as const)("claims nothing was undone when %s gets no answer", async (_, replies, step) => {
		const calls: string[] = [];
		const cp = cloud();
		const error = await moveSession({ sessionId: "app-1", moveId: "m-1", target }, { source: fakeDaemon(replies, calls), cloud: cp }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(MoveError);
		expect(error).toMatchObject({ step, rolledBack: false, followUp: "unknown" });
		expect((error as MoveError).message).toMatch(unknown);
		// Nothing resumes the agent: the push may have happened.
		expect(calls).not.toContain("/api/v1/sessions/{sessionId}/resume-agent");
		expect(cp.createSession).not.toHaveBeenCalled();
	});

	it("does not say the agent was resumed when resuming it gets no answer", async () => {
		const calls: string[] = [];
		const source = fakeDaemon({
			"/api/v1/sessions/{sessionId}/exit-agent": ok(),
			"/api/v1/sessions/{sessionId}/move/export": fail("MOVE_REMOTE_AHEAD", "Origin's branch has commits this machine does not."),
		}, calls);
		const error = await moveSession({ sessionId: "app-1", moveId: "m-1", target }, { source, cloud: cloud() }).catch((e: unknown) => e);
		expect(calls).toContain("/api/v1/sessions/{sessionId}/resume-agent");
		expect(error).toMatchObject({ step: "export", code: "MOVE_REMOTE_AHEAD", rolledBack: false, followUp: "unknown" });
		expect((error as MoveError).message).toMatch(/^Origin's branch has commits this machine does not\. .*outcome is unknown/);
	});
});

describe("moveSession before pushing", () => {
	it("refuses to create a Cloud project on an unknown default branch, before stopping the agent", async () => {
		for (const defaultBranch of ["auto", "", " "]) {
			const calls: string[] = [];
			const cp = cloud();
			const error = await moveSession(
				{ sessionId: "app-1", moveId: "m-1", target: { ...target, projectId: "" }, createProject: { kind: "token", repositoryKey: "github.com/acme/app", request: { displayName: "app", repositoryUrl: "https://github.com/acme/app", defaultBranch } } },
				{ source: fakeDaemon({}, calls), cloud: cp },
			).catch((e: unknown) => e);
			expect(error).toMatchObject({ step: "project", rolledBack: true });
			expect(cp.createProject).not.toHaveBeenCalled();
			expect(calls).toEqual([]);
		}
	});

	it("sends Cloud only a reasoning effort it accepts", async () => {
		for (const [local, sent] of [["xhigh", "xhigh"], ["off", "none"], ["HIGH", "high"], ["turbo", undefined], ["", undefined]] as const) {
			const source = fakeDaemon({
				"/api/v1/sessions/{sessionId}/exit-agent": ok(),
				"/api/v1/sessions/{sessionId}/move/export": ok({ ...exported, manifest: { ...exported.manifest, effort: local } }),
				"/api/v1/sessions/{sessionId}/move/complete": ok(),
			}, []);
			const cp = cloud();
			await moveSession({ sessionId: "app-1", moveId: "m-1", target }, { source, cloud: cp });
			expect(cp.createSession.mock.calls[0][1].reasoningEffort).toBe(sent);
		}
		expect(cloudReasoningEffort(undefined)).toBeUndefined();
	});
});

describe("a cancelled move", () => {
	const manifest = { sourceSessionId: "cloud-1", sourceLabel: "AO Cloud", branch: "feat/login", tip: "a".repeat(40), wip: true, harness: "claude-code" };
	const pushed = { branch: "feat/login", tip: "a".repeat(40), wip: true };
	const running = { status: "running", moveId: "exp-1", branchMayBePushed: true };
	const wait = async () => undefined;

	/** Records every call by name; the move is cancelled while the one named at is answered. */
	function cancelledAt(at: string) {
		const abort = new AbortController();
		const calls: string[] = [];
		const answers = <T,>(name: string, value: T) => vi.fn(async (..._args: unknown[]) => {
			calls.push(name);
			if (name === at) abort.abort();
			return value;
		});
		const daemon = (replies: Record<string, unknown>) => {
			const answer = async (route: string) => {
				const name = route.split("/").at(-1)!;
				const data = await answers(name, replies[name] ?? {})();
				// The daemon refuses the import of a move cancelled meanwhile.
				return name === "import" && abort.signal.aborted ? fail(MOVE_CANCELLED) : ok(data);
			};
			return { POST: answer, GET: answer } as unknown as MoveDeps["source"];
		};
		return { signal: abort.signal, calls, answers, daemon };
	}

	describe.each([false, true])("to Cloud, several repositories: %s", (several) => {
		const repositories = [{ repoKey: "github.com/acme/app", url: "https://github.com/acme/app", directory: "app", main: true, tip: "a".repeat(40), wip: true }, { repoKey: "github.com/acme/api", url: "https://github.com/acme/api", directory: "api", tip: "b".repeat(40) }];

		it.each(["project", "exit-agent", "export", "artifacts", "transcript", "upload-transcript", "create", ...(several ? ["start"] : [])])("asks for nothing more after %s, and undoes nothing itself", async (at) => {
			const { signal, calls, answers, daemon } = cancelledAt(at);
			const cp = {
				createProject: answers("project", { project: { id: "cloud-new" } }), createSession: answers("create", { session: { id: "cloud-9" } }),
				getSessionStart: answers("start", { state: "starting" }), deleteSession: answers("delete", {}), createGitHubProject: vi.fn(), listProjects: vi.fn(),
			};
			const state: MoveCloudRequest = {};
			const error = await moveSession({
				sessionId: "app-1", moveId: "m-1", target: { ...target, projectId: "" }, ...(several ? { repositories: true } : {}),
				createProject: { kind: "token", repositoryKey: "github.com/acme/app", request: { displayName: "app", repositoryUrl: "https://github.com/acme/app", defaultBranch: "main" } },
			}, {
				source: daemon({ export: { ...exported, manifest: { ...manifest, ...(several ? { repositories } : {}) } }, transcript: { agentSessionId: "aid", transcriptGzip: btoa("gz") } }),
				cloud: cp as unknown as MoveDeps["cloud"], wait, signal, cloudRequest: state,
				uploadArtifacts: answers("artifacts", { importId: "imp-1", left: [] }), uploadTranscript: answers("upload-transcript", undefined),
			}).catch((failure: unknown) => failure);
			expect(error).toMatchObject({ code: MOVE_CANCELLED, rolledBack: false });
			expect(calls.at(-1)).toBe(at);
			expect((error as MoveError).pushed).toEqual(["project", "exit-agent"].includes(at) ? undefined : { ...pushed, ...(several ? { several: true } : {}) });
			// The caller deletes it before the agent here starts again.
			expect(state.cloudSessionId).toBe(["create", "start"].includes(at) ? "cloud-9" : undefined);
		});
	});

	it("still learns which session Cloud made when the create answers after the cancel", async () => {
		const abort = new AbortController();
		const state: MoveCloudRequest = {};
		const cp = cloud(async () => {
			abort.abort();
			await new Promise((resolve) => setTimeout(resolve, 20));
			return { session: { id: "cloud-late" } };
		});
		const source = fakeDaemon({ "/api/v1/sessions/{sessionId}/exit-agent": ok(), "/api/v1/sessions/{sessionId}/move/export": ok(exported) }, []);
		const error = await moveSession({ sessionId: "app-1", moveId: "m-1", target }, { source, cloud: cp, signal: abort.signal, cloudRequest: state }).catch((failure: unknown) => failure);
		expect(error).toMatchObject({ code: MOVE_CANCELLED });
		expect(state.cloudSessionId).toBe("cloud-late");
	});

	it.each(["project", "session", "export"])("ends the %s request once Cloud had its time to answer the cancel", async (hangs) => {
		vi.useFakeTimers();
		try {
			const abort = new AbortController();
			let request: AbortSignal | undefined;
			const hanging = (...args: unknown[]) => {
				request = (args.at(-1) as { signal: AbortSignal }).signal;
				return new Promise<never>(() => undefined);
			};
			const cp = { createProject: hanging, createSession: hanging, exportSessionMove: hanging } as unknown as MoveDeps["cloud"] & MoveHereDeps["cloud"];
			const source = fakeDaemon({ "/api/v1/sessions/{sessionId}/exit-agent": ok(), "/api/v1/sessions/{sessionId}/move/export": ok(exported) }, []);
			const moving = (hangs === "export"
				? moveSessionHere({ orgId: "org-1", cloudSessionId: "cloud-1", projectId: "app", moveId: "m-1", newExportId: "exp-1", cloudKeepsArtifacts: true, settings: { autoReview: false, terminateOnPrMerge: false, autoInjectReview: false, autoInjectCI: false } }, { daemon: source as unknown as MoveHereDeps["daemon"], cloud: cp, signal: abort.signal })
				: moveSession({
					sessionId: "app-1", moveId: "m-1", target: hangs === "project" ? { ...target, projectId: "" } : target,
					createProject: { kind: "token", repositoryKey: "github.com/acme/app", request: { displayName: "app", repositoryUrl: "https://github.com/acme/app", defaultBranch: "main" } },
				}, { source, cloud: cp, signal: abort.signal })).catch((failure: unknown) => failure);
			await vi.advanceTimersByTimeAsync(0);
			abort.abort();
			await vi.advanceTimersByTimeAsync(9_000);
			expect(request?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(2_000);
			expect(await moving).toMatchObject({ code: MOVE_CANCELLED });
			expect(request?.aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["clone", "export", "poll", "artifacts", "import"])("to this computer asks for nothing more after %s, and undoes nothing itself", async (at) => {
		const { signal, calls, answers, daemon } = cancelledAt(at);
		const cp = {
			exportSessionMove: answers("export", running), restartSessionAgent: answers("restart", {}), deleteSession: answers("delete", {}),
			getSessionMoveExport: answers("poll", { manifest, handoffNote: "moved", moveId: "exp-1", artifacts: { files: [{ path: "a.png", size: 1 }], complete: true } }),
		};
		const onExported = vi.fn();
		const onCloned = vi.fn();
		const local = daemon({ clone: { projectId: "app" } }) as unknown as MoveHereDeps["daemon"];
		const error = await moveSessionHere({
			orgId: "org-1", cloudSessionId: "cloud-1", moveId: "m-1", cloudKeepsArtifacts: true, settings: { autoReview: false, terminateOnPrMerge: false, autoInjectReview: false, autoInjectCI: false },
			clone: { remoteUrl: "https://github.com/acme/app", destinationParent: "~/ao/projects", repoKey: "github.com/acme/app" },
		}, { daemon: local, cloud: cp as unknown as MoveHereDeps["cloud"], wait, signal, onExported, onCloned, downloadArtifacts: answers("artifacts", { files: [], left: [] }) }).catch((failure: unknown) => failure);
		expect(error).toMatchObject({ code: MOVE_CANCELLED });
		expect(calls.at(-1)).toBe(at);
		// What the caller needs to undo it: the finished clone, and the export to cancel in Cloud.
		expect(onCloned).toHaveBeenCalledWith("app");
		expect(onExported.mock.calls).toEqual(["clone", "export"].includes(at) ? [] : [["exp-1"]]);
	});
});
