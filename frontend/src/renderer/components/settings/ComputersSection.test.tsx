import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import { CloudCpError, type CloudCpComputer } from "../../lib/cloud-cp";
import { COMPUTERS_POLL_MS } from "../../hooks/useComputers";
import { ComputersSection } from "./ComputersSection";

const mocks = vi.hoisted(() => ({
	client: {
		listComputers: vi.fn(),
		sleepComputer: vi.fn(),
		wakeComputer: vi.fn(),
	},
	offering: { features: ["computers"] } as { features: string[] },
	userId: "u-me" as string | undefined,
}));

vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true }) }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test" }) }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1", role: "member" } }) }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => mocks.offering }));
vi.mock("../../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => mocks.userId }));

function computer(overrides: Partial<CloudCpComputer> = {}): CloudCpComputer {
	return {
		id: "c_qa",
		name: "qa-box",
		state: "awake",
		desiredState: "awake",
		stateSince: "2026-12-15T10:00:00Z",
		shared: { all: false, members: [{ id: "u-me", email: "me@acme.dev" }, { id: "u-mo", email: "mohak@acme.dev" }] },
		access: { use: true, change: false },
		image: { name: "api-dev", version: 4, desiredVersion: 4, latestVersion: 4 },
		size: "default",
		desiredSize: "default",
		desktop: true,
		maxSessions: 3,
		sessions: { running: 1, ids: ["s-1"] },
		sleep: { after: "30m", deepAfter: "3d" },
		compute: "freestyle",
		managedBy: "oac:platform",
		createdAt: "2026-12-15T09:00:00Z",
		updatedAt: "2026-12-15T10:00:00Z",
		...overrides,
	};
}

function renderSection() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	render(
		<QueryClientProvider client={queryClient}>
			<ComputersSection />
		</QueryClientProvider>,
	);
	return queryClient;
}

function row(name: string) {
	return screen.getByText(name).closest<HTMLElement>("[data-computer]")!;
}

function setVisibility(state: "visible" | "hidden") {
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
	document.dispatchEvent(new Event("visibilitychange"));
}

