import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { OrchestratorSwitchError } from "../lib/apply-orchestrator-selection";
import { ProjectSettingsEditor, rebased, type ProjectSettingsDraft } from "./ProjectSettingsEditor";
import { AutosaveTextField } from "./settings/AutosaveTextField";
import { TooltipProvider } from "./ui/tooltip";

const initialValues: ProjectSettingsDraft = {
	displayName: "Project", defaultBranch: "main", sessionPrefix: "ao",
	workerAgent: "codex", orchestratorAgent: "claude-code", reviewerHarness: "",
	workerModel: "", orchestratorModel: "", reviewerModel: "",
	workerMode: "", orchestratorMode: "", reviewerMode: "",
	workerEffort: "", orchestratorEffort: "", reviewerEffort: "",
	workerPermissions: "auto", orchestratorPermissions: "auto", reviewerPermissions: "",
	autoReview: true, intakeEnabled: false, intakeRepo: "", intakeAssignee: "",
};

function setup(cloud: boolean, save = vi.fn().mockResolvedValue({}), values = initialValues, section: "general" | "agents" = "general", saveUnchanged = false) {
	const onSaveState = vi.fn();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	const editor = (selectedSection: "general" | "agents") => <QueryClientProvider client={client}><TooltipProvider>
		<ProjectSettingsEditor initialValues={values} section={selectedSection} saveUnchanged={saveUnchanged}
			capabilities={{ workflow: true, sessionPrefix: !cloud, intake: !cloud, reviewer: true, requiredAgents: !cloud, requiredBranch: cloud, nameLimit: cloud ? 120 : 100, runtimeDefaults: cloud, attribution: true }}
			details={[]} modelScope={() => ""} renderAgent={() => null} save={save} onSaveState={onSaveState} />
	</TooltipProvider></QueryClientProvider>;
	const view = render(editor(section));
	return { save, onSaveState, unmount: view.unmount, setSection: (next: "general" | "agents") => view.rerender(editor(next)) };
}

async function edit(label: string, value: string) {
	await userEvent.click(screen.getByRole("button", { name: `Edit ${label}` }));
	fireEvent.change(screen.getByRole("textbox", { name: label }), { target: { value } });
	await userEvent.keyboard("{Enter}");
}

