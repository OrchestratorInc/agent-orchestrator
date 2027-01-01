import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	cloudBaseUrl: "https://cloud.example.test",
	removeRemoteHost: vi.fn(async (_host: { hostId: string; url: string }, _cloudBaseUrl: string) => undefined),
	openGlobalSettings: vi.fn(),
}));
vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: mocks.cloudBaseUrl } }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: "authenticated" }) }));
vi.mock("../lib/remote-host-removal", () => ({ removeRemoteHost: mocks.removeRemoteHost }));

import { RemoteHostsSection } from "./RemoteHostsSection";
import { RETRY_FEEDBACK_MS } from "../lib/remote-host-offline";
import type { RemoteHost } from "../hooks/useRemoteHosts";
import { useUiStore } from "../stores/ui-store";
import { SidebarMenu, SidebarMenuItem, SidebarProvider } from "./ui/sidebar";

it("keeps host-specific offline controls around shared project rows", () => {
	const onRetry = vi.fn();
	const renderProject = vi.fn((host: { hostId: string }, workspace: { name: string }) =>
		<SidebarMenuItem data-testid={`project-${host.hostId}`}>{workspace.name}</SidebarMenuItem>);
	render(<SidebarProvider><SidebarMenu><RemoteHostsSection
		hosts={[
			{ hostId: "box-a", label: "Box A", url: "https://a.test", status: "connected" },
			{ hostId: "box-b", label: "Box B", url: "https://b.test", status: "offline", failureReason: "unauthorized" },
		]}
		workspaces={[
			{ hostId: "box-a", id: "shared", name: "Project A", path: "/a", sessions: [] },
			{ hostId: "box-b", id: "shared", name: "Project B", path: "/b", sessions: [] },
		]}
		renderProject={renderProject}
		onRetry={onRetry}
	/></SidebarMenu></SidebarProvider>);
	expect(screen.getByTestId("project-box-a")).toHaveTextContent("Project A");
	expect(screen.queryByTestId("project-box-b")).toBeNull();
	expect(screen.queryByRole("button", { name: "New project on Box A" })).toBeNull();
	expect(screen.getByText("Access rejected")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Retry Box B" }));
	expect(onRetry).toHaveBeenCalledOnce();
});

it("shows the last saved projects of a host that is offline or connecting", () => {
	const renderProject = vi.fn((host: { hostId: string }, workspace: { name: string }) =>
		<SidebarMenuItem data-testid={`project-${host.hostId}`}>{workspace.name}</SidebarMenuItem>);
	render(<SidebarProvider><SidebarMenu><RemoteHostsSection
		hosts={[
			{ hostId: "box-a", label: "Box A", url: "https://a.test", status: "offline" },
			{ hostId: "box-b", label: "Box B", url: "https://b.test", status: "connecting" },
		]}
		workspaces={[
			{ hostId: "box-a", id: "shared", name: "Project A", path: "/a", sessions: [] },
			{ hostId: "box-b", id: "shared", name: "Project B", path: "/b", sessions: [] },
		]}
		renderProject={renderProject}
		onRetry={vi.fn()}
	/></SidebarMenu></SidebarProvider>);
	expect(screen.getByRole("button", { name: "Retry Box A" })).toBeVisible();
	expect(screen.getByTestId("project-box-a")).toHaveTextContent("Project A");
	expect(screen.getByTestId("project-box-b")).toHaveTextContent("Project B");
});

it("keeps what is open in a host's project rows through a missed check and its recovery", async () => {
	const ProjectRow = () => <SidebarMenuItem><input aria-label="Rename project" defaultValue="Project A" /></SidebarMenuItem>;
	const section = (missedCheck?: RemoteHost["missedCheck"]) => <SidebarProvider><SidebarMenu><RemoteHostsSection
		hosts={[{ hostId: "box-a", label: "Box A", url: "https://a.test", status: "connected", missedCheck }]}
		workspaces={[{ hostId: "box-a", id: "shared", name: "Project A", path: "/a", sessions: [] }]}
		renderProject={() => <ProjectRow />}
		onRetry={vi.fn()}
	/></SidebarMenu></SidebarProvider>;
	const { rerender } = render(section());
	await userEvent.type(screen.getByLabelText("Rename project"), " edited");
	rerender(section("silent"));
	expect(screen.getByText("Reconnecting…")).toBeVisible();
	expect(screen.getByLabelText("Rename project")).toHaveValue("Project A edited");
	rerender(section());
	expect(screen.getByLabelText("Rename project")).toHaveValue("Project A edited");
});

const dead: RemoteHost = { hostId: "h_dead", label: "Orchestrator", url: "https://dead.example.test", status: "offline", unreachable: true };

function renderHosts(hosts: RemoteHost[], onRetry: () => Promise<void> | void = vi.fn()) {
	const view = render(<SidebarProvider><SidebarMenu><RemoteHostsSection hosts={hosts} workspaces={[]} renderProject={() => null} onRetry={onRetry} /></SidebarMenu></SidebarProvider>);
	return {
		...view,
		rerenderHosts: (next: RemoteHost[]) => view.rerender(<SidebarProvider><SidebarMenu><RemoteHostsSection hosts={next} workspaces={[]} renderProject={() => null} onRetry={onRetry} /></SidebarMenu></SidebarProvider>),
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
	mocks.cloudBaseUrl = "https://cloud.example.test";
});

it("shows Connecting… for a Retry that fails at once, then says why it failed", async () => {
	vi.useFakeTimers();
	const onRetry = vi.fn(async () => undefined);
	renderHosts([dead], onRetry);
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	expect(onRetry).toHaveBeenCalledOnce();
	// The connect already failed, but the click still visibly registers.
	const row = screen.getByText("Orchestrator").closest("button")!;
	expect(row).toBeDisabled();
	expect(row).toHaveAttribute("aria-busy", "true");
	expect(row).toHaveTextContent("Connecting");
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS - 1); });
	expect(row).toHaveTextContent("Connecting");
	await act(async () => { await vi.advanceTimersByTimeAsync(1); });
	expect(screen.getByRole("button", { name: "Retry Orchestrator" })).toHaveTextContent(/Connecting…$/);
	expect(screen.getByTestId("remote-host-failure")).toHaveTextContent("Couldn't reach Orchestrator. It may be asleep or off the network.");
	expect(screen.getByRole("button", { name: "Retry Orchestrator" })).toHaveAttribute("title", expect.stringContaining("may be asleep"));
});

