import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectSettingsSaveState } from "./ProjectSettingsForm";
import { ProjectInstructionsSettings } from "./ProjectInstructionsSettings";

const { getMock, putMock } = vi.hoisted(() => ({ getMock: vi.fn(), putMock: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/api-client")>(),
	apiClient: { GET: getMock, PUT: putMock },
}));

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
		getMock.mockReset().mockResolvedValue({
			data: {
				status: "ok",
				project: {
					id: "p",
					name: "Example",
					kind: "git",
					config: {
						agentRules: "Skip local full builds.",
						agentRulesFile: "docs/worker.md",
						orchestratorRules: "Keep PRs small.",
						autoReview: true,
						env: { KEEP: "1" },
					},
				},
			},
		});
		putMock.mockReset().mockResolvedValue({ data: { status: "ok" } });
	});

	it("loads worker and orchestrator instructions and saves updates without dropping unrelated config", async () => {
		const onSaveState = vi.fn();
		renderInstructions("p", onSaveState);

		const workerRules = await screen.findByLabelText("Worker instructions");
		const orchRules = screen.getByLabelText("Orchestrator instructions");

		expect(workerRules).toHaveValue("Skip local full builds.");
		expect(orchRules).toHaveValue("Keep PRs small.");
		expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();

		await userEvent.clear(workerRules);
		await userEvent.type(workerRules, "Do not run local CI checks.");
		await userEvent.clear(orchRules);

		const saveButton = screen.getByRole("button", { name: "Save changes" });
		expect(saveButton).toBeEnabled();
		await userEvent.click(saveButton);

		await waitFor(() => expect(putMock).toHaveBeenCalledOnce());
		expect(putMock.mock.calls[0][1].body).toEqual({
			displayName: "Example",
			config: {
				agentRules: "Do not run local CI checks.",
				agentRulesFile: "docs/worker.md",
				orchestratorRules: undefined,
				autoReview: true,
				env: { KEEP: "1" },
			},
		});
		await waitFor(() => expect(workerRules).toHaveValue("Do not run local CI checks."));
		expect(onSaveState).toHaveBeenLastCalledWith(expect.objectContaining({ phase: "saved", dirty: false }));
	});

	it("shows an error alert when saving fails", async () => {
		putMock.mockResolvedValue({ error: { error: { code: "INVALID_PROJECT_CONFIG", message: "invalid project config" } } });
		renderInstructions("p");

		const workerRules = await screen.findByLabelText("Worker instructions");
		await userEvent.type(workerRules, " Extra.");
		await userEvent.click(screen.getByRole("button", { name: "Save changes" }));

		expect(await screen.findByRole("alert")).toHaveTextContent("invalid project config");
	});

	it("ignores whitespace-only changes on empty rules and resets save state on unmount", async () => {
		getMock.mockResolvedValue({
			data: { status: "ok", project: { id: "p", name: "Example", kind: "git", config: {} } },
		});
		const onSaveState = vi.fn();
		const { unmount } = renderInstructions("p", onSaveState);

		const workerRules = await screen.findByLabelText("Worker instructions");
		await userEvent.type(workerRules, "   ");
		expect(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();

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
});
