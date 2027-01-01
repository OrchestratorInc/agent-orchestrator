import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
	routerNavigate: vi.fn(),
	realPermissionDiscovery: false,
	delete: vi.fn(),
	get: vi.fn(),
	post: vi.fn(),
	put: vi.fn(),
	remoteGet: vi.fn(),
	remotePost: vi.fn(),
	remoteDelete: vi.fn(),
	connectedHostIds: ["box-a"],
	capture: vi.fn(),
	ensureReadiness: vi.fn(),
	ensureTargetedReadiness: vi.fn(),
	agentValues: [] as string[],
	nextAgent: undefined as string | undefined,
	agentCatalog: undefined as { agents: ReturnType<typeof import("../test/agent-readiness-fixtures").agentReadiness>[] } | undefined,
	cloudProjects: [] as Array<{ id: string; displayName: string; repositoryUrl: string; defaultBranch: string; config: Record<string, unknown> }>,
	cloudCreateSession: vi.fn(),
	cloudCreateStandaloneAgent: vi.fn(),
	seedCreatedStandaloneAgent: vi.fn(),
	cloudDeleteSession: vi.fn(),
	cloudRenameSession: vi.fn(),
	cloudSendSessionMessage: vi.fn(),
	cloudGetSession: vi.fn(),
	cloudOfferingLoaded: false,
	cloudDefaultProvider: "",
	cloudFeatures: [] as string[],
	cloudListUserAgentModels: vi.fn(),
	cloudListProviderConnections: vi.fn(),
	cloudChatHarnesses: ["claude-code", "codex", "cursor"],
	cloudOrgId: "org-1",
	cloudBaseUrl: "https://cloud-a.example.test",
	cloudUserId: "user-1",
	cloudMaxAttachmentBytes: undefined as number | undefined,
	cloudCanManageBilling: true,
	cloudCreateBillingCheckout: vi.fn(),
	cloudUpload: vi.fn(),
	// Projects the host's already-loaded project list has.
	listedProjects: [] as string[],
	// The person's role in the Cloud org; unknown (undefined) unless a test says so.
	cloudOrgRole: undefined as string | undefined,
}));


vi.mock("../hooks/useChatPermissionModes", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useChatPermissionModes")>();
	return {
		...actual,
		useChatPermissionModesQuery: (host: string | undefined, harness: string | undefined) => h.realPermissionDiscovery
			? actual.useChatPermissionModesQuery(host, harness)
			: { data: harness ? { modes: new Map([[harness, harness === "kimi" ? ["default"] : ["default", "accept-edits", "auto", "bypass-permissions"]]]), unavailable: new Map() } : undefined, isPending: false },
	};
});

vi.mock("../hooks/useAgentReadinessQuery", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useAgentReadinessQuery")>();
	return {
		...actual,
		ensureAgentReadiness: h.ensureTargetedReadiness,
		useAgentReadinessQuery: () => ({ data: h.agentCatalog, isFetching: false, isSuccess: h.agentCatalog !== undefined }),
		useEnsureAgentReadiness: h.ensureReadiness,
	};
});

vi.mock("./CreateProjectAgentSheet", () => ({
	RequiredAgentField: ({
		value,
		onChange,
		triggerClassName,
		disabled,
		manageView,
	}: {
		value: string;
		onChange: (value: string) => void;
		triggerClassName?: string;
		disabled?: boolean;
		manageView?: "local" | "cloud";
	}) => {
		h.agentValues.push(value);
		return (
			<button
				type="button"
				aria-label="Agent"
				className={triggerClassName}
				data-testid="agent-field"
				data-value={value}
				data-manage-view={manageView}
				disabled={disabled}
				onClick={() => onChange(h.nextAgent ?? (value === "codex" ? "claude-code" : "codex"))}
			/>
		);
	},
}));

vi.mock("../lib/api-client", () => ({
	apiClient: {
		DELETE: h.delete,
		GET: h.get,
		POST: h.post,
		PUT: h.put,
	},
	apiErrorCode: (error: { code?: string }) => error?.code,
	apiErrorMessage: (error: { message?: string }, fallback = "err") => error?.message ?? fallback,
	apiErrorDetails: () => undefined,
}));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (host?: string) => ({ GET: host ? h.remoteGet : h.get, POST: host ? h.remotePost : h.post }),
	clientForHost: () => ({ GET: h.remoteGet, POST: h.remotePost, DELETE: h.remoteDelete }),
	connectedHosts: () => h.connectedHostIds,
	subscribeConnectedHosts: () => () => undefined,
}));

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: h.capture }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...await importOriginal<typeof import("@tanstack/react-router")>(),
	useRouter: () => ({ navigate: h.routerNavigate }),
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useCloudProjectsQuery: () => ({ data: h.cloudProjects }),
	cloudProjectsQueryKey: ["cloud-projects"] as const,
	useCloudSessionsQuery: () => ({ data: [] }),
	cloudSessionsQueryKey: ["cloud-sessions"] as const,
	seedCreatedFreestyleSession: vi.fn(),
	seedCreatedStandaloneAgent: h.seedCreatedStandaloneAgent,
	useCachedProjectListed: (projectId?: string) => Boolean(projectId) && h.listedProjects.includes(projectId ?? ""),
	workspaceQueryKeyForHost: (hostId?: string) => (hostId ? ["remote-workspaces", hostId] : ["workspaces"]),
	toWorkspaceSession: (session: { id: string }) => session,
	toLocalWorkspaceSession: (session: { id: string }) => session,
	standaloneWorkspace: (sessions: unknown[]) => ({ id: "__standalone__", name: "Scratchpad", sessions }),
}));

vi.mock("../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ org: { id: h.cloudOrgId } }),
}));

vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({
		baseUrl: h.cloudBaseUrl,
		userId: h.cloudUserId,
		ready: true,
		client: {
			createSession: h.cloudCreateSession, createStandaloneAgent: h.cloudCreateStandaloneAgent,
			listUserAgentModels: h.cloudListUserAgentModels, listUserProviderConnections: h.cloudListProviderConnections,
			deleteSession: h.cloudDeleteSession, renameSession: h.cloudRenameSession, sendSessionMessage: h.cloudSendSessionMessage, getSession: h.cloudGetSession,
			createBillingCheckout: h.cloudCreateBillingCheckout,
		},
	}),
}));

vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({
		chatHarnesses: h.cloudChatHarnesses, loaded: h.cloudOfferingLoaded, defaultProvider: h.cloudDefaultProvider, maxAttachmentBytes: h.cloudMaxAttachmentBytes, features: h.cloudFeatures,
		canManageBilling: h.cloudCanManageBilling,
		...(h.cloudOrgRole ? { org: { id: h.cloudOrgId, role: h.cloudOrgRole }, canManageBilling: h.cloudOrgRole === "owner" || h.cloudOrgRole === "admin" } : {}),
	}),
}));

// A Cloud task's files upload to its session through the main process's binary channel.
vi.mock("../lib/cloud-attachments", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/cloud-attachments")>(),
	uploadCloudAttachment: h.cloudUpload,
}));

import { TaskModelPicker } from "./TaskModelControls";
import { resetKeptTaskPreparationsForTests, TaskComposer, useTaskLaunch } from "./TaskComposer";
import { CloudCpError } from "../lib/cloud-cp";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { AGENT_OPTIONS, agentLabel } from "../lib/agent-options";
import { agentReadinessQueryKey } from "../hooks/useAgentReadinessQuery";
import { providerConnectionsKey, providerConnectionsQueryKey } from "../hooks/useProviderConnections";
import { cloudCustomModelsQueryKey, CUSTOM_MODEL_SESSIONS_FEATURE } from "../hooks/useCloudCustomModels";
import { invalidateAgentModelCatalogs } from "../hooks/useAgentModelsQuery";
import { cacheAgentModels, clearCachedAgentModels, readCachedAgentModels } from "../lib/agent-model-cache";
import { useUiStore } from "../stores/ui-store";
import { aoBridge } from "../lib/bridge";
import { subscribeCloudSessionEvents } from "../lib/cloud-cp/session-events-hub";
import { standaloneAgentProjectId } from "../lib/cloud-standalone-agents";
import { CLOUD_STANDALONE_WORKSPACE_ID } from "../types/workspace";
import type { CloudCpStreamEvent } from "../../main/cloud-cp-proxy";

function Wrap({ children, queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }) }: {
	children: ReactNode;
	queryClient?: QueryClient;
}) {
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

const connectionsKey = () => providerConnectionsKey(h.cloudBaseUrl, h.cloudUserId);
const task = () => screen.getByRole("textbox", { name: "Task" });
const startTask = () => screen.getByRole("button", { name: "Start task" });
const localModelReads = () => h.get.mock.calls.filter(([path]) => String(path).includes("/models"));

/** A cloud project whose worker runs `agent`, connected for Cloud unless `connections` says otherwise. */
function cloudFixture(
	agent: string,
	agentConfig: Record<string, string> = {},
	connections: Array<Record<string, unknown>> = [
		{ id: `${agent}-connection`, provider: agent, label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} },
	],
) {
	h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent, agentConfig } } });
	h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(connectionsKey(), connections);
	return queryClient;
}

function releaseCatalog(models: Array<Record<string, unknown>>, cliVersion = "2.1.287") {
	return { models, source: "release", cliVersion };
}

/** A list a Cloud worker reported for the account itself (verified). */
function accountCatalog(models: Array<Record<string, unknown>>, cliVersion = "2.1.287") {
	return { models, source: "worker", cliVersion };
}

/**
 * Local projects whose workers run Codex, each with the model `models` names
 * (if any), and this computer's model list per agent. A delegate is accepted.
 */
function localProjects(models: Record<string, string>, catalogs: Record<string, Array<Record<string, unknown>>>) {
	h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => {
		if (path.includes("/models")) {
			const agent = init?.params?.path?.agent ?? "codex";
			return { data: { agent, selectionMode: "text", allowCustom: true, refreshRecommended: false, models: catalogs[agent] ?? [] } };
		}
		const id = init?.params?.path?.id ?? "";
		return { data: { status: "ok", project: { id, config: { worker: { agent: "codex", ...(models[id] ? { agentConfig: { model: models[id] } } : {}) } } } } };
	});
	h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
		? { data: { workerId: "worker-1" } }
		: { data: { taskPreparation: "" } });
}

/** The bodies of the local tasks delegated so far. */
const delegated = () => h.post.mock.calls
	.filter(([path]) => path === "/api/v1/orchestrators/delegate")
	.map(([, init]) => (init as { body: Record<string, unknown> }).body);

/** Picks a listed Cloud model, which nothing selected for the user beforehand. */
async function chooseCloudModel(label: string) {
	const picker = await screen.findByRole("button", { name: "Model" });
	await waitFor(() => expect(picker).toHaveTextContent("Project or agent default"));
	await userEvent.click(picker);
	await userEvent.click(await screen.findByRole("menuitem", { name: label }));
	expect(picker).toHaveTextContent(label);
}

async function enterCloudModel(id: string) {
	await userEvent.click(screen.getByRole("button", { name: "Model" }));
	await userEvent.type(screen.getByRole("searchbox"), id);
	await userEvent.click(screen.getByRole("menuitem", { name: new RegExp(id) }));
}

async function waitForTaskReady() {
	await waitFor(() => expect(startTask()).toBeEnabled());
}

beforeEach(() => {
	h.realPermissionDiscovery = false;
	useUiStore.setState({ developerMode: true, remoteHosts: true });
	window.localStorage.removeItem("ao.agents.known.v1");
	h.agentCatalog = { agents: AGENT_OPTIONS.map((id) => agentReadiness(id, agentLabel(id))) };
	// An older control plane, unless a test says otherwise.
	h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("404 page not found", { status: 404 }));
	h.cloudListProviderConnections.mockRejectedValue(new CloudCpError("Signed out", { status: 401 }));
	h.get.mockImplementation(async (path: string) => {
		if (path.includes("/models")) {
			return {
				data: {
					agent: "codex",
					selectionMode: "text",
					models: [],
					allowCustom: true,
					refreshRecommended: false,
				},
			};
		}
		return { data: { status: "ok", project: { config: {} } } };
	});
});

afterEach(() => {
	cleanup();
	useUiStore.setState({ developerMode: false, remoteHosts: false });
	h.delete.mockReset();
	h.get.mockReset();
	h.post.mockReset();
	h.remoteGet.mockReset();
	h.remotePost.mockReset();
	h.remotePost.mockResolvedValue({ data: {} });
	h.remoteDelete.mockReset();
	h.capture.mockReset();
	h.ensureReadiness.mockReset();
	h.ensureTargetedReadiness.mockReset();
	h.agentCatalog = undefined;
	h.cloudProjects.length = 0;
	h.cloudCreateSession.mockReset();
	h.cloudCreateStandaloneAgent.mockReset();
	h.seedCreatedStandaloneAgent.mockReset();
	h.cloudDeleteSession.mockReset().mockResolvedValue(undefined);
	h.cloudRenameSession.mockReset();
	h.cloudSendSessionMessage.mockReset();
	h.cloudGetSession.mockReset();
	h.cloudOfferingLoaded = false;
	h.cloudDefaultProvider = "";
	h.cloudFeatures = [];
	window.localStorage.removeItem("ao.cloudPreparedSessions.v1");
	h.cloudListUserAgentModels.mockReset();
	h.cloudListProviderConnections.mockReset();
	h.cloudChatHarnesses = ["claude-code", "codex", "cursor"];
	h.cloudOrgId = "org-1";
	h.cloudBaseUrl = "https://cloud-a.example.test";
	h.cloudUserId = "user-1";
	h.cloudMaxAttachmentBytes = undefined;
	h.cloudUpload.mockReset();
	h.listedProjects.length = 0;
	h.cloudOrgRole = undefined;
	resetKeptTaskPreparationsForTests();
	vi.unstubAllGlobals();
	h.agentValues.length = 0;
	h.nextAgent = undefined;
	window.localStorage.removeItem("ao.taskComposer.preferences.v1");
	clearCachedAgentModels("codex");
});

describe.each(["opencode", "opencode-v2"])("Local OpenCode discovery (%s)", (agent) => {
	const model = "vendor/other";
	const preferences = () => window.localStorage.getItem("ao.taskComposer.preferences.v1");
	const picker = () => screen.getByRole("button", { name: "Model" });
	const effort = () => screen.getByRole("button", { name: "Effort" });
	const makeClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
	function open(client: QueryClient) {
		const view = render(<Wrap queryClient={client}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		fireEvent.change(task(), { target: { value: "Inspect this project" } });
		return view;
	}
	function fixture() {
		const client = makeClient();
		const probes: { signal: AbortSignal; reply: (efforts: string[]) => void; fail: () => void }[] = [];
		const catalog = {
			agentId: agent, selectionMode: "catalog", customModelEntry: "direct", allowCustom: true,
			source: "acp", stale: false, fetchedAt: "2026-12-29T01:00:00Z",
			models: [{ id: "vendor/base", label: "Base", isDefault: true }, { id: model, label: "Other" }],
		};
		h.agentCatalog = { agents: [agentReadiness(agent, "OpenCode")] };
		h.get.mockImplementation(async (path: string, init: { signal: AbortSignal }) => {
			if (path.endsWith("/efforts")) {
				const response = Promise.withResolvers<unknown>();
				probes.push({
					signal: init.signal,
					reply: (efforts) => response.resolve({ data: { efforts } }),
					fail: () => response.resolve({ error: { code: "MODEL_EFFORT_PROBE_FAILED", message: "timeout" } }),
				});
				return response.promise;
			}
			if (path.includes("/models")) return { data: structuredClone(catalog) };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: [agent] } };
			return { data: { status: "ok", project: { agent, config: {} } } };
		});
		h.post.mockResolvedValue({ data: { workerId: "worker-1" } });
		return { client, probes, catalog };
	}
	async function selectOther() {
		await waitFor(() => expect(picker()).toHaveTextContent("Base"));
		await userEvent.click(picker());
		await userEvent.click(await screen.findByRole("menuitem", { name: "Other" }));
	}
	async function chooseLevel(name: string) {
		await userEvent.click(effort());
		await userEvent.click(await screen.findByRole("menuitemradio", { name }));
	}
	async function launch(level: string) {
		await waitForTaskReady();
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(delegated()[0]).toMatchObject({ model, effort: level });
	}
	afterEach(() => clearCachedAgentModels(agent));

	it("retires completed and pending probes on A → B → A even with identical catalog timestamps", async () => {
		const { client, probes } = fixture();
		open(client);
		await selectOther();
		await act(async () => probes[0].reply(["low", "medium", "high"]));
		await waitFor(() => expect(effort()).toHaveTextContent("Medium"));
		await waitForTaskReady();
		act(() => { void invalidateAgentModelCatalogs(client, agent); });
		await waitFor(() => expect(probes).toHaveLength(2));
		await waitFor(() => expect(startTask()).toBeDisabled());
		expect(screen.queryByRole("button", { name: "Effort" })).toBeNull();
		act(() => { void invalidateAgentModelCatalogs(client, agent); });
		await waitFor(() => expect(probes).toHaveLength(3));
		expect(probes[1].signal.aborted).toBe(true);
		await act(async () => probes[2].reply(["low"]));
		await waitFor(() => expect(effort()).toHaveTextContent("Low"));
		await act(async () => probes[1].reply(["high"]));
		expect(probes).toHaveLength(3);
		await launch("low");
	});

	it("rechecks the same ID on rediscovery, ignores late replies and blocks a removed pick", async () => {
		const { client, catalog, probes } = fixture();
		open(client);
		await selectOther();
		const rediscover = () => act(async () => { await client.invalidateQueries({ queryKey: ["agent-models", agent] }); });
		await rediscover();
		expect(probes).toHaveLength(1);
		catalog.fetchedAt = "2026-12-29T01:01:00Z";
		await rediscover();
		await waitFor(() => expect(probes).toHaveLength(2));
		expect(probes[0].signal.aborted).toBe(true);
		await act(async () => probes[0].reply(["high"]));
		expect(startTask()).toBeDisabled();
		await act(async () => probes[1].reply(["low"]));
		await waitForTaskReady();
		catalog.models.pop();
		await rediscover();
		await screen.findByText(/selected model is unavailable/i);
		expect(startTask()).toBeDisabled();
		expect(delegated()).toEqual([]);
		await userEvent.click(picker());
		await userEvent.click(await screen.findByRole("menuitem", { name: "Base" }));
		await waitForTaskReady();
		expect(probes).toHaveLength(2);
	});

	it("keeps a valid nondefault launch across restart and requires correction after failed then low-only discovery", async () => {
		const { client, probes } = fixture();
		const first = open(client);
		await selectOther();
		await act(async () => probes[0].reply(["low", "medium", "high"]));
		await waitFor(() => expect(effort()).toHaveTextContent("Medium"));
		await chooseLevel("High");
		await launch("high");
		await waitFor(() => expect(preferences()).toContain('"high"'));
		const saved = preferences();
		expect(readCachedAgentModels(agent, "")?.models[1]).toEqual({ id: model, label: "Other" });
		first.unmount();
		client.clear();
		h.post.mockClear();
		open(makeClient());
		await waitFor(() => expect(probes).toHaveLength(2));
		expect(startTask()).toBeDisabled();
		await act(async () => probes[1].fail());
		const retry = await screen.findByRole("button", { name: "Retry" });
		expect(startTask()).toBeDisabled();
		expect(preferences()).toBe(saved);
		fireEvent.click(retry);
		await waitFor(() => expect(probes).toHaveLength(3));
		await act(async () => probes[2].reply(["low"]));
		await screen.findByText(/selected effort is unavailable/i);
		expect(effort()).toHaveTextContent("High");
		expect(startTask()).toBeDisabled();
		expect(preferences()).toBe(saved);
		expect(delegated()).toEqual([]);
		await chooseLevel("Low");
		await launch("low");
	});

	it("holds an explicit choice on same-ID rediscovery until the user accepts an advertised level", async () => {
		const { client, probes, catalog } = fixture();
		open(client);
		await selectOther();
		await act(async () => probes[0].reply(["low", "medium", "high"]));
		await waitFor(() => expect(effort()).toHaveTextContent("Medium"));
		await chooseLevel("High");
		Object.assign(catalog.models[1], { efforts: ["low"] });
		await act(async () => { await client.invalidateQueries({ queryKey: ["agent-models", agent] }); });
		await screen.findByText(/selected effort is unavailable/i);
		expect(effort()).toHaveTextContent("High");
		expect(startTask()).toBeDisabled();
		expect(preferences()).toBeNull();
		expect(probes).toHaveLength(1);
		await chooseLevel("Low");
		await launch("low");
	});

	it("does not substitute the default for a removed saved model after restart", async () => {
		const { client, probes, catalog } = fixture();
		const saved = JSON.stringify({ "proj-1": { lastAgent: agent, agents: { [agent]: { model, mode: "", effort: "high" } } } });
		window.localStorage.setItem("ao.taskComposer.preferences.v1", saved);
		catalog.models.pop();
		open(client);
		await screen.findByText(/selected model is unavailable/i);
		expect(startTask()).toBeDisabled();
		expect(preferences()).toBe(saved);
		expect(probes).toEqual([]);
	});

	it("does not automatically retry a launch after discovery removed its model", async () => {
		const { client, probes, catalog } = fixture();
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/orchestrators/delegate") {
				return { error: { code: "MODEL_CAPABILITIES_UNAVAILABLE", message: "Refresh required" } };
			}
			if (path.endsWith("/models/refresh")) {
				return { data: { ...catalog, fetchedAt: "2026-12-29T01:03:00Z", models: catalog.models.slice(0, 1) } };
			}
			return { data: {} };
		});
		open(client);
		await selectOther();
		await act(async () => probes[0].reply(["high"]));
		await waitForTaskReady();
		fireEvent.click(startTask());
		await screen.findByText(/couldn't confirm|selected model is unavailable/i);
		expect(delegated()).toHaveLength(1);
		expect(preferences()).toBeNull();
		expect(startTask()).toBeDisabled();
	});

	it("preserves an unknown default's effort but blocks a confirmed empty list until cleared", async () => {
		const { client, catalog, probes } = fixture();
		const saved = JSON.stringify({ "proj-1": { lastAgent: agent, agents: { [agent]: { model: "vendor/base", mode: "", effort: "high" } } } });
		window.localStorage.setItem("ao.taskComposer.preferences.v1", saved);
		open(client);
		await waitFor(() => expect(effort()).toHaveTextContent("High"));
		await waitForTaskReady();
		expect(preferences()).toBe(saved);
		Object.assign(catalog.models[0], { efforts: [] });
		await act(async () => { await client.invalidateQueries({ queryKey: ["agent-models", agent] }); });
		await screen.findByText(/selected effort is unavailable/i);
		expect(startTask()).toBeDisabled();
		expect(preferences()).toBe(saved);
		await userEvent.click(effort());
		await userEvent.click(await screen.findByRole("menuitem", { name: "Clear effort" }));
		await waitForTaskReady();
		expect(probes).toEqual([]);
		expect(preferences()).toBe(saved);
	});
});

