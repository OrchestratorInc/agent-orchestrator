import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import { useHostUpdateStore } from "../../hooks/useHostUpdates";

const saved = vi.hoisted(() => ({ entries: [] as Array<{ hostId: string; label: string; url: string }> }));
const account = vi.hoisted(() => ({ status: "authenticated" as "authenticated" | "unauthenticated", cloud: "", testSuite: false }));
const remotes = vi.hoisted(() => ({
	list: vi.fn(async () => saved.entries),
	add: vi.fn(async ({ label, url }: { label: string; url: string }) => {
		saved.entries = [{ hostId: "box-a", label, url }];
		return "online" as "online" | "incompatible" | "offline";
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
	computerName: vi.fn(async () => "Sam’s Mac mini"),
	update: vi.fn(async (_oldUrl: string, changes: { label?: string; url?: string }) => {
		saved.entries = saved.entries.map((host) => ({ ...host, label: changes.label ?? host.label, url: changes.url ?? host.url }));
		return "online" as const;
	}),
}));
const clipboard = vi.hoisted(() => ({ writeText: vi.fn(async (_text: string) => undefined) }));
vi.mock("../../lib/bridge", () => ({ aoBridge: { remotes, clipboard } }));
const mobile = vi.hoisted(() => ({ status: {} as Record<string, unknown>, calls: [] as string[], code: "ABCD-1234", codeFails: false, tailscaleReason: "" }));
vi.mock("../../lib/api-client", () => ({
	apiClient: {
		GET: vi.fn(async (path: string) => ({ data: path.endsWith("/status") ? mobile.status : { devices: [] } })),
		POST: vi.fn(async (path: string, init?: { body?: { enabled?: boolean } }) => {
			mobile.calls.push(path);
			if (path.endsWith("/pairing-code") && mobile.codeFails) return { error: { message: "code failed" } };
			if (path.endsWith("/pairing-code")) return { data: { code: mobile.code, expiresAt: new Date(Date.now() + 600_000).toISOString() } };
			if (path.endsWith("/tailscale")) {
				const useTailscale = init?.body?.enabled === true;
				if (useTailscale && mobile.tailscaleReason) return { error: { details: { reason: mobile.tailscaleReason, detail: "" } } };
				mobile.status = { ...mobile.status, useTailscale };
				return { data: mobile.status };
			}
			if (path.endsWith("/view-only")) {
				mobile.status = { ...mobile.status, viewOnly: init?.body?.enabled === true };
				return { data: mobile.status };
			}
			if (path.endsWith("/disable")) {
				mobile.status = { ...mobile.status, enabled: false, endpoints: [] };
				mobile.code = "WXYZ-9876";
				return { data: mobile.status };
			}
			mobile.status = {
				...mobile.status,
				enabled: true,
				endpoints: mobile.status.useTailscale
					? [{ kind: "lan", host: "192.168.1.20", port: 3011, secure: false }, { kind: "tailscale", host: "mac-mini.example.ts.net", port: 443, secure: true }]
					: [{ kind: "tunnel", host: "mac-mini.example.com", port: 443, secure: true }],
				securePairing: { active: mobile.status.useTailscale === true, host: "mac-mini.example.ts.net" },
			};
			return { data: mobile.status };
		}),
	},
	apiErrorMessage: () => "failed",
}));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ configured: true, status: account.status, signIn: vi.fn() }) }));
vi.mock("../../hooks/useCloudLocalAuth", () => ({ useCloudLocalAuth: () => ({ available: false }) }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: account.cloud, testSuite: account.testSuite } }) }));
const localUpdate = vi.hoisted(() => ({ status: { state: "idle" } as { state: string; version?: string } }));
vi.mock("../../hooks/useUpdateStatus", () => ({ useUpdateStatus: () => localUpdate.status }));

import { TooltipProvider } from "../ui/tooltip";
import { ShellProvider, type ShellContextValue } from "../../lib/shell-context";
import { buildPairingOffer, PAIRING_LINK_BASE, pairingCodeUrl, parsePairingLink } from "../../lib/pairing-payload";
import { RemoteHostsSettings } from "./RemoteHostsSettings";

const renderSettings = () => render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><RemoteHostsSettings /></TooltipProvider></QueryClientProvider>);

const useAddressForm = () => fireEvent.click(screen.getByRole("button", { name: "Enter address and code instead" }));

