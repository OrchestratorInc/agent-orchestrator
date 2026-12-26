import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import "../i18n";
import { HostAwayBanner, HostOfflineStatus } from "./HostOfflineStatus";
import { noteRemoteHostAnswered } from "../lib/remote-chat-cache";
import { RETRY_FEEDBACK_MS } from "../lib/remote-host-offline";
import { ShellProvider, type ShellContextValue } from "../lib/shell-context";
import { TooltipProvider } from "./ui/tooltip";
import type { RemoteHost } from "../hooks/useRemoteHosts";

const dead: RemoteHost = { hostId: "h_dead", label: "Old Mac", url: "https://dead.example.test", status: "offline", unreachable: true };

function renderStatus(host: RemoteHost, retryRemoteHosts: () => Promise<void> | void) {
	const shell = { retryRemoteHosts } as unknown as ShellContextValue;
	const ui = (next: RemoteHost) => <ShellProvider value={shell}><TooltipProvider><HostOfflineStatus host={next} label={next.label} /></TooltipProvider></ShellProvider>;
	const view = render(ui(host));
	return { rerenderHost: (next: RemoteHost) => view.rerender(ui(next)) };
}

afterEach(() => { vi.useRealTimers(); });

it("shows Connecting… for a Retry that fails at once, then says why", async () => {
	vi.useFakeTimers();
	const retry = vi.fn(async () => undefined);
	renderStatus(dead, retry);
	expect(screen.queryByTestId("host-offline-reason")).toBeNull();
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Old Mac" })); });
	expect(retry).toHaveBeenCalledOnce();
	expect(screen.getByRole("button", { name: /Connecting/ })).toBeDisabled();
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.getByTestId("host-offline-reason")).toHaveTextContent("It isn't answering at its address.");
});

it("recovers when the retry itself throws, and drops the reason once the host connects", async () => {
	vi.useFakeTimers();
	const { rerenderHost } = renderStatus(dead, vi.fn(() => { throw new Error("boom"); }));
	await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry Old Mac" })); });
	await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_FEEDBACK_MS); });
	expect(screen.getByRole("button", { name: "Retry Old Mac" })).toBeEnabled();
	expect(screen.getByTestId("host-offline-reason")).toBeVisible();
	rerenderHost({ ...dead, status: "connected", unreachable: undefined });
	rerenderHost(dead);
	expect(screen.queryByTestId("host-offline-reason")).toBeNull();
});

it("gives the same reason the sidebar does, for every failure", async () => {
	const { offlineReason } = await import("../lib/remote-host-offline");
	const t = ((key: string) => key) as never;
	expect(offlineReason({ ...dead, failureReason: "unauthorized" }, t)).toBe("remote.hostUnauthorized");
	expect(offlineReason({ ...dead, unreachable: undefined, failureReason: "incompatible" }, t)).toBe("remote.hostIncompatible");
	expect(offlineReason(dead, t)).toBe("remote.notAnswering");
	expect(offlineReason({ ...dead, unreachable: undefined, error: "disk full" }, t)).toBe("disk full");
	expect(offlineReason(undefined, t)).toBe("remote.hostOffline");
});

it("reads as reconnecting, not offline, while a connected host misses its checks", () => {
	renderStatus({ ...dead, status: "connected", unreachable: undefined, missedCheck: true }, vi.fn());
	expect(screen.getByTestId("host-offline")).toHaveTextContent("Reconnecting to Old Mac…");
	expect(screen.getByTestId("host-offline")).not.toHaveTextContent("Offline");
});

it("dates the away banner by the host's last answer, not by a later local write to its lists", () => {
	noteRemoteHostAnswered("h_dead", Date.now() - 12 * 60_000);
	const client = new QueryClient();
	client.setQueryData(["remote-workspaces", "h_dead", "sessions"], []);
	const shell = { remoteHosts: [dead], remoteHostsSettled: true } as unknown as ShellContextValue;
	render(<QueryClientProvider client={client}><ShellProvider value={shell}><TooltipProvider><HostAwayBanner hostId="h_dead" /></TooltipProvider></ShellProvider></QueryClientProvider>);
	expect(screen.getByTestId("host-offline")).toHaveTextContent("Updated 12m ago");
});