describe.each([false, true])("shared settings page, Cloud=%s", (cloud) => {
	it("keeps changed controls quiet during a successful autosave", async () => {
		let finish!: (result: object) => void;
		const save = vi.fn().mockReturnValue(new Promise<object>((resolve) => { finish = resolve; }));
		const { onSaveState } = setup(cloud, save);
		await edit("Project name", "New name");
		await userEvent.click(screen.getByRole("switch", { name: "Auto review PRs" }));
		const nameRow = screen.getByTestId("setting-displayName");
		const toggleRow = screen.getByTestId("setting-autoReview");
		expect(within(nameRow).queryByText(/Unsaved changes/)).not.toBeInTheDocument();
		expect(within(toggleRow).queryByText(/Unsaved changes/)).not.toBeInTheDocument();
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		expect(within(nameRow).queryByText(/Unsaved changes/)).not.toBeInTheDocument();
		expect(within(toggleRow).queryByText(/Unsaved changes/)).not.toBeInTheDocument();
		await act(async () => finish({}));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false })));
		expect(screen.queryByText(/Unsaved changes/)).not.toBeInTheDocument();
	});

	it("does not mark a valid name invalid when a server failure uses validation wording", async () => {
		const save = vi.fn().mockRejectedValue(new Error("Project name is required."));
		const { onSaveState } = setup(cloud, save);
		await edit("Project name", "New name");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Project name is required." })));
		expect(within(screen.getByTestId("setting-displayName")).getByText(/Unsaved changes.*Project name is required/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit Project name" }));
		expect(screen.getByRole("textbox", { name: "Project name" })).not.toHaveAttribute("aria-invalid");
	});

	it("does not mark a valid branch invalid when a server failure uses validation wording", async () => {
		if (!cloud) return;
		const message = "Enter a project name of 1-120 characters and a default branch of 1-255 characters.";
		const save = vi.fn().mockRejectedValue(new Error(message));
		const { onSaveState } = setup(cloud, save);
		await edit("Default branch", "develop");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: message })));
		await userEvent.click(screen.getByRole("button", { name: "Edit Default branch" }));
		expect(screen.getByRole("textbox", { name: "Default branch" })).not.toHaveAttribute("aria-invalid");
	});

	it("marks a branch invalid when local validation rejects it", async () => {
		if (!cloud) return;
		const { save, onSaveState } = setup(cloud);
		await edit("Default branch", "");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Enter a project name of 1-120 characters and a default branch of 1-255 characters." })));
		expect(save).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Edit Default branch" }));
		const branch = screen.getByRole("textbox", { name: "Default branch" });
		expect(branch).toHaveAttribute("aria-invalid", "true");
		expect(branch).toHaveAttribute("aria-describedby", "setting-defaultBranch-feedback");
	});

	it("marks changed controls unsaved after a refused write, then clears feedback on retry and reopen", async () => {
		const save = vi.fn().mockRejectedValueOnce(new Error("Save rejected")).mockResolvedValue({});
		const { onSaveState, unmount } = setup(cloud, save);
		await edit("Project name", "Draft name");
		await userEvent.click(screen.getByRole("switch", { name: "Auto review PRs" }));
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Save rejected" })));
		expect(within(screen.getByTestId("setting-displayName")).getByText(/Unsaved changes.*Save rejected/)).toBeInTheDocument();
		expect(within(screen.getByTestId("setting-autoReview")).getByText(/Unsaved changes.*Save rejected/)).toHaveAttribute("aria-live", "polite");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false, error: undefined })));
		expect(screen.queryByText(/Unsaved changes.*Save rejected/)).not.toBeInTheDocument();
		unmount();
		setup(cloud, save, { ...initialValues, displayName: "Draft name", autoReview: false });
		expect(screen.getByText("Draft name")).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Auto review PRs" })).not.toBeChecked();
		expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
	});

	it("marks a refused attribution toggle unsaved", async () => {
		const save = vi.fn().mockRejectedValue(new Error("Save rejected"));
		const { onSaveState } = setup(cloud, save);
		await userEvent.click(screen.getByRole("switch", { name: "Credit Orchestrator on commits" }));
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Save rejected" })));
		expect(save).toHaveBeenCalledWith(expect.objectContaining({ attributionCommitTrailer: false }), expect.any(Object));
		expect(within(screen.getByTestId("setting-attributionCommitTrailer")).getByText(/Unsaved changes.*Save rejected/)).toHaveAttribute("aria-live", "polite");
		expect(within(screen.getByTestId("setting-attributionPRFooter")).queryByText(/Unsaved changes/)).not.toBeInTheDocument();
		expect(within(screen.getByTestId("setting-autoReview")).queryByText(/Unsaved changes/)).not.toBeInTheDocument();
	});

	it("reopens with saved values after a refused change", async () => {
		const save = vi.fn().mockRejectedValue(new Error("Save rejected"));
		const { onSaveState, unmount } = setup(cloud, save);
		await userEvent.click(screen.getByRole("switch", { name: "Auto review PRs" }));
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed" })));
		expect(within(screen.getByTestId("setting-autoReview")).getByText(/Unsaved changes.*Save rejected/)).toBeInTheDocument();
		unmount();
		setup(cloud);
		expect(screen.getByRole("switch", { name: "Auto review PRs" })).toBeChecked();
		expect(screen.queryByText("Unsaved changes")).not.toBeInTheDocument();
	});

	it("lets an unrelated setting save when an existing local project has no orchestrator agent", async () => {
		if (cloud) return;
		const save = vi.fn().mockResolvedValue({});
		const { onSaveState } = setup(cloud, save, { ...initialValues, orchestratorAgent: "" });
		await userEvent.click(screen.getByRole("switch", { name: "Auto review PRs" }));
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false })));
	});

	it("still requires missing agents on an explicit Agents-page save", async () => {
		if (cloud) return;
		const save = vi.fn().mockResolvedValue({});
		const { onSaveState } = setup(cloud, save, { ...initialValues, orchestratorAgent: "" }, "agents", true);
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Worker and orchestrator agents are required." })));
		expect(save).not.toHaveBeenCalled();
	});

	it("retries a validation-refused draft when changing sections makes it valid", async () => {
		if (cloud) return;
		const save = vi.fn().mockResolvedValue({});
		const { onSaveState, setSection } = setup(cloud, save, { ...initialValues, orchestratorAgent: "" }, "agents", true);
		await userEvent.click(screen.getByRole("button", { name: "Worker approval" }));
		await userEvent.click(screen.getByRole("menuitem", { name: "Accept edits" }));
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Worker and orchestrator agents are required." })));
		expect(save).not.toHaveBeenCalled();
		setSection("general");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", error: undefined })));
	});

	it("retries a refused draft after another edit returns to the same value", async () => {
		const save = vi.fn().mockRejectedValueOnce(new Error("Write failed")).mockResolvedValue({});
		const { onSaveState } = setup(cloud, save);
		await edit("Project name", "Draft B");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Write failed" })));
		await edit("Project name", "Draft C");
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ error: undefined })));
		await edit("Project name", "Draft B");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false, error: undefined })));
	});

	it("does not automatically retry a server-refused draft on another section", async () => {
		const save = vi.fn().mockRejectedValue(new Error("Write failed"));
		const { onSaveState, setSection } = setup(cloud, save);
		await edit("Project name", "Draft name");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Write failed" })));
		setSection("agents");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 750)); });
		expect(save).toHaveBeenCalledTimes(1);
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Write failed" }));
	});

	it("uses the same inline fields and autosave, with supported workflow fields", async () => {
		const { save } = setup(cloud);
		expect(screen.getByRole("button", { name: "Edit Project name" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Edit Default branch" })).toBeInTheDocument();
		expect(Boolean(screen.queryByRole("button", { name: "Edit Worker prefix" }))).toBe(!cloud);
		await edit("Project name", "Renamed project");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ displayName: "Renamed project", defaultBranch: "main" }), initialValues);
		await edit("Default branch", "develop");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ displayName: "Renamed project", defaultBranch: "develop" }), expect.objectContaining({ displayName: "Renamed project", defaultBranch: "main" }));
	});

	it("validates a blank name and recovers after editing without a write", async () => {
		const { save, onSaveState } = setup(cloud);
		await edit("Project name", "   ");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", error: "Project name is required." })));
		expect(within(screen.getByTestId("setting-displayName")).getByText(/Unsaved changes.*Project name is required/)).toBeInTheDocument();
		expect(save).not.toHaveBeenCalled();
		const editName = screen.getByRole("button", { name: "Edit Project name" });
		expect(editName).toHaveAttribute("aria-describedby", "setting-displayName-feedback");
		await userEvent.click(editName);
		const name = screen.getByRole("textbox", { name: "Project name" });
		expect(name).toHaveAttribute("aria-invalid", "true");
		expect(name).toHaveAttribute("aria-describedby", "setting-displayName-feedback");
		fireEvent.change(name, { target: { value: "Valid name" } });
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false, error: undefined })));
	});

	it("waits for writes, retains failed drafts and retries without duplicate autosaves", async () => {
		let reject!: (error: Error) => void;
		const save = vi.fn().mockReturnValue(new Promise((_resolve, fail) => { reject = fail; }));
		const { onSaveState } = setup(cloud, save);
		await edit("Project name", "Pending name");
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		expect(screen.getByRole("button", { name: "Edit Project name" })).toBeDisabled();
		fireEvent.submit(document.getElementById("project-settings-form")!);
		expect(save).toHaveBeenCalledTimes(1);
		await act(async () => reject(new Error("Write failed")));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", dirty: true, error: "Write failed" })));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 750)); });
		expect(save).toHaveBeenCalledTimes(1);
		expect(screen.getByText("Pending name")).toBeInTheDocument();
		save.mockResolvedValue({});
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false, error: undefined })));
	});
});

