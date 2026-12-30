import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { useHostUpdateStore } from "../../hooks/useHostUpdates";

const saved = vi.hoisted(() => ({ entries: [] as Array<{ hostId: string; label: string; url: string }> }));
const account = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated", cloud: "" }));
const remotes = vi.hoisted(() => ({
	list: vi.fn(async () => saved.entries),
	add: vi.fn(async ({ label, url }: { label: string; url: string }) => {
		saved.entries = [{ hostId: "box-a", label, url }];
		return "online" as "online" | "incompatible";
	}),
	connect: vi.fn(async (url: string) => ({ hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" })),
	disconnect: vi.fn(async () => undefined),
	remove: vi.fn(async () => undefined),
	checkHostUpdate: vi.fn(async (_url: string) => "0.15.3"),
	startHostUpdate: vi.fn(async (_url: string, _version?: string) => ({ version: "0.14.10", supported: true, method: "app" as const, state: "updating" as const })),
	takePendingAddLink: vi.fn(async () => null as { label: string; url: string; code: string } | null),
	addLinkListener: null as (() => void) | null,
	onAddLink: vi.fn((listener: () => void) => {
		remotes.addLinkListener = listener;
		return () => { remotes.addLinkListener = null; };
	}),
	rename: vi.fn(async (url: string, label: string) => {
		saved.entries = saved.entries.map((host) => host.url === url ? { ...host, label } : host);
		return true;
	}),
	linkAccountHost: vi.fn(async () => undefined),
	update: vi.fn(async (_oldUrl: string, changes: { label?: string; url?: string }) => {
		saved.entries = saved.entries.map((host) => ({ ...host, label: changes.label ?? host.label, url: changes.url ?? host.url }));
		return "online" as const;
	}),
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { remotes } }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: account.status, signIn: vi.fn() }) }));
vi.mock("../../hooks/useCloudLocalAuth", () => ({ useCloudLocalAuth: () => ({ available: false }) }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: account.cloud } }) }));
const localUpdate = vi.hoisted(() => ({ status: { state: "idle" } as { state: string; version?: string } }));
vi.mock("../../hooks/useUpdateStatus", () => ({ useUpdateStatus: () => localUpdate.status }));

import { RemoteHostsSettings } from "./RemoteHostsSettings";

const renderSettings = () => render(<QueryClientProvider client={new QueryClient()}><RemoteHostsSettings /></QueryClientProvider>);

afterEach(() => {
	account.status = "authenticated";
	account.cloud = "";
	saved.entries = [];
	useUiStore.setState({ remoteHosts: false });
	remotes.connect.mockClear();
	remotes.list.mockClear();
	remotes.add.mockClear();
	remotes.update.mockClear();
	remotes.remove.mockClear();
	remotes.checkHostUpdate.mockClear();
	remotes.startHostUpdate.mockClear();
	remotes.takePendingAddLink.mockReset();
	remotes.takePendingAddLink.mockResolvedValue(null);
	remotes.onAddLink.mockClear();
});

it("warns that a link's pairing code is readable on the network only for a plain HTTP address", async () => {
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "dev-box", url: "http://192.0.2.10:3011", code: "ABCD-1234" });
	renderSettings();
	expect(await screen.findByText(/uses plain HTTP/)).toBeVisible();
	const address = screen.getByRole("textbox", { name: "Address" });
	for (const safe of ["https://dev-box.example.dev", "http://127.0.0.1:3011"]) {
		fireEvent.change(address, { target: { value: safe } });
		expect(screen.queryByText(/uses plain HTTP/)).toBeNull();
	}
});

it("fills in Add host from a link another app opened, and adds nothing until the user does", async () => {
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "dev-box", url: "https://3011-m1.example.dev", code: "ABCD-1234" });
	renderSettings();
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("dev-box"));
	expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("https://3011-m1.example.dev");
	expect(screen.getByLabelText("Pairing code or password")).toHaveValue("ABCD-1234");
	expect(screen.getByText(/Filled in from a link another app opened/)).toBeVisible();
	expect(remotes.add).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenCalledWith({ label: "dev-box", url: "https://3011-m1.example.dev", password: "ABCD-1234" }));
	await waitFor(() => expect(screen.queryByText(/Filled in from a link another app opened/)).toBeNull());
});

it("takes a link that arrives while Remote hosts is open", async () => {
	renderSettings();
	await waitFor(() => expect(remotes.addLinkListener).not.toBeNull());
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-2", url: "http://10.0.0.5:3011", code: "" });
	act(() => remotes.addLinkListener?.());
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("box-2"));
	expect(screen.getByRole("textbox", { name: "Address" })).toHaveValue("http://10.0.0.5:3011");
});

