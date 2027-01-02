import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CLOUD_HOST_ID } from "./cloud/mapping";
import { forgetCloudAccountCaches } from "./cloud/accountCaches";
import { cachedAgentCatalog } from "./cloud/modelCatalog";
import AgentSheetRoute from "../app/sheets/agent";
import ModelSheetRoute from "../app/sheets/model";

const fixture = vi.hoisted(() => ({
	hostId: "local",
	config: { hostId: "local" } as { hostId: string } | null,
	org: "team",
	client: { listAgentModels: vi.fn() },
	api: { getAgents: vi.fn(), refreshAgents: vi.fn(), getAgentModels: vi.fn(), refreshAgentModels: vi.fn() },
}));
vi.mock("expo-router", () => ({
	Stack: { Screen: "Screen" }, useRouter: () => ({}),
	useLocalSearchParams: () => ({ hostId: fixture.hostId, projectId: "project", agentId: "codex" }),
}));
vi.mock("./store", () => {
	const snapshot = () => ({ currentHostId: "local", config: fixture.config });
	return {
		useAppSelector: (select: (state: unknown) => unknown) => select(snapshot()),
		useAppSnapshot: () => snapshot,
		hostConfig: (state: ReturnType<typeof snapshot>, host?: string) => !host || host === state.config?.hostId ? state.config : null,
	};
});
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ org: { id: fixture.org }, client: fixture.client }) }));
vi.mock("./api", () => fixture.api);
vi.mock("./AgentPickerSheet", () => ({ AgentPickerSheet: "Agents" }));
vi.mock("./ModelPickerSheet", () => ({ ModelPickerSheet: "Models" }));
vi.mock("./RouteErrorBoundary", () => ({ SheetErrorBoundary: () => null }));
vi.mock("./backNavigation", () => ({ backOr: vi.fn() }));
vi.mock("./haptics", () => ({ haptics: { error: vi.fn() } }));

