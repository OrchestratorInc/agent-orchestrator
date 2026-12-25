import { describe, expect, it, vi } from "vitest";
import { CloudCpError } from "./cloud-cp";
import { type MoveCloudRequest, type MoveDeps, MoveError, type MoveHereDeps, moveSession, moveSessionHere } from "./move-session";

const EXIT = "POST /api/v1/sessions/{sessionId}/exit-agent";
const EXPORT = "POST /api/v1/sessions/{sessionId}/move/export";
const COMPLETE = "POST /api/v1/sessions/{sessionId}/move/complete";
const RESUME = "POST /api/v1/sessions/{sessionId}/resume-agent";
const IMPORT = "POST /api/v1/sessions/move/import";
const STATE = "/api/v1/projects/{id}/orchestrator/state";

type Reply = { data?: unknown; error?: unknown; response?: { status: number } };
const ok = (data: unknown = {}): Reply => ({ data });
const refuse = (code: string, status = 409): Reply => ({ error: { code, message: code }, response: { status } });

function daemon(replies: Record<string, Reply | (() => Reply)>, calls: string[]) {
	const on = (method: string) => vi.fn(async (route: string, init?: unknown) => {
		const key = `${method} ${route}`;
		calls.push(key);
		const reply = replies[key];
		if (!reply) throw new Error(`unexpected ${key}`);
		return { ...(typeof reply === "function" ? reply() : reply), init };
	});
	return { GET: on("GET"), POST: on("POST"), PUT: on("PUT"), DELETE: on("DELETE") };
}

const state = { routines: [{ name: "Morning" }], followUps: [], settings: { objective: "Ship" }, leftOut: ["about a worker"] };
const { leftOut: _, ...carried } = state;
const wait = async () => undefined;