it("asks before a link replaces what is in the form", async () => {
	renderSettings();
	await waitFor(() => expect(remotes.addLinkListener).not.toBeNull());
	expect(useUiStore.getState().remoteHostsPageOpen).toBe(true);
	const name = screen.getByRole("textbox", { name: "Name" });
	const address = screen.getByRole("textbox", { name: "Address" });
	fireEvent.change(name, { target: { value: "mine" } });
	fireEvent.change(address, { target: { value: "http://mine:3001" } });
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-2", url: "https://box-2.example", code: "NEW-2" });
	act(() => remotes.addLinkListener?.());
	expect(await screen.findByText(/box-2 at https:\/\/box-2\.example/)).toBeVisible();
	expect(name).toHaveValue("mine");
	expect(address).toHaveValue("http://mine:3001");
	fireEvent.click(screen.getByRole("button", { name: "Replace" }));
	expect(name).toHaveValue("box-2");
	expect(address).toHaveValue("https://box-2.example");
	expect(screen.getByLabelText("Pairing code or password")).toHaveValue("NEW-2");
	expect(remotes.add).not.toHaveBeenCalled();
});

it("keeps a link that arrives while another host is being saved", async () => {
	let finishAdd: ((health: "online") => void) | undefined;
	remotes.add.mockImplementationOnce(() => new Promise((resolve) => { finishAdd = resolve; }));
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-1", url: "https://box-1.example", code: "ONE" });
	renderSettings();
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("box-1"));
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-2", url: "https://box-2.example", code: "TWO" });
	act(() => remotes.addLinkListener?.());
	expect(await screen.findByRole("button", { name: "Replace" })).toBeDisabled();
	await act(async () => finishAdd?.("online"));
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(""));
	fireEvent.click(screen.getByRole("button", { name: "Replace" }));
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("box-2");
});

const closeBeforeHandOver = async () => {
	let handOver: ((link: { label: string; url: string; code: string }) => void) | undefined;
	remotes.takePendingAddLink.mockImplementationOnce(() => new Promise((resolve) => { handOver = resolve; }));
	renderSettings().unmount();
	await act(async () => handOver?.({ label: "box-1", url: "https://box-1.example", code: "ONE" }));
};

it("keeps a link handed over after the page closed for the next time it opens", async () => {
	await closeBeforeHandOver();
	renderSettings();
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("box-1"));
});

it("drops that link when the page next opens signed out", async () => {
	await closeBeforeHandOver();
	account.status = "unauthenticated";
	const signedOut = renderSettings();
	await waitFor(() => expect(remotes.takePendingAddLink).toHaveBeenCalledTimes(2));
	await act(async () => undefined);
	signedOut.unmount();
	account.status = "authenticated";
	renderSettings();
	await waitFor(() => expect(remotes.takePendingAddLink).toHaveBeenCalledTimes(3));
	await act(async () => undefined);
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
});

it("drops a link that arrives while the user is signed out", async () => {
	account.status = "unauthenticated";
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-1", url: "https://box-1.example", code: "ONE" });
	const view = renderSettings();
	await waitFor(() => expect(remotes.takePendingAddLink).toHaveBeenCalledOnce());
	account.status = "authenticated";
	view.rerender(<QueryClientProvider client={new QueryClient()}><RemoteHostsSettings /></QueryClientProvider>);
	await waitFor(() => expect(remotes.takePendingAddLink).toHaveBeenCalledTimes(2));
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
});

it("does not expose saved hosts or pairing controls before account sign-in", () => {
	account.status = "unauthenticated";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	// The row names the requirement; the action is a short ghost "Sign in".
	expect(screen.getByText("Orchestrator Cloud")).toBeVisible();
	expect(screen.getByText("Sign in to connect remote hosts.")).toBeVisible();
	expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
	expect(screen.queryByRole("button", { name: "Edit Box A" })).toBeNull();
	expect(remotes.list).not.toHaveBeenCalled();
});

it("does not connect a newly paired host after Remote hosts is turned off", async () => {
	useUiStore.setState({ remoteHosts: true });
	let finishAdd: ((health: "online") => void) | undefined;
	remotes.add.mockImplementationOnce(() => new Promise((resolve) => { finishAdd = resolve; }));
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	const submit = screen.getByRole("button", { name: "Add host" });
	fireEvent.click(submit);
	expect(submit).toBeDisabled();
	act(() => useUiStore.setState({ remoteHosts: false }));
	await act(async () => finishAdd?.("online"));
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue(""));
	expect(remotes.connect).not.toHaveBeenCalled();
});

