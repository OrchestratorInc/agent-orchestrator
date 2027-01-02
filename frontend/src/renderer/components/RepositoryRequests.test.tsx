import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpRepositoryRequest } from "../lib/cloud-cp";
import { cloudInboxQueryKey, publishLiveCloudNotificationEvent } from "../lib/cloud-notifications";
import { projectReposQueryKey } from "../hooks/useProjectBot";
import { cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";
import { ProjectRepositoryRequests, SessionRepositoryRequests } from "./RepositoryRequests";

const mocks = vi.hoisted(() => ({
	list: vi.fn(), approve: vi.fn(), decline: vi.fn(), navigate: vi.fn(), closeSettings: vi.fn(), connect: vi.fn(),
	features: ["repository-requests"] as string[], orgId: "org", userId: "u1",
}));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({
	client: { listRepositoryRequests: mocks.list, approveRepositoryRequest: mocks.approve, declineRepositoryRequest: mocks.decline },
	baseUrl: "https://cp.test", ready: true, userId: mocks.userId,
}) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: mocks.features }) }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: mocks.orgId } }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ signIn: vi.fn() }) }));
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => mocks.navigate }));
vi.mock("../stores/ui-store", () => ({ useUiStore: (pick: (state: unknown) => unknown) => pick({ closeSettings: mocks.closeSettings }) }));
vi.mock("./CloudProjectSetup", async () => {
	const { useState } = await import("react");
	return {
		useCloudGitHubAppConnection: () => {
			const [busy, setBusy] = useState(false);
			return { busy, error: null, connect: async () => { setBusy(true); await mocks.connect(); setBusy(false); } };
		},
		CloudGitHubConnectionStatus: () => null,
	};
});

let server: CloudCpRepositoryRequest[];
let queryClient: QueryClient;

function request(id: string, repo: string, over: Partial<CloudCpRepositoryRequest> = {}): CloudCpRepositoryRequest {
	return {
		id, projectId: "project", sessionId: "session", sessionName: "Fix login", action: "push", status: "pending", canDecide: true,
		repository: { fullName: repo, url: `https://github.com/${repo}`, githubRepositoryId: "7" },
		requestedBy: { userId: "u1", name: "Ada" }, createdAt: `2026-12-23T10:00:0${id}Z`, ...over,
	};
}
const decided = (id: string, status: "approved" | "declined") => {
	server = server.map((entry) => entry.id === id ? { ...entry, status, canDecide: false, decidedBy: { userId: "u2", name: "Grace" } } : entry);
	return server.find((entry) => entry.id === id)!;
};
const chat = (version?: string) => <QueryClientProvider client={queryClient}><SessionRepositoryRequests orgId="org" projectId="project" sessionId="session" version={version} /></QueryClientProvider>;
const settings = () => <QueryClientProvider client={queryClient}><ProjectRepositoryRequests orgId="org" projectId="project" /></QueryClientProvider>;
const notify = (type: string, projectId: string) => act(async () => publishLiveCloudNotificationEvent({
	sequence: 1, orgId: "org", recipientUserId: "u1", kind: "notification_created", createdAt: "",
	notification: { id: "n", source: "cloud", orgId: "org", projectId, type, title: "", body: "", status: "unread", createdAt: "", updatedAt: "" },
}));
const card = (repo: string) => screen.findByRole("group", { name: repo });

beforeEach(() => {
	vi.clearAllMocks();
	mocks.features = ["repository-requests"];
	mocks.orgId = "org";
	mocks.userId = "u1";
	server = [request("1", "acme/api")];
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	mocks.list.mockImplementation(async () => ({ repositoryRequests: server }));
	mocks.approve.mockImplementation(async (_org: string, id: string) => ({ repositoryRequest: decided(id, "approved") }));
	mocks.decline.mockImplementation(async (_org: string, id: string) => ({ repositoryRequest: decided(id, "declined") }));
});