describe("TaskComposer", () => {
	it("isolates task searches and late refresh failures across local and cloud for the same agent", async () => {
		const user = userEvent.setup();
		const refresh = Promise.withResolvers<void>();
		const onModelChange = vi.fn();
		const picker = (cloud: boolean, fetching = false) => (
			<TaskModelPicker agentId="codex" agentLabel="Codex" projectId="" id="model" allowNativeSelection={cloud}
				catalog={{ selectionMode: "catalog", customModelEntry: cloud ? "direct" : "none", allowCustom: cloud, models: [] }}
				mode="" value="" disabled={false} showFollowAgentAction fetching={fetching}
				onRefresh={() => refresh.promise} onModelChange={onModelChange} onModeChange={vi.fn()} />
		);
		const { rerender } = render(picker(false, true));
		const trigger = () => screen.getByRole("button", { name: "Model" });
		await user.click(trigger());
		expect(screen.getByText("Loading models…")).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Refreshing..." })).toHaveAttribute("aria-disabled", "true");
		rerender(picker(false));
		await user.click(screen.getByRole("menuitem", { name: "Refresh models" }));
		rerender(picker(true));
		expect(screen.queryByRole("menu")).not.toBeInTheDocument();
		await user.click(trigger());
		await user.type(screen.getByRole("searchbox"), "cloud/model");
		await act(async () => refresh.reject(new Error("Old refresh failed")));
		expect(screen.queryByText("Retry refresh")).not.toBeInTheDocument();
		rerender(picker(false));
		expect(screen.queryByRole("menu")).not.toBeInTheDocument();
		expect(onModelChange).not.toHaveBeenCalled();
	});

	it("requires a named branch and a second Start before retrying a checked out branch", async () => {
		let delegates = 0;
		h.post.mockImplementation(async (path: string) => {
			if (path !== "/api/v1/orchestrators/delegate") return { data: {} };
			delegates += 1;
			return delegates === 1
				? { error: { code: "BRANCH_CHECKED_OUT_ELSEWHERE", message: "Branch is in use" } }
				: { data: { workerId: "new-task" } };
		});
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Fix branch conflict" } });
		fireEvent.click(startTask());
		const choose = await screen.findByRole("button", { name: "Choose new branch" });
		expect(choose).toBeDisabled();
		fireEvent.change(screen.getByRole("textbox", { name: "New branch name" }), { target: { value: "ao/new-task" } });
		fireEvent.click(choose);
		expect(await screen.findByRole("status")).toHaveTextContent("Branch ao/new-task selected for your next task.");
		expect(delegates).toBe(1);
		fireEvent.click(startTask());
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("new-task"));
		const requests = h.post.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate");
		expect(requests[1][1].body.branch).toBe("ao/new-task");
		expect(requests[1][1].body.clientRequestId).not.toBe(requests[0][1].body.clientRequestId);
	});

	it("chooses a ready installed agent when the project has no agent", async () => {
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" }),
			agentReadiness("codex", "Codex"),
		] };
		h.post.mockResolvedValue({ data: { workerId: "ready-worker" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ agent: "codex" }),
		})));
	});

	it("explains why a project without a ready agent cannot start", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByText("No agent is ready. Set one up in Settings.")).toBeInTheDocument();
		expect(startTask()).toBeDisabled();
		expect(h.post).not.toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything());
		fireEvent.click(screen.getByRole("button", { name: "Open Agents settings" }));
		expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({ section: "harness", harnessView: "local" }));
	});

	it("opens the Cloud harness view from a cloud project's no-agent message", async () => {
		const queryClient = cloudFixture("", {}, []);
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByText("No agent is ready. Set one up in Settings.")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Open Agents settings" }));
		expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({ section: "harness", harnessView: "cloud" }));
	});

	it("offers the agent default after a stale saved model is rejected without retrying the spawn", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "available", label: "Available", isDefault: true }], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: { worker: { agentConfig: { model: "retired" } } } } } });
		h.post.mockResolvedValueOnce({ error: { code: "UNSUPPORTED_MODEL", message: "unsupported" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("retired"));
		fireEvent.click(startTask());
		expect(await screen.findByText("The saved model is unavailable. The agent default is selected. Review it and start again.")).toBeInTheDocument();
		expect(h.post).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Available");
	});
	it("offers the agent default after a stale saved effort is rejected without another spawn", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: { model: "gpt-test", effort: "retired" } } } } } });
		h.post.mockResolvedValueOnce({ error: { code: "UNSUPPORTED_EFFORT", message: "unsupported" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByRole("button", { name: "Effort" });
		fireEvent.click(startTask());
		expect(await screen.findByText("The saved effort is unavailable. The agent default is selected. Review it and start again.")).toBeInTheDocument();
		expect(h.post).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Low");
	});
	it("keeps an explicit effort choice when the daemon rejects it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValueOnce({ error: { code: "UNSUPPORTED_EFFORT", message: "unsupported" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		fireEvent.click(startTask());
		expect(await screen.findByText("The selected effort is unavailable. Choose another level before starting.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		expect(h.post).toHaveBeenCalledTimes(1);
	});
	it("does not send OpenCode effort on a terminal-default launch", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode", "OpenCode")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agent: "opencode", selectionMode: "catalog", models: [{ id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "opencode-go", isDefault: true, efforts: ["low", "high", "max"] }], allowCustom: false } };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "tui", chatHarnesses: ["opencode"] } };
			return { data: { status: "ok", project: { agent: "opencode", config: {} } } };
		});
		h.post.mockResolvedValue({ data: { workerId: "tui-task" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Fix it" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything()));
		const body = h.post.mock.calls.find(([path]) => path === "/api/v1/orchestrators/delegate")?.[1].body;
		expect(body.agent).toBe("opencode");
		expect(body.effort).toBeUndefined();
	});
	it("exposes advertised reasoning levels when selecting a non-default OpenCode model", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode-v2", "OpenCode 2")] };
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: { agent?: string }; query?: { model?: string } } }) => {
			if (path === "/api/v1/agents/{agent}/models/efforts") {
				if (init?.params?.query?.model !== "opencode-go/deepseek-v4.1-flash") {
					return { data: { efforts: [] } };
				}
				return { data: { efforts: ["low", "high", "max"], defaultEffort: "high" } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "opencode-v2",
						selectionMode: "catalog",
						models: [
							{ id: "opencode-go/muse-ember-1.1", label: "Muse Ember 1.1", provider: "opencode-go", isDefault: true, efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
							{ id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "opencode-go" },
						],
						allowCustom: false,
					},
				};
			}
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode-v2"] } };
			return { data: { status: "ok", project: { agent: "opencode-v2", config: {} } } };
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("Muse Ember 1.1"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "DeepSeek V4.1 Flash" }));

		expect(await screen.findByRole("button", { name: "Effort" })).toHaveTextContent("High");
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		expect(await screen.findByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-checked", "true");
		expect(screen.getByRole("menuitemradio", { name: "Max" })).toBeInTheDocument();
	});

	it("keeps the discovered OpenCode models when the selected model effort probe fails", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode-v2", "OpenCode 2")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/{agent}/models/efforts") return { error: { code: "MODEL_EFFORT_PROBE_FAILED", message: "timeout" } };
			if (path.includes("/models")) {
				return {
					data: {
						agent: "opencode-v2",
						selectionMode: "catalog",
						models: [
							{ id: "opencode-go/muse-ember-1.1", label: "Muse Ember 1.1", provider: "opencode-go", isDefault: true, efforts: ["low", "high"] },
							{ id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "opencode-go" },
						],
						allowCustom: false,
					},
				};
			}
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode-v2"] } };
			return { data: { status: "ok", project: { agent: "opencode-v2", config: {} } } };
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("Muse Ember 1.1"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "DeepSeek V4.1 Flash" }));
		await waitFor(() => expect(h.get).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/efforts", expect.anything()));

		expect(model).toHaveTextContent("DeepSeek V4.1 Flash");
		await userEvent.click(model);
		expect(screen.getByRole("menuitem", { name: "Muse Ember 1.1" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "DeepSeek V4.1 Flash" })).toBeInTheDocument();
	});

	it("explains how to resolve a missing base branch", async () => {
		h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
			? { error: { code: "DEFAULT_BRANCH_UNRESOLVED", message: "unresolved" } }
			: { data: {} });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.click(startTask());
		expect(await screen.findByText("Choose a base branch in project settings, then start again.")).toBeInTheDocument();
	});
	it("does not launch a remote project task without a ready agent", async () => {
		h.agentCatalog = { agents: [] };
		h.remoteGet.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: [] } }
			: { data: { status: "ok", project: { id: "project-a", config: {} } } });
		h.remotePost.mockImplementation(async (path: string) => path === "/api/v1/agents/readiness/ensure"
			? { data: { agents: [] } }
			: { data: {} });
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText("No agent is ready on this host. Configure one there first.");
		// A remote host's agents are set up on that host, not in this computer's Settings.
		expect(screen.queryByRole("button", { name: "Open Agent Harnesses" })).not.toBeInTheDocument();
		expect(startTask()).toBeDisabled();
		expect(h.remotePost.mock.calls.some(([path]) => path === "/api/v1/orchestrators/delegate")).toBe(false);
	});

	it("does not start a remote task with the project's uninstalled default agent", async () => {
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code", { installation: "not_installed" }),
			agentReadiness("opencode", "OpenCode", { authentication: "unknown" }),
		] };
		h.remoteGet.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode"] } }
			: { data: { status: "ok", project: { id: "project-a", config: { worker: { agent: "claude-code" } } } } });
		h.remotePost.mockImplementation(async (path: string) => path === "/api/v1/agents/readiness/ensure"
			? { data: { agents: [
				agentReadiness("claude-code", "Claude Code", { installation: "not_installed" }),
				agentReadiness("opencode", "OpenCode", { authentication: "unknown" }),
			] } }
			: { data: {} });
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toBeEnabled());
		expect(startTask()).toBeDisabled();
		expect(screen.queryByText("No agent is ready on this host. Configure one there first.")).not.toBeInTheDocument();
	});

	it("creates a remote project task through its host, not the local daemon", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode", "OpenCode", { authentication: "unknown" })] };
		const onCreated = vi.fn();
		h.remoteGet.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agent: "opencode", selectionMode: "text", models: [], allowCustom: true } };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode"] } };
			return { data: { status: "ok", project: { id: "project-a", config: { worker: { agent: "opencode" } } } } };
		});
		h.remotePost.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: { agents: [agentReadiness("opencode", "OpenCode", { authentication: "unknown" })] } };
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "" } };
			if (path === "/api/v1/orchestrators/delegate") return { data: { workerId: "remote-task" } };
			return { data: {} };
		});
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(startTask()).toBeEnabled());
		expect(screen.queryByText("No agent is ready on this host. Configure one there first.")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Fix the issue" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("remote-task"));
		expect(h.remotePost).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ projectId: "project-a", brief: "Fix the issue" }),
		}));
		expect(h.post.mock.calls.some(([path]) => path === "/api/v1/orchestrators/delegate")).toBe(false);
	});

	it("reuses a task request id after an uncertain response and changes it with the draft", async () => {
		h.agentCatalog = { agents: [agentReadiness("opencode", "OpenCode")] };
		h.remoteGet.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agent: "opencode", selectionMode: "text", models: [], allowCustom: true } };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["opencode"] } };
			return {
				data: {
					status: "ok",
					project: { id: "project-a", config: { worker: { agent: "opencode" } } },
				},
			};
		});
		h.remotePost.mockImplementation(async (path: string) => {
			if (path === "/api/v1/agents/readiness/ensure") return { data: { agents: [agentReadiness("opencode", "OpenCode")] } };
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "" } };
			if (path === "/api/v1/orchestrators/delegate") return { error: { code: "SPAWN_TIMEOUT", message: "response lost" } };
			return { data: {} };
		});
		render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Fix it" } });
		fireEvent.click(startTask());
		await screen.findByText("response lost");
		fireEvent.click(startTask());
		await waitFor(() => expect(h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate")).toHaveLength(2));
		const requests = h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate");
		const firstID = requests[0][1].body.clientRequestId;
		expect(firstID).toBeTruthy();
		expect(requests[1][1].body.clientRequestId).toBe(firstID);
		await screen.findByText("response lost");
		fireEvent.change(task(), { target: { value: "Fix something else" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate")).toHaveLength(3));
		const changed = h.remotePost.mock.calls.filter(([path]) => path === "/api/v1/orchestrators/delegate")[2][1].body.clientRequestId;
		expect(changed).not.toBe(firstID);
	});

	it("preselects the highest-ranked ready agent for a standalone task", async () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("cursor", "Cursor", { authentication: "unauthorized" }),
			],
		};

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		await waitFor(() => expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument());
	});

	it("preserves an explicitly selected standalone agent when readiness rankings refresh", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		h.agentCatalog = {
			agents: [
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("claude-code", "Claude Code"),
			],
		};

		const { rerender } = render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(screen.getByLabelText("Agent"));
		expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code");

		h.agentCatalog = {
			agents: [
				agentReadiness("claude-code", "Claude Code"),
				agentReadiness("codex", "Codex", { usageCount: 10, lastUsedAt: "2026-09-21T12:00:00Z" }),
			],
		};
		rerender(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() =>
			expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"),
		);
	});

	it("restores a standalone agent's draft model after switching away and back", async () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("claude-code", "Claude Code"),
			],
		};
		h.get.mockImplementation(async (path: string, request?: { params?: { path?: { agent?: string } } }) => {
			if (path.includes("/models")) {
				return request?.params?.path?.agent === "claude-code"
					? {
							data: {
								agent: "claude-code",
								selectionMode: "text",
								models: [{ id: "fable-5.1", label: "Fable 5.1", isDefault: true }],
								allowCustom: true,
							},
						}
					: {
							data: {
								agent: "codex",
								selectionMode: "text",
								models: [
									{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
									{ id: "gpt-5.5", label: "GPT-5.5" },
								],
								allowCustom: true,
							},
						};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		expect(model).toHaveTextContent("GPT-5.5");

		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Fable 5.1"));
		fireEvent.click(screen.getByLabelText("Agent"));

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
	});

	it("restores the last successfully spawned standalone harness and model in a new composer", async () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" }),
				agentReadiness("claude-code", "Claude Code"),
			],
		};
		h.get.mockImplementation(async (path: string, request?: { params?: { path?: { agent?: string } } }) => {
			if (path.includes("/models")) {
				return request?.params?.path?.agent === "claude-code"
					? {
							data: {
								agent: "claude-code",
								selectionMode: "text",
								models: [{ id: "fable-5.1", label: "Fable 5.1", isDefault: true }],
								allowCustom: true,
							},
						}
					: {
							data: {
								agent: "codex",
								selectionMode: "text",
								models: [
									{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
									{ id: "gpt-5.5", label: "GPT-5.5" },
								],
								allowCustom: true,
							},
						};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-remembered" } } });

		const first = render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		fireEvent.click(await screen.findByLabelText("Agent"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Fable 5.1");
		fireEvent.change(task(), { target: { value: "Remember this setup" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		first.unmount();

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Fable 5.1");
	});

	it("persists successful model choices per project without leaking them to another project", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [
							{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
							{ id: "gpt-5.5", label: "GPT-5.5" },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "project-remembered" } });

		const first = render(<Wrap><TaskComposer projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		fireEvent.change(task(), { target: { value: "Remember this project setup" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		first.unmount();

		const remembered = render(<Wrap><TaskComposer projectId="project-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
		remembered.unmount();

		render(<Wrap><TaskComposer projectId="project-b" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-6-Astra"));
	});

	it("does not persist a standalone preference when task creation fails", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [
							{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
							{ id: "gpt-5.5", label: "GPT-5.5" },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ error: { code: "SPAWN_FAILED", message: "Could not start task" } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		fireEvent.change(task(), { target: { value: "This spawn will fail" } });
		fireEvent.click(screen.getByText("Start task"));

		expect(await screen.findByText("Could not start task")).toBeInTheDocument();
		expect(window.localStorage.getItem("ao.taskComposer.preferences.v1")).toBeNull();
	});

	it("falls back when remembered standalone harness and model choices are no longer valid", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			__standalone__: {
				lastAgent: "removed-agent",
				agents: {
					codex: { model: "retired-model", mode: "" },
					"removed-agent": { model: "removed-model", mode: "" },
				},
			},
		}));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }],
						allowCustom: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-6-Astra");
	});

	it("keeps a standalone task unselected when no agent is ready", () => {
		h.agentCatalog = {
			agents: [
				agentReadiness("claude-code", "Claude Code", { installation: "not_installed" }),
				agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
			],
		};

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "");
		expect(screen.getByLabelText("Model")).toHaveTextContent("Select agent");
		expect(screen.getByLabelText("Model")).toHaveAttribute("aria-disabled", "true");
	});

	it("does not show another view's failed lookup of the standalone sentinel as a Scratchpad error", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// A Scratchpad chat elsewhere asked the daemon for the sentinel as a project.
		await queryClient.prefetchQuery({
			queryKey: ["project", "__standalone__"],
			queryFn: async () => { throw new Error("Project id failed storage-path validation"); },
		});
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };

		render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		expect(screen.queryByText("Project id failed storage-path validation")).not.toBeInTheDocument();
		expect(screen.getByText("Start task")).toBeEnabled();
	});

	it("starts a standalone worker without loading or sending a project", async () => {
		const onCreated = vi.fn();
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={onCreated} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.change(task(), { target: { value: "Research release options" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("standalone-1"));
		expect(h.post).toHaveBeenCalledWith(
			"/api/v1/sessions",
			expect.objectContaining({
				body: expect.objectContaining({
					kind: "worker",
					harness: "codex",
					prompt: "Research release options",
				}),
			}),
		);
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("projectId");
		expect(h.get.mock.calls.some(([path]) => path === "/api/v1/projects/{id}")).toBe(false);
	});

	it("sends the visible default model when starting a standalone worker", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-6-astra", label: "GPT-6 Astra", isDefault: true },
							{ id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
						],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-6 Astra"));
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ model: "gpt-6-astra" }) }),
			),
		);
	});

	it("sends the visible default mode when starting a standalone mode-list worker", async () => {
		h.agentCatalog = { agents: [agentReadiness("amp", "Amp")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "amp",
						selectionMode: "mode",
						models: [
							{ id: "high", label: "High", isDefault: true },
							{ id: "low", label: "Low" },
						],
						allowCustom: false,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("High"));
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ model: "high" }) }),
			),
		);
	});

	it("sends the visible default effort when starting a standalone worker", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{
							id: "gpt-5.6-sol",
							label: "GPT-5.6 Sol",
							isDefault: true,
							efforts: ["low", "high"],
							defaultEffort: "high",
						}],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);

		expect(await screen.findByRole("button", { name: "Effort" })).toHaveTextContent("High");
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({
					body: expect.objectContaining({ model: "gpt-5.6-sol", effort: "high" }),
				}),
			),
		);
	});

	it("sends the selected effort when starting a standalone worker", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, efforts: ["high"] }],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		fireEvent.click(screen.getByLabelText("Agent"));
		const effort = await screen.findByRole("button", { name: "Effort" });
		await userEvent.click(effort);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ effort: "high" }) }),
			),
		);
	});

	it("lets a Claude task switch to Freebuff and choose effort in Terminal UI", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({ __standalone__: {
			lastAgent: "claude-code", agents: { "claude-code": { model: "opus", mode: "", effort: "high" } },
		} }));
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code"), agentReadiness("freebuff", "Freebuff")] };
		h.nextAgent = "freebuff";
		h.get.mockImplementation(async (path: string, options?: { params?: { path?: { agent?: string } } }) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"] } };
			if (path.includes("/models")) {
				const freebuff = options?.params?.path?.agent === "freebuff";
				return { data: { agent: freebuff ? "freebuff" : "claude-code", selectionMode: "catalog", models: freebuff ? [
					{ id: "mimo/mimo-v2.5", label: "MiMo", isDefault: true },
					{ id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash", efforts: ["low", "high"], defaultEffort: "high" },
				] : [{ id: "opus", label: "Opus", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" }], allowCustom: false } };
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "freebuff-worker" } } });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByRole("button", { name: "Effort" })).toHaveTextContent("High");
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "freebuff"));
		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "GLM 5.3 Flash" }));
		const effort = await screen.findByRole("button", { name: "Effort" });
		expect(effort).toHaveTextContent("High");
		await userEvent.click(effort);
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "Low" }));
		fireEvent.change(task(), { target: { value: "Chat with Freebuff" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/sessions", expect.objectContaining({
			body: expect.objectContaining({ harness: "freebuff", model: "z-ai/glm-5.3-flash", effort: "low", mode: "tui" }),
		})));
	});

	it("replaces a stale Freebuff effort when its model catalog changes", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "freebuff", selectionMode: "catalog", models: [
				{ id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash", isDefault: true, efforts: ["low", "high", "max"], defaultEffort: "high" },
			], allowCustom: false } }
			: { data: { defaultSessionMode: "tui", status: "ok", project: { config: { worker: {
				agent: "freebuff", agentConfig: { model: "z-ai/glm-5.3-flash" },
			} } } } });
		h.post.mockResolvedValueOnce({ data: { workerId: "freebuff-worker" } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Effort" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "Max" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Max"));
		act(() => queryClient.setQueryData(["agent-models", "freebuff", ""], {
			agent: "freebuff", selectionMode: "catalog", models: [
				{ id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" },
			], allowCustom: false,
		}));
		await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High"));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ agent: "freebuff" }),
		})));
		// The stale "max" is dropped; the model default ("high") needs no override.
		const body = h.post.mock.calls.at(-1)?.[1]?.body as { effort?: string };
		expect(body.effort === undefined || body.effort === "high").toBe(true);
	});

	it("explicitly clears inherited Freebuff effort when the selected model has no effort settings", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "freebuff", selectionMode: "catalog", models: [
				{ id: "mimo/mimo-v2.5", label: "MiMo", isDefault: true },
			], allowCustom: false } }
			: { data: { defaultSessionMode: "tui", status: "ok", project: { config: { worker: {
				agent: "freebuff", agentConfig: { model: "mimo/mimo-v2.5", effort: "high" },
			} } } } });
		h.post.mockResolvedValueOnce({ data: { workerId: "freebuff-worker" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("MiMo"));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ agent: "freebuff", effort: "" }),
		})));
	});

	it("selects and sends a middle effort when the model reports levels but no default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, efforts: ["low", "medium", "high", "xhigh"] }],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });

		render(
			<Wrap>
				<TaskComposer projectId="__standalone__" onCreated={vi.fn()} />
			</Wrap>,
		);

		fireEvent.click(screen.getByLabelText("Agent"));
		const effort = await screen.findByRole("button", { name: "Effort" });
		expect(effort).toHaveTextContent(/^Medium$/);
		await userEvent.click(effort);
		expect(screen.getByRole("menuitemradio", { name: "Medium" })).toHaveAttribute("aria-checked", "true");
		await userEvent.keyboard("{Escape}");
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/sessions",
				expect.objectContaining({ body: expect.objectContaining({ effort: "medium" }) }),
			),
		);
	});

	it("does not run provider readiness before Start", async () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByLabelText("Task")).toBeInTheDocument());
		expect(h.ensureReadiness).not.toHaveBeenCalled();
	});

	it("submits a gateway-backed Claude project when refreshed global readiness is unauthorized", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "text", models: [], allowCustom: true } };
			}
			return {
				data: {
					status: "ok",
					project: {
						agent: "claude-code",
						config: { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } },
					},
				},
			};
		});
		h.agentCatalog = {
			agents: [agentReadiness("claude-code", "Claude Code", { freshness: "stale" })],
		};
		const unauthorized = agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" });
		h.ensureTargetedReadiness.mockResolvedValueOnce({ agents: [unauthorized] });
		h.post.mockResolvedValueOnce({ data: { workerId: "worker-1" } });
		const onCreated = vi.fn();

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("worker-1"));
		expect(h.ensureTargetedReadiness).toHaveBeenCalledWith(["claude-code"], "launch", undefined);
	});

	it("keeps submission enabled for a gateway-backed Claude project when cached global readiness is unauthorized", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "text", models: [], allowCustom: true } };
			}
			return {
				data: {
					status: "ok",
					project: {
						agent: "claude-code",
						config: { env: { ANTHROPIC_BASE_URL: "https://gateway.example" } },
					},
				},
			};
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		h.agentCatalog = {
			agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })],
		};
		h.ensureTargetedReadiness.mockResolvedValueOnce({
			agents: [agentReadiness("claude-code", "Claude Code", { authentication: "authorized" })],
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "worker-1" } });

		render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		const submit = screen.getByRole("button", { name: "Start task" });
		expect(submit).toBeEnabled();
		fireEvent.click(submit);

		await waitFor(() => expect(h.ensureTargetedReadiness).toHaveBeenCalledWith(["claude-code"], "launch", undefined));
		await waitFor(() => expect(h.post).toHaveBeenCalled());
	});

	it("waits for project context before allowing a local task to start", async () => {
		let resolveProject!: (value: unknown) => void;
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			}
			if (path === "/api/v1/projects/{id}") {
				return new Promise((resolve) => {
					resolveProject = resolve;
				});
			}
			return { data: undefined };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(startTask()).toBeDisabled();
		expect(screen.queryByTestId("execution-context")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "should wait" } });
		fireEvent.keyDown(task(), { key: "Enter", shiftKey: false, altKey: false });
		expect(h.post).not.toHaveBeenCalled();

		await act(async () =>
			resolveProject({ data: { status: "ok", project: { name: "my-app", repo: "acme/my-app", defaultBranch: "main", path: "/repo", config: {} } } }),
		);
		await waitForTaskReady();
	});

	it.each([
		["binary launch failure", "AGENT_BINARY_NOT_FOUND"],
		["project credential rejection", "AGENT_AUTH_REQUIRED"],
	] as const)("waits for and caches targeted readiness after a %s", async (_name, errorCode) => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		h.post.mockResolvedValueOnce({
			error: { code: errorCode, message: "Codex is not ready" },
		});
		const stale = agentReadiness("codex", "Codex", { freshness: "stale" });
		const completed = agentReadiness("codex", "Codex", { installation: "not_installed" });
		let finishReadiness!: (value: { agents: ReturnType<typeof agentReadiness>[] }) => void;
		h.ensureTargetedReadiness
			.mockResolvedValueOnce({ agents: [stale] })
			.mockReturnValueOnce(
			new Promise((resolve) => {
				finishReadiness = resolve;
			}),
			);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(agentReadinessQueryKey, { agents: [stale] });

		render(
			<Wrap queryClient={queryClient}>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(h.ensureTargetedReadiness).toHaveBeenCalledTimes(2));
		expect(h.ensureTargetedReadiness).toHaveBeenLastCalledWith(["codex"], "launch", undefined);
		const expectedError = errorCode === "AGENT_BINARY_NOT_FOUND"
			? "This agent is not installed. Open Agents settings to install it, then try again."
			: "Codex is not ready";
		expect(screen.queryByText(expectedError)).not.toBeInTheDocument();

		await act(async () => finishReadiness({ agents: [completed] }));
		expect(await screen.findByText(expectedError)).toBeInTheDocument();
		if (errorCode === "AGENT_BINARY_NOT_FOUND") {
			fireEvent.click(screen.getByRole("button", { name: "Open Agents settings" }));
			expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({ section: "harness", focusAgentId: "codex" }));
		}
		expect(queryClient.getQueryData(agentReadinessQueryKey)).toEqual({ agents: [completed] });
	});

	it("starts a promptless worker when the task is empty", async () => {
		const onCreated = vi.fn();
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-empty" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);

		expect(task().getAttribute("placeholder")).toBeTruthy();
		expect(task()).toHaveClass("min-h-[calc(3lh+1.125rem)]");
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/orchestrators/delegate",
				expect.objectContaining({ body: expect.objectContaining({ projectId: "proj-1", brief: "" }) }),
			),
		);
		expect(onCreated).toHaveBeenCalledWith("sess-empty");
	});

	it("keeps prompt guidance in the field instead of adding a separate footer row", () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(task().getAttribute("placeholder")).toBeTruthy();
		expect(screen.queryByText("Start now — details can come later.")).not.toBeInTheDocument();
		expect(screen.queryByText("Shift+Enter for a new line")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Investigate the failure" } });
		expect(task()).toHaveValue("Investigate the failure");
	});

	it("does not rerender the agent control for every prompt keystroke", async () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toBeInTheDocument());
		h.agentValues.length = 0;

		fireEvent.change(task(), { target: { value: "a" } });
		fireEvent.change(task(), { target: { value: "ab" } });
		fireEvent.change(task(), { target: { value: "abc" } });

		expect(h.agentValues).toHaveLength(1);
	});

	it("uses 2:2:1 toolbar tracks when the selected model advertises effort", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: {
					agent: "codex",
					selectionMode: "catalog",
					models: [{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"] }],
					allowCustom: true,
				} };
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await screen.findByRole("button", { name: "Effort" });
		const runControls = screen.getByRole("group", { name: "Runs with" });
		expect(runControls).toHaveClass("composer-run-controls", "composer-run-controls-with-effort");
		expect(runControls.closest(".composer-toolbar")).not.toBeNull();
		expect(runControls.querySelectorAll(".composer-toolbar-slot")).toHaveLength(3);
		expect(screen.getByTestId("agent-field").closest(".composer-toolbar-slot")).not.toBeNull();
		expect(screen.getByLabelText("Model").closest(".composer-toolbar-slot")).not.toBeNull();
		expect(screen.getByLabelText("Effort").closest(".composer-toolbar-effort-slot")).not.toBeNull();
	});

	it("keeps the file attach control in the bottom action row", () => {
		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(screen.getByRole("button", { name: "Add file" }).closest(".composer-toolbar")).not.toBeNull();
	});

	it("emits busy state around an in-flight create and reports the new session", async () => {
		const onSubmittingChange = vi.fn();
		const onCreated = vi.fn();
		let resolveCreate!: (value: { data: { workerId: string } }) => void;
		h.post.mockReturnValueOnce(new Promise((resolve) => (resolveCreate = resolve)));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} onSubmittingChange={onSubmittingChange} />
			</Wrap>,
		);

		fireEvent.change(task(), { target: { value: "Do the thing" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(onSubmittingChange).toHaveBeenLastCalledWith(true));
		expect(h.post).toHaveBeenCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({
				body: expect.not.objectContaining({ attachments: expect.anything() }),
			}),
		);
		expect(h.post).toHaveBeenCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({
				body: expect.objectContaining({ projectId: "proj-1", brief: "Do the thing" }),
			}),
		);

		await act(async () => resolveCreate({ data: { workerId: "sess-1" } }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-1"));
		await waitFor(() => expect(onSubmittingChange).toHaveBeenLastCalledWith(false));
	});

	it("locks agent and model selection while task creation is in flight, then unlocks them after failure", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		let rejectCreate!: (error: Error) => void;
		h.post.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectCreate = reject)));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const agent = await screen.findByTestId("agent-field");
		await waitFor(() => expect(agent).toHaveAttribute("data-value", "codex"));
		const model = await screen.findByRole("button", { name: "Model" });
		const prompt = task();
		expect(agent).toBeEnabled();
		expect(model).toBeEnabled();
		expect(prompt).toBeEnabled();

		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(agent).toBeDisabled();
		expect(model).toBeDisabled();
		expect(prompt).toBeDisabled();

		await act(async () => rejectCreate(new Error("creation failed")));
		await screen.findByText("creation failed");
		expect(agent).toBeEnabled();
		expect(model).toBeEnabled();
		expect(prompt).toBeEnabled();
	});

	it.each([
		{
			name: "mode",
			catalog: {
				agent: "codex",
				selectionMode: "mode",
				models: [{ id: "plan", label: "Plan", isDefault: true }],
				customModelEntry: "none",
				allowCustom: false,
			},
			controls: async () => [await screen.findByRole("button", { name: "Model" })],
		},
		{
			name: "catalog",
			catalog: {
				agent: "codex",
				selectionMode: "catalog",
				models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }],
				customModelEntry: "none",
				allowCustom: false,
			},
			controls: async () => [await screen.findByRole("button", { name: "Model" })],
		},
	])("locks the $name selector while creating and restores it after failure", async ({ catalog, controls }) => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: catalog };
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		let rejectCreate!: (error: Error) => void;
		h.post.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectCreate = reject)));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent(catalog.models[0].label));
		const modelControls = await controls();
		for (const control of modelControls) expect(control).toBeEnabled();

		fireEvent.click(screen.getByRole("button", { name: "Start task" }));

		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		for (const control of modelControls) expect(control).toBeDisabled();

		await act(async () => rejectCreate(new Error("creation failed")));
		await screen.findByText("creation failed");
		for (const control of modelControls) expect(control).toBeEnabled();
	});

	it("attaches a selected file and sends it in the delegate body", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });

		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
		fireEvent.change(input, { target: { files: [file] } });

		expect(await screen.findByText("notes.txt")).toBeInTheDocument();

		fireEvent.change(task(), { target: { value: "Use the notes" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		const body = h.post.mock.calls[0][1].body as {
			attachments?: Array<{ mimeType: string; data: string }>;
		};
		expect(h.post.mock.calls[0][1].headers).toEqual({ "X-AO-Attachment-Upload": "1" });
		expect(body.attachments).toHaveLength(1);
		expect(body.attachments?.[0].mimeType).toBe("text/plain");
		expect(body.attachments?.[0].data.length).toBeGreaterThan(0);
	});

	it("manages cloud harness connections from a cloud project's agent picker", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: {} });
		const { unmount } = render(<Wrap><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		// Only connected agents, with "Manage agent connections…" (Agents settings' Cloud view).
		expect(await screen.findByLabelText("Agent")).toHaveAttribute("data-manage-view", "cloud");
		unmount();

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByLabelText("Agent")).toHaveAttribute("data-manage-view", "local");
	});

	it("rejects cloud task attachments instead of silently dropping them", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		const onCreated = vi.fn();
		const { container } = render(<Wrap><TaskComposer projectId="cloud-1" onCreated={onCreated} /></Wrap>);
		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, { target: { files: [new File(["notes"], "notes.txt", { type: "text/plain" })] } });
		expect(await screen.findByText("notes.txt")).toBeInTheDocument();

		fireEvent.change(task(), { target: { value: "Read the notes" } });
		await waitForTaskReady();
		fireEvent.click(startTask());

		expect(await screen.findByRole("alert")).toHaveTextContent("File attachments are not supported for cloud tasks yet.");
		expect(onCreated).not.toHaveBeenCalled();
		expect(h.post).not.toHaveBeenCalled();
		expect(h.capture).toHaveBeenCalledWith("ao.tasks.create_failed", { project_id: "cloud-1" });
	});

	it("starts a cloud task in the default session mode, as a local task does", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"] } }
			: { data: { agent: "claude-code", selectionMode: "catalog", models: [{ id: "claude-sonnet-test", label: "Sonnet", isDefault: true }], allowCustom: true } });
		h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
		render(<Wrap><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Do the work" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ interfaceMode: "chat" }), { idempotencyKey: expect.any(String) }));
	});

	it("caps a cloud task's name at 100 code units without splitting an emoji", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
		const start = async (brief: string) => {
			const view = render(<Wrap><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
			await waitForTaskReady();
			fireEvent.change(task(), { target: { value: brief } });
			fireEvent.click(startTask());
			await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
			const body = h.cloudCreateSession.mock.calls.at(-1)?.[1];
			view.unmount();
			h.cloudCreateSession.mockClear();
			return body.displayName;
		};

		expect(await start(`${"a".repeat(99)}😀 done`)).toBe("a".repeat(99));
		expect(await start(`${"a".repeat(98)}😀 done`)).toBe(`${"a".repeat(98)}😀`);
	});

	it("asks the control plane to name a cloud task from its brief only when it offers to", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
		const start = async () => {
			const view = render(<Wrap><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
			await waitForTaskReady();
			fireEvent.change(task(), { target: { value: "Fix the login redirect" } });
			fireEvent.click(startTask());
			await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
			const body = h.cloudCreateSession.mock.calls.at(-1)?.[1];
			view.unmount();
			h.cloudCreateSession.mockClear();
			return body;
		};

		expect(await start()).not.toHaveProperty("nameFromPrompt");
		h.cloudFeatures = ["session.nameFromPrompt"];
		expect(await start()).toEqual(expect.objectContaining({ nameFromPrompt: true }));
	});

	it("starts a Cloud standalone agent as the one session of a project of its own", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(connectionsKey(), [
			{ id: "claude-connection", provider: "claude-code", label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} },
		]);
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"] } }
			: { data: { agent: "claude-code", selectionMode: "catalog", models: [{ id: "claude-sonnet-test", label: "Sonnet", isDefault: true }], allowCustom: true } });
		const project = { id: "agent-1", displayName: "Do the work", standaloneAgent: true };
		h.cloudCreateStandaloneAgent.mockResolvedValue({ project, session: { id: "session-1" } });
		const onCreated = vi.fn();
		render(<Wrap queryClient={queryClient}><TaskComposer projectId={CLOUD_STANDALONE_WORKSPACE_ID} onCreated={onCreated} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Do the work" } });
		fireEvent.click(startTask());

		await waitFor(() => expect(h.cloudCreateStandaloneAgent).toHaveBeenCalledWith(
			"org-1",
			expect.objectContaining({ harness: "claude-code", prompt: "Do the work", displayName: "Do the work", interfaceMode: "chat" }),
			{ idempotencyKey: expect.any(String) },
		));
		const body = h.cloudCreateStandaloneAgent.mock.calls[0][1];
		expect(body).not.toHaveProperty("projectId");
		expect(body).not.toHaveProperty("kind");
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
		expect(h.post).not.toHaveBeenCalled();
		expect(h.seedCreatedStandaloneAgent).toHaveBeenCalledWith(expect.anything(), h.cloudBaseUrl, "org-1", project);
		expect(standaloneAgentProjectId("session-1")).toBe("agent-1");
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("session-1"));
	});

	it("starts a cloud task in the terminal when the control plane has no Chat for its agent, as local does", async () => {
		h.cloudChatHarnesses = [];
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"] } }
			: { data: { agent: "claude-code", selectionMode: "catalog", models: [{ id: "claude-sonnet-test", label: "Sonnet", isDefault: true }], allowCustom: true } });
		h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
		render(<Wrap><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Do the work" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ interfaceMode: "tui" }), { idempotencyKey: expect.any(String) }));
	});

	it("offers to create a refused cloud Chat task in the terminal, as local does", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"] } }
			: { data: { agent: "claude-code", selectionMode: "catalog", models: [{ id: "claude-sonnet-test", label: "Sonnet", isDefault: true }], allowCustom: true } });
		h.cloudCreateSession.mockRejectedValueOnce(new CloudCpError("claude-code can't run in Chat in AO Cloud. Start it in the terminal.", { status: 409, code: "SESSION_MODE_UNSUPPORTED" }));
		h.cloudCreateSession.mockResolvedValueOnce({ session: { id: "session-1" } });
		render(<Wrap><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Do the work" } });
		fireEvent.click(startTask());
		fireEvent.click(await screen.findByRole("button", { name: "Create as Terminal UI" }));
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenLastCalledWith("org-1", expect.objectContaining({ interfaceMode: "tui" }), { idempotencyKey: expect.any(String) }));
	});

	// An older control plane lists this device's models, whose first one the cloud VM may not run.
	it("leaves an unreported cloud default model to the cloud VM", async () => {
		const queryClient = cloudFixture("codex");
		h.get.mockImplementation(async () => ({ data: { agent: "codex", selectionMode: "catalog", models: [
			{ id: "gpt-local-only", label: "Local only" },
			{ id: "gpt-other", label: "Other" },
		], allowCustom: true } }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/This Orchestrator Cloud server can't list its models/);
		fireEvent.change(task(), { target: { value: "Do the work" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledOnce());
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("model");
	});

	it("defaults cloud effort to medium and sends explicit effort choices", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-sonnet-test", displayName: "Sonnet", default: true, efforts: ["low", "medium", "high"] },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Sonnet");
		const picker = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(picker).toHaveTextContent("Medium"));
		await userEvent.click(picker);
		expect(screen.queryByRole("menuitem", { name: "Use agent effort" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Do the work" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ reasoningEffort: "medium" }), { idempotencyKey: expect.any(String) }));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		fireEvent.change(task(), { target: { value: "Another task" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenLastCalledWith("org-1", expect.objectContaining({ reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
	});

	it("gives the new chat page a cloud project's effort and approval, and starts the task on them", async () => {
		const queryClient = cloudFixture("claude-code", { model: "opus", effort: "max", permissions: "accept-edits" });
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([
			{ id: "opus", displayName: "Opus", default: true, efforts: ["low", "medium", "high", "max"], defaultEffort: "medium" },
		]));
		let composer!: ReturnType<typeof useTaskLaunch>;
		const Capture = () => { composer = useTaskLaunch({ projectId: "cloud-1" }); return null; };
		render(<Wrap queryClient={queryClient}><Capture /><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(composer.turnSettings).toMatchObject({ reasoningEffort: "max", approvalMode: "accept-edits" }));
		fireEvent.change(task(), { target: { value: "Do the work" } });
		await waitForTaskReady();
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		const request = h.cloudCreateSession.mock.calls[0]?.[1];
		expect([undefined, "max"]).toContain(request.reasoningEffort);
		expect(request.approvalMode).toBeUndefined();
	});

	it("starts a cloud task in the terminal when that is the default", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
		h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="cloud-1" onCreated={onCreated} /></Wrap>);

		fireEvent.change(task(), { target: { value: "Fix the bug" } });
		await waitForTaskReady();
		fireEvent.click(startTask());

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("session-1"));
		// A task carries the interface it starts in, never the default an
		// orchestrator create carries.
		expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ interfaceMode: "tui" }), { idempotencyKey: expect.any(String) });
		expect(h.cloudCreateSession.mock.calls[0]?.[1]).not.toHaveProperty("defaultInterfaceMode");
	});

	it("leaves the sandbox provider to the project and org default on the control plane", async () => {
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { sandboxProvider: "coder", worker: { agent: "claude-code" } } });
		h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="cloud-1" onCreated={onCreated} /></Wrap>);

		fireEvent.change(task(), { target: { value: "Fix the bug" } });
		await waitForTaskReady();
		fireEvent.click(startTask());

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("session-1"));
		expect(h.cloudCreateSession.mock.calls[0]?.[1]).not.toHaveProperty("provider");
	});

	it("waits for a selected file read before submitting", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });
		let finishRead!: () => void;
		class SlowFileReader {
			error: Error | null = null;
			result: string | ArrayBuffer | null = null;
			onerror: (() => void) | null = null;
			onload: (() => void) | null = null;

			readAsDataURL(file: File) {
				finishRead = () => {
					this.result = `data:${file.type};base64,AQID`;
					this.onload?.();
				};
			}
		}
		vi.stubGlobal("FileReader", SlowFileReader);

		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array([1, 2, 3])], "slow.txt", { type: "text/plain" })] },
		});
		fireEvent.change(task(), { target: { value: "Use the slow file" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		expect(h.post).not.toHaveBeenCalled();

		await act(async () => finishRead());
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({
			attachments: [{ mimeType: "text/plain", data: "AQID" }],
		});
	});

	it("waits for both rapidly selected file batches before delegating", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });
		const pendingReads: Array<() => void> = [];
		class SlowFileReader {
			error: Error | null = null;
			result: string | ArrayBuffer | null = null;
			onerror: (() => void) | null = null;
			onload: (() => void) | null = null;

			readAsDataURL(file: File) {
				pendingReads.push(() => {
					this.result = `data:${file.type};base64,${file.name === "first.txt" ? "AQ==" : "Ag=="}`;
					this.onload?.();
				});
			}
		}
		vi.stubGlobal("FileReader", SlowFileReader);
		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);
		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array([1])], "first.txt", { type: "text/plain" })] },
		});
		fireEvent.change(input, {
			target: { files: [new File([new Uint8Array([2])], "second.txt", { type: "text/plain" })] },
		});
		fireEvent.change(task(), { target: { value: "Use both files" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));
		expect(h.post).not.toHaveBeenCalled();

		await act(async () => pendingReads.shift()?.());
		await waitFor(() => expect(pendingReads).toHaveLength(1));
		expect(h.post).not.toHaveBeenCalled();
		await act(async () => pendingReads.shift()?.());

		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({
			attachments: [
				{ mimeType: "text/plain", data: "AQ==" },
				{ mimeType: "text/plain", data: "Ag==" },
			],
		});
	});

	it("removes a selected file before submitting", async () => {
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-1" } });

		const { container } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const input = container.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File([new Uint8Array([1, 2, 3])], "notes.txt", { type: "text/plain" });
		fireEvent.change(input, { target: { files: [file] } });

		expect(await screen.findByText("notes.txt")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
		await waitFor(() => expect(screen.queryByText("notes.txt")).not.toBeInTheDocument());

		fireEvent.change(task(), { target: { value: "No attachment now" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].headers).toBeUndefined();
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("attachments");
	});

	it("clears busy state when a create rejects", async () => {
		const onSubmittingChange = vi.fn();
		h.post.mockRejectedValueOnce(new Error("nope"));

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} onSubmittingChange={onSubmittingChange} />
			</Wrap>,
		);

		fireEvent.change(task(), { target: { value: "B" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(screen.getByText("nope")).toBeInTheDocument());
		await waitFor(() => expect(onSubmittingChange).toHaveBeenLastCalledWith(false));
	});

	it("silently routes agents without Chat support to Terminal UI", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "grok",
						selectionMode: "catalog",
						models: [{ id: "grok-4.6", label: "grok-4.6", isDefault: true }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "grok", config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-grok" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("grok-4.6");
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Do the thing" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({ body: expect.objectContaining({ agent: "grok", mode: "tui" }) }),
		));
	});

	it("preserves Codex effort when retrying in Terminal UI", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{
							id: "gpt-test",
							label: "GPT Test",
							isDefault: true,
							efforts: ["low", "high"],
						}],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		h.post
			.mockResolvedValueOnce({ error: { code: "CHAT_DRIVER_UNAVAILABLE" } })
			.mockResolvedValueOnce({ data: { workerId: "sess-tui" } });
		const onCreated = vi.fn();

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);
		await userEvent.click(await screen.findByRole("button", { name: "Effort" }));
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
		fireEvent.change(task(), { target: { value: "Do the thing" } });
		await waitForTaskReady();
		fireEvent.click(screen.getByText("Start task"));

		const fallback = await screen.findByRole("button", { name: "Create as Terminal UI" });
		fireEvent.click(fallback);
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-tui"));
		expect(h.post).toHaveBeenLastCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({ body: expect.objectContaining({ effort: "high", mode: "tui" }) }),
		);
	});

	it("refreshes a stale model list and retries once when the effort cannot be checked", async () => {
		const catalog = { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-5", label: "GPT-5", isDefault: true, efforts: ["low", "high"] }], allowCustom: false };
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: catalog }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		const unavailable = { error: { code: "MODEL_CAPABILITIES_UNAVAILABLE", message: "spawn: model capabilities unavailable for model \"gpt-5\"" } };
		const delegate = vi.fn()
			.mockResolvedValueOnce(unavailable)
			.mockResolvedValueOnce({ data: { workerId: "sess-after-refresh" } });
		h.post.mockImplementation(async (path: string, request: unknown) => {
			if (path === "/api/v1/agents/{agent}/models/refresh") return { data: catalog };
			if (path === "/api/v1/orchestrators/delegate") return delegate(path, request);
			return { data: {} };
		});
		const onCreated = vi.fn();

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Retry past a stale catalog" } });
		fireEvent.click(startTask());

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-after-refresh"));
		expect(h.post).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/refresh", expect.anything());
		expect(delegate).toHaveBeenCalledTimes(2);
		// One request id for both tries, so a lost first response cannot create a second session.
		expect(delegate.mock.calls[1][1].body.clientRequestId).toBe(delegate.mock.calls[0][1].body.clientRequestId);
	});

	it("offers an explicit approval-less retry from structured capability details", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "cursor", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { agent: "cursor", config: {} } } };
		});
		h.post
			.mockResolvedValueOnce({
				error: {
					code: "SESSION_MODE_UNSUPPORTED",
					message: "This provider cannot satisfy the selected approval policy",
					details: {
						missingCapabilities: ["approvals"],
						allowedApprovalModes: ["bypass-permissions"],
					},
				},
			})
			.mockResolvedValueOnce({ data: { workerId: "sess-pi" } });
		const onCreated = vi.fn();

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={onCreated} />
			</Wrap>,
		);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "cursor"));
		fireEvent.change(task(), { target: { value: "Use approval-less Chat" } });
		fireEvent.click(screen.getByText("Start task"));

		const fallback = await screen.findByRole("button", { name: "Start without approvals" });
		fireEvent.click(fallback);
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-pi"));
		expect(h.post).toHaveBeenLastCalledWith(
			"/api/v1/orchestrators/delegate",
			expect.objectContaining({
				body: expect.objectContaining({ approvalMode: "bypass-permissions" }),
			}),
		);
		expect(h.post.mock.calls[1][1].body).not.toHaveProperty("mode");
	});

	it("starts a standalone Unreal task in Chat after approval-less retry", async () => {
		h.agentCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "tui", chatHarnesses: ["unreal-agent"] } };
			}
			if (path.includes("/models")) {
				return { data: { agent: "unreal-agent", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post
			.mockResolvedValueOnce({
				error: {
					code: "SESSION_MODE_UNSUPPORTED",
					message: "This provider cannot satisfy the selected approval policy",
					details: { missingCapabilities: ["approvals"], allowedApprovalModes: ["bypass-permissions"] },
				},
			})
			.mockResolvedValueOnce({ data: { session: { id: "sess-unreal" } } });
		const onCreated = vi.fn();

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "unreal-agent"));
		fireEvent.change(task(), { target: { value: "Say hello" } });
		fireEvent.click(startTask());
		fireEvent.click(await screen.findByRole("button", { name: "Start without approvals" }));

		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("sess-unreal"));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ harness: "unreal-agent", mode: "chat" });
		expect(h.post.mock.calls[1][1].body).toMatchObject({
			harness: "unreal-agent", mode: "chat", approvalMode: "bypass-permissions",
		});
	});

	it("starts Docker Agent in Chat without a terminal fallback", async () => {
		h.agentCatalog = { agents: [agentReadiness("docker-agent", "Docker Agent")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "tui", chatHarnesses: ["docker-agent"] } };
			if (path.includes("/models")) return { data: { agent: "docker-agent", selectionMode: "catalog", models: [], allowCustom: false } };
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ error: { code: "CHAT_DRIVER_UNAVAILABLE", message: "Docker Agent unavailable" } });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "docker-agent"));
		fireEvent.change(task(), { target: { value: "Edit workspace" } });
		fireEvent.click(startTask());
		await screen.findByText("Docker Agent unavailable");
		expect(h.post.mock.calls[0][1].body).toMatchObject({ harness: "docker-agent", mode: "chat" });
		expect(screen.queryByRole("button", { name: "Create as Terminal UI" })).not.toBeInTheDocument();
	});

	it("reports a standalone create failure", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.post.mockResolvedValue({ error: { code: "SESSION_CREATE_FAILED", message: "no session" } });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.change(task(), { target: { value: "Say hello" } });
		fireEvent.click(screen.getByText("Start task"));
		expect(await screen.findByRole("alert")).toHaveTextContent("no session");
		expect(h.capture).toHaveBeenCalledWith("ao.tasks.create_failed", { scope: "standalone" });
	});

	it("reports dirty then clears it on unmount", () => {
		const onDirtyChange = vi.fn();
		const { unmount } = render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} onDirtyChange={onDirtyChange} />
			</Wrap>,
		);
		fireEvent.change(task(), { target: { value: "T" } });
		expect(onDirtyChange).toHaveBeenLastCalledWith(true);
		unmount();
		expect(onDirtyChange).toHaveBeenLastCalledWith(false);
	});

	it("preselects the project worker agent and spawns with it", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			}
			return {
				data: { status: "ok", project: { agent: "claude-code", config: { worker: { agent: "codex" } } } },
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-3" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));

		fireEvent.change(task(), { target: { value: "Ship it" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/orchestrators/delegate",
				expect.objectContaining({ body: expect.objectContaining({ agent: "codex" }) }),
			),
		);
	});

	it("renders a known default agent without an empty intermediate selection", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["project", "proj-1"], { agent: "codex", config: {} });

		render(
			<QueryClientProvider client={queryClient}>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</QueryClientProvider>,
		);

		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.6 Sol"));
		expect(h.agentValues).not.toContain("");
	});

	it("falls back to the global default agent when the project sets no worker agent", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "text", models: [], allowCustom: true } };
			}
			return { data: { status: "ok", project: { agent: "claude-code", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
	});

	it("exposes effort for any harness whose selected model advertises it", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "claude-code",
						selectionMode: "catalog",
						models: [{ id: "sonnet", label: "Sonnet", isDefault: true, efforts: ["low", "high"] }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "claude-code", config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "claude-worker" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("Sonnet");
		expect(await screen.findByRole("button", { name: "Effort" })).toBeInTheDocument();
	});

	it("omits the repeated Claude prefix from Claude Code model labels", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "claude-code",
						selectionMode: "catalog",
						models: [
							{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", isDefault: true },
							{ id: "claude-opus-4-7", label: "Claude Opus 4.7" },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "claude-code", config: {} } } };
		});

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("Sonnet 4.5");
		expect(picker).not.toHaveTextContent("Claude");

		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Sonnet 4.5" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Opus 4.7" })).toBeInTheDocument();
		expect(screen.queryByText(/^Claude /)).not.toBeInTheDocument();
	});

	it("preselects the agent's default model when the project configures none", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [
							{ id: "gpt-5", label: "GPT-5" },
							{ id: "gpt-5-codex", label: "GPT-5 Codex", isDefault: true },
						],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-5 Codex");
	});

	it.each([
		{ name: "the newest Opus when nothing was run", agent: "claude-code", lastUsed: {}, expected: "Opus 5.5" },
		{ name: "the most recently run model, ahead of Opus", agent: "claude-code", lastUsed: { "claude-fable-5-1": "2026-10-01T12:00:00Z", "claude-sonnet-5-5": "2026-10-05T12:00:00Z" }, expected: "Sonnet 5.5" },
		{ name: "the project model, ahead of the last run", agent: "claude-code", lastUsed: { "claude-sonnet-5-5": "2026-10-05T12:00:00Z" }, projectModel: "claude-opus-4-8", expected: "Opus 4.8" },
		{ name: "the first listed model for another agent", agent: "codex", lastUsed: {}, expected: "Claude Fable 5.1" },
	])("opens $agent on $name", async ({ agent, lastUsed, projectModel, expected }) => {
		const models = ["fable-5-1", "opus-4-8", "opus-5-5", "sonnet-5-5"].map((slug) => ({
			id: `claude-${slug}`,
			label: `Claude ${slug.replace(/^(\w)/, (c) => c.toUpperCase()).replace(/-(\d)-(\d)/, " $1.$2")}`,
			lastUsedAt: (lastUsed as Record<string, string>)[`claude-${slug}`],
		}));
		h.get.mockImplementation(async (path: string) =>
			path.includes("/models")
				? { data: { agent, selectionMode: "text", models, allowCustom: false } }
				: { data: { status: "ok", project: { agent, config: { worker: { agent, agentConfig: projectModel ? { model: projectModel } : {} } } } } },
		);

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent(expected);
	});

	it("shows the saved frontend models immediately and updates the picker from the DB without a loader", async () => {
		const cached = {
			agentId: "codex", selectionMode: "catalog" as const, customModelEntry: "none" as const,
			models: [{ id: "cached-model", label: "GPT Cached", isDefault: true }],
			allowCustom: false, source: "cli", stale: false, fetchedAt: "2026-10-18T00:00:00Z",
		};
		cacheAgentModels(cached, "codex", "");
		const updated = { ...cached, models: [{ id: "fresh-model", label: "GPT Fresh", isDefault: true }] };
		let finishDB!: (value: { data: typeof cached }) => void;
		const dbResponse = new Promise<{ data: typeof cached }>((resolve) => { finishDB = resolve; });
		h.get.mockImplementation(async (path: string, options?: { params?: { query?: { catalogOnly?: boolean } } }) => {
			if (path.includes("/models")) return options?.params?.query?.catalogOnly ? dbResponse : { data: updated };
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["project", "proj-1"], { agent: "codex", config: {} });
		const view = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		try {
			expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT Cached");
			expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument();
			await act(async () => finishDB({ data: updated }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT Fresh"));
			expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument();
		} finally {
			finishDB({ data: updated });
			view.unmount();
			queryClient.clear();
		}
	});

	it("keeps the picker visible without a loader while a new agent's DB catalog resolves", async () => {
		let resolveClaudeCatalog!: (value: {
			data: {
				agent: string;
				selectionMode: "text";
				models: Array<{ id: string; label: string; isDefault: boolean }>;
				allowCustom: boolean;
			};
		}) => void;
		h.get.mockImplementation(async (path: string, request?: { params?: { path?: { agent?: string } } }) => {
			if (path.includes("/models")) {
				if (request?.params?.path?.agent === "claude-code") {
					return new Promise((resolve) => {
						resolveClaudeCatalog = resolve;
					});
				}
				return {
					data: {
						agent: "codex",
						selectionMode: "text",
						models: [{ id: "gpt-5.6-sol", label: "GPT-5.6 Sol", isDefault: true }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.6 Sol");
		fireEvent.click(screen.getByTestId("agent-field"));

		expect(screen.getByLabelText("Model")).not.toHaveTextContent("GPT-5.6 Sol");
		expect(screen.queryByRole("status", { name: "Loading models…" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Select model");

		await act(async () => {
			resolveClaudeCatalog({
				data: {
					agent: "claude-code",
					selectionMode: "text",
					models: [{ id: "opus[1m]", label: "opus[1m]", isDefault: true }],
					allowCustom: true,
				},
			});
		});
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("opus[1m]");
	});

	it("selects the first listed model when the provider reports no default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{ id: "gpt-5", label: "GPT-5" }],
						allowCustom: true,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("GPT-5");

		h.post.mockResolvedValueOnce({ data: { workerId: "sess-unreported-model" } });
		fireEvent.change(task(), { target: { value: "Use the first model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalled());
		expect(h.post.mock.calls[0][1].body).toHaveProperty("model", "gpt-5");
	});

	it("shows Memcode's native model list and sends an explicit choice", async () => {
		h.agentCatalog = { agents: [agentReadiness("memcode", "memcode", { authentication: "configured" })] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: { agentId: "memcode", selectionMode: "catalog", models: [{ id: "sonnet", label: "Sonnet 5" }, { id: "opus", label: "Opus 5.5" }], customModelEntry: "none", allowCustom: false } };
			return { data: { status: "ok", project: { agent: "memcode", config: { worker: { agent: "memcode" } } } } };
		});

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Sonnet 5" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "Opus 5.5" }));
		expect(picker).toHaveTextContent("Opus 5.5");
		h.post.mockResolvedValueOnce({ data: { workerId: "memcode-task" } });
		fireEvent.change(task(), { target: { value: "Use the native model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalled());
		expect(h.post.mock.calls[0][1].body).toHaveProperty("model", "opus");
	});

	it("inherits the project worker model without saving it as a task override", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-5", label: "GPT-5" },
							{ id: "gpt-5-codex", label: "GPT-5 Codex", isDefault: true },
						],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						agent: "codex",
						config: { worker: { agent: "codex", agentConfig: { model: "gpt-5" } } },
					},
				},
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-default-model" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT-5");
		fireEvent.change(task(), { target: { value: "Use project default model" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toEqual(expect.objectContaining({ agent: "codex" }));
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("model");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex.model).toBe("");
	});

	it("forwards model refresh metadata to the task picker", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{ id: "gpt-5", label: "GPT-5", isDefault: true }],
						allowCustom: true,
						refreshState: "error",
						refreshError: "Provider temporarily unavailable",
						retryAt: "2026-09-23T08:05:00Z",
					},
				};
			}
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		expect(await screen.findByTitle("Provider temporarily unavailable")).toBeInTheDocument();
	});

	it("submits a directly entered Mastra Code model", async () => {
		const agent = "mastra-code";
		clearCachedAgentModels(agent);
		h.agentCatalog = { agents: [agentReadiness(agent, "Mastra Code")] };
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: {
				agentId: agent,
				selectionMode: "text",
				models: [],
				allowCustom: true,
				customModelEntry: "direct",
			} };
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "custom-model-session" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", agent));
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		const search = await screen.findByRole("searchbox", { name: "Search model" });
		await userEvent.type(search, "private/model-id");
		await userEvent.click(screen.getByRole("menuitem", { name: "Use “private/model-id” as a custom model" }));
		expect(picker).toHaveTextContent("private/model-id");

		fireEvent.change(task(), { target: { value: "Use the selected native model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith(
			"/api/v1/sessions",
			expect.objectContaining({ body: expect.objectContaining({ harness: agent, model: "private/model-id" }) }),
		));
	});

	it("returns a directly entered Mastra Code model to the native default", async () => {
		const agent = "mastra-code";
		clearCachedAgentModels(agent);
		h.agentCatalog = { agents: [agentReadiness(agent, "Mastra Code")] };
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agentId: agent, selectionMode: "text", models: [], allowCustom: true, customModelEntry: "direct" } }
			: { data: { status: "ok", project: { config: {} } } });
		h.post.mockResolvedValueOnce({ data: { session: { id: "default-model-session" } } });

		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", agent));
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		await userEvent.type(await screen.findByRole("searchbox", { name: "Search model" }), "private/model-id");
		await userEvent.click(screen.getByRole("menuitem", { name: "Use “private/model-id” as a custom model" }));
		expect(picker).toHaveTextContent("private/model-id");

		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Use project or agent default" }));
		expect(picker).not.toHaveTextContent("private/model-id");
		fireEvent.change(task(), { target: { value: "Use the native default model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/sessions", expect.anything()));
		expect(h.post.mock.calls.at(-1)?.[1]?.body?.model ?? "").toBe("");
	});

	// Other direct-entry harnesses keep the local catalog-only picker.
	it.each([
		["codex", "Codex"],
		["claude-code", "Claude Code"],
	] as const)("keeps local %s on its catalog when direct entry is advertised", async (agent, label) => {
		clearCachedAgentModels(agent);
		h.agentCatalog = { agents: [agentReadiness(agent, label)] };
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agentId: agent, selectionMode: "text", models: [], allowCustom: true, customModelEntry: "direct" } }
			: { data: { status: "ok", project: { config: {} } } });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", agent));
		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		// An empty catalog may offer no search at all; where search is offered,
		// a typed model ID must still not become a custom choice.
		const search = screen.queryByRole("searchbox", { name: "Search model" });
		if (search) await userEvent.type(search, "private/model-id");
		expect(screen.queryByRole("menuitem", { name: /as a custom model/ })).not.toBeInTheDocument();
	});

	it("refuses direct model entry when the catalog explicitly disables it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agentId: "codex", selectionMode: "catalog", models: [], allowCustom: true, customModelEntry: "none" } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /as a custom model/ })).not.toBeInTheDocument();
	});

	it("does not render free text when models must be configured in the agent", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agentId: "opencode",
						selectionMode: "catalog",
						models: [],
						customModelEntry: "configured",
						allowCustom: false,
					},
				};
			}
			return { data: { status: "ok", project: { agent: "opencode", config: {} } } };
		});

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const picker = await screen.findByRole("button", { name: "Model" });
		expect(screen.queryByRole("textbox", { name: "Model" })).not.toBeInTheDocument();
		await waitFor(() => expect(localModelReads().length).toBeGreaterThan(0));
		await userEvent.click(picker);
		expect(await screen.findByText("Configure the model in OpenCode, then refresh.")).toBeInTheDocument();
	});

	it("accepts a model ID for Open Interpreter when it has no model catalog", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agentId: "open-interpreter", selectionMode: "text", models: [], customModelEntry: "direct", allowCustom: true } }
			: { data: { status: "ok", project: { agent: "open-interpreter", config: {} } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		const modelInput = screen.getByRole("searchbox");
		expect(modelInput).toHaveAttribute("placeholder", "Enter model ID…");
		await userEvent.type(modelInput, "openai/gpt-4o");
		await userEvent.click(screen.getByRole("menuitem", { name: "Use “openai/gpt-4o” as a custom model" }));
		expect(picker).toHaveTextContent("openai/gpt-4o");
		fireEvent.change(task(), { target: { value: "Check this repo" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body.model).toBe("openai/gpt-4o");
	});

	it("lists the Open Interpreter native catalog and keeps direct entry available", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agentId: "open-interpreter", selectionMode: "catalog", models: [{ id: "gpt-6-sol", label: "GPT-6 Sol" }], customModelEntry: "direct", allowCustom: true } }
			: { data: { status: "ok", project: { agent: "open-interpreter", config: {} } } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		expect(screen.getByRole("menuitem", { name: "GPT-6 Sol" })).toBeInTheDocument();
		await userEvent.type(screen.getByRole("searchbox"), "custom/model");
		expect(screen.getByRole("menuitem", { name: "Use “custom/model” as a custom model" })).toBeInTheDocument();
	});

	it("uses the project worker model as the new task model default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-5", label: "GPT-5" },
							{ id: "gpt-5.1", label: "GPT-5.1" },
						],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: {
					status: "ok",
					project: {
						config: { worker: { agent: "codex", agentConfig: { model: "gpt-5" } } },
					},
				},
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-2" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const model = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(model);
		expect(screen.queryByRole("menuitem", { name: "Use agent model" })).not.toBeInTheDocument();
		expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("menuitem", { name: "GPT-5.1" }));
		fireEvent.change(task(), { target: { value: "Use the selected model" } });
		fireEvent.click(screen.getByText("Start task"));

		await waitFor(() =>
			expect(h.post).toHaveBeenCalledWith(
				"/api/v1/orchestrators/delegate",
				expect.objectContaining({
					body: expect.objectContaining({ model: "gpt-5.1" }),
				}),
			),
		);
	});

	// #5679: Codex lists only the models an account offers, so a project can pin
	// one the list lacks. It stays a selectable row, noted, and the task runs it.
	it("lists a project-pinned model the account's catalog lacks, with a note", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{ id: "gpt-5.1", label: "GPT-5.1", isDefault: true }],
						allowCustom: false,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: {
					status: "ok",
					project: { config: { worker: { agent: "codex", agentConfig: { model: "gpt-5.4-mini" } } } },
				},
			};
		});
		h.post.mockResolvedValueOnce({ data: { workerId: "sess-2" } });

		render(
			<Wrap>
				<TaskComposer projectId="proj-1" onCreated={vi.fn()} />
			</Wrap>,
		);

		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("gpt-5.4-mini"));
		await userEvent.click(model);
		const pinned = screen.getByRole("menuitem", { name: /gpt-5\.4-mini/ });
		expect(pinned).toHaveTextContent("Set for this project · Codex doesn't list it for this account");
		expect(pinned).not.toHaveAttribute("aria-disabled", "true");
		expect(screen.getByRole("menuitem", { name: /GPT-5\.1/ })).not.toHaveTextContent("Set for this project");
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Run on the pinned model" } });
		fireEvent.click(screen.getByText("Start task"));

		// The project's model applies on the daemon, as for any inherited model;
		// the composer sends no override that could replace it.
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toEqual(expect.objectContaining({ agent: "codex" }));
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("model");
	});

	function mockDisabledModels(disabledModels: string[]) {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "tui", chatHarnesses: [], harnessDefaults: { codex: { disabledModels } } } };
			}
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [
							{ id: "gpt-default", label: "GPT Default", isDefault: true },
							{ id: "gpt-other", label: "GPT Other" },
						],
						allowCustom: false,
						refreshRecommended: false,
					},
				};
			}
			return { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } };
		});
	}

	it("opens on an offered model when Settings hides the catalog default", async () => {
		mockDisabledModels(["gpt-default"]);
		h.post.mockResolvedValue({ data: { workerId: "sess-offered" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT Other"));
		await userEvent.click(model);
		expect(screen.queryByRole("menuitem", { name: "GPT Default" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Use an offered model" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ model: "gpt-other" });
	});

	it("keeps the composer usable when the catalog response has no model list", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { status: "ok" } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.get).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", expect.anything()));
		expect(task()).toBeVisible();
		fireEvent.change(task(), { target: { value: "Use the native model" } });
		expect(task()).toHaveValue("Use the native model");
	});

	// A model is always selected: with no reported default, FX starts on its first offered model.
	it.each([false, true])("selects FX's first offered model when no default is reported (unrelated model hidden: %s)", async (hideUnrelated) => {
		h.agentCatalog = { agents: [agentReadiness("fx", "FX")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "tui", chatHarnesses: [], harnessDefaults: { fx: {
					disabledModels: hideUnrelated ? ["fx:gateway:beta"] : [],
				} } } };
			}
			if (path.includes("/models")) {
				return { data: { agent: "fx", selectionMode: "catalog", allowCustom: true, refreshRecommended: false, models: [
					{ id: "fx:codex:alpha", label: "Codex Alpha", provider: "codex" },
					{ id: "fx:gateway:beta", label: "Gateway Beta", provider: "gateway" },
					{ id: "fx:gateway:zeta", label: "Gateway Zeta", provider: "gateway" },
				] } };
			}
			return { data: { status: "ok", project: { config: { worker: { agent: "fx" } } } } };
		});
		h.post.mockResolvedValue({ data: { workerId: "sess-fx-native" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "fx"));
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Gateway Zeta" })).toBeInTheDocument();
		if (hideUnrelated) {
			expect(screen.queryByRole("menuitem", { name: "Gateway Beta" })).not.toBeInTheDocument();
		} else {
			expect(screen.getByRole("menuitem", { name: "Gateway Beta" })).toBeInTheDocument();
		}
		await userEvent.keyboard("{Escape}");
		expect(picker).toHaveTextContent("Codex Alpha");
		fireEvent.change(task(), { target: { value: "Start FX on its first model" } });
		await waitForTaskReady();
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ agent: "fx", model: "fx:codex:alpha" });
	});

	it("keeps the catalog default when Settings switches off no model", async () => {
		mockDisabledModels([]);
		h.post.mockResolvedValue({ data: { workerId: "sess-all" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT Default"));
		fireEvent.change(task(), { target: { value: "Use the default model" } });
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).toMatchObject({ model: "gpt-default" });
	});

	it("inherits worker effort visually but sends only explicit task overrides", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						models: [{
							id: "gpt-test",
							label: "GPT Test",
							isDefault: true,
							efforts: ["default", "low", "high"],
							defaultEffort: "low",
						}],
						allowCustom: true,
						refreshRecommended: false,
					},
				};
			}
			return {
				data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: {
					model: "gpt-test", effort: "high",
				} } } } },
			};
		});
		h.post.mockResolvedValue({ data: { workerId: "sess-tuned" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("GPT Test");
		const effortPicker = await screen.findByRole("button", { name: "Effort" });
		expect(effortPicker).toHaveTextContent("High");

		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("effort");

		await userEvent.click(effortPicker);
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "Low" }));
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
		expect(h.post.mock.calls[1][1].body).toEqual(expect.objectContaining({ effort: "low" }));

		await userEvent.click(effortPicker);
		expect(screen.queryByRole("menuitem", { name: "Default" })).not.toBeInTheDocument();
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "High" }));
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(3));
		expect(h.post.mock.calls[2][1].body).not.toHaveProperty("effort");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex).not.toHaveProperty("effort");
	});

	it("returns to the reported agent effort without pinning it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" },
			], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-tuned" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(picker).toHaveTextContent("Low"));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("effort");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex).not.toHaveProperty("effort");
	});

	it("offers only concrete effort choices when the agent reports no preferred level", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-test", label: "GPT Test", isDefault: true, efforts: ["low", "high"] },
			], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex" } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-tuned" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Effort" });
		await userEvent.click(picker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		await userEvent.click(picker);
		expect(screen.queryByRole("menuitem", { name: "Use agent effort" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toEqual(expect.objectContaining({ effort: "high" }));
	});

	it("shows a stored implicit model as the catalog choice without pinning it", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-test", label: "GPT Test", isDefault: true }], allowCustom: true } }
			: { data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: { model: "default" } } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		expect(await screen.findByRole("button", { name: "Model" })).toHaveTextContent("GPT Test");
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).not.toHaveProperty("model");
		expect(JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex.model).toBe("");
	});

	it.each([
		{ selectionMode: "catalog", preferred: "GPT New", alternative: "GPT Old", preferenceField: "model", expectedModel: "preferred" },
		{ selectionMode: "mode", preferred: "Plan", alternative: "Fast", preferenceField: "mode", expectedModel: undefined },
	] as const)("returns $selectionMode to the provider's choice after a custom selection", async ({ selectionMode, preferred, alternative, preferenceField, expectedModel }) => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode, models: [
				{ id: "preferred", label: preferred, isDefault: true },
				{ id: "alternative", label: alternative },
			], allowCustom: selectionMode === "catalog" } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent(preferred));
		const picker = screen.getByRole("button", { name: "Model" });
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: alternative }));
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body.model).toBe("alternative");

		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: preferred }));
		expect(picker).toHaveTextContent(preferred);
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));
		expect(h.post.mock.calls[1][1].body.model).toBe(expectedModel);
		const saved = JSON.parse(window.localStorage.getItem("ao.taskComposer.preferences.v1") ?? "{}")["proj-1"].agents.codex;
		expect(saved[preferenceField]).toBe(expectedModel ?? "");
	});

	it("overrides an explicitly configured project model when choosing the provider's model", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [
				{ id: "gpt-new", label: "GPT New", isDefault: true },
				{ id: "gpt-old", label: "GPT Old" },
			], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: { worker: { agent: "codex", agentConfig: { model: "gpt-old" } } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		expect(picker).toHaveTextContent("GPT Old");
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT New" }));
		expect(picker).toHaveTextContent("GPT New");
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body.model).toBe("gpt-new");
	});

	it("selects the first mode when the agent reports no preferred mode", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "mode", models: [{ id: "fast", label: "Fast" }, { id: "deep", label: "Deep" }], allowCustom: false } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });

		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		// The mode picker replaces the model picker once the catalog says it lists modes.
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Fast"));
		fireEvent.change(task(), { target: { value: "Use the first mode" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledOnce());
		expect(h.post.mock.calls[0][1].body).toHaveProperty("model", "fast");
	});

	describe("model login errors", () => {
		const expiredDetail = "claude-code model discovery: claude-code: model discovery: Anthropic rejected the credential: OAuth access token has expired. Re-authenticate to continue.";
		function claudeCatalog(extra: Record<string, unknown>) {
			return {
				agent: "claude-code",
				selectionMode: "catalog",
				models: [
					{ id: "sonnet", label: "Sonnet 5.5" },
					{ id: "opus", label: "Opus 5.5" },
				],
				allowCustom: true,
				stale: true,
				...extra,
			};
		}
		function serveClaude(catalog: () => Record<string, unknown>) {
			h.get.mockImplementation(async (path: string) => path.includes("/models")
				? { data: catalog() }
				: { data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		}

		afterEach(() => {
			useUiStore.setState({ settingsModal: null });
		});

		it("replaces the raw provider error with a login shortcut and an inline retry", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
			serveClaude(() => claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }));
			h.post.mockImplementation(async (path: string) => path === "/api/v1/agents/{agent}/models/refresh"
				? { data: claudeCatalog({ stale: false }) }
				: { data: {} });

			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);

			const notice = await screen.findByTestId("model-catalog-notice");
			expect(notice).toHaveTextContent("Claude Code isn't logged in on this computer, so its models couldn't load.");
			expect(screen.queryByText(expiredDetail)).not.toBeInTheDocument();
			await userEvent.click(screen.getByRole("button", { name: "Details" }));
			expect(screen.getByText(expiredDetail)).toBeInTheDocument();

			await userEvent.click(screen.getByRole("button", { name: "Log in" }));
			expect(useUiStore.getState().settingsModal).toEqual(expect.objectContaining({
				scope: "global", section: "harness", focusAgentId: "claude-code", harnessView: "local", startLogin: true,
			}));

			await userEvent.click(screen.getByRole("button", { name: "Retry" }));
			await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/agents/{agent}/models/refresh", expect.objectContaining({
				params: expect.objectContaining({ path: { agent: "claude-code" } }),
			})));
			await waitFor(() => expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument());
		});

		it("withholds the previous Claude pick until the replacement login has models", async () => {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			let catalog = claudeCatalog({ stale: false });
			serveClaude(() => catalog);
			render(<Wrap queryClient={client}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			const picker = () => screen.getByRole("button", { name: "Model" });
			await userEvent.click(await screen.findByRole("button", { name: "Model" }));
			await userEvent.click(await screen.findByText("Sonnet 5.5"));
			await waitForTaskReady();
			catalog = claudeCatalog({ refreshState: "queued" });
			await act(async () => { await invalidateAgentModelCatalogs(client, "claude-code"); });
			await waitFor(() => expect(startTask()).toBeDisabled());
			expect(picker()).not.toHaveTextContent("Sonnet");
			fireEvent.click(startTask());
			expect(h.post).not.toHaveBeenCalled();
			const reload = () => act(async () => { await client.invalidateQueries({ queryKey: ["agent-models", "claude-code"] }); });
			catalog = claudeCatalog({ refreshState: "error", refreshError: "offline", models: [] });
			await reload();
			expect(startTask()).toBeDisabled();
			catalog = claudeCatalog({ stale: false, models: [{ id: "opus", label: "Opus 5.6", isDefault: true }] });
			await reload();
			await waitFor(() => expect(picker()).toHaveTextContent("Opus 5.6"));
			await waitForTaskReady();
		});

		it.each(["renew", "replace", "logout", "removed", "missing"])("checks an external Claude change on focus and bounds reads: %s", async (change) => {
			vi.useFakeTimers();
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			const picker = () => screen.getByRole("button", { name: "Model" });
			const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
			let catalog = change === "missing"
				? claudeCatalog({ refreshState: "error", warning: "no credential could be resolved for this provider", models: [] })
				: claudeCatalog({ stale: false, inputFingerprint: "token-a", modelLoginRevision: "rev-a", modelAccountScope: "account-a" });
			serveClaude(() => catalog);
			h.post.mockResolvedValue({ data: { workerId: "worker" } });
			try {
				render(<Wrap queryClient={client}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
				await advance(20);
				fireEvent.change(task(), { target: { value: "test" } });
				if (change !== "missing") {
					fireEvent.pointerDown(picker(), { button: 0 });
					if (!screen.queryByRole("menu")) fireEvent.click(picker());
					await advance(20);
					fireEvent.click(screen.getByText("Sonnet 5.5"));
					await advance(20);
					expect(startTask()).toBeEnabled();
				} else expect(startTask()).toBeDisabled();
				expect(localModelReads()).toHaveLength(2);
				catalog = change === "logout" ? claudeCatalog({ models: [], warningCode: "auth_required", warning: "signed out" })
					: claudeCatalog({
						stale: false, inputFingerprint: "token-b", modelLoginRevision: "rev-b",
						modelAccountScope: change === "renew" || change === "removed" ? "account-a" : "account-b",
						...(change === "renew" ? {} : { models: [{ id: "opus", label: "Opus 5.6", isDefault: true }] }),
					});
				for (let i = 0; i < 3; i++) fireEvent.focus(window);
				await advance(20);
				expect(localModelReads()).toHaveLength(4);
				if (change === "logout" || change === "removed") {
					expect(startTask()).toBeDisabled();
					fireEvent.click(startTask());
					expect(delegated()).toHaveLength(0);
				} else {
					expect(picker()).toHaveTextContent(change === "renew" ? "Sonnet 5.5" : "Opus 5.6");
					fireEvent.click(startTask());
					await advance(20);
					expect(delegated()).toEqual([expect.objectContaining({ modelLoginRevision: "rev-b", model: change === "renew" ? "sonnet" : "opus" })]);
				}
				await advance(600_000);
				expect(localModelReads()).toHaveLength(4);
			} finally {
				vi.useRealTimers();
				client.clear();
			}
		});

		it("retains a Claude selection's revision at submission and refreshes once on a pre-focus rejection", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			let catalog = claudeCatalog({ stale: false, modelLoginRevision: "rev-a" });
			serveClaude(() => catalog);
			h.post.mockResolvedValue({ error: { code: "MODEL_LOGIN_CHANGED", message: "Claude login changed. Refresh models and select a model again." } });
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await userEvent.click(await screen.findByRole("button", { name: "Model" }));
			await userEvent.click(await screen.findByText("Sonnet 5.5"));
			await waitForTaskReady();
			catalog = claudeCatalog({ stale: false, modelLoginRevision: "rev-b", models: [{ id: "opus", label: "Opus 5.6" }] });
			fireEvent.click(startTask());
			await screen.findByText(/Claude login changed/);
			await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus 5.6"));
			expect(delegated()).toEqual([expect.objectContaining({ model: "sonnet", modelLoginRevision: "rev-a" })]);
			expect(localModelReads()).toHaveLength(4);
		});

		it.each(["proj-1", "__standalone__"])("pins the Local Claude revision through preparation, send and replay for %s", async (projectId) => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			h.get.mockImplementation(async (path: string) => path.includes("/models")
				? { data: claudeCatalog({ stale: false, modelLoginRevision: "selected" }) }
				: { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } });
			h.put.mockResolvedValue({});
			h.delete.mockResolvedValue({});
			h.post.mockImplementation(async (path: string) => path.endsWith("/prepare")
				? { data: { taskPreparation: "proj-1-7" } }
				: { data: { session: { id: "standalone-1" }, workerId: "proj-1-1" } });
			let task!: ReturnType<typeof useTaskLaunch>;
			function Launcher() { task = useTaskLaunch({ projectId }); return null; }
			render(<Wrap><Launcher /></Wrap>);
			await waitFor(() => expect(task.launchSnapshot().modelLoginRevision).toBe("selected"));
			if (projectId === "proj-1") {
				await waitFor(() => expect(h.put).toHaveBeenCalledWith("/api/v1/task-preparations/{token}/agent", expect.objectContaining({
					body: expect.objectContaining({ agent: "claude-code", modelLoginRevision: "selected" }),
				})));
			}
			const replay = task.launchSnapshot();
			await act(async () => { await task.launch("first"); });
			await act(async () => { await task.launch("retry", { replay }); });
			const path = projectId === "__standalone__" ? "/api/v1/sessions" : "/api/v1/orchestrators/delegate";
			const launches = h.post.mock.calls.filter(([route]) => route === path);
			expect(launches.map(([, request]) => request.body.modelLoginRevision)).toEqual(["selected", "selected"]);
		});

		it("ignores a late B catalog when readiness changes from A to B and back", async () => {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const login = (email: string) => {
				const agent = agentReadiness("claude-code", "Claude Code");
				h.agentCatalog = { agents: [{ ...agent, authentication: { ...agent.authentication, account: { email } } }] };
			};
			const a = claudeCatalog({ stale: false, modelLoginRevision: "rev-a" });
			const page = () => <Wrap queryClient={client}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>;
			login("a@example.invalid");
			serveClaude(() => a);
			const view = render(page());
			await waitFor(() => expect(localModelReads()).toHaveLength(2));
			const late = Promise.withResolvers<unknown>();
			h.get.mockImplementationOnce(() => late.promise);
			login("b@example.invalid");
			view.rerender(page());
			await waitFor(() => expect(localModelReads()).toHaveLength(3));
			await waitFor(() => expect(startTask()).toBeDisabled());
			login("a@example.invalid");
			view.rerender(page());
			await waitFor(() => expect(localModelReads()).toHaveLength(5));
			await act(async () => late.resolve({ data: claudeCatalog({ modelLoginRevision: "rev-b", models: [{ id: "b", label: "Only B" }] }) }));
			await waitForTaskReady();
			expect(client.getQueryData(["agent-models", "claude-code", ""])).toMatchObject({ modelLoginRevision: "rev-a" });
			expect(localModelReads()).toHaveLength(5);
		});

		it("keeps a verified Claude choice on expiry and resumes the open picker after a login switch", async () => {
			vi.useFakeTimers();
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			const picker = () => screen.getByRole("button", { name: "Model" });
			const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
			let switchedAt: number | undefined;
			serveClaude(() => {
				if (switchedAt === undefined) return claudeCatalog({ inputFingerprint: "A", warningCode: "auth_expired", refreshState: "error" });
				return Date.now() - switchedAt < 5_000
					? claudeCatalog({ refreshState: "queued", models: [], refreshRecommended: true })
					: claudeCatalog({ inputFingerprint: "B", models: [{ id: "opus", label: "Opus 5.6", isDefault: true }] });
			});
			try {
				render(<Wrap queryClient={client}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
				await advance(20);
				fireEvent.pointerDown(picker(), { button: 0 });
				if (!screen.queryByRole("menu")) fireEvent.click(picker());
				await advance(20);
				expect(screen.getByText("Sonnet 5.5")).toBeInTheDocument();
				expect(startTask()).toBeEnabled();
				switchedAt = Date.now();
				await act(async () => { await invalidateAgentModelCatalogs(client, "claude-code"); });
				await advance(20);
				expect(screen.queryByText("Sonnet 5.5")).toBeNull();
				expect(startTask()).toBeDisabled();
				await advance(5_000);
				expect(startTask()).toBeDisabled();
				await advance(1_000);
				expect(screen.getByRole("menuitem", { name: /Opus 5.6/ })).toBeEnabled();
				expect(startTask()).toBeEnabled();
				await advance(600_000);
				expect(localModelReads()).toHaveLength(8);
				expect(h.post).not.toHaveBeenCalled();
			} finally {
				cleanup();
				client.clear();
				vi.useRealTimers();
			}
		});

		it("does not replay a Claude launch across a login change while capability recovery waits", async () => {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			let catalog = claudeCatalog({ stale: false });
			serveClaude(() => catalog);
			const recovery = Promise.withResolvers<unknown>();
			h.post.mockImplementation(async (path: string) => path.endsWith("/models/refresh")
				? recovery.promise
				: { error: { code: "MODEL_CAPABILITIES_UNAVAILABLE", message: "Refresh required" } });
			render(<Wrap queryClient={client}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await userEvent.click(await screen.findByRole("button", { name: "Model" }));
			await userEvent.click(await screen.findByText("Sonnet 5.5"));
			await waitForTaskReady();
			fireEvent.click(startTask());
			await waitFor(() => expect(h.post.mock.calls.some(([path]) => path.endsWith("/models/refresh"))).toBe(true));
			catalog = claudeCatalog({ stale: false, models: [{ id: "opus", label: "Opus 5.6", isDefault: true }] });
			await act(async () => { await invalidateAgentModelCatalogs(client, "claude-code"); });
			await act(async () => recovery.resolve({ data: claudeCatalog({}) }));
			await screen.findByText(/couldn't confirm/i);
			expect(h.post.mock.calls.filter(([path]) => path.endsWith("/delegate"))).toHaveLength(1);
			expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus 5.6");
		});

		it("stays quiet about an expired login that Claude Code renews on its own", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "configured" })] };
			serveClaude(() => claudeCatalog({ warning: "the saved Claude Code login token expired", warningCode: "auth_expired" }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await waitFor(() => expect(h.get).toHaveBeenCalledWith(expect.stringContaining("/models"), expect.anything()));
			// The catalog has rendered once its models are listed; only then is
			// the absence of the notice meaningful.
			await userEvent.click(await screen.findByRole("button", { name: "Model" }));
			expect(await screen.findByText("Sonnet 5.5")).toBeInTheDocument();
			expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument();
			expect(screen.queryByText("the saved Claude Code login token expired")).not.toBeInTheDocument();
		});

		// A remote host may run an older daemon that still refuses the spawn for a
		// stale catalog, so it keeps the notice and its Log in shortcut.
		it("keeps the expired-login notice for a remote host", async () => {
			const claude = agentReadiness("claude-code", "Claude Code", { authentication: "configured" });
			h.agentCatalog = { agents: [claude] };
			h.remoteGet.mockImplementation(async (path: string) => {
				if (path.includes("/models")) return { data: claudeCatalog({ warning: "the saved Claude Code login token expired", warningCode: "auth_expired" }) };
				if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: [] } };
				return { data: { status: "ok", project: { id: "project-a", config: { worker: { agent: "claude-code" } } } } };
			});
			h.remotePost.mockImplementation(async (path: string) => path === "/api/v1/agents/readiness/ensure"
				? { data: { agents: [claude] } }
				: { data: {} });
			render(<Wrap><TaskComposer hostId="box-a" projectId="project-a" onCreated={vi.fn()} /></Wrap>);
			const notice = await screen.findByTestId("model-catalog-notice");
			// The host's login only expired, so say that rather than "not logged in
			// on this computer".
			expect(notice).toHaveTextContent("Claude Code's saved login has expired.");
			expect(notice).not.toHaveTextContent("isn't logged in on this computer");
			expect(screen.getByRole("button", { name: "Log in again" })).toBeInTheDocument();
		});

		it("recognizes a login error from a daemon that predates warning codes", async () => {
			serveClaude(() => claudeCatalog({ warning: expiredDetail }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			expect(await screen.findByTestId("model-catalog-notice")).toBeInTheDocument();
			expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
		});

		it("keeps other model warnings as plain text", async () => {
			serveClaude(() => claudeCatalog({ warning: "provider temporarily unavailable" }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			expect(await screen.findByText("provider temporarily unavailable")).toBeInTheDocument();
			expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument();
		});

		// A cloud task runs with the cloud credential and the control plane's
		// catalog, so this computer's login never reads as a problem.
		it("keeps a cloud project startable without consulting the local login", async () => {
			h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
			h.get.mockImplementation(async () => ({ data: claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }) }));
			h.cloudCreateSession.mockResolvedValue({ session: { id: "session-1" } });
			const onCreated = vi.fn();
			render(<Wrap><TaskComposer projectId="cloud-1" onCreated={onCreated} /></Wrap>);

			await screen.findByRole("textbox", { name: "Task" });
			expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument();
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
			fireEvent.change(task(), { target: { value: "Do the work" } });
			await waitForTaskReady();
			fireEvent.click(startTask());
			await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		});

		it("shows no local-login notice on a cloud project whose agent is connected for cloud", async () => {
			h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: { worker: { agent: "claude-code" } } });
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
			h.get.mockImplementation(async () => ({ data: claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }) }));
			h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "sonnet", displayName: "Sonnet", default: true }]));
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			queryClient.setQueryData(connectionsKey(), [
				{ id: "c-1", provider: "claude-code", label: "default", validationState: "valid", config: { credentialType: "oauth" } },
			]);
			render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
			await screen.findByRole("textbox", { name: "Task" });
			await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
			expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument();
			expect(h.get.mock.calls.filter(([path]) => String(path).includes("/models"))).toEqual([]);
		});

		it("re-reads the catalog by itself once the agent reads as logged in", async () => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
			let loggedIn = false;
			serveClaude(() => loggedIn ? claudeCatalog({ stale: false }) : claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }));
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await screen.findByTestId("model-catalog-notice");

			loggedIn = true;
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "authorized" })] };
			view.rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await waitFor(() => expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument());
		});

		it("re-reads the catalog when the window regains focus while a login error shows", async () => {
			let loggedIn = false;
			serveClaude(() => loggedIn ? claudeCatalog({ stale: false }) : claudeCatalog({ warning: expiredDetail, warningCode: "auth_required" }));
			render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
			await screen.findByTestId("model-catalog-notice");
			loggedIn = true;
			act(() => { window.dispatchEvent(new Event("focus")); });
			await waitFor(() => expect(screen.queryByTestId("model-catalog-notice")).not.toBeInTheDocument());
		});
	});
});