afterEach(() => {
	account.status = "authenticated";
	account.cloud = "";
	account.testSuite = false;
	useUiStore.setState({ developerMode: false });
	saved.entries = [];
	mobile.status = {};
	mobile.calls = [];
	mobile.code = "ABCD-1234";
	mobile.codeFails = false;
	mobile.tailscaleReason = "";
	clipboard.writeText.mockClear();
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
	useAddressForm();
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

it("fills in a link while signed out, and does not bring it back after sign-in", async () => {
	account.status = "unauthenticated";
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-1", url: "https://box-1.example", code: "ONE" });
	const view = renderSettings();
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("box-1"));
	account.status = "authenticated";
	view.rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider><RemoteHostsSettings /></TooltipProvider></QueryClientProvider>);
	await waitFor(() => expect(remotes.takePendingAddLink).toHaveBeenCalledTimes(2));
	await act(async () => undefined);
	expect(screen.getByRole("textbox", { name: "Pairing link" })).toHaveValue("");
	useAddressForm();
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("");
});

it("asks before a link replaces a pasted pairing link", async () => {
	renderSettings();
	await waitFor(() => expect(remotes.addLinkListener).not.toBeNull());
	const pasted = screen.getByRole("textbox", { name: "Pairing link" });
	fireEvent.change(pasted, { target: { value: "aomobile://pair#mine" } });
	remotes.takePendingAddLink.mockResolvedValueOnce({ label: "box-2", url: "https://box-2.example", code: "TWO" });
	act(() => remotes.addLinkListener?.());
	expect(await screen.findByText(/box-2 at https:\/\/box-2\.example/)).toBeVisible();
	expect(pasted).toHaveValue("aomobile://pair#mine");
	fireEvent.click(screen.getByRole("button", { name: "Replace" }));
	expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("box-2");
	fireEvent.click(screen.getByRole("button", { name: "Use a pairing link instead" }));
	expect(screen.getByRole("textbox", { name: "Pairing link" })).toHaveValue("");
});

it("pairs a host signed out without calling Orchestrator Cloud", async () => {
	account.status = "unauthenticated";
	account.cloud = "https://cloud.example";
	remotes.linkAccountHost.mockClear();
	renderSettings();
	expect(screen.getByRole("button", { name: "Sign in" })).toBeVisible();
	expect(screen.queryByText(/adds the computer to your account/)).toBeNull();
	useAddressForm();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Box A" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "https://box-a.example.ts.net" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "secret123" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	expect(await screen.findByRole("button", { name: "Edit Box A" })).toBeVisible();
	expect(remotes.linkAccountHost).not.toHaveBeenCalled();
});

const offAccess = (tailscaleHost: string) => ({ enabled: false, useTailscale: false, noPublicTunnel: false, tailscaleHost, hostId: "h_mini", password: "secret", endpoints: [], securePairing: { active: false, host: "" } });
const level = (name: string) => screen.getByRole("radio", { name: new RegExp(`^${name}`) });
const turnOnAccess = async (name = "Full access") => {
	const access = level(name);
	await waitFor(() => expect(access).toBeEnabled());
	expect(screen.queryByRole("switch", { name: "Use Tailscale" })).toBeNull();
	fireEvent.click(access);
};

it("shares a pairing link over Tailscale without opening a tunnel first", async () => {
	account.status = "unauthenticated";
	mobile.status = offAccess("100.64.0.7");
	renderSettings();
	await turnOnAccess();
	fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));
	expect(mobile.calls.slice(0, 3)).toEqual(["/api/v1/mobile/tailscale", "/api/v1/mobile/view-only", "/api/v1/mobile/enable"]);
	expect(level("Full access")).toBeChecked();
	expect(screen.getByRole("switch", { name: "Use Tailscale" })).toBeChecked();
	await waitFor(() => expect(clipboard.writeText).toHaveBeenCalled());
	expect(parsePairingLink(clipboard.writeText.mock.calls[0][0])).toEqual({ hostId: "h_mini", name: "Sam’s Mac mini", url: "https://mac-mini.example.ts.net", code: "ABCD-1234" });
	fireEvent.click(screen.getByRole("button", { name: "Show address and code" }));
	expect(screen.getByText("https://mac-mini.example.ts.net")).toBeVisible();
	expect(screen.getByText("ABCD-1234")).toBeVisible();
	fireEvent.click(level("Off"));
	await waitFor(() => expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull());
	await turnOnAccess();
	fireEvent.click(await screen.findByRole("button", { name: "Show address and code" }));
	expect(screen.getByText("WXYZ-9876")).toBeVisible();
});

