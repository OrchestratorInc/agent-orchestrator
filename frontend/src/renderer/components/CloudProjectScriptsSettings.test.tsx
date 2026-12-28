import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { CloudProjectScriptsSettings } from "./ProjectScriptsSettings";
import { TooltipProvider } from "./ui/tooltip";

const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	patch: vi.fn(),
	status: vi.fn(),
	defaultProvider: "coder",
	features: [] as string[],
	offering: vi.fn(),
	org: { id: "org-1", role: "admin" } as { id: string; role?: string },
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { getProject: mocks.get, updateProjectSettings: mocks.patch, getProjectSetupSnapshot: mocks.status }, ready: true, baseUrl: "https://cloud.test" }),
}));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: (...args: unknown[]) => { mocks.offering(...args); return { defaultProvider: mocks.defaultProvider, features: mocks.features }; } }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: mocks.org }) }));

const project = (config: Record<string, unknown>) => ({
	id: "p", orgId: "org-1", displayName: "alice", repositoryUrl: "https://github.com/acme/alice", defaultBranch: "main",
	config, createdAt: "2026-10-13T00:00:00Z", updatedAt: "2026-10-13T00:00:00Z",
});
const stored = {
	coder: { templateId: "t-1", workspaceNamePrefix: "alice" },
	worker: { agent: "claude-code" },
	postCreate: ["npm ci"],
	preRemove: ["docker compose -p \"ao-$AO_SESSION_ID\" down"],
};

beforeEach(() => {
	mocks.defaultProvider = "coder";
	mocks.features = [];
	mocks.offering.mockReset();
	mocks.org = { id: "org-1", role: "admin" };
	mocks.get.mockReset().mockResolvedValue({ project: project(stored) });
	mocks.status.mockReset().mockResolvedValue({ state: "none" });
	mocks.patch.mockReset().mockImplementation((_org: string, _id: string, body: { config: Record<string, unknown> }) =>
		Promise.resolve({ project: project({ ...stored, ...body.config }) }));
});

function renderScripts(onSaveState?: (state: { phase: string; dirty?: boolean }) => void) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return render(<QueryClientProvider client={client}><CloudProjectScriptsSettings projectId="p" cloudOrgId="org-1" onSaveState={onSaveState} /></QueryClientProvider>, { wrapper: TooltipProvider });
}

it("saves Setup without writing back unchanged Cleanup", async () => {
	renderScripts();
	expect(await screen.findByLabelText("Step 1")).toHaveValue("npm ci");
	expect(screen.getByText(/before the agent begins working/)).toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Add step" }));
	fireEvent.change(screen.getByLabelText("Step 2"), { target: { value: "docker compose -p \"ao-$AO_SESSION_ID\" up -d" } });
	await userEvent.click(screen.getByRole("tab", { name: "Cleanup" }));
	expect(screen.getByLabelText("Step 1")).toHaveValue("docker compose -p \"ao-$AO_SESSION_ID\" down");
	// The local daemon's retry has no Cloud equivalent, and Coder runs Cleanup.
	expect(screen.queryByRole("button", { name: "Retry cleanup" })).toBeNull();
	expect(screen.queryByText(/deleted without it/)).toBeNull();
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	// Settings merge objects but replace arrays: coder, worker and the rest stay as stored.
	expect(mocks.patch).toHaveBeenCalledWith("org-1", "p", {
		config: {
			postCreate: ["npm ci", "docker compose -p \"ao-$AO_SESSION_ID\" up -d"],
		},
	});
	await waitFor(() => expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled());
});

it("clears a list by saving it empty", async () => {
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Cleanup" }));
	fireEvent.change(screen.getByLabelText("Step 1"), { target: { value: "" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2]).toEqual({ config: { preRemove: [] } });
});

it("does not say Cleanup is skipped for a project on Freestyle or Docker, which run it", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	for (const provider of ["freestyle", "docker"]) {
		mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: provider }) });
		const { unmount } = renderScripts();
		await userEvent.click(await screen.findByRole("tab", { name: "Cleanup" }));
		expect(screen.getByLabelText("Step 1")).toBeInTheDocument();
		expect(screen.queryByText(/deleted without it/)).toBeNull();
		unmount();
	}
});

