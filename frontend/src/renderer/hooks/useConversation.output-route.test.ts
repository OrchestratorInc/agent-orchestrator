// An older daemon is remembered by its address, so one that restarts upgraded
// on another port is asked for the output route again.
import { afterEach, expect, it, vi } from "vitest";
import { apiClient, setApiBaseUrl } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { fetchActivityOutput } from "./useConversation";

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

const WHOLE = "line 1\nline 2\nline 3\n";
const onePage = (sequence: number) => ({
	sessionId: "s-1", harness: "codex", mode: "chat", controller: "ready", latestSequence: 9, oldestSequence: sequence, hasMoreBefore: false, turns: [], messages: [],
	activities: [{ kind: "activity", id: "act-4", sequence, revision: 2, activityKind: "command", status: "completed", summary: "ls", detail: { output: WHOLE }, createdAt: "2026-01-02T03:04:05Z" }],
});

// A local daemon on :3001 that predates the output route.
function daemon(hasOutputRoute: boolean) {
	const requested: URL[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		requested.push(url);
		if (url.pathname.endsWith("/conversation/output") && hasOutputRoute) return Response.json({ id: "act-4", revision: 2, output: WHOLE });
		if (url.pathname.endsWith("/conversation")) return Response.json(onePage(Number(url.searchParams.get("beforeSequence")) - 1));
		return Response.json({ code: "ROUTE_NOT_FOUND", error: "not_found", message: "GET has no handler" }, { status: 404 });
	}));
	return requested;
}

it("asks the local daemon for the output route again after it restarts on a newer build", async () => {
	setApiBaseUrl("http://127.0.0.1:3001");
	daemon(false);
	await expect(fetchActivityOutput("s-1", undefined, 4, "act-4")).resolves.toBe(WHOLE);

	// The daemon restarts upgraded, on another port. The renderer keeps running.
	const before = clientForSessionHost(undefined);
	setApiBaseUrl("http://127.0.0.1:3002");
	expect(clientForSessionHost(undefined)).toBe(before);
	expect(before).toBe(apiClient);
	const requested = daemon(true);
	await expect(fetchActivityOutput("s-1", undefined, 4, "act-4")).resolves.toBe(WHOLE);

	expect(requested.map((url) => `${url.host}${url.pathname}`), "after the upgrade the renderer should try /conversation/output").toContain("127.0.0.1:3002/api/v1/sessions/s-1/conversation/output");
});
