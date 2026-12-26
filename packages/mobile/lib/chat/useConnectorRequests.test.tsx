import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { api, rootApi, browser } = vi.hoisted(() => ({
	api: {
		listConnectorProposals: vi.fn(),
		approveConnectorProposal: vi.fn(),
		declineConnectorProposal: vi.fn(),
		getConnector: vi.fn(),
		startConnectorSignIn: vi.fn(),
		finishConnectorSignIn: vi.fn(),
		exitSessionAgent: vi.fn(),
	},
	rootApi: { resumeSessionAgent: vi.fn() },
	browser: { openBrowserAsync: vi.fn() },
}));
vi.mock("./api", () => api);
vi.mock("../api", () => rootApi);
vi.mock("expo-web-browser", () => browser);
// The card is only a type here; keep its native imports out of the test.
vi.mock("./ConnectorRequestCard", () => ({}));

import type { ServerConfig } from "../config";
import type { ConnectorProposal, ConnectorSummary } from "./api";
import type { ConversationSnapshot } from "./types";
import { resetConnectorStepsForTest, useConnectorRequests, type ConnectorRequests } from "./useConnectorRequests";

const cfg = { host: "ao.test", port: 3011 } as unknown as ServerConfig;
const proposal = (over: Partial<ConnectorProposal> = {}): ConnectorProposal => ({
	id: "p1", sessionId: "s1", key: "stripe", name: "stripe", transport: "http", url: "https://mcp.stripe.com",
	args: [], envKeys: [], headerKeys: [], auth: "none", projectId: "ao", state: "pending", createdAt: "2026-12-18T00:00:00Z", ...over,
});
const connector = (over: Partial<ConnectorSummary> = {}): ConnectorSummary => ({
	id: "c1", key: "stripe", name: "stripe", transport: "http", auth: "none", signedIn: false, status: "connected", ...over,
});
const snapshot = (over: Partial<ConversationSnapshot> = {}): ConversationSnapshot => ({
	items: [{ kind: "activity", id: "a", sequence: 1, revision: 1, activityKind: "mcp_tool", status: "running", summary: "", detail: { toolName: "connector_propose" }, createdAt: "" }],
	...over,
} as unknown as ConversationSnapshot);

let renderer: ReactTestRenderer | undefined;
let latest: ConnectorRequests;
const send = vi.fn(async () => {});

function Harness(props: { snapshot: ConversationSnapshot; agentBusy?: boolean; sessionId?: string; deliveredId?: string }) {
	latest = useConnectorRequests({ config: cfg, hostId: "h1", sessionId: props.sessionId ?? "s1", snapshot: props.snapshot, active: true, agentBusy: props.agentBusy ?? false, send, deliveredId: props.deliveredId, messageId: () => "m1" });
	return null;
}

async function mount(snap = snapshot()) {
	await act(async () => { renderer = create(createElement(Harness, { snapshot: snap })); });
	await act(async () => {});
}

beforeEach(() => {
	resetConnectorStepsForTest();
	api.listConnectorProposals.mockResolvedValue([proposal()]);
	api.declineConnectorProposal.mockResolvedValue(undefined);
	api.exitSessionAgent.mockResolvedValue(undefined);
	rootApi.resumeSessionAgent.mockResolvedValue(undefined);
	browser.openBrowserAsync.mockResolvedValue({ type: "dismiss" });
});
afterEach(() => {
	if (renderer) act(() => renderer!.unmount());
	renderer = undefined;
	vi.clearAllMocks();
});

it("reads nothing until the agent asks", async () => {
	await mount(snapshot({ items: [] }));
	expect(api.listConnectorProposals).not.toHaveBeenCalled();
	expect(latest.model).toBeNull();
});

it("shows the open request, then the restart offer after a plain approval", async () => {
	await mount();
	expect(latest.model).toMatchObject({ kind: "request", view: { key: "stripe" } });
	api.approveConnectorProposal.mockResolvedValue(connector());
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, ""));
	expect(api.approveConnectorProposal).toHaveBeenCalledWith(cfg, "p1", { projectId: "", values: {} });
	expect(latest.model).toEqual({ kind: "ready", key: "stripe", name: "stripe", agentBusy: false, restarting: false });
});