it("says Cleanup does not run for a project on a provider without it", async () => {
	// A project pinned to a provider that has no Cleanup run, with no Coder
	// config, is deleted without it whatever the org default is.
	mocks.defaultProvider = "coder";
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "createos" }) });
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Cleanup" }));
	// Freestyle is named the Orchestrator VM wherever a person reads it.
	expect(screen.getByText(/Cleanup runs before Orchestrator deletes a Coder, Orchestrator VM or Docker workspace/)).toBeInTheDocument();
});

it("reports unsaved edits as dirty without the autosave Saving state, and lists the variables plainly", async () => {
	const states: { phase: string; dirty?: boolean }[] = [];
	renderScripts((state) => states.push(state));
	fireEvent.change(await screen.findByLabelText("Step 1"), { target: { value: "npm ci --prefer-offline" } });
	await waitFor(() => expect(states.at(-1)).toMatchObject({ phase: "idle", dirty: true }));
	expect(states.some((state) => state.phase === "pending")).toBe(false);
	expect(screen.queryByText("Unsaved changes")).toBeNull();
	await userEvent.click(screen.getByText("Variables you can use"));
	expect(screen.getByText("$AO_SESSION_ID")).toBeInTheDocument();
	expect(screen.getByText(/a unique ID for the worker/)).toBeInTheDocument();
	expect(screen.queryByText(/AO_SOURCE_TREE_PATH/)).toBeNull();
	// The app is unselectable by default; the names are meant to be copied.
	expect(screen.getByText("$AO_SESSION_ID").closest("dl")).toHaveClass("select-text");
	expect(screen.getByRole("button", { name: "Copy $AO_SESSION_ID" })).toBeInTheDocument();
	// A single-repository project has no folder of repositories to name.
	expect(screen.queryByText("$AO_REPOS_ROOT")).toBeNull();
	// Save stays pinned in view however many steps the page lists.
	expect(screen.getByRole("button", { name: "Save changes" }).closest("[data-settings-save-footer]")).toHaveClass("sticky");
});