describe("ComputersSection", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		for (const fn of Object.values(mocks.client)) fn.mockReset();
		mocks.offering = { features: ["computers"] };
		mocks.userId = "u-me";
		mocks.client.listComputers.mockResolvedValue({ computers: [] });
		setVisibility("visible");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("reads nothing without the computers feature", async () => {
		mocks.offering = { features: [] };
		renderSection();
		await act(async () => {});
		expect(mocks.client.listComputers).not.toHaveBeenCalled();
	});

	it("says how to make a computer while the org has none", async () => {
		renderSection();
		expect(await screen.findByText("No computers yet. Declare one in orchestrator.yaml, or make one with ao hosts create.")).toBeInTheDocument();
	});

	it("lists each computer with its state, who may use it, its image, sessions and managing file", async () => {
		mocks.client.listComputers.mockResolvedValue({
			computers: [
				computer(),
				computer({ id: "c_me", name: "my-box", owner: { id: "u-me", email: "me@acme.dev" }, shared: undefined, state: "asleep", managedBy: undefined, sessions: { running: 0, ids: [] }, maxSessions: 1 }),
				computer({ id: "c_mo", name: "mohak-box", owner: { id: "u-mo", email: "mohak@acme.dev" }, shared: undefined, state: "deep_sleep", access: { use: false, change: false }, image: { name: "api-dev", version: 3, desiredVersion: 4, latestVersion: 4 } }),
				computer({ id: "c_org", name: "org-box", shared: { all: true, members: [] }, state: "asleep", transition: "waking" }),
				computer({ id: "c_err", name: "broken-box", state: "error", lastError: { code: "SIZE_UNAVAILABLE", message: "large is not offered", at: "2026-12-15T10:00:00Z" } }),
			],
		});
		renderSection();
		const qa = within(await screen.findByText("qa-box").then(() => row("qa-box")));
		expect(qa.getByText("Awake")).toBeInTheDocument();
		expect(qa.getByText("Shared with me@acme.dev, mohak@acme.dev")).toBeInTheDocument();
		expect(qa.getByText("api-dev@4")).toBeInTheDocument();
		expect(qa.getByText("Sessions 1/3")).toBeInTheDocument();
		expect(qa.getByText("orchestrator.yaml (platform)")).toBeInTheDocument();

		const mine = within(row("my-box"));
		expect(mine.getByText("Asleep")).toBeInTheDocument();
		expect(mine.getByText("Yours")).toBeInTheDocument();
		expect(row("my-box").querySelector("[data-computer-managed]")).toBeNull();

		const mohak = within(row("mohak-box"));
		expect(mohak.getByText("Deep sleep")).toBeInTheDocument();
		expect(mohak.getByText("Owned by mohak@acme.dev")).toBeInTheDocument();
		expect(mohak.getByText("api-dev@3, @4 after the next wake from deep sleep or rebuild")).toBeInTheDocument();

		const org = within(row("org-box"));
		expect(org.getByText("Waking")).toBeInTheDocument();
		expect(org.getByText("Shared with everyone")).toBeInTheDocument();
		expect(row("org-box").querySelector("[data-computer-state=waking]")).toHaveAttribute("role", "status");

		expect(within(row("broken-box")).getByRole("alert")).toHaveTextContent("large is not offered");
	});

	it("offers wake and sleep only to people who may use the computer", async () => {
		mocks.client.listComputers.mockResolvedValue({
			computers: [
				computer({ id: "c_mo", name: "mohak-box", owner: { id: "u-mo", email: "mohak@acme.dev" }, shared: undefined, access: { use: false, change: false } }),
				computer({ id: "c_me", name: "my-box", owner: { id: "u-me", email: "me@acme.dev" }, shared: undefined, access: undefined }),
				computer({ id: "c_old", name: "their-box", owner: { id: "u-mo", email: "mohak@acme.dev" }, shared: undefined, access: undefined }),
			],
		});
		renderSection();
		await screen.findByText("mohak-box");
		expect(screen.queryByRole("button", { name: "Actions for mohak-box" })).toBeNull();
		expect(screen.getByRole("button", { name: "Actions for my-box" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Actions for their-box" })).toBeNull();
	});

	it("wakes a sleeping computer and puts an idle one to sleep at once", async () => {
		const user = userEvent.setup();
		mocks.client.listComputers.mockResolvedValue({
			computers: [computer({ id: "c_a", name: "asleep-box", state: "asleep" }), computer({ id: "c_b", name: "idle-box", sessions: { running: 0, ids: [] } })],
		});
		mocks.client.wakeComputer.mockResolvedValue(computer({ id: "c_a", name: "asleep-box", state: "asleep", transition: "waking" }));
		mocks.client.sleepComputer.mockResolvedValue(computer({ id: "c_b", name: "idle-box", state: "asleep", sessions: { running: 0, ids: [] } }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Actions for asleep-box" }));
		await user.click(await screen.findByRole("menuitem", { name: "Wake" }));
		expect(mocks.client.wakeComputer).toHaveBeenCalledWith("org-1", "c_a");

		await user.click(screen.getByRole("button", { name: "Actions for idle-box" }));
		expect(screen.queryByRole("menuitem", { name: "Wake" })).toBeNull();
		await user.click(await screen.findByRole("menuitem", { name: "Sleep" }));
		expect(mocks.client.sleepComputer).toHaveBeenCalledWith("org-1", "c_b", { deep: false, force: false });
	});

	it("asks before pausing running sessions, then sleeps with force", async () => {
		const user = userEvent.setup();
		mocks.client.listComputers.mockResolvedValue({ computers: [computer()] });
		mocks.client.sleepComputer.mockResolvedValue(computer({ state: "deep_sleep" }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Actions for qa-box" }));
		await user.click(await screen.findByRole("menuitem", { name: "Deep sleep" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText("Put qa-box into deep sleep?")).toBeInTheDocument();
		expect(mocks.client.sleepComputer).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Deep sleep" }));
		expect(mocks.client.sleepComputer).toHaveBeenCalledWith("org-1", "c_qa", { deep: true, force: true });
	});

	it("shows a refusal on the row", async () => {
		const user = userEvent.setup();
		mocks.client.listComputers.mockResolvedValue({ computers: [computer({ state: "asleep" })] });
		mocks.client.wakeComputer.mockRejectedValue(new CloudCpError("forbidden", { status: 403, code: "COMPUTER_FORBIDDEN" }));
		renderSection();
		await user.click(await screen.findByRole("button", { name: "Actions for qa-box" }));
		await user.click(await screen.findByRole("menuitem", { name: "Wake" }));
		expect(await within(row("qa-box")).findByRole("alert")).toHaveTextContent("Only its owner, or a member it is shared with, can do that.");
	});

	it("reads the list again every 15 seconds while the window is visible, and not while it is hidden", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		mocks.client.listComputers.mockResolvedValue({ computers: [computer()] });
		renderSection();
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		expect(mocks.client.listComputers).toHaveBeenCalledTimes(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(COMPUTERS_POLL_MS); });
		expect(mocks.client.listComputers).toHaveBeenCalledTimes(2);
		act(() => setVisibility("hidden"));
		await act(async () => { await vi.advanceTimersByTimeAsync(COMPUTERS_POLL_MS * 4); });
		expect(mocks.client.listComputers).toHaveBeenCalledTimes(2);
	});
});
