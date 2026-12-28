import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), cloudModels: vi.fn() }));
vi.mock("../../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/api-client")>()),
	apiClient: { GET: api.get, POST: api.post },
}));

vi.mock("../../hooks/useCloudCp", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../hooks/useCloudCp")>();
	return {
		useCloudCp: () => ({ ...original.useCloudCp(), ready: true, baseUrl: "https://cloud.test", client: { listUserAgentModels: api.cloudModels, listUserProviderConnections: async () => ({ providerConnections: [] }) } }),
	};
});

import { CloudCpError } from "../../lib/cloud-cp";
import { AgentModelField } from "./ProjectAgentRoleControls";

const MODELS_ROUTE = "/api/v1/agents/{agent}/models";
const modelRequests = () => api.get.mock.calls.filter(([url]) => url === MODELS_ROUTE);

function renderField(agentId: string, variant: "task" | "settings") {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const noop = () => {};
	return render(
		<QueryClientProvider client={client}>
			<AgentModelField role="worker" variant={variant} agentId={agentId} projectId="" model="" mode="" effort=""
				onModelChange={noop} onModeChange={noop} onEffortChange={noop} onValidityChange={noop} />
		</QueryClientProvider>,
	);
}

describe("AgentModelField", () => {
	beforeEach(() => {
		// The daemon's answer for a models request that names no agent.
		api.get.mockReset().mockImplementation(async (url: string) => url === MODELS_ROUTE
			? { data: undefined, error: { code: "AGENT_REQUIRED", message: "agent is required" } }
			: { data: undefined, error: undefined });
		api.cloudModels.mockReset();
		api.post.mockReset().mockResolvedValue({ data: undefined, error: undefined });
	});

	// A form can open before any agent resolves (no project default and no agent
	// confirmed ready). Asking for that empty agent's models only earns an
	// "agent is required" error under a field the user has not touched.
	it.each(["task", "settings"] as const)("requests no models and shows no error until an agent is chosen (%s)", async (variant) => {
		renderField("", variant);

		// Let the settings read settle so a models request would have been made.
		await waitFor(() => expect(api.get).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(modelRequests()).toEqual([]);
		expect(screen.queryByText("agent is required")).not.toBeInTheDocument();
	});

	it("requests the chosen agent's models", async () => {
		api.get.mockImplementation(async (url: string) => url === MODELS_ROUTE
			? { data: { agentId: "codex", models: [], selectionMode: "catalog", allowCustom: false, customModelEntry: "none" }, error: undefined }
			: { data: undefined, error: undefined });

		renderField("codex", "task");

		await waitFor(() => expect(modelRequests().length).toBeGreaterThan(0));
		expect(modelRequests()[0]?.[1]?.params?.path).toEqual({ agent: "codex" });
	});

	describe("Settings model source", () => {
		const local = { data: { agentId: "codex", selectionMode: "catalog", allowCustom: true, models: [{ id: "local", label: "Local model" }] } };
		const cloud = { source: "worker", models: [{ id: "cloud", displayName: "Cloud model" }] };

		function mount(cloudProject: boolean) {
			const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const change = vi.fn();
			const changeTuning = vi.fn();
			const field = (inCloud: boolean) => (
				<QueryClientProvider client={client}>
					<AgentModelField role="worker" agentId="codex" projectId="" cloudOrgId={inCloud ? "org" : undefined}
						followCatalogDefaults={!inCloud} allowCustomFallback={inCloud} model="" mode="" effort=""
						onModelChange={change} onModeChange={changeTuning} onEffortChange={changeTuning} onValidityChange={vi.fn()} />
				</QueryClientProvider>
			);
			const view = render(field(cloudProject));
			const user = userEvent.setup();
			const open = async (label: string) => {
				const trigger = screen.getByRole("button", { name: "Worker model" });
				await waitFor(() => expect(trigger).toBeEnabled());
				await user.click(trigger);
				await screen.findByRole("menuitem", { name: label });
				const search = screen.getByRole("searchbox");
				expect(search).toHaveValue("");
				return search;
			};
			const refresh = async (inCloud: boolean) => {
				const pending = Promise.withResolvers<unknown>();
				const request = inCloud ? api.cloudModels : api.post;
				request.mockReturnValueOnce(pending.promise);
				await user.click(screen.getByRole("menuitem", { name: "Refresh models" }));
				expect(await screen.findByRole("menuitem", { name: /Refreshing/ })).toHaveAttribute("aria-disabled", "true");
				return () => act(async () => pending.resolve(inCloud ? cloud : local));
			};
			return { user, client, change, changeTuning, open, refresh, switchTo: (inCloud: boolean) => view.rerender(field(inCloud)) };
		}

		beforeEach(() => {
			api.get.mockImplementation(async (url: string) => url === MODELS_ROUTE ? local : { data: undefined });
			api.cloudModels.mockResolvedValue(cloud);
		});

		it.each(["local", "cloud"])("isolates an unfinished %s refresh across an environment switch", async (source) => {
			const fromCloud = source === "cloud";
			const { user, open, refresh, switchTo, change, changeTuning } = mount(fromCloud);
			const search = await open(fromCloud ? "Cloud model" : "Local model");
			await user.type(search, "missing");
			switchTo(fromCloud);
			expect(screen.getByRole("searchbox")).toBe(search);
			expect(search).toHaveValue("missing");
			const completeOld = await refresh(fromCloud);
			switchTo(!fromCloud);
			expect(screen.queryByRole("menu")).not.toBeInTheDocument();
			const nextSearch = await open(fromCloud ? "Local model" : "Cloud model");
			await user.type(nextSearch, "missing");
			const completeNew = await refresh(!fromCloud);
			await completeOld();
			expect(nextSearch).toHaveValue("missing");
			expect(screen.getByRole("menuitem", { name: /Refreshing/ })).toHaveAttribute("aria-disabled", "true");
			await completeNew();
			await screen.findByRole("menuitem", { name: "Refresh models" });
			expect(screen.queryByText("Retry refresh")).not.toBeInTheDocument();
			expect(change).not.toHaveBeenCalled();
			expect(changeTuning).not.toHaveBeenCalled();
			await user.clear(nextSearch);
			await user.type(nextSearch, "model{Enter}");
			expect(change).toHaveBeenCalledExactlyOnceWith(fromCloud ? "local" : "cloud");
		});

		it("resets the picker only when an open cloud project changes between its catalog and local fallback", async () => {
			const catalog = { queryKey: ["cloud-agent-models"] };
			const legacy = new CloudCpError("Old server", { status: 404 });
			api.cloudModels.mockRejectedValueOnce(legacy);
			const { client, user, open, refresh } = mount(true);
			await waitFor(() => expect(modelRequests().length).toBeGreaterThan(0));
			const search = await open("Local model");
			await user.type(search, "missing");
			const refetch = Promise.withResolvers<never>();
			api.cloudModels.mockReturnValueOnce(refetch.promise);
			let settled!: Promise<void>;
			await act(async () => { settled = client.invalidateQueries(catalog); });
			await waitFor(() => expect(client.isFetching(catalog)).toBe(1));
			expect(search).toHaveFocus();
			await act(async () => { refetch.reject(legacy); await settled; });
			expect(screen.getByRole("searchbox")).toBe(search);
			expect(search).toHaveValue("missing");
			const completeFallback = await refresh(false);
			await act(async () => { await client.invalidateQueries(catalog); });
			await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
			const cloudSearch = await open("Cloud model");
			await user.type(cloudSearch, "different");
			await completeFallback();
			await act(async () => { await client.invalidateQueries(catalog); });
			expect(screen.getByRole("searchbox")).toHaveValue("different");
			api.cloudModels.mockRejectedValueOnce(legacy);
			await act(async () => { await client.resetQueries(catalog); });
			await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
			await open("Local model");
		});
	});
});
