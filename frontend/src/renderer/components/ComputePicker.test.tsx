import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../i18n";
import type { CloudCpProject } from "../lib/cloud-cp";
import { ComputePicker } from "./ComputePicker";
import { ProjectComputeRow } from "./ProjectComputeRow";

const mocks = vi.hoisted(() => ({
	byoCompute: true,
	updateProjectSettings: vi.fn(),
	choices: { connections: [] as Array<Record<string, unknown>>, providers: [] as Array<Record<string, unknown>> },
}));

vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ byoCompute: mocks.byoCompute }) }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: { updateProjectSettings: mocks.updateProjectSettings }, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("../hooks/useCompute", () => ({
	useComputeChoices: () => ({ ...mocks.choices, ready: [], offered: true, byoCompute: mocks.byoCompute, loading: false }),
}));

const ready = {
	id: "c-1", provider: "daytona", label: "Team Daytona", config: {}, createdAt: "2026-12-04T00:00:00Z",
	validation: { state: "valid", checkedAt: null }, prepare: { state: "ready", updatedAt: null }, sessionsActive: 0,
};
const unprepared = { ...ready, id: "c-2", label: "Staging", prepare: { state: "none", updatedAt: null } };

function project(config: Record<string, unknown> = {}): CloudCpProject {
	return { id: "p-1", orgId: "org-1", displayName: "Web", repositoryUrl: "https://github.com/acme/web", defaultBranch: "main", config, createdAt: "", updatedAt: "" };
}

function renderRow(target: CloudCpProject, onSaved = vi.fn()) {
	render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
			<ProjectComputeRow project={target} onSaved={onSaved} />
		</QueryClientProvider>,
	);
	return onSaved;
}

describe("ComputePicker", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
	});

	it("offers Orchestrator Cloud and each ready connection, and shows the pick", async () => {
		const onChange = vi.fn();
		const { rerender } = render(<ComputePicker value="" options={[{ value: "c-1", label: "Team Daytona", provider: "Daytona" }]} onChange={onChange} />);
		const trigger = screen.getByRole("button", { name: "Compute: Orchestrator Cloud" });
		await userEvent.click(trigger);
		const option = await screen.findByRole("menuitem", { name: /Team Daytona/ });
		expect(option).toHaveTextContent("Daytona");
		expect(screen.getByRole("menuitem", { name: "Orchestrator Cloud" })).toBeInTheDocument();
		await userEvent.click(option);
		expect(onChange).toHaveBeenCalledWith("c-1");
		rerender(<ComputePicker value="c-1" options={[{ value: "c-1", label: "Team Daytona", provider: "Daytona" }]} onChange={onChange} />);
		expect(screen.getByRole("button", { name: "Compute: Team Daytona" })).toHaveTextContent("Team Daytona");
	});
});

describe("ProjectComputeRow", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		mocks.byoCompute = true;
		mocks.updateProjectSettings.mockReset();
		mocks.choices = { connections: [ready, unprepared], providers: [] };
	});

	it("shows nothing without byo_compute", () => {
		mocks.byoCompute = false;
		renderRow(project());
		expect(screen.queryByText("Compute")).toBeNull();
	});

	it("saves the default the project's new sessions and orchestrator run on", async () => {
		mocks.updateProjectSettings.mockResolvedValue({ project: project({ defaultComputeConnectionId: "c-1" }) });
		const onSaved = renderRow(project());
		const row = screen.getByText("Compute").closest<HTMLElement>(".settings-row-bar")!;
		expect(row).toHaveTextContent("Where new sessions run. Workers run where their orchestrator runs.");
		await userEvent.click(within(row).getByRole("button", { name: "Compute" }));
		// A connection that cannot run sessions yet cannot be the default.
		expect(await screen.findByRole("menuitem", { name: "Staging (not ready)" })).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(screen.getByRole("menuitem", { name: "Team Daytona" }));
		await waitFor(() => expect(mocks.updateProjectSettings).toHaveBeenCalledWith("org-1", "p-1", { config: { defaultComputeConnectionId: "c-1" } }));
		await waitFor(() => expect(onSaved).toHaveBeenCalled());
		expect(within(row).getByRole("button", { name: "Compute" })).toHaveTextContent("Team Daytona");
	});

	it("goes back to Orchestrator Cloud by clearing the default", async () => {
		mocks.updateProjectSettings.mockResolvedValue({ project: project({ defaultComputeConnectionId: null }) });
		renderRow(project({ defaultComputeConnectionId: "c-1" }));
		await userEvent.click(screen.getByRole("button", { name: "Compute" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Orchestrator Cloud" }));
		await waitFor(() => expect(mocks.updateProjectSettings).toHaveBeenCalledWith("org-1", "p-1", { config: { defaultComputeConnectionId: null } }));
	});
});
