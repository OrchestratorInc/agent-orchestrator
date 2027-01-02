import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { ProjectInstructionsSettings } from "./ProjectInstructionsSettings";
import { useUiStore } from "../stores/ui-store";

const { getMock, patchMock, hostGetMock, hostPatchMock } = vi.hoisted(() => ({ getMock: vi.fn(), patchMock: vi.fn(), hostGetMock: vi.fn(), hostPatchMock: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/api-client")>(),
	apiClient: { GET: getMock, PATCH: patchMock },
}));
vi.mock("../lib/host-clients", async (importOriginal) => {
	const hosts = ["box-a", "box-b"];
	return {
		...await importOriginal<typeof import("../lib/host-clients")>(),
		connectedHosts: () => hosts,
		clientForHost: (hostId: string) => ({
			GET: () => hostGetMock(hostId),
			PATCH: (path: string, init: unknown) => hostPatchMock(hostId, path, init),
		}),
	};
});

function renderInstructions(projectId = "p", onSaveState?: (state: ProjectSettingsSaveState) => void) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<ProjectInstructionsSettings projectId={projectId} onSaveState={onSaveState} />
		</QueryClientProvider>,
	);
}

describe("ProjectInstructionsSettings", () => {
	beforeEach(() => {
		let storedProject = {
			id: "p",
			name: "Example",
			kind: "git",
			config: {
				agentRules: "Skip local full builds.",
				agentRulesFile: "docs/worker.md",
				orchestratorRules: "Keep PRs small.",
				autoReview: true,
				env: { KEEP: "1" },
			} as Record<string, unknown>,
		};
		getMock.mockReset().mockImplementation(async () => ({
			data: { status: "ok", project: storedProject },
		}));
		patchMock.mockReset().mockImplementation(async (_path: unknown, init?: { body?: { agentRules?: string; orchestratorRules?: string } }) => {
			const nextConfig = { ...storedProject.config };
			if (init?.body?.agentRules !== undefined) {
				if (init.body.agentRules === "") delete nextConfig.agentRules;
				else nextConfig.agentRules = init.body.agentRules;
			}
			if (init?.body?.orchestratorRules !== undefined) {
				if (init.body.orchestratorRules === "") delete nextConfig.orchestratorRules;
				else nextConfig.orchestratorRules = init.body.orchestratorRules;
			}
			storedProject = { ...storedProject, config: nextConfig };
			return { data: { project: storedProject } };
		});
	});

	it("loads worker and orchestrator instructions and patches updates atomically", async () => {
		const onSaveState = vi.fn();
		renderInstructions("p", onSaveState);

		const workerRules = await screen.findByLabelText("Worker instructions");
		const orchRules = screen.getByLabelText("Orchestrator instructions");

		expect(workerRules).toHaveValue("Skip local full builds.");
		expect(orchRules).toHaveValue("Keep PRs small.");
		expect(screen.queryByRole("button", { name: "Save changes" })).not.toBeInTheDocument();

		await userEvent.clear(workerRules);
		await userEvent.type(workerRules, "Do not run local CI checks.");
		await userEvent.clear(orchRules);
		await userEvent.tab();

		await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(2));
		expect(patchMock).toHaveBeenNthCalledWith(1, "/api/v1/projects/{id}/instructions", {
			params: { path: { id: "p" } },
			body: { agentRules: "Do not run local CI checks." },
		});
		expect(patchMock).toHaveBeenNthCalledWith(2, "/api/v1/projects/{id}/instructions", {
			params: { path: { id: "p" } },
			body: { orchestratorRules: "" },
		});
		await waitFor(() => expect(workerRules).toHaveValue("Do not run local CI checks."));
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false }));
	});

	it("shows an error alert when saving fails", async () => {
		patchMock.mockResolvedValue({ error: { error: { code: "INVALID_PROJECT_INSTRUCTIONS", message: "invalid project instructions" } } });
		renderInstructions("p");

		const workerRules = await screen.findByLabelText("Worker instructions");
		await userEvent.type(workerRules, " Extra.");
		await userEvent.tab();

		expect(await screen.findByRole("alert")).toHaveTextContent("invalid project instructions");
	});

	it("ignores whitespace-only changes on empty rules and resets save state on unmount", async () => {
		getMock.mockResolvedValue({
			data: { status: "ok", project: { id: "p", name: "Example", kind: "git", config: {} } },
		});
		const onSaveState = vi.fn();
		const { unmount } = renderInstructions("p", onSaveState);

		const workerRules = await screen.findByLabelText("Worker instructions");
		await userEvent.type(workerRules, "   ");
		await userEvent.tab();
		expect(patchMock).not.toHaveBeenCalled();

		await userEvent.type(workerRules, "Avoid local builds.");
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: true }));

		unmount();
		expect(onSaveState).toHaveBeenLastCalledWith({ phase: "idle" });
	});

	it("syncs fresher server instructions after a background refetch when the form is clean", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ProjectInstructionsSettings projectId="p" />
			</QueryClientProvider>,
		);

		expect(await screen.findByLabelText("Worker instructions")).toHaveValue("Skip local full builds.");

		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "p",
					name: "Example",
					kind: "git",
					config: { agentRules: "Updated from CLI." },
				},
			},
		});
		await client.invalidateQueries({ queryKey: ["project", "p"] });

		await waitFor(() => expect(screen.getByLabelText("Worker instructions")).toHaveValue("Updated from CLI."));
	});

	it("keeps the editor mounted and preserves drafts when a background refetch fails", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const onSaveState = vi.fn();
		render(
			<QueryClientProvider client={client}>
				<ProjectInstructionsSettings projectId="p" onSaveState={onSaveState} />
			</QueryClientProvider>,
		);

		const workerRules = await screen.findByLabelText("Worker instructions");
		await userEvent.type(workerRules, " Unsaved edit.");
		expect(workerRules).toHaveValue("Skip local full builds. Unsaved edit.");

		getMock.mockResolvedValue({ error: { error: { code: "DAEMON_UNAVAILABLE", message: "daemon offline" } } });
		await client.invalidateQueries({ queryKey: ["project", "p"] });

		expect(await screen.findByRole("alert")).toHaveTextContent("daemon offline");
		expect(screen.getByLabelText("Worker instructions")).toHaveValue("Skip local full builds. Unsaved edit.");
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: true }));
	});

	it("applies a deferred upstream update once the user reverts a dirty edit", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ProjectInstructionsSettings projectId="p" />
			</QueryClientProvider>,
		);

		const workerRules = await screen.findByLabelText("Worker instructions");
		await userEvent.clear(workerRules);
		await userEvent.type(workerRules, "Local draft.");

		getMock.mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "p",
					name: "Example",
					kind: "git",
					config: { agentRules: "Remote update.", orchestratorRules: "Keep PRs small." },
				},
			},
		});
		await client.invalidateQueries({ queryKey: ["project", "p"] });
		// Dirty edit stays intact while user is still editing.
		expect(workerRules).toHaveValue("Local draft.");

		// Reverting to the previously saved value makes the form clean, so the deferred remote update now applies.
		await userEvent.clear(workerRules);
		await userEvent.type(workerRules, "Skip local full builds.");
		await waitFor(() => expect(workerRules).toHaveValue("Remote update."));
	});

	it("omits unchanged fields on save so a worker-only edit preserves a concurrent orchestrator update", async () => {
		renderInstructions("p");

		const workerRules = await screen.findByLabelText("Worker instructions");
		const orchRules = screen.getByLabelText("Orchestrator instructions");
		expect(orchRules).toHaveValue("Keep PRs small.");

		// Simulate MCP updating orchestrator rules on the server while the user only edits worker rules.
		const concurrentProject = {
			id: "p",
			name: "Example",
			kind: "git",
			config: {
				agentRules: "Only worker changed.",
				orchestratorRules: "Updated via MCP.",
			},
		};
		patchMock.mockResolvedValueOnce({ data: { project: concurrentProject } });
		getMock.mockResolvedValue({ data: { status: "ok", project: concurrentProject } });

		await userEvent.clear(workerRules);
		await userEvent.type(workerRules, "Only worker changed.");
		await userEvent.tab();

		await waitFor(() => expect(patchMock).toHaveBeenCalledOnce());
		expect(patchMock).toHaveBeenCalledWith("/api/v1/projects/{id}/instructions", {
			params: { path: { id: "p" } },
			body: { agentRules: "Only worker changed." },
		});
		await waitFor(() => expect(orchRules).toHaveValue("Updated via MCP."));
		expect(workerRules).toHaveValue("Only worker changed.");
	});

	it("keeps saved instructions when an older refresh finishes after the save", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><ProjectInstructionsSettings projectId="p" /></QueryClientProvider>);
		const worker = await screen.findByLabelText("Worker instructions");
		await userEvent.clear(worker);
		await userEvent.type(worker, "New worker.");
		let finishRefresh!: (value: unknown) => void;
		getMock.mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
		const refresh = client.invalidateQueries({ queryKey: ["project", "p"] });
		await waitFor(() => expect(finishRefresh).toBeDefined());
		await userEvent.tab();
		await waitFor(() => expect(client.getQueryData(["project", "p"])).toMatchObject({ config: { agentRules: "New worker." } }));
		await act(async () => {
			finishRefresh({ data: { status: "ok", project: { id: "p", name: "Example", config: { agentRules: "Stale worker." } } } });
			await refresh;
		});
		expect(worker).toHaveValue("New worker.");
		expect(client.getQueryData(["project", "p"])).toMatchObject({ config: { agentRules: "New worker." } });
	});

	it("never mixes instructions between hosts that hold the same project id", async () => {
		useUiStore.setState({ remoteHosts: true });
		const rules: Record<string, string> = { "box-a": "Alpha rules.", "box-b": "Beta rules." };
		const projectOn = (hostId: string) => ({ id: "p", name: hostId, kind: "git", config: { agentRules: rules[hostId] } });
		hostGetMock.mockReset().mockImplementation(async (hostId: string) => ({ data: { status: "ok", project: projectOn(hostId) } }));
		hostPatchMock.mockReset().mockImplementation(async (hostId: string, _path: string, init: { body: { agentRules: string } }) => {
			rules[hostId] = init.body.agentRules;
			return { data: { project: projectOn(hostId) } };
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const view = (hostId?: string) => <QueryClientProvider client={client}><ProjectInstructionsSettings projectId="p" hostId={hostId} /></QueryClientProvider>;
		const worker = () => screen.findByLabelText("Worker instructions");
		const { rerender } = render(view());
		expect(await worker()).toHaveValue("Skip local full builds.");

		rerender(view("box-a"));
		expect(await worker()).toHaveValue("Alpha rules.");
		await userEvent.type(await worker(), " Saved.");
		await userEvent.tab();
		await waitFor(() => expect(hostPatchMock).toHaveBeenCalledWith("box-a", "/api/v1/projects/{id}/instructions", {
			params: { path: { id: "p" } },
			body: { agentRules: "Alpha rules. Saved." },
		}));
		await waitFor(async () => expect(await worker()).toHaveValue("Alpha rules. Saved."));
		await userEvent.type(await worker(), " Draft.");

		rerender(view("box-b"));
		expect(await worker()).toHaveValue("Beta rules.");
		rerender(view());
		expect(await worker()).toHaveValue("Skip local full builds.");
		expect(hostPatchMock).toHaveBeenCalledOnce();
		expect(patchMock).not.toHaveBeenCalled();
	});

	it("still saves the other instructions on an older host that refuses reviewer instructions", async () => {
		useUiStore.setState({ remoteHosts: true });
		let config: Record<string, string> = { agentRules: "Host worker.", reviewerRules: "From the CLI." };
		const project = () => ({ id: "p", name: "box", kind: "git", config });
		hostGetMock.mockReset().mockImplementation(async () => ({ data: { status: "ok", project: project() } }));
		hostPatchMock.mockReset().mockImplementation(async (_hostId: string, _path: string, { body }: { body: Record<string, string> }) => {
			if ("reviewerRules" in body) return { error: { error: "bad_request", code: "INVALID_JSON", message: "Invalid JSON body" } };
			config = { ...config, ...body };
			return { data: { project: project() } };
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={client}><ProjectInstructionsSettings projectId="p" hostId="box-a" /></QueryClientProvider>);

		const reviewer = await screen.findByLabelText("Reviewer instructions");
		await userEvent.type(reviewer, " Edited.");
		await userEvent.tab();
		expect(await screen.findByRole("alert")).toHaveTextContent("older Orchestrator that can't save reviewer instructions");
		await userEvent.type(screen.getByLabelText("Worker instructions"), " Edited.");
		await userEvent.tab();
		await waitFor(() => expect(config.agentRules).toBe("Host worker. Edited."));
		expect(reviewer).toHaveValue("From the CLI. Edited.");
	});
});