describe("moving an orchestrator to Cloud", () => {
	const exported = { manifest: { branch: "", tip: "", wip: false, repoKey: "", harness: "claude-code", mode: "chat", displayName: "Ops" }, handoffNote: "note", changes: 0, conversationOnly: true };
	const input = {
		sessionId: "o-1", moveId: "m-1", target: { orgId: "org", projectId: "twin", harness: "claude-code", chat: true },
		orchestrator: { projectId: "ops", name: "Ops", adoptWorkers: ["cloud-w1"] },
	};
	const replies = { [EXIT]: ok(), [EXPORT]: ok(exported), [`GET ${STATE}`]: ok(state), [COMPLETE]: ok(), [RESUME]: ok() };
	const cloud = (put: () => Promise<unknown> = async () => state) => ({
		createSession: vi.fn(async () => ({ session: { id: "c-1" } })),
		deleteSession: vi.fn(async () => ({})),
		putOrchestratorState: vi.fn(put),
	}) as unknown as MoveDeps["cloud"] & Record<"createSession" | "deleteSession" | "putOrchestratorState", ReturnType<typeof vi.fn>>;

	it("carries the conversation, rules and routines, adopts Cloud's workers, and ends here last", async () => {
		const calls: string[] = [];
		const source = daemon(replies, calls);
		const cp = cloud(async () => {
			expect(calls).not.toContain(COMPLETE);
			return state;
		});
		const moved = await moveSession(input, { source: source as unknown as MoveDeps["source"], cloud: cp, wait });
		expect(moved).toMatchObject({ projectId: "twin", sessionId: "c-1" });
		// Read once nothing here changes it any more.
		expect(calls).toEqual([EXIT, EXPORT, `GET ${STATE}`, COMPLETE]);
		expect(source.POST.mock.calls[1][1]).toMatchObject({ body: { moveId: "m-1", conversationOnly: true } });
		const request = cp.createSession.mock.calls[0][1];
		expect(request).toMatchObject({ projectId: "twin", kind: "orchestrator", interfaceMode: "chat" });
		expect(request).not.toHaveProperty("branch");
		expect(request).not.toHaveProperty("repositories");
		expect(cp.putOrchestratorState).toHaveBeenCalledWith("org", "twin", { ...carried, adoptWorkers: ["cloud-w1"] });
	});

	it("goes by its project's name where the session has none", async () => {
		const cp = cloud();
		const unnamed = { ...exported, manifest: { ...exported.manifest, displayName: "" } };
		await moveSession(input, { source: daemon({ ...replies, [EXPORT]: ok(unnamed) }, []) as unknown as MoveDeps["source"], cloud: cp, wait });
		expect(cp.createSession.mock.calls[0][1]).toMatchObject({ displayName: "Ops" });
	});

	it("arrives quietly with its conversation, and starts from the note only without one", async () => {
		const transcript = "GET /api/v1/sessions/{sessionId}/move/transcript";
		const start = async (reply: Reply, note = "note") => {
			const cp = cloud();
			const moved = await moveSession(input, { source: daemon({ ...replies, [EXPORT]: ok({ ...exported, handoffNote: note }), [transcript]: reply }, []) as unknown as MoveDeps["source"], cloud: cp, wait, uploadTranscript: async () => undefined });
			return { ...cp.createSession.mock.calls[0][1], warnings: moved.warnings ?? [] };
		};
		const withIt = await start(ok({ agentSessionId: "aid-1", transcriptGzip: btoa("gz") }));
		expect(withIt).toMatchObject({ transcriptImportId: "m-1" });
		// Cloud would run it as something the person wrote.
		expect(withIt).toMatchObject({ prompt: "" });
		expect(await start(refuse("MOVE_NO_TRANSCRIPT", 404))).toMatchObject({ prompt: "note", warnings: [{ kind: "transcript" }] });
		// Nothing was said yet, so nothing is missing.
		expect(await start(refuse("MOVE_NO_TRANSCRIPT", 404), "")).toMatchObject({ prompt: "", warnings: [] });
	});

	it("waits for the Cloud orchestrator to count as running", async () => {
		let tries = 0;
		const cp = cloud(async () => {
			tries += 1;
			if (tries === 1) throw new CloudCpError("not yet", { status: 409, code: "NO_LIVE_ORCHESTRATOR" });
			if (tries === 2) throw new CloudCpError("bad gateway", { status: 502 });
			return state;
		});
		await moveSession(input, { source: daemon(replies, []) as unknown as MoveDeps["source"], cloud: cp, wait });
		expect(tries).toBe(3);
	});

	it("gives the orchestrator back here when Cloud refuses its rules, and ends the one Cloud started", async () => {
		const calls: string[] = [];
		const cp = cloud(async () => {
			throw new CloudCpError("too many routines", { status: 422, code: "INVALID_ORCHESTRATOR_STATE" });
		});
		const failure = await moveSession(input, { source: daemon(replies, calls) as unknown as MoveDeps["source"], cloud: cp, wait }).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(MoveError);
		expect((failure as MoveError).rolledBack).toBe(true);
		expect(cp.deleteSession).toHaveBeenCalledWith("org", "c-1");
		expect(calls).toContain(RESUME);
		expect(calls).not.toContain(COMPLETE);
	});

	it("never runs in both places when Cloud's answer about the rules is lost: Try again finishes the same move", async () => {
		const calls: string[] = [];
		const source = daemon(replies, calls) as unknown as MoveDeps["source"];
		let up = false;
		const cp = cloud(async () => {
			if (!up) throw new CloudCpError("offline", { status: 0 });
			return state;
		});
		const cloudRequest: MoveCloudRequest = {};
		const deps: MoveDeps = { source, cloud: cp, wait, cloudRequest };
		const failure = await moveSession(input, deps).catch((error: unknown) => error);
		expect(failure).toMatchObject({ step: "import", rolledBack: false, followUp: "settle" });
		expect(calls).not.toContain(RESUME);
		expect(calls).not.toContain(COMPLETE);
		expect(cp.deleteSession).not.toHaveBeenCalled();
		up = true;
		expect(await moveSession(input, deps)).toMatchObject({ sessionId: "c-1" });
		// The same request under the same key, so Cloud starts no second one.
		expect(cp.createSession.mock.calls.map((call) => call[2])).toEqual([{ idempotencyKey: "m-1" }, { idempotencyKey: "m-1" }]);
		expect(calls.filter((call) => call === EXPORT)).toHaveLength(1);
		expect(calls.at(-1)).toBe(COMPLETE);
	});

	it("starts nothing in Cloud when this computer can't give the rules", async () => {
		const calls: string[] = [];
		const cp = cloud();
		const failure = await moveSession(input, { source: daemon({ ...replies, [`GET ${STATE}`]: refuse("PROJECT_CONFIG_UNREADABLE") }, calls) as unknown as MoveDeps["source"], cloud: cp, wait }).catch((error: unknown) => error);
		expect(failure).toMatchObject({ step: "export", rolledBack: true });
		expect(cp.createSession).not.toHaveBeenCalled();
		expect(calls).toContain(RESUME);
	});
});