it("copies a variable and names the folder of every repository for a multi-repository project", async () => {
	const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
	mocks.get.mockResolvedValue({ project: project({ ...stored, repos: [{ url: "https://github.com/acme/11x" }] }) });
	renderScripts();
	await screen.findByLabelText("Step 1");
	await userEvent.click(screen.getByText("Variables you can use"));
	expect(screen.getByText("$AO_REPOS_ROOT")).toBeInTheDocument();
	expect(screen.getByText(/the folder that holds every repository's folder/)).toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Copy $AO_REPOS_ROOT" }));
	expect(writeText).toHaveBeenCalledWith("$AO_REPOS_ROOT");
	writeText.mockRestore();
});

// Setup and Cleanup run in every member's later sessions, so a member sees
// them but only an owner or admin can change them.
it("shows a member the scripts read-only", async () => {
	mocks.org = { id: "org-1", role: "member" };
	renderScripts();
	expect(await screen.findByLabelText("Step 1")).toHaveValue("npm ci");
	expect(screen.getByLabelText("Step 1")).toBeDisabled();
	expect(screen.getByRole("button", { name: "Add step" })).toBeDisabled();
	expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
	expect(screen.getByText("Only organization owners and admins can change these scripts.")).toBeInTheDocument();
});

it("runs a step in one of the project's additional repositories and stores it as a plain command run from its folder", async () => {
	const multi = {
		...stored,
		repos: [{ url: "https://github.com/acme/11x" }, { url: "https://github.com/acme/voice-calling-ai" }],
		postCreate: ["npm ci", "(\ncd -- '../11x' || exit 1\nmake dev-up\n)"],
	};
	mocks.get.mockResolvedValue({ project: project(multi) });
	renderScripts();
	expect(await screen.findByLabelText("Step 2")).toHaveValue("make dev-up");
	expect(screen.getByRole("button", { name: "Repository for step 1" })).toHaveTextContent("Main repository");
	expect(screen.getByRole("button", { name: "Repository for step 2" })).toHaveTextContent("acme/11x");
	await userEvent.click(screen.getByRole("button", { name: "Repository for step 1" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "acme/voice-calling-ai" }));
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config.postCreate).toEqual([
		"(\ncd -- '../voice-calling-ai' || exit 1\nnpm ci\n)",
		"(\ncd -- '../11x' || exit 1\nmake dev-up\n)",
	]);
});

it("keeps a step in a folder that is no longer a project repository, and reads the earlier object form", async () => {
	const legacy = {
		...stored,
		coder: { ...stored.coder, extraRepos: [{ url: "https://github.com/acme/11x.git" }] },
		postCreate: [{ command: "make dev-up", repository: "https://github.com/acme/11x" }, "(\ncd -- '../gone' || exit 1\nmake old\n)"],
	};
	mocks.get.mockResolvedValue({ project: project(legacy) });
	renderScripts();
	expect(await screen.findByLabelText("Step 1")).toHaveValue("make dev-up");
	// A non-canonical legacy URL still matches its repository.
	expect(screen.getByRole("button", { name: "Repository for step 1" })).toHaveTextContent("acme/11x");
	expect(screen.getByRole("button", { name: "Repository for step 2" })).toHaveTextContent("gone (not a project repository)");
	fireEvent.change(screen.getByLabelText("Step 1"), { target: { value: "make dev-up --fast" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config.postCreate).toEqual([
		"(\ncd -- '../11x' || exit 1\nmake dev-up --fast\n)",
		"(\ncd -- '../gone' || exit 1\nmake old\n)",
	]);
});

it("offers no repository choice to a single-repository project", async () => {
	renderScripts();
	await screen.findByLabelText("Step 1");
	expect(screen.queryByRole("button", { name: "Repository for step 1" })).toBeNull();
});

it("reads, edits and saves each step's own time limit in the stored form", async () => {
	mocks.get.mockResolvedValue({ project: project({ ...stored, postCreate: ["npm ci", "# ao-timeout: 45m\nmake seed"] }) });
	renderScripts();
	expect(await screen.findByLabelText("Step 2")).toHaveValue("make seed");
	const first = screen.getByLabelText("Time limit for step 1, in minutes");
	const second = screen.getByLabelText("Time limit for step 2, in minutes");
	// Empty is Setup's 30-minute default, shown as its placeholder.
	expect(first).toHaveValue("");
	expect(first).toHaveAttribute("placeholder", "30");
	expect(second).toHaveValue("45");
	// Only digits are kept; the arrow keys step by one minute.
	await userEvent.type(first, "9x0");
	expect(first).toHaveValue("90");
	fireEvent.keyDown(second, { key: "ArrowUp" });
	expect(second).toHaveValue("46");
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config.postCreate).toEqual(["# ao-timeout: 90m\nnpm ci", "# ao-timeout: 46m\nmake seed"]);
});

it("shows a step's time limit hint, with what empty means, on keyboard focus", async () => {
	renderScripts();
	const field = await screen.findByLabelText("Time limit for step 1, in minutes");
	expect(field).toHaveAccessibleDescription("Time limit in minutes (1 to 120). Leave empty for 30 minutes.");
	expect(field).not.toHaveAttribute("title");
	act(() => field.focus());
	const tooltip = await screen.findByRole("tooltip");
	expect(tooltip).toHaveTextContent("Time limit in minutes (1 to 120). Leave empty for 30 minutes.");
	// Beside the field, so it covers neither the Scripts description above nor the step's command below.
	expect(tooltip.closest("[data-side]")).toHaveAttribute("data-side", "left");
});

it("says each kind's default: 30 minutes for a Setup step, 10 for a Cloud Cleanup step", async () => {
	renderScripts();
	expect(await screen.findByLabelText("Time limit for step 1, in minutes")).toHaveAttribute("placeholder", "30");
	await userEvent.click(screen.getByRole("tab", { name: "Cleanup" }));
	const cleanup = screen.getByLabelText("Time limit for step 1, in minutes");
	expect(cleanup).toHaveAttribute("placeholder", "10");
	expect(cleanup).toHaveAccessibleDescription("Time limit in minutes (1 to 120). Leave empty for 10 minutes.");
});

it("does not mark the time limit of an empty step, which saving drops", async () => {
	renderScripts();
	fireEvent.change(await screen.findByLabelText("Step 1"), { target: { value: "" } });
	const field = screen.getByLabelText("Time limit for step 1, in minutes");
	fireEvent.change(field, { target: { value: "0" } });
	// Saving keeps no empty step, so its limit cannot block it, and is not marked either.
	expect(field).not.toHaveAttribute("aria-invalid");
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
	// Once it has a command, the same limit is marked and keeps the form from saving.
	fireEvent.change(screen.getByLabelText("Step 1"), { target: { value: "npm ci" } });
	expect(field).toHaveAttribute("aria-invalid", "true");
	expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
});

it("marks an out-of-range time limit at once and keeps the form from saving", async () => {
	renderScripts();
	const field = await screen.findByLabelText("Time limit for step 1, in minutes");
	fireEvent.change(field, { target: { value: "121" } });
	expect(field).toHaveAttribute("aria-invalid", "true");
	expect(screen.getByRole("alert")).toHaveTextContent("Setup step 1: the time limit must be a whole number of minutes from 1 to 120.");
	expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
	// The message sits beside Save, clamped to its height, so the footer does not grow.
	expect(screen.getByRole("alert").parentElement).toContainElement(screen.getByRole("button", { name: "Save changes" }));
	expect(screen.getByRole("alert")).toHaveClass("line-clamp-2", "leading-4");
	fireEvent.submit(document.getElementById("project-settings-form")!);
	expect(mocks.patch).not.toHaveBeenCalled();
	// Clearing it goes back to the default, which saves the plain command.
	fireEvent.change(field, { target: { value: "" } });
	expect(field).not.toHaveAttribute("aria-invalid");
	expect(screen.queryByRole("alert")).toBeNull();
	// A typed default's value is kept as the step's own limit.
	fireEvent.change(field, { target: { value: "30" } });
	await userEvent.click(screen.getByRole("tab", { name: "Cleanup" }));
	fireEvent.change(screen.getByLabelText("Time limit for step 1, in minutes"), { target: { value: "0" } });
	expect(screen.getByRole("alert")).toHaveTextContent("Cleanup step 1");
	fireEvent.change(screen.getByLabelText("Time limit for step 1, in minutes"), { target: { value: "120" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2]).toEqual({ config: {
		postCreate: ["# ao-timeout: 30m\nnpm ci"],
		preRemove: ["# ao-timeout: 120m\ndocker compose -p \"ao-$AO_SESSION_ID\" down"],
	} });
});

it("keeps a repository step's time limit outside its folder wrapper", async () => {
	mocks.get.mockResolvedValue({ project: project({
		...stored, repos: [{ url: "https://github.com/acme/web" }],
		postCreate: ["# ao-timeout: 30m\n(\ncd -- '../web' || exit 1\nnpm ci\n)"],
	}) });
	renderScripts();
	expect(await screen.findByLabelText("Step 1")).toHaveValue("npm ci");
	expect(screen.getByLabelText("Time limit for step 1, in minutes")).toHaveValue("30");
	fireEvent.change(screen.getByLabelText("Step 1"), { target: { value: "npm ci --prefer-offline" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config.postCreate).toEqual(["# ao-timeout: 30m\n(\ncd -- '../web' || exit 1\nnpm ci --prefer-offline\n)"]);
});

it("saves only edited snapshot fields where the control plane offers setup snapshots", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle", setupSnapshot: { refresh: ["pnpm install --prefer-offline"], refreshIntervalMinutes: 30 } }) });
	const { unmount } = renderScripts();
	await screen.findByLabelText("Step 1");
	expect(screen.queryByRole("tab", { name: "Snapshot" })).toBeNull();
	unmount();
	mocks.features = ["setup-snapshots"];
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(mocks.offering).toHaveBeenCalledWith(true, "org-1");
	expect(screen.getByRole("switch", { name: "Start sessions from a setup snapshot" })).toBeChecked();
	expect(screen.getByLabelText("Step 1")).toHaveValue("pnpm install --prefer-offline");
	await userEvent.click(screen.getByRole("button", { name: "Add service" }));
	fireEvent.change(screen.getByLabelText("Name 1"), { target: { value: "db" } });
	fireEvent.change(screen.getByLabelText("Command 1"), { target: { value: "docker compose up db" } });
	await userEvent.click(screen.getByRole("button", { name: "Add command" }));
	fireEvent.change(screen.getAllByLabelText("Name 1")[1], { target: { value: "Bad Name" } });
	fireEvent.change(screen.getAllByLabelText("Command 1")[1], { target: { value: "pnpm test" } });
	expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
	fireEvent.change(screen.getAllByLabelText("Name 1")[1], { target: { value: "test" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2]).toEqual({
		config: {
			setupSnapshot: {
				services: [{ name: "db", command: "docker compose up db" }],
				commands: [{ name: "test", command: "pnpm test" }],
			},
		},
	});
});

it("keeps a stored rebuild interval that is not one of the offered ones until it is changed", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	const config = { ...withoutCoder, sandboxProvider: "freestyle", setupSnapshot: { refreshIntervalMinutes: 45, enabled: true, commands: [{ name: "test", command: "npm test" }] } };
	mocks.get.mockResolvedValue({ project: project(config) });
	mocks.patch.mockImplementation((_org, _id, body) => Promise.resolve({ project: project({ ...config, ...body.config }) }));
	renderScripts();
	fireEvent.change(await screen.findByLabelText("Step 1"), { target: { value: "pnpm install" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config).not.toHaveProperty("setupSnapshot");
	await userEvent.click(screen.getByRole("tab", { name: "Snapshot" }));
	const rebuild = screen.getByRole("button", { name: "Rebuild" });
	expect(rebuild).toHaveTextContent("Every 45 minutes");
	await userEvent.click(rebuild);
	await userEvent.click(await screen.findByRole("menuitem", { name: "Every 2 hours" }));
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
	expect(mocks.patch.mock.calls[1][2].config).toEqual({ setupSnapshot: { refreshIntervalMinutes: 120 } });
});

it("adds the Snapshot tab once the offering includes setup snapshots, keeping unsaved edits", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle", setupSnapshot: { refresh: ["pnpm install --prefer-offline"] } }) });
	const states: { phase: string; dirty?: boolean }[] = [];
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const ui = () => <QueryClientProvider client={client}><CloudProjectScriptsSettings projectId="p" cloudOrgId="org-1" onSaveState={(state) => states.push(state)} /></QueryClientProvider>;
	const { rerender } = render(ui(), { wrapper: TooltipProvider });
	expect(await screen.findByLabelText("Step 1")).toHaveValue("npm ci");
	expect(screen.queryByRole("tab", { name: "Snapshot" })).toBeNull();
	fireEvent.change(screen.getByLabelText("Step 1"), { target: { value: "pnpm install" } });
	await waitFor(() => expect(states.at(-1)?.dirty).toBe(true));
	mocks.features = ["setup-snapshots"];
	rerender(ui());
	await screen.findByRole("tab", { name: "Snapshot" });
	expect(screen.getByLabelText("Step 1")).toHaveValue("pnpm install");
	await waitFor(() => expect(states.at(-1)?.dirty).toBe(true));
	await userEvent.click(screen.getByRole("tab", { name: "Snapshot" }));
	expect(screen.getByLabelText("Step 1")).toHaveValue("pnpm install --prefer-offline");
	await userEvent.click(screen.getByRole("tab", { name: "Setup" }));
	expect(screen.getByLabelText("Step 1")).toHaveValue("pnpm install");
});

it("keeps a multiline service command's lines", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle", setupSnapshot: { services: [{ name: "db", command: "echo one\necho two" }] } }) });
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	const command = screen.getByLabelText("Command 1");
	expect(command).toHaveValue("echo one\necho two");
	fireEvent.change(command, { target: { value: "echo one\necho three" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config.setupSnapshot.services).toEqual([{ name: "db", command: "echo one\necho three" }]);
});

it("stays saved when the offering adds snapshots while a save is on its way", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	const config = { ...withoutCoder, sandboxProvider: "freestyle", setupSnapshot: { refresh: ["pnpm install"] } };
	mocks.get.mockResolvedValue({ project: project(config) });
	let answer!: () => void;
	mocks.patch.mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ project: project(config) }); }));
	const states: { phase: string; dirty?: boolean }[] = [];
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const ui = () => <QueryClientProvider client={client}><CloudProjectScriptsSettings projectId="p" cloudOrgId="org-1" onSaveState={(state) => states.push(state)} /></QueryClientProvider>;
	const { rerender } = render(ui(), { wrapper: TooltipProvider });
	fireEvent.change(await screen.findByLabelText("Step 1"), { target: { value: "pnpm install" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config).not.toHaveProperty("setupSnapshot");
	mocks.features = ["setup-snapshots"];
	rerender(ui());
	await screen.findByRole("tab", { name: "Snapshot" });
	await act(async () => answer());
	await waitFor(() => expect(states.at(-1)).toMatchObject({ phase: "saved", dirty: false }));
});

it("leaves snapshot settings out of a save that did not change them", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	const config = { ...withoutCoder, sandboxProvider: "freestyle", setupSnapshot: { enabled: true, services: [{ name: "db", command: "docker compose up db" }] } };
	mocks.get.mockResolvedValue({ project: project(config) });
	mocks.patch.mockImplementation((_org, _id, body) => Promise.resolve({ project: project({ ...config, ...body.config }) }));
	renderScripts();
	fireEvent.change(await screen.findByLabelText("Step 1"), { target: { value: "pnpm install" } });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config).not.toHaveProperty("setupSnapshot");
	await userEvent.click(screen.getByRole("tab", { name: "Snapshot" }));
	await userEvent.click(screen.getByRole("switch", { name: "Start sessions from a setup snapshot" }));
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledTimes(2));
	expect(mocks.patch.mock.calls[1][2].config.setupSnapshot).toMatchObject({ enabled: false });
});

