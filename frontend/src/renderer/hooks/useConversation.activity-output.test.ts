import { afterEach, expect, it, vi } from "vitest";
import { connectHost, disconnectHost } from "../lib/host-clients";
import { fetchActivityOutput } from "./useConversation";

const { remoteConnect } = vi.hoisted(() => ({ remoteConnect: vi.fn() }));
vi.mock("../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/bridge")>();
	return { ...actual, aoBridge: { ...actual.aoBridge, remotes: { connect: remoteConnect, disconnect: vi.fn() } } };
});
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

afterEach(async () => {
	await disconnectHost("box-a");
	vi.unstubAllGlobals();
});

const WHOLE = "line 1\nline 2\nline 3\n";

/** The one-row page an older daemon answers with. */
function onePage(sequence: number) {
	return {
		sessionId: "s-1", harness: "codex", mode: "chat", controller: "ready", latestSequence: 9, oldestSequence: sequence, hasMoreBefore: false,
		turns: [], messages: [],
		activities: [{ kind: "activity", id: "act-4", sequence, revision: 2, activityKind: "command", status: "completed", summary: "ls", detail: { output: WHOLE }, createdAt: "2026-01-02T03:04:05Z" }],
	};
}

type Answer = (url: URL) => Response;

async function hostAnswering(outputRoute: Answer | undefined) {
	remoteConnect.mockImplementation(async (url: string) => ({ hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" }));
	const requested: URL[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		requested.push(url);
		if (url.pathname.endsWith("/conversation/output") && outputRoute) return outputRoute(url);
		if (url.pathname.endsWith("/conversation")) return Response.json(onePage(Number(url.searchParams.get("beforeSequence")) - 1));
		return Response.json({ code: "ROUTE_NOT_FOUND", error: "not_found", message: "GET has no handler" }, { status: 404 });
	}));
	await connectHost("http://box-a:3001");
	return requested;
}

const pageReads = (requested: URL[]) => requested.filter((url) => url.pathname.endsWith("/conversation"));
const outputReads = (requested: URL[]) => requested.filter((url) => url.pathname.endsWith("/conversation/output"));

it("reads the whole output from the output route, without a page", async () => {
	const requested = await hostAnswering((url) => Response.json({ id: "act-4", revision: 2, output: `${WHOLE}@${url.searchParams.get("sequence")}` }));

	await expect(fetchActivityOutput("s-1", "box-a", 4, "act-4")).resolves.toBe(`${WHOLE}@4`);

	expect(outputReads(requested)).toHaveLength(1);
	expect(pageReads(requested)).toHaveLength(0);
});

it("takes no output from a different activity at that sequence", async () => {
	await hostAnswering(() => Response.json({ id: "act-other", revision: 1, output: "someone else's output" }));

	await expect(fetchActivityOutput("s-1", "box-a", 4, "act-4")).resolves.toBeUndefined();
});

it("answers no output when the daemon has no activity at that sequence", async () => {
	const requested = await hostAnswering(() => Response.json({ code: "CONVERSATION_OUTPUT_NOT_FOUND", error: "not_found", message: "no activity at that sequence" }, { status: 404 }));

	await expect(fetchActivityOutput("s-1", "box-a", 4, "act-4")).resolves.toBeUndefined();

	expect(pageReads(requested)).toHaveLength(0);
});

it("surfaces any other failure of the output route", async () => {
	await hostAnswering(() => Response.json({ code: "CONVERSATION_READ_FAILED", error: "internal", message: "Conversation read failed" }, { status: 500 }));

	await expect(fetchActivityOutput("s-1", "box-a", 4, "act-4")).rejects.toMatchObject({ code: "CONVERSATION_READ_FAILED" });
});

it("reads a one-row page from a daemon without the output route, and asks it only once", async () => {
	const requested = await hostAnswering(undefined);

	await expect(fetchActivityOutput("s-1", "box-a", 4, "act-4")).resolves.toBe(WHOLE);
	await expect(fetchActivityOutput("s-1", "box-a", 7, "act-4")).resolves.toBe(WHOLE);

	expect(outputReads(requested)).toHaveLength(1);
	const pages = pageReads(requested);
	expect(pages).toHaveLength(2);
	expect(Object.fromEntries(pages[0]!.searchParams)).toEqual({ beforeSequence: "5", afterSequence: "3", limit: "1" });
});

it("asks for the output route again after the host reconnects", async () => {
	await hostAnswering(undefined);
	await fetchActivityOutput("s-1", "box-a", 4, "act-4");
	await disconnectHost("box-a");
	const requested = await hostAnswering(() => Response.json({ id: "act-4", revision: 2, output: WHOLE }));

	await expect(fetchActivityOutput("s-1", "box-a", 4, "act-4")).resolves.toBe(WHOLE);

	expect(pageReads(requested)).toHaveLength(0);
});