describe("TaskComposer Cloud model catalog", () => {
	it("lists the release catalog without a live worker and opens Claude Code on the model it marks as the default", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-sonnet-test", displayName: "Sonnet", default: true },
			{ id: "claude-opus-test", displayName: "Opus", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledWith("org-1", "claude-code", { signal: expect.any(AbortSignal) }));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Opus" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Use project or agent default" })).toBeInTheDocument();
		expect(screen.getByText("Models for Claude Code 2.1.287")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		// With nothing remembered, run or configured, Claude Code opens on the catalog's default,
		// as a local task opens on its catalog's, and as the session's Chat names it.
		await waitFor(() => expect(picker).toHaveTextContent("Sonnet"));
		fireEvent.change(task(), { target: { value: "Use the default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ model: "claude-sonnet-test" });
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("reasoningEffort");
		expect(localModelReads()).toEqual([]);
	});

	describe("with a default Cloud applies itself", () => {
		const listed = [
			{ id: "sonnet", displayName: "Sonnet", description: "Sonnet 5.6 · Everyday tasks", default: true, efforts: ["low", "medium", "high"] },
			{ id: "opus", displayName: "Opus", description: "Opus 5.6 · Complex work", default: false, efforts: ["low", "medium", "high"] },
		];

		async function open(agentConfig: Record<string, string> = {}, applied = true, projectId = "cloud-1") {
			const queryClient = cloudFixture("claude-code", agentConfig);
			h.cloudListUserAgentModels.mockResolvedValue({ ...releaseCatalog(listed), ...(applied ? { newSessionDefault: { model: "opus", reasoningEffort: "high" } } : {}) });
			render(<Wrap queryClient={queryClient}><TaskComposer projectId={projectId} onCreated={vi.fn()} /></Wrap>);
			return screen.findByRole("button", { name: "Model" });
		}

		async function sent() {
			fireEvent.change(task(), { target: { value: "A cloud task" } });
			fireEvent.click(startTask());
			await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
			const { model, reasoningEffort } = h.cloudCreateSession.mock.calls[0][1];
			return { model, reasoningEffort };
		}

		it("shows it and leaves it to Cloud when nobody chose", async () => {
			const model = await open();
			await waitFor(() => expect(model).toHaveTextContent("Opus 5.6"));
			expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
			expect(await sent()).toEqual({ model: undefined, reasoningEffort: undefined });
		});

		it("shows and sends what it did before to a control plane that applies none", async () => {
			const model = await open({}, false);
			await waitFor(() => expect(model).toHaveTextContent("Sonnet 5.6"));
			expect(await sent()).toEqual({ model: "sonnet", reasoningEffort: "medium" });
		});

		it.each([["Sonnet 5.6", "sonnet", "Medium"], ["Opus 5.6", "opus", "High"]])("sends a picked %s at the effort shown", async (name, id, effort) => {
			const model = await open();
			await userEvent.click(model);
			await userEvent.click(await screen.findByRole("menuitem", { name }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent(effort));
			expect(await sent()).toEqual({ model: id, reasoningEffort: effort.toLowerCase() });
		});

		it.each(["Low", "Medium", "High"])("sends %s picked alone", async (level) => {
			const model = await open();
			await waitFor(() => expect(model).toHaveTextContent("Opus 5.6"));
			await userEvent.click(screen.getByRole("button", { name: "Effort" }));
			await userEvent.click(screen.getByRole("menuitemradio", { name: level }));
			expect(await sent()).toEqual({ model: undefined, reasoningEffort: level.toLowerCase() });
		});

		it.each(["Medium", "High"])("sends %s picked for it, and opens on that model and effort again", async (level) => {
			const model = await open();
			await userEvent.click(model);
			await userEvent.click(await screen.findByRole("menuitem", { name: "Opus 5.6" }));
			await userEvent.click(screen.getByRole("button", { name: "Effort" }));
			await userEvent.click(screen.getByRole("menuitemradio", { name: level }));
			expect(await sent()).toEqual({ model: "opus", reasoningEffort: level.toLowerCase() });
			cleanup();
			h.cloudCreateSession.mockClear();
			await open();
			await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent(level));
			expect(await sent()).toEqual({ model: "opus", reasoningEffort: level.toLowerCase() });
		});

		it("gives way to the project's model", async () => {
			const model = await open({ model: "sonnet", effort: "low" });
			await waitFor(() => expect(model).toHaveTextContent("Sonnet 5.6"));
			expect(await sent()).toEqual({ model: "sonnet", reasoningEffort: "low" });
		});

		it.each(["proj-1", "__standalone__"])("leaves a local task's request in %s as it was", async (projectId) => {
			h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
			h.get.mockImplementation(async (path: string) => path.includes("/models")
				? { data: { agent: "claude-code", selectionMode: "catalog", allowCustom: false, models: [
					{ id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
					{ id: "claude-opus-5-6", label: "Claude Opus 5.6", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
				] } }
				: { data: { status: "ok", project: { agent: "claude-code", config: {} } } });
			h.post.mockResolvedValue({ data: { workerId: "worker-1", session: { id: "session-1" } } });
			const model = await open({}, true, projectId);
			await waitFor(() => expect(model).toHaveTextContent("Sonnet 5.6"));
			expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Medium");
			fireEvent.change(task(), { target: { value: "A local task" } });
			await waitForTaskReady();
			h.post.mockClear();
			fireEvent.click(startTask());
			await waitFor(() => expect(h.post).toHaveBeenCalled());
			const request = { clientRequestId: expect.any(String), model: "claude-sonnet-5-6" };
			expect(h.post.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([projectId === "proj-1"
				? ["/api/v1/orchestrators/delegate", { ...request, projectId, brief: "A local task", agent: "claude-code" }]
				: ["/api/v1/sessions", { ...request, kind: "worker", harness: "claude-code", prompt: "A local task", displayName: "A local task", effort: "medium" }]]);
		});
	});

	it("names Claude's aliases by the models Cloud's catalog describes, as the Cloud chat does", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: true },
			{ id: "sonnet", displayName: "Sonnet", description: "Sonnet 4.6 · Best for everyday tasks", default: false },
			{ id: "haiku", displayName: "Haiku", description: "Haiku 4.5 · Fastest for quick answers", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus 5.5"));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Sonnet 4.6" })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Haiku 4.5" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Haiku" })).not.toBeInTheDocument();
	});

	it("updates an open Cloud Cursor menu after a worker returned only Auto", async () => {
		vi.useFakeTimers();
		const client = cloudFixture("cursor");
		const auto = { id: "auto", displayName: "Auto", default: true };
		h.cloudListUserAgentModels.mockResolvedValueOnce(accountCatalog([auto]))
			.mockResolvedValue(accountCatalog([auto, { id: "nova", displayName: "Nova" }]));
		const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
		try {
			render(<Wrap queryClient={client}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
			await advance(20);
			const button = screen.getByRole("button", { name: "Model" });
			fireEvent.pointerDown(button, { button: 0 });
			if (!screen.queryByRole("menu")) fireEvent.click(button);
			await advance(20);
			expect(screen.getByRole("menuitem", { name: "Auto" })).toBeEnabled();
			expect(startTask()).toBeEnabled();
			await advance(15_000);
			expect(screen.getByRole("menuitem", { name: "Nova" })).toBeEnabled();
			await advance(600_000);
			expect(h.cloudListUserAgentModels).toHaveBeenCalledTimes(2);
		} finally {
			cleanup();
			client.clear();
			vi.useRealTimers();
		}
	});

	it("opens a Claude Cloud task on the catalog's default, not the Opus row that sorts first", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-opus-5", displayName: "Claude Opus 5", default: false },
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: true },
			{ id: "sonnet", displayName: "Sonnet", description: "Sonnet 4.6 · Best for everyday tasks", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus 5.5"));
		fireEvent.change(task(), { target: { value: "Use the default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ model: "opus" });
	});

	it("opens a Claude Cloud task on the alias a placeholder default stands for", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "default", displayName: "Default (recommended)", description: "Opus 5.5 · Most capable for complex work", default: true },
			{ id: "claude-opus-5-5", displayName: "Claude Opus 5.5", default: false },
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus 5.5"));
		fireEvent.change(task(), { target: { value: "Use the default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		// The alias keeps following the model Cloud's agent names as its default.
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ model: "opus" });
	});

	it("opens a Claude Cloud task on the newest Opus its catalog names when it marks no default", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-opus-5", displayName: "Claude Opus 5", default: false },
			{ id: "opus", displayName: "Opus", description: "Opus 5.5 · Most capable for complex work", default: false },
			{ id: "sonnet", displayName: "Sonnet", description: "Sonnet 4.6 · Best for everyday tasks", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus 5.5"));
		fireEvent.change(task(), { target: { value: "Use the newest Opus" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ model: "opus" });
	});

	it("opens a Cloud task on the model its agent's newest Cloud session ran", async () => {
		const queryClient = cloudFixture("claude-code");
		queryClient.setQueryData(["cloud-sessions", h.cloudBaseUrl, h.cloudOrgId], [
			{ id: "s-old", harness: "claude-code", model: "claude-opus-test", createdAt: "2026-01-01T00:00:00Z" },
			{ id: "s-new", harness: "claude-code", model: "claude-sonnet-test", createdAt: "2026-02-01T00:00:00Z" },
			{ id: "s-codex", harness: "codex", model: "gpt-5", createdAt: "2026-03-01T00:00:00Z" },
		]);
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-sonnet-test", displayName: "Sonnet", default: true },
			{ id: "claude-opus-test", displayName: "Opus", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Sonnet"));
	});

	it("leaves models switched off in Settings out of the Cloud catalog", async () => {
		const queryClient = cloudFixture("claude-code");
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "tui", chatHarnesses: [], harnessDefaults: { "claude-code": { disabledModels: ["claude-sonnet-test"] } } } }
			: { data: { status: "ok", project: { config: {} } } });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-sonnet-test", displayName: "Sonnet", default: true },
			{ id: "claude-opus-test", displayName: "Opus", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Opus" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Sonnet" })).not.toBeInTheDocument();
	});

	it("matches the Cloud catalog to Settings by its own ids, as a Cloud chat does", async () => {
		const queryClient = cloudFixture("claude-code");
		// This computer's Haiku 5.5 is switched off, which is not Cloud's "haiku" (Haiku 4.5).
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "tui", chatHarnesses: [], harnessDefaults: { "claude-code": { disabledModels: ["claude-haiku-5-5"] } } } }
			: { data: { status: "ok", project: { config: {} } } });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "claude-sonnet-test", displayName: "Sonnet", default: true },
			{ id: "haiku", displayName: "Haiku 4.5", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		expect(await screen.findByRole("menuitem", { name: "Haiku 4.5" })).toBeInTheDocument();
	});

	it("says when Cloud workers verified the catalog and sends the chosen model and effort", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue({ source: "worker", cliVersion: "0.130.0", models: [
			{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] },
		] });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("GPT-5.6 Sol");
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		expect(screen.getByText("Verified on your Cloud workers")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		fireEvent.change(task(), { target: { value: "Use the verified model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "gpt-5.6-sol", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
		expect(screen.queryByText(/may not run/)).not.toBeInTheDocument();
	});

	it("shows Grok's Auto as a model of its own beside the project's default", async () => {
		h.cloudChatHarnesses = [...h.cloudChatHarnesses, "grok"];
		const queryClient = cloudFixture("grok", { model: "grok-4.6" });
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([
			{ id: "default", displayName: "Auto", default: false }, { id: "grok-4.6", displayName: "Grok 4.6", default: true },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Grok 4.6"));
		const pick = async (name: string, shown = name) => {
			await userEvent.click(screen.getByRole("button", { name: "Model" }));
			await userEvent.click(await screen.findByRole("menuitem", { name }));
			await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent(shown));
		};
		const start = async (brief: string) => {
			h.cloudCreateSession.mockClear();
			fireEvent.change(task(), { target: { value: brief } });
			fireEvent.click(startTask());
			await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledOnce());
			return h.cloudCreateSession.mock.calls[0][1];
		};
		await pick("Auto");
		expect(await start("Run on Auto")).toMatchObject({ harness: "grok", model: "default" });
		await pick("Use project or agent default", "Project or agent default");
		expect(await start("Run on the pin")).not.toHaveProperty("model");
	});

	it("never lists this computer's models beside Cloud's", async () => {
		const queryClient = cloudFixture("codex");
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-6-luna", label: "GPT-6 Luna", isDefault: true }], allowCustom: true } }
			: { data: { status: "ok", project: { config: {} } } });
		let finishCatalog!: (catalog: ReturnType<typeof releaseCatalog>) => void;
		h.cloudListUserAgentModels.mockReturnValue(new Promise((resolve) => { finishCatalog = resolve; }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		// Usable on the default while Cloud answers.
		expect(picker).toBeEnabled();
		expect(picker).toHaveTextContent("Project or agent default");
		act(() => finishCatalog(releaseCatalog([{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] }], "0.130.0")));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "GPT-5.6 Sol" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "GPT-6 Luna" })).not.toBeInTheDocument();
		expect(screen.getByText("Models for Codex 0.130.0")).toBeInTheDocument();
		expect(localModelReads()).toEqual([]);
	});

	it("never sends a Local Claude login revision or refreshes Local on Cloud focus", async () => {
		const client = cloudFixture("claude-code");
		client.setQueryData(["agent-models", "claude-code", ""], { modelLoginRevision: "local", models: [] });
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([{ id: "sonnet", displayName: "Connected Sonnet" }]));
		render(<Wrap queryClient={client}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Connected Sonnet");
		fireEvent.focus(window);
		fireEvent.change(task(), { target: { value: "test" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledOnce());
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("modelLoginRevision");
		expect(localModelReads()).toHaveLength(0);
	});

	it("keeps OpenCode's credential-scoped discovery when Cloud has no catalog for it", async () => {
		const queryClient = cloudFixture("opencode", {}, [
			{ id: "o", provider: "opencode", label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: { credentialType: "anthropic_api_key" } },
		]);
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		h.get.mockResolvedValue({ data: { agent: "opencode", selectionMode: "catalog", models: [{ id: "anthropic/sonnet", label: "Connected Sonnet", isDefault: true }], allowCustom: true } });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Connected Sonnet");
		expect(h.cloudListUserAgentModels).toHaveBeenCalledWith("org-1", "opencode", { signal: expect.any(AbortSignal) });
		expect(h.get).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", expect.objectContaining({ params: expect.objectContaining({ query: { projectId: "@cred:anthropic_api_key" } }) }));
		// Only the credential's own catalog, never this device's.
		expect(localModelReads().every(([, init]) => init.params.query.projectId === "@cred:anthropic_api_key")).toBe(true);
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		expect(screen.getByText("From your connected provider's model list")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByText(/Orchestrator Cloud has no model list/)).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Use the connected provider" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "anthropic/sonnet" }), { idempotencyKey: expect.any(String) }));
	});

	it.each([
		{ agent: "cursor", config: {} },
		{ agent: "opencode", config: {} },
	])("offers the default and any model ID when Cloud has no $agent catalog", async ({ agent, config }) => {
		const queryClient = cloudFixture(agent, {}, [{ id: "c", provider: agent, label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config }]);
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/Orchestrator Cloud has no model list for/);
		const picker = screen.getByRole("button", { name: "Model" });
		expect(picker).toBeEnabled();
		expect(picker).toHaveTextContent("Project or agent default");
		await enterCloudModel("explicit-cloud-model");
		fireEvent.change(task(), { target: { value: "Run the explicit model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "explicit-cloud-model" }), { idempotencyKey: expect.any(String) }));
		expect(localModelReads()).toEqual([]);
	});

	it.each([404, 501])("lists this computer's models as unverified suggestions for an older control plane (%s)", async (status) => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("Old server", { status }));
		h.get.mockResolvedValue({ data: { agent: "codex", selectionMode: "catalog", models: [{ id: "legacy-model", label: "Legacy model", isDefault: true }], allowCustom: true } });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/This Orchestrator Cloud server can't list its models/);
		await chooseCloudModel("Legacy model");
	});

	it.each(["codex", "claude-code"])("does not start an older control plane's %s task on a suggestion", async (agent) => {
		const queryClient = cloudFixture(agent);
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("404 page not found", { status: 404 }));
		h.get.mockResolvedValue({ data: { agent, selectionMode: "catalog", models: [{ id: "desktop-opus", label: "Desktop Opus", isDefault: true }], allowCustom: true } });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/This Orchestrator Cloud server can't list its models/);
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		expect(await screen.findByRole("menuitem", { name: "Desktop Opus" })).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Project or agent default");
		fireEvent.change(task(), { target: { value: "Use native default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("model");
	});

	it.each([{ status: 404, code: "not_found" }, { status: 501, code: "not_implemented" }])("does not take a handler's $code for an older control plane", async ({ status, code }) => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("Handler error", { status, code }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/Couldn't load Orchestrator Cloud's models for Codex/);
		expect(localModelReads()).toEqual([]);
	});

	it.each([
		{ status: 502, code: "BAD_GATEWAY" },
		{ status: 504, code: "WORKER_TIMEOUT" },
		{ status: 429, code: "TOO_MANY_REQUESTS" },
	])("keeps the default and manual entry when the catalog fails with $status", async ({ status, code }) => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("Unavailable", { status, code }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/Couldn't load Orchestrator Cloud's models for Codex/);
		const picker = screen.getByRole("button", { name: "Model" });
		expect(picker).toBeEnabled();
		expect(picker).toHaveTextContent("Project or agent default");
		await enterCloudModel("explicit-worker-model");
		fireEvent.change(task(), { target: { value: "Run explicit choice" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "explicit-worker-model" }), { idempotencyKey: expect.any(String) }));
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Use project or agent default" }));
		fireEvent.change(task(), { target: { value: "Run native default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledTimes(2));
		expect(h.cloudCreateSession.mock.calls[1]?.[1]).not.toHaveProperty("model");
		expect(h.cloudCreateSession.mock.calls[1]?.[1]).not.toHaveProperty("reasoningEffort");
		expect(localModelReads()).toEqual([]);
	});

	it("drops an effort the newly chosen listed model does not take", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "sonnet", displayName: "Sonnet", default: false, efforts: ["low", "medium", "high"] },
			{ id: "haiku", displayName: "Haiku", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Sonnet");
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Low" }));
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Haiku" }));
		fireEvent.change(task(), { target: { value: "Use Haiku" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "haiku" }), { idempotencyKey: expect.any(String) }));
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("reasoningEffort");
	});

	it("keeps a configured model the release list does not name, without a false alarm, while Cloud learns the account's list", async () => {
		const queryClient = cloudFixture("codex", { model: "configured-model", effort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] },
		], "0.130.0"));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("configured-model"));
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		// The release list is every account's; the account may run more, so nothing is flagged.
		expect(screen.queryByText(/won't run|may not run|isn't available/)).not.toBeInTheDocument();
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.6 Sol" }));
		// Still listed, so it can be chosen again.
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: "configured-model" }));
		fireEvent.change(task(), { target: { value: "Use the configured model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "configured-model", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
	});

	it("never picks a project model the account's own list lacks, and says so", async () => {
		const queryClient = cloudFixture("codex", { model: "configured-model", effort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([
			{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] },
		], "0.130.0"));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText("This project's model, configured-model, isn't available to your Codex account in the cloud, so its tasks use the default. Change it in Project settings.");
		const picker = screen.getByRole("button", { name: "Model" });
		expect(picker).not.toHaveTextContent("configured-model");
		await userEvent.click(picker);
		expect(screen.queryByRole("menuitem", { name: "configured-model" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Run on what the account has" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		// No model is sent: the project's would fail, so the task runs the default.
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("model");
	});

	it("offers no retry for a model the account's own list lacks, and does for a list that failed to load", async () => {
		function Notice() {
			const launch = useTaskLaunch({ projectId: "cloud-1" });
			return <p data-testid="notice" data-retries={String(launch.modelWarningRetries)}>{typeof launch.modelWarning === "string" ? launch.modelWarning : ""}</p>;
		}
		const queryClient = cloudFixture("codex", { model: "configured-model", effort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([
			{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] },
		], "0.130.0"));
		const view = render(<Wrap queryClient={queryClient}><Notice /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("notice")).toHaveTextContent("isn't available to your Codex account in the cloud"));
		// Reading the list again cannot make the model available.
		expect(screen.getByTestId("notice")).toHaveAttribute("data-retries", "false");
		view.unmount();

		const failing = cloudFixture("codex");
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("Unavailable", { status: 502, code: "BAD_GATEWAY" }));
		render(<Wrap queryClient={failing}><Notice /></Wrap>);
		await waitFor(() => expect(screen.getByTestId("notice")).toHaveTextContent(/Couldn't load Orchestrator Cloud's models for Codex/));
		expect(screen.getByTestId("notice")).toHaveAttribute("data-retries", "true");
	});

	it("says a model the account's own list lacks won't run when it is chosen anyway", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValueOnce(releaseCatalog([{ id: "chosen", displayName: "Chosen", default: false }]))
			.mockResolvedValue(accountCatalog([{ id: "other", displayName: "Other", default: true }]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Chosen" }));
		// The account's own list arrives and lacks it: an explicit pick stays, with a clear warning.
		await act(() => queryClient.invalidateQueries({ queryKey: ["cloud-agent-models"] }));
		expect(await screen.findByText("chosen isn't available to your Codex account in the cloud, so it won't run. Pick another model.")).toBeInTheDocument();
		// Cloud refuses it, so the task cannot be sent on it; another model can.
		fireEvent.change(task(), { target: { value: "Run on the chosen model" } });
		expect(startTask()).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Other" }));
		expect(startTask()).toBeEnabled();
	});

	it("preserves a configured model and effort when Cloud has no catalog", async () => {
		const queryClient = cloudFixture("codex", { model: "configured-model", effort: "high" });
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/Orchestrator Cloud has no model list for Codex/);
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("configured-model");
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		fireEvent.change(task(), { target: { value: "Use configured choices" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "configured-model", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
	});

	it("retains an explicit model and effort through a failed refetch and a changed catalog", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValueOnce(releaseCatalog([{ id: "chosen", displayName: "Chosen", default: false, efforts: ["high"] }]))
			.mockRejectedValueOnce(new CloudCpError("Timeout", { status: 504, code: "WORKER_TIMEOUT" }))
			.mockResolvedValue(releaseCatalog([{ id: "other", displayName: "Other", default: true }]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Chosen" }));
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		await act(() => queryClient.invalidateQueries({ queryKey: ["cloud-agent-models"] }));
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Chosen");
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		expect(screen.queryByText(/Couldn't load/)).not.toBeInTheDocument();
		await act(() => queryClient.invalidateQueries({ queryKey: ["cloud-agent-models"] }));
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("chosen");
		// Still the release list: no account list says it won't run.
		expect(screen.queryByText(/won't run|may not run/)).not.toBeInTheDocument();
		fireEvent.change(task(), { target: { value: "Retain my choices" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "chosen", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
	});

	it("waits for Cloud's catalog before starting, so the effort matches the model", async () => {
		const queryClient = cloudFixture("claude-code", { model: "haiku", effort: "high" });
		let finishCatalog!: (value: ReturnType<typeof releaseCatalog>) => void;
		h.cloudListUserAgentModels.mockReturnValue(new Promise((resolve) => { finishCatalog = resolve; }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		fireEvent.change(task(), { target: { value: "Use Haiku" } });
		expect(startTask()).toBeDisabled();
		await act(async () => finishCatalog(releaseCatalog([{ id: "haiku", displayName: "Haiku", default: false }])));
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "haiku" }), { idempotencyKey: expect.any(String) }));
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("reasoningEffort");
	});

	it("drops another model's effort when the default is chosen", async () => {
		const queryClient = cloudFixture("claude-code");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "opus", displayName: "Opus", default: false, efforts: ["low", "high", "max"] },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Opus");
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Max" }));
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Use project or agent default" }));
		fireEvent.change(task(), { target: { value: "Use the default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("model");
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("reasoningEffort");
	});

	it("does not carry a model picked for a local project into a Cloud project", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" })] };
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "text", allowCustom: true, models: [
				{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
				{ id: "gpt-5.5", label: "GPT-5.5" },
			] } }
			: { data: { status: "ok", project: { config: {} } } });
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		// This computer's model is not what the Cloud task starts on.
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).not.toHaveTextContent("GPT-5.5"));
		fireEvent.change(task(), { target: { value: "A cloud task" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("model");
	});

	it("keeps Scratchpad's choices when the composer leaves a Cloud project", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex", { usageCount: 3, lastUsedAt: "2026-09-20T12:00:00Z" })] };
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "text", allowCustom: true, models: [
				{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
				{ id: "gpt-5.5", label: "GPT-5.5" },
			] } }
			: { data: { status: "ok", project: { config: {} } } });
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
	});

	it("reads Cloud's list again when Cloud refuses the model, and shows Cloud's reason", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true },
			{ id: "stale-model", displayName: "Stale Model" },
		], "0.165.0"));
		const reason = "stale-model isn't available to your Codex account on Cloud. Pick another model, or leave it unset to use the default.";
		h.cloudCreateSession.mockRejectedValue(new CloudCpError(reason, { status: 422, code: "MODEL_UNAVAILABLE" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Stale Model");
		const reads = h.cloudListUserAgentModels.mock.calls.length;
		fireEvent.change(task(), { target: { value: "Run on a stale pick" } });
		fireEvent.click(startTask());
		expect(await screen.findByText(reason)).toBeInTheDocument();
		// The list the picker showed was older than Cloud's: it is read again.
		await waitFor(() => expect(h.cloudListUserAgentModels.mock.calls.length).toBeGreaterThan(reads));
	});

	it("offers an owner the trial when the free hour is used, without opening Settings", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudCanManageBilling = true;
		queryClient.setQueryData(["cloud-billing", "org-1"], {
			enabled: true, exempt: false, plan: "free", entitled: false,
			plans: [{ name: "starter", id: "price_1", unitAmount: 2000, currency: "usd", interval: "month", trialDays: 7 }],
		});
		const message = "Your free hour in Orchestrator Cloud is used. Start a 7-day trial to keep going.";
		h.cloudCreateSession.mockRejectedValue(new CloudCpError(message, { status: 402, code: "FREE_CLOUD_USED" }));
		h.cloudCreateBillingCheckout.mockReset().mockResolvedValue({ url: "https://checkout.stripe.test/cs_task" });
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		useUiStore.setState({ settingsModal: null });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Refactor the billing module" } });
		fireEvent.click(startTask());
		expect(await screen.findByText(message)).toBeInTheDocument();
		expect(useUiStore.getState().settingsModal).toBeNull();
		// A double click opens one Checkout.
		fireEvent.click(screen.getByRole("button", { name: "Start 7-day trial" }));
		fireEvent.click(screen.getByRole("button", { name: "Start 7-day trial" }));
		await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://checkout.stripe.test/cs_task"));
		expect(h.cloudCreateBillingCheckout).toHaveBeenCalledTimes(1);
		expect(h.cloudCreateBillingCheckout).toHaveBeenCalledWith("org-1", "starter");
		openExternal.mockRestore();
	});

	it("follows the org's billing when it is read again: no trial left offers the plans", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudCanManageBilling = true;
		const billing = (trialDays?: number) => ({
			enabled: true, exempt: false, plan: "free", entitled: false,
			plans: [{ name: "starter", id: "price_1", unitAmount: 2000, currency: "usd", interval: "month", ...(trialDays ? { trialDays } : {}) }],
		});
		queryClient.setQueryData(["cloud-billing", "org-1"], billing(7));
		h.cloudCreateSession.mockRejectedValue(new CloudCpError("Your free hour in Orchestrator Cloud is used. Start a 7-day trial to keep going.", { status: 402, code: "FREE_CLOUD_USED" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Refactor the billing module" } });
		fireEvent.click(startTask());
		expect(await screen.findByRole("button", { name: "Start 7-day trial" })).toBeInTheDocument();
		act(() => queryClient.setQueryData(["cloud-billing", "org-1"], billing()));
		expect(await screen.findByRole("button", { name: "Choose a plan" })).toBeInTheDocument();
	});

	it("tells a member who can start the trial when the free hour is used", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudCanManageBilling = false;
		h.cloudCreateSession.mockRejectedValue(new CloudCpError("Your free hour in Orchestrator Cloud is used. Start a 7-day trial to keep going.", { status: 402, code: "FREE_CLOUD_USED" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Refactor the billing module" } });
		fireEvent.click(startTask());
		expect(await screen.findByText("Your free hour in Orchestrator Cloud is used. Ask an owner or admin of your organization to start a trial.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Start 7-day trial" })).not.toBeInTheDocument();
		h.cloudCanManageBilling = true;
	});

	it("starts a local project's task on its own model after a Cloud project, not on the last local project's (B1)", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		localProjects({ "proj-a": "gpt-5.5", "proj-b": "gpt-b" }, { codex: [
			{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
			{ id: "gpt-5.5", label: "GPT-5.5" },
			{ id: "gpt-b", label: "GPT-B" },
		] });
		// B is visited first, so its project is cached when the composer comes back to it.
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-b" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-B"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).not.toHaveTextContent("GPT-5.5"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-b" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-B"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Run on B's model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		// B's own project model applies, as on main: nothing is sent for it.
		expect(delegated()[0]).toMatchObject({ projectId: "proj-b", agent: "codex" });
		expect(delegated()[0]).not.toHaveProperty("model");
	});

	it("starts a Cloud project's task on its own model after a local project, not on the last Cloud project's (B2)", async () => {
		const queryClient = cloudFixture("codex", { model: "c1-model" });
		h.cloudProjects.push({ id: "cloud-2", displayName: "Cloud 2", repositoryUrl: "https://example.com/repo-2", defaultBranch: "main", config: { worker: { agent: "codex", agentConfig: { model: "c2-model" } } } });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true },
			{ id: "c1-model", displayName: "C1 Model" },
			{ id: "c2-model", displayName: "C2 Model" },
		], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		localProjects({}, { codex: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }] });
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("C1 Model"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-local" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-6-Astra"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-2" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("C2 Model"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Run on C2's model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-2", model: "c2-model" });
	});

	it("does not send a model picked for one agent with the agent picked in a Cloud project (B3)", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex"), agentReadiness("claude-code", "Claude Code")] };
		localProjects({}, {
			codex: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }, { id: "gpt-5.5", label: "GPT-5.5" }],
			"claude-code": [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true }, { id: "claude-sonnet-5-5", label: "Sonnet 5.5" }],
		});
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(screen.getByTestId("agent-field"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus 5.5"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Run on Claude" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(delegated()[0].agent).toBe("claude-code");
		expect(delegated()[0].model).not.toBe("gpt-5.5");
	});

	it("never sends an explicit pick made in one local project for another after a Cloud project", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		localProjects({ "proj-b": "gpt-b" }, { codex: [
			{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
			{ id: "gpt-5.5", label: "GPT-5.5" },
			{ id: "gpt-b", label: "GPT-B" },
		] });
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-b" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-B"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Run on B's model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(delegated()[0]).toMatchObject({ projectId: "proj-b" });
		expect(delegated()[0]).not.toHaveProperty("model");
	});

	it("does not hand a pick remembered for an agent in one local project to another after a Cloud project", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex"), agentReadiness("claude-code", "Claude Code")] };
		localProjects({ "proj-b": "gpt-b" }, {
			codex: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }, { id: "gpt-5.5", label: "GPT-5.5" }, { id: "gpt-b", label: "GPT-B" }],
			"claude-code": [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true }],
		});
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		// Switching agents and back remembers GPT-5.5 as project A's Codex pick.
		fireEvent.click(screen.getByTestId("agent-field"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		fireEvent.click(screen.getByTestId("agent-field"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-b" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-B"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Run on B's model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(delegated()[0]).toMatchObject({ projectId: "proj-b", agent: "codex" });
		expect(delegated()[0]).not.toHaveProperty("model");
	});

	it("brings a project's remembered agent picks back with it after a Cloud project", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex"), agentReadiness("claude-code", "Claude Code")] };
		localProjects({}, {
			codex: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }, { id: "gpt-5.5", label: "GPT-5.5" }],
			"claude-code": [{ id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true }],
		});
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		fireEvent.click(screen.getByTestId("agent-field"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		// Back in A, switching to Codex finds the pick A remembered for it.
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "claude-code"));
		fireEvent.click(screen.getByTestId("agent-field"));
		await waitFor(() => expect(screen.getByTestId("agent-field")).toHaveAttribute("data-value", "codex"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
	});

	it("does not bring back a project's old default when its model changed while the composer was away", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		const models: Record<string, string> = { "proj-a": "gpt-a" };
		localProjects(models, { codex: [
			{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true },
			{ id: "gpt-a", label: "GPT-A" },
			{ id: "gpt-a2", label: "GPT-A2" },
		] });
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-A"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		// The project's model is changed in its settings meanwhile.
		models["proj-a"] = "gpt-a2";
		await act(() => queryClient.refetchQueries({ queryKey: ["project", "proj-a"] }));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-A2"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Run on the project's model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(delegated()[0]).not.toHaveProperty("model");
	});

	it("brings an explicit pick back when the composer returns to the project it was made in", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-6-luna", displayName: "GPT-6-Luna", default: true }], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		localProjects({ "proj-a": "gpt-6-astra" }, { codex: [{ id: "gpt-6-astra", label: "GPT-6-Astra", isDefault: true }, { id: "gpt-5.5", label: "GPT-5.5" }] });
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		const model = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(model).toHaveTextContent("GPT-6-Astra"));
		await userEvent.click(model);
		await userEvent.click(await screen.findByRole("menuitem", { name: "GPT-5.5" }));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).not.toHaveTextContent("GPT-5.5"));
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-a" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT-5.5"));
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Keep my pick" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(delegated()[0]).toMatchObject({ projectId: "proj-a", model: "gpt-5.5" });
	});

	it("keeps the configured effort for an entered model the catalog does not list", async () => {
		const queryClient = cloudFixture("codex", { model: "configured-model", effort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "listed-no-levels", displayName: "Listed without levels", default: false }]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		await enterCloudModel("manual-unlisted");
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		fireEvent.change(task(), { target: { value: "Retain configured effort" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "manual-unlisted", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
	});

	it("sends no configured effort with a listed model that reports no levels", async () => {
		const queryClient = cloudFixture("codex", { model: "configured-model", effort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "listed-no-levels", displayName: "Listed without levels", default: false }]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalled());
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Listed without levels" }));
		fireEvent.change(task(), { target: { value: "Use the listed model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "listed-no-levels" }), { idempotencyKey: expect.any(String) }));
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("reasoningEffort");
	});

	it("sends a listed model with one of its advertised efforts", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "gpt-5.6-sol", displayName: "GPT-5.6 Sol", default: true, efforts: ["low", "high"] },
			{ id: "gpt-5.6-luna", displayName: "GPT-5.6 Luna", default: false, efforts: ["medium"] },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("GPT-5.6 Luna");
		await userEvent.click(screen.getByRole("button", { name: "Effort" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "Medium" }));
		fireEvent.change(task(), { target: { value: "Use the supported model" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "gpt-5.6-luna", reasoningEffort: "medium" }), { idempotencyKey: expect.any(String) }));
	});

	it("passes the cancellation signal and reuses a fresh catalog on reopen", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "listed", displayName: "Listed", default: true }]));
		const first = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledOnce());
		expect(h.cloudListUserAgentModels.mock.calls[0][2].signal).toBeInstanceOf(AbortSignal);
		first.unmount();
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Listed");
		expect(h.cloudListUserAgentModels).toHaveBeenCalledOnce();
	});

	it.each(["worker", "legacy", "unavailable"])("uses the %s catalog response when the first provider lookup fails", async (source) => {
		const queryClient = cloudFixture("codex");
		queryClient.removeQueries({ queryKey: providerConnectionsQueryKey });
		h.cloudListProviderConnections.mockRejectedValue(new CloudCpError("Provider lookup failed", { status: 404 }));
		if (source === "worker") h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([{ id: "worker", displayName: "Cloud choice" }]));
		if (source === "legacy") h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("Missing route", { status: 501 }));
		if (source === "unavailable") h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		h.get.mockResolvedValue({ data: { agent: "codex", selectionMode: "catalog", models: [{ id: "local", label: "Local choice" }], allowCustom: true } });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledOnce());
		if (source === "unavailable") await screen.findByText(/Orchestrator Cloud has no model list for Codex/);
		else await chooseCloudModel(source === "worker" ? "Cloud choice" : "Local choice");
		if (source !== "legacy") expect(localModelReads()).toEqual([]);
	});

	it("waits for the provider connections and keeps a choice made meanwhile", async () => {
		const queryClient = cloudFixture("codex", { effort: "high" });
		queryClient.removeQueries({ queryKey: providerConnectionsQueryKey });
		h.cloudListProviderConnections.mockReturnValue(new Promise(() => undefined));
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await enterCloudModel("pending-choice");
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		expect(h.cloudListUserAgentModels).not.toHaveBeenCalled();
		act(() => queryClient.setQueryData(connectionsKey(), [{ id: "loaded-connection", provider: "codex", label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} }]));
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledOnce());
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("pending-choice");
		fireEvent.change(task(), { target: { value: "Keep choices through hydration" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "pending-choice", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
	});

	it("keeps a manual choice when the project turns out to be a cloud project", async () => {
		const queryClient = cloudFixture("codex", { effort: "high" });
		const project = h.cloudProjects.pop()!;
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", models: [{ id: "manual-choice", label: "Manual choice" }], allowCustom: true, customModelEntry: "direct", selectionMode: "catalog" } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await userEvent.click(await screen.findByRole("button", { name: "Model" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Manual choice" }));
		h.cloudProjects.push(project);
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/Orchestrator Cloud has no model list for Codex/);
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("manual-choice");
	});

	it("remembers each agent's explicit Cloud choice across agent switches", async () => {
		const queryClient = cloudFixture("codex", { effort: "high" }, ["codex", "claude-code"].map((provider) => ({ id: provider, provider, label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} })));
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		for (const model of ["codex-choice", "claude-choice"]) {
			await enterCloudModel(model);
			await userEvent.click(screen.getByRole("button", { name: "Agent" }));
		}
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("codex-choice");
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		fireEvent.change(task(), { target: { value: "Use remembered Codex choice" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledWith("org-1", expect.objectContaining({ model: "codex-choice", reasoningEffort: "high" }), { idempotencyKey: expect.any(String) }));
		await userEvent.click(screen.getByRole("button", { name: "Agent" }));
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("claude-choice");
	});

	it("starts over and asks again when the signed-in Cloud user changes", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await enterCloudModel("user-one-choice");
		const connections = queryClient.getQueryData(connectionsKey());
		h.cloudUserId = "user-2";
		queryClient.setQueryData(connectionsKey(), connections);
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledTimes(2));
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Project or agent default");
		fireEvent.change(task(), { target: { value: "Use new identity defaults" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("model");
	});

	it("does not reuse another organization's catalog", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValueOnce(releaseCatalog([{ id: "org-a-model", displayName: "Org A model", default: true }]))
			.mockRejectedValue(new CloudCpError("Unavailable", { status: 502, code: "BAD_GATEWAY" }));
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Org A model");
		h.cloudOrgId = "org-2";
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await screen.findByText(/Couldn't load Orchestrator Cloud's models/);
		expect(h.cloudListUserAgentModels).toHaveBeenLastCalledWith("org-2", "codex", { signal: expect.any(AbortSignal) });
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Project or agent default");
	});

	it("asks the new control plane after a server switch with equal organization and credential IDs", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels.mockResolvedValueOnce(releaseCatalog([{ id: "endpoint-a-model", displayName: "Endpoint A model", default: true }]))
			.mockResolvedValueOnce(releaseCatalog([{ id: "endpoint-b-model", displayName: "Endpoint B model", default: true }]));
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Endpoint A model");
		const connections = queryClient.getQueryData(connectionsKey());
		h.cloudBaseUrl = "https://cloud-b.example.test";
		queryClient.setQueryData(connectionsKey(), connections);
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Endpoint B model");
		expect(h.cloudListUserAgentModels.mock.calls.map((args) => args.slice(0, 2))).toEqual([["org-1", "codex"], ["org-1", "codex"]]);
	});

	it("ignores a late answer from the previous control plane", async () => {
		const queryClient = cloudFixture("codex");
		let finishOldCatalog!: (value: ReturnType<typeof releaseCatalog>) => void;
		h.cloudListUserAgentModels.mockReturnValueOnce(new Promise((resolve) => { finishOldCatalog = resolve; }))
			.mockResolvedValueOnce(releaseCatalog([{ id: "endpoint-b-model", displayName: "Endpoint B model", default: true }]));
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledOnce());
		const connections = queryClient.getQueryData(connectionsKey());
		h.cloudBaseUrl = "https://cloud-b.example.test";
		queryClient.setQueryData(connectionsKey(), connections);
		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(h.cloudListUserAgentModels).toHaveBeenCalledTimes(2));
		await chooseCloudModel("Endpoint B model");
		await act(async () => finishOldCatalog(releaseCatalog([{ id: "late-endpoint-a-model", displayName: "Late endpoint A model", default: true }])));
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Endpoint B model");
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		expect(screen.queryByRole("menuitem", { name: "Late endpoint A model" })).not.toBeInTheDocument();
	});

	it("asks again when the agent's Cloud connection changes", async () => {
		const queryClient = cloudFixture("codex");
		h.cloudListUserAgentModels
			.mockResolvedValueOnce(releaseCatalog([{ id: "account-a", displayName: "Account A", default: true }]))
			.mockResolvedValueOnce({ source: "worker", models: [{ id: "account-b", displayName: "Account B", default: true }] });
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Account A");
		act(() => queryClient.setQueryData(connectionsKey(), [
			{ id: "codex-b", provider: "codex", label: "default", validationState: "valid", updatedAt: "2026-10-24T01:00:00Z", config: {} },
		]));
		await chooseCloudModel("Account B");
		expect(h.cloudListUserAgentModels).toHaveBeenCalledTimes(2);
	});

	it("drops a choice made for the previous credential after a resave", async () => {
		const connection = { id: "c", provider: "codex", label: "default", validationState: "valid", updatedAt: "2026-10-20T00:00:00Z", config: {} };
		const queryClient = cloudFixture("codex", {}, [connection]);
		h.cloudListUserAgentModels.mockResolvedValueOnce(releaseCatalog([{ id: "old-model", displayName: "Old model", default: true, efforts: ["high"] }]))
			.mockRejectedValue(new CloudCpError("No catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await chooseCloudModel("Old model");
		act(() => queryClient.setQueryData(connectionsKey(), [{ ...connection, updatedAt: "2026-10-21T00:00:00Z" }]));
		await screen.findByText(/Orchestrator Cloud has no model list for Codex/);
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Project or agent default");
		fireEvent.change(task(), { target: { value: "Start after credential resave" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0]?.[1]).not.toHaveProperty("model");
		expect(h.cloudCreateSession.mock.calls[0]?.[1]).not.toHaveProperty("reasoningEffort");
	});

	it("leaves a local project on this computer's catalog and its default", async () => {
		h.get.mockImplementation(async (path: string) => path.includes("/models")
			? { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-local", label: "Local GPT", isDefault: true }, { id: "gpt-other", label: "Other GPT" }], allowCustom: true } }
			: { data: { status: "ok", project: { agent: "codex", config: {} } } });
		h.post.mockResolvedValue({ data: { workerId: "local-session" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Local GPT"));
		await userEvent.click(screen.getByRole("button", { name: "Model" }));
		expect(screen.queryByRole("menuitem", { name: "Use project or agent default" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Run locally" } });
		await waitForTaskReady();
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({ body: expect.objectContaining({ model: "gpt-local" }) })));
		expect(h.get).toHaveBeenCalledWith("/api/v1/agents/{agent}/models", expect.anything());
		expect(h.cloudListUserAgentModels).not.toHaveBeenCalled();
	});

	it("keeps local Cursor effort and thinking variants", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) return { data: {
				agentId: "cursor", selectionMode: "catalog", customModelEntry: "none", allowCustom: false,
				models: [
					{ id: "claude-opus-4-8-low", label: "Claude Opus 4.8 Low", isDefault: true },
					{ id: "claude-opus-4-8-high", label: "Claude Opus 4.8 High" },
					{ id: "claude-opus-4-8-thinking-low", label: "Claude Opus 4.8 Low Thinking" },
					{ id: "claude-opus-4-8-thinking-high", label: "Claude Opus 4.8 High Thinking" },
				],
			} };
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "tui" } };
			return { data: { status: "ok", project: { agent: "cursor", config: {} } } };
		});
		h.post.mockResolvedValue({ data: { workerId: "cursor-session" } });
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const effortPicker = await screen.findByRole("button", { name: "Effort" });
		await userEvent.click(effortPicker);
		await userEvent.click(screen.getByRole("menuitemradio", { name: "High" }));
		await userEvent.click(effortPicker);
		await userEvent.click(screen.getByText("Thinking"));
		expect(screen.getByRole("switch", { name: "Thinking" })).toBeChecked();
		await userEvent.keyboard("{Escape}");
		fireEvent.change(task(), { target: { value: "Run Cursor with high thinking" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({ body: expect.objectContaining({ model: "claude-opus-4-8-thinking-high" }) })));
		expect(h.cloudListUserAgentModels).not.toHaveBeenCalled();
	});
});

describe("TaskComposer Cloud orchestrator model", () => {
	const PREFERENCES = "ao.taskComposer.preferences.v1";
	const liveCleanups: Array<() => void> = [];
	afterEach(() => {
		for (const leave of liveCleanups.splice(0)) leave();
	});

	/** A field given as undefined is left out, as a control plane that predates it leaves it out. */
	function orchestratorSession(overrides: Record<string, unknown> = {}) {
		const session: Record<string, unknown> = { id: "orch-1", projectId: "cloud-1", kind: "orchestrator", harness: "claude-code", model: "claude-opus-test", currentModel: "claude-opus-test", status: "working", isTerminated: false, createdAt: "2026-11-01T00:00:00Z", ...overrides };
		for (const key of Object.keys(session)) if (session[key] === undefined) delete session[key];
		return session;
	}

	/** The project's sessions as the sidebar's poll left them: its running orchestrator, and any others. */
	function seedSessions(queryClient: QueryClient, orchestrator: Record<string, unknown> = {}, others: Array<Record<string, unknown>> = []) {
		queryClient.setQueryData(["cloud-sessions", h.cloudBaseUrl, h.cloudOrgId], [orchestratorSession(orchestrator), ...others]);
	}

	/** The orchestrator's Chat, open elsewhere in this window, following its live state; returns how to send that state. */
	async function openOrchestratorChat() {
		const listeners = new Map<string, (event: CloudCpStreamEvent) => void>();
		const bridge = {
			openStream: vi.fn(async () => ({ streamId: "orch-stream" })),
			closeStream: vi.fn((streamId: string) => listeners.delete(streamId)),
			onStreamEvent: vi.fn((streamId: string, listener: (event: CloudCpStreamEvent) => void) => {
				listeners.set(streamId, listener);
				return () => listeners.delete(streamId);
			}),
		};
		liveCleanups.push(subscribeCloudSessionEvents({ baseUrl: h.cloudBaseUrl, orgId: h.cloudOrgId, sessionId: "orch-1" }, { live: true }, { bridge }));
		await waitFor(() => expect(listeners.has("orch-stream")).toBe(true));
		return (chatSettings: Record<string, string>) => act(() => listeners.get("orch-stream")?.({
			type: "chunk",
			data: `event: session.live\ndata: ${JSON.stringify({ type: "session.live", viewers: [], composer: { holder: null, epoch: 0, waitlist: [] }, canTakeOver: false, you: "user-1", chatSettings, canConfigure: true })}\n\n`,
		}));
	}

	const catalog = () => releaseCatalog([
		{ id: "claude-sonnet-test", displayName: "Sonnet", default: true, efforts: ["low", "medium", "high"] },
		{ id: "claude-opus-test", displayName: "Opus", default: false, efforts: ["low", "medium", "high", "max"] },
		{ id: "claude-haiku-test", displayName: "Haiku", default: false, efforts: ["low", "medium", "high"] },
	]);

	const savedPreference = () => JSON.parse(window.localStorage.getItem(PREFERENCES) ?? "{}")["cloud-1"]?.agents?.["claude-code"];

	async function startWithDefaults(call = 0) {
		fireEvent.change(task(), { target: { value: "Follow the orchestrator" } });
		await waitForTaskReady();
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalledTimes(call + 1));
		return h.cloudCreateSession.mock.calls[call][1] as Record<string, unknown>;
	}

	it("starts on the project's worker model over the orchestrator's, and names the orchestrator's in the menu", async () => {
		const queryClient = cloudFixture("claude-code", { model: "claude-haiku-test" });
		seedSessions(queryClient);
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: /Opus.*Same as orchestrator/ })).toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Haiku" })).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(await startWithDefaults()).toMatchObject({ harness: "claude-code", model: "claude-haiku-test" });
	});

	it("starts a worker of the orchestrator's agent on the model and effort the orchestrator runs when the project names no model", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { model: "claude-sonnet-test", currentModel: "claude-opus-test", currentReasoningEffort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus"));
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High");
		expect(await startWithDefaults()).toMatchObject({ harness: "claude-code", model: "claude-opus-test", reasoningEffort: "high" });
	});

	it("reads the model an older control plane's session started with", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { model: "claude-opus-test", currentModel: undefined });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus"));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-opus-test" });
	});

	it("keeps the usual defaults beside an orchestrator that runs its agent's default model", async () => {
		const queryClient = cloudFixture("claude-code");
		// It started on a model no catalog lists and runs the agent's default now (""):
		// that model is not followed, and the newest worker's model is the last used.
		seedSessions(queryClient, { model: "claude-retired-test", currentModel: "" }, [
			{ id: "worker-1", projectId: "cloud-1", kind: "worker", harness: "claude-code", model: "claude-haiku-test", status: "working", isTerminated: false, createdAt: "2026-10-30T00:00:00Z" },
		]);
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Opus" })).toBeInTheDocument();
		expect(screen.queryByText("Same as orchestrator")).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /claude-retired-test/ })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(await startWithDefaults()).toMatchObject({ model: "claude-haiku-test" });
	});

	it("follows the orchestrator's open Chat, whose Default names no model", async () => {
		const queryClient = cloudFixture("claude-code");
		// Started on the agent's default, then set to Opus in its Chat: no model it started with to fall back on.
		seedSessions(queryClient, { model: "" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		const sendLive = await openOrchestratorChat();
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus"));
		sendLive({ model: "claude-haiku-test", reasoningEffort: "low" });
		await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
		expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Low");
		// Set to the agent's own default, the orchestrator names no model to follow.
		sendLive({ model: "default" });
		await waitFor(() => expect(picker).toHaveTextContent("Sonnet"));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Opus" })).toBeInTheDocument();
		expect(screen.queryByText("Same as orchestrator")).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(await startWithDefaults()).toMatchObject({ model: "claude-sonnet-test" });
	});

	it("leaves out an orchestrator effort its model does not offer", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { currentModel: "claude-haiku-test", currentReasoningEffort: "max" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
		const request = await startWithDefaults();
		expect(request).toMatchObject({ model: "claude-haiku-test" });
		expect(request.reasoningEffort).not.toBe("max");
	});

	it("takes the effort that goes with the model shown: the project's with its model, the orchestrator's with the orchestrator's", async () => {
		const queryClient = cloudFixture("claude-code", { model: "claude-haiku-test", effort: "low" });
		seedSessions(queryClient, { currentReasoningEffort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		const effort = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
		await waitFor(() => expect(effort).toHaveTextContent("Low"));
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: /Opus.*Same as orchestrator/ }));
		await waitFor(() => expect(effort).toHaveTextContent("High"));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-opus-test", reasoningEffort: "high" });
	});

	it("does not remember an effort nobody chose: after a launch the default still follows the orchestrator's", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { currentReasoningEffort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const effort = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(effort).toHaveTextContent("High"));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-opus-test", reasoningEffort: "high" });
		expect(savedPreference()).toEqual({ model: "", mode: "" });

		act(() => seedSessions(queryClient, { currentReasoningEffort: "low" }));
		await waitFor(() => expect(effort).toHaveTextContent("Low"));
		expect(await startWithDefaults(1)).toMatchObject({ model: "claude-opus-test", reasoningEffort: "low" });
	});

	it("remembers an effort the user picks, over the orchestrator's", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { currentReasoningEffort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		const { unmount } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const effort = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(effort).toHaveTextContent("High"));
		await userEvent.click(effort);
		await userEvent.click(await screen.findByRole("menuitemradio", { name: "Low" }));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-opus-test", reasoningEffort: "low" });
		expect(savedPreference()).toEqual({ model: "", mode: "", effort: "low", effortChosen: true });
		unmount();

		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Low"));
		expect(await startWithDefaults(1)).toMatchObject({ reasoningEffort: "low" });
	});

	it("lets an effort saved before choices were marked give way to the orchestrator's, and apply where none is named", async () => {
		window.localStorage.setItem(PREFERENCES, JSON.stringify({
			"cloud-1": { lastAgent: "claude-code", agents: { "claude-code": { model: "", mode: "", effort: "low" } } },
		}));
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { currentReasoningEffort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const effort = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(effort).toHaveTextContent("High"));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-opus-test", reasoningEffort: "high" });

		act(() => seedSessions(queryClient, { currentReasoningEffort: undefined }));
		await waitFor(() => expect(effort).toHaveTextContent("Low"));
		expect(await startWithDefaults(1)).toMatchObject({ model: "claude-opus-test", reasoningEffort: "low" });
	});

	it("does not keep a model or effort nobody chose when switching agents and back", async () => {
		const queryClient = cloudFixture("claude-code", {}, [
			{ id: "claude-connection", provider: "claude-code", label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} },
			{ id: "codex-connection", provider: "codex", label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} },
		]);
		seedSessions(queryClient, { currentReasoningEffort: "high" });
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Opus"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("High"));
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"));

		act(() => seedSessions(queryClient, { currentModel: "claude-haiku-test", currentReasoningEffort: "low" }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Haiku"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Effort" })).toHaveTextContent("Low"));
	});

	it("keeps a model remembered for the project and agent over the project's and the orchestrator's", async () => {
		window.localStorage.setItem(PREFERENCES, JSON.stringify({
			"cloud-1": { lastAgent: "claude-code", agents: { "claude-code": { model: "claude-sonnet-test", mode: "" } } },
		}));
		const queryClient = cloudFixture("claude-code", { model: "claude-haiku-test" });
		seedSessions(queryClient);
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await userEvent.click(picker);
		// The orchestrator's model is still named, but the remembered one is selected.
		expect(await screen.findByRole("menuitem", { name: /Opus.*Same as orchestrator/ })).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(picker).toHaveTextContent("Sonnet"));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-sonnet-test" });
	});

	it("keeps a model the user picks over the orchestrator's", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient);
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Opus"));
		await userEvent.click(picker);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Haiku" }));
		await waitFor(() => expect(picker).toHaveTextContent("Haiku"));
		expect(await startWithDefaults()).toMatchObject({ model: "claude-haiku-test" });
	});

	it("leaves a worker of another agent, and a stopped or other project's orchestrator, to the usual defaults", async () => {
		const queryClient = cloudFixture("claude-code");
		// Models no catalog lists, so only an orchestrator default could pick them.
		seedSessions(queryClient, { harness: "codex", model: "gpt-5.6-sol", currentModel: "gpt-5.6-sol" }, [
			orchestratorSession({ id: "orch-old", model: "claude-stopped-test", currentModel: "claude-stopped-test", status: "terminated", isTerminated: true, createdAt: "2026-11-02T00:00:00Z" }),
			orchestratorSession({ id: "orch-other", projectId: "cloud-2", model: "claude-elsewhere-test", currentModel: "claude-elsewhere-test", createdAt: "2026-11-03T00:00:00Z" }),
		]);
		h.cloudListUserAgentModels.mockResolvedValue(catalog());
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Sonnet"));
		await userEvent.click(picker);
		expect(await screen.findByRole("menuitem", { name: "Opus" })).toBeInTheDocument();
		expect(screen.queryByText("Same as orchestrator")).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(await startWithDefaults()).toMatchObject({ model: "claude-sonnet-test" });
	});

	it("never starts on an orchestrator model the account's own Cloud list lacks", async () => {
		const queryClient = cloudFixture("claude-code");
		seedSessions(queryClient, { model: "claude-retired-test", currentModel: "claude-retired-test" });
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([
			{ id: "claude-sonnet-test", displayName: "Sonnet", default: true },
			{ id: "claude-opus-test", displayName: "Opus", default: false },
		]));
		render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		const picker = await screen.findByRole("button", { name: "Model" });
		await waitFor(() => expect(picker).toHaveTextContent("Sonnet"));
		expect(screen.queryByText(/isn't available/)).not.toBeInTheDocument();
		expect(await startWithDefaults()).toMatchObject({ model: "claude-sonnet-test" });
	});
});

