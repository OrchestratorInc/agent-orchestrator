import { describe, expect, it, vi } from "vitest";
import { boardZoneOf, isArchived } from "../agentsView";
import { CLOUD_AGENTS } from "./agents";
import { rankAgents } from "../agentPicker";
import { hostedProjectSections } from "../hostedRows";
import { workerContextActions } from "../worker-action-model";
import { archiveCloudSession, CloudTaskFilesUncertainError, launchCloudOrchestrator, transientCloudFailure, type CloudFileStartAttempt, type CloudFileStartDeps, type CloudFileStartStore, renameCloudSession, resumeCloudAgent, setCloudSessionPinned, spawnCloudWorker, unsupportedCloudAction, type CloudActionContext } from "./actions";
import type { CloudClient } from "./client";
import { CloudAuthError, CloudError } from "./errors";
import { CLOUD_HOST_ID, cloudPullRequest, cloudSessionRow, createCloudEnvironment, isCloudHost } from "./mapping";
import { STANDALONE_PROJECT } from "../projectFilter";
import { cloudAgentCatalog, cloudModelCatalog, cloudProjectDetail, cloudSpawnProjectOptions, NEW_CLOUD_PROJECT } from "./spawnSource";
import type { CloudProject, CloudProviderConnection, CloudSession } from "./types";

const kept = vi.hoisted(() => new Map<string, string>());
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => kept.get(key) ?? null,
	setItem: async (key: string, value: string) => { kept.set(key, value); },
} }));

const session = (overrides: Partial<CloudSession> = {}): CloudSession => ({
	id: "s1", orgId: "o", projectId: "p1", kind: "worker", harness: "codex", displayName: "Fix login", branch: "ao/fix",
	mode: "trusted", interfaceMode: "chat", activityState: "active", status: "working", runtimeConnected: true,
	desiredState: "running", observedState: "running", isTerminated: false, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-02T00:00:00Z", ...overrides,
});
const project = (overrides: Partial<CloudProject> = {}): CloudProject => ({
	id: "p1", orgId: "o", displayName: "web", repositoryUrl: "https://github.com/acme/web", defaultBranch: "main",
	config: { worker: { agent: "claude-code" }, orchestrator: { agent: "codex" } }, createdAt: "", updatedAt: "", ...overrides,
});
const connection = (provider: string): CloudProviderConnection => ({ id: provider, provider, label: "default", config: {}, validationState: "valid", createdAt: "", updatedAt: "" });

describe("cloud rows on the shared screens", () => {
	it("maps a cloud session onto a board row the board groups like a machine's", () => {
		const waiting = cloudSessionRow(session({ status: "needs_input", prs: [{ url: "https://github.com/acme/web/pull/7", number: 7, state: "draft", ci: "failing", review: "review_required", mergeability: "blocked", updatedAt: "" }] }));
		expect(waiting).toMatchObject({ id: "s1", projectId: "p1", status: "needs_input", harness: "codex", mode: "chat", displayName: "Fix login", isTerminated: false });
		expect(waiting.pr).toMatchObject({ number: 7, isDraft: true, ciStatus: "failing", reviewDecision: "pending", mergeability: { state: "blocked", mergeable: false } });
		expect(boardZoneOf(waiting)).toBe("needs_you");
		expect(isArchived(cloudSessionRow(session({ isTerminated: true, status: "terminated" })))).toBe(true);
	});

	it("says what a session not yet usable is waiting on", () => {
		expect(cloudSessionRow(session({ desiredState: "paused", observedState: "stopped", runtimeConnected: false })).displayStatus).toBe("Paused");
		expect(cloudSessionRow(session({ runtimeConnected: false, runtimeState: "terminated", startupError: { code: "worker_never_started", message: "Gave up", at: "" } })).displayStatus).toBe("Failed to start");
		expect(cloudSessionRow(session()).displayStatus).toBeNull();
	});

	it("lists orchestrators apart from workers and keeps unchanged rows identical between polls", () => {
		const build = createCloudEnvironment();
		const orchestrator = session({ id: "o1", kind: "orchestrator", displayName: "Orchestrator", interfaceMode: "tui" });
		const first = build([project()], [session(), orchestrator, session({ id: "gone", kind: "orchestrator", isTerminated: true })]);
		expect(first.hostId).toBe(CLOUD_HOST_ID);
		expect(first.appearance).toEqual({ symbol: "cloud" });
		expect(first.sessions.map((row) => row.id)).toEqual(["s1"]);
		expect(first.orchestrators).toEqual([expect.objectContaining({ id: "o1", projectName: "web", mode: "tui", hasRuntime: true })]);
		const second = build([project()], [{ ...session() }, { ...orchestrator }]);
		expect(second.sessions[0]).toBe(first.sessions[0]);
		expect(second.projects[0]).toBe(first.projects[0]);
		const another = project({ id: "p2", displayName: "tools" });
		const otherBot = session({ id: "o2", projectId: another.id, kind: "orchestrator" });
		const expanded = build([another, project()], [otherBot, orchestrator]);
		expect(expanded.orchestrators[1]).toBe(first.orchestrators[0]);
		const renamed = build([project(), { ...another, displayName: "cli", orchestratorMode: "v2", identity: { name: "River" } }], [orchestrator, otherBot]);
		expect(renamed.orchestrators[0]).toBe(first.orchestrators[0]);
		expect(renamed.orchestrators[1]).toMatchObject({ id: "o2", projectName: "cli", identity: { name: "River" } });
		const changed = build([project()], [session({ status: "needs_input" })]);
		expect(changed.sessions[0]).not.toBe(first.sessions[0]);
	});

	it("puts cloud projects in the Projects tab's sections, marked with the cloud environment", () => {
		const cloud = createCloudEnvironment()([project()], [session()]);
		const rows = hostedProjectSections([cloud]).flatMap((section) => section.data);
		expect(rows).toEqual([expect.objectContaining({ project: expect.objectContaining({ id: "p1", name: "web", hostId: CLOUD_HOST_ID, hostName: "Cloud", hostAppearance: { symbol: "cloud" } }) })]);
	});

	it("keeps a standalone agent's own project out of the Projects tab and shows its session as standalone", () => {
		const build = createCloudEnvironment();
		const agent = project({ id: "a1", displayName: "Fix login", repositoryUrl: "https://scratch.ao.local/a1", standaloneAgent: true });
		const first = build([project(), agent], [session(), session({ id: "s2", projectId: "a1" })]);
		expect(first.projects.map((row) => row.id)).toEqual(["p1"]);
		expect(hostedProjectSections([first]).flatMap((section) => section.data).map((row) => row.project.id)).toEqual(["p1"]);
		// No project id, as a machine's standalone session has none: the board calls it Standalone.
		expect(first.sessions.map((row) => [row.id, row.projectId])).toEqual([["s1", "p1"], ["s2", ""]]);
		const second = build([project(), agent], [session(), session({ id: "s2", projectId: "a1" })]);
		expect(second.sessions[1]).toBe(first.sessions[1]);
	});

	it("maps the PR summary like the daemon's", () => {
		expect(cloudPullRequest({ url: "u", number: 1, state: "merged", ci: "passing", review: "approved", mergeability: "mergeable", updatedAt: "" }))
			.toMatchObject({ state: "merged", ciStatus: "passing", reviewDecision: "approved", mergeability: { mergeable: true } });
		expect(isCloudHost(CLOUD_HOST_ID)).toBe(true);
		expect(isCloudHost("h_123")).toBe(false);
	});

	it("offers pin and rename on a cloud row as on a local one", () => {
		const ids = (cloud: boolean, pinned = false) => workerContextActions({ pinned, terminated: false, stopped: false, hasPr: true, cloud }).map((action) => action.id);
		expect(ids(true)).toEqual(["open", "pin", "rename", "openPr", "delete"]);
		expect(ids(true)).toEqual(ids(false));
		expect(ids(true, true)).toContain("unpin");
	});

	it("carries the person's pin onto the board row", () => {
		expect(cloudSessionRow(session({ pinned: true, pinnedAt: "2026-11-05T10:00:00Z" }))).toMatchObject({ isPinned: true, pinnedAt: "2026-11-05T10:00:00Z" });
		expect(cloudSessionRow(session())).toMatchObject({ isPinned: false, pinnedAt: null });
	});
});