describe("moving an orchestrator to this computer", () => {
	const exported = { moveId: "x-1", conversationOnly: true, workers: ["cloud-w1", "cloud-w2"], manifest: { branch: "", tip: "", wip: false, repoKey: "", harness: "claude-code", mode: "chat" }, handoffNote: "note" };
	const input = {
		orgId: "org", cloudSessionId: "c-1", projectId: "ops", moveId: "m-1", cloudKeepsArtifacts: false, orchestrator: { cloudProjectId: "twin" },
		settings: { autoReview: false, terminateOnPrMerge: false, autoInjectReview: false, autoInjectCI: false },
	};
	const cloud = (over: Partial<Record<"getOrchestratorState" | "exportSessionMove", () => Promise<unknown>>> = {}) => ({
		exportSessionMove: vi.fn(over.exportSessionMove ?? (async () => exported)),
		getSessionMoveExport: vi.fn(async () => exported),
		restartSessionAgent: vi.fn(async () => ({ requested: true })),
		getOrchestratorState: vi.fn(over.getOrchestratorState ?? (async () => state)),
		deleteSession: vi.fn(async () => ({})),
	}) as unknown as MoveHereDeps["cloud"] & Record<"exportSessionMove" | "restartSessionAgent" | "getOrchestratorState" | "deleteSession", ReturnType<typeof vi.fn>>;
	const replies = { [IMPORT]: ok({ session: { id: "o-2" }, warnings: [] }), [`PUT ${STATE}`]: ok(state) };

	it("brings conversation, rules and the workers that stay in Cloud, then ends Cloud's", async () => {
		const calls: string[] = [];
		const local = daemon(replies, calls);
		const cp = cloud();
		cp.deleteSession.mockImplementation(async () => {
			expect(calls).toEqual([IMPORT, `PUT ${STATE}`]);
			return {};
		});
		const moved = await moveSessionHere(input, { daemon: local as unknown as MoveHereDeps["daemon"], cloud: cp, wait });
		expect(moved).toMatchObject({ projectId: "ops", sessionId: "o-2" });
		expect(local.POST.mock.calls[0][1]).toMatchObject({ body: { kind: "orchestrator", workers: ["cloud-w1", "cloud-w2"], projectId: "ops" } });
		expect(local.PUT.mock.calls[0][1]).toMatchObject({ body: carried });
		expect(cp.deleteSession).toHaveBeenCalledTimes(1);
	});

	it("moves whole or not at all, so that no second one stays in Cloud for what is missing here", async () => {
		const files = { files: [{ path: "a.html", size: 3, sha256: "x" }], complete: true };
		for (const [answer, step] of [[exported, "export"], [{ ...exported, transcript: {}, artifacts: files }, "artifacts"], [{ ...exported, transcript: {}, artifacts: { files: [], complete: false } }, "artifacts"]] as const) {
			const calls: string[] = [];
			const cp = cloud({ exportSessionMove: async () => answer });
			const failure = await moveSessionHere({ ...input, expectTranscript: true }, { daemon: daemon(replies, calls) as unknown as MoveHereDeps["daemon"], cloud: cp, wait, downloadArtifacts: async () => { throw new Error("offline"); } }).catch((error: unknown) => error);
			expect(failure).toMatchObject({ step, rolledBack: true });
			expect(calls).toEqual([]);
			expect(cp.restartSessionAgent).toHaveBeenCalledTimes(1);
			expect(cp.deleteSession).not.toHaveBeenCalled();
		}
	});

	it("keeps Cloud's going when its rules can't be read", async () => {
		const calls: string[] = [];
		const cp = cloud({ getOrchestratorState: async () => { throw new CloudCpError("no", { status: 503 }); } });
		const failure = await moveSessionHere(input, { daemon: daemon(replies, calls) as unknown as MoveHereDeps["daemon"], cloud: cp, wait }).catch((error: unknown) => error);
		expect(failure).toMatchObject({ step: "export", rolledBack: true });
		expect(calls).toEqual([]);
		expect(cp.restartSessionAgent).toHaveBeenCalled();
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});

	it("keeps Cloud's stopped once one runs here without its rules, so the two never act at once", async () => {
		const cp = cloud();
		const onImportUnsettled = vi.fn();
		const failure = await moveSessionHere(input, { daemon: daemon({ ...replies, [`PUT ${STATE}`]: refuse("INTERNAL", 500) }, []) as unknown as MoveHereDeps["daemon"], cloud: cp, wait, onImportUnsettled }).catch((error: unknown) => error);
		expect(failure).toMatchObject({ step: "import", rolledBack: false, followUp: "settle" });
		expect(onImportUnsettled).toHaveBeenCalled();
		expect(cp.restartSessionAgent).not.toHaveBeenCalled();
		expect(cp.deleteSession).not.toHaveBeenCalled();
	});
});
