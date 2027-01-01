import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { conversationQueryKey } from "../../hooks/useConversation";
import type { CloudCpClientEvent, CloudCpSessionLive } from "../../lib/cloud-cp";
import { typeInLexicalEditor } from "../../test/lexical";
import { renderChat } from "../../test/render-chat";
import type { TurnState } from "../../types/conversation";
import type { WorkspaceSession } from "../../types/workspace";
import type { BotView } from "../bots/bot-ops";
import { BotChatReader } from "../bots/BotChatReader";

const TEXT = "Hello bot";
const at = "2026-12-30T10:00:00Z";
const later = "2026-12-30T10:05:00Z";

const fake = vi.hoisted(() => {
	const unanswered = () => vi.fn((..._args: unknown[]): Promise<unknown> => new Promise(() => {}));
	return {
		cloud: {} as Record<string, ReturnType<typeof unanswered>>,
		live: undefined as unknown,
		GET: unanswered(),
		POST: unanswered(),
		unanswered,
	};
});
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: true, client: fake.cloud, baseUrl: "", userId: "me" }) }));
vi.mock("../../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => "me" }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: [], agentSwitchHarnesses: [], agentAccounts: false, chatHarnesses: ["claude-code"] }) }));
vi.mock("../../hooks/useCloudSessionLive", async (original) => ({ ...await original<object>(), useCloudSessionLive: () => fake.live }));
vi.mock("../../hooks/useCloudBilling", () => ({ useCloudBilling: () => ({ data: undefined, offering: {} }) }));
vi.mock("../../hooks/useOrchestratorMode", async (original) => ({ ...await original<object>(), useOrchestratorMode: () => "v2" }));
vi.mock("../../hooks/useHostConnection", async (original) => ({ ...await original<object>(), useHostConnection: (hostId?: string) => hostId ? { baseUrl: "http://127.0.0.1:5001" } : {} }));
vi.mock("../../lib/api-client", async (original) => ({ ...await original<object>(), apiClient: { GET: fake.GET, POST: fake.POST } }));
vi.mock("../../lib/host-clients", async (original) => ({ ...await original<object>(), clientForSessionHost: () => ({ GET: fake.GET, POST: fake.POST }) }));
vi.mock("@tanstack/react-router", async (original) => ({ ...await original<object>(), useRouter: () => undefined, useNavigate: () => vi.fn() }));
vi.mock("../bots/BotLookPopover", () => ({ BotLookPopover: () => null }));
vi.mock("../bots/BotRepoTray", () => ({ BotRepoTray: () => null }));
vi.mock("../bots/bot-ops", async (original) => ({ ...await original<object>(), useBotOps: () => ({ updating: false, update: vi.fn(), sessions: { data: [] } }) }));

const bot = { id: "p1", name: "Bot", color: "blue", orchestrator: true } as unknown as BotView;
let sessionId = "home";
const homeOf = (more: Partial<WorkspaceSession>) => ({
	id: sessionId, workspaceId: "p1", workspaceName: "p", title: "Bot", provider: "claude-code", kind: "orchestrator", mode: "chat",
	status: "idle", updatedAt: at, prs: [], ...more,
}) as WorkspaceSession;

function place(): string {
	const holds = (selector: string) => [...document.querySelectorAll(selector)].some((element) => element.textContent?.includes(TEXT));
	if (holds('[data-testid="queued-message-dock"]')) return "dock";
	if (holds('[role="log"] [data-queued]')) return "waiting in chat";
	return holds('[role="log"]') ? "sent in chat" : "missing";
}

/** Sends TEXT from the composer and records every place it is drawn in, from the first on. */
async function sendFrom(home: WorkspaceSession, queryClient: QueryClient, hostId?: string) {
	const view = (shown: WorkspaceSession) => (
		<QueryClientProvider client={queryClient}>
			<BotChatReader style="bubbles" bot={bot} hostId={hostId} home={shown} setupActive={false} hideStartup={false} />
		</QueryClientProvider>
	);
	const { rerender } = renderChat(view(home));
	const box = await screen.findByRole("combobox", { name: "Message the agent" });
	await act(async () => {});
	await typeInLexicalEditor(box, TEXT);
	const places: string[] = [];
	const note = () => {
		const now = place();
		if (places.length === 0 ? now !== "missing" : places.at(-1) !== now) places.push(now);
	};
	const observer = new MutationObserver(note);
	fireEvent.keyDown(box, { key: "Enter" });
	note();
	observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
	onTestFinished(() => observer.disconnect());
	const step = (change: () => void) => act(async () => { change(); await new Promise((resolve) => setTimeout(resolve)); });
	await step(() => {});
	return { places, step, show: (shown: WorkspaceSession) => step(() => rerender(view(shown))) };
}
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

beforeEach((context) => {
	sessionId = `home-${context.task.id}`;
	localStorage.clear();
	for (const mock of [fake.GET, fake.POST]) mock.mockReset().mockReturnValue(new Promise(() => {}));
});

describe("a message sent to a Cloud V2 orchestrator", () => {
	const event = (sequence: number, type: string, payload: object, createdAt = at): CloudCpClientEvent => ({ sessionId, sequence, type, payload, createdAt }) as CloudCpClientEvent;
	const settled = [
		event(1, "chat.user_message", { turnId: "earlier", text: "Earlier", authorUserId: "me" }),
		event(2, "chat.turn_started", { turnId: "earlier" }),
		event(3, "chat.assistant_delta", { turnId: "earlier", itemId: "a", text: "Done." }),
		event(4, "chat.turn_completed", { turnId: "earlier" }),
	];
	const sent = event(10, "chat.user_message", { turnId: "mine", text: TEXT, authorUserId: "me" }, later);
	const started = event(11, "chat.turn_started", { turnId: "mine" }, later);
	const me = { userId: "me", name: "Me", role: "member" };
	const connected = { runtimeConnected: true, cloud: { desiredState: "running", observedState: "running" } };
	const away = (cloud: object) => ({ runtimeConnected: false, cloud });
	const home = ({ cloud, ...more }: { cloud: object; runtimeConnected: boolean }) => homeOf({ ...more, cloud: { orgId: "org", orchestratorV2: true, ...cloud } });
	const neverStarted = { startupError: { code: "worker_never_started", message: "The worker never started.", at } };

	const sendTo = async (state: { cloud: object; runtimeConnected: boolean }, history = settled) => {
		let answer = (_: unknown) => {};
		fake.cloud.listChatEvents = fake.unanswered().mockResolvedValueOnce({ events: history, hasMore: false, nextAfter: history.length, hasOlder: false, nextBefore: 1 });
		fake.cloud.sendSessionMessage = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
		const queryClient = newClient();
		const chat = await sendFrom(home(state), queryClient);
		expect(fake.cloud.sendSessionMessage).toHaveBeenCalledTimes(1);
		return {
			...chat,
			accept: () => chat.step(() => answer({ event: sent })),
			deliver: (...events: CloudCpClientEvent[]) => chat.step(() => queryClient.setQueryData<CloudCpClientEvent[]>(["cloud-chat-events", "org", sessionId], (held = []) => [...held, ...events])),
		};
	};
	beforeEach(() => {
		fake.cloud = new Proxy({} as typeof fake.cloud, { get: (held, key: string) => held[key] ??= fake.unanswered() });
		fake.live = { type: "session.live", viewers: [me], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "me", chatSettings: {}, canConfigure: true, collaboration: { steer: "all", people: [] } } as unknown as CloudCpSessionLive;
	});

	it.each([
		["connected", connected],
		["paused", away({ desiredState: "paused", observedState: "stopped" })],
		["paused after its start failed", away({ desiredState: "paused", observedState: "terminated", ...neverStarted })],
		["whose sandbox ended", away({ desiredState: "running", observedState: "terminated" })],
		["in no known state", away({ desiredState: "running" })],
	])("stays in the chat from the keypress until its turn starts, on an idle session %s", async (_name, state) => {
		const { places, accept, deliver } = await sendTo(state);
		expect(places).toEqual(["sent in chat"]);
		await deliver(sent);
		await accept();
		await deliver(started);
		expect(places).toEqual(["sent in chat"]);
	});

	it("does not wait behind a wake the control plane has not started", async () => {
		const wake = event(5, "chat.user_message", { turnId: "wake", text: "Why you woke: a report", origin: "automation" });
		const { places, accept, deliver } = await sendTo(connected, [...settled, wake]);
		await deliver(sent);
		await accept();
		await deliver(started);
		expect(places).toEqual(["sent in chat"]);
	});

	it.each([false, true])("waits behind a running turn from the keypress through acknowledgment (guest present %s)", async (together) => {
		const alone = fake.live as CloudCpSessionLive;
		if (together) fake.live = { ...alone, viewers: [me, { userId: "guest", name: "Ana", role: "viewer" }] };
		const { places, accept, deliver, show } = await sendTo(connected, [...settled, event(5, "chat.user_message", { turnId: "now", text: "Build it", authorUserId: "me" }), event(6, "chat.turn_started", { turnId: "now" })]);
		const expected = together ? "waiting in chat" : "dock";
		expect(places).toEqual([expected]);
		await accept();
		await deliver(sent);
		expect(places).toEqual([expected]);
		expect(screen.queryAllByText("after this turn")).toHaveLength(together ? 1 : 0);
		fake.live = alone;
		await show(home(connected));
		expect(places.at(-1)).toBe("dock");
		expect(screen.queryByText("after this turn")).toBeNull();
	});

	it("queues in the dock on a session parked after a failed start", async () => {
		const { places, accept, deliver } = await sendTo(away({ desiredState: "running", observedState: "terminated", ...neverStarted }));
		await accept();
		await deliver(sent);
		expect(places).toEqual(["dock"]);
	});

	it("queues in the dock behind a turn its agent's usage limit holds", async () => {
		const limited = [
			...settled,
			event(5, "chat.user_message", { turnId: "limited", text: "Build it", authorUserId: "me" }),
			event(6, "chat.turn_started", { turnId: "limited" }),
			event(7, "chat.turn_aborted", { turnId: "limited", error: "Usage limit reached." }),
		];
		const { places, accept, deliver } = await sendTo({ ...connected, cloud: { ...connected.cloud, agentUsageLimit: { turnId: "limited", autoResume: false } } }, limited);
		await accept();
		await deliver(sent);
		expect(places).toEqual(["dock"]);
	});

	it.each([
		["a first", {}],
		["another", neverStarted],
	])("goes back to the dock when the start it woke fails, as %s failure and before its event arrives", async (_name, earlier) => {
		const { places, accept, deliver, show } = await sendTo(away({ desiredState: "paused", observedState: "terminated", ...earlier }));
		await show(home(away({ desiredState: "running", observedState: "terminated", ...earlier })));
		expect(places).toEqual(["sent in chat"]);
		await show(home(away({ desiredState: "running", observedState: "terminated", startupError: { ...neverStarted.startupError, at: later } })));
		expect(places).toEqual(["sent in chat", "dock"]);
		await deliver(sent);
		await accept();
		expect(places).toEqual(["sent in chat", "dock"]);
	});
});

describe.each([["local", undefined], ["remote", "host-1"]])("a message sent to a %s V2 orchestrator", (_kind, hostId) => {
	const row = (sequence: number, turnId: string, role: string, text: string) =>
		({ id: `${turnId}-${role}`, turnId, sequence, revision: 1, role, origin: role === "user" ? "human" : "agent", text, createdAt: at });
	const conversation = (earlier: TurnState, mine?: TurnState) => ({
		conversationId: "c1", sessionId, harness: "claude-code", mode: "chat", controller: mine === "running" ? "busy" : "ready",
		settings: {}, oldestSequence: 1, latestSequence: mine ? 3 : 2, hasMoreBefore: false, activities: [],
		turns: [{ id: "earlier", state: earlier, requestedAt: at, completedAt: at }, ...(mine ? [{ id: "mine", state: mine, requestedAt: later }] : [])],
		messages: [row(1, "earlier", "user", "Earlier"), row(2, "earlier", "assistant", "Done."), ...(mine ? [row(3, "mine", "user", TEXT)] : [])],
	});
	it.each(["completed", "interrupted", "failed"] as const)("stays in the chat from the keypress until its turn runs, after one that %s", async (earlier) => {
		let shown = conversation(earlier);
		let answer = (_: unknown) => {};
		fake.GET.mockImplementation((path) => path === "/api/v1/sessions/{sessionId}/conversation" ? Promise.resolve({ data: shown, response: new Response() }) : new Promise(() => {}));
		fake.POST.mockImplementation((path) => new Promise((resolve) => { if (path === "/api/v1/sessions/{sessionId}/conversation/messages") answer = resolve; }));
		const queryClient = newClient();
		const { places, step } = await sendFrom(homeOf({ hostId }), queryClient, hostId);
		await vi.waitFor(() => expect(places).toEqual(["sent in chat"]));
		await step(() => answer({ data: { turnId: "mine", state: "running" }, response: new Response() }));
		shown = conversation(earlier, "running");
		await step(() => void queryClient.invalidateQueries({ queryKey: conversationQueryKey(sessionId, hostId) }));
		await vi.waitFor(() => expect(JSON.stringify(queryClient.getQueryData(conversationQueryKey(sessionId, hostId)))).toContain("mine-user"));
		await step(() => {});
		expect(places).toEqual(["sent in chat"]);
	});
});
