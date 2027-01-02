import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { daemon, switchMine, leave } = vi.hoisted(() => ({
	daemon: { mode: "v1" as string | undefined, get: vi.fn(), patch: vi.fn() },
	switchMine: vi.fn(),
	leave: vi.fn(),
}));

vi.mock("../../lib/preview-mode", () => ({ usesPreviewWorkspaceData: false }));
vi.mock("../../lib/api-client", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/api-client")>()),
	apiClient: { GET: daemon.get, PATCH: daemon.patch },
}));
vi.mock("../../hooks/useCloudOrchestratorMode", () => ({ useSwitchMyCloudProjects: () => switchMine }));
vi.mock("../../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));
vi.mock("./ProjectBotsSidebar", () => ({ useLeaveSettingsForOrchestrator: () => leave }));

import { captureRendererEvent } from "../../lib/telemetry";
import { orchestratorV2OfferSeenStorageKey, useUiStore } from "../../stores/ui-store";
import { OrchestratorModeSection } from "../settings/OrchestratorModeSection";
import { OrchestratorV2IntroHost } from "./OrchestratorV2IntroHost";

/** One launch of the app: what is remembered comes from storage, as at startup. */
function launch() {
	useUiStore.setState({
		orchestratorV2OfferSeen: window.localStorage.getItem(orchestratorV2OfferSeenStorageKey) === "true",
		orchestratorV2Intro: null,
		firstRunOnboardingSettled: true,
		firstRunOnboardingOpen: false,
		archiveOnMergeNoticeSeen: true,
		settingsModal: null,
	});
	return render(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<OrchestratorV2IntroHost />
			<OrchestratorModeSection />
		</QueryClientProvider>,
	);
}
const findToggle = () => screen.findByRole("switch", { name: "Orchestrator V2", hidden: true });
const findOffer = () => screen.findByRole("dialog", { name: "Try Orchestrator V2" }, { timeout: 3_000 });
const pastTheOffer = () => act(() => new Promise((resolve) => setTimeout(resolve, 1_300)));
const introActions = () => vi.mocked(captureRendererEvent).mock.calls
	.filter(([event]) => event === "ao.orchestrators.v2_intro_action")
	.map(([, properties]) => `${String(properties?.opened_from)}:${String(properties?.action)}`);
const button = (name: string) => screen.getByRole("button", { name });

describe("OrchestratorV2IntroHost", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.localStorage.clear();
		daemon.mode = "v1";
		daemon.get.mockImplementation(async () => ({ data: { orchestratorMode: daemon.mode } }));
		daemon.patch.mockImplementation(async (_path: string, { body }: { body: { mode: string } }) => {
			daemon.mode = body.mode;
			return { data: { orchestratorMode: body.mode } };
		});
	});
	afterEach(() => {
		window.localStorage.clear();
		useUiStore.setState({ orchestratorV2Intro: null, orchestratorV2OfferSeen: false, firstRunOnboardingSettled: false });
	});

	it("dismissed at launch it never offers itself again, but the switch opens it and Turn on V2 enables V2", async () => {
		const first = launch();
		await findOffer();
		await userEvent.click(button("Not now"));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		first.unmount();

		launch();
		const toggle = await findToggle();
		await pastTheOffer();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

		await userEvent.click(toggle);
		expect(screen.getAllByRole("dialog", { name: "Try Orchestrator V2" })).toHaveLength(1);
		expect(toggle).not.toBeChecked();
		expect(daemon.patch).not.toHaveBeenCalled();
		await userEvent.click(button("Not now"));
		expect(toggle).not.toBeChecked();
		expect(toggle).toHaveFocus();

		await userEvent.click(toggle);
		expect(daemon.patch).not.toHaveBeenCalled();
		expect(switchMine).not.toHaveBeenCalled();
		await userEvent.click(button("Turn on V2"));
		await waitFor(() => expect(toggle).toBeChecked());
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(daemon.patch).toHaveBeenCalledExactlyOnceWith("/api/v1/settings/orchestrator-mode", { body: { mode: "v2" } });
		await waitFor(() => expect(switchMine).toHaveBeenCalledExactlyOnceWith("v2"));
		expect(leave).toHaveBeenCalledTimes(1);
		expect(introActions()).toEqual(["offer:shown", "offer:not_now", "settings:shown", "settings:not_now", "settings:shown", "settings:turn_on"]);
	});

	it("keys pressed as the offer opens answer nothing, and Escape leaves V2, hosts and Cloud alone for good", async () => {
		const first = launch();
		await findOffer();
		await userEvent.keyboard("{Enter} ");
		expect(screen.getByRole("dialog")).toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(introActions()).toEqual(["offer:shown", "offer:dismissed"]);
		first.unmount();
		launch();
		await pastTheOffer();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(daemon.patch).not.toHaveBeenCalled();
		expect(switchMine).not.toHaveBeenCalled();
	});

	it("a failed save keeps the pop-up open with the reason, and Turn on V2 tries again", async () => {
		daemon.patch.mockResolvedValueOnce({ error: { message: "database is locked" } });
		launch();
		await findOffer();
		await userEvent.click(button("Turn on V2"));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't switch Orchestrator mode. Try again.");
		expect(switchMine).not.toHaveBeenCalled();
		expect(window.localStorage.getItem(orchestratorV2OfferSeenStorageKey)).toBeNull();
		await userEvent.click(button("Turn on V2"));
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		expect(daemon.mode).toBe("v2");
		await waitFor(() => expect(switchMine).toHaveBeenCalledExactlyOnceWith("v2"));
		expect(window.localStorage.getItem(orchestratorV2OfferSeenStorageKey)).toBe("true");
	});

	it("never offers V2 to someone already on it, even after they turn it off", async () => {
		daemon.mode = "v2";
		launch();
		const toggle = await findToggle();
		await waitFor(() => expect(toggle).toBeChecked());
		await userEvent.click(toggle);
		await waitFor(() => expect(toggle).not.toBeChecked());
		await pastTheOffer();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(daemon.patch).toHaveBeenCalledExactlyOnceWith("/api/v1/settings/orchestrator-mode", { body: { mode: "v1" } });
	});

	it("waits for first-run setup, the archive notice, Settings and any open dialog", async () => {
		launch();
		act(() => useUiStore.setState({ firstRunOnboardingSettled: false, archiveOnMergeNoticeSeen: false }));
		await findToggle();
		await pastTheOffer();
		act(() => useUiStore.setState({ firstRunOnboardingSettled: true }));
		await pastTheOffer();
		const other = document.body.appendChild(document.createElement("div"));
		other.setAttribute("role", "dialog");
		other.dataset.state = "open";
		act(() => useUiStore.setState({ archiveOnMergeNoticeSeen: true }));
		await pastTheOffer();
		expect(useUiStore.getState().orchestratorV2Intro).toBeNull();
		other.remove();
		await findOffer();
	});
});