it("signs an OAuth connector in through the browser and finishes from a pasted address", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector({ auth: "oauth", status: "needs_signin" }));
	api.startConnectorSignIn.mockResolvedValue({ authorizationUrl: "https://notion.test/auth", connector: connector({ auth: "oauth" }) });
	api.getConnector.mockResolvedValue(connector({ auth: "oauth", signedIn: false }));
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	expect(browser.openBrowserAsync).toHaveBeenCalledWith("https://notion.test/auth");
	expect(latest.model).toEqual({ kind: "signIn", key: "stripe", name: "stripe" });
	api.finishConnectorSignIn.mockResolvedValue(connector({ auth: "oauth", signedIn: true }));
	await act(async () => latest.actions.finishSignIn("http://127.0.0.1:3011/oauth/mcp/callback?code=x"));
	expect(api.finishConnectorSignIn).toHaveBeenCalledWith(cfg, "c1", "http://127.0.0.1:3011/oauth/mcp/callback?code=x");
	expect(latest.model).toMatchObject({ kind: "ready" });
});

it("keeps the reason a sign-in failed on the sign-in step until an edit or a new attempt", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector({ auth: "oauth", status: "needs_signin" }));
	let failStart = (_cause: Error) => {};
	api.startConnectorSignIn.mockReturnValueOnce(new Promise((_, reject) => { failStart = reject; }));
	api.listConnectorProposals.mockResolvedValue([]);
	let approving: Promise<void> | undefined;
	await act(async () => { approving = latest.actions.approve({}, "ao"); });
	expect(latest.model).toEqual({ kind: "signIn", key: "stripe", name: "stripe", opening: true });
	await act(async () => { failStart(new Error("The server did not answer")); await expect(approving).rejects.toThrow("The server did not answer"); });
	expect(latest.model).toEqual({ kind: "signIn", key: "stripe", name: "stripe", error: "The server did not answer" });
	act(() => latest.actions.clearSignInError());
	expect(latest.model).toEqual({ kind: "signIn", key: "stripe", name: "stripe" });
	api.startConnectorSignIn.mockRejectedValueOnce(new Error("Still no answer"));
	await act(async () => { await expect(latest.actions.openSignIn()).rejects.toThrow("Still no answer"); });
	expect(latest.model).toMatchObject({ kind: "signIn", error: "Still no answer" });
	api.startConnectorSignIn.mockResolvedValueOnce({ authorizationUrl: "https://stripe.test/auth", connector: connector({ auth: "oauth" }) });
	api.getConnector.mockResolvedValue(connector({ auth: "oauth" }));
	await act(async () => latest.actions.openSignIn());
	expect(browser.openBrowserAsync).toHaveBeenCalledWith("https://stripe.test/auth");
	expect(latest.model).toEqual({ kind: "signIn", key: "stripe", name: "stripe" });
	expect(api.approveConnectorProposal).toHaveBeenCalledTimes(1);
});

it("restarts the agent before it tells it to continue", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector());
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	const order: string[] = [];
	api.exitSessionAgent.mockImplementation(async () => { order.push("exit"); });
	rootApi.resumeSessionAgent.mockImplementation(async () => { order.push("resume"); });
	send.mockImplementation(async () => { order.push("send"); });
	await act(async () => latest.actions.restart());
	expect(order).toEqual(["exit", "resume", "send"]);
	expect(send).toHaveBeenCalledWith("The stripe connector is ready. Continue.", "m1");
	expect(latest.model).toBeNull();
});

it("drops the offer once the session already runs the connector", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector());
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	await act(async () => { renderer!.update(createElement(Harness, { snapshot: snapshot({ mcpServers: [{ name: "stripe", status: "ready" }] }) })); });
	expect(latest.model).toBeNull();
});

it("declines, and a dismissed request comes back on restore", async () => {
	await mount();
	act(() => latest.dismiss());
	expect(latest.dismissed).toBe(true);
	act(() => latest.restore());
	expect(latest.dismissed).toBe(false);
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.decline());
	expect(api.declineConnectorProposal).toHaveBeenCalledWith(cfg, "p1");
	expect(latest.model).toBeNull();
});