function context(overrides: Partial<CloudActionContext> = {}, client: Partial<CloudClient> = {}): CloudActionContext {
	return {
		client: client as CloudClient,
		org: { id: "o", slug: "o", displayName: "Acme", role: "owner" },
		projects: [project()],
		connections: [connection("claude-code"), connection("codex")],
		chatHarnesses: ["claude-code", "codex", "cursor"],
		upsertSession: vi.fn(),
		refreshSessions: vi.fn(async () => {}),
		...overrides,
	};
}

describe("board actions on cloud rows", () => {
	it("spawns a worker with the sheet's request id, Chat where the agent supports it", async () => {
		const createSession = vi.fn(async (..._args: unknown[]) => ({ session: session({ id: "new" }) }));
		const ctx = context({}, { createSession: createSession as never });
		const row = await spawnCloudWorker(ctx, { projectId: "p1", prompt: "Fix the login bug\nand add a test", harness: "codex", mode: "chat", clientRequestId: "req-1" });
		expect(createSession).toHaveBeenCalledWith("o", { projectId: "p1", kind: "worker", harness: "codex", displayName: "Fix the login bug", prompt: "Fix the login bug\nand add a test", interfaceMode: "chat" }, "req-1");
		expect(row.id).toBe("new");
		expect(ctx.upsertSession).toHaveBeenCalled();
	});

	it("defaults to the project's worker agent and to the terminal for an agent without Chat", async () => {
		const createSession = vi.fn(async (..._args: unknown[]) => ({ session: session() }));
		await spawnCloudWorker(context({ connections: [connection("opencode"), connection("claude-code")] }, { createSession: createSession as never }), { projectId: "p1", prompt: "x" });
		expect(createSession.mock.calls[0][1]).toMatchObject({ harness: "claude-code", interfaceMode: "chat" });
		await spawnCloudWorker(context({}, { createSession: createSession as never }), { projectId: "p1", prompt: "x", harness: "opencode" });
		expect(createSession.mock.calls[1][1]).toMatchObject({ harness: "opencode", interfaceMode: "tui" });
	});

	// Only the first message ran with the picked mode; the chat's next ones ran with full permissions.
	it("keeps the picked permission mode for the chat it starts, and a retry keeps one changed there since", async () => {
		kept.clear();
		const ctx = context({}, { createSession: vi.fn(async () => ({ session: session({ id: "new" }) })) as never });
		const request = { projectId: "p1", prompt: "x", harness: "codex", model: "gpt-5", approvalMode: "accept-edits" as const, clientRequestId: "req-1" };
		await spawnCloudWorker(ctx, request);
		expect(Object.fromEntries(kept)).toEqual({ "ao.cloud.turnSettings.o.new.codex": JSON.stringify({ approvalMode: "accept-edits" }) });
		kept.set("ao.cloud.turnSettings.o.new.codex", JSON.stringify({ approvalMode: "default" }));
		await spawnCloudWorker(ctx, request);
		expect(JSON.parse(kept.get("ao.cloud.turnSettings.o.new.codex") ?? "{}")).toEqual({ approvalMode: "default" });
	});

	it("retries without interfaceMode on a control plane that refuses it", async () => {
		const createSession = vi.fn()
			.mockRejectedValueOnce(new CloudError("bad", { status: 400, code: "invalid_request" }))
			.mockResolvedValueOnce({ session: session() });
		await spawnCloudWorker(context({}, { createSession: createSession as never }), { projectId: "p1", prompt: "x", harness: "codex", clientRequestId: "k" });
		expect(createSession.mock.calls[1][1]).not.toHaveProperty("interfaceMode");
		expect(createSession.mock.calls[1][2]).toBe("k:legacy");
	});

	it("starts a standalone agent with no project, and lists its own project at once", async () => {
		const agent = project({ id: "a1", standaloneAgent: true, config: {} });
		const createStandaloneAgent = vi.fn(async (..._args: unknown[]) => ({ project: agent, session: session({ id: "new", projectId: "a1" }) }));
		const createSession = vi.fn();
		const upsertProject = vi.fn();
		const ctx = context({ upsertProject }, { createStandaloneAgent: createStandaloneAgent as never, createSession: createSession as never });
		const row = await spawnCloudWorker(ctx, { standalone: true, prompt: "Draft the release notes", harness: "claude-code", model: "opus", approvalMode: "auto", clientRequestId: "req-1" });
		expect(createStandaloneAgent).toHaveBeenCalledWith("o", { harness: "claude-code", displayName: "Draft the release notes", prompt: "Draft the release notes", model: "opus", approvalMode: "auto", interfaceMode: "chat" }, "req-1");
		expect(createSession).not.toHaveBeenCalled();
		expect(upsertProject).toHaveBeenCalledWith(agent);
		expect(ctx.upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "new", projectId: "a1" }));
		expect(row).toMatchObject({ id: "new", projectId: "" });
	});

	it("gives a standalone agent the first connected agent, never a project's, and retries it without interfaceMode", async () => {
		const createStandaloneAgent = vi.fn()
			.mockRejectedValueOnce(new CloudError("bad", { status: 400, code: "invalid_request" }))
			.mockResolvedValueOnce({ project: project({ id: "a1", standaloneAgent: true }), session: session({ projectId: "a1" }) });
		// p1's worker agent is claude-code; with no project, codex comes first.
		await spawnCloudWorker(context({}, { createStandaloneAgent: createStandaloneAgent as never }), { standalone: true, projectId: "p1", prompt: "x", clientRequestId: "k" });
		expect(createStandaloneAgent.mock.calls[0][1]).toMatchObject({ harness: "codex", interfaceMode: "chat" });
		expect(createStandaloneAgent.mock.calls[1][1]).not.toHaveProperty("interfaceMode");
		expect(createStandaloneAgent.mock.calls[1][2]).toBe("k:legacy");
	});

	describe("a task that starts with files", () => {
		// "hello" and "hi" as base64.
		const files = [{ name: "notes.txt", mimeType: "text/plain", data: "aGVsbG8=" }, { mimeType: "image/png", data: "aGk=" }];
		const withFiles = { id: "o", slug: "o", displayName: "Acme", role: "owner", offering: { providers: [], defaultProvider: "", billingMode: "off" as const, kind: "none" as const, features: [], maxAttachmentBytes: 1024 } };
		const offline = () => new CloudError("Couldn't reach Orchestrator Cloud.", { status: 0 });
		type Upload = { name: string; sha256: string };
		const fileClient = (overrides: Partial<Record<string, unknown>> = {}) => ({
			createSession: vi.fn(async (..._args: unknown[]) => ({ session: session({ id: "new" }) })),
			createStandaloneAgent: vi.fn(async (..._args: unknown[]) => ({ project: project({ id: "a1", standaloneAgent: true }), session: session({ id: "new", projectId: "a1" }) })),
			uploadAttachment: vi.fn(async (_org: string, _session: string, input: Upload) => ({ id: `att-${input.name}`, fileName: input.name, contentType: "", size: 1 })),
			sendMessage: vi.fn(async (..._args: unknown[]) => ({ event: {} })),
			deleteSession: vi.fn(async () => ({ session: { id: "new" } })),
			...overrides,
		});
		const memoryStore = (): CloudFileStartStore => {
			const held = new Map<string, CloudFileStartAttempt>();
			return { get: async (id) => held.get(id), set: async (id, attempt) => { held.set(id, { ...attempt }); }, delete: async (id) => { held.delete(id); } };
		};
		const fileDeps = (overrides: Partial<CloudFileStartDeps> = {}): CloudFileStartDeps => ({
			sha256: async (bytes) => `sha-${bytes.byteLength}`,
			attempts: memoryStore(),
			sleep: vi.fn(async () => {}),
			whenActive: vi.fn(async () => {}),
			...overrides,
		});
		const fileContext = (client: ReturnType<typeof fileClient>, overrides: Partial<CloudActionContext> = {}) => context({ org: withFiles, files: fileDeps(), ...overrides }, client as never);
		const names = (client: ReturnType<typeof fileClient>) => client.uploadAttachment.mock.calls.map((call) => (call[2] as Upload).name);

		it("creates the Chat session without its prompt, uploads the files one at a time, then sends the brief with them", async () => {
			kept.clear();
			const client = fileClient();
			const progress = vi.fn();
			const row = await spawnCloudWorker(fileContext(client), { projectId: "p1", prompt: "Read these", harness: "codex", model: "gpt-5", effort: "high", approvalMode: "auto", attachments: files, clientRequestId: "req-1", onProgress: progress });
			expect(row.id).toBe("new");
			const [, body, key] = client.createSession.mock.calls[0] as [string, Record<string, unknown>, string];
			expect(body).toMatchObject({ projectId: "p1", kind: "worker", harness: "codex", prompt: "", interfaceMode: "chat", displayName: "Read these" });
			expect(key).toMatch(/^req-1:files:/);
			expect(client.uploadAttachment.mock.calls.map((call) => [call[1], (call[2] as Upload).name, (call[2] as Upload).sha256])).toEqual([["new", "notes.txt", "sha-5"], ["new", "attachment-2", "sha-2"]]);
			expect(client.sendMessage).toHaveBeenCalledWith("o", "new", { text: "Read these", attachmentIds: ["att-notes.txt", "att-attachment-2"], model: "gpt-5", reasoningEffort: "high", approvalMode: "auto" }, `${key}:brief`);
			expect(JSON.parse(kept.get("ao.cloud.turnSettings.o.new.codex") ?? "{}")).toEqual({ approvalMode: "auto" });
			expect(progress.mock.calls.map((call) => call[0])).toEqual([{ uploaded: 0, total: 2 }, { uploaded: 1, total: 2 }, { uploaded: 2, total: 2 }]);
			expect(client.deleteSession).not.toHaveBeenCalled();
		});

		it("sends one file only after the one before it went up", async () => {
			let release!: () => void;
			const first = new Promise<void>((resolve) => { release = resolve; });
			const uploadAttachment = vi.fn(async (_org: string, _session: string, input: Upload) => {
				if (input.name === "notes.txt") await first;
				return { id: `att-${input.name}`, fileName: input.name, contentType: "", size: 1 };
			});
			const client = fileClient({ uploadAttachment });
			const pending = spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "codex", attachments: files });
			await vi.waitFor(() => expect(uploadAttachment).toHaveBeenCalledTimes(1));
			await Promise.resolve();
			expect(uploadAttachment).toHaveBeenCalledTimes(1);
			release();
			await pending;
			expect(uploadAttachment).toHaveBeenCalledTimes(2);
		});

		it("starts a standalone agent with files the same way, named after its first file when it has no prompt", async () => {
			const client = fileClient();
			const upsertProject = vi.fn();
			const row = await spawnCloudWorker(fileContext(client, { upsertProject }), { standalone: true, harness: "claude-code", attachments: files.slice(0, 1) });
			expect(client.createStandaloneAgent.mock.calls[0][1]).toMatchObject({ prompt: "", interfaceMode: "chat", displayName: "notes.txt" });
			expect(client.createSession).not.toHaveBeenCalled();
			expect(client.sendMessage).toHaveBeenCalledWith("o", "new", { text: "", attachmentIds: ["att-notes.txt"] }, expect.stringMatching(/:brief$/));
			expect(upsertProject).toHaveBeenCalled();
			expect(row).toMatchObject({ id: "new", projectId: "" });
		});

		it("refuses files the organization, the interface or the size can't take, before creating anything", async () => {
			const client = fileClient();
			await expect(spawnCloudWorker(context({ files: fileDeps() }, client as never), { projectId: "p1", harness: "codex", attachments: files })).rejects.toThrow(/plan doesn't take attachments/);
			await expect(spawnCloudWorker(fileContext(client, { files: undefined }), { projectId: "p1", harness: "codex", attachments: files })).rejects.toThrow(/plan doesn't take attachments/);
			await expect(spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "codex", mode: "tui", attachments: files })).rejects.toThrow(/only in Chat. Switch/);
			await expect(spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "opencode", attachments: files })).rejects.toThrow(/doesn't run in on Cloud/);
			const big = { name: "big.bin", mimeType: "application/octet-stream", data: btoa("x".repeat(2048)) };
			await expect(spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "codex", attachments: [big] })).rejects.toThrow(/big.bin is over 1 KB/);
			// A final refusal: the page starts the next try under a new request id.
			const refusal = await spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "codex", mode: "tui", attachments: files }).catch((error: unknown) => error);
			expect((refusal as { cause?: { status?: number } }).cause?.status).toBe(400);
			expect(client.createSession).not.toHaveBeenCalled();
		});

		it("deletes a session started in the terminal, and one a file was refused for", async () => {
			const terminal = fileClient({ createSession: vi.fn(async () => ({ session: session({ id: "new", interfaceMode: "tui" }) })) });
			await expect(spawnCloudWorker(fileContext(terminal), { projectId: "p1", harness: "codex", attachments: files })).rejects.toThrow(/started this task in the terminal/);
			expect(terminal.uploadAttachment).not.toHaveBeenCalled();
			expect(terminal.deleteSession).toHaveBeenCalledWith("o", "new");

			const refused = fileClient({ uploadAttachment: vi.fn(async () => { throw new CloudError("That type of file can't be attached.", { status: 415 }); }) });
			const deps = fileDeps();
			await expect(spawnCloudWorker(fileContext(refused, { files: deps }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "r" })).rejects.toThrow(/can't be attached/);
			// A refusal is not tried again.
			expect(refused.uploadAttachment).toHaveBeenCalledTimes(1);
			expect(refused.sendMessage).not.toHaveBeenCalled();
			expect(refused.deleteSession).toHaveBeenCalledWith("o", "new");
			expect(await deps.attempts!.get("r")).toBeUndefined();
		});

		it("tries a dropped or overloaded step again, once the app is back in the foreground", async () => {
			const uploadAttachment = vi.fn()
				.mockRejectedValueOnce(offline())
				.mockRejectedValueOnce(new CloudError("busy", { status: 503, retryAfterMs: 60_000 }))
				.mockImplementation(async (_org: string, _session: string, input: Upload) => ({ id: `att-${input.name}`, fileName: input.name, contentType: "", size: 1 }));
			const createSession = vi.fn().mockRejectedValueOnce(new CloudError("slow", { status: 504 })).mockResolvedValue({ session: session({ id: "new" }) });
			const client = fileClient({ uploadAttachment, createSession });
			const deps = fileDeps();
			await spawnCloudWorker(fileContext(client, { files: deps }), { projectId: "p1", harness: "codex", attachments: files.slice(0, 1), clientRequestId: "r" });
			// The create's retry is the same request.
			expect(createSession.mock.calls[1][2]).toBe(createSession.mock.calls[0][2]);
			expect(uploadAttachment).toHaveBeenCalledTimes(3);
			// A Retry-After is honored up to a cap; the app is in the foreground before each retry.
			expect((deps.sleep as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])).toEqual([1_000, 1_000, 15_000]);
			expect(deps.whenActive).toHaveBeenCalledTimes(3);
			expect(client.deleteSession).not.toHaveBeenCalled();
		});

		it("never retries a sign-in that ended or the plan's limit", async () => {
			for (const failure of [new CloudAuthError("expired", { status: 401 }), new CloudError("limit", { status: 429, code: "WINDOW_LIMIT_REACHED" })]) {
				const createSession = vi.fn(async () => { throw failure; });
				const deps = fileDeps();
				await expect(spawnCloudWorker(fileContext(fileClient({ createSession }), { files: deps }), { projectId: "p1", harness: "codex", attachments: files })).rejects.toThrow();
				expect(createSession).toHaveBeenCalledTimes(1);
				expect(deps.sleep).not.toHaveBeenCalled();
			}
		});

		it("deletes the session when a file still can't go up after its retries", async () => {
			const client = fileClient({ uploadAttachment: vi.fn(async () => { throw offline(); }) });
			const deps = fileDeps();
			const error = await spawnCloudWorker(fileContext(client, { files: deps }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "r" }).catch((cause: unknown) => cause);
			expect(client.uploadAttachment).toHaveBeenCalledTimes(3);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toMatch(/Couldn't reach Orchestrator Cloud/);
			expect(client.deleteSession).toHaveBeenCalledWith("o", "new");
			expect(await deps.attempts!.get("r")).toBeUndefined();
		});

		it("keeps a session whose brief went unanswered, and a retry replays the brief without uploading again", async () => {
			const sendMessage = vi.fn()
				.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline())
				.mockResolvedValue({ event: {} });
			const client = fileClient({ sendMessage });
			const deps = fileDeps();
			const ctx = fileContext(client, { files: deps });
			const first = await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "retry-1" }).catch((cause: unknown) => cause);
			// It may have started the task: not deleted, and no status, so the page keeps the request id.
			expect(first).toBeInstanceOf(CloudTaskFilesUncertainError);
			expect((first as { status?: number }).status).toBeUndefined();
			expect(client.deleteSession).not.toHaveBeenCalled();
			await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "retry-1" });
			expect(client.createSession.mock.calls[1][2]).toBe(client.createSession.mock.calls[0][2]);
			expect(client.uploadAttachment).toHaveBeenCalledTimes(2);
			expect(new Set(sendMessage.mock.calls.map((call) => call[3])).size).toBe(1);
			expect(sendMessage.mock.calls[3][2]).toMatchObject({ attachmentIds: ["att-notes.txt", "att-attachment-2"] });
			// Kept after it started, for a Start from a draft that outlives it.
			expect(await deps.attempts!.get("retry-1")).toMatchObject({ sessionId: "new", attachmentIds: ["att-notes.txt", "att-attachment-2"] });
		});

		it("returns the same task when a finished start is sent again from its draft", async () => {
			const client = fileClient();
			const ctx = fileContext(client);
			const request = { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "done-1" };
			await spawnCloudWorker(ctx, request);
			// The app closed before the page cleared the draft; its Start comes again.
			const again = await spawnCloudWorker(ctx, request);
			expect(again.id).toBe("new");
			expect(client.createSession.mock.calls[1][2]).toBe(client.createSession.mock.calls[0][2]);
			expect(client.uploadAttachment).toHaveBeenCalledTimes(2);
			expect(client.sendMessage.mock.calls[1][3]).toBe(client.sendMessage.mock.calls[0][3]);
			expect(client.deleteSession).not.toHaveBeenCalled();
		});

		it("runs two Starts with one request id one after the other, so both get the same task", async () => {
			const client = fileClient();
			const ctx = fileContext(client);
			const request = { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "twice" };
			// Two open pages (or a second tap) send the same request before the first answers.
			const [first, second] = await Promise.all([spawnCloudWorker(ctx, request), spawnCloudWorker(ctx, request)]);
			expect([first.id, second.id]).toEqual(["new", "new"]);
			expect(new Set(client.createSession.mock.calls.map((call) => call[2])).size).toBe(1);
			expect(client.uploadAttachment).toHaveBeenCalledTimes(2);
			expect(new Set(client.sendMessage.mock.calls.map((call) => call[3])).size).toBe(1);
			// Other request ids don't wait on each other.
			const other = fileClient();
			await Promise.all([spawnCloudWorker(fileContext(other), { ...request, clientRequestId: "a" }), spawnCloudWorker(fileContext(other), { ...request, clientRequestId: "b" })]);
			expect(new Set(other.createSession.mock.calls.map((call) => call[2])).size).toBe(2);
		});

		it("sends a replayed create with its first title, and never forgets a key a create conflicted on", async () => {
			const createSession = vi.fn()
				.mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline()).mockRejectedValueOnce(offline())
				.mockResolvedValue({ session: session({ id: "new" }) });
			const deps = fileDeps();
			const ctx = fileContext(fileClient({ createSession }), { files: deps });
			// No prompt: the first file names the task. The create goes unanswered.
			await expect(spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "t" })).rejects.toThrow();
			// The same bytes picked again under another name keep the request id.
			const renamed = [{ ...files[0], name: "renamed.txt" }, files[1]];
			await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", attachments: renamed, clientRequestId: "t" });
			expect(createSession.mock.calls[3][1]).toMatchObject({ displayName: "notes.txt" });
			expect(createSession.mock.calls[3][2]).toBe(createSession.mock.calls[0][2]);

			const conflicted = fileDeps();
			const conflict = vi.fn(async () => { throw new CloudError("That key was used for a different request.", { status: 409, code: "IDEMPOTENCY_CONFLICT" }); });
			await expect(spawnCloudWorker(fileContext(fileClient({ createSession: conflict }), { files: conflicted }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "c2" })).rejects.toThrow();
			expect(await conflicted.attempts!.get("c2")).toBeDefined();
		});

		it("keeps the task when the brief's answer can't be read, and deletes it only when Cloud refuses the brief", async () => {
			const unreadable = fileClient({ sendMessage: vi.fn(async () => { throw new SyntaxError("Unexpected end of JSON input"); }) });
			const error = await spawnCloudWorker(fileContext(unreadable), { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "u" }).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(CloudTaskFilesUncertainError);
			expect(unreadable.deleteSession).not.toHaveBeenCalled();

			const refused = fileClient({ sendMessage: vi.fn(async () => { throw new CloudError("That message can't be sent.", { status: 422 }); }) });
			await expect(spawnCloudWorker(fileContext(refused), { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "v" })).rejects.toThrow(/can't be sent/);
			expect(refused.deleteSession).toHaveBeenCalledWith("o", "new");
		});

		it("never deletes a session a resumed Start's brief may have started, even after progress saves were lost", async () => {
			// Saves: the key, the session, then each upload's progress (both lost), then the brief.
			const store = memoryStore();
			let writes = 0;
			const attempts = { ...store, set: async (id: string, attempt: CloudFileStartAttempt) => { writes += 1; if (writes === 3 || writes === 4) throw new Error("disk full"); await store.set(id, attempt); } };
			const deps = fileDeps({ attempts });
			const sendMessage = vi.fn(async (..._args: unknown[]): Promise<{ event: object }> => { throw offline(); });
			const client = fileClient({ sendMessage });
			const ctx = fileContext(client, { files: deps });
			const first = await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "b" }).catch((cause: unknown) => cause);
			expect(first).toBeInstanceOf(CloudTaskFilesUncertainError);
			expect(await store.get("b")).toMatchObject({ briefSent: true, attachmentIds: ["att-notes.txt", "att-attachment-2"] });

			// The next Start sends no file again, so no failing upload can delete the session; its brief replays as sent.
			client.uploadAttachment.mockRejectedValue(new CloudError("No", { status: 403 }));
			sendMessage.mockRejectedValueOnce(new CloudAuthError("expired", { status: 401 }));
			await expect(spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "b" })).rejects.toBeInstanceOf(CloudTaskFilesUncertainError);
			sendMessage.mockResolvedValueOnce({ event: {} });
			await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "b" });
			expect(client.uploadAttachment).toHaveBeenCalledTimes(2);
			expect(client.deleteSession).not.toHaveBeenCalled();
			expect(new Set(sendMessage.mock.calls.map((call) => JSON.stringify([call[2], call[3]]))).size).toBe(1);
		});

		it("keeps the task when a brief retry's sign-in fails after an unanswered try", async () => {
			const sendMessage = vi.fn().mockRejectedValueOnce(offline()).mockRejectedValueOnce(new CloudAuthError("expired", { status: 401 }));
			const client = fileClient({ sendMessage });
			await expect(spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "a" })).rejects.toBeInstanceOf(CloudTaskFilesUncertainError);
			expect(client.deleteSession).not.toHaveBeenCalled();
		});

		it("sends no brief when the phone can't keep that it's about to go, and deletes the session", async () => {
			const store = memoryStore();
			const attempts = { ...store, set: async (id: string, attempt: CloudFileStartAttempt) => { if (attempt.briefSent) throw new Error("disk full"); await store.set(id, attempt); } };
			const client = fileClient();
			await expect(spawnCloudWorker(fileContext(client, { files: fileDeps({ attempts }) }), { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "s" })).rejects.toThrow("its message wasn't sent");
			expect(client.sendMessage).not.toHaveBeenCalled();
			expect(client.deleteSession).toHaveBeenCalledWith("o", "new");
		});

		it("takes a brief whose key was already used as delivered, and never deletes that task", async () => {
			const sendMessage = vi.fn(async () => { throw new CloudError("That key was used for a different request.", { status: 409, code: "IDEMPOTENCY_CONFLICT" }); });
			const client = fileClient({ sendMessage });
			const row = await spawnCloudWorker(fileContext(client), { projectId: "p1", harness: "codex", prompt: "x", attachments: files, clientRequestId: "k2" });
			expect(row.id).toBe("new");
			expect(sendMessage).toHaveBeenCalledTimes(1);
			expect(client.deleteSession).not.toHaveBeenCalled();
		});

		it("resumes after the last file that went up when the session could not be deleted", async () => {
			const uploadAttachment = vi.fn()
				.mockImplementationOnce(async () => ({ id: "att-1", fileName: "notes.txt", contentType: "", size: 5 }))
				.mockRejectedValueOnce(new CloudError("Too large", { status: 413 }))
				.mockImplementation(async () => ({ id: "att-2", fileName: "attachment-2", contentType: "", size: 2 }));
			const client = fileClient({ uploadAttachment, deleteSession: vi.fn(async () => { throw offline(); }) });
			const ctx = fileContext(client);
			const first = await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "r2" }).catch((cause: unknown) => cause);
			expect(first).toBeInstanceOf(CloudTaskFilesUncertainError);
			await spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "r2" });
			expect(uploadAttachment).toHaveBeenCalledTimes(3);
			expect(client.sendMessage.mock.calls[0][2]).toMatchObject({ attachmentIds: ["att-1", "att-2"] });
		});

		it("replays an unanswered create under its key, and forgets a refused one", async () => {
			const createSession = vi.fn(async () => { throw offline(); });
			const deps = fileDeps();
			const ctx = fileContext(fileClient({ createSession }), { files: deps });
			await expect(spawnCloudWorker(ctx, { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "c" })).rejects.toThrow();
			expect(new Set(createSession.mock.calls.map((call) => (call as unknown[])[2])).size).toBe(1);
			expect(await deps.attempts!.get("c")).toBeDefined();

			const refused = vi.fn(async () => { throw new CloudError("No", { status: 403 }); });
			const refusedDeps = fileDeps();
			await expect(spawnCloudWorker(fileContext(fileClient({ createSession: refused }), { files: refusedDeps }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "c" })).rejects.toThrow();
			expect(await refusedDeps.attempts!.get("c")).toBeUndefined();
		});

		it("keeps a create's key when a refusal follows a try that went unanswered", async () => {
			// The first try may have made the session; the retry's sign-in then fails before it is sent.
			const createSession = vi.fn()
				.mockRejectedValueOnce(offline())
				.mockRejectedValueOnce(new CloudAuthError("expired", { status: 401 }));
			const deps = fileDeps();
			const client = fileClient({ createSession });
			// No status, on the error or its cause: the page keeps the request id, so its next Start reaches this attempt.
			const statusOf = (error: unknown) => (error as { status?: number }).status ?? ((error as { cause?: { status?: number } }).cause)?.status;
			const error = await spawnCloudWorker(fileContext(client, { files: deps }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "c" }).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(CloudTaskFilesUncertainError);
			expect(statusOf(error)).toBeUndefined();
			const kept = await deps.attempts!.get("c");
			expect(kept?.key).toBe(createSession.mock.calls[0][2]);

			// A later Start whose create is refused still keeps it: the earlier one may have landed.
			createSession.mockRejectedValueOnce(new CloudError("No", { status: 403 }));
			const later = await spawnCloudWorker(fileContext(client, { files: deps }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "c" }).catch((cause: unknown) => cause);
			expect(later).toBeInstanceOf(CloudTaskFilesUncertainError);
			expect(statusOf(later)).toBeUndefined();
			expect((await deps.attempts!.get("c"))?.key).toBe(kept?.key);
			expect(client.deleteSession).not.toHaveBeenCalled();
		});

		it("sends nothing when the phone can't keep the start's key", async () => {
			const broken = new Error("disk full");
			for (const attempts of [
				{ ...memoryStore(), set: async () => { throw broken; } },
				{ ...memoryStore(), get: async () => { throw broken; } },
			]) {
				const client = fileClient();
				const error = await spawnCloudWorker(fileContext(client, { files: fileDeps({ attempts }) }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "k" }).catch((cause: unknown) => cause);
				expect((error as Error).message).toBe("The phone couldn't save this start, so nothing was sent. Try again.");
				// No status: the page keeps the request id, so the next tap is the same start.
				expect((error as { status?: number }).status).toBeUndefined();
				expect(client.createSession).not.toHaveBeenCalled();
			}
		});

		it("still starts when saving its progress fails after the key is kept", async () => {
			const store = memoryStore();
			let writes = 0;
			// Every save after the key's fails but the brief's, which must be kept before the brief goes out.
			const attempts = { ...store, set: async (id: string, attempt: CloudFileStartAttempt) => { writes += 1; if (writes > 1 && !attempt.briefSent) throw new Error("disk full"); await store.set(id, attempt); } };
			const client = fileClient();
			await spawnCloudWorker(fileContext(client, { files: fileDeps({ attempts }) }), { projectId: "p1", harness: "codex", attachments: files, clientRequestId: "k" });
			expect(client.sendMessage).toHaveBeenCalledTimes(1);
		});

		it("treats only dropped, timed-out, throttled and server failures as worth another try", () => {
			expect(transientCloudFailure(offline())).toBe(true);
			expect(transientCloudFailure(new CloudError("x", { status: 408 }))).toBe(true);
			expect(transientCloudFailure(new CloudError("x", { status: 429 }))).toBe(true);
			expect(transientCloudFailure(new CloudError("x", { status: 502 }))).toBe(true);
			expect(transientCloudFailure(new CloudError("x", { status: 400 }))).toBe(false);
			expect(transientCloudFailure(new CloudError("x", { status: 0, code: "insecure_address" }))).toBe(false);
			expect(transientCloudFailure(new CloudError("x", { status: 429, code: "WEEKLY_LIMIT_REACHED" }))).toBe(false);
			expect(transientCloudFailure(new CloudAuthError("x", { status: 401 }))).toBe(false);
			expect(transientCloudFailure(Object.assign(new Error("Request cancelled"), { name: "AbortError" }))).toBe(false);
		});
	});

	it("lists a create's answer only through the writes taken before it was sent", async () => {
		const scopedWrites = { upsertSession: vi.fn(), upsertProject: vi.fn() };
		const scoped = vi.fn(() => scopedWrites);
		let answer!: (value: unknown) => void;
		const createStandaloneAgent = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
		const ctx = context({ scoped, upsertProject: vi.fn() }, { createStandaloneAgent: createStandaloneAgent as never });
		const pending = spawnCloudWorker(ctx, { standalone: true, prompt: "x", harness: "codex" });
		// Taken before the answer: the provider drops them if the organization changes meanwhile.
		await vi.waitFor(() => expect(createStandaloneAgent).toHaveBeenCalled());
		expect(scoped).toHaveBeenCalledTimes(1);
		answer({ project: project({ id: "a1", standaloneAgent: true }), session: session({ id: "new", projectId: "a1" }) });
		await pending;
		expect(scopedWrites.upsertProject).toHaveBeenCalledWith(expect.objectContaining({ id: "a1" }));
		expect(scopedWrites.upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "new" }));
		expect(ctx.upsertProject).not.toHaveBeenCalled();
		expect(ctx.upsertSession).not.toHaveBeenCalled();

		// A project's worker goes the same way.
		const createSession = vi.fn(async () => ({ session: session({ id: "w1" }) }));
		const projectCtx = context({ scoped }, { createSession: createSession as never });
		await spawnCloudWorker(projectCtx, { projectId: "p1", prompt: "x", harness: "codex" });
		expect(scopedWrites.upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "w1" }));
		expect(projectCtx.upsertSession).not.toHaveBeenCalled();
	});

	it("refuses what a cloud task cannot take, in words a person can act on", async () => {
		await expect(spawnCloudWorker(context(), {})).rejects.toThrow(/cloud project/);
		await expect(spawnCloudWorker(context({ connections: [] }), { projectId: "p1" })).rejects.toThrow(/Connect a coding agent/);
		await expect(spawnCloudWorker(context({ org: null }), { projectId: "p1" })).rejects.toThrow(/Sign in/);
		expect(() => unsupportedCloudAction("merge")).toThrow(/GitHub/);
	});

	it("renames through the control plane and keeps its answer", async () => {
		const renamed = session({ displayName: "Fix the login" });
		const renameSession = vi.fn(async () => ({ session: renamed }));
		const upsertSession = vi.fn();
		await renameCloudSession(context({ upsertSession }, { renameSession: renameSession as never }), "s1", "Fix the login");
		expect(renameSession).toHaveBeenCalledWith("o", "s1", "Fix the login");
		expect(upsertSession).toHaveBeenCalledWith(renamed);
	});

	it("moves a pinned row at once, and back when the control plane refuses", async () => {
		const listed = session();
		const upsertSession = vi.fn();
		const pinSession = vi.fn(async () => ({ sessionId: listed.id, pinned: true, pinnedAt: "2026-11-05T10:00:00Z" }));
		await setCloudSessionPinned(context({ sessions: [listed], upsertSession }, { pinSession: pinSession as never }), listed.id, true);
		expect(upsertSession.mock.calls[0][0]).toMatchObject({ pinned: true });
		expect(upsertSession.mock.calls.at(-1)?.[0]).toMatchObject({ pinned: true, pinnedAt: "2026-11-05T10:00:00Z" });

		upsertSession.mockClear();
		const unpinSession = vi.fn(async () => { throw new CloudError("Not a member.", { status: 403, code: "forbidden" }); });
		const pinnedRow = session({ pinned: true, pinnedAt: "2026-11-05T10:00:00Z" });
		await expect(setCloudSessionPinned(context({ sessions: [pinnedRow], upsertSession }, { unpinSession: unpinSession as never }), pinnedRow.id, false)).rejects.toThrow("Not a member.");
		expect(upsertSession.mock.calls[0][0]).toMatchObject({ pinned: false });
		expect(upsertSession.mock.calls.at(-1)?.[0]).toBe(pinnedRow);
	});

	it("turns a control-plane refusal into its message, never a pairing complaint", async () => {
		const deleteSession = vi.fn(async () => { throw new CloudError("Not a member.", { status: 403, code: "forbidden" }); });
		const failure = await archiveCloudSession(context({}, { deleteSession: deleteSession as never }), "s1").catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(failure).not.toBeInstanceOf(CloudError);
		expect((failure as Error).message).toBe("Not a member.");
		expect(failure).not.toHaveProperty("status");
	});

	// The board's Resume agent, for an agent that exited or crashed in a live
	// session: waking the sandbox alone left the agent stopped.
	it("resumes an exited agent by restarting it in its woken sandbox", async () => {
		const calls: string[] = [];
		const resumeSession = vi.fn(async () => { calls.push("wake"); return { session: { id: "s1" } }; });
		const restartSessionAgent = vi.fn(async () => { calls.push("restart"); return { requested: true }; });
		const ctx = context({}, { resumeSession: resumeSession as never, restartSessionAgent: restartSessionAgent as never });
		await resumeCloudAgent(ctx, "s1");
		expect(calls).toEqual(["wake", "restart"]);
		expect(restartSessionAgent).toHaveBeenCalledWith("o", "s1");
		expect(ctx.refreshSessions).toHaveBeenCalled();

		const running = context({}, { resumeSession: resumeSession as never, restartSessionAgent: vi.fn(async () => ({ requested: false })) as never });
		await expect(resumeCloudAgent(running, "s1")).rejects.toThrow("The agent is already running.");
		expect(running.refreshSessions).toHaveBeenCalled();
	});

	it("starts a project's orchestrator with its configured agent", async () => {
		const createSession = vi.fn(async (..._args: unknown[]) => ({ session: session({ id: "o1", kind: "orchestrator" }) }));
		const link = await launchCloudOrchestrator(context({}, { createSession: createSession as never }), "p1", "chat");
		expect(createSession.mock.calls[0][1]).toEqual({ projectId: "p1", kind: "orchestrator", harness: "codex", displayName: "Orchestrator", prompt: "", interfaceMode: "chat" });
		expect(link).toMatchObject({ id: "o1", projectName: "web" });
	});

	// A project keeps one orchestrator until it is archived; asking for a second
	// was refused with "The resource conflicts with an existing record."
	it("opens the project's orchestrator whose sandbox is asleep instead of starting a second", async () => {
		const asleep = session({ id: "o1", kind: "orchestrator", runtimeConnected: false, desiredState: "paused", observedState: "stopped" });
		const createSession = vi.fn();
		const link = await launchCloudOrchestrator(context({ sessions: [session(), asleep] }, { createSession: createSession as never }), "p1", "chat");
		expect(createSession).not.toHaveBeenCalled();
		expect(link).toMatchObject({ id: "o1", projectName: "web", hasRuntime: false });
	});

	it("starts a new orchestrator when the project's only one is archived or another project's", async () => {
		const createSession = vi.fn(async (..._args: unknown[]) => ({ session: session({ id: "o2", kind: "orchestrator" }) }));
		const sessions = [session({ id: "o1", kind: "orchestrator", isTerminated: true }), session({ id: "x1", kind: "orchestrator", projectId: "p2" })];
		const link = await launchCloudOrchestrator(context({ sessions }, { createSession: createSession as never }), "p1", "chat");
		expect(createSession).toHaveBeenCalledTimes(1);
		expect(link.id).toBe("o2");
	});

	it("opens the orchestrator another device started when the listing was behind", async () => {
		const createSession = vi.fn(async () => { throw new CloudError("The resource conflicts with an existing record.", { status: 409, code: "conflict" }); });
		const listSessions = vi.fn(async () => ({ items: [session({ id: "o9", kind: "orchestrator" })], page: { hasMore: false } }));
		const ctx = context({ sessions: [] }, { createSession: createSession as never, listSessions: listSessions as never });
		const link = await launchCloudOrchestrator(ctx, "p1", "chat");
		expect(listSessions).toHaveBeenCalledWith("o", { projectId: "p1", cursor: undefined });
		expect(link).toMatchObject({ id: "o9", projectName: "web" });
		expect(ctx.upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "o9" }));
	});

	it("looks past the first page for the orchestrator a stale listing missed", async () => {
		const createSession = vi.fn(async () => { throw new CloudError("The resource conflicts with an existing record.", { status: 409, code: "conflict" }); });
		const listSessions = vi.fn(async (_org: string, list: { cursor?: string }) => list.cursor === "page2"
			? { items: [session({ id: "o9", kind: "orchestrator" })], page: { hasMore: false } }
			: { items: [session({ id: "w1" })], page: { hasMore: true, nextCursor: "page2" } });
		const link = await launchCloudOrchestrator(context({ sessions: [] }, { createSession: createSession as never, listSessions: listSessions as never }), "p1", "chat");
		expect(listSessions).toHaveBeenCalledWith("o", { projectId: "p1", cursor: "page2" });
		expect(link.id).toBe("o9");
	});

	it("lists a launched or recovered orchestrator only through the writes taken before the create", async () => {
		const scopedWrites = { upsertSession: vi.fn(), upsertProject: vi.fn() };
		const scoped = vi.fn(() => scopedWrites);
		const created = context({ sessions: [], scoped }, { createSession: vi.fn(async () => ({ session: session({ id: "o1", kind: "orchestrator" }) })) as never });
		await launchCloudOrchestrator(created, "p1", "chat");
		expect(scopedWrites.upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "o1" }));
		expect(created.upsertSession).not.toHaveBeenCalled();

		const createSession = vi.fn(async () => { throw new CloudError("The resource conflicts with an existing record.", { status: 409, code: "conflict" }); });
		const listSessions = vi.fn(async () => ({ items: [session({ id: "o9", kind: "orchestrator" })], page: { hasMore: false } }));
		const recovered = context({ sessions: [], scoped }, { createSession: createSession as never, listSessions: listSessions as never });
		await launchCloudOrchestrator(recovered, "p1", "chat");
		expect(scopedWrites.upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "o9" }));
		expect(recovered.upsertSession).not.toHaveBeenCalled();
		expect(scoped).toHaveBeenCalledTimes(2);
	});

	it("still reports a conflict it cannot explain with a live orchestrator", async () => {
		const createSession = vi.fn(async () => { throw new CloudError("The resource conflicts with an existing record.", { status: 409, code: "conflict" }); });
		const listSessions = vi.fn(async () => ({ items: [], page: { hasMore: false } }));
		await expect(launchCloudOrchestrator(context({ sessions: [] }, { createSession: createSession as never, listSessions: listSessions as never }), "p1", "chat"))
			.rejects.toThrow("The resource conflicts with an existing record.");
		const failingList = vi.fn(async () => { throw new CloudError("down", { status: 503 }); });
		await expect(launchCloudOrchestrator(context({ sessions: [] }, { createSession: createSession as never, listSessions: failingList as never }), "p1", "chat"))
			.rejects.toThrow("The resource conflicts with an existing record.");
	});
});

