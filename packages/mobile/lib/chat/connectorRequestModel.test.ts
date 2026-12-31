import { describe, expect, it } from "vitest";

import type { ConnectorProposal } from "./api";
import {
	CONNECTOR_REQUEST_POLL_MS,
	connectorAskIn,
	connectorLoaded,
	connectorNeedsSignIn,
	connectorReadyMessage,
	connectorRequestPollMs,
	connectorRequestView,
	connectorValuesReady,
	loopbackUrl,
} from "./connectorRequestModel";
import type { ConversationActivity, ConversationItem } from "./types";

const activity = (over: Partial<ConversationActivity>): ConversationActivity => ({
	kind: "activity",
	id: "a1",
	sequence: 1,
	revision: 1,
	activityKind: "mcp_tool",
	status: "completed",
	summary: "",
	createdAt: "2026-12-18T00:00:00Z",
	...over,
});

const proposal = (over: Partial<ConnectorProposal> = {}): ConnectorProposal => ({
	id: "p1",
	sessionId: "s1",
	key: "stripe",
	name: "stripe",
	transport: "http",
	url: "https://mcp.stripe.com",
	args: [],
	envKeys: [],
	headerKeys: [],
	auth: "none",
	state: "pending",
	createdAt: "2026-12-18T00:00:00Z",
	...over,
});

describe("connectorAskIn", () => {
	it("finds the ask by tool name and says whether it still waits", () => {
		const items: ConversationItem[] = [
			activity({ id: "x", detail: { toolName: "connector_list" } }),
			activity({ id: "y", detail: { server: "ao", toolName: "connector_propose" }, status: "running" }),
		];
		expect(connectorAskIn(items)).toEqual({ asked: true, waiting: true });
	});

	it("falls back to the summary, and a finished call no longer waits", () => {
		expect(connectorAskIn([activity({ summary: "ao.connector_propose", status: "completed" })])).toEqual({ asked: true, waiting: false });
	});

	it("is quiet without an ask", () => {
		expect(connectorAskIn([activity({ summary: "Read file" })])).toEqual({ asked: false, waiting: false });
	});
});

describe("connectorRequestPollMs", () => {
	it("polls while the call waits or a proposal is open, and reads once otherwise", () => {
		expect(connectorRequestPollMs({ asked: true, waiting: true }, 0)).toBe(CONNECTOR_REQUEST_POLL_MS);
		expect(connectorRequestPollMs({ asked: true, waiting: false }, 1)).toBe(CONNECTOR_REQUEST_POLL_MS);
		expect(connectorRequestPollMs({ asked: true, waiting: false }, 0)).toBeUndefined();
		expect(connectorRequestPollMs({ asked: false, waiting: false }, 3)).toBeUndefined();
	});
});

describe("loopbackUrl", () => {
	it.each([
		"http://localhost:8080/mcp",
		"http://api.localhost/mcp",
		"http://127.0.0.1:3000",
		"http://127.8.9.10",
		"http://0.0.0.0:9000",
		"http://[::1]:7000/mcp",
		"HTTP://LOCALHOST./mcp",
	])("treats %s as the computer itself", (url) => {
		expect(loopbackUrl(url)).toBe(true);
	});

	it.each(["https://mcp.stripe.com", "https://localhost.example.com", "http://192.168.1.4:3000", "not a url", undefined])("does not treat %s as local", (url) => {
		expect(loopbackUrl(url)).toBe(false);
	});
});

describe("connectorRequestView", () => {
	it("names a header connector's values and shows the address without its scheme", () => {
		const view = connectorRequestView(proposal({ auth: "header", headerKeys: ["Authorization"], reason: "  Read payments.  ", projectId: "ao" }));
		expect(view).toMatchObject({
			question: "Add the stripe connector?",
			reason: "Read payments.",
			target: "mcp.stripe.com",
			signIn: "Header sign-in",
			needed: ["Authorization"],
			projectId: "ao",
			approveLabel: "Add connector",
		});
		expect(view.elsewhere).toBeUndefined();
	});

	it("asks to sign in for OAuth and shows no reason the agent did not give", () => {
		const view = connectorRequestView(proposal({ auth: "oauth", reason: "" }));
		expect(view.approveLabel).toBe("Add and sign in");
		expect(view.signIn).toBe("OAuth sign-in");
		expect(view.reason).toBeUndefined();
	});

	it("leaves a command connector to the computer and asks for no values", () => {
		const view = connectorRequestView(proposal({ transport: "stdio", url: undefined, command: "npx", args: ["-y", "@modelcontextprotocol/server-postgres"], envKeys: ["DATABASE_URL"] }));
		expect(view).toMatchObject({ command: true, elsewhere: "command", needed: [], target: "npx -y @modelcontextprotocol/server-postgres" });
		expect(view.signIn).toBeUndefined();
	});

	it("leaves a server on the computer itself to the computer", () => {
		expect(connectorRequestView(proposal({ url: "http://127.0.0.1:4000/mcp", headerKeys: ["X-Key"] }))).toMatchObject({ elsewhere: "local", needed: [] });
	});

	it("drops an empty project", () => {
		expect(connectorRequestView(proposal({ projectId: "" })).projectId).toBeUndefined();
	});
});

describe("connectorValuesReady", () => {
	it("needs every named value", () => {
		const view = connectorRequestView(proposal({ envKeys: ["A"], headerKeys: ["B"] }));
		expect(connectorValuesReady(view, { A: "1" })).toBe(false);
		expect(connectorValuesReady(view, { A: "1", B: "2" })).toBe(true);
	});
});

describe("connectorNeedsSignIn", () => {
	it("matches the desktop rule", () => {
		expect(connectorNeedsSignIn({ transport: "http", auth: "oauth", signedIn: false, status: "needs_signin" })).toBe(true);
		expect(connectorNeedsSignIn({ transport: "http", auth: "oauth", signedIn: false, status: "unchecked" })).toBe(true);
		expect(connectorNeedsSignIn({ transport: "http", auth: "oauth", signedIn: true, status: "connected" })).toBe(false);
		expect(connectorNeedsSignIn({ transport: "http", auth: "header", signedIn: false, status: "unchecked" })).toBe(false);
	});
});

describe("connectorLoaded and connectorReadyMessage", () => {
	it("sees a connector the session already runs", () => {
		expect(connectorLoaded([{ name: "stripe", status: "ready" }], "stripe")).toBe(true);
		expect(connectorLoaded([{ name: "stripe", status: "failed" }], "stripe")).toBe(false);
		expect(connectorLoaded(undefined, "stripe")).toBe(false);
	});

	it("says what the desktop says", () => {
		expect(connectorReadyMessage("stripe")).toBe("The stripe connector is ready. Continue.");
	});
});