describe("issue intake on another computer", () => {
	const renderWith = (intakeEnabled: boolean) => render(<QueryClientProvider client={new QueryClient()}><TooltipProvider>
		<ProjectSettingsEditor initialValues={{ ...initialValues, intakeEnabled }} section="general"
			capabilities={{ workflow: true, sessionPrefix: true, intake: true, reviewer: true, requiredAgents: true, requiredBranch: false, nameLimit: 100, runtimeDefaults: false }}
			details={[]} modelScope={() => ""} renderAgent={() => null} save={vi.fn().mockResolvedValue({})}
			intakeWarning="Issue intake is also on for this repository on: MacBook B." />
	</TooltipProvider></QueryClientProvider>);

	it("is pointed out while intake is on here", () => {
		renderWith(true);
		expect(screen.getByRole("status")).toHaveTextContent("Issue intake is also on for this repository on: MacBook B.");
	});

	it("is not mentioned while intake is off here", () => {
		renderWith(false);
		expect(screen.queryByText(/also on for this repository/)).not.toBeInTheDocument();
	});
});

describe("Browser start setting", () => {
	it("explains what a temporary browser is and that open browsers are unchanged", () => {
		const client = new QueryClient();
		render(<QueryClientProvider client={client}><TooltipProvider>
			<ProjectSettingsEditor initialValues={initialValues} section="general"
				capabilities={{ workflow: true, sessionPrefix: true, intake: false, reviewer: true, requiredAgents: true, browserTemporary: true }}
				details={[]} modelScope={() => ""} renderAgent={() => null} save={vi.fn().mockResolvedValue({})} />
		</TooltipProvider></QueryClientProvider>);
		const row = screen.getByTestId("setting-browserTemporary");
		expect(within(row).getByText(/signed out.*no saved cookies or sign-ins.*new browsers/i)).toBeInTheDocument();
	});

	it("shows a refused save inline next to the changed browser setting", async () => {
		const save = vi.fn().mockRejectedValue(new Error("Could not save."));
		const onSaveState = vi.fn();
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider>
			<ProjectSettingsEditor initialValues={initialValues} section="general"
				capabilities={{ workflow: true, sessionPrefix: true, intake: false, reviewer: true, requiredAgents: true, browserTemporary: true }}
				details={[]} modelScope={() => ""} renderAgent={() => null} save={save} onSaveState={onSaveState} />
		</TooltipProvider></QueryClientProvider>);

		await userEvent.click(screen.getByRole("button", { name: "Workers start in" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: /Temporary browser/ }));
		fireEvent.submit(document.getElementById("project-settings-form")!);

		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed" })));
		expect(within(screen.getByTestId("setting-browserTemporary")).getByText(/Unsaved changes.*Could not save/)).toBeInTheDocument();
	});
});

