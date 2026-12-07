import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingApproval } from "../../lib/approvals";

const state = vi.hoisted(() => ({
	pending: [] as PendingApproval[],
	remote: [] as PendingApproval[],
	routedSessionId: undefined as string | undefined,
	routedHostId: undefined as string | undefined,
	decide: vi.fn(async () => undefined),
	navigate: vi.fn(),
}));

vi.mock("../../lib/approvals", () => ({
	usePendingApprovals: () => ({ data: state.pending }),
	useRemotePendingApprovals: () => state.remote,
	decideApproval: state.decide,
	fetchApprovalPolicy: async () => ({ mode: "risky", defaultMode: "risky", sites: [] }),
	setApprovalMode: async () => ({ mode: "risky", defaultMode: "risky", sites: [] }),
}));
vi.mock("@tanstack/react-router", () => ({
	useRouterState: ({ select }: { select: (s: unknown) => unknown }) =>
		select({
			matches: [
				{
					params: state.routedSessionId
						? { sessionId: state.routedSessionId, ...(state.routedHostId ? { hostId: state.routedHostId } : {}) }
						: {},
				},
			],
		}),
}));
vi.mock("../../lib/navigate-to-session", () => ({ useNavigateToSession: () => state.navigate }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: [{ id: "proj", sessions: [{ id: "ao-2", title: "Book flights" }] }] }),
}));

import { aoBridge } from "../../lib/bridge";
import { pruneSavedLogins } from "../../lib/login-request-saves";
import { useUiStore } from "../../stores/ui-store";
import { GlobalApprovalCard, SessionApprovalDock, SessionChatApprovalCard } from "./ApprovalHost";

function request(id: string, sessionId: string): PendingApproval {
	return {
		id, kind: "browser-action", sessionId, site: "shop.example", action: `Click "Pay" (${id})`, category: "payment",
		reason: "reads like a payment", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 90_000).toISOString(),
	};
}

