import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

type HostView = { hostId: string; label: string; url: string; lend?: Record<string, unknown> };

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
const bridgeMocks = vi.hoisted(() => ({
	hosts: [] as HostView[],
	list: vi.fn(),
	setLend: vi.fn(),
	onLendChanged: vi.fn(() => () => undefined),
}));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, PUT: apiMocks.put },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { remotes: bridgeMocks } }));

import { OtherComputersSection } from "./OtherComputersSection";

let devices: Array<{ deviceId: string; name: string; hostId?: string; on: boolean }> = [];

function renderSection(kind: "browser" | "screen") {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<OtherComputersSection kind={kind} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	devices = [];
	bridgeMocks.hosts = [{ hostId: "h1", label: "MacBook Air", url: "https://air.example" }];
	bridgeMocks.list.mockReset().mockImplementation(async () => bridgeMocks.hosts);
	bridgeMocks.setLend.mockReset().mockResolvedValue(undefined);
	apiMocks.get.mockReset().mockImplementation(async () => ({ data: { devices, activity: [] }, error: undefined }));
	apiMocks.put.mockReset().mockImplementation(async () => ({ data: { devices, activity: [] }, error: undefined }));
});

describe("OtherComputersSection", () => {
	it("rows are off by default", async () => {
		renderSection("browser");
		expect(await screen.findByRole("switch", { name: "MacBook Air" })).not.toBeChecked();
	});

	it("a toggle calls setLend", async () => {
		renderSection("browser");
		await userEvent.click(await screen.findByRole("switch", { name: "MacBook Air" }));
		await waitFor(() => expect(bridgeMocks.setLend).toHaveBeenCalledWith("h1", "browser", true));
	});

	it("shows Not reachable", async () => {
		bridgeMocks.hosts = [{ hostId: "h1", label: "MacBook Air", url: "https://air.example", lend: { browser: true, state: "unreachable" } }];
		renderSection("browser");
		expect(await screen.findByRole("switch", { name: "MacBook Air" })).toBeChecked();
		expect(screen.getByText("Not reachable")).toBeInTheDocument();
	});

	it("shows where the computer moved", async () => {
		const at = new Date(2026, 11, 7, 14, 5).toISOString();
		bridgeMocks.hosts = [{ hostId: "h1", label: "Build VM", url: "https://vm.example", lend: { movedTo: { name: "MacBook Air", at } } }];
		renderSection("browser");
		expect(await screen.findByText("Moved to MacBook Air · 14:05")).toBeInTheDocument();
	});

	it("shows one row for a device and the saved host it matches, and turns both off", async () => {
		bridgeMocks.hosts = [{ hostId: "h1", label: "MacBook Air", url: "https://air.example" }];
		devices = [{ deviceId: "dev-1", name: "Air", hostId: "h1", on: true }, { deviceId: "dev-2", name: "Old PC", on: true }];
		renderSection("screen");
		const merged = await screen.findByRole("switch", { name: "MacBook Air" });
		expect(merged).toBeChecked();
		expect(screen.queryByRole("switch", { name: "Air" })).toBeNull();
		expect(screen.getByRole("switch", { name: "Old PC" })).toBeChecked();
		await userEvent.click(merged);
		await waitFor(() => expect(bridgeMocks.setLend).toHaveBeenCalledWith("h1", "screen", false));
		expect(apiMocks.put).toHaveBeenCalledWith("/api/v1/computer-use/remote/devices/{deviceId}", {
			params: { path: { deviceId: "dev-1" } },
			body: { on: false },
		});
	});

	it("reads the device rows again when lending changes, so a takeover shows the row off", async () => {
		devices = [{ deviceId: "dev-1", name: "Air", hostId: "h1", on: true }];
		renderSection("screen");
		expect(await screen.findByRole("switch", { name: "MacBook Air" })).toBeChecked();
		devices = [{ deviceId: "dev-1", name: "Air", hostId: "h1", on: false }];
		for (const [listener] of bridgeMocks.onLendChanged.mock.calls as unknown as Array<[() => void]>) listener();
		await waitFor(() => expect(screen.getByRole("switch", { name: "MacBook Air" })).not.toBeChecked());
	});

	it("covers every device a re-paired computer left, and turns each one off", async () => {
		bridgeMocks.hosts = [{ hostId: "h1", label: "MacBook Air", url: "https://air.example" }];
		devices = [{ deviceId: "dev-1", name: "Air", hostId: "h1", on: false }, { deviceId: "dev-2", name: "Air", hostId: "h1", on: true }];
		renderSection("screen");
		const merged = await screen.findByRole("switch", { name: "MacBook Air" });
		expect(merged).toBeChecked();
		expect(screen.queryByRole("switch", { name: "Air" })).toBeNull();
		await userEvent.click(merged);
		await waitFor(() => expect(apiMocks.put).toHaveBeenCalledWith("/api/v1/computer-use/remote/devices/{deviceId}", {
			params: { path: { deviceId: "dev-2" } },
			body: { on: false },
		}));
		expect(apiMocks.put).toHaveBeenCalledTimes(1);
	});

	it("does not offer screen rows until the device list loads, and retries it", async () => {
		apiMocks.get.mockImplementationOnce(async () => ({ data: undefined, error: { code: "X", message: "Daemon unavailable" } }));
		renderSection("screen");
		expect(await screen.findByText("Daemon unavailable")).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "MacBook Air" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.getByRole("switch", { name: "MacBook Air" })).toBeEnabled());
	});
});