it("never mentions Tailscale on a computer without it", async () => {
	account.status = "unauthenticated";
	mobile.status = offAccess("");
	mobile.tailscaleReason = "not_installed";
	renderSettings();
	await turnOnAccess();
	expect(await screen.findByRole("button", { name: "Copy link" })).toBeVisible();
	expect(screen.queryByText(/Tailscale/)).toBeNull();
});

it.each([["", "not_running", false], ["100.64.0.7", "no_certs", false], ["", "not_running", true], ["", "not_installed", true]])("stays off when Tailscale is not ready, until the internet is chosen (%s %s, saved %s)", async (host, reason, useTailscale) => {
	account.status = "unauthenticated";
	mobile.status = { ...offAccess(host), useTailscale };
	mobile.tailscaleReason = reason;
	renderSettings();
	await turnOnAccess("View only");
	const internet = await screen.findByRole("button", { name: "Use the internet instead" });
	expect(screen.queryByText(/opens a Cloudflare tunnel/)).toBeNull();
	expect(mobile.calls).toEqual(["/api/v1/mobile/tailscale"]);
	expect(level("Off")).toBeChecked();
	fireEvent.click(internet);
	expect(await screen.findByRole("button", { name: "Copy link" })).toBeVisible();
	expect(mobile.calls.slice(1, 4)).toEqual(["/api/v1/mobile/tailscale", "/api/v1/mobile/view-only", "/api/v1/mobile/enable"]);
	expect(mobile.status).toMatchObject({ useTailscale: false, viewOnly: true });
	expect(level("View only")).toBeChecked();
	expect(screen.getByText(/address that stays the same after restarts/)).toBeVisible();
});

it("shows and changes a saved View only level without turning access on again", async () => {
	account.status = "unauthenticated";
	mobile.status = { ...offAccess(""), enabled: true, viewOnly: true, endpoints: [{ kind: "tunnel", host: "mac-mini.example.com", port: 443, secure: true }] };
	renderSettings();
	await waitFor(() => expect(level("View only")).toBeChecked());
	fireEvent.click(level("Full access"));
	await waitFor(() => expect(mobile.status.viewOnly).toBe(false));
	await waitFor(() => expect(level("Full access")).toBeChecked());
	expect(mobile.calls.filter((path) => !path.endsWith("/pairing-code"))).toEqual(["/api/v1/mobile/view-only"]);
});

it("says why there is no link yet, and offers cloudflared when the link is only for the same network", async () => {
	account.status = "unauthenticated";
	const lan = { kind: "lan", host: "192.168.1.20", port: 3011, secure: false };
	mobile.status = { ...offAccess("100.64.0.7"), enabled: true, useTailscale: true, noPublicTunnel: true, endpoints: [lan] };
	renderSettings();
	expect(await screen.findByText(/Appears once Tailscale is ready/)).toBeVisible();
	expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
	cleanup();
	mobile.status = { ...mobile.status, securePairing: { active: false, host: "", reason: "not_running" } };
	renderSettings();
	expect(await screen.findByText(/Appears once Tailscale is ready/)).toBeVisible();
	mobile.status = { ...mobile.status, endpoints: [lan, { kind: "tailscale", host: "mac-mini.example.ts.net", port: 443, secure: true }], securePairing: { active: true, host: "mac-mini.example.ts.net" } };
	expect(await screen.findByRole("button", { name: "Copy link" }, { timeout: 4_000 })).toBeVisible();
	cleanup();
	mobile.status = { ...offAccess(""), enabled: true, endpoints: [lan], tunnel: { supported: false, running: false, ready: false } };
	renderSettings();
	expect(await screen.findByText(/works only on the same network/)).toBeVisible();
	expect(screen.queryByText(/opens a Cloudflare tunnel/)).toBeNull();
	expect(screen.getByRole("button", { name: "Install cloudflared" })).toBeVisible();
	expect(screen.getByRole("button", { name: "Copy link" })).toBeVisible();
});