it("ignores clicks while a Retry is still showing, and recovers when the retry itself throws", async () => {
	vi.useFakeTimers();
	const onRetry = vi.fn(async () => { throw new Error("boom"); });
	renderHosts([dead], onRetry);
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	await act(async () => { fireEvent.click(screen.getByText("Orchestrator").closest("button")!); });
	expect(onRetry).toHaveBeenCalledOnce();
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.getByRole("button", { name: "Retry Orchestrator" })).toBeEnabled();
});

it.each([
	["a connect error", { error: "Host does not belong to this account." }, "Host does not belong to this account."],
	["a rejected password", { failureReason: "unauthorized" as const }, "The host rejected this device."],
	["the computer was signed out", { failureReason: "unauthorized" as const, unlinked: true as const }, "This computer was signed out of your account"],
	["an unknown failure", {}, "Can't reach this host. Check that it is on and that its address is right."],
])("says why the host is offline after %s", async (_name, change, reason) => {
	vi.useFakeTimers();
	renderHosts([{ hostId: "h_x", label: "Box", url: "https://box.example.test", status: "offline", ...change }]);
	await act(async () => { fireEvent.click(screen.getByText("Box").closest("button")!); });
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.getByTestId("remote-host-failure")).toHaveTextContent(reason);
});

it("drops the failure line once the host connects, and shows nothing before a Retry", async () => {
	vi.useFakeTimers();
	const { rerenderHosts } = renderHosts([dead]);
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.getByTestId("remote-host-failure")).toBeVisible();
	rerenderHosts([{ ...dead, status: "connected", unreachable: undefined }]);
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
	rerenderHosts([dead]);
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
});

it("leaves no failure line behind when the Retry connected before its feedback ended", async () => {
	vi.useFakeTimers();
	const { rerenderHosts } = renderHosts([dead]);
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	rerenderHosts([{ ...dead, status: "connected", unreachable: undefined }]);
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	// A later automatic check finds it offline again: the Retry that worked says nothing.
	rerenderHosts([dead]);
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
});

it("says nothing for a Retry that connected, even if the host dropped again before its feedback ended", async () => {
	vi.useFakeTimers();
	const { rerenderHosts } = renderHosts([dead]);
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	rerenderHosts([{ ...dead, status: "connected", unreachable: undefined }]);
	rerenderHosts([dead]);
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
});

it("says nothing for a Retry whose host left the list and came back before its feedback ended", async () => {
	vi.useFakeTimers();
	const { rerenderHosts } = renderHosts([dead]);
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	rerenderHosts([]);
	rerenderHosts([dead]);
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
});