describe("SessionRepositoryRequests", () => {
	it("never shows one account's requests to the next", async () => {
		const first = render(chat("v1"));
		await card("acme/api");
		first.unmount();
		mocks.userId = "u2";
		mocks.list.mockRejectedValue(new CloudCpError("forbidden", { status: 403, code: "forbidden" }));
		render(chat("v1"));
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
		expect(screen.queryByRole("group")).toBeNull();
	});

	it("reads nothing until the live stream says the project has requests, then again on each change", async () => {
		const view = render(chat());
		await act(async () => undefined);
		expect(mocks.list).not.toHaveBeenCalled();
		view.rerender(chat("v1"));
		await card("acme/api");
		expect(mocks.list).toHaveBeenCalledTimes(1);
		expect(mocks.list.mock.calls[0]?.slice(0, 3)).toEqual(["org", "project", { sessionId: "session" }]);
		server = [...server, request("2", "acme/web", { action: "something_new" })];
		view.rerender(chat("v2"));
		expect(within(await card("acme/web")).getByText("The agent wants to make changes there.")).toBeInTheDocument();
		view.rerender(chat());
		expect(screen.getAllByRole("group")).toHaveLength(2);
	});

	it("approves, says so, and makes the project's repositories stale", async () => {
		queryClient.setQueryData(projectReposQueryKey("project", { cloudOrgId: "org" }), []);
		queryClient.setQueryData(["cloud-project-settings", "https://cp.test", "org", "project"], {});
		render(chat("v1"));
		const shown = await card("acme/api");
		expect(shown).toHaveTextContent("Every session of this project, running or new, can then make changes there");
		await userEvent.click(within(shown).getByRole("button", { name: "Approve" }));
		expect(await screen.findByText("acme/api was added to this project")).toBeInTheDocument();
		expect(mocks.approve).toHaveBeenCalledWith("org", "1");
		expect(queryClient.getQueryState(projectReposQueryKey("project", { cloudOrgId: "org" }))?.isInvalidated).toBe(true);
		expect(queryClient.getQueryState(["cloud-project-settings", "https://cp.test", "org", "project"])?.isInvalidated).toBe(true);
		await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
	});

	it("says a decline stands before declining one of several", async () => {
		server = [request("1", "acme/api"), request("2", "acme/web")];
		render(chat("v1"));
		const shown = await card("acme/api");
		expect(shown).toHaveTextContent("Declining stands for the rest of the session that asked.");
		await userEvent.click(within(shown).getByRole("button", { name: "Decline" }));
		expect(await screen.findByText("acme/api was declined")).toBeInTheDocument();
		expect(within(await card("acme/web")).getByRole("button", { name: "Approve" })).toBeEnabled();
		expect(mocks.approve).not.toHaveBeenCalled();
	});

	it("tells someone who may not decide who can, and lets them hide it", async () => {
		server = [request("1", "acme/api", { canDecide: false })];
		render(chat("v1"));
		const shown = await card("acme/api");
		expect(shown).toHaveTextContent("An organization owner or admin has to decide.");
		expect(within(shown).queryByRole("button", { name: /Approve|Decline/ })).not.toBeInTheDocument();
		await userEvent.click(within(shown).getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
	});

	it.each([
		["the approval", async () => ({ repositoryRequest: decided("1", "approved") }), "acme/api was added to this project"],
		["someone else's earlier decision", async () => {
			decided("1", "declined");
			throw new CloudCpError("already declined", { status: 409, code: "repository_request_decided" });
		}, "acme/api was declined"],
	])("shows %s while the live stream is down and an older read is unanswered", async (_name, approve, outcome) => {
		mocks.approve.mockImplementation(approve);
		const view = render(chat("v1"));
		await card("acme/api");
		mocks.list.mockImplementationOnce(() => new Promise(() => undefined));
		view.rerender(chat("v2"));
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
		view.rerender(chat());
		await userEvent.click(screen.getByRole("button", { name: "Approve" }));
		expect(await screen.findByText(outcome)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
	});

	it("shows the outcome quietly when someone else decided first", async () => {
		mocks.approve.mockImplementation(async () => {
			decided("1", "declined");
			throw new CloudCpError("already declined", { status: 409, code: "repository_request_decided" });
		});
		render(chat("v1"));
		await userEvent.click(within(await card("acme/api")).getByRole("button", { name: "Approve" }));
		expect(await screen.findByText("acme/api was declined")).toBeInTheDocument();
		expect(screen.getByText("Decided by Grace.")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("drops the buttons when the role changed before the decision", async () => {
		mocks.approve.mockImplementation(async () => {
			server = [request("1", "acme/api", { canDecide: false })];
			throw new CloudCpError("forbidden", { status: 403, code: "admin_required" });
		});
		render(chat("v1"));
		await userEvent.click(within(await card("acme/api")).getByRole("button", { name: "Approve" }));
		expect(await screen.findByText("An organization owner or admin has to decide.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Approve|Decline/ })).not.toBeInTheDocument();
	});

	it.each([
		["the project's repository limit", new CloudCpError("at most 9 additional repositories are allowed", { status: 422, code: "validation_error" }), /can't take this repository: at most 9/],
		["an unreachable control plane", new Error("Error invoking remote method 'cloudCp:request': Error: fetch failed"), /Couldn't reach AO Cloud/],
	])("keeps the request open after %s", async (_name, error, message) => {
		mocks.approve.mockRejectedValueOnce(error);
		render(chat("v1"));
		await userEvent.click(within(await card("acme/api")).getByRole("button", { name: "Approve" }));
		expect(await screen.findByRole("alert")).toHaveTextContent(message);
		await userEvent.click(screen.getByRole("button", { name: "Approve" }));
		expect(await screen.findByText("acme/api was added to this project")).toBeInTheDocument();
	});

	it("asks for the GitHub App first and allows approving once it reaches the repository", async () => {
		const unreachable = { fullName: "acme/api", url: "https://github.com/acme/api" };
		server = [request("1", "acme/api", { repository: unreachable })];
		mocks.connect.mockImplementation(async () => { server = [request("1", "acme/api")]; });
		render(chat("v1"));
		const shown = await card("acme/api");
		expect(shown).toHaveTextContent("Orchestrator's GitHub App can't reach acme/api yet.");
		expect(within(shown).getByRole("button", { name: "Approve" })).toBeDisabled();
		expect(within(shown).getByRole("button", { name: "Decline" })).toBeEnabled();
		await userEvent.click(within(shown).getByRole("button", { name: "Manage GitHub access" }));
		expect(mocks.connect).toHaveBeenCalledOnce();
		await waitFor(() => expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled());
	});

	it("shows nothing to someone the control plane refuses the list, and does not retry", async () => {
		mocks.list.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		const { container } = render(chat("v1"));
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.list).toHaveBeenCalledTimes(1);
		expect(container).toBeEmptyDOMElement();
	});
});

describe("ProjectRepositoryRequests", () => {
	it("reads and shows nothing while the server does not offer the feature", async () => {
		mocks.features = [];
		const { container } = render(settings());
		await act(async () => undefined);
		expect(mocks.list).not.toHaveBeenCalled();
		expect(container).toBeEmptyDOMElement();
	});

	it("lists pending requests only and opens the session that asked", async () => {
		server = [request("1", "acme/api"), request("2", "acme/old", { status: "declined" })];
		render(settings());
		const shown = await card("acme/api");
		expect(shown).toHaveTextContent("From a session that runs as Ada.");
		expect(screen.queryByRole("group", { name: "acme/old" })).not.toBeInTheDocument();
		await userEvent.click(within(shown).getByRole("button", { name: "Open session: Fix login" }));
		expect(mocks.closeSettings).toHaveBeenCalledOnce();
		expect(mocks.navigate).toHaveBeenCalledWith("project", "session");
	});

	it("reads again when a decider's notification says a request changed, and only then", async () => {
		server = [];
		render(settings());
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
		server = [request("1", "acme/api")];
		await notify("mentioned", "project");
		await notify("repository_requested", "other");
		expect(mocks.list).toHaveBeenCalledTimes(1);
		await notify("repository_requested", "project");
		expect(await card("acme/api")).toBeInTheDocument();
	});

	it("reads again for a request that arrives during the first read", async () => {
		mocks.list.mockImplementationOnce(() => new Promise(() => undefined));
		render(settings());
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
		await notify("repository_requested", "project");
		expect(await card("acme/api")).toBeInTheDocument();
	});

	it("catches up from the inbox on what the stream missed, an approval included", async () => {
		const settingsKey = ["cloud-project-settings", "https://cp.test", "org", "project"];
		const inbox = (resolvedAt?: string) => queryClient.setQueryData(cloudInboxQueryKey("https://cp.test", "u1"), {
			items: [{ id: "n", type: "repository_requested", projectId: "project", resolvedAt }], unreadCount: 0,
		});
		queryClient.setQueryData(settingsKey, {});
		server = [];
		render(settings());
		await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(1));
		server = [request("1", "acme/api")];
		act(() => { inbox(); });
		await card("acme/api");
		server = [...server, request("2", "acme/web", { status: "approved" })];
		act(() => { inbox("2026-12-23T10:00:00Z"); });
		await waitFor(() => expect(queryClient.getQueryState(settingsKey)?.isInvalidated).toBe(true));
		expect(mocks.list).toHaveBeenCalledTimes(3);
	});

	it("says when the session that asked has ended", async () => {
		queryClient.setQueryData([...cloudSessionsQueryKey, "https://cp.test", "org"], [{ id: "session", isTerminated: true }]);
		render(settings());
		const shown = await card("acme/api");
		expect(shown).toHaveTextContent("The session that asked has ended.");
		expect(shown).not.toHaveTextContent("Declining stands");
	});

	it("offers a retry when the list could not be read", async () => {
		mocks.list.mockRejectedValueOnce(new CloudCpError("x", { status: 503 })).mockRejectedValueOnce(new CloudCpError("x", { status: 503 }));
		render(settings());
		await userEvent.click(await screen.findByRole("button", { name: "Retry" }, { timeout: 4000 }));
		expect(await card("acme/api")).toBeInTheDocument();
	});
});