describe("TaskComposer local saved choices", () => {
	const PREFERENCES = "ao.taskComposer.preferences.v1";
	const savedCodex = () => JSON.parse(window.localStorage.getItem(PREFERENCES) ?? "{}")["proj-1"]?.agents?.codex;

	/** A local Codex project, with the worker effort `projectEffort` names, and one model list for every agent. */
	function localProject(projectEffort?: string) {
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => path.includes("/models")
			? { data: { agent: init?.params?.path?.agent ?? "codex", selectionMode: "catalog", allowCustom: true, refreshRecommended: false, models: [
				{ id: "gpt-a", label: "GPT A", isDefault: true, efforts: ["low", "high"] },
				{ id: "gpt-b", label: "GPT B", efforts: ["low", "high"] },
			] } }
			: { data: { status: "ok", project: { agent: "codex", config: { worker: { agent: "codex", ...(projectEffort ? { agentConfig: { effort: projectEffort } } : {}) } } } } });
		h.post.mockResolvedValue({ data: { workerId: "sess-1" } });
	}

	it("keeps an effort saved before this release over the project's worker effort", async () => {
		window.localStorage.setItem(PREFERENCES, JSON.stringify({
			"proj-1": { lastAgent: "codex", agents: { codex: { model: "", mode: "", effort: "low" } } },
		}));
		localProject("high");
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		const effort = await screen.findByRole("button", { name: "Effort" });
		await waitFor(() => expect(effort).toHaveTextContent("Low"));
		fireEvent.change(task(), { target: { value: "Keep my effort" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything()));
		expect(delegated()[0]).toEqual(expect.objectContaining({ effort: "low" }));
		expect(savedCodex()).toEqual({ model: "", mode: "", effort: "low" });
	});

	it("saves on launch what it always did, the effort shown included", async () => {
		localProject();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT A"));
		fireEvent.change(task(), { target: { value: "Untouched" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		expect(savedCodex()).toEqual({ model: "", mode: "", effort: "low" });
	});

	it("keeps the model shown for an agent switched away from and back to, as it always did", async () => {
		localProject();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT A"));
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "claude-code"));
		fireEvent.click(screen.getByLabelText("Agent"));
		await waitFor(() => expect(screen.getByLabelText("Agent")).toHaveAttribute("data-value", "codex"));
		fireEvent.change(task(), { target: { value: "Back on Codex" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(delegated()).toHaveLength(1));
		// The model the switch saved is remembered as a pick, so the launch keeps it.
		expect(savedCodex()).toEqual(expect.objectContaining({ model: "gpt-a" }));
	});
});

describe("useTaskLaunch agent choices", () => {
	function Choices() {
		const task = useTaskLaunch({ projectId: "proj-1" });
		return <ul>{task.agentChoices.map((agent) => <li key={agent.id}>{agent.unavailable ? `${agent.id}: ${agent.unavailable}` : agent.id}</li>)}</ul>;
	}

	it("offers locally only agents that can start, never an \"Auth unknown\" one", async () => {
		h.get.mockResolvedValue({ data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("amp", "Amp", { authentication: "unknown" }),
			agentReadiness("fx", "fx", { authentication: "configured" }),
			agentReadiness("crush", "Crush", { installation: "unknown" }),
			agentReadiness("aider", "Aider", { installation: "not_installed" }),
		] };
		render(<Wrap><Choices /></Wrap>);
		await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent).sort()).toEqual(["claude-code", "fx"]));
	});

	it("offers a chat agent that is not installed, and any agent not signed in, dimmed for setup", async () => {
		h.get.mockResolvedValue({ data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("codex", "Codex", { installation: "not_installed" }),
			agentReadiness("goose", "Goose", { authentication: "unauthorized" }),
			agentReadiness("aider", "Aider", { installation: "not_installed" }),
		] };
		render(<Wrap><Choices /></Wrap>);
		await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent).sort())
			.toEqual(["claude-code", "codex: Not installed", "goose: Not signed in"]));
	});

	it.each(["configured", "unauthorized"] as const)("lists an agent that cannot start sessions only with that reason when it is %s", async (authentication) => {
		h.get.mockResolvedValue({ data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("freebuff", "Freebuff", { authentication }),
		] };
		render(<Wrap><Choices /></Wrap>);
		await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent).sort())
			.toEqual(["claude-code", "freebuff: Can't start yet"]));
	});

	it("passes a not-installed Antigravity to the picker with its setup reason instead of dropping it (#7640)", async () => {
		h.get.mockResolvedValue({ data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("agy", "Antigravity", { installation: "not_installed" }),
		] };
		render(<Wrap><Choices /></Wrap>);
		await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent).sort())
			.toEqual(["agy: Not installed", "claude-code"]));
	});

	it("offers any agent the host has a Chat driver for, not installed, dimmed for setup", async () => {
		h.get.mockImplementation(async (path: string) => path === "/api/v1/settings"
			? { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code", "agy"] } }
			: { data: { status: "ok", project: { agent: "claude-code", config: {} } } });
		h.agentCatalog = { agents: [
			agentReadiness("claude-code", "Claude Code"),
			agentReadiness("agy", "Antigravity", { installation: "not_installed" }),
			agentReadiness("aider", "Aider", { installation: "not_installed" }),
		] };
		render(<Wrap><Choices /></Wrap>);
		await waitFor(() => expect(screen.getAllByRole("listitem").map((item) => item.textContent).sort())
			.toEqual(["agy: Not installed", "claude-code"]));
	});
});