function renderWith(node: React.ReactNode) {
	return render(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

describe("approval hosts", () => {
	beforeEach(() => {
		state.pending = [];
		state.remote = [];
		state.routedSessionId = undefined;
		state.routedHostId = undefined;
		state.decide.mockClear();
		state.navigate.mockClear();
		// Every request from an earlier test has ended.
		pruneSavedLogins([]);
	});

	it("shows a session's oldest request in that session only", async () => {
		state.pending = [request("a", "ao-1"), request("b", "ao-2"), request("c", "ao-1")];
		renderWith(<SessionApprovalDock sessionId="ao-1" />);
		expect(screen.getByTestId("approval-action")).toHaveTextContent("(a)");
		expect(screen.getByText("+1 more")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("a", "allow-once", expect.anything(), undefined));
	});

	it("shows a session's request at the end of its chat and leaves once decided", async () => {
		state.pending = [request("a", "ao-1"), request("b", "ao-2")];
		const { container, rerender } = renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		expect(screen.getByTestId("approval-action")).toHaveTextContent("(a)");
		expect(screen.getByText(/Payment/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("a", "allow-once", expect.anything(), undefined));
		state.pending = [request("b", "ao-2")];
		rerender(<QueryClientProvider client={new QueryClient()}><SessionChatApprovalCard sessionId="ao-1" /></QueryClientProvider>);
		expect(container).toBeEmptyDOMElement();
	});

	it("keeps Always allow behind Allow's menu, and Escape denies in the chat card", async () => {
		state.pending = [request("a", "ao-1")];
		renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		expect(screen.queryByText("Always allow on shop.example")).not.toBeInTheDocument();
		fireEvent.keyDown(screen.getByRole("button", { name: "Allow once" }), { key: "Enter" });
		expect(state.decide).not.toHaveBeenCalled();
		fireEvent.keyDown(screen.getByTestId("approval-prompt"), { key: "Escape" });
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("a", "deny", expect.anything(), undefined));
	});

	it("renders nothing for a session with no requests", () => {
		state.pending = [request("b", "ao-2")];
		const { container } = renderWith(<SessionApprovalDock sessionId="ao-1" />);
		expect(container).toBeEmptyDOMElement();
	});

	it("shows other sessions' requests app-wide, named, and opens the session", () => {
		state.pending = [request("a", "ao-1"), request("b", "ao-2")];
		state.routedSessionId = "ao-1";
		renderWith(<GlobalApprovalCard />);
		expect(screen.getByTestId("approval-action")).toHaveTextContent("(b)");
		fireEvent.click(screen.getByRole("button", { name: "Book flights" }));
		expect(state.navigate).toHaveBeenCalledWith("proj", "ao-2", undefined);
	});

	it("shows a self-hosted remote host's request app-wide and decides it on that host", async () => {
		state.remote = [{ ...request("r", "ao-9"), hostId: "box-b" }];
		state.routedSessionId = "ao-1";
		renderWith(<GlobalApprovalCard />);
		expect(screen.getByTestId("approval-action")).toHaveTextContent("(r)");
		fireEvent.click(screen.getByRole("button", { name: /Deny/ }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("r", "deny", expect.anything(), "box-b"));
		fireEvent.click(screen.getByRole("button", { name: "ao-9" }));
		expect(state.navigate).toHaveBeenCalledWith(undefined, "ao-9", "box-b");
	});

	it("keeps a remote session's request in that session's dock, not the local one with the same id", () => {
		state.pending = [request("local", "ao-9")];
		state.remote = [{ ...request("r", "ao-9"), hostId: "box-b" }];
		state.routedSessionId = "ao-9";
		state.routedHostId = "box-b";
		renderWith(<SessionApprovalDock sessionId="ao-9" hostId="box-b" />);
		expect(screen.getByTestId("approval-action")).toHaveTextContent("(r)");
		const { unmount } = renderWith(<GlobalApprovalCard />);
		// The open remote session shows its own; the local one is elsewhere.
		expect(screen.getAllByTestId("approval-action").map((node) => node.textContent)).toEqual(
			expect.arrayContaining([expect.stringContaining("(local)")]),
		);
		unmount();
	});

	it("shows the open session's request app-wide while Settings covers the session", () => {
		state.pending = [request("a", "ao-1")];
		state.routedSessionId = "ao-1";
		useUiStore.setState({ settingsModal: { scope: "global" } } as never);
		try {
			renderWith(<GlobalApprovalCard />);
			expect(screen.getByTestId("approval-action")).toHaveTextContent("(a)");
		} finally {
			useUiStore.setState({ settingsModal: null } as never);
		}
	});

	it("offers no Always allow for the catch-all script category on any card", async () => {
		// The daemon refuses a site rule for "script" (eval, wait --fn, unknown
		// commands), so no card may offer one. The chat card's menu still holds
		// this session's approval setting.
		const script = { ...request("a", "ao-2"), category: "script", action: 'Run "wait --fn …"' } as PendingApproval;
		state.pending = [script];
		const app = renderWith(<GlobalApprovalCard />);
		expect(screen.queryByRole("checkbox", { name: /Always allow/ })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument();
		app.unmount();
		state.pending = [{ ...script, sessionId: "ao-1" }];
		renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		fireEvent.keyDown(screen.getByRole("button", { name: "More approval options" }), { key: "ArrowDown" });
		expect(await screen.findByRole("menuitem", { name: /This session/ })).toBeInTheDocument();
		expect(screen.queryByText(/Always allow/)).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Allow once" })).toBeInTheDocument();
	});

	it("offers to always allow unreadable actions on the site", () => {
		state.pending = [{ ...request("a", "ao-2"), category: "unidentified", action: "Click element e343 on shop.example" } as PendingApproval];
		renderWith(<GlobalApprovalCard />);
		expect(screen.getByText(/Unreadable element/)).toBeInTheDocument();
		expect(screen.getByRole("checkbox", { name: "Always allow unreadable actions on shop.example" })).toBeInTheDocument();
	});

	it("allows a site for good only when its box is ticked", async () => {
		state.pending = [request("a", "ao-2")];
		renderWith(<GlobalApprovalCard />);
		fireEvent.click(screen.getByRole("checkbox", { name: "Always allow on shop.example" }));
		fireEvent.click(screen.getByRole("button", { name: "Allow" }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("a", "allow-site", expect.anything(), undefined));
	});

	it("previews why the action was flagged", () => {
		state.pending = [request("a", "ao-2")];
		renderWith(<GlobalApprovalCard />);
		expect(screen.queryByText("reads like a payment")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Preview" }));
		expect(screen.getByText("reads like a payment")).toBeVisible();
	});

	it("stays out of the way when the only request belongs to the open session", () => {
		state.pending = [request("a", "ao-1")];
		state.routedSessionId = "ao-1";
		const { container } = renderWith(<GlobalApprovalCard />);
		expect(container).toBeEmptyDOMElement();
	});

	it("saves a login straight into the vault and answers login-saved, never sending the password", async () => {
		const save = vi.spyOn(aoBridge.vault, "save").mockResolvedValue({ id: "v1" } as never);
		state.pending = [loginRequest("l", "ao-1")];
		renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		expect(screen.getByTestId("login-request")).toHaveTextContent("Login needed");
		expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Save a login" }));
		const submit = screen.getByRole("button", { name: "Save and sign in" });
		expect(submit).toBeDisabled();
		fireEvent.change(screen.getByLabelText("Username or email"), { target: { value: "tomsmith" } });
		fireEvent.change(screen.getByLabelText("Password"), { target: { value: "s3cret!" } });
		fireEvent.click(submit);
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("l", "login-saved", expect.anything(), undefined, "v1"));
		expect(save).toHaveBeenCalledWith({
			origins: ["https://login.example"], username: "tomsmith", password: "s3cret!", allowedProjects: ["proj"],
		});
		expect(JSON.stringify(state.decide.mock.calls)).not.toContain("s3cret!");
		save.mockRestore();
	});

	it("saves a password-only login and, if the answer fails to send, retries the answer without saving twice", async () => {
		const save = vi.spyOn(aoBridge.vault, "save").mockResolvedValue({ id: "v2" } as never);
		state.decide.mockRejectedValueOnce(new Error("offline"));
		state.pending = [loginRequest("l", "ao-1")];
		renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		fireEvent.click(screen.getByRole("button", { name: "Save a login" }));
		fireEvent.change(screen.getByLabelText("Password"), { target: { value: "s3cret!" } });
		fireEvent.click(screen.getByRole("button", { name: "Save and sign in" }));
		expect(await screen.findByText(/The decision could not be sent/)).toBeInTheDocument();
		expect(save).toHaveBeenCalledWith(expect.objectContaining({ username: "", password: "s3cret!" }));
		fireEvent.click(screen.getByRole("button", { name: "Save and sign in" }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledTimes(2));
		expect(state.decide).toHaveBeenLastCalledWith("l", "login-saved", expect.anything(), undefined, "v2");
		expect(save).toHaveBeenCalledTimes(1);
		save.mockRestore();
	});

	it("keeps the saved item across a remount, so the retry never saves twice", async () => {
		const save = vi.spyOn(aoBridge.vault, "save").mockResolvedValue({ id: "v3" } as never);
		state.decide.mockRejectedValueOnce(new Error("offline"));
		state.pending = [loginRequest("l3", "ao-1")];
		const first = renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		fireEvent.click(screen.getByRole("button", { name: "Save a login" }));
		fireEvent.change(screen.getByLabelText("Password"), { target: { value: "s3cret!" } });
		fireEvent.click(screen.getByRole("button", { name: "Save and sign in" }));
		expect(await screen.findByText(/The decision could not be sent/)).toBeInTheDocument();
		first.unmount();
		// Opening a file hands the request over to the session dock.
		renderWith(<SessionApprovalDock sessionId="ao-1" />);
		expect(screen.getByLabelText("Password")).toHaveValue("");
		fireEvent.click(screen.getByRole("button", { name: "Save and sign in" }));
		await waitFor(() => expect(state.decide).toHaveBeenLastCalledWith("l3", "login-saved", expect.anything(), undefined, "v3"));
		expect(save).toHaveBeenCalledTimes(1);
		save.mockRestore();
	});

	it("keeps the request open when the vault refuses the save", async () => {
		state.pending = [loginRequest("l", "ao-1")];
		renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		fireEvent.click(screen.getByRole("button", { name: "Save a login" }));
		fireEvent.change(screen.getByLabelText("Username or email"), { target: { value: "tomsmith" } });
		fireEvent.change(screen.getByLabelText("Password"), { target: { value: "s3cret!" } });
		fireEvent.click(screen.getByRole("button", { name: "Save and sign in" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Saved passwords need the desktop app");
		expect(state.decide).not.toHaveBeenCalled();
	});

	it("lets the user sign in in the Browser panel, and Escape steps back before it denies", async () => {
		state.pending = [loginRequest("l", "ao-1")];
		renderWith(<SessionApprovalDock sessionId="ao-1" />);
		fireEvent.click(screen.getByRole("button", { name: "Save a login" }));
		fireEvent.keyDown(screen.getByTestId("login-request"), { key: "Escape" });
		expect(state.decide).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "I'll type it in the panel" }));
		const inspector = useUiStore.getState().inspectorSessions["ao-1"];
		expect(inspector?.view).toBe("browser");
		expect(inspector?.isOpen).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Done" }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("l", "signed-in", expect.anything(), undefined));
		state.decide.mockClear();
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		fireEvent.keyDown(screen.getByTestId("login-request"), { key: "Escape" });
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("l", "deny", expect.anything(), undefined));
	});

	it("sends a login request from another session to that session instead of allowing it", () => {
		state.pending = [loginRequest("l", "ao-2")];
		renderWith(<GlobalApprovalCard />);
		expect(screen.getByTestId("global-approval-card")).toHaveTextContent("Login needed");
		expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
		useUiStore.setState({ settingsModal: { scope: "global" } as never });
		fireEvent.click(screen.getByRole("button", { name: "Open session" }));
		expect(state.navigate).toHaveBeenCalledWith("proj", "ao-2", undefined);
		// Global Settings hid the session the login is answered in.
		expect(useUiStore.getState().settingsModal).toBeNull();
	});

	// No card offers Allow, or the mode menu behind it, for a request this app
	// cannot allow: a login request has its own form, and a kind a newer
	// daemon added can only be denied, since this app cannot say what allowing
	// it would do.
	it.each([
		["a login request", loginRequest],
		["a kind this app does not know", futureRequest],
	])("never offers Allow once for %s, on any card", (_, make) => {
		const surfaces: [string, React.ReactNode, string][] = [
			["session dock", <SessionApprovalDock key="dock" sessionId="ao-1" />, "ao-1"],
			["chat card", <SessionChatApprovalCard key="chat" sessionId="ao-1" />, "ao-1"],
			["app-wide card", <GlobalApprovalCard key="global" />, "ao-2"],
		];
		for (const [surface, node, sessionId] of surfaces) {
			state.pending = [make("x", sessionId)];
			const { unmount } = renderWith(node);
			expect(screen.queryByRole("button", { name: "Allow once" }), surface).not.toBeInTheDocument();
			expect(screen.queryByRole("button", { name: /^Allow/ }), surface).not.toBeInTheDocument();
			expect(screen.queryByTestId("approval-allow-menu"), surface).not.toBeInTheDocument();
			expect(screen.getByRole("button", { name: /^Deny/ }), surface).toBeInTheDocument();
			unmount();
		}
	});

	it("says a request this app does not know can only be denied here, and opens its session from the app-wide card", async () => {
		state.pending = [futureRequest("f", "ao-1")];
		const { unmount } = renderWith(<SessionChatApprovalCard sessionId="ao-1" />);
		expect(screen.getByTestId("session-approval-card")).toHaveTextContent("can't answer this request");
		fireEvent.click(screen.getByRole("button", { name: /^Deny/ }));
		await waitFor(() => expect(state.decide).toHaveBeenCalledWith("f", "deny", expect.anything(), undefined));
		unmount();
		state.pending = [futureRequest("f", "ao-2")];
		renderWith(<GlobalApprovalCard />);
		expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Open session" }));
		expect(state.navigate).toHaveBeenCalledWith("proj", "ao-2", undefined);
	});
});

function futureRequest(id: string, sessionId: string): PendingApproval {
	return { ...request(id, sessionId), kind: "future-kind" as PendingApproval["kind"], action: "Do something new on shop.example" };
}

function loginRequest(id: string, sessionId: string): PendingApproval {
	return {
		id, kind: "credential-request", sessionId, site: "", url: "https://login.example/login", action: "Sign in to https://login.example",
		category: "credential", reason: "no login is saved", origin: "https://login.example", projectId: "proj",
		createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 90_000).toISOString(),
	};
}