it("retries a failed pairing code", async () => {
	account.status = "unauthenticated";
	mobile.codeFails = true;
	mobile.status = { ...offAccess(""), enabled: true, endpoints: [{ kind: "lan", host: "192.168.1.20", port: 3011 }, { kind: "tunnel", host: "mac-mini.example.com", port: 443, secure: true }] };
	render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TooltipProvider><RemoteHostsSettings /></TooltipProvider></QueryClientProvider>);
	const retry = await screen.findByRole("button", { name: "Retry" });
	mobile.codeFails = false;
	fireEvent.click(retry);
	fireEvent.click(await screen.findByRole("button", { name: "Show address and code" }));
	expect(screen.getByText("https://mac-mini.example.com")).toBeVisible();
	expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

it("adds a host from its pairing link alone, and refuses other text", async () => {
	const field = () => screen.getByRole("textbox", { name: "Pairing link" });
	renderSettings();
	expect(screen.getByText(/also adds the computer to your account/)).toBeVisible();
	fireEvent.change(field(), { target: { value: "https://mac-mini.example.ts.net" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("This isn't a pairing link");
	const offer = buildPairingOffer({ endpoints: [{ kind: "tailscale", host: "mac-mini.example.ts.net", port: 443, secure: true }], password: "ABCD-1234", hostId: "h_mini", name: "Sam’s Mac mini", platform: "" });
	expect(parsePairingLink(pairingCodeUrl({ ...offer, name: 42 as unknown as string }, PAIRING_LINK_BASE))).toBeNull();
	expect(parsePairingLink(pairingCodeUrl({ ...offer, endpoints: [{ ...offer.endpoints[0], host: "mac-mini.example.ts.net@evil.example" }] }, PAIRING_LINK_BASE))).toBeNull();
	for (const port of ["443@evil.example", "443", 0, 65536, 1.5]) {
		expect(parsePairingLink(pairingCodeUrl({ ...offer, endpoints: [{ ...offer.endpoints[0], port: port as number }] }, PAIRING_LINK_BASE))).toBeNull();
	}
	const link = pairingCodeUrl(offer, PAIRING_LINK_BASE);
	fireEvent.change(field(), { target: { value: ` ${link}\n` } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenCalledWith({ label: "Sam’s Mac mini", url: "https://mac-mini.example.ts.net", password: "ABCD-1234" }));
	saved.entries = [{ hostId: "h_mini", label: "Office", url: "https://old.example" }];
	cleanup();
	renderSettings();
	await screen.findByText("Office");
	fireEvent.change(field(), { target: { value: link } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenLastCalledWith({ label: "Office", url: "https://mac-mini.example.ts.net", password: "ABCD-1234" }));
});

it("accepts an address without https, and says when Tailscale is off on this computer", async () => {
	remotes.add.mockResolvedValueOnce("offline").mockResolvedValueOnce("offline");
	mobile.status = offAccess("");
	renderSettings();
	useAddressForm();
	fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Mini" } });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "mac-mini.example.ts.net" } });
	fireEvent.change(screen.getByLabelText("Pairing code or password"), { target: { value: "ABCD-1234" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("Tailscale isn't running on this computer");
	expect(remotes.add).toHaveBeenCalledWith({ label: "Mini", url: "https://mac-mini.example.ts.net", password: "ABCD-1234" });
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "mac-mini.example.ts.net:443" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenLastCalledWith({ label: "Mini", url: "https://mac-mini.example.ts.net:443", password: "ABCD-1234" }));
	fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "192.168.1.20:3011" } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	await waitFor(() => expect(remotes.add).toHaveBeenLastCalledWith({ label: "Mini", url: "http://192.168.1.20:3011", password: "ABCD-1234" }));
});

it("asks before a link moves a saved host to another address", async () => {
	saved.entries = [{ hostId: "h_mini", label: "Mac mini", url: "https://old.example" }];
	const asks = { savedElsewhere: { label: "Mac mini", url: "https://old.example", lent: false } };
	remotes.add.mockResolvedValueOnce(asks as never).mockResolvedValueOnce(asks as never);
	renderSettings();
	await screen.findByText("Mac mini");
	const offer = buildPairingOffer({ endpoints: [{ kind: "tailscale", host: "new.example", port: 443, secure: true }], password: "ABCD-1234", hostId: "h_mini", name: "Mac mini", platform: "" });
	fireEvent.change(screen.getByRole("textbox", { name: "Pairing link" }), { target: { value: pairingCodeUrl(offer, PAIRING_LINK_BASE) } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	const dialog = await screen.findByRole("dialog", { name: "Replace the address of Mac mini?" });
	expect(dialog).toHaveTextContent("Saved: https://old.example");
	expect(dialog).toHaveTextContent("New: https://new.example");
	expect(dialog).not.toHaveTextContent("browser and screen");
	fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	expect(remotes.add).toHaveBeenCalledTimes(1);
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	fireEvent.click(await screen.findByRole("button", { name: "Replace" }));
	const input = { label: "Mac mini", url: "https://new.example", password: "ABCD-1234" };
	await waitFor(() => expect(remotes.add.mock.calls).toEqual([[input], [input], [input, "https://old.example"]]));
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Pairing link" })).toHaveValue(""));
});

it("keeps a paired host that could not join the account, and says why", async () => {
	account.cloud = "https://cloud.example";
	remotes.linkAccountHost.mockRejectedValueOnce(new Error("it allows View only"));
	renderSettings();
	const offer = buildPairingOffer({ endpoints: [{ kind: "tailscale", host: "box-a.example.ts.net", port: 443, secure: true }], password: "ABCD-1234", hostId: "box-a", name: "Box A", platform: "" });
	fireEvent.change(screen.getByRole("textbox", { name: "Pairing link" }), { target: { value: pairingCodeUrl(offer, PAIRING_LINK_BASE) } });
	fireEvent.click(screen.getByRole("button", { name: "Add host" }));
	expect(await screen.findByRole("alert")).toHaveTextContent("it allows View only");
	expect(screen.getByRole("button", { name: "Edit Box A" })).toBeVisible();
	expect(screen.getByRole("textbox", { name: "Pairing link" })).toHaveValue("");
});

it("shows a connected host and starts a task on it", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "https://box-a.example" }];
	const shell = { remoteHosts: [{ ...saved.entries[0], status: "connected" }] } as unknown as ShellContextValue;
	render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><ShellProvider value={shell}><RemoteHostsSettings /></ShellProvider></TooltipProvider></QueryClientProvider>);
	fireEvent.click(await screen.findByRole("button", { name: "New task on Box A" }));
	expect(screen.getByText("· Connected", { exact: false })).toBeVisible();
	expect(useUiStore.getState().newTaskRequest).toMatchObject({ hostId: "box-a" });
	useUiStore.getState().clearNewTaskRequest();
});

it("drops the account's hosts on sign-out, even when the signed-out list fails", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "https://box-a.example" }];
	const { rerender } = renderSettings();
	expect(await screen.findByRole("button", { name: "Edit Box A" })).toBeVisible();
	account.status = "unauthenticated";
	remotes.list.mockRejectedValueOnce(new Error("unreadable"));
	rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider><RemoteHostsSettings /></TooltipProvider></QueryClientProvider>);
	expect(await screen.findByText("unreadable")).toBeVisible();
	expect(screen.queryByRole("button", { name: "Edit Box A" })).toBeNull();
});

it("does not connect a newly paired host after Remote hosts is turned off", async () => {
	useUiStore.setState({ remoteHosts: true });
	let finishAdd: ((health: "online") => void) | undefined;
	remotes.add.mockImplementationOnce(() => new Promise((resolve) => { finishAdd = resolve; }));
	renderSettings();
	useAddressForm();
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
	useAddressForm();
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
	useAddressForm();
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

it("offers no place for new agents to start while Test suite or Developer mode is off", async () => {
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }];
	useUiStore.setState({ developerMode: true });
	const view = renderSettings();
	await screen.findByText("Box A");
	expect(screen.queryByRole("button", { name: "New agents start on" })).toBeNull();
	view.unmount();
	account.testSuite = true;
	useUiStore.setState({ developerMode: false });
	renderSettings();
	await screen.findByText("Box A");
	expect(screen.queryByRole("button", { name: "New agents start on" })).toBeNull();
});

it("offers the saved hosts as the place new agents start, and forgets a removed one", async () => {
	account.testSuite = true;
	useUiStore.setState({ developerMode: true });
	saved.entries = [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001" }, { hostId: "", label: "Old Box", url: "http://old-box:3001" }];
	renderSettings();
	const user = userEvent.setup();
	const row = () => screen.findByRole("button", { name: "New agents start on" });
	expect(await row()).toHaveTextContent("This computer");
	await user.click(await row());
	expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["This computer", "Box A"]);
	await user.click(screen.getByRole("menuitem", { name: "Box A" }));
	expect(await row()).toHaveTextContent("Box A");
	expect(localStorage.getItem("ao.defaultHost")).toBe("box-a");
	remotes.remove.mockImplementationOnce(async () => { saved.entries = []; });
	fireEvent.click(screen.getByRole("button", { name: "Remove Box A" }));
	fireEvent.click(screen.getByRole("button", { name: "Remove" }));
	await screen.findByText("No hosts yet. Add one below.");
	expect(screen.queryByRole("button", { name: "New agents start on" })).toBeNull();
	expect(localStorage.getItem("ao.defaultHost")).toBe("local");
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