describe("useTaskLaunch Cloud start on send", () => {
	beforeEach(() => {
		h.cloudProjects.length = 0;
		h.cloudCreateSession.mockReset();
		h.cloudDeleteSession.mockReset().mockResolvedValue(undefined);
		h.cloudRenameSession.mockReset();
		h.cloudSendSessionMessage.mockReset();
		h.cloudGetSession.mockReset();
		h.cloudListUserAgentModels.mockReset();
	});
	let task!: ReturnType<typeof useTaskLaunch>;
	function Launcher() {
		task = useTaskLaunch({ projectId: "cloud-1" });
		return <p>{task.canSubmit ? "ready" : "loading"}</p>;
	}
	function freestyleFixture() {
		const queryClient = cloudFixture("codex");
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-5.6-sol", displayName: "Sol", default: true }]));
		return queryClient;
	}

	it("creates no Cloud session while the page is open and nothing was sent", async () => {
		const queryClient = freestyleFixture();
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await new Promise((resolve) => setTimeout(resolve, 800));
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
		expect(window.localStorage.getItem("ao.cloudPreparedSessions.v1")).toBeNull();
	});

	it("creates exactly one session per send, with the brief and the picked settings, and seeds its opening", async () => {
		const queryClient = freestyleFixture();
		h.cloudCreateSession.mockResolvedValue({ session: { id: "s-1", harness: "codex", interfaceMode: "chat" } });
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let sessionId!: string;
		await act(async () => { sessionId = await task.launch("Fix the bug", { clientRequestId: "req-1", approvalMode: "auto" }); });
		expect(sessionId).toBe("s-1");
		expect(h.cloudCreateSession).toHaveBeenCalledOnce();
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-1", harness: "codex", prompt: "Fix the bug", displayName: "Fix the bug", approvalMode: "auto" });
		expect(h.cloudCreateSession.mock.calls[0][2]).toEqual({ idempotencyKey: "req-1" });
		// The brief goes with the create; nothing renames or messages a session afterwards.
		expect(h.cloudRenameSession).not.toHaveBeenCalled();
		expect(h.cloudSendSessionMessage).not.toHaveBeenCalled();
		// With the interface it started in, which the session view needs before its list has the session.
		expect(queryClient.getQueryData(["cloud-opening", "org-1", "s-1"])).toMatchObject({ clientMessageId: "req-1", text: "Fix the bug", interfaceMode: "chat" });
	});

	it("retries a send whose answer was lost with the same request id, so it cannot start a second session", async () => {
		const queryClient = freestyleFixture();
		h.cloudCreateSession
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValue({ session: { id: "s-2", harness: "codex" } });
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-2" }).catch(() => undefined); });
		let sessionId!: string;
		await act(async () => { sessionId = await task.launch("Fix the bug", { clientRequestId: "req-2" }); });
		expect(sessionId).toBe("s-2");
		expect(h.cloudCreateSession).toHaveBeenCalledTimes(2);
		expect(h.cloudCreateSession.mock.calls.map((call) => call[2])).toEqual([{ idempotencyKey: "req-2" }, { idempotencyKey: "req-2" }]);
	});

	it("keeps a Cloud create's HTTP status on its error, so the page can tell a server error from a refusal", async () => {
		const queryClient = freestyleFixture();
		h.cloudCreateSession.mockRejectedValue(new CloudCpError("The control plane could not finish the request.", { status: 500, code: "internal_error" }));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => { outcome = await task.launch("Fix the bug", { clientRequestId: "req-7" }).catch((error: unknown) => error); });
		expect(outcome).toMatchObject({ name: "TaskCreateError", status: 500, code: "internal_error" });
	});

	it("retries a New Task dialog create that met a server error with the same request id", async () => {
		const queryClient = freestyleFixture();
		h.cloudCreateSession
			.mockRejectedValueOnce(new CloudCpError("Bad gateway", { status: 502 }))
			.mockResolvedValue({ session: { id: "s-8", harness: "codex" } });
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		// The dialog passes no request id of its own: the launch keeps one per brief.
		await act(async () => { await task.launch("Fix the bug").catch(() => undefined); });
		let sessionId!: string;
		await act(async () => { sessionId = await task.launch("Fix the bug"); });
		expect(sessionId).toBe("s-8");
		const [first, second] = h.cloudCreateSession.mock.calls.map((call) => call[2]);
		expect(first?.idempotencyKey).toEqual(expect.any(String));
		expect(second).toEqual(first);
	});

	// A refusal the page treats as uncertain keeps the send pinned and retries
	// it as it was, so a task with files that cannot start must be refused as final.
	it("refuses files on a Cloud task that starts in the terminal as final, creating nothing", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f1", interfaceMode: "tui", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		// The page has no interface switch: the default session interface in Settings decides it.
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "CLOUD_ATTACHMENTS_NEED_CHAT", message: "Files can start a Cloud task only in Chat. Set the default session interface to Chat in Settings > General, or remove the files." });
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
	});

	// An agent Cloud runs only in the terminal starts there whatever the default says.
	it("says to choose another agent when the task's agent has no Chat on Cloud", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		h.cloudChatHarnesses = [];
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f6", interfaceMode: "tui", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "CLOUD_ATTACHMENTS_NEED_CHAT", message: "Files can start a Cloud task only in Chat, which Codex doesn't run in on Cloud. Choose another agent, or remove the files." });
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
	});

	it("refuses files as final where the control plane takes none", async () => {
		const queryClient = freestyleFixture();
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f2", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "CLOUD_ATTACHMENTS_UNSUPPORTED" });
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
	});

	// A file small enough to read inline is still over a lower Cloud limit.
	it("holds a file already read inline to the Cloud per-file limit", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 1;
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f8", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "CLOUD_ATTACHMENT_TOO_LARGE" });
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
	});

	// Its session was deleted again, so nothing is left to retry: the page
	// hands the brief and files back with the reason.
	it("returns a Cloud task whose files did not upload as final, once its session is deleted", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		h.cloudCreateSession.mockResolvedValue({ session: { id: "s-f3", harness: "codex", interfaceMode: "chat" } });
		h.cloudUpload.mockRejectedValue(new Error("This file type is not allowed."));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f3", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(h.cloudDeleteSession).toHaveBeenCalledWith("org-1", "s-f3");
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "CLOUD_TASK_FILES_UNDELIVERED", message: "This file type is not allowed." });
		expect(queryClient.getQueryData(["cloud-opening", "org-1", "s-f3"])).toBeUndefined();
	});

	// A session the cleanup could not delete may still take the brief: the
	// failure stays uncertain, so the page retries it with the same request id.
	it("keeps a Cloud task with files uncertain while its session may still exist", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		h.cloudCreateSession.mockResolvedValue({ session: { id: "s-f4", harness: "codex", interfaceMode: "chat" } });
		h.cloudUpload.mockRejectedValue(new Error("Couldn’t reach Orchestrator Cloud. Check the connection and try again."));
		h.cloudDeleteSession.mockRejectedValue(new TypeError("Failed to fetch"));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f4", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(outcome).toBeInstanceOf(Error);
		expect(outcome).not.toMatchObject({ name: "TaskCreateError" });
		expect((outcome as { code?: string }).code).toBeUndefined();
	});

	// A control plane's refusal of the brief is final only once the session
	// is gone: while the cleanup could not delete it, the page keeps the send
	// and retries it with the same request id, which continues that session.
	it("keeps a refused brief uncertain while its session may still exist", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		h.cloudCreateSession.mockResolvedValue({ session: { id: "s-f7", harness: "codex", interfaceMode: "chat" } });
		h.cloudUpload.mockResolvedValue({ id: "file-1" });
		h.cloudSendSessionMessage.mockRejectedValue(new CloudCpError("This session's sandbox runs an older AO worker that cannot receive attached files.", { status: 409, code: "ATTACHMENTS_UNSUPPORTED" }));
		h.cloudDeleteSession.mockRejectedValue(new TypeError("Failed to fetch"));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await task.launch("Look at this", { clientRequestId: "req-f7", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(outcome).toBeInstanceOf(Error);
		expect(outcome).not.toMatchObject({ name: "TaskCreateError" });
		expect((outcome as { code?: string }).code).toBeUndefined();
		expect((outcome as { status?: number }).status).toBeUndefined();
	});

	// A Cloud session of its own starts with files as a project's task does:
	// created without a prompt, the files uploaded to it, the brief sent with them.
	it("starts a Cloud session with files in Chat, the brief carrying them", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		const project = { id: "agent-f5", displayName: "Look at this", standaloneAgent: true };
		h.cloudCreateStandaloneAgent.mockResolvedValue({ project, session: { id: "s-f5", harness: "codex", interfaceMode: "chat" } });
		h.cloudUpload.mockResolvedValue({ id: "file-1" });
		h.cloudSendSessionMessage.mockResolvedValue({});
		let standalone!: ReturnType<typeof useTaskLaunch>;
		function StandaloneLauncher() {
			standalone = useTaskLaunch({ projectId: CLOUD_STANDALONE_WORKSPACE_ID });
			return <p>{standalone.canSubmit ? "ready" : "loading"}</p>;
		}
		render(<Wrap queryClient={queryClient}><StandaloneLauncher /></Wrap>);
		await screen.findByText("ready");
		let sessionId!: string;
		await act(async () => {
			sessionId = await standalone.launch("Look at this", { clientRequestId: "req-f5", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] });
		});
		expect(sessionId).toBe("s-f5");
		expect(h.cloudCreateStandaloneAgent).toHaveBeenCalledWith("org-1",
			expect.objectContaining({ prompt: "", interfaceMode: "chat" }),
			{ idempotencyKey: expect.stringMatching(/^req-f5:files:/) });
		expect(h.cloudUpload).toHaveBeenCalledWith(h.cloudBaseUrl, "org-1", "s-f5", { name: "shot.png", data: "aGk=" }, { signal: expect.any(AbortSignal) });
		expect(h.cloudSendSessionMessage).toHaveBeenCalledWith("org-1", "s-f5",
			expect.objectContaining({ text: "Look at this", attachmentIds: ["file-1"] }),
			{ idempotencyKey: expect.stringMatching(/^req-f5:files:.*:brief$/) });
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
		expect(h.seedCreatedStandaloneAgent).toHaveBeenCalledWith(expect.anything(), h.cloudBaseUrl, "org-1", project);
		expect(standaloneAgentProjectId("s-f5")).toBe("agent-f5");
	});

	it("deletes a Cloud session whose files did not upload, and returns the task as final", async () => {
		const queryClient = freestyleFixture();
		h.cloudMaxAttachmentBytes = 25 * 1024 * 1024;
		h.cloudCreateStandaloneAgent.mockResolvedValue({ project: { id: "agent-f6", standaloneAgent: true }, session: { id: "s-f6", harness: "codex", interfaceMode: "chat" } });
		h.cloudUpload.mockRejectedValue(new Error("This file type is not allowed."));
		let standalone!: ReturnType<typeof useTaskLaunch>;
		function StandaloneLauncher() {
			standalone = useTaskLaunch({ projectId: CLOUD_STANDALONE_WORKSPACE_ID });
			return <p>{standalone.canSubmit ? "ready" : "loading"}</p>;
		}
		render(<Wrap queryClient={queryClient}><StandaloneLauncher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => {
			outcome = await standalone.launch("Look at this", { clientRequestId: "req-f6", interfaceMode: "chat", attachments: [{ mimeType: "image/png", data: "aGk=", name: "shot.png" }] })
				.catch((error: unknown) => error);
		});
		expect(h.cloudDeleteSession).toHaveBeenCalledWith("org-1", "s-f6");
		expect(h.cloudSendSessionMessage).not.toHaveBeenCalled();
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "CLOUD_TASK_FILES_UNDELIVERED", message: "This file type is not allowed." });
	});

	it("keeps a full plan's refusal as the reason, and creates nothing else", async () => {
		const queryClient = freestyleFixture();
		h.cloudCreateSession.mockRejectedValue(new CloudCpError("All your plan's running sessions are in use. Pause or archive one, or upgrade your plan.", { status: 409, code: "WORKER_SLOTS_FULL" }));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-3" }).catch(() => undefined); });
		expect(h.cloudCreateSession).toHaveBeenCalledOnce();
		expect(task.error).toContain("running sessions are in use");
		expect(queryClient.getQueryData(["cloud-opening", "org-1", "s-3"])).toBeUndefined();
	});

	it("starts a Cloud project with no agent of its own on the agent this account connected, shown in the picker", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: {} });
		queryClient.setQueryData(connectionsKey(), [
			{ id: "codex-connection", provider: "codex", label: "default", validationState: "valid", updatedAt: "2026-10-24T00:00:00Z", config: {} },
		]);
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-5.6-sol", displayName: "Sol", default: true }]));
		h.cloudCreateSession.mockResolvedValue({ session: { id: "s-5", harness: "codex" } });
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		expect(task.agent.value).toBe("codex");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-5" }); });
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ harness: "codex" });
	});