it("says why when a Retry outlasts its feedback and the host settles offline after it", async () => {
	vi.useFakeTimers();
	let finish!: () => void;
	const { rerenderHosts } = renderHosts([dead], () => new Promise<void>((resolve) => { finish = resolve; }));
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	rerenderHosts([{ ...dead, status: "connecting", unreachable: undefined }]);
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS + 50); });
	await act(async () => { finish(); });
	rerenderHosts([dead]);
	expect(screen.getByTestId("remote-host-failure")).toHaveTextContent("It may be asleep or off the network.");
});

it("still says why when a newer refresh took over the Retry and failed after its feedback ended", async () => {
	vi.useFakeTimers();
	const { rerenderHosts } = renderHosts([dead]);
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Orchestrator" })); });
	rerenderHosts([{ ...dead, status: "connecting", unreachable: undefined }]);
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.queryByTestId("remote-host-failure")).toBeNull();
	rerenderHosts([dead]);
	expect(screen.getByTestId("remote-host-failure")).toHaveTextContent("It may be asleep or off the network.");
});

it("does not say a host that refused this device could not be reached", async () => {
	vi.useFakeTimers();
	renderHosts([{ ...dead, unreachable: undefined, failureReason: "unauthorized" }]);
	await act(async () => { fireEvent.click(screen.getByText("Orchestrator").closest("button")!); });
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.getByTestId("remote-host-failure")).toHaveTextContent(/^The host rejected this device\. Pair again/);
});

it("removes an offline host from its row, from the account when this desktop syncs with it", async () => {
	const user = userEvent.setup();
	renderHosts([dead]);
	await user.click(screen.getByRole("button", { name: "Actions for Orchestrator" }));
	await user.click(await screen.findByRole("menuitem", { name: "Remove Orchestrator" }));
	const dialog = await screen.findByRole("dialog");
	expect(dialog).toHaveTextContent("removes Orchestrator from your account");
	await user.click(within(dialog).getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(mocks.removeRemoteHost).toHaveBeenCalledWith(dead, "https://cloud.example.test"));
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps the dialog open with the reason when removing fails", async () => {
	const user = userEvent.setup();
	mocks.removeRemoteHost.mockRejectedValueOnce(new Error("Orchestrator Cloud host sync failed (503)."));
	renderHosts([dead]);
	await user.click(screen.getByRole("button", { name: "Actions for Orchestrator" }));
	await user.click(await screen.findByRole("menuitem", { name: "Remove Orchestrator" }));
	const dialog = await screen.findByRole("dialog");
	await user.click(within(dialog).getByRole("button", { name: "Remove" }));
	expect(await within(dialog).findByText("Orchestrator Cloud host sync failed (503).")).toBeVisible();
});

it("says a removal only forgets the host here when this desktop does not sync with an account", async () => {
	mocks.cloudBaseUrl = "";
	const user = userEvent.setup();
	renderHosts([dead]);
	await user.click(screen.getByRole("button", { name: "Actions for Orchestrator" }));
	await user.click(await screen.findByRole("menuitem", { name: "Remove Orchestrator" }));
	expect(await screen.findByRole("dialog")).toHaveTextContent("This forgets the connection on this computer.");
});

it("opens Remote hosts settings from the row menu", async () => {
	const openGlobalSettings = vi.spyOn(useUiStore.getState(), "openGlobalSettings").mockImplementation(() => undefined);
	const user = userEvent.setup();
	renderHosts([dead]);
	await user.click(screen.getByRole("button", { name: "Actions for Orchestrator" }));
	await user.click(await screen.findByRole("menuitem", { name: "Remote hosts" }));
	expect(openGlobalSettings).toHaveBeenCalledWith("remoteHosts", { preserveProject: true });
	openGlobalSettings.mockRestore();
});

it("offers no row menu while a host is connecting", () => {
	renderHosts([{ ...dead, status: "connecting", unreachable: undefined }]);
	expect(screen.queryByRole("button", { name: "Actions for Orchestrator" })).toBeNull();
});

it("says a removal only forgets a host saved before host IDs here, even with an account", async () => {
	const user = userEvent.setup();
	renderHosts([{ ...dead, hostId: "" }]);
	await user.click(screen.getByRole("button", { name: "Actions for Orchestrator" }));
	await user.click(await screen.findByRole("menuitem", { name: "Remove Orchestrator" }));
	expect(await screen.findByRole("dialog")).toHaveTextContent("This forgets the connection on this computer.");
});
