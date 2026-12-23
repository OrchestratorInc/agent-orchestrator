import { QueryClient } from "@tanstack/react-query";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchResourceStops, resourceStopsQueryOptions, stoppedForResource, type ResourceStop } from "../lib/resource-stops";

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("../lib/platform", async (importOriginal) => ({ ...(await importOriginal<object>()), isMacPlatform: () => platform.mac }));
const capture = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../lib/telemetry", async (importOriginal) => ({ ...(await importOriginal<object>()), captureRendererEvent: capture }));
const signIn = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<{ aoBridge: Record<string, unknown> }>();
	return { aoBridge: { ...actual.aoBridge, cloud: { ...(actual.aoBridge.cloud as object), signIn } } };
});
const navigateToSession = vi.hoisted(() => vi.fn());
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => navigateToSession }));
const route = vi.hoisted(() => ({ params: {} as { hostId?: string; sessionId?: string } }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...(await importOriginal<object>()), useParams: () => route.params }));
const daemon = vi.hoisted(() => ({ stops: [] as unknown[], old: false }));
const api = vi.hoisted(() => ({
	GET: vi.fn(async () => (daemon.old ? { response: { status: 404 } } : { data: { stops: daemon.stops }, response: { status: 200 } })),
	DELETE: vi.fn(async (_path: string, init: { params: { path: { sessionId: string } } }) => {
		daemon.stops = daemon.stops.filter((stop) => (stop as { sessionId: string }).sessionId !== init.params.path.sessionId);
		return {};
	}),
}));
vi.mock("../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: api }));

import { ResourceStopSessionNotice, ResourceStopSidebarNotice } from "./ResourceStopNotice";
import { renderWithApp, workerSession } from "./cloud-suggestions/__tests__/helpers";
import { NOW, session, signals } from "../lib/cloud-suggestions/__tests__/fixtures";
import { emptyHistory } from "../lib/cloud-suggestions/history";
import { resetCloudSuggestionsStore, useCloudSuggestionsStore } from "../lib/cloud-suggestions/store";
import type { SignalSnapshot } from "../lib/cloud-suggestions/types";
import { useUiStore } from "../stores/ui-store";

let nth = 0;
/** Each stop happens at its own time, as two stops do. */
function stop(sessionId: string, overrides: Partial<ResourceStop> = {}): ResourceStop {
	return { sessionId, projectId: "p1", name: `old ${sessionId}`, cause: "out_of_disk", stoppedAt: new Date(NOW + nth++).toISOString(), ...overrides };
}

const orchestrator = workerSession("o1", { kind: "orchestrator" });
const exited = (id: string, overrides = {}) => workerSession(id, { activity: { state: "exited", lastActivityAt: "" }, ...overrides } as never);
const stopped = ["w1", "w2"].map((id) => session({ id, running: false }));

function publish(overrides: SignalSnapshot = {}) {
	act(() => useCloudSuggestionsStore.getState().publish({ visible: [], signals: signals({ sessions: stopped, ...overrides }), now: NOW }));
}

beforeEach(() => {
	window.localStorage.clear();
	resetCloudSuggestionsStore();
	Object.assign(daemon, { stops: [], old: false });
	platform.mac = true;
	route.params = {};
	for (const mock of [capture, signIn, navigateToSession, api.GET, api.DELETE]) mock.mockClear();
	useUiStore.setState({ moveSessionTarget: null });
});

describe("in the session", () => {
	const show = (id = "w1") => {
		const sessions = [orchestrator, exited("w1"), exited("w2")];
		return renderWithApp(<ResourceStopSessionNotice session={sessions.find((s) => s.id === id)!}><p>otherwise</p></ResourceStopSessionNotice>, sessions);
	};

	it("says why the agent stopped and offers the move", async () => {
		daemon.stops = [stop("w1")];
		publish();
		show();
		const notice = await screen.findByRole("region", { name: "Stopped agents" });
		expect(notice).toHaveTextContent("This agent stopped because this Mac ran out of disk space.");
		expect(notice).toHaveTextContent("Free up space and resume, or move to the cloud to keep going.");
		expect(screen.queryByText("otherwise")).not.toBeInTheDocument();
		await userEvent.click(within(notice).getByRole("button", { name: "Move to cloud" }));
		expect(useUiStore.getState().moveSessionTarget?.id).toBe("w1");
		expect(capture).toHaveBeenCalledWith("ao.renderer.cloud_suggestion_shown", expect.objectContaining({ rule: "agent_stopped", surface: "session_banner" }));
	});

	it("says memory, and this computer, when that is what it was", async () => {
		platform.mac = false;
		daemon.stops = [stop("w1", { cause: "out_of_memory" })];
		publish();
		show();
		expect(await screen.findByTestId("resource-stop-session")).toHaveTextContent("This agent stopped because this computer ran out of memory.");
	});

	it("lists agents that stopped together once, and moves them together", async () => {
		daemon.stops = [stop("w1"), stop("w2")];
		publish();
		show();
		const notice = await screen.findByTestId("resource-stop-session");
		expect(notice).toHaveTextContent("2 agents stopped because this Mac ran out of disk space.");
		expect(notice).toHaveTextContent("billing: w1 and billing: w2");
		await userEvent.click(within(notice).getByRole("button", { name: "Move to cloud" }));
		expect(useCloudSuggestionsStore.getState().batchMove?.sessionIds).toEqual(["w1", "w2"]);
	});

	it("shows an orchestrator what became of its workers", async () => {
		daemon.stops = [stop("w1")];
		publish();
		show("o1");
		const notice = await screen.findByTestId("resource-stop-session");
		expect(notice).toHaveTextContent("1 agent stopped because this Mac ran out of disk space.");
		expect(notice).toHaveTextContent("billing: w1");
	});

	it("names an orchestrator that stopped by its role, not its id", async () => {
		daemon.stops = [stop("w1"), stop("o1", { name: undefined })];
		publish();
		show("o1");
		expect(await screen.findByTestId("resource-stop-session")).toHaveTextContent("billing: w1 and Orchestrator");
	});

	it("shows what it wraps in a session it does not concern, and with a daemon that does not know", async () => {
		daemon.stops = [stop("w2")];
		const { unmount } = show();
		await waitFor(() => expect(api.GET).toHaveBeenCalled());
		expect(screen.getByText("otherwise")).toBeInTheDocument();
		expect(screen.queryByTestId("resource-stop-session")).not.toBeInTheDocument();
		unmount();
		daemon.old = true;
		show();
		await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(2));
		expect(screen.getByText("otherwise")).toBeInTheDocument();
	});

	const inCloud = [{ ...stopped[0], inCloud: true }];
	it.each<[string, SignalSnapshot]>([
		["the person chose to do nothing", { userEnabled: false }],
		["cloud is off", { cloudAccount: { cloudEnabled: false, signedIn: true } }],
		["the organization has no cloud to run in", { cloudAccount: { cloudEnabled: true, signedIn: true, offeringAvailable: false } }],
		["the project has no GitHub remote", { projects: [{ id: "p1", githubRemote: false }] }],
		["the remote is not known yet", { projects: [] }],
		["it is moving already", { sessions: [{ ...stopped[0], moving: true }] }],
		["it is in the cloud already", { sessions: inCloud }],
		["nothing has been read yet", { config: undefined }],
	])("gives the reason without the offer when %s", async (_name, overrides) => {
		daemon.stops = [stop("w1")];
		publish(overrides);
		show();
		const notice = await screen.findByTestId("resource-stop-session");
		expect(notice).toHaveTextContent("Free up space, then resume.");
		expect(within(notice).queryByRole("button", { name: "Move to cloud" })).not.toBeInTheDocument();
		expect(capture).not.toHaveBeenCalled();
	});

	it("still offers the move while suggestions are snoozed and the session is past its cap", async () => {
		daemon.stops = [stop("w1")];
		publish({ history: { ...emptyHistory(), snoozedUntil: Date.now() + 86_400_000, shown: { "session:w1": 9 } } });
		show();
		expect(await screen.findByRole("button", { name: "Move to cloud" })).toBeEnabled();
	});

	it("signs in first when signed out", async () => {
		daemon.stops = [stop("w1")];
		publish({ cloudAccount: { cloudEnabled: true, signedIn: false } });
		show();
		await userEvent.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(signIn).toHaveBeenCalledTimes(1);
		expect(useCloudSuggestionsStore.getState().signingIn?.sessionIds).toEqual(["w1"]);
		expect(useUiStore.getState().moveSessionTarget).toBeNull();
	});

	it("forgets a sign-in under way when it is closed, so no move opens later", async () => {
		daemon.stops = [stop("w1")];
		publish({ cloudAccount: { cloudEnabled: true, signedIn: false } });
		show();
		await userEvent.click(await screen.findByRole("button", { name: "Move to cloud" }));
		expect(useCloudSuggestionsStore.getState().signingIn).toBeDefined();
		await userEvent.click(screen.getByTestId("resource-stop-dismiss"));
		expect(useCloudSuggestionsStore.getState().signingIn).toBeUndefined();
	});

	it("closes for every agent it lists", async () => {
		daemon.stops = [stop("w1"), stop("w2")];
		publish();
		show();
		await userEvent.click(await screen.findByTestId("resource-stop-dismiss"));
		await waitFor(() => expect(screen.queryByTestId("resource-stop-session")).not.toBeInTheDocument());
		expect(daemon.stops).toEqual([]);
	});
});