let renderer: ReactTestRenderer;
const sheet = () => renderer.root.findByType("Models" as never).props;
const model = () => sheet().catalog?.models[0]?.id;
const catalog = (id: string) => ({ models: [{ id, label: id, displayName: id, default: true }] });
const render = () => act(async () => renderer.update(<ModelSheetRoute />));

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.config = { hostId: "local" };
	fixture.hostId = "local";
	fixture.org = "team";
});
afterEach(() => {
	act(() => renderer.unmount());
	forgetCloudAccountCaches();
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

it("keeps a refreshed local harness list when its initial read finishes late", async () => {
	const agents = (id: string) => {
		const rows = [{ id, label: id, authStatus: "authorized" }];
		return { installed: rows, supported: rows, authorized: rows };
	};
	const old = Promise.withResolvers<unknown>();
	fixture.api.getAgents.mockReturnValueOnce(old.promise);
	fixture.api.refreshAgents.mockResolvedValueOnce(agents("codex"));
	await act(async () => { renderer = create(<AgentSheetRoute />); });
	const picker = () => renderer.root.findByType("Agents" as never).props;
	await act(async () => picker().onRefresh());
	await act(async () => old.resolve(agents("cursor")));
	expect(picker().agents.map((agent: { id: string }) => agent.id)).toEqual(["codex"]);
});

it("keeps polling a cold paired catalog when refresh supersedes the initial discovery", async () => {
	const old = Promise.withResolvers<unknown>();
	fixture.api.getAgentModels.mockReturnValueOnce(old.promise).mockResolvedValueOnce(catalog("discovered"));
	fixture.api.refreshAgentModels.mockResolvedValueOnce({ models: [], refreshState: "refreshing" });
	await act(async () => { renderer = create(<ModelSheetRoute />); });
	await act(async () => sheet().onRefresh());
	await act(async () => old.resolve(catalog("stale")));
	expect(model()).toBe("discovered");
	expect(fixture.api.getAgentModels.mock.calls[0][3].aborted).toBe(true);
	expect(fixture.api.getAgentModels.mock.calls[1][3].aborted).toBe(false);
});

it.each(["local", CLOUD_HOST_ID])("keeps the newest %s model list through late reads, failures and retry", async (hostId) => {
	fixture.hostId = hostId;
	const cloud = hostId === CLOUD_HOST_ID;
	const initial = cloud ? fixture.client.listAgentModels : fixture.api.getAgentModels;
	const refresh = cloud ? fixture.client.listAgentModels : fixture.api.refreshAgentModels;
	const late = Promise.withResolvers<unknown>();
	initial.mockReturnValueOnce(late.promise);
	refresh.mockResolvedValueOnce(catalog("fresh")).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(catalog("recovered"));
	await act(async () => { renderer = create(<ModelSheetRoute />); });
	await act(async () => sheet().onRefresh());
	expect(model()).toBe("fresh");
	await act(async () => late.resolve(catalog("stale")));
	expect(model()).toBe("fresh");
	await act(async () => sheet().onRefresh());
	expect(sheet().error).toBeTruthy();
	expect(model()).toBe("fresh");
	await act(async () => sheet().onRefresh());
	expect(sheet().error).toBeUndefined();
	expect(model()).toBe("recovered");
	if (cloud) {
		expect(cachedAgentCatalog("team", "codex")?.models[0].id).toBe("recovered");
		expect(fixture.api.getAgentModels).not.toHaveBeenCalled();
	} else {
		expect(initial).toHaveBeenCalledWith(fixture.config, "codex", "project", expect.any(AbortSignal));
		expect(fixture.client.listAgentModels).not.toHaveBeenCalled();
	}
});

it("keeps model refreshes in their own environment through local → cloud → local and reconnect", async () => {
	const local = Promise.withResolvers<unknown>();
	const cloud = Promise.withResolvers<unknown>();
	const returning = Promise.withResolvers<unknown>();
	fixture.api.getAgentModels.mockResolvedValueOnce(catalog("local")).mockReturnValueOnce(returning.promise);
	fixture.api.refreshAgentModels.mockReturnValueOnce(local.promise);
	fixture.client.listAgentModels.mockResolvedValueOnce(catalog("cloud")).mockReturnValueOnce(cloud.promise);
	await act(async () => { renderer = create(<ModelSheetRoute />); });
	act(() => { void sheet().onRefresh(); });
	fixture.hostId = CLOUD_HOST_ID;
	await render();
	await act(async () => local.resolve(catalog("old local")));
	expect(model()).toBe("cloud");
	act(() => { void sheet().onRefresh(); });
	fixture.hostId = "local";
	await render();
	expect(model()).toBeUndefined();
	await act(async () => returning.resolve(catalog("returned")));
	await act(async () => cloud.reject(new Error("offline")));
	expect(sheet().error).toBeUndefined();
	expect(model()).toBe("returned");
	fixture.config = null;
	await render();
	expect(model()).toBe("returned");
	fixture.api.getAgentModels.mockResolvedValueOnce(catalog("reconnected"));
	fixture.config = { hostId: "local" };
	await render();
	expect(model()).toBe("reconnected");
});

it("ends a pull refresh when the connection drops and keeps the last list until recovery", async () => {
	const refresh = Promise.withResolvers<unknown>();
	fixture.api.getAgentModels.mockResolvedValueOnce(catalog("last")).mockResolvedValueOnce(catalog("new"));
	fixture.api.refreshAgentModels.mockReturnValueOnce(refresh.promise);
	await act(async () => { renderer = create(<ModelSheetRoute />); });
	act(() => { void sheet().onRefresh(); });
	expect(sheet().refreshing).toBe(true);
	fixture.config = null;
	await render();
	await act(async () => refresh.resolve(catalog("late")));
	expect(sheet().refreshing).toBe(false);
	expect(model()).toBe("last");
	fixture.config = { hostId: "local" };
	await render();
	expect(model()).toBe("new");
});

it.each(["local", CLOUD_HOST_ID])("ignores a refresh callback from the previous %s picker", async (hostId) => {
	fixture.hostId = hostId;
	const other = hostId === "local" ? CLOUD_HOST_ID : "local";
	fixture.api.getAgentModels.mockResolvedValue(catalog("local"));
	fixture.api.refreshAgentModels.mockResolvedValue(catalog("stale"));
	fixture.client.listAgentModels.mockResolvedValueOnce(catalog(CLOUD_HOST_ID)).mockResolvedValue(catalog("stale"));
	await act(async () => { renderer = create(<ModelSheetRoute />); });
	const stale = sheet().onRefresh;
	fixture.hostId = other;
	await render();
	await act(async () => stale());
	expect(model()).toBe(other);
	expect(fixture.api.refreshAgentModels).not.toHaveBeenCalled();
	expect(fixture.client.listAgentModels).toHaveBeenCalledOnce();
});