it("starts nothing for a Cloud project with no agent and none connected, and says why, never falling back to Claude Code", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		h.cloudProjects.push({ id: "cloud-1", displayName: "Cloud", repositoryUrl: "https://example.com/repo", defaultBranch: "main", config: {} });
		queryClient.setQueryData(connectionsKey(), []);
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([]));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(task.remoteLoadError).toBe("No agent is ready. Set one up in Settings."));
		expect(task.canSubmit).toBe(false);
		expect(task.agent.value).toBe("");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-6" }).catch(() => undefined); });
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
	});

it.each([
		["never connected", []],
		["refused since it was connected", [{ id: "codex-connection", provider: "codex", label: "default", validationState: "invalid", updatedAt: "2026-10-24T00:00:00Z", config: {} }]],
	])("starts nothing for a Cloud project whose agent is %s, and offers to connect it", async (_, connections) => {
		const queryClient = cloudFixture("codex", {}, connections);
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-5.6-sol", displayName: "Sol", default: true }]));
		function Notice() {
			task = useTaskLaunch({ projectId: "cloud-1" });
			return <>{task.agent.value}{task.modelWarning}</>;
		}
		render(<Wrap queryClient={queryClient}><Notice /></Wrap>);
		expect(await screen.findByText("Codex isn't connected to Orchestrator Cloud. Connect it to start a Cloud task.")).toBeInTheDocument();
		expect(task.agent.value).toBe("codex");
		expect(task.canSubmit).toBe(false);
		await act(async () => {
			await expect(task.launch("Fix the bug", { clientRequestId: "req-7" })).rejects.toThrow("Codex isn't connected to Orchestrator Cloud.");
		});
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Connect Codex" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global" });
	});

it("starts nothing for a Cloud project whose agent Cloud stopped offering, and offers no login", async () => {
		const queryClient = cloudFixture("grok", {}, [{ id: "grok-connection", provider: "grok", label: "default", validationState: "valid", updatedAt: "2026-12-21T00:00:00Z", config: {} }]);
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "default", displayName: "Default", default: true }]));
		function Notice() {
			task = useTaskLaunch({ projectId: "cloud-1" });
			return <>{task.agent.value}{task.modelWarning}</>;
		}
		render(<Wrap queryClient={queryClient}><Notice /></Wrap>);
		expect(await screen.findByText(/Orchestrator Cloud does not run grok\./i)).toBeInTheDocument();
		expect(task.canSubmit).toBe(false);
		await act(async () => {
			await expect(task.launch("Fix the bug", { clientRequestId: "req-withdrawn" })).rejects.toThrow(/does not run grok/i);
		});
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: /Connect/ })).toBeNull();
	});

it("sends Grok's Auto over the project's pinned model once it is picked, and remembers it", async () => {
		h.cloudChatHarnesses = [...h.cloudChatHarnesses, "grok"];
		const queryClient = cloudFixture("grok", { model: "grok-4.6" }, ["codex", "grok"].map((provider) => (
			{ id: `${provider}-connection`, provider, label: "default", validationState: "valid", updatedAt: "2026-12-21T00:00:00Z", config: {} })));
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(accountCatalog([
			{ id: "default", displayName: "Auto", default: false }, { id: "grok-4.7", displayName: "Grok 4.7", default: true }, { id: "grok-4.6", displayName: "Grok 4.6", default: false },
		]));
		const view = render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		await waitFor(() => expect(task.turnSettings.model).toBe("grok-4.6"));
		await act(async () => { await task.launch("Inherit the pin", { clientRequestId: "req-pin" }); });
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ harness: "grok", model: "grok-4.6" });

		act(() => task.switchAgent("codex"));
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		act(() => task.switchAgent("grok", { model: "default" }));
		await waitFor(() => expect(task.turnSettings.model).toBe("default"));
		expect(task.chatModels.find((model) => model.id === "default")?.displayName).toBe("Auto");
		await act(async () => { await task.launch("Run on Auto", { clientRequestId: "req-auto" }); });
		expect(h.cloudCreateSession.mock.calls[1][1]).toMatchObject({ harness: "grok", model: "default" });

		view.unmount();
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(task.turnSettings.model).toBe("default"));
	});

it("starts a Cloud task on the agent's saved endpoint without a login of its own", async () => {
		const queryClient = cloudFixture("claude-code", {}, []);
		queryClient.setQueryData([...cloudCustomModelsQueryKey, h.cloudBaseUrl, h.cloudUserId, h.cloudOrgId], {
			connections: [{
				id: "endpoint-1", name: "claude-code", baseUrl: "https://api.moonshot.ai/anthropic", protocol: "anthropic", authStyle: "auto", hasApiKey: true,
				listStatus: "unsupported", models: [], manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "ok" }], defaultModelId: "kimi-k3",
				harnesses: ["opencode", "claude-code"], capabilities: { responses: null },
				createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
			}],
		});
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudFeatures = [CUSTOM_MODEL_SESSIONS_FEATURE];
		function Notice() {
			task = useTaskLaunch({ projectId: "cloud-1" });
			return <>{task.agent.value}{task.modelWarning}</>;
		}
		render(<Wrap queryClient={queryClient}><Notice /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		expect(screen.queryByText(/isn't connected to Orchestrator Cloud/)).not.toBeInTheDocument();
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-endpoint" }); });
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ harness: "claude-code", modelConnectionId: "endpoint-1" });
	});