it("shows why the last setup snapshot build failed and when it is tried again, to an admin", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle" }) });
	mocks.status.mockResolvedValue({
		state: "failed",
		failure: { failedAt: new Date(Date.now() - 5 * 60_000).toISOString(), reason: "setup step 2 exited 1:\nnpm ERR! missing script: build", retryAfter: new Date(Date.now() + 55 * 60_000).toISOString() },
	});
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(await screen.findByText(/The last build failed 5 minutes ago/)).toBeInTheDocument();
	expect(screen.getByText(/missing script: build/)).toBeInTheDocument();
	expect(screen.getByText(/It is tried again after/)).toBeInTheDocument();
	expect(mocks.status).toHaveBeenCalledWith("org-1", "p", expect.anything());
});

it("does not ask a member for the setup snapshot's state", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	mocks.org = { id: "org-1", role: "member" };
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle" }) });
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(screen.queryByText("Not built yet. It is built when a session starts or Setup is saved.")).toBeNull();
	expect(mocks.status).not.toHaveBeenCalled();
});

it("does not show a member the setup snapshot state an admin left in the cache", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle" }) });
	mocks.status.mockResolvedValue({ state: "failed", failure: { failedAt: new Date().toISOString(), reason: "npm ERR! missing script: build", retryAfter: new Date(Date.now() + 3_600_000).toISOString() } });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const ui = () => <QueryClientProvider client={client}><CloudProjectScriptsSettings projectId="p" cloudOrgId="org-1" /></QueryClientProvider>;
	const { unmount } = render(ui(), { wrapper: TooltipProvider });
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(await screen.findByText(/missing script: build/)).toBeInTheDocument();
	unmount();
	mocks.org = { id: "org-1", role: "member" };
	render(ui(), { wrapper: TooltipProvider });
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(screen.queryByText(/missing script: build/)).toBeNull();
	expect(screen.queryByText(/The last build failed/)).toBeNull();
});