describe("over the sidebar", () => {
	const sessions = [orchestrator, exited("w1"), exited("w2")];

	it("shows stops the open session does not show, and goes to them", async () => {
		daemon.stops = [stop("w1")];
		publish();
		route.params = { sessionId: "w2" };
		renderWithApp(<ResourceStopSidebarNotice><p>otherwise</p></ResourceStopSidebarNotice>, sessions);
		const notice = await screen.findByTestId("resource-stop-sidebar");
		expect(notice).toHaveTextContent("1 agent stopped because this Mac ran out of disk space.");
		await userEvent.click(within(notice).getByRole("button", { name: "Show" }));
		expect(navigateToSession).toHaveBeenCalledWith("p1", "w1");
		expect(within(notice).getByRole("button", { name: "Move to cloud" })).toBeEnabled();
	});

	it("shows this computer's stops beside a remote host's session of the same id", async () => {
		daemon.stops = [stop("w1")];
		route.params = { hostId: "host-2", sessionId: "w1" };
		renderWithApp(<ResourceStopSidebarNotice />, sessions);
		expect(await screen.findByTestId("resource-stop-sidebar")).toBeInTheDocument();
	});

	it.each(["w1", "o1"])("leaves it to %s's own view, with no second offer beside it", async (open) => {
		daemon.stops = [stop("w1")];
		publish();
		route.params = { sessionId: open };
		renderWithApp(<ResourceStopSidebarNotice><p>otherwise</p></ResourceStopSidebarNotice>, sessions);
		await waitFor(() => expect(screen.queryByText("otherwise")).not.toBeInTheDocument());
		expect(screen.queryByTestId("resource-stop-sidebar")).not.toBeInTheDocument();
	});

	it("shows what it wraps once no agent is stopped", async () => {
		route.params = { sessionId: "w1" };
		renderWithApp(<ResourceStopSidebarNotice><p>otherwise</p></ResourceStopSidebarNotice>, sessions);
		await waitFor(() => expect(api.GET).toHaveBeenCalled());
		await act(async () => {});
		expect(screen.getByText("otherwise")).toBeInTheDocument();
	});
});