describe("orchestrator defaults refreshed from Chat", () => {
	function refreshedEditor(values: ProjectSettingsDraft, save: (values: ProjectSettingsDraft) => Promise<{}>, onSaveState?: (state: { phase: string; dirty?: boolean }) => void, queryClient = new QueryClient(), readAt = 0, workerInstructions?: ReactNode) {
		return <QueryClientProvider client={queryClient}><TooltipProvider>
			<ProjectSettingsEditor initialValues={values} readAt={readAt} section="agents"
				capabilities={{ workflow: false, sessionPrefix: false, intake: false, reviewer: false, requiredAgents: true }}
				details={[]} modelScope={() => ""} save={save} onSaveState={onSaveState} workerInstructions={workerInstructions}
				renderAgent={({ role, value, onChange }) => <input aria-label={`${role} choice`} value={value} onChange={(event) => onChange(event.target.value)} />} />
		</TooltipProvider></QueryClientProvider>;
	}

	it("refreshes untouched orchestrator choices while preserving worker edits", async () => {
		const save = vi.fn().mockResolvedValue({});
		const view = render(refreshedEditor(initialValues, save));
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		view.rerender(refreshedEditor({ ...initialValues, orchestratorAgent: "pi", orchestratorModel: "new-chat-model" }, save));
		expect(screen.getByLabelText("orchestrator choice")).toHaveValue("pi");
		expect(screen.getByLabelText("worker choice")).toHaveValue("goose");
		await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ workerAgent: "goose", orchestratorAgent: "pi", orchestratorModel: "new-chat-model" }), expect.any(Object)));
	});


	it("refreshes a saved choice before the project props catch up", async () => {
		const save = vi.fn().mockResolvedValue({});
		const onSaveState = vi.fn();
		const view = render(refreshedEditor(initialValues, save, onSaveState));
		fireEvent.change(screen.getByLabelText("orchestrator choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false })));
		expect(save).toHaveBeenCalledTimes(1);
		view.rerender(refreshedEditor({ ...initialValues, orchestratorAgent: "pi", orchestratorModel: "chat-model" }, save, onSaveState));
		expect(screen.getByLabelText("orchestrator choice")).toHaveValue("pi");
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false })));
		expect(save).toHaveBeenCalledTimes(1);
	});


	it.each(["worker", "orchestrator"] as const)("takes a Chat refresh read during a %s save only once a read after it confirms it", async (role) => {
		let finish!: (result: {}) => void;
		const save = vi.fn().mockReturnValue(new Promise<{}>((resolve) => { finish = resolve; }));
		const onSaveState = vi.fn();
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(initialValues, save, onSaveState, queryClient));
		fireEvent.change(screen.getByLabelText(`${role} choice`), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		const read = { ...initialValues, ...(role === "worker" ? { workerAgent: "goose" } : {}), orchestratorAgent: "pi", orchestratorModel: "newer-chat-model" };
		view.rerender(refreshedEditor(read, save, onSaveState, queryClient));
		await act(async () => finish({}));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false })));
		expect(screen.getByLabelText("orchestrator choice")).toHaveValue(role === "worker" ? "claude-code" : "goose");
		view.rerender(refreshedEditor(read, save, onSaveState, queryClient, 1));
		expect(screen.getByLabelText("orchestrator choice")).toHaveValue("pi");
		expect(screen.getByLabelText("worker choice")).toHaveValue(role === "worker" ? "goose" : "codex");
		expect(save).toHaveBeenCalledTimes(1);
	});

	it("keeps one role's unsaved agent and takes the other roles' outside changes", async () => {
		const save = vi.fn().mockResolvedValue({});
		const view = render(refreshedEditor(initialValues, save));
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		view.rerender(refreshedEditor({ ...initialValues, workerModel: "outside-model", orchestratorModel: "outside-model", autoReview: false }, save));
		await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ workerAgent: "goose", workerModel: "", workerEffort: "", orchestratorModel: "outside-model", autoReview: false }), expect.any(Object)));
	});

	it.each([true, false])("drops the error of a save the project turns out to hold, read before the failure: %s", async (readFirst) => {
		let fail!: (error: Error) => void;
		const save = vi.fn().mockReturnValue(new Promise<{}>((_resolve, reject) => { fail = reject; }));
		const onSaveState = vi.fn();
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(initialValues, save, onSaveState, queryClient));
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		const confirm = () => view.rerender(refreshedEditor({ ...initialValues, workerAgent: "goose" }, save, onSaveState, queryClient));
		if (readFirst) confirm();
		await act(async () => fail(new Error("connection lost")));
		if (!readFirst) {
			await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed" })));
			confirm();
		}
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "idle", dirty: false, error: undefined })));
	});

	it.each([
		["another setting changed outside", { autoReview: false }, new Error("failed"), true, "failed"],
		["the project names the orchestrator its Chat did not take", { orchestratorAgent: "goose" }, new OrchestratorSwitchError(new Error("failed")), false, "failed"],
		["the project names the orchestrator, and only the save after the switch failed", { orchestratorAgent: "goose" }, new Error("failed"), false, undefined],
	])("shows a failed save's error only while it stands: %s", async (_name, outside, failure, dirty, error) => {
		let fail!: (error: Error) => void;
		const save = vi.fn().mockReturnValue(new Promise<{}>((_resolve, reject) => { fail = reject; }));
		const onSaveState = vi.fn();
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(initialValues, save, onSaveState, queryClient));
		fireEvent.change(screen.getByLabelText("orchestrator choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		view.rerender(refreshedEditor({ ...initialValues, ...outside }, save, onSaveState, queryClient));
		await act(async () => fail(failure));
		view.rerender(refreshedEditor({ ...initialValues, ...outside, workerModel: "outside-model" }, save, onSaveState, queryClient));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 700)));
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: error ? "failed" : "idle", error, dirty }));
		expect(save).toHaveBeenCalledTimes(1);
	});

	it.each([
		["an effort edit keeps the outside model", { workerEffort: "high" }, { workerModel: "outside" }, {}, { workerModel: "outside", workerEffort: "high" }],
		["an approval edit goes with its agent", { workerPermissions: "bypass-permissions" }, { workerAgent: "goose" }, {}, { workerAgent: "goose" }],
		["a model edit keeps its effort", { workerModel: "mine" }, { workerModel: "outside", workerEffort: "high", workerPermissions: "default" }, {}, { workerModel: "mine", workerPermissions: "default" }],
		["a kept agent does not take another one's approval", { workerModel: "mine" }, { workerAgent: "goose", workerPermissions: "bypass-permissions" }, {}, { workerModel: "mine" }],
		["an approval edit stays while its agent does", { workerAgent: "goose", workerPermissions: "bypass-permissions" }, { workerAgent: "goose", workerModel: "newer" }, { workerAgent: "goose" }, { workerAgent: "goose", workerModel: "newer", workerPermissions: "bypass-permissions" }],
		["an edited intake keeps the rule the user saw", { intakeEnabled: true }, { intakeAssignee: "someone-else", autoReview: false }, {}, { intakeEnabled: true, autoReview: false }],
	])("rebases a draft: %s", (_name, edits, outside, shown, want) => {
		const at = (values: Partial<ProjectSettingsDraft>) => ({ ...initialValues, ...values });
		expect(rebased(at(edits), at(shown), at(outside))).toEqual(at(want));
	});

	it.each([
		["an agent with its approval", { orchestratorAgent: "pi", orchestratorPermissions: "bypass-permissions" }, {}],
		["an intake rule", { intakeAssignee: "bob", intakeLabel: "urgent" }, { intakeLabel: "bug" }],
	])("takes %s whole when a save put back only part of an outside change", async (_name, outside, readBack) => {
		const base = { ...initialValues, intakeLabel: "" };
		let finish!: (result: {}) => void;
		const save = vi.fn().mockReturnValueOnce(new Promise<{}>((resolve) => { finish = resolve; })).mockResolvedValue({});
		const onSaveState = vi.fn();
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(base, save, onSaveState, queryClient));
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		view.rerender(refreshedEditor({ ...base, ...outside }, save, onSaveState, queryClient));
		await act(async () => finish({}));
		view.rerender(refreshedEditor({ ...base, workerAgent: "goose", ...readBack }, save, onSaveState, queryClient));
		await act(async () => new Promise((resolve) => setTimeout(resolve, 700)));
		expect(save).toHaveBeenCalledTimes(1);
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false }));
	});

	it.each([
		["an agent with its approval", { workerPermissions: "bypass-permissions" }, { workerAgent: "pi" }, { workerAgent: "pi", workerPermissions: "auto" }],
		["an intake rule", { intakeLabel: "mine" }, { intakeAssignee: "bob" }, { intakeAssignee: "bob", intakeLabel: "" }],
	])("takes %s whole when it changed outside right after a save", async (_name, stored, outside, want) => {
		const base = { ...initialValues, intakeLabel: "" };
		const save = vi.fn().mockImplementationOnce(async (values: ProjectSettingsDraft) => ({ values: { ...values, ...stored } })).mockResolvedValue({});
		const onSaveState = vi.fn();
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(base, save, onSaveState, queryClient));
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false })));
		view.rerender(refreshedEditor({ ...base, ...outside }, save, onSaveState, queryClient));
		fireEvent.change(screen.getByLabelText("orchestrator choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ orchestratorAgent: "goose", ...want }), expect.any(Object)));
	});

	type Step = { pick: string } | { read: string } | "saved";
	it.each<[string, "worker" | "orchestrator", Step[], string]>([
		["the old choice, picked again after its save", "worker", ["saved", { pick: "codex" }, { read: "pi" }], "codex"],
		["the outside choice an edit had refused", "worker", [{ read: "pi" }, "saved", { pick: "pi" }, { read: "codex" }], "pi"],
		["nothing: an outside choice the page took is no edit", "orchestrator", [{ read: "pi" }, "saved", { read: "aider" }], "aider"],
	])("keeps through an outside change %s", async (_name, saving, steps, want) => {
		let finish!: (result: {}) => void;
		const save = vi.fn().mockReturnValueOnce(new Promise<{}>((resolve) => { finish = resolve; })).mockResolvedValue({});
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(initialValues, save, undefined, queryClient));
		const worker = screen.getByLabelText("worker choice");
		fireEvent.change(screen.getByLabelText(`${saving} choice`), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		for (const step of steps) {
			if (step === "saved") await act(async () => finish({}));
			else if ("pick" in step) fireEvent.change(worker, { target: { value: step.pick } });
			else view.rerender(refreshedEditor({ ...initialValues, workerAgent: step.read }, save, undefined, queryClient));
		}
		expect(worker).toHaveValue(want);
	});

	it("keeps an outside change read while a save waits for a text field's", async () => {
		let finish!: (stored: string) => void;
		const saveText = () => new Promise<string>((resolve) => { finish = resolve; });
		const field = <AutosaveTextField id="rules" draftKey="queued-save" label="Rules" value="" normalize={(text) => text} save={saveText} />;
		const save = vi.fn().mockResolvedValue({});
		const queryClient = new QueryClient();
		const view = render(refreshedEditor(initialValues, save, undefined, queryClient, 0, field));
		fireEvent.change(screen.getByLabelText("Rules"), { target: { value: "Be brief" } });
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(finish).toBeDefined());
		view.rerender(refreshedEditor({ ...initialValues, orchestratorModel: "outside-model" }, save, undefined, queryClient, 1, field));
		expect(save).not.toHaveBeenCalled();
		await act(async () => finish("Be brief"));
		await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ workerAgent: "goose", orchestratorModel: "outside-model" }), expect.objectContaining({ workerAgent: "codex", orchestratorModel: "outside-model" })));
	});

	it("keeps a failed change back to the old choice unsaved while no read followed the save before it", async () => {
		const save = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("offline"));
		const onSaveState = vi.fn();
		render(refreshedEditor(initialValues, save, onSaveState));
		const worker = screen.getByLabelText("worker choice");
		fireEvent.change(worker, { target: { value: "goose" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false })));
		fireEvent.change(worker, { target: { value: "codex" } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "failed", dirty: true, error: "offline" })));
	});

	it("takes what a save put back when another setting changed during it: a declined Chat model, a refused option", async () => {
		let finish!: (result: { values: ProjectSettingsDraft }) => void;
		const save = vi.fn().mockReturnValueOnce(new Promise<{}>((resolve) => { finish = resolve; })).mockResolvedValue({});
		const queryClient = new QueryClient();
		const start = { ...initialValues, orchestratorModel: "running-model" };
		const view = render(refreshedEditor(start, save, undefined, queryClient));
		const choice = screen.getByLabelText("orchestrator choice");
		fireEvent.change(choice, { target: { value: "goose" } });
		fireEvent.change(choice, { target: { value: start.orchestratorAgent } });
		fireEvent.submit(document.getElementById("project-settings-form")!);
		await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
		const submitted = save.mock.calls[0]![0] as ProjectSettingsDraft;
		expect(submitted.orchestratorModel).toBe("");
		view.rerender(refreshedEditor({ ...start, workerModel: "outside-model" }, save, undefined, queryClient));
		await act(async () => finish({ values: { ...submitted, orchestratorModel: "running-model", autoReview: false } }));
		expect(save).toHaveBeenCalledTimes(1);
		fireEvent.change(screen.getByLabelText("worker choice"), { target: { value: "goose" } });
		await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
		expect(save.mock.calls[1]![0]).toMatchObject({ orchestratorModel: "running-model", workerAgent: "goose", autoReview: false });
	});

	it("preserves an unsaved orchestrator choice when Chat defaults refresh", async () => {
		const save = vi.fn().mockResolvedValue({});
		const view = render(refreshedEditor(initialValues, save));
		fireEvent.change(screen.getByLabelText("orchestrator choice"), { target: { value: "goose" } });
		view.rerender(refreshedEditor({ ...initialValues, orchestratorAgent: "pi", orchestratorModel: "new-chat-model" }, save));
		expect(screen.getByLabelText("orchestrator choice")).toHaveValue("goose");
		await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ orchestratorAgent: "goose", orchestratorModel: "", workerAgent: "codex" }), expect.any(Object)));
	});
});