it("does not write back snapshot settings it did not change when the project was refetched", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	const config = { ...withoutCoder, sandboxProvider: "freestyle", repos: [{ url: "https://github.com/acme/api" }] };
	mocks.get.mockResolvedValue({ project: project({ ...config, setupSnapshot: { enabled: true, backgroundRepositories: true, refreshIntervalMinutes: 30 } }) });
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	render(<QueryClientProvider client={client}><CloudProjectScriptsSettings projectId="p" cloudOrgId="org-1" /></QueryClientProvider>, { wrapper: TooltipProvider });
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(screen.getByRole("switch", { name: "Prepare other repositories in the background" })).toBeChecked();
	// Another admin turned both off since the form opened.
	mocks.get.mockResolvedValue({ project: project({ ...config, setupSnapshot: { enabled: true, backgroundRepositories: false, refreshIntervalMinutes: 60 } }) });
	await act(() => client.invalidateQueries());
	await userEvent.click(screen.getByRole("button", { name: "Add service" }));
	await userEvent.type(screen.getByRole("textbox", { name: "Name 1" }), "db");
	await userEvent.type(screen.getByRole("textbox", { name: "Command 1" }), "pg_ctl start");
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	const sent = mocks.patch.mock.calls[0][2].config.setupSnapshot;
	expect(sent.services).toEqual([{ name: "db", command: "pg_ctl start" }]);
	expect(sent).not.toHaveProperty("backgroundRepositories");
	expect(sent).not.toHaveProperty("refreshIntervalMinutes");
});

