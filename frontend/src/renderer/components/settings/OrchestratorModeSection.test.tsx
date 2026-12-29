import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { daemon, switchMine, capture } = vi.hoisted(() => ({
	daemon: { mode: "v1" as string | undefined, get: vi.fn(), patch: vi.fn() },
	switchMine: vi.fn(),
	capture: vi.fn(),
}));

vi.mock("../../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/api-client")>()),
	apiClient: { GET: daemon.get, PATCH: daemon.patch },
}));
vi.mock("../../hooks/useCloudOrchestratorMode", () => ({ useSwitchMyCloudProjects: () => switchMine }));
vi.mock("../../lib/telemetry", () => ({ captureRendererEvent: capture }));

import { OrchestratorModeSection } from "./OrchestratorModeSection";

const renderSection = () => render(
	<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<OrchestratorModeSection />
	</QueryClientProvider>,
);
const findToggle = () => screen.findByRole("switch", { name: "Orchestrator V2" });

describe("OrchestratorModeSection", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		daemon.mode = "v1";
		daemon.get.mockImplementation(async () => ({ data: { orchestratorMode: daemon.mode } }));
		daemon.patch.mockImplementation(async (_path: string, { body }: { body: { mode: string } }) => {
			daemon.mode = body.mode;
			return { data: { orchestratorMode: body.mode } };
		});
	});

	it("turns off at once, and the person's Cloud projects follow", async () => {
		daemon.mode = "v2";
		renderSection();
		const toggle = await findToggle();
		await waitFor(() => expect(toggle).toBeChecked());
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).not.toBeChecked());
		await waitFor(() => expect(switchMine).toHaveBeenCalledExactlyOnceWith("v1"));
		expect(capture).toHaveBeenCalledExactlyOnceWith("ao.orchestrators.mode_changed", { from: "v2", to: "v1", source: "settings" });
	});

	it("a failed turn-off changes nothing anywhere, says so, and can be tried again", async () => {
		daemon.mode = "v2";
		daemon.patch.mockResolvedValueOnce({ error: { message: "database is locked" } });
		renderSection();
		const toggle = await findToggle();
		await waitFor(() => expect(toggle).toBeChecked());
		await userEvent.click(toggle);
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't switch Orchestrator mode. Try again.");
		expect(toggle).toBeChecked();
		expect(switchMine).not.toHaveBeenCalled();
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).not.toBeChecked());
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("is hidden on a daemon that has no such setting", async () => {
		daemon.mode = undefined;
		renderSection();
		await waitFor(() => expect(daemon.get).toHaveBeenCalled());
		expect(screen.queryByRole("switch")).not.toBeInTheDocument();
	});
});