it("asks a daemon without the route rarely, and one that fails as often as before", async () => {
	const pollMs = async () => resourceStopsQueryOptions.refetchInterval({ state: { data: await fetchResourceStops().catch(() => undefined) } });
	const usual = await pollMs();
	daemon.old = true;
	expect(await pollMs()).toBeGreaterThan(usual);
	api.GET.mockResolvedValueOnce({ response: { status: 500 } });
	expect(await pollMs()).toBe(usual);
});

it("leaves an agent stopped while the daemon cannot say why it stopped, unless it never could", async () => {
	const stopped = () => stoppedForResource(new QueryClient(), "w1");
	expect(await stopped()).toBe(false);
	daemon.stops = [stop("w1")];
	expect(await stopped()).toBe(true);
	api.GET.mockResolvedValueOnce({ response: { status: 500 } });
	expect(await stopped()).toBe(true);
	api.GET.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	expect(await stopped()).toBe(true);
	daemon.old = true;
	expect(await stopped()).toBe(false);
});

it("asks again before an agent starts by itself, however new the last answer is", async () => {
	const client = new QueryClient();
	expect(await stoppedForResource(client, "w1")).toBe(false);
	daemon.stops = [stop("w1")];
	expect(await stoppedForResource(client, "w1")).toBe(true);
});
