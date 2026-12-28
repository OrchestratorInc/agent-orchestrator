import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { cloudHarnessEntry } from "../test/cloud-harness-fixtures";
import { HarnessSettingsSection } from "../components/settings/HarnessSettingsSection";
import { TooltipProvider } from "../components/ui/tooltip";
import { useUiStore } from "../stores/ui-store";
import { useCloudHarnessVersions } from "./useCloudHarnessVersions";

const scope = vi.hoisted(() => ({ client: {} as Partial<CloudCpClient> }));
vi.mock("./useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true, localEnabled: true, client: "", loading: false }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, isLoading: false, error: null, ready: true }) }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: scope.client, ready: true, baseUrl: "https://cp.test", userId: "user-1" }) }));

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

describe("useCloudHarnessVersions", () => {
	it("reads the organization's versions, and nothing from a control plane that predates them", async () => {
		const versions = { editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] };
		scope.client = { listOrgHarnessVersions: vi.fn(async () => versions) };
		const { result } = renderHook(() => useCloudHarnessVersions(), { wrapper });
		await waitFor(() => expect(result.current.data).toEqual(versions));
		expect(scope.client.listOrgHarnessVersions).toHaveBeenCalledWith("org-1", undefined, expect.anything());

		scope.client = { listOrgHarnessVersions: vi.fn(async () => { throw new CloudCpError("not found", { status: 404 }); }) };
		const older = renderHook(() => useCloudHarnessVersions(), { wrapper });
		await waitFor(() => expect(older.result.current.data).toBeNull());
	});

	it("shows the current auto-update setting each time the page opens", async () => {
		const versions = (autoUpdate: boolean) => ({ editable: true, agents: [{ ...cloudHarnessEntry("codex", { current: "0.165.0", editable: true }), autoUpdate }] });
		const shown = (hook: { result: { current: ReturnType<typeof useCloudHarnessVersions> } }) => hook.result.current.data?.agents[0].autoUpdate;
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const shared = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		scope.client = { listOrgHarnessVersions: vi.fn(async () => versions(true)) };
		const first = renderHook(() => useCloudHarnessVersions(), { wrapper: shared });
		await waitFor(() => expect(shown(first)).toBe(true));
		first.unmount();

		scope.client = { listOrgHarnessVersions: vi.fn(async () => versions(false)) };
		const second = renderHook(() => useCloudHarnessVersions(), { wrapper: shared });
		await waitFor(() => expect(shown(second)).toBe(false));
		second.unmount();
	});

	describe("Auto-update switch", () => {
		type Agent = "claude-code" | "codex" | "cursor";
		let on: Record<Agent, boolean>;
		let editable: boolean;
		const entry = (agentId: Agent) => ({ ...cloudHarnessEntry(agentId, { current: "1.0.0", editable: true }), autoUpdate: on[agentId] });
		const versions = () => ({ editable, agents: (Object.keys(on) as Agent[]).map(entry) });
		const toggle = () => screen.findByRole("switch", { name: "Update agents automatically" });
		const open = (put: (agentId: Agent, enabled: boolean) => Promise<void>) => {
			const setOrgHarnessAutoUpdate = vi.fn(async (_orgId: string, agentId: string, enabled: boolean) => {
				await put(agentId as Agent, enabled);
				on[agentId as Agent] = enabled;
				return entry(agentId as Agent);
			});
			const listOrgHarnessVersions = vi.fn(async () => versions());
			scope.client = { setOrgHarnessAutoUpdate, listOrgHarnessVersions, listUserProviderConnections: vi.fn(async () => ({ providerConnections: [] })) };
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const page = () => render(<QueryClientProvider client={queryClient}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
			return { queryClient, page, setOrgHarnessAutoUpdate, listOrgHarnessVersions };
		};
		beforeEach(() => {
			on = { "claude-code": true, codex: true, cursor: true };
			editable = true;
			useUiStore.setState({ developerMode: true });
		});
		afterEach(() => useUiStore.setState({ developerMode: false }));

		it("stays on, naming the agent, when turning one off fails, and turns every agent off on retry", async () => {
			let failing = true;
			const { page, setOrgHarnessAutoUpdate } = open(async (agentId) => {
				if (failing && agentId === "codex") throw new CloudCpError("Try again later.", { status: 503 });
			});
			const { unmount } = page();
			fireEvent.click(await toggle());
			expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't change auto-update for Codex. Try again later.");
			expect(await toggle()).toBeChecked();
			expect(await toggle()).toHaveAccessibleDescription(expect.stringContaining("On only for Codex."));
			expect(screen.getByText("1 of 3")).toBeInTheDocument();

			unmount();
			page();
			expect(await toggle()).toBeChecked();
			failing = false;
			setOrgHarnessAutoUpdate.mockClear();
			fireEvent.click(await toggle());
			await waitFor(async () => { expect(await toggle()).not.toBeChecked(); expect(await toggle()).toBeEnabled(); });
			expect(setOrgHarnessAutoUpdate.mock.calls).toEqual([["org-1", "claude-code", false], ["org-1", "codex", false], ["org-1", "cursor", false]]);
			expect(on).toEqual({ "claude-code": false, codex: false, cursor: false });
			expect(screen.queryByRole("alert")).toBeNull();
		});

		it("keeps a change over a read that began while it was saving, and stays locked when the page reopens", async () => {
			let finishSave = () => {};
			const saved = new Promise<void>((resolve) => { finishSave = resolve; });
			const { page, queryClient, listOrgHarnessVersions } = open(() => saved);
			const { unmount } = page();
			fireEvent.click(await toggle());
			await waitFor(async () => expect(await toggle()).toBeDisabled());

			const stale = versions();
			let finishRead = (_value: typeof stale) => {};
			listOrgHarnessVersions.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
			unmount();
			page();
			expect(await toggle()).toBeDisabled();
			expect(await toggle()).not.toBeChecked();
			await waitFor(() => expect(queryClient.isFetching({ queryKey: ["cloud-harness-versions"] })).toBe(1));

			await act(async () => finishSave());
			await waitFor(async () => expect(await toggle()).toBeEnabled());
			await act(async () => finishRead(stale));
			expect(await toggle()).not.toBeChecked();
		});

		it("names the agents a save did not reach when the page reopened while it was pending, until a newer save", async () => {
			on = { "claude-code": false, codex: false, cursor: false };
			let failSave = () => {};
			const saved = new Promise<void>((_, reject) => { failSave = () => reject(new CloudCpError("Try again later.", { status: 503 })); });
			let saving = saved;
			const { page } = open(() => saving);
			const { unmount } = page();
			fireEvent.click(await toggle());
			await waitFor(async () => expect(await toggle()).toBeDisabled());
			unmount();
			page();
			expect(await toggle()).toBeDisabled();
			expect(screen.queryByRole("alert")).toBeNull();

			await act(async () => failSave());
			const alert = await screen.findByRole("alert");
			for (const name of ["Claude Code", "Codex", "Cursor", "Try again later."]) expect(alert).toHaveTextContent(name);
			expect(await toggle()).toBeEnabled();
			expect(await toggle()).not.toBeChecked();

			let finishSave = () => {};
			saving = new Promise<void>((resolve) => { finishSave = resolve; });
			fireEvent.click(await toggle());
			await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
			await act(async () => finishSave());
			await waitFor(async () => { expect(await toggle()).toBeEnabled(); expect(await toggle()).toBeChecked(); });
			expect(screen.queryByRole("alert")).toBeNull();
		});

		it("turns off an agent another admin turned on since the page read it", async () => {
			on = { "claude-code": true, codex: false, cursor: false };
			const { page } = open(async () => undefined);
			page();
			expect(await toggle()).toBeChecked();
			on.codex = true;
			fireEvent.click(await toggle());
			await waitFor(async () => { expect(await toggle()).toBeEnabled(); expect(await toggle()).not.toBeChecked(); });
			expect(on).toEqual({ "claude-code": false, codex: false, cursor: false });
		});

		it("names an agent that was turned back on while the save was finishing", async () => {
			const { page, queryClient, listOrgHarnessVersions } = open(async () => undefined);
			page();
			await toggle();
			listOrgHarnessVersions.mockImplementationOnce(async () => {
				on.codex = true;
				return versions();
			});
			fireEvent.click(await toggle());
			expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't change auto-update for Codex.");
			expect(await toggle()).toBeChecked();

			on.codex = false;
			await act(() => queryClient.refetchQueries({ queryKey: ["cloud-harness-versions"] }));
			await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
			expect(await toggle()).not.toBeChecked();
		});

		it("keeps showing an agent another admin turned on while this turn-on was failing", async () => {
			on = { "claude-code": false, codex: false, cursor: false };
			let failSave = () => {};
			const saved = new Promise<void>((_, reject) => { failSave = () => reject(new CloudCpError("Try again later.", { status: 503 })); });
			const { page, queryClient, listOrgHarnessVersions } = open(() => saved);
			page();
			fireEvent.click(await toggle());
			await waitFor(async () => expect(await toggle()).toBeDisabled());
			on.codex = true;
			await act(() => queryClient.refetchQueries({ queryKey: ["cloud-harness-versions"] }));
			listOrgHarnessVersions.mockRejectedValueOnce(new CloudCpError("Try again later.", { status: 503 }));
			await act(async () => failSave());
			expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't change auto-update for Claude Code");
			expect(await toggle()).toBeChecked();
			expect(await toggle()).toHaveAccessibleDescription(expect.stringContaining("On only for Codex."));
		});

		it("keeps offering to turn off an agent it could not turn off, though the page showed it off", async () => {
			on = { "claude-code": true, codex: false, cursor: false };
			let failing = true;
			const { page, listOrgHarnessVersions } = open(async (agentId) => {
				if (failing && agentId === "codex") throw new CloudCpError("Try again later.", { status: 503 });
			});
			page();
			await toggle();
			on.codex = true;
			listOrgHarnessVersions.mockRejectedValueOnce(new CloudCpError("Try again later.", { status: 503 }));
			fireEvent.click(await toggle());
			expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't change auto-update for Codex. Try again later.");
			expect(await toggle()).toBeChecked();

			failing = false;
			fireEvent.click(await toggle());
			await waitFor(async () => { expect(await toggle()).toBeEnabled(); expect(await toggle()).not.toBeChecked(); });
			expect(on).toEqual({ "claude-code": false, codex: false, cursor: false });
			expect(screen.queryByRole("alert")).toBeNull();
		});

		it("becomes read-only when the person is no longer an admin", async () => {
			const { page } = open(async () => {
				editable = false;
				throw new CloudCpError("Only organization owners and admins can change auto-update.", { status: 403, code: "ORG_ADMIN_REQUIRED" });
			});
			page();
			fireEvent.click(await toggle());
			await screen.findByRole("alert");
			expect(await toggle()).toBeDisabled();
			expect(await toggle()).toBeChecked();
		});
	});
});