describe("spawn sheet sources", () => {
	it("offers a standalone agent on Cloud only where the control plane does, before a new cloud project", () => {
		const listed = [{ id: "p1", label: "web", icon: "folder" as const }];
		expect(cloudSpawnProjectOptions(listed, true).map((item) => [item.id, item.sectionBreakBefore ?? false])).toEqual([
			["p1", false], [STANDALONE_PROJECT, true], [NEW_CLOUD_PROJECT, false],
		]);
		expect(cloudSpawnProjectOptions(listed, true)[1]).toMatchObject({ label: "Standalone agent", icon: "message-square-plus" });
		expect(cloudSpawnProjectOptions(listed, false).map((item) => [item.id, item.sectionBreakBefore ?? false])).toEqual([["p1", false], [NEW_CLOUD_PROJECT, true]]);
		expect(cloudSpawnProjectOptions([], true).map((item) => [item.id, item.sectionBreakBefore])).toEqual([[STANDALONE_PROJECT, false], [NEW_CLOUD_PROJECT, false]]);
	});

	it("offers only the agents this account has connected", () => {
		const catalog = cloudAgentCatalog([connection("codex"), connection("claude-code")], ["claude-code", "codex", "grok"]);
		// Every agent Cloud runs (the desktop's list), connected or not.
		expect(catalog.supported.map((agent) => agent.id)).toEqual([...CLOUD_AGENTS]);
		expect(cloudAgentCatalog([], ["claude-code", "codex"]).supported.map((agent) => agent.id)).not.toContain("grok");
		expect(catalog.authorized.map((agent) => agent.id)).toEqual(["claude-code", "codex"]);
		// The picker lists selectable agents only: an unconnected one is not offered.
		expect(rankAgents(catalog).filter((agent) => agent.selectable).map((agent) => agent.id)).toEqual(["claude-code", "codex"]);
		expect(rankAgents(catalog).find((agent) => agent.id === "cursor")).toMatchObject({ availability: "needs-auth", selectable: false });
	});

	it("reads a project's worker defaults and the agent's models", () => {
		expect(cloudProjectDetail(project({ config: { worker: { agent: "codex", agentConfig: { model: "gpt-5", permissions: "default" } } } }))).toMatchObject({ agent: "codex", config: { worker: { agent: "codex", agentConfig: { model: "gpt-5", permissions: "default" } } } });
		expect(cloudModelCatalog("codex", { models: [{ id: "m", displayName: "Model", default: true }] }, new Date(0))).toMatchObject({
			agentId: "codex", selectionMode: "catalog", models: [{ id: "m", label: "Model", isDefault: true }],
		});
	});
});