it("offers background preparation only to a multi-repository project, and sends it only once changed", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	mocks.features = ["setup-snapshots"];
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle" }) });
	const { unmount } = renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	expect(await screen.findByText("Not built yet. It is built when a session starts or Setup is saved.")).toBeInTheDocument();
	expect(screen.queryByRole("switch", { name: "Prepare other repositories in the background" })).toBeNull();
	unmount();
	mocks.get.mockResolvedValue({ project: project({ ...withoutCoder, sandboxProvider: "freestyle", repos: [{ url: "https://github.com/acme/api" }] }) });
	renderScripts();
	await userEvent.click(await screen.findByRole("tab", { name: "Snapshot" }));
	const background = screen.getByRole("switch", { name: "Prepare other repositories in the background" });
	expect(background).not.toBeChecked();
	await userEvent.click(background);
	await userEvent.click(screen.getByRole("tab", { name: "Setup" }));
	expect(screen.getByText(/Main repository steps run before the agent starts/)).toBeInTheDocument();
	fireEvent.submit(document.getElementById("project-settings-form")!);
	await waitFor(() => expect(mocks.patch).toHaveBeenCalledOnce());
	expect(mocks.patch.mock.calls[0][2].config).toEqual({ setupSnapshot: { backgroundRepositories: true } });
});

it("keeps the Setup draft and refuses to save if another admin changed checkout order", async () => {
	const { coder: _coder, ...withoutCoder } = stored;
	const config = { ...withoutCoder, sandboxProvider: "freestyle", repos: [{ url: "https://github.com/acme/api" }] };
	mocks.features = ["setup-snapshots"];
	mocks.get.mockResolvedValue({ project: project(config) });
	renderScripts();
	fireEvent.change(await screen.findByLabelText("Step 1"), { target: { value: "make -C ../api" } });
	mocks.get.mockResolvedValue({ project: project({ ...config, setupSnapshot: { backgroundRepositories: true } }) });
	fireEvent.submit(document.getElementById("project-settings-form")!);
	expect(await screen.findByText(/repository checkout order changed/)).toBeInTheDocument();
	expect(mocks.patch).not.toHaveBeenCalled();
	expect(screen.getByLabelText("Step 1")).toHaveValue("make -C ../api");
});