it("shows no request from the session it left while the next one loads", async () => {
	await mount();
	expect(latest.model).toMatchObject({ kind: "request", view: { id: "p1" } });
	api.listConnectorProposals.mockReturnValue(new Promise(() => {}));
	await act(async () => { renderer!.update(createElement(Harness, { snapshot: snapshot(), sessionId: "s2" })); });
	expect(latest.model).toBeNull();
});

it("keeps a Continue offer until the message goes, without restarting again", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector());
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	send.mockRejectedValueOnce(new Error("offline"));
	await act(async () => { await expect(latest.actions.restart()).rejects.toThrow("offline"); });
	expect(latest.model).toEqual({ kind: "ready", key: "stripe", name: "stripe", agentBusy: false, restarted: true, restarting: false });
	await act(async () => { renderer!.update(createElement(Harness, { snapshot: snapshot({ mcpServers: [{ name: "stripe", status: "ready" }] }) })); });
	expect(latest.model).toMatchObject({ restarted: true });
	await act(async () => latest.actions.restart());
	expect(api.exitSessionAgent).toHaveBeenCalledTimes(1);
	expect(send.mock.calls).toEqual([["The stripe connector is ready. Continue.", "m1"], ["The stripe connector is ready. Continue.", "m1"]]);
	expect(latest.model).toBeNull();
});

it("drops the Continue offer once the banner's Retry delivers that message", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector());
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	send.mockRejectedValueOnce(new Error("offline"));
	await act(async () => { await expect(latest.actions.restart()).rejects.toThrow("offline"); });
	await act(async () => { renderer!.update(createElement(Harness, { snapshot: snapshot(), deliveredId: "other" })); });
	expect(latest.model).toMatchObject({ restarted: true });
	await act(async () => { renderer!.update(createElement(Harness, { snapshot: snapshot(), deliveredId: "m1" })); });
	expect(latest.model).toBeNull();
});

it("keeps a postponed sign-in while the next request is approved, and brings it back on restore", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector({ id: "c1", key: "notion", name: "notion", auth: "oauth", status: "needs_signin" }));
	api.startConnectorSignIn.mockResolvedValue({ authorizationUrl: "https://notion.test/auth", connector: connector({ auth: "oauth" }) });
	api.getConnector.mockResolvedValue(connector({ auth: "oauth", signedIn: false }));
	api.listConnectorProposals.mockResolvedValue([proposal({ id: "p2", key: "linear", name: "linear" })]);
	await act(async () => latest.actions.approve({}, "ao"));
	await act(async () => {});
	expect(latest.model).toEqual({ kind: "signIn", key: "notion", name: "notion" });
	act(() => latest.dismiss());
	expect(latest.model).toMatchObject({ kind: "request", view: { id: "p2" } });
	expect(latest.dismissed).toBe(false);
	api.approveConnectorProposal.mockResolvedValue(connector({ id: "c2", key: "linear", name: "linear" }));
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	expect(latest.model).toMatchObject({ kind: "ready", name: "linear" });
	act(() => latest.restore());
	expect(latest.model).toEqual({ kind: "signIn", key: "notion", name: "notion" });
	api.finishConnectorSignIn.mockResolvedValue(connector({ id: "c1", key: "notion", name: "notion", auth: "oauth", signedIn: true }));
	await act(async () => latest.actions.finishSignIn("http://127.0.0.1:3011/oauth/mcp/callback?code=x"));
	expect(api.finishConnectorSignIn).toHaveBeenCalledWith(cfg, "c1", "http://127.0.0.1:3011/oauth/mcp/callback?code=x");
});

it("runs one restart at a time, and a restored card shows it still going", async () => {
	await mount();
	api.approveConnectorProposal.mockResolvedValue(connector());
	api.listConnectorProposals.mockResolvedValue([]);
	await act(async () => latest.actions.approve({}, "ao"));
	let finishExit = () => {};
	api.exitSessionAgent.mockReturnValueOnce(new Promise<void>((resolve) => { finishExit = resolve; }));
	let first: Promise<void> | undefined;
	act(() => { first = latest.actions.restart(); });
	expect(latest.model).toMatchObject({ kind: "ready", restarting: true });
	await act(async () => latest.actions.restart());
	expect(api.exitSessionAgent).toHaveBeenCalledTimes(1);
	await act(async () => { finishExit(); await first; });
	expect(send).toHaveBeenCalledTimes(1);
	expect(latest.model).toBeNull();
});