it("pairs a host and shows it in the saved-host list", async () => {
	renderSettings();
	expect(screen.getByRole("switch", { name: "Connect to remote hosts" })).toHaveAttribute("aria-checked", "false");
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByText("Box A")).toBeVisible());
	expect(screen.getByRole("switch", { name: "Connect to remote hosts" })).toHaveAttribute("aria-checked", "true");
	expect(remotes.add).toHaveBeenCalledWith({ label: "Box A", url: "http://box-a:3001", password: "secret123" });
	expect(screen.getByLabelText("Pairing code or password")).toHaveAttribute("type", "password");
});

it("explains an incompatible host without adding it", async () => {
	remotes.add.mockResolvedValueOnce("incompatible");
	renderSettings();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://box-a:3001" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Update Orchestrator"));
	expect(saved.entries).toEqual([]);
});

it("explains how to re-pair a saved host without an identity", async () => {
	saved.entries = [{ hostId: "", label: "Old Box", url: "http://old-box:3001" }];
	renderSettings();
	await screen.findByText(/Old Box/);
	expect(screen.getByText(/edit this host and enter its connection password/i)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Edit Old Box" }));
	expect(screen.getByLabelText("Pairing code or password")).toBeRequired();
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "new-secret" } });
	fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenCalledWith({
		label: "Old Box",
		url: "http://old-box:3001",
		password: "new-secret",
	}));
	expect(remotes.update).not.toHaveBeenCalled();
});

it("edits a saved host without reading or replacing its password", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	await screen.findByRole("button", { name: "Edit Box A" });
	fireEvent.click(screen.getByRole("button", { name: "Edit Box A" }));
	expect(screen.getByLabelText("Pairing code or password")).toHaveValue("");
	expect(screen.getByLabelText("Pairing code or password")).not.toBeRequired();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Office" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "http://office:3011" } });
	fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	await waitFor(() => expect(remotes.update).toHaveBeenCalledWith("http://box-a:3001", {
		label: "Office",
		url: "http://office:3011",
	}));
	expect(await screen.findByText("Office")).toBeVisible();
});

it("renames an offline host through the account, and checks a host the account does not list", async () => {
	account.cloud = "https://cp.example.test";
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	renderSettings();
	const renameTo = async (from: string, to: string) => {
		fireEvent.click(await screen.findByRole("button", { name: `Edit ${from}` }));
		fireEvent.change(screen.getByLabelText("Pairing code or password").closest("form")!.querySelector("input[aria-label=Name]")!, { target: { value: to } });
		fireEvent.click(screen.getByRole("button", { name: "Save host" }));
	};
	await renameTo("Box A", "Office");
	expect(await screen.findByRole("button", { name: "Edit Office" })).toBeVisible();
	expect(remotes.update).not.toHaveBeenCalled();
	remotes.rename.mockResolvedValueOnce(false);
	await renameTo("Office", "Lab");
	await waitFor(() => expect(remotes.update).toHaveBeenCalledWith("http://box-a:3001", { label: "Lab", url: "http://box-a:3001" }));
});

it("requires confirmation before forgetting a host", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	remotes.remove.mockImplementationOnce(async () => { saved.entries = []; });
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Remove Box A" }));
	expect(remotes.remove).not.toHaveBeenCalled();
	expect(screen.getByText(/Sessions keep running on that host/i)).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await waitFor(() => expect(remotes.remove).toHaveBeenCalledWith("http://box-a:3001"));
	expect(await screen.findByText("No hosts yet. Add one below.")).toBeVisible();
});

it("shows each saved host's version with its update button and the auto-update switch", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	useHostUpdateStore.setState({ localVersion: "0.15.0", byUrl: { "http://box-a:3001": { view: { version: "0.14.10", supported: true, state: "idle" } } } });
	useUiStore.setState({ autoUpdateRemoteHosts: false });
	renderSettings();
	await waitFor(() => expect(screen.getByText("Box A")).toBeVisible());
	expect(screen.getByText("· v0.14.10 →", { exact: false })).toBeVisible();
	expect(screen.getByText("v0.15.0")).toBeVisible();
	expect(screen.getByRole("button", { name: "Update Box A" })).toBeVisible();
	const autoUpdate = screen.getByRole("switch", { name: "Auto update remote hosts" });
	expect(autoUpdate).toHaveAttribute("aria-checked", "false");
	fireEvent.click(autoUpdate);
	expect(useUiStore.getState().autoUpdateRemoteHosts).toBe(true);
	expect(localStorage.getItem("ao.autoUpdateRemoteHosts")).toBe("true");
	useHostUpdateStore.setState({ byUrl: {} });
});