it("opens a Codex endpoint task on the endpoint's default model, and a replay keeps the endpoint it ran on", async () => {
		const queryClient = cloudFixture("codex", {}, []);
		queryClient.setQueryData([...cloudCustomModelsQueryKey, h.cloudBaseUrl, h.cloudUserId, h.cloudOrgId], {
			connections: [{
				id: "endpoint-2", name: "codex", baseUrl: "https://gateway.example/v1", protocol: "openai", authStyle: "auto", hasApiKey: true,
				listStatus: "ok", models: [], defaultModelId: "private-model",
				manualModels: [{ id: "custom-coder", displayName: "custom-coder", check: "ok" }, { id: "private-model", displayName: "private-model", check: "ok" }],
				harnesses: ["opencode", "codex"], capabilities: { responses: true },
				createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
			}],
		});
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudFeatures = [CUSTOM_MODEL_SESSIONS_FEATURE];
		function Notice() {
			task = useTaskLaunch({ projectId: "cloud-1" });
			return <>{task.agent.value}{task.modelWarning}</>;
		}
		render(<Wrap queryClient={queryClient}><Notice /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		expect(task.launchSnapshot()).toMatchObject({ agent: "codex", model: "private-model", modelConnectionId: "endpoint-2" });
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-endpoint-2" }); });
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ harness: "codex", model: "private-model", modelConnectionId: "endpoint-2" });
		// A retry of a send that ran on no endpoint repeats it exactly.
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-plain", replay: { agent: "codex", model: "gpt-5.4" } }); });
		expect(h.cloudCreateSession.mock.calls[1][1]).not.toHaveProperty("modelConnectionId");
	});

it("creates a Coder project's session only on send too, through the same create", async () => {
		const queryClient = freestyleFixture();
		h.cloudProjects[0].config = { ...h.cloudProjects[0].config, sandboxProvider: "coder" };
		h.cloudCreateSession.mockResolvedValue({ session: { id: "c-1", harness: "codex" } });
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await new Promise((resolve) => setTimeout(resolve, 800));
		expect(task.isCoderCloudProject).toBe(true);
		expect(h.cloudCreateSession).not.toHaveBeenCalled();
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-4" }); });
		expect(h.cloudCreateSession).toHaveBeenCalledOnce();
	});
});

describe("useTaskLaunch on the new chat page", () => {
	function LoadError() {
		const task = useTaskLaunch({ projectId: "__standalone__" });
		return <p>{task.remoteLoadError ?? "ready"}</p>;
	}

	it.each(["UNSUPPORTED_MODEL", "AGENT_BINARY_NOT_FOUND", "BRANCH_CHECKED_OUT_ELSEWHERE", "AGENT_AUTH_REQUIRED"])(
		"preserves the typed %s refusal for New Chat delivery handling",
		async (code) => {
			const details = { source: "daemon" };
			h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
				? { error: { code, message: "Daemon refused", details } }
				: { data: {} });
			let launch!: ReturnType<typeof useTaskLaunch>;
			function Launcher() {
				launch = useTaskLaunch({ projectId: "proj-1" });
				return null;
			}
			render(<Wrap><Launcher /></Wrap>);
			await waitFor(() => expect(launch.canSubmit).toBe(true));
			let refusal: unknown;
			await act(async () => { refusal = await launch.launch("Fix the build").catch((error: unknown) => error); });
			expect(refusal).toMatchObject({ name: "TaskCreateError", code, details });
			expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.anything());
		},
	);

	function mockSettingsDefaults(settings: Record<string, unknown>, project: Record<string, unknown> = {}) {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex"), agentReadiness("claude-code", "Claude Code")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex", "claude-code"], ...settings } };
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "catalog", allowCustom: false, refreshRecommended: false, models: [
					{ id: "gpt-a", label: "GPT A", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" },
					{ id: "gpt-b", label: "GPT B", efforts: ["low", "high"], defaultEffort: "low" },
					{ id: "gpt-c", label: "GPT C", efforts: ["low", "high"], defaultEffort: "low" },
				] } };
			}
			return { data: { status: "ok", project: { agent: "codex", config: project } } };
		});
	}

	function launcher(projectId: string) {
		const ref: { task?: ReturnType<typeof useTaskLaunch> } = {};
		function Launcher() { ref.task = useTaskLaunch({ projectId }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		return ref;
	}

	it("starts a task without a project on the Settings default agent and model before the last pick", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			__standalone__: { lastAgent: "claude-code", agents: {} },
		}));
		mockSettingsDefaults({ standaloneDefault: { agent: "codex", model: "gpt-b", effort: "high" } });
		const ref = launcher("__standalone__");
		await waitFor(() => expect(ref.task?.agent.value).toBe("codex"));
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-b"));
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("high"));
	});

	it("starts a chat without a project on the saved OpenCode 2 default with no provider connections", async () => {
		const agent = agentReadiness("opencode-v2", "OpenCode 2", { authentication: "unknown" });
		agent.authentication.reasonCode = "auth_no_connections";
		h.agentCatalog = { agents: [agent] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: [agent.id],
					standaloneDefault: { agent: agent.id, model: "opencode/big-pickle" } } };
			}
			if (path.includes("/models")) {
				return { data: { agent: agent.id, selectionMode: "catalog", allowCustom: true, refreshRecommended: false,
					models: [{ id: "opencode/big-pickle", label: "Big Pickle" }] } };
			}
			return { data: {} };
		});
		h.post.mockResolvedValue({ data: { session: { id: "standalone-1" } } });
		const ref = launcher("__standalone__");
		await waitFor(() => expect({
			agent: ref.task?.agent.value,
			model: ref.task?.turnSettings.model,
			canSubmit: ref.task?.canSubmit,
			error: ref.task?.remoteLoadError,
		}).toEqual({ agent: agent.id, model: "opencode/big-pickle", canSubmit: true, error: undefined }));
		expect(ref.task?.agentChoices).toEqual([{ id: agent.id, label: "OpenCode" }]);
		await act(async () => {
			await expect(ref.task?.launch("Say hello", { interfaceMode: "chat" })).resolves.toBe("standalone-1");
		});
		expect(h.post).toHaveBeenCalledWith("/api/v1/sessions", expect.objectContaining({
			body: expect.objectContaining({ harness: agent.id, mode: "chat", prompt: "Say hello" }),
		}));
	});

	it("falls back to the agent's own default when the Settings default model is not listed", async () => {
		mockSettingsDefaults({ standaloneDefault: { agent: "codex", model: "gpt-gone" } });
		const ref = launcher("__standalone__");
		await waitFor(() => expect(ref.task?.agent.value).toBe("codex"));
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-a"));
	});

	it("keeps the project's worker model over the agent's Settings default", async () => {
		mockSettingsDefaults({ harnessDefaults: { codex: { defaultModel: "gpt-b" } } }, { worker: { agent: "codex", agentConfig: { model: "gpt-c" } } });
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-c"));
	});

	it("leaves an untouched Settings default for the daemon, so a refused one falls back, but sends a pick", async () => {
		mockSettingsDefaults({ standaloneDefault: { agent: "codex", model: "gpt-b", effort: "high" } });
		const ref = launcher("__standalone__");
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-b"));
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("high"));
		expect(ref.task?.launchSnapshot()).toMatchObject({ agent: "codex", model: undefined, effort: undefined });
		act(() => ref.task?.chooseTurnSettings({ ...ref.task.turnSettings, model: "gpt-c" }));
		await waitFor(() => expect(ref.task?.launchSnapshot().model).toBe("gpt-c"));
	});

	it("never treats a switched-off, unavailable Settings model as a custom ID", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"],
					harnessDefaults: { codex: { defaultModel: "gpt-b", disabledModels: ["gpt-b"] } } } };
			}
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "catalog", allowCustom: true, customModelEntry: "direct", refreshRecommended: false, models: [
					{ id: "gpt-a", label: "GPT A", isDefault: true },
					{ id: "gpt-b", label: "GPT B", unavailableReason: "Needs a newer Codex" },
				] } };
			}
			return { data: { status: "ok", project: { agent: "codex", config: { worker: { agent: "codex" } } } } };
		});
		const shown: string[] = [];
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "proj-1" });
			shown.push(task.turnSettings.model ?? "");
			return null;
		}
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.turnSettings.model).toBe("gpt-a"));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(task.turnSettings.model).toBe("gpt-a");
		expect(shown).not.toContain("gpt-b");
	});

	it("falls back to the agent's default when a custom-ID catalog does not list the Settings model", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") {
				return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"], harnessDefaults: { codex: { defaultModel: "gpt-retired" } } } };
			}
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "catalog", allowCustom: true, customModelEntry: "direct", refreshRecommended: false, models: [
					{ id: "gpt-a", label: "GPT A", isDefault: true },
					{ id: "gpt-b", label: "GPT B" },
				] } };
			}
			return { data: { status: "ok", project: { agent: "codex", config: { worker: { agent: "codex" } } } } };
		});
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-a"));
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(ref.task?.turnSettings.model).toBe("gpt-a");
	});

	it("sends the shown Settings model and effort when the daemon would give this agent the project's base model", async () => {
		// The daemon applies a project's base model and effort to every agent, so
		// a Settings default left to it would lose to them on another agent.
		mockSettingsDefaults(
			{ harnessDefaults: { codex: { defaultModel: "gpt-b", defaultEffort: "high" } } },
			{ worker: { agent: "claude-code" }, agentConfig: { model: "opus", effort: "low" } },
		);
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.agent.value).toBe("claude-code"));
		act(() => ref.task?.agent.onChange("codex"));
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-b"));
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("high"));
		expect(ref.task?.launchSnapshot()).toMatchObject({ agent: "codex", model: "gpt-b", effort: "high" });
	});

	it("keeps the project's effort over the Settings effort", async () => {
		mockSettingsDefaults({ harnessDefaults: { codex: { defaultModel: "gpt-b", defaultEffort: "high" } } }, { worker: { agent: "codex", agentConfig: { effort: "low" } } });
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-b"));
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("low"));
	});

	it("applies a Settings effort saved without a model", async () => {
		mockSettingsDefaults({ harnessDefaults: { codex: { defaultEffort: "high" } } }, { worker: { agent: "codex" } });
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-a"));
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("high"));
		// The model is sent, so the daemon would not add the saved effort: it is sent with it.
		const snapshot = ref.task?.launchSnapshot();
		expect(snapshot?.effort).toBe("high");
	});

	it("sends a picked effort at the catalog default while leaving the Settings model to the daemon", async () => {
		mockSettingsDefaults({ harnessDefaults: { codex: { defaultModel: "gpt-b", defaultEffort: "high" } } }, { worker: { agent: "codex" } });
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("high"));
		act(() => ref.task?.chooseTurnSettings({ ...ref.task.turnSettings, reasoningEffort: "low" }));
		await waitFor(() => expect(ref.task?.turnSettings.reasoningEffort).toBe("low"));
		expect(ref.task?.launchSnapshot()).toMatchObject({ model: undefined, effort: "low" });
	});

	it("starts a mode-list agent on its Settings default mode", async () => {
		h.agentCatalog = { agents: [agentReadiness("amp", "Amp")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "tui", chatHarnesses: [], standaloneDefault: { agent: "amp", model: "low" } } };
			if (path.includes("/models")) {
				return { data: { agent: "amp", selectionMode: "mode", allowCustom: false, refreshRecommended: false,
					models: [{ id: "high", label: "High", isDefault: true }, { id: "low", label: "Low" }] } };
			}
			return { data: { status: "ok", project: { config: {} } } };
		});
		h.post.mockResolvedValueOnce({ data: { session: { id: "standalone-1" } } });
		render(<Wrap><TaskComposer projectId="__standalone__" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("Low"));
		fireEvent.click(screen.getByText("Start task"));
		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/sessions", expect.anything()));
		const body = h.post.mock.calls.find(([route]) => route === "/api/v1/sessions")?.[1]?.body as { model?: string; harness?: string };
		expect(body.harness).toBe("amp");
		expect(body.model).toBeUndefined();
	});

	it("puts the agent's Settings default ahead of the model last picked in a project that names none", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			"proj-1": { lastAgent: "codex", agents: { codex: { model: "gpt-c", mode: "" } } },
		}));
		mockSettingsDefaults({ harnessDefaults: { codex: { defaultModel: "gpt-b" } } }, { worker: { agent: "codex" } });
		const ref = launcher("proj-1");
		await waitFor(() => expect(ref.task?.turnSettings.model).toBe("gpt-b"));
	});

	it("gives the new chat page a project-pinned model the catalog lacks, noted, and never as its default", async () => {
		h.get.mockImplementation(async (path: string) => {
			if (path.includes("/models")) {
				return { data: { agent: "codex", selectionMode: "catalog", models: [{ id: "gpt-5.1", label: "GPT-5.1", isDefault: true }], allowCustom: false, refreshRecommended: false } };
			}
			return { data: { status: "ok", project: { config: { worker: { agent: "codex", agentConfig: { model: "gpt-5.4-mini" } } } } } };
		});
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "proj-1" });
			return null;
		}
		render(<Wrap><Launcher /></Wrap>);
		const pinned = { id: "gpt-5.4-mini", displayName: "gpt-5.4-mini", default: false, hint: "Set for this project · Codex doesn't list it for this account" };
		await waitFor(() => expect(task.chatModels).toEqual([expect.objectContaining({ id: "gpt-5.1", default: true }), pinned]));
		await waitFor(() => expect(task.turnSettings.model).toBe("gpt-5.4-mini"));
		act(() => task.chooseTurnSettings({ ...task.turnSettings, model: "gpt-5.1" }));
		await waitFor(() => expect(task.turnSettings.model).toBe("gpt-5.1"));
		expect(task.chatModels).toContainEqual(pinned);
		act(() => task.chooseTurnSettings({ ...task.turnSettings, model: "gpt-5.4-mini" }));
		await waitFor(() => expect(task.turnSettings.model).toBe("gpt-5.4-mini"));
	});

	it("says at once that Scratchpad has no ready agent", async () => {
		h.agentCatalog = { agents: [agentReadiness("goose", "Goose", { authentication: "unauthorized" })] };
		render(<Wrap><LoadError /></Wrap>);
		await screen.findByText("No agent is ready. Set one up in Settings.");
	});

	it("starts on the agent known from the last run while its checks have not finished", async () => {
		const unchecked = (id: string) => {
			const agent = agentReadiness(id, agentLabel(id), { installation: "unknown", authentication: "unknown", freshness: "stale" });
			return { ...agent, installation: { ...agent.installation, attemptedAt: null }, authentication: { ...agent.authentication, attemptedAt: null, checkedAt: null } };
		};
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "__standalone__" });
			return null;
		}
		h.agentCatalog = { agents: [unchecked("codex"), unchecked("goose")] };
		const firstRun = render(<Wrap><Launcher /></Wrap>);
		expect(task.remoteLoadError).toBeUndefined();
		expect(task.agent.value).toBe("");
		expect(task.status).toBeUndefined();
		firstRun.unmount();

		h.agentCatalog = { agents: [agentReadiness("codex", "Codex"), agentReadiness("goose", "Goose", { authentication: "unauthorized" })] };
		render(<Wrap><Launcher /></Wrap>).unmount();

		h.agentCatalog = { agents: [unchecked("codex"), unchecked("goose")] };
		const restarted = render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		expect(task.agent.value).toBe("codex");
		expect(task.remoteLoadError).toBeUndefined();
		expect(task.agentChoices).toContainEqual({ id: "codex", label: "Codex" });
		restarted.unmount();

		h.agentCatalog = { agents: [agentReadiness("codex", "Codex", { authentication: "unauthorized" }), agentReadiness("goose", "Goose", { authentication: "unauthorized" })] };
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.remoteLoadError).toBe("No agent is ready. Set one up in Settings."));
		expect(task.agent.value).toBe("");
	});

	it("drops the no-agent error once the retry of a failed first check finds an agent", async () => {
		const failed = agentReadiness("codex", "Codex", { installation: "unknown", authentication: "unknown", freshness: "stale" });
		h.agentCatalog = { agents: [{ ...failed, installation: { ...failed.installation, checkedAt: null }, authentication: { ...failed.authentication, attemptedAt: null, checkedAt: null } }] };
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "__standalone__" });
			return null;
		}
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const page = render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(task.remoteLoadError).toBe("No agent is ready. Set one up in Settings."));

		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		page.rerender(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		expect(task.remoteLoadError).toBeUndefined();
	});

	it("keeps the selected agent once a brief is typed, while other checks finish", async () => {
		const pending = agentReadiness("codex", "Codex", { installation: "unknown", authentication: "unknown", freshness: "stale" });
		const codexUnchecked = { ...pending, installation: { ...pending.installation, attemptedAt: null, checkedAt: null }, authentication: { ...pending.authentication, attemptedAt: null, checkedAt: null } };
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({ __standalone__: { lastAgent: "codex", agents: {} } }));
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "__standalone__" });
			return null;
		}
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const show = (agents: Array<ReturnType<typeof agentReadiness>>) => {
			h.agentCatalog = { agents };
			return <Wrap queryClient={queryClient}><Launcher /></Wrap>;
		};
		const goose = agentReadiness("goose", "Goose");
		const codex = agentReadiness("codex", "Codex");
		const page = render(show([codexUnchecked, goose]));
		await waitFor(() => expect(task.canSubmit).toBe(true));
		expect(task.agent.value).toBe("goose");

		act(() => task.noteBriefTyped());
		page.rerender(show([codex, goose]));
		expect(task.agent.value).toBe("goose");

		page.rerender(show([codex, agentReadiness("goose", "Goose", { authentication: "unauthorized" })]));
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		page.unmount();

		window.localStorage.removeItem("ao.agents.known.v1");
		const untyped = render(show([codexUnchecked, goose]));
		expect(task.agent.value).toBe("goose");
		untyped.rerender(show([codex, goose]));
		expect(task.agent.value).toBe("codex");
	});

	it("keeps a picked model with its agent, and drops it when that agent turns out signed out", async () => {
		const goose = agentReadiness("goose", "Goose");
		const codex = agentReadiness("codex", "Codex");
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({ __standalone__: { lastAgent: "codex", agents: {} } }));
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "__standalone__" });
			return null;
		}
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const show = (agents: Array<ReturnType<typeof agentReadiness>>) => {
			h.agentCatalog = { agents };
			return <Wrap queryClient={queryClient}><Launcher /></Wrap>;
		};
		const page = render(show([goose]));
		await waitFor(() => expect(task.canSubmit).toBe(true));
		act(() => task.chooseTurnSettings({ ...task.turnSettings, model: "goose-model" }));
		page.rerender(show([codex, goose]));
		expect(task.agent.value).toBe("goose");
		expect(task.launchSnapshot().model).toBe("goose-model");

		page.rerender(show([codex, agentReadiness("goose", "Goose", { authentication: "unauthorized" })]));
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		expect(task.launchSnapshot().model).not.toBe("goose-model");
	});

	it("says no agent is ready after ten seconds even if a slow check has not finished", async () => {
		vi.useFakeTimers();
		try {
			const pending = agentReadiness("hermes", "Hermes", { installation: "unknown", authentication: "unknown", freshness: "stale" });
			h.agentCatalog = { agents: [{ ...pending, installation: { ...pending.installation, attemptedAt: null, checkedAt: null }, authentication: { ...pending.authentication, attemptedAt: null, checkedAt: null } }] };
			let task!: ReturnType<typeof useTaskLaunch>;
			function Launcher() {
				task = useTaskLaunch({ projectId: "__standalone__" });
				return null;
			}
			const page = render(<Wrap><Launcher /></Wrap>);
			await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
			expect(task.remoteLoadError).toBeUndefined();
			await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
			expect(task.remoteLoadError).toBe("No agent is ready. Set one up in Settings.");
			page.unmount();
		} finally { vi.useRealTimers(); }
	});

	it("reports no load error for Scratchpad once an agent is ready", async () => {
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		render(<Wrap><LoadError /></Wrap>);
		await screen.findByText("ready");
	});

	it("keeps the prepared worktree a send in flight will claim when the page goes away", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } });
		h.delete.mockResolvedValue({});
		let created!: (value: unknown) => void;
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "proj-1-7" } };
			if (path === "/api/v1/orchestrators/delegate") return new Promise((done) => { created = done; });
			return { data: {} };
		});
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		const { unmount } = render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		let launched!: Promise<string>;
		act(() => { launched = task.launch("Fix it"); });
		unmount();
		expect(h.delete).not.toHaveBeenCalled();

		await waitFor(() => expect(h.post).toHaveBeenCalledWith("/api/v1/orchestrators/delegate", expect.objectContaining({
			body: expect.objectContaining({ taskPreparation: "proj-1-7" }),
		})));
		expect(h.ensureTargetedReadiness).not.toHaveBeenCalled();
		await act(async () => {
			created({ data: { workerId: "proj-1-7" } });
			await launched;
		});
		expect(h.delete).not.toHaveBeenCalledWith("/api/v1/task-preparations/{token}", { params: { path: { token: "proj-1-7" } } });
	});

	it("publishes delegate session inline without fetching it and only cancels an unclaimed preparation", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/{id}") return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } };
			return { data: {} };
		});
		h.delete.mockResolvedValue({});
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "proj-1-7" } };
			if (path === "/api/v1/orchestrators/delegate") {
				return {
					data: {
						ok: true,
						workerId: "proj-1-9",
						session: {
							id: "proj-1-9",
							projectId: "proj-1",
							status: "spawning",
							activity: "active",
							mode: "chat",
							createdAt: "2026-04-01T00:00:00Z",
							lastActivityAt: "2026-04-01T00:00:00Z",
						},
					},
				};
			}
			return { data: {} };
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["workspaces"], [{ id: "proj-1", name: "Proj 1", path: "/repo", sessions: [] }]);
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		await act(async () => {
			await task.launch("Fix it");
		});
		expect(h.get).not.toHaveBeenCalledWith("/api/v1/sessions/{sessionId}", expect.anything());
		const workspaces = queryClient.getQueryData<Array<{ id: string; sessions: Array<{ id: string }> }>>(["workspaces"]);
		expect(workspaces?.[0]?.sessions.map((s) => s.id)).toContain("proj-1-9");
		expect(h.delete).toHaveBeenCalledWith("/api/v1/task-preparations/{token}", { params: { path: { token: "proj-1-7" } } });
	});

	it("starts the selected agent in the prepared worktree and stops it when the page goes away", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } });
		h.delete.mockResolvedValue({});
		h.put.mockResolvedValue({});
		h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
			? { data: { taskPreparation: "proj-1-7" } }
			: { data: {} });
		function Launcher() {
			const task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		const { unmount } = render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		const agentRoute = ["/api/v1/task-preparations/{token}/agent", expect.objectContaining({ params: { path: { token: "proj-1-7" } } })];
		await waitFor(() => expect(h.put).toHaveBeenCalledWith(agentRoute[0], expect.objectContaining({
			params: { path: { token: "proj-1-7" } },
			body: expect.objectContaining({ agent: "claude-code" }),
		})));
		expect(h.put).toHaveBeenCalledTimes(1);
		unmount();
		await waitFor(() => expect(h.delete).toHaveBeenCalledWith(...agentRoute));
	});

	it("stops the early agent only after a start still in flight has answered", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } });
		h.delete.mockResolvedValue({});
		let answer!: (value: unknown) => void;
		h.put.mockReturnValue(new Promise((done) => { answer = done; }));
		h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
			? { data: { taskPreparation: "proj-1-7" } }
			: { data: {} });
		function Launcher() {
			const task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		const { unmount } = render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
		unmount();
		await new Promise((done) => setTimeout(done, 20));
		const agentStop = ["/api/v1/task-preparations/{token}/agent", { params: { path: { token: "proj-1-7" } } }];
		expect(h.delete).not.toHaveBeenCalledWith(...agentStop);
		await act(async () => { answer({}); });
		await waitFor(() => expect(h.delete).toHaveBeenCalledWith(...agentStop));
	});

	it("stops the early agent when a check signs it out and leaves no other", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: {} } } });
		h.delete.mockResolvedValue({});
		h.put.mockResolvedValue({});
		h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
			? { data: { taskPreparation: "proj-1-7" } }
			: { data: {} });
		function Launcher() {
			const task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const page = render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		await waitFor(() => expect(h.put).toHaveBeenCalledTimes(1));
		expect(h.delete).not.toHaveBeenCalled();

		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code", { authentication: "unauthorized" })] };
		page.rerender(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(h.delete).toHaveBeenCalledWith("/api/v1/task-preparations/{token}/agent", { params: { path: { token: "proj-1-7" } } }));
		expect(h.delete).not.toHaveBeenCalledWith("/api/v1/task-preparations/{token}", expect.anything());
	});

	it("stops the early agent when the user picks a branch of their own", async () => {
		h.agentCatalog = { agents: [agentReadiness("claude-code", "Claude Code")] };
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } });
		h.delete.mockResolvedValue({});
		h.put.mockResolvedValue({});
		h.ensureTargetedReadiness.mockResolvedValue({ agents: [] });
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/projects/{id}/tasks/prepare") return { data: { taskPreparation: "proj-1-7" } };
			if (path === "/api/v1/orchestrators/delegate") return { error: { code: "BRANCH_ALREADY_EXISTS", message: "Branch exists" } };
			return { data: {} };
		});
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}{task.canSubmit ? " ready" : ""}</p>;
		}
		render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7 ready");
		await waitFor(() => expect(h.put).toHaveBeenCalled());
		await act(async () => { await task.launch("Fix it").catch(() => undefined); });
		const agentStop = ["/api/v1/task-preparations/{token}/agent", { params: { path: { token: "proj-1-7" } } }];
		expect(h.delete).not.toHaveBeenCalledWith(...agentStop);
		act(() => { task.errorAction?.input?.onChange("my-branch"); });
		act(() => { task.errorAction?.onClick(); });
		await waitFor(() => expect(h.delete).toHaveBeenCalledWith(...agentStop));
	});

	it("prepares a listed project's worktree before the project read answers", async () => {
		h.listedProjects.push("proj-1");
		h.get.mockImplementation(() => new Promise(() => {}));
		h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
			? { data: { taskPreparation: "proj-1-7" } }
			: { data: {} });
		function Launcher() {
			const task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}</p>;
		}
		render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7");
		expect(h.post).toHaveBeenCalledWith("/api/v1/projects/{id}/tasks/prepare", { params: { path: { id: "proj-1" } } });
	});

	it("offers the next visit the worktree a page left unused", async () => {
		h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: {} } } });
		h.delete.mockResolvedValue({});
		h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
			? { data: { taskPreparation: "proj-1-7" } }
			: { data: {} });
		function Launcher() {
			const task = useTaskLaunch({ projectId: "proj-1" });
			return <p>{task.preparedSessionId || "unprepared"}</p>;
		}
		const first = render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7");
		first.unmount();
		expect(h.delete).not.toHaveBeenCalledWith("/api/v1/task-preparations/{token}", expect.anything());

		render(<Wrap><Launcher /></Wrap>);
		await screen.findByText("proj-1-7");
		const prepares = h.post.mock.calls.filter(([path]) => path === "/api/v1/projects/{id}/tasks/prepare");
		expect(prepares).toHaveLength(1);
		expect(h.delete).not.toHaveBeenCalledWith("/api/v1/task-preparations/{token}", expect.anything());
	});

	it("keeps the newer left worktree when an older request answers late", async () => {
		const now = vi.spyOn(Date, "now");
		try {
			now.mockReturnValue(1_000_000);
			h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: {} } } });
			h.delete.mockResolvedValue({});
			let answerFirst!: (token: string) => void;
			let prepares = 0;
			h.post.mockImplementation(async (path: string) => {
				if (path !== "/api/v1/projects/{id}/tasks/prepare") return { data: {} };
				prepares += 1;
				if (prepares === 1) return new Promise((done) => { answerFirst = (token) => done({ data: { taskPreparation: token } }); });
				return { data: { taskPreparation: "proj-1-8" } };
			});
			function Launcher() {
				const task = useTaskLaunch({ projectId: "proj-1" });
				return <p>{task.preparedSessionId || "unprepared"}</p>;
			}
			// The first page leaves while its request is still out.
			const first = render(<Wrap><Launcher /></Wrap>);
			await waitFor(() => expect(prepares).toBe(1));
			first.unmount();

			// A later page gets its own preparation and leaves it unused.
			now.mockReturnValue(1_000_000 + 60_000);
			const second = render(<Wrap><Launcher /></Wrap>);
			await screen.findByText("proj-1-8");
			second.unmount();

			// The first request answers last.
			await act(async () => { answerFirst("proj-1-7"); });
			expect(h.delete).toHaveBeenCalledWith("/api/v1/task-preparations/{token}", { params: { path: { token: "proj-1-7" } } });
			expect(h.delete).not.toHaveBeenCalledWith("/api/v1/task-preparations/{token}", { params: { path: { token: "proj-1-8" } } });

			render(<Wrap><Launcher /></Wrap>);
			await screen.findByText("proj-1-8");
		} finally {
			now.mockRestore();
		}
	});

	it("counts a kept worktree's reuse window from the page's last use of it", async () => {
		const now = vi.spyOn(Date, "now");
		try {
			now.mockReturnValue(1_000_000);
			h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: {} } } });
			h.delete.mockResolvedValue({});
			h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
				? { data: { taskPreparation: "proj-1-7" } }
				: { data: {} });
			let used: ((token: string, at: number) => void) | undefined;
			function Launcher() {
				const task = useTaskLaunch({ projectId: "proj-1" });
				used = task.notePreparationUsed;
				return <p>{task.preparedSessionId || "unprepared"}</p>;
			}
			const first = render(<Wrap><Launcher /></Wrap>);
			await screen.findByText("proj-1-7");
			// The page read the worktree's files three minutes in, which restarted
			// the host's expiry, then left.
			used?.("proj-1-7", 1_000_000 + 3 * 60_000);
			first.unmount();

			// Six minutes after it was made, but three after its last use.
			now.mockReturnValue(1_000_000 + 6 * 60_000);
			render(<Wrap><Launcher /></Wrap>);
			await screen.findByText("proj-1-7");
			const prepares = h.post.mock.calls.filter(([path]) => path === "/api/v1/projects/{id}/tasks/prepare");
			expect(prepares).toHaveLength(1);
			expect(h.delete).not.toHaveBeenCalledWith("/api/v1/task-preparations/{token}", expect.anything());
		} finally {
			now.mockRestore();
		}
	});

	it("releases a left worktree too old to offer and prepares a new one", async () => {
		const now = vi.spyOn(Date, "now");
		try {
			now.mockReturnValue(1_000_000);
			h.get.mockResolvedValue({ data: { status: "ok", project: { id: "proj-1", config: {} } } });
			h.delete.mockResolvedValue({});
			let next = 7;
			h.post.mockImplementation(async (path: string) => path === "/api/v1/projects/{id}/tasks/prepare"
				? { data: { taskPreparation: `proj-1-${next++}` } }
				: { data: {} });
			function Launcher() {
				const task = useTaskLaunch({ projectId: "proj-1" });
				return <p>{task.preparedSessionId || "unprepared"}</p>;
			}
			const first = render(<Wrap><Launcher /></Wrap>);
			await screen.findByText("proj-1-7");
			first.unmount();

			now.mockReturnValue(1_000_000 + 4 * 60_000);
			render(<Wrap><Launcher /></Wrap>);
			await screen.findByText("proj-1-8");
			expect(h.delete).toHaveBeenCalledWith("/api/v1/task-preparations/{token}", { params: { path: { token: "proj-1-7" } } });
		} finally {
			now.mockRestore();
		}
	});
});

