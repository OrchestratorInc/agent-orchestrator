import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "../../hooks/useSettings";
import { useUiStore } from "../../stores/ui-store";

const { settingsMock, updateCommitAttributionMock } = vi.hoisted(() => ({
	settingsMock: vi.fn(),
	updateCommitAttributionMock: vi.fn(),
}));

vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: settingsMock(), isLoading: false, error: null }),
	useUpdateCommitAttribution: () => ({ update: updateCommitAttributionMock, saving: false, error: undefined }),
}));

import { TooltipProvider } from "../ui/tooltip";
import { ExperimentalSettingsSection } from "./ExperimentalSettingsSection";

function renderSection() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<TooltipProvider>
				<ExperimentalSettingsSection />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

function settings(overrides: Partial<Settings>): Settings {
	return {
		defaultSessionMode: "tui",
		harnessDefaults: {},
		chatHarnesses: [],
		client: "",
		localEnabled: true,
		cloudEnabled: false,
		cloudControlPlaneUrl: "",
		trackerIntakeEnabled: false,
		...overrides,
	};
}

beforeEach(() => {
	settingsMock.mockReset();
	updateCommitAttributionMock.mockReset();
	useUiStore.setState({ developerMode: false, diagnostics: false, splitPanes: false, prView: false, modularSidebar: false });
});

describe("ExperimentalSettingsSection", () => {
	it("shows only Developer mode until enabled, then groups Preview features and Developer tools", async () => {
		settingsMock.mockReturnValue(settings({ commitAttribution: false }));
		renderSection();

		expect(screen.getByRole("switch", { name: "Developer mode" })).not.toBeChecked();
		expect(screen.queryByRole("heading", { name: "Preview features" })).not.toBeInTheDocument();
		expect(screen.queryByRole("heading", { name: "Developer tools" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("switch", { name: "Developer mode" }));

		expect(screen.getByRole("heading", { name: "Preview features" })).toBeInTheDocument();
		expect(screen.getByRole("heading", { name: "Developer tools" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Split panes" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Diagnostics" })).toBeInTheDocument();
	});

	it("reflects and saves the Orchestrator attribution beta switch in Developer mode", async () => {
		settingsMock.mockReturnValue(settings({ commitAttribution: false }));
		useUiStore.setState({ developerMode: true });
		renderSection();

		const toggle = screen.getByRole("switch", { name: "Orchestrator attribution (beta)" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(updateCommitAttributionMock).toHaveBeenCalledWith(true);
	});
});