it("asks a computer running the desktop app which version it installs, then confirms that version", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }];
	useHostUpdateStore.setState({ localVersion: "0.15.4", byUrl: { "http://studio:3011": { view: { version: "0.14.10", supported: true, method: "app", state: "idle" } } } });
	renderSettings();
	expect(await screen.findByText("· v0.14.10 · this computer v0.15.4", { exact: false })).toBeVisible();
	expect(screen.queryByText("v0.15.4")).toBeNull();
	fireEvent.click(screen.getByRole("button", { name: "Update Studio Mac" }));
	expect(remotes.checkHostUpdate).toHaveBeenCalledWith("http://studio:3011");
	expect(await screen.findByText("Update Orchestrator on Studio Mac to v0.15.3?")).toBeVisible();
	expect(remotes.startHostUpdate).not.toHaveBeenCalled();
	expect(screen.getByText("The app closes and relaunches on that computer. Its agents keep running.")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Update" }));
	await waitFor(() => expect(remotes.startHostUpdate).toHaveBeenCalledWith("http://studio:3011", "0.15.3"));
	useHostUpdateStore.setState({ byUrl: {} });
});

it("shows why a computer running the desktop app named no version, and asks again on Retry", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }];
	useHostUpdateStore.setState({ localVersion: "0.15.4", byUrl: { "http://studio:3011": { view: { version: "0.14.10", supported: true, method: "app", state: "idle" } } } });
	remotes.checkHostUpdate.mockRejectedValueOnce(new Error("Error invoking remote method 'remotes:checkHostUpdate': Error: No newer version is available for that computer."));
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Update Studio Mac" }));
	expect((await screen.findByRole("alert")).textContent).toBe("No newer version is available for that computer.");
	expect(screen.queryByText(/Update Orchestrator on Studio Mac to/)).toBeNull();
	expect(remotes.startHostUpdate).not.toHaveBeenCalled();
	fireEvent.click(screen.getByRole("button", { name: "Update Studio Mac" }));
	expect(await screen.findByText("Update Orchestrator on Studio Mac to v0.15.3?")).toBeVisible();
	expect(remotes.checkHostUpdate).toHaveBeenCalledTimes(2);
	useHostUpdateStore.setState({ byUrl: {} });
});

it("asks one computer at a time, so an answer cannot change an open confirmation", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }, { hostId: "office", label: "Office Mac", url: "http://office:3011" }];
	const app = { version: "0.14.10", supported: true, method: "app" as const, state: "idle" as const };
	useHostUpdateStore.setState({ localVersion: "0.15.4", byUrl: { "http://studio:3011": { view: app }, "http://office:3011": { view: app } } });
	let answerStudio: (version: string) => void = () => {};
	remotes.checkHostUpdate.mockImplementationOnce(() => new Promise<string>((resolve) => { answerStudio = resolve; }));
	renderSettings();
	fireEvent.click(await screen.findByRole("button", { name: "Update Studio Mac" }));
	const office = screen.getByRole("button", { name: "Update Office Mac" });
	expect(office).toBeDisabled();
	fireEvent.click(office);
	expect(remotes.checkHostUpdate).toHaveBeenCalledTimes(1);
	await act(async () => answerStudio("0.15.3"));
	expect(await screen.findByText("Update Orchestrator on Studio Mac to v0.15.3?")).toBeVisible();
	useHostUpdateStore.setState({ byUrl: {} });
});

it("labels the comparison with the version this computer runs, not one it has only downloaded", async () => {
	saved.entries = [{ hostId: "studio", label: "Studio Mac", url: "http://studio:3011" }];
	useHostUpdateStore.setState({ localVersion: "0.15.0", byUrl: { "http://studio:3011": { view: { version: "0.14.10", supported: true, method: "app", state: "idle" } } } });
	localUpdate.status = { state: "downloaded", version: "0.15.1" };
	renderSettings();
	expect(await screen.findByText("· v0.14.10 · this computer v0.15.0", { exact: false })).toBeVisible();
	expect(screen.queryByText(/0\.15\.1/)).toBeNull();
	localUpdate.status = { state: "idle" };
	useHostUpdateStore.setState({ byUrl: {} });
});

it("names the newer release this computer has downloaded as a self-hosted host's target", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	useHostUpdateStore.setState({ localVersion: "0.15.0", byUrl: { "http://box-a:3001": { view: { version: "0.14.10", supported: true, method: "service", state: "idle" } } } });
	localUpdate.status = { state: "downloaded", version: "0.15.1" };
	renderSettings();
	expect(await screen.findByText("v0.15.1")).toBeVisible();
	fireEvent.click(screen.getByRole("button", { name: "Update Box A" }));
	await waitFor(() => expect(remotes.startHostUpdate).toHaveBeenCalledWith("http://box-a:3001"));
	expect(remotes.checkHostUpdate).not.toHaveBeenCalled();
	localUpdate.status = { state: "idle" };
	useHostUpdateStore.setState({ byUrl: {} });
});