describe("Chat launch permission capability boundary", () => {
	it.each(["proj-1", "__standalone__"])("preserves Unreal's omitted harness policy for direct and replay launches in %s", async (projectId) => {
		h.realPermissionDiscovery = true;
		h.agentCatalog = { agents: [agentReadiness("unreal-agent", "Unreal Agent")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["unreal-agent"], agent: "unreal-agent" } };
			if (path === "/api/v1/agents/chat/permission-modes") return { data: { agents: [{ agent: "unreal-agent", modes: ["bypass-permissions"] }] } };
			if (path.includes("/models")) return { data: { models: [], allowCustom: true, selectionMode: "text" } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "unreal-agent" } } } } };
		});
		h.post.mockResolvedValue({ data: { session: { id: "standalone-1" }, workerId: "proj-1-1" } });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		await waitFor(() => expect(task.approvalModes).toEqual(["bypass-permissions"]));
		const replay = task.launchSnapshot();
		expect(replay.approvalMode).toBeUndefined();
		const path = projectId === "__standalone__" ? "/api/v1/sessions" : "/api/v1/orchestrators/delegate";
		await act(async () => { await task.launch("use harness default"); });
		await act(async () => { await task.launch("replay harness default", { replay }); });
		const launches = h.post.mock.calls.filter(([route]) => route === path);
		expect(launches).toHaveLength(2);
		for (const [, options] of launches) expect(options.body).not.toHaveProperty("approvalMode");
		act(() => task.chooseTurnSettings({ ...task.turnSettings, approvalMode: "bypass-permissions" }));
		expect(task.launchSnapshot().approvalMode).toBe("bypass-permissions");
		await act(async () => { await task.launch("explicit policy"); });
		expect(h.post).toHaveBeenLastCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "bypass-permissions" }) }));
	});
	it.each([
		{ permissions: undefined, shown: "bypass-permissions" },
		{ permissions: "accept-edits", shown: "accept-edits" },
	])("shows $shown for a project set to $permissions when the app-wide default is bypass", async ({ permissions, shown }) => {
		h.post.mockResolvedValue({ data: {} });
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"], harnessDefaults: { "claude-code": { permissions: "bypass-permissions" } } } };
			if (path.includes("/models")) return { data: { models: [], allowCustom: true, selectionMode: "text" } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code", agentConfig: { permissions } } } } } };
		});
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId: "proj-1" }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		await waitFor(() => expect(task.turnSettings.approvalMode).toBe(shown));
		expect(task.launchSnapshot().approvalMode).toBeUndefined();
	});
	it("waits for this computer's settings before a launch, so the default it shows is the one the daemon applies", async () => {
		let loadSettings!: (value: unknown) => void;
		const settingsRead = new Promise((resolve) => { loadSettings = resolve; });
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return settingsRead;
			if (path.includes("/models")) return { data: { models: [], allowCustom: true, selectionMode: "text" } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } };
		});
		h.post.mockResolvedValue({ data: {} });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId: "proj-1" }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(task.canSubmit).toBe(false);
		loadSettings({ data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code"], harnessDefaults: { "claude-code": { permissions: "bypass-permissions" } } } });
		await waitFor(() => expect(task.canSubmit).toBe(true));
		expect(task.turnSettings.approvalMode).toBe("bypass-permissions");
	});
	it.each(["proj-1", "__standalone__"])("uses Kimi native permissions and preserves the chosen policy when switching back in %s", async (projectId) => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex", "kimi"], agent: "codex" } };
			if (path.includes("/models")) return { data: { models: [], allowCustom: true, selectionMode: "text" } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "codex", agentConfig: { permissions: "auto" } } } } } };
		});
		h.post.mockResolvedValue({ data: { session: { id: "standalone-1" }, workerId: "proj-1-1" } });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		act(() => task.switchAgent("codex"));
		act(() => task.chooseTurnSettings({ ...task.turnSettings, approvalMode: "accept-edits" }));
		expect(task.turnSettings.approvalMode).toBe("accept-edits");
		const path = projectId === "__standalone__" ? "/api/v1/sessions" : "/api/v1/orchestrators/delegate";
		await act(async () => { await task.launch("supported permissions"); });
		expect(h.post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "accept-edits" }) }));
		act(() => task.switchAgent("kimi"));
		await waitFor(() => expect(task.agent.value).toBe("kimi"));
		expect(task.approvalModes).toEqual(["default"]);
		expect(task.turnSettings.approvalMode).toBe("default");
		expect(task.launchSnapshot().approvalMode).toBe("default");
		await act(async () => { await task.launch("hello"); });
		expect(h.post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "default" }) }));
		act(() => task.switchAgent("codex"));
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		expect(task.approvalModes).toContain("auto");
		expect(task.turnSettings.approvalMode).toBe("accept-edits");
		act(() => task.chooseTurnSettings({ ...task.turnSettings, approvalMode: "auto" }));
		await act(async () => { await task.launch("back on auto"); });
		expect(h.post).toHaveBeenCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ approvalMode: "auto" }) }));
	});
});

describe("Chat launch starting settings", () => {
	it.each(["proj-1", "__standalone__"])("starts a Claude Code chat with the Fast mode and auto-compaction picked in %s", async (projectId) => {
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["claude-code", "codex"], agent: "claude-code" } };
			if (path.includes("/models")) {
				return { data: { agent: "claude-code", selectionMode: "catalog", allowCustom: true, models: [
					{ id: "opus", label: "Opus", isDefault: true, supportsFast: true },
					{ id: "sonnet", label: "Sonnet" },
				] } };
			}
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "claude-code" } } } } };
		});
		h.post.mockResolvedValue({ data: { session: { id: "standalone-1" }, workerId: "proj-1-1" } });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		act(() => task.switchAgent("claude-code"));
		await waitFor(() => expect(task.chatModels.find((model) => model.id === "opus")?.supportsFast).toBe(true));
		expect(task.autoCompact).toEqual(expect.objectContaining({ value: undefined, beforeStart: true }));
		const path = projectId === "__standalone__" ? "/api/v1/sessions" : "/api/v1/orchestrators/delegate";

		// Nothing picked sends nothing: the agent's own defaults apply.
		await act(async () => { await task.launch("defaults"); });
		const plain = h.post.mock.calls.filter(([route]) => route === path).at(-1)?.[1];
		expect(plain?.body).not.toHaveProperty("fastMode");
		expect(plain?.body).not.toHaveProperty("autoCompactWindow");

		act(() => task.chooseTurnSettings({ ...task.turnSettings, fastMode: true }));
		act(() => task.autoCompact?.onChange("1m"));
		expect(task.turnSettings.fastMode).toBe(true);
		expect(task.autoCompact?.value).toBe("1m");
		const replay = task.launchSnapshot();
		expect(replay).toEqual(expect.objectContaining({ fastMode: true, autoCompactWindow: "1m" }));
		await act(async () => { await task.launch("picked"); });
		expect(h.post).toHaveBeenLastCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ fastMode: true, autoCompactWindow: "1m" }) }));

		// A model without Fast mode drops it; a retry repeats what was sent.
		act(() => task.chooseTurnSettings({ ...task.turnSettings, model: "sonnet", fastMode: undefined }));
		expect(task.turnSettings.fastMode).toBeUndefined();
		await act(async () => { await task.launch("retry", { replay }); });
		expect(h.post).toHaveBeenLastCalledWith(path, expect.objectContaining({ body: expect.objectContaining({ fastMode: true, autoCompactWindow: "1m" }) }));

		// Another agent starts with its own defaults.
		act(() => task.switchAgent("codex"));
		await waitFor(() => expect(task.agent.value).toBe("codex"));
		expect(task.autoCompact).toBeUndefined();
		await act(async () => { await task.launch("codex"); });
		const codex = h.post.mock.calls.filter(([route]) => route === path).at(-1)?.[1];
		expect(codex?.body).not.toHaveProperty("fastMode");
		expect(codex?.body).not.toHaveProperty("autoCompactWindow");
	});

	it.each(["agy", "cursor"])("omits separate effort for variant-based harness %s even when passed or remembered", async (harness) => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			"proj-1": { lastAgent: harness, agents: { [harness]: { model: "gemini-4-neon-high", mode: "", effort: "high" } } },
		}));
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: [harness, "codex"], agent: harness } };
			if (path.includes("/models")) {
				return {
					data: {
						agent: harness,
						selectionMode: "catalog",
						allowCustom: false,
						models: [
							{ id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", isDefault: true },
							{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
						],
					},
				};
			}
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: harness } } } } };
		});
		h.post.mockResolvedValue({ data: { session: { id: "s-1" }, workerId: "proj-1-1" } });
		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher() { task = useTaskLaunch({ projectId: "proj-1" }); return null; }
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(task.canSubmit).toBe(true));
		act(() => task.switchAgent(harness, { model: "gemini-4-neon-high", effort: "high" }));
		expect(task.turnSettings.model).toBe("gemini-4-neon-high");
		expect(task.turnSettings.reasoningEffort).toBeUndefined();
		expect(task.launchSnapshot().effort).toBeUndefined();
		await act(async () => { await task.launch("run variant model"); });
		const delegate = h.post.mock.calls.filter(([route]) => route === "/api/v1/orchestrators/delegate").at(-1)?.[1];
		expect(delegate?.body).toMatchObject({ agent: harness, model: "gemini-4-neon-high" });
		expect(delegate?.body).not.toHaveProperty("effort");
	});
});

describe("Chat launch permission discovery recovery", () => {
	it.each(["omitted agent", "failed request"])("keeps the terminal retry reachable after %s", async (discovery) => {
		h.realPermissionDiscovery = true;
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		let answerPermissions!: (value: unknown) => void;
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"] } };
			if (path === "/api/v1/agents/chat/permission-modes") return new Promise((resolve) => { answerPermissions = resolve; });
			if (path.includes("/models")) return { data: { agent: "codex", selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { agent: "codex", config: {} } } };
		});
		const delegate = vi.fn(async (options: { body: { mode?: string } }) => options.body.mode === "tui"
			? { data: { workerId: "terminal-recovery" } }
			: { error: { code: "CHAT_DRIVER_INCOMPATIBLE", message: "Codex Chat needs a newer agent version." } });
		h.post.mockImplementation(async (path: string, options) => path === "/api/v1/orchestrators/delegate" ? delegate(options) : { data: {} });
		const onCreated = vi.fn();
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={onCreated} /></Wrap>);
		await waitFor(() => expect(answerPermissions).toEqual(expect.any(Function)));
		fireEvent.change(task(), { target: { value: "Recover this launch" } });
		expect(startTask()).toBeDisabled();
		expect(delegate).not.toHaveBeenCalled();
		await act(async () => { answerPermissions(discovery === "omitted agent"
			? { data: { agents: [] } }
			: { error: { message: "Permission discovery temporarily unavailable" } }); });
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		await screen.findByText("Codex Chat needs a newer agent version.");
		fireEvent.click(await screen.findByRole("button", { name: "Create as Terminal UI" }));
		await waitFor(() => expect(onCreated).toHaveBeenCalledWith("terminal-recovery"));
		expect(delegate).toHaveBeenCalledTimes(2);
		expect(delegate.mock.calls[0][0].body.mode).toBeUndefined();
		expect(delegate.mock.calls[1][0].body.mode).toBe("tui");
	});
});

describe("Chat launch with an agent too old for Chat", () => {
	it("asks to update the agent to the version Chat needs and starts that update", async () => {
		h.agentCatalog = { agents: [agentReadiness("copilot", "GitHub Copilot")] };
		let jobStatus = "running";
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["copilot"] } };
			if (path === "/api/v1/agents/install-jobs") {
				return { data: { jobs: [jobStatus === "failed"
					? { target: "copilot", status: "failed", error: "npm exited with code 1", startedAt: "2026-12-20T10:00:00Z" }
					: { target: "copilot", status: "failed", error: "an earlier run failed", startedAt: "2026-12-20T09:00:00Z" }] } };
			}
			if (path === "/api/v1/agents/{agent}/update-advisory") {
				return { data: { agentId: "copilot", status: "behind_latest", currentVersion: "1.0.80", latestVersion: "1.0.99", maintenanceMethod: "npm" } };
			}
			if (path.includes("/models")) return { data: { agent: "copilot", selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { agent: "copilot", config: {} } } };
		});
		const install = vi.fn(async (_options: unknown) => ({ data: { target: "copilot", status: "running", startedAt: "2026-12-20T10:00:00Z" } }));
		h.post.mockImplementation(async (path: string, options) => {
			if (path === "/api/v1/orchestrators/delegate") return { error: { code: "CHAT_AGENT_UPDATE_REQUIRED", message: "too old", details: { agent: "copilot", minimumVersion: "1.0.93", installedVersion: "1.0.80" } } };
			if (path === "/api/v1/agents/{agent}/install") return install(options);
			return { data: {} };
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		fireEvent.change(task(), { target: { value: "Fix the bug" } });
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		await screen.findByText("Update GitHub Copilot to version v1.0.93 to use Chat.");
		fireEvent.click(screen.getByRole("button", { name: "Update" }));
		await screen.findByText("Updating GitHub Copilot. Start the task again once it finishes.");
		expect(install).toHaveBeenCalledWith(expect.objectContaining({ body: { method: "npm", operation: "update", expectedVersion: "1.0.99" } }));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByText("an earlier run failed")).not.toBeInTheDocument();
		jobStatus = "failed";
		await screen.findByText("npm exited with code 1", undefined, { timeout: 3000 });
	});

	it.each([
		["lost the run", () => ({ data: { jobs: [] } })],
		["stopped answering", () => ({ error: { message: "daemon unavailable" } })],
	])("calls an update interrupted when the daemon %s and offers Update again", async (_case, readJobs) => {
		h.agentCatalog = { agents: [agentReadiness("copilot", "GitHub Copilot")] };
		const jobReads = vi.fn(readJobs);
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["copilot"] } };
			if (path === "/api/v1/agents/install-jobs") return jobReads();
			if (path === "/api/v1/agents/{agent}/update-advisory") {
				return { data: { agentId: "copilot", status: "behind_latest", currentVersion: "1.0.80", latestVersion: "1.0.99", maintenanceMethod: "npm" } };
			}
			if (path.includes("/models")) return { data: { agent: "copilot", selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { agent: "copilot", config: {} } } };
		});
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/orchestrators/delegate") return { error: { code: "CHAT_AGENT_UPDATE_REQUIRED", message: "too old", details: { agent: "copilot", minimumVersion: "1.0.93" } } };
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "copilot", status: "waiting_for_idle", startedAt: "2026-12-20T10:00:00Z" } };
			return { data: {} };
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		fireEvent.change(task(), { target: { value: "Fix the bug" } });
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		fireEvent.click(await screen.findByRole("button", { name: "Update" }));
		await screen.findByText("Updating GitHub Copilot. Start the task again once it finishes.");
		await waitFor(() => expect(jobReads).toHaveBeenCalled());
		expect(screen.getByText("Updating GitHub Copilot. Start the task again once it finishes.")).toBeInTheDocument();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
		try {
			await screen.findByText("The GitHub Copilot update stopped before it finished. Update again to retry.", undefined, { timeout: 3000 });
			expect(screen.getByRole("button", { name: "Update" })).toBeInTheDocument();
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps watching an update while the window is hidden and polling pauses", async () => {
		h.agentCatalog = { agents: [agentReadiness("copilot", "GitHub Copilot")] };
		const jobReads = vi.fn(() => ({ data: { jobs: [{ target: "copilot", status: "running", startedAt: "2026-12-20T10:00:00Z" }] } }));
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["copilot"] } };
			if (path === "/api/v1/agents/install-jobs") return jobReads();
			if (path === "/api/v1/agents/{agent}/update-advisory") {
				return { data: { agentId: "copilot", status: "behind_latest", currentVersion: "1.0.80", latestVersion: "1.0.99", maintenanceMethod: "npm" } };
			}
			if (path.includes("/models")) return { data: { agent: "copilot", selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { agent: "copilot", config: {} } } };
		});
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/orchestrators/delegate") return { error: { code: "CHAT_AGENT_UPDATE_REQUIRED", message: "too old", details: { agent: "copilot", minimumVersion: "1.0.93" } } };
			if (path === "/api/v1/agents/{agent}/install") return { data: { target: "copilot", status: "waiting_for_idle", startedAt: "2026-12-20T10:00:00Z" } };
			return { data: {} };
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		fireEvent.change(task(), { target: { value: "Fix the bug" } });
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		fireEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(jobReads).toHaveBeenCalled());
		act(() => focusManager.setFocused(false));
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 31_000);
		try {
			await new Promise((resolve) => setTimeout(resolve, 1_500));
			expect(screen.getByText("Updating GitHub Copilot. Start the task again once it finishes.")).toBeInTheDocument();
			const reads = jobReads.mock.calls.length;
			act(() => focusManager.setFocused(true));
			await waitFor(() => expect(jobReads.mock.calls.length).toBeGreaterThan(reads), { timeout: 3000 });
			expect(screen.getByText("Updating GitHub Copilot. Start the task again once it finishes.")).toBeInTheDocument();
		} finally {
			clock.mockRestore();
			focusManager.setFocused(undefined);
		}
	});

	it("keeps a newer launch's result when an earlier update finishes late", async () => {
		h.agentCatalog = { agents: [agentReadiness("copilot", "GitHub Copilot")] };
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["copilot"] } };
			if (path === "/api/v1/agents/{agent}/update-advisory") {
				return { data: { agentId: "copilot", status: "behind_latest", currentVersion: "1.0.80", latestVersion: "1.0.99", maintenanceMethod: "npm" } };
			}
			if (path.includes("/models")) return { data: { agent: "copilot", selectionMode: "text", models: [], allowCustom: true } };
			return { data: { status: "ok", project: { agent: "copilot", config: {} } } };
		});
		let finishInstall!: (value: unknown) => void;
		const delegate = vi.fn()
			.mockResolvedValueOnce({ error: { code: "CHAT_AGENT_UPDATE_REQUIRED", message: "too old", details: { agent: "copilot", minimumVersion: "1.0.93" } } })
			.mockResolvedValueOnce({ error: { code: "INTERNAL", message: "The second launch failed." } });
		h.post.mockImplementation(async (path: string) => {
			if (path === "/api/v1/orchestrators/delegate") return delegate();
			if (path === "/api/v1/agents/{agent}/install") return new Promise((resolve) => { finishInstall = resolve; });
			return { data: {} };
		});
		render(<Wrap><TaskComposer projectId="proj-1" onCreated={vi.fn()} /></Wrap>);
		fireEvent.change(task(), { target: { value: "Fix the bug" } });
		await waitFor(() => expect(startTask()).toBeEnabled());
		fireEvent.click(startTask());
		fireEvent.click(await screen.findByRole("button", { name: "Update" }));
		await waitFor(() => expect(finishInstall).toEqual(expect.any(Function)));
		fireEvent.click(startTask());
		await screen.findByText("The second launch failed.");
		await act(async () => { finishInstall({ data: { target: "copilot", status: "running" } }); });
		expect(screen.getByText("The second launch failed.")).toBeInTheDocument();
		expect(screen.queryByText("Updating GitHub Copilot. Start the task again once it finishes.")).not.toBeInTheDocument();
	});
});

// Bring-your-own compute follows the Coder flow: no per-task compute choice;
// a refused create is worded and points where it is fixed.
describe("useTaskLaunch compute refusals", () => {
	let task!: ReturnType<typeof useTaskLaunch>;
	function Launcher() {
		task = useTaskLaunch({ projectId: "cloud-1" });
		return <p>{task.canSubmit ? "ready" : "loading"}</p>;
	}
	function fixture() {
		const queryClient = cloudFixture("codex");
		h.cloudOfferingLoaded = true;
		h.cloudDefaultProvider = "freestyle";
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([{ id: "gpt-5.6-sol", displayName: "Sol", default: true }]));
		h.cloudCreateSession.mockResolvedValue({ session: { id: "s-1", harness: "codex" } });
		return queryClient;
	}

	it("sends no compute of its own: the control plane places the task", async () => {
		const queryClient = fixture();
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-1" }); });
		expect(h.cloudCreateSession.mock.calls[0][1]).not.toHaveProperty("computeConnectionId");
	});

	it("points an admin to Settings > Compute when the org's own compute refuses, with the control plane's reason", async () => {
		const queryClient = fixture();
		h.cloudCreateSession.mockRejectedValue(new CloudCpError("Prepare the compute account before starting sessions on it.", { status: 409, code: "COMPUTE_NOT_PREPARED" }));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		let outcome: unknown;
		await act(async () => { outcome = await task.launch("Fix the bug", { clientRequestId: "req-1" }).catch((error: unknown) => error); });
		expect(outcome).toMatchObject({ name: "TaskCreateError", code: "COMPUTE_NOT_PREPARED", status: 409 });
		await waitFor(() => expect(task.error).toBe("Prepare the compute account before starting sessions on it."));
		expect(task.errorAction?.label).toBe("Open Compute settings");
		act(() => task.errorAction?.onClick());
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "compute" });
	});

	it("offers a member no way to Settings > Compute, which is for owners and admins", async () => {
		const queryClient = fixture();
		h.cloudOrgRole = "member";
		h.cloudCreateSession.mockRejectedValue(new CloudCpError("Validate the compute connection before starting sessions on it.", { status: 409, code: "COMPUTE_CONNECTION_INVALID" }));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-1" }).catch(() => undefined); });
		await waitFor(() => expect(task.error).toBe("Validate the compute connection before starting sessions on it."));
		expect(task.errorAction).toBeUndefined();
	});

	it("says a task is out of usage credits, and offers Top up", async () => {
		const queryClient = fixture();
		h.cloudCreateSession.mockRejectedValueOnce(new CloudCpError("credits", { status: 402, code: "CREDITS_REQUIRED", details: { usage: "byoc" } }));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-1" }).catch(() => undefined); });
		await waitFor(() => expect(task.error).toBe("Not enough usage credits. Top up to run this."));
		expect(task.errorAction?.label).toBe("Top up");
		act(() => task.errorAction?.onClick());
		expect(h.routerNavigate).toHaveBeenCalledWith({ to: "/usage", search: { scope: "cloud", view: "aoCloud" }, state: { usageRequest: expect.any(Number) } });
	});

	// Past the plan's usage limit on the Orchestrator VM, the refusal says so.
	it("says the plan's limit is reached when credits can't cover running past it", async () => {
		const queryClient = fixture();
		h.cloudCreateSession.mockRejectedValueOnce(new CloudCpError("past the limit", {
			status: 402, code: "CREDITS_REQUIRED", details: { balanceMinutes: 0, neededMinutes: 10, usage: "overflow", limit: "WINDOW_LIMIT_REACHED" },
		}));
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await screen.findByText("ready");
		await act(async () => { await task.launch("Fix the bug", { clientRequestId: "req-1" }).catch(() => undefined); });
		await waitFor(() => expect(task.error).toBe("Your plan's usage limit is reached, and your credits don't cover running past it. Top up to continue."));
		expect(task.errorAction?.label).toBe("Top up");
	});
});

describe("useTaskLaunch untouched effort defaults across model and project switches", () => {
	it("does not shadow a project's default effort after visiting a model without effort support", async () => {
		h.post.mockResolvedValue({ data: {} });
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"], agent: "codex" } };
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						allowCustom: false,
						models: [
							{ id: "model-with-effort", label: "Model With Effort", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
							{ id: "model-no-effort", label: "Model Without Effort", efforts: [] },
						],
					},
				};
			}
			if (init?.params?.path?.id === "proj-no-effort") {
				return { data: { status: "ok", project: { id: "proj-no-effort", config: { worker: { agent: "codex", agentConfig: { model: "model-no-effort" } } } } } };
			}
			return { data: { status: "ok", project: { id: "proj-high", config: { worker: { agent: "codex", agentConfig: { model: "model-with-effort", effort: "high" } } } } } };
		});

		let task!: ReturnType<typeof useTaskLaunch>;
		function Launcher({ projectId }: { projectId: string }) {
			task = useTaskLaunch({ projectId });
			return null;
		}
		const view = render(<Wrap><Launcher projectId="proj-high" /></Wrap>);
		await waitFor(() => expect(task.effort.value).toBe("high"));

		view.rerender(<Wrap><Launcher projectId="proj-no-effort" /></Wrap>);
		await waitFor(() => expect(task.model.value).toBe("model-no-effort"));
		expect(task.effort.value).toBe("");

		view.rerender(<Wrap><Launcher projectId="proj-high" /></Wrap>);
		await waitFor(() => expect(task.model.value).toBe("model-with-effort"));
		expect(task.effort.value).toBe("high");

		act(() => task.model.onModelChange("model-no-effort"));
		expect(task.effort.value).toBe("");
		expect(task.showEffort).toBe(false);

		act(() => task.model.onModelChange("model-with-effort"));
		expect(task.effort.value).toBe("high");
		expect(task.showEffort).toBe(true);
	});

	it("reflects the entered Cloud project's default immediately after moving from a local project with an untouched remembered model", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			"proj-local": { lastAgent: "codex", agents: { codex: { model: "gpt-local-saved", mode: "" } } },
		}));
		const queryClient = cloudFixture("codex", { model: "c1-model" });
		h.cloudListUserAgentModels.mockResolvedValue(releaseCatalog([
			{ id: "c1-model", displayName: "C1 Model", default: false },
			{ id: "gpt-local-saved", displayName: "GPT Local Saved", default: false },
		], "0.165.0"));
		h.agentCatalog = { agents: [agentReadiness("codex", "Codex")] };
		localProjects({}, {
			codex: [
				{ id: "gpt-default", label: "GPT Default", isDefault: true },
				{ id: "gpt-local-saved", label: "GPT Local Saved" },
			],
		});
		const { rerender } = render(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("C1 Model"));

		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="proj-local" onCreated={vi.fn()} /></Wrap>);
		await waitFor(() => expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("GPT Local Saved"));

		rerender(<Wrap queryClient={queryClient}><TaskComposer projectId="cloud-1" onCreated={vi.fn()} /></Wrap>);
		expect(screen.getByRole("button", { name: "Model" })).toHaveTextContent("C1 Model");
		await waitForTaskReady();
		fireEvent.change(task(), { target: { value: "Send Cloud default" } });
		fireEvent.click(startTask());
		await waitFor(() => expect(h.cloudCreateSession).toHaveBeenCalled());
		expect(h.cloudCreateSession.mock.calls[0][1]).toMatchObject({ projectId: "cloud-1", model: "c1-model" });
	});

	it("validates remembered effort against a switched project's model even when modelTouched is false", async () => {
		window.localStorage.setItem("ao.taskComposer.preferences.v1", JSON.stringify({
			"proj-a": { lastAgent: "codex", agents: { codex: { model: "", mode: "", effort: "high" } } },
		}));
		h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
			? { data: { workerId: "worker-1" } }
			: { data: { taskPreparation: "" } });
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"], agent: "codex" } };
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						allowCustom: false,
						models: [
							{ id: "model-with-effort", label: "Model With Effort", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
							{ id: "model-no-effort", label: "Model Without Effort", efforts: [] },
						],
					},
				};
			}
			if (init?.params?.path?.id === "proj-b") {
				return { data: { status: "ok", project: { id: "proj-b", config: { worker: { agent: "codex", agentConfig: { model: "model-no-effort" } } } } } };
			}
			return { data: { status: "ok", project: { id: "proj-a", config: { worker: { agent: "codex" } } } } };
		});

		let launched!: ReturnType<typeof useTaskLaunch>;
		function Launcher({ projectId }: { projectId: string }) {
			launched = useTaskLaunch({ projectId });
			return null;
		}
		const view = render(<Wrap><Launcher projectId="proj-a" /></Wrap>);
		await waitFor(() => expect(launched.effort.value).toBe("high"));

		view.rerender(<Wrap><Launcher projectId="proj-b" /></Wrap>);
		await waitFor(() => expect(launched.model.value).toBe("model-no-effort"));
		expect(launched.effort.value).toBe("");
		expect(launched.showEffort).toBe(false);

		view.rerender(<Wrap><Launcher projectId="proj-a" /></Wrap>);
		await waitFor(() => expect(launched.model.value).toBe("model-with-effort"));
		expect(launched.effort.value).toBe("high");
		await act(async () => { await launched.launch("Run on project A"); });
		expect(delegated()[0]).toMatchObject({ projectId: "proj-a", effort: "high" });

		view.rerender(<Wrap><Launcher projectId="proj-b" /></Wrap>);
		await waitFor(() => expect(launched.model.value).toBe("model-no-effort"));
		expect(launched.effort.value).toBe("");
		expect(launched.showEffort).toBe(false);
		await act(async () => { await launched.launch("Run on project B"); });
		expect(delegated()[1]).toMatchObject({ projectId: "proj-b", agent: "codex" });
		expect(delegated()[1]).not.toHaveProperty("effort");
	});

	it("validates untouched project effort against a switched project's model and restores it on a compatible model", async () => {
		h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
			? { data: { workerId: "worker-1" } }
			: { data: { taskPreparation: "" } });
		h.get.mockImplementation(async (path: string, init?: { params?: { path?: Record<string, string> } }) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"], agent: "codex" } };
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						selectionMode: "catalog",
						allowCustom: false,
						models: [
							{ id: "model-high", label: "Model High", isDefault: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" },
							{ id: "model-low", label: "Model Low", efforts: ["low"] },
						],
					},
				};
			}
			if (init?.params?.path?.id === "proj-b") {
				return { data: { status: "ok", project: { id: "proj-b", config: { worker: { agent: "codex", agentConfig: { model: "model-low", effort: "high" } } } } } };
			}
			return { data: { status: "ok", project: { id: "proj-a", config: { worker: { agent: "codex", agentConfig: { model: "model-high", effort: "high" } } } } } };
		});

		let launched!: ReturnType<typeof useTaskLaunch>;
		function Launcher({ projectId }: { projectId: string }) {
			launched = useTaskLaunch({ projectId });
			return null;
		}
		const view = render(<Wrap><Launcher projectId="proj-a" /></Wrap>);
		await waitFor(() => expect(launched.effort.value).toBe("high"));
		expect(launched.turnSettings.reasoningEffort).toBe("high");

		view.rerender(<Wrap><Launcher projectId="proj-b" /></Wrap>);
		await waitFor(() => expect(launched.model.value).toBe("model-low"));
		expect(launched.effort.value).toBe("low");
		expect(launched.turnSettings.reasoningEffort).toBe("low");
		expect(launched.launchSnapshot().effort).toBe("low");

		view.rerender(<Wrap><Launcher projectId="proj-a" /></Wrap>);
		await waitFor(() => expect(launched.model.value).toBe("model-high"));
		expect(launched.effort.value).toBe("high");
		expect(launched.turnSettings.reasoningEffort).toBe("high");

		view.rerender(<Wrap><Launcher projectId="proj-b" /></Wrap>);
		await waitFor(() => expect(launched.model.value).toBe("model-low"));
		expect(launched.effort.value).toBe("low");
		expect(launched.turnSettings.reasoningEffort).toBe("low");

		act(() => launched.model.onModelChange("model-high"));
		expect(launched.model.value).toBe("model-high");
		expect(launched.effort.value).toBe("high");
		expect(launched.turnSettings.reasoningEffort).toBe("high");

		act(() => launched.model.onModelChange("model-low"));
		expect(launched.effort.value).toBe("low");
		expect(launched.turnSettings.reasoningEffort).toBe("low");
		await act(async () => { await launched.launch("Run on low-effort model"); });
		expect(delegated()[0]).toMatchObject({ projectId: "proj-b", effort: "low" });
	});

	it("seeds the conversation cache only when the created session commits in Chat mode", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let nextReply: { workerId: string; session?: { id: string; projectId: string; mode: "tui" | "chat"; harness?: string } } = {
			workerId: "worker-missing",
		};
		h.post.mockImplementation(async (path: string) => path === "/api/v1/orchestrators/delegate"
			? { data: nextReply }
			: { data: { taskPreparation: "" } });
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"], agent: "codex" } };
			if (path.includes("/models")) return { data: { agent: "codex", selectionMode: "catalog", allowCustom: false, models: [{ id: "gpt-6", label: "GPT-6", isDefault: true }] } };
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "codex" } } } } };
		});

		let launched!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			launched = useTaskLaunch({ projectId: "proj-1" });
			return null;
		}
		render(<Wrap queryClient={queryClient}><Launcher /></Wrap>);
		await waitFor(() => expect(launched.effectiveInterface).toBe("chat"));

		await act(async () => { await launched.launch("No session returned"); });
		expect(queryClient.getQueryData(["conversation", "worker-missing"])).toBeUndefined();

		nextReply = { workerId: "worker-tui", session: { id: "worker-tui", projectId: "proj-1", mode: "tui" } };
		await act(async () => { await launched.launch("Fell back to TUI"); });
		expect(queryClient.getQueryData(["conversation", "worker-tui"])).toBeUndefined();

		nextReply = { workerId: "worker-chat", session: { id: "worker-chat", projectId: "proj-1", mode: "chat", harness: "codex" } };
		await act(async () => { await launched.launch("Started in Chat"); });
		expect(queryClient.getQueryState(["conversation", "worker-chat"])).toMatchObject({
			dataUpdatedAt: 0,
			isInvalidated: true,
			data: {
				pages: [expect.objectContaining({
					sessionId: "worker-chat",
					harness: "codex",
					mode: "chat",
					items: [expect.objectContaining({ kind: "message", role: "user", text: "Started in Chat" })],
				})],
			},
		});
	});

	it("offers unverified effort choices in New Task for a gateway provider catalog", async () => {
		h.post.mockResolvedValue({ data: { taskPreparation: "" } });
		h.get.mockImplementation(async (path: string) => {
			if (path === "/api/v1/settings") return { data: { defaultSessionMode: "chat", chatHarnesses: ["codex"], agent: "codex" } };
			if (path.includes("/models")) {
				return {
					data: {
						agent: "codex",
						source: "provider",
						customEndpoint: true,
						selectionMode: "catalog",
						allowCustom: true,
						models: [{ id: "gateway-model", label: "Gateway Model", isDefault: true }],
					},
				};
			}
			return { data: { status: "ok", project: { id: "proj-1", config: { worker: { agent: "codex" } } } } };
		});

		let launched!: ReturnType<typeof useTaskLaunch>;
		function Launcher() {
			launched = useTaskLaunch({ projectId: "proj-1" });
			return null;
		}
		render(<Wrap><Launcher /></Wrap>);
		await waitFor(() => expect(launched.effort.options).toEqual(["low", "medium", "high"]));
		expect(launched.showEffort).toBe(true);
		expect(launched.catalogSource).toBe("provider");
		expect(launched.customEndpointCatalog).toBe(true);
	});
});
