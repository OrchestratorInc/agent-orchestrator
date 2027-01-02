import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const bridgeMocks = vi.hoisted(() => ({
	openExternal: vi.fn(),
	showPrivacyGuide: vi.fn(),
	updatePrivacyGuide: vi.fn(),
	closePrivacyGuide: vi.fn(),
	getAppPrivacy: vi.fn(),
	requestAppPrivacy: vi.fn(),
}));
const remotesMocks = vi.hoisted(() => ({
	list: vi.fn(async () => []),
	setLend: vi.fn(),
	onLendChanged: vi.fn<(_listener: () => void) => () => void>(() => () => undefined),
}));

vi.mock("../../lib/api-client", () => ({
	apiClient: { GET: apiMocks.get, POST: apiMocks.post },
	apiErrorMessage: (error: unknown, fallback = "Request failed") =>
		typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : fallback,
}));

vi.mock("../../lib/bridge", () => ({
	aoBridge: {
		app: bridgeMocks,
		remotes: remotesMocks,
		cloudLend: { status: async () => ({ screen: false, signedIn: true, state: "off" }), setScreen: vi.fn(), onChanged: () => () => undefined },
	},
}));

vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: [] }) }));

const settingsMocks = vi.hoisted(() => ({ computerUse: false, update: vi.fn(), error: undefined as string | undefined }));

vi.mock("../../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { computerUse: settingsMocks.computerUse }, isLoading: false }),
	useUpdateComputerUse: () => ({ update: settingsMocks.update, saving: false, error: settingsMocks.error }),
}));

import { computerUseRunsElsewhereQueryKey, useComputerUseRunsElsewhere } from "../../hooks/useComputerUseRunsElsewhere";
import { TooltipProvider } from "../ui/tooltip";
import { ComputerUseSection } from "./ComputerUseSection";

type Status = Record<string, unknown>;

const notInstalled: Status = { platform: "darwin", installed: false, updateAvailable: false, daemon: "unknown", imageDirectory: "/Users/me/.ao/data/computer-use" };
const installed: Status = {
	platform: "darwin",
	installed: true,
	binaryPath: "/Users/me/.local/bin/cua-driver",
	version: "0.28.2",
	latestVersion: "0.28.2",
	updateAvailable: false,
	daemon: "running",
	permissions: { accessibility: "granted", screenRecording: "granted", granting: false },
	imageDirectory: "/Users/me/.ao/data/computer-use",
};

function daemon({ status, job = { target: "cua-driver", status: "idle", command: "/bin/bash <downloaded from https://cua.ai/driver/install.sh>" } }: { status: () => Status; job?: Record<string, unknown> | (() => Record<string, unknown>) }) {
	apiMocks.get.mockImplementation(async (path: string) => {
		if (path === "/api/v1/computer-use/status") return { data: status(), error: undefined };
		if (path === "/api/v1/system/install/{target}") return { data: typeof job === "function" ? job() : job, error: undefined };
		if (path === "/api/v1/computer-use/remote") return { data: { devices: [], activity: [] }, error: undefined };
		return { data: undefined, error: { message: `unexpected ${path}` } };
	});
}

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return { client, ...render(
		<QueryClientProvider client={client}>
			<ComputerUseSection />
		</QueryClientProvider>,
		{ wrapper: TooltipProvider },
	) };
}

beforeEach(() => {
	settingsMocks.computerUse = false;
	settingsMocks.update.mockReset();
	settingsMocks.error = undefined;
	apiMocks.get.mockReset();
	apiMocks.post.mockReset();
	bridgeMocks.openExternal.mockReset();
	bridgeMocks.showPrivacyGuide.mockReset().mockResolvedValue(undefined);
	bridgeMocks.updatePrivacyGuide.mockReset().mockResolvedValue(true);
	bridgeMocks.closePrivacyGuide.mockReset().mockResolvedValue(undefined);
	bridgeMocks.getAppPrivacy.mockReset().mockResolvedValue(undefined);
	bridgeMocks.requestAppPrivacy.mockReset().mockResolvedValue(undefined);
	remotesMocks.list.mockReset().mockResolvedValue([]);
	remotesMocks.setLend.mockReset();
	remotesMocks.onLendChanged.mockReset().mockImplementation(() => () => undefined);
	delete document.documentElement.dataset.aoPlatform;
});

describe("Orchestrator's own permissions", () => {
	const appGear = () => screen.findByRole("button", { name: "Open Orchestrator's permissions in System Settings" });

	it("are not shown off macOS", async () => {
		daemon({ status: () => installed });
		renderSection();
		expect(await screen.findByText("Installed")).toBeInTheDocument();
		expect(screen.queryByText("Native computer use")).not.toBeInTheDocument();
		expect(screen.queryByText("Grant macOS permissions to Orchestrator")).not.toBeInTheDocument();
		expect(bridgeMocks.getAppPrivacy).not.toHaveBeenCalled();
	});

	it("sit under native computer use once both are granted, and open the guide to review them", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		bridgeMocks.getAppPrivacy.mockResolvedValue({ accessibility: true, screenRecording: true });
		renderSection();

		expect(await screen.findByText("Native computer use")).toBeInTheDocument();
		expect(await screen.findByText("Grant macOS permissions to Orchestrator")).toBeInTheDocument();
		await userEvent.click(await appGear());
		expect(bridgeMocks.requestAppPrivacy).not.toHaveBeenCalled();
		expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalledWith(expect.objectContaining({
			target: "orchestrator",
			pane: "accessibility",
			granted: { accessibility: true, screenRecording: true },
		}));
	});

	it("asks macOS for missing grants, docks the guide on Orchestrator's missing pane, and follows the grants", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		let grants = { accessibility: false, screenRecording: false };
		bridgeMocks.getAppPrivacy.mockImplementation(async () => grants);
		bridgeMocks.requestAppPrivacy.mockResolvedValue({ accessibility: true, screenRecording: false });
		renderSection();

		expect(await screen.findByText("Accessibility: Missing · Screen Recording: Missing")).toBeInTheDocument();
		await userEvent.click(await appGear());
		expect(bridgeMocks.requestAppPrivacy).toHaveBeenCalledTimes(1);
		expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalledWith(expect.objectContaining({
			target: "orchestrator",
			pane: "screenRecording",
			granted: { accessibility: true, screenRecording: false },
			text: expect.objectContaining({ drag: "Drag Orchestrator into the list above", allowed: "Orchestrator is allowed here" }),
		}));

		grants = { accessibility: true, screenRecording: true };
		await waitFor(() => expect(bridgeMocks.updatePrivacyGuide).toHaveBeenLastCalledWith("orchestrator", { accessibility: true, screenRecording: true }), { timeout: 4_000 });
	});

	it("stop polling once the guide closes, even after a read fails", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		let grants: { accessibility: boolean; screenRecording: boolean } | undefined = { accessibility: false, screenRecording: false };
		bridgeMocks.getAppPrivacy.mockImplementation(async () => grants);
		bridgeMocks.requestAppPrivacy.mockResolvedValue({ accessibility: false, screenRecording: false });
		renderSection();

		await userEvent.click(await appGear());
		await waitFor(() => expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalled());
		// The next read fails, and the user closes the guide with its X.
		grants = undefined;
		bridgeMocks.updatePrivacyGuide.mockResolvedValue(false);
		const readsBefore = bridgeMocks.getAppPrivacy.mock.calls.length;
		const updatesBefore = bridgeMocks.updatePrivacyGuide.mock.calls.length;
		// The failed read still reports in, with the last grants the guide showed.
		await waitFor(() => {
			expect(bridgeMocks.getAppPrivacy.mock.calls.length).toBeGreaterThan(readsBefore);
			expect(bridgeMocks.updatePrivacyGuide.mock.calls.length).toBeGreaterThan(updatesBefore);
		}, { timeout: 4_000 });
		expect(bridgeMocks.updatePrivacyGuide).toHaveBeenLastCalledWith("orchestrator", { accessibility: false, screenRecording: false });
		await waitFor(() => undefined);
		const reads = bridgeMocks.getAppPrivacy.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		expect(bridgeMocks.getAppPrivacy.mock.calls.length).toBe(reads);
	}, 10_000);

	it("still follow the guide when a read fails while it is opening", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		let grants: { accessibility: boolean; screenRecording: boolean } | undefined = { accessibility: false, screenRecording: false };
		bridgeMocks.getAppPrivacy.mockImplementation(async () => grants);
		bridgeMocks.requestAppPrivacy.mockResolvedValue({ accessibility: false, screenRecording: false });
		let opened: () => void = () => undefined;
		bridgeMocks.showPrivacyGuide.mockImplementation(() => new Promise<void>((resolve) => { opened = resolve; }));
		const { client } = renderSection();

		await userEvent.click(await appGear());
		await waitFor(() => expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalled());
		// A focus refetch fails before the guide finishes opening.
		grants = undefined;
		const readsBefore = bridgeMocks.getAppPrivacy.mock.calls.length;
		await client.invalidateQueries({ queryKey: ["computer-use", "app-privacy"] });
		await waitFor(() => expect(bridgeMocks.getAppPrivacy.mock.calls.length).toBeGreaterThan(readsBefore));
		// The user closes the guide with its X as soon as it is up.
		bridgeMocks.updatePrivacyGuide.mockResolvedValue(false);
		opened();
		await waitFor(() => expect(bridgeMocks.updatePrivacyGuide).toHaveBeenCalledWith("orchestrator", { accessibility: false, screenRecording: false }));
		await waitFor(() => undefined);
		const reads = bridgeMocks.getAppPrivacy.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 2_500));
		expect(bridgeMocks.getAppPrivacy.mock.calls.length).toBe(reads);
	}, 10_000);

	it("show their own failure under their section, not Cua Driver's", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		bridgeMocks.getAppPrivacy.mockResolvedValue({ accessibility: false, screenRecording: false });
		bridgeMocks.requestAppPrivacy.mockRejectedValue(new Error("System Settings did not open"));
		renderSection();

		await userEvent.click(await appGear());
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("System Settings did not open");
		// Below the native section's row, so it reads as that section's error.
		expect(screen.getByText("Grant macOS permissions to Orchestrator").compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it("keep Cua Driver's failures under Cua Driver, above their section", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		bridgeMocks.getAppPrivacy.mockResolvedValue({ accessibility: true, screenRecording: true });
		apiMocks.post.mockResolvedValue({ data: undefined, error: { message: "Installer could not start" } });
		renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Install · Official installer" }));
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Installer could not start");
		expect(screen.getByText("Native computer use").compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
	});

	it("says when they cannot be checked", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		daemon({ status: () => notInstalled });
		renderSection();
		expect(await screen.findByText("Could not check Orchestrator's permissions.")).toBeInTheDocument();
		expect(await appGear()).toBeDisabled();
	});
});

describe("ComputerUseSection", () => {
	it("offers the official installer when Cua Driver is missing", async () => {
		daemon({ status: () => notInstalled });
		apiMocks.post.mockResolvedValue({ data: { target: "cua-driver", status: "running" }, error: undefined });
		renderSection();

		const install = await screen.findByRole("button", { name: "Install · Official installer" });
		expect(screen.getByText("Powers Orchestrator's computer use tools, so agents in chat sessions can see the screen and operate desktop apps.")).toBeInTheDocument();
		expect(screen.queryByText("Background service")).not.toBeInTheDocument();

		await userEvent.click(install);
		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/system/install/{target}", { params: { path: { target: "cua-driver" } } });
		expect(await screen.findByRole("status")).toHaveTextContent("Installing…");
	});

	it("refreshes status when a running install finishes", async () => {
		let current = notInstalled;
		let job: Record<string, unknown> = { target: "cua-driver", status: "running" };
		daemon({ status: () => current, job: () => job });
		renderSection();
		expect(await screen.findByRole("status")).toHaveTextContent("Installing…");

		current = installed;
		job = { target: "cua-driver", status: "succeeded", output: "installed cua-driver" };
		expect(await screen.findByText("0.28.2", {}, { timeout: 4_000 })).toBeInTheDocument();
		expect(screen.getByText("Installed")).toBeInTheDocument();
		expect(screen.queryByText("Background service")).not.toBeInTheDocument();
	});

	it("turns agent access on once a fresh install succeeds", async () => {
		let current = notInstalled;
		let job: Record<string, unknown> = { target: "cua-driver", status: "idle" };
		daemon({ status: () => current, job: () => job });
		apiMocks.post.mockImplementation(async () => {
			job = { target: "cua-driver", status: "running" };
			return { data: job, error: undefined };
		});
		renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Install · Official installer" }));
		expect(settingsMocks.update).not.toHaveBeenCalled();
		current = installed;
		job = { target: "cua-driver", status: "succeeded" };
		await waitFor(() => expect(settingsMocks.update).toHaveBeenCalledWith(true), { timeout: 4_000 });
	});

	it("leaves agent access alone after an update", async () => {
		let current: Status = { ...installed, latestVersion: "0.37.0", updateAvailable: true };
		let job: Record<string, unknown> = { target: "cua-driver", status: "idle" };
		daemon({ status: () => current, job: () => job });
		apiMocks.post.mockImplementation(async () => {
			job = { target: "cua-driver", status: "running" };
			return { data: job, error: undefined };
		});
		renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Update to 0.37.0" }));
		current = { ...installed, version: "0.37.0", latestVersion: "0.37.0" };
		job = { target: "cua-driver", status: "succeeded" };
		expect(await screen.findByText("0.37.0", {}, { timeout: 4_000 })).toBeInTheDocument();
		expect(settingsMocks.update).not.toHaveBeenCalled();
	});

	it("shows the driver's state once installed and offers an update", async () => {
		daemon({ status: () => ({ ...installed, latestVersion: "0.37.0", updateAvailable: true, releaseNotesUrl: "https://example.test/notes" }) });
		apiMocks.post.mockResolvedValue({ data: { target: "cua-driver", status: "running" }, error: undefined });
		renderSection();

		const update = await screen.findByRole("button", { name: "Update to 0.37.0" });
		expect(screen.queryByText("Background service")).not.toBeInTheDocument();
		expect(screen.getByText("Grant macOS permissions")).toBeInTheDocument();
		expect(screen.queryByText(/Accessibility: Granted/)).not.toBeInTheDocument();
		expect(screen.queryByText("/Users/me/.local/bin/cua-driver")).not.toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Let agents use this computer" })).toBeEnabled();

		await userEvent.click(update);
		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/system/install/{target}", { params: { path: { target: "cua-driver" } } });
	});

	it("starts a stopped background service", async () => {
		daemon({ status: () => ({ ...installed, daemon: "stopped", permissions: { accessibility: "unknown", screenRecording: "unknown", granting: false } }) });
		apiMocks.post.mockResolvedValue({ data: installed, error: undefined });
		renderSection();

		expect(await screen.findByText("The background service isn't running.")).toBeInTheDocument();
		expect(screen.getByText("Start the background service to check them.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Start" }));

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/computer-use/daemon/start");
		await waitFor(() => expect(screen.queryByText("Background service")).not.toBeInTheDocument());
	});

	it("asks macOS for missing permissions from the gear and docks the guide on the missing pane", async () => {
		daemon({ status: () => ({ ...installed, permissions: { accessibility: "granted", screenRecording: "missing", granting: false } }) });
		apiMocks.post.mockResolvedValue({ data: { ...installed, permissions: { accessibility: "granted", screenRecording: "missing", granting: true } }, error: undefined });
		renderSection();

		expect(await screen.findByText("Accessibility: Granted · Screen Recording: Missing")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Open in System Settings" }));

		expect(apiMocks.post).toHaveBeenCalledWith("/api/v1/computer-use/permissions/grant");
		expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalledWith(expect.objectContaining({
			pane: "screenRecording",
			granted: { accessibility: true, screenRecording: false },
			text: expect.objectContaining({ drag: "Drag CuaDriver into the list above", labels: { accessibility: "Accessibility", screenRecording: "Screen Recording" } }),
		}));
		// While macOS waits on the user, the gear spins and cannot be pressed again.
		await waitFor(() => expect(screen.getByRole("button", { name: "Open in System Settings" })).toHaveAttribute("aria-busy", "true"));
		expect(screen.getByRole("button", { name: "Open in System Settings" })).toBeDisabled();
		await waitFor(() => expect(bridgeMocks.updatePrivacyGuide).toHaveBeenCalledWith("cuaDriver", { accessibility: true, screenRecording: false }));
	});

	it("opens the guide from the gear when everything is granted", async () => {
		daemon({ status: () => installed });
		renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Open in System Settings" }));

		expect(apiMocks.post).not.toHaveBeenCalledWith("/api/v1/computer-use/permissions/grant");
		expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalledWith(expect.objectContaining({
			pane: "accessibility",
			granted: { accessibility: true, screenRecording: true },
			text: expect.objectContaining({ allowed: "CuaDriver is allowed here", allowedHint: "Turn off its switch to revoke access." }),
		}));
		// Still followed: a revoke made from the strip reaches it.
		await waitFor(() => expect(bridgeMocks.updatePrivacyGuide).toHaveBeenCalledWith("cuaDriver", { accessibility: true, screenRecording: true }));
	});

	it("sends AO's resolved theme, not the OS appearance", async () => {
		daemon({ status: () => installed });
		renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Open in System Settings" }));

		expect(bridgeMocks.showPrivacyGuide).toHaveBeenCalledWith(expect.objectContaining({
			appearance: expect.objectContaining({ scheme: expect.stringMatching(/^(light|dark)$/), colors: expect.any(Object) }),
		}));
	});

	it("closes the guide when the page goes away", async () => {
		daemon({ status: () => installed });
		const { unmount } = renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Open in System Settings" }));
		await waitFor(() => expect(bridgeMocks.updatePrivacyGuide).toHaveBeenCalled());
		unmount();

		expect(bridgeMocks.closePrivacyGuide).toHaveBeenCalledTimes(1);
	});

	it("stops following grants once the guide reports itself closed", async () => {
		daemon({ status: () => installed });
		bridgeMocks.updatePrivacyGuide.mockResolvedValue(false);
		const { client, unmount } = renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Open in System Settings" }));
		await waitFor(() => expect(bridgeMocks.updatePrivacyGuide).toHaveBeenCalledTimes(1));
		await client.refetchQueries({ queryKey: ["computer-use", "status"] });

		expect(bridgeMocks.updatePrivacyGuide).toHaveBeenCalledTimes(1);
		unmount();
		expect(bridgeMocks.closePrivacyGuide).not.toHaveBeenCalled();
	});

	it("shows a spinning gear for macOS permissions while status loads", async () => {
		document.documentElement.dataset.aoPlatform = "darwin";
		apiMocks.get.mockReturnValue(new Promise(() => undefined));
		renderSection();

		const gear = await screen.findByRole("button", { name: "Open in System Settings" });
		expect(gear).toHaveAttribute("aria-busy", "true");
		expect(gear).toBeDisabled();
		delete document.documentElement.dataset.aoPlatform;
	});

	it("hands over the command when AO cannot run the installer here", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		daemon({ status: () => ({ ...notInstalled, platform: "linux" }), job: { target: "cua-driver", status: "unsupported", command: "curl -fsSL https://cua.ai/driver/install.sh | bash", error: "bash was not found on PATH. Copy the install command and run it in a terminal, or follow https://cua.ai/docs/how-to-guides/driver/install." } });
		renderSection();

		expect(await screen.findByText(/^bash was not found on PATH\. Copy the install command and run it in a terminal, or follow https:\/\/cua\.ai\/docs/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
		expect(writeText).toHaveBeenCalledWith("curl -fsSL https://cua.ai/driver/install.sh | bash");
	});

	it("hands over the command for an update AO cannot run here", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		const unsupported = { target: "cua-driver", status: "unsupported", command: "curl -fsSL https://cua.ai/driver/install.sh | bash", error: "bash was not found on PATH." };
		daemon({ status: () => ({ ...installed, platform: "linux", latestVersion: "0.37.0", updateAvailable: true }), job: unsupported });
		renderSection();

		expect(await screen.findByText("bash was not found on PATH.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Update to 0.37.0" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open installation guide" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
		expect(writeText).toHaveBeenCalledWith("curl -fsSL https://cua.ai/driver/install.sh | bash");
	});

	it("ignores an unsupported installer once Cua Driver is current", async () => {
		daemon({ status: () => ({ ...installed, platform: "linux" }), job: { target: "cua-driver", status: "unsupported", command: "curl -fsSL https://cua.ai/driver/install.sh | bash", error: "bash was not found on PATH." } });
		renderSection();

		expect(await screen.findByText("Installed")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
		expect(screen.queryByText("bash was not found on PATH.")).not.toBeInTheDocument();
	});

	it("shows a failed install without its raw output", async () => {
		daemon({ status: () => notInstalled, job: { target: "cua-driver", status: "failed", error: "exit status 1", output: "error: /Applications is not writable", command: "/bin/bash <downloaded from https://cua.ai/driver/install.sh>" } });
		renderSection();

		expect(await screen.findByText("exit status 1")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry install" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Show diagnostics" })).not.toBeInTheDocument();
		expect(screen.queryByText(/\/Applications is not writable/)).not.toBeInTheDocument();
	});

	it("reports an action failure next to the section", async () => {
		daemon({ status: () => ({ ...installed, daemon: "stopped" }) });
		apiMocks.post.mockResolvedValue({ data: undefined, error: { message: "Could not start Cua Driver's background service: no desktop session" } });
		renderSection();

		await userEvent.click(await screen.findByRole("button", { name: "Start" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("no desktop session"));
	});

	it("turns on the agent standing instruction once Cua Driver is installed", async () => {
		daemon({ status: () => installed });
		renderSection();

		await screen.findByText("0.28.2");
		const toggle = screen.getByRole("switch", { name: "Let agents use this computer" });
		expect(toggle).not.toBeChecked();
		expect(screen.getByText(/New chat sessions get tools to read the screen and operate desktop apps/)).toBeInTheDocument();
		await userEvent.click(toggle);
		expect(settingsMocks.update).toHaveBeenCalledWith(true);
	});

	it("needs Cua Driver installed to turn agent access on", async () => {
		daemon({ status: () => notInstalled });
		renderSection();

		expect(await screen.findByRole("switch", { name: "Let agents use this computer" })).toBeDisabled();
		expect(screen.getByText("Install Cua Driver to turn this on.")).toBeInTheDocument();
	});

	it("can always turn agent access off, even without the driver", async () => {
		settingsMocks.computerUse = true;
		daemon({ status: () => notInstalled });
		renderSection();

		const toggle = await screen.findByRole("switch", { name: "Let agents use this computer" });
		expect(toggle).toBeChecked();
		expect(toggle).toBeEnabled();
		await userEvent.click(toggle);
		expect(settingsMocks.update).toHaveBeenCalledWith(false);
	});

	it("reports a failed toggle save", async () => {
		settingsMocks.error = "database is locked";
		daemon({ status: () => installed });
		renderSection();

		expect(await screen.findByRole("alert")).toHaveTextContent("database is locked");
	});
});

describe("Other computers", () => {
	it("says where computer use runs, read only, with no picker", async () => {
		daemon({ status: () => ({ ...installed, runsOn: "MacBook Pro" }) });
		const { client } = renderSection();
		expect(await screen.findByText("Computer use runs on MacBook Pro. Change it on MacBook Pro.")).toBeInTheDocument();
		expect(screen.queryByRole("combobox", { name: "Run computer use on" })).toBeNull();
		expect(screen.queryByText("Run computer use on")).toBeNull();
		expect(client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("MacBook Pro");
	});

	it("refreshes useComputerUseRunsElsewhere immediately on onLendChanged using summary status", async () => {
		const listeners = new Set<() => void>();
		remotesMocks.onLendChanged.mockImplementation((listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		});
		let runsOn: string | undefined;
		daemon({ status: () => ({ ...notInstalled, runsOn }) });

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
		const { result } = renderHook(() => [useComputerUseRunsElsewhere(true), useComputerUseRunsElsewhere(true)] as const, { wrapper });

		await waitFor(() => expect(apiMocks.get).toHaveBeenCalledWith("/api/v1/computer-use/status", { params: { query: { summary: true } } }));
		expect(result.current).toEqual([false, false]);
		expect(listeners.size).toBe(1);

		runsOn = "Studio Mac";
		act(() => {
			for (const listener of listeners) listener();
		});
		await waitFor(() => expect(result.current).toEqual([true, true]));
	});

	it("does not revert an intervening onLendChanged summary refresh when a slow full status resolves", async () => {
		const listeners = new Set<() => void>();
		remotesMocks.onLendChanged.mockImplementation((listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		});
		let runsOn: string | undefined;
		let fullCalls = 0;
		let resolveFirstFull: ((value: { data: Status; error: undefined }) => void) | undefined;
		let resolveSecondFull: ((value: { data: Status; error: undefined }) => void) | undefined;
		apiMocks.get.mockImplementation(async (path: string, options?: { params?: { query?: { summary?: boolean } } }) => {
			if (path === "/api/v1/computer-use/status") {
				if (options?.params?.query?.summary) return { data: { ...notInstalled, runsOn }, error: undefined };
				fullCalls += 1;
				if (fullCalls === 1) return await new Promise((resolve) => { resolveFirstFull = resolve; });
				if (fullCalls === 2) return await new Promise((resolve) => { resolveSecondFull = resolve; });
				return { data: { ...installed, runsOn }, error: undefined };
			}
			if (path === "/api/v1/system/install/{target}") return { data: { target: "cua-driver", status: "idle" }, error: undefined };
			if (path === "/api/v1/computer-use/remote") return { data: { devices: [], activity: [] }, error: undefined };
			return { data: undefined, error: { message: `unexpected ${path}` } };
		});

		function RunsElsewhereProbe() {
			const elsewhere = useComputerUseRunsElsewhere(true);
			return <span data-testid="runs-elsewhere">{String(elsewhere)}</span>;
		}

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ComputerUseSection />
				<RunsElsewhereProbe />
			</QueryClientProvider>,
			{ wrapper: TooltipProvider },
		);

		await waitFor(() => {
			expect(resolveFirstFull).toBeDefined();
			expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("false");
		});

		runsOn = "Studio Mac";
		act(() => {
			for (const listener of listeners) listener();
		});
		await waitFor(() => expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("true"));

		act(() => {
			resolveFirstFull?.({ data: { ...installed, runsOn: undefined }, error: undefined });
		});
		expect(await screen.findByText("Installed")).toBeInTheDocument();
		expect(client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("Studio Mac");
		expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("true");

		await waitFor(() => expect(resolveSecondFull).toBeDefined());
		act(() => {
			resolveSecondFull?.({ data: { ...installed, runsOn: "Studio Mac" }, error: undefined });
		});
		expect(await screen.findByText("Computer use runs on Studio Mac. Change it on Studio Mac.")).toBeInTheDocument();
		expect(client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("Studio Mac");
	});

	it("syncs runsOn from setStatus when fresh and does not revert an intervening onLendChanged refresh", async () => {
		daemon({ status: () => ({ ...installed, daemon: "stopped" }) });
		apiMocks.post.mockResolvedValue({ data: { ...installed, runsOn: "Mac Mini" }, error: undefined });
		const first = renderSection();
		await userEvent.click(await screen.findByRole("button", { name: "Start" }));
		await waitFor(() => expect(first.client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("Mac Mini"));
		first.unmount();

		const listeners = new Set<() => void>();
		remotesMocks.onLendChanged.mockImplementation((listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		});
		let runsOn: string | undefined;
		let fullCalls = 0;
		let resolveRefreshFull: ((value: { data: Status; error: undefined }) => void) | undefined;
		apiMocks.get.mockImplementation(async (path: string, options?: { params?: { query?: { summary?: boolean } } }) => {
			if (path === "/api/v1/computer-use/status") {
				if (options?.params?.query?.summary) return { data: { ...notInstalled, runsOn }, error: undefined };
				fullCalls += 1;
				if (fullCalls === 1) return { data: { ...installed, daemon: "stopped", runsOn }, error: undefined };
				return await new Promise((resolve) => { resolveRefreshFull = resolve; });
			}
			if (path === "/api/v1/system/install/{target}") return { data: { target: "cua-driver", status: "idle" }, error: undefined };
			if (path === "/api/v1/computer-use/remote") return { data: { devices: [], activity: [] }, error: undefined };
			return { data: undefined, error: { message: `unexpected ${path}` } };
		});
		let resolveStart: ((value: { data: Status; error: undefined }) => void) | undefined;
		apiMocks.post.mockImplementation(() => new Promise((resolve) => { resolveStart = resolve; }));

		function RunsElsewhereProbe() {
			const elsewhere = useComputerUseRunsElsewhere(true);
			return <span data-testid="runs-elsewhere">{String(elsewhere)}</span>;
		}

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={client}>
				<ComputerUseSection />
				<RunsElsewhereProbe />
			</QueryClientProvider>,
			{ wrapper: TooltipProvider },
		);

		const startButton = await screen.findByRole("button", { name: "Start" });
		await waitFor(() => expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("false"));
		await userEvent.click(startButton);
		await waitFor(() => expect(resolveStart).toBeDefined());

		runsOn = "Studio Mac";
		act(() => {
			for (const listener of listeners) listener();
		});
		await waitFor(() => expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("true"));

		act(() => {
			resolveStart?.({ data: { ...installed, runsOn: undefined }, error: undefined });
		});
		await waitFor(() => expect(screen.queryByText("Background service")).not.toBeInTheDocument());
		expect(client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("Studio Mac");
		expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("true");

		act(() => {
			resolveRefreshFull?.({ data: { ...installed, runsOn: "Studio Mac" }, error: undefined });
		});
		expect(await screen.findByText("Computer use runs on Studio Mac. Change it on Studio Mac.")).toBeInTheDocument();
	});

	it("invalidates cached full status when lending changes while Settings is closed without fetching until reopened", async () => {
		const listeners = new Set<() => void>();
		remotesMocks.onLendChanged.mockImplementation((listener: () => void) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		});
		let runsOn: string | undefined = "Mac A";
		let fullCalls = 0;
		let summaryCalls = 0;
		apiMocks.get.mockImplementation(async (path: string, options?: { params?: { query?: { summary?: boolean } } }) => {
			if (path === "/api/v1/computer-use/status") {
				if (options?.params?.query?.summary) {
					summaryCalls += 1;
					return { data: { ...notInstalled, runsOn }, error: undefined };
				}
				fullCalls += 1;
				return { data: { ...installed, runsOn }, error: undefined };
			}
			if (path === "/api/v1/system/install/{target}") return { data: { target: "cua-driver", status: "idle" }, error: undefined };
			if (path === "/api/v1/computer-use/remote") return { data: { devices: [], activity: [] }, error: undefined };
			return { data: undefined, error: { message: `unexpected ${path}` } };
		});

		function RunsElsewhereProbe() {
			const elsewhere = useComputerUseRunsElsewhere(true);
			return <span data-testid="runs-elsewhere">{String(elsewhere)}</span>;
		}

		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
		const view = render(
			<QueryClientProvider client={client}>
				<RunsElsewhereProbe />
				<ComputerUseSection />
			</QueryClientProvider>,
			{ wrapper: TooltipProvider },
		);

		expect(await screen.findByText("Computer use runs on Mac A. Change it on Mac A.")).toBeInTheDocument();
		await waitFor(() => expect(screen.getByTestId("runs-elsewhere")).toHaveTextContent("true"));
		expect(fullCalls).toBe(1);
		const summaryCallsAfterMount = summaryCalls;

		view.rerender(
			<QueryClientProvider client={client}>
				<RunsElsewhereProbe />
			</QueryClientProvider>,
		);
		expect(screen.queryByText("Computer use runs on Mac A. Change it on Mac A.")).toBeNull();

		runsOn = "Mac B";
		act(() => {
			for (const listener of listeners) listener();
		});
		await waitFor(() => expect(client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("Mac B"));
		expect(summaryCalls).toBe(summaryCallsAfterMount + 1);
		expect(fullCalls).toBe(1);

		view.rerender(
			<QueryClientProvider client={client}>
				<RunsElsewhereProbe />
				<ComputerUseSection />
			</QueryClientProvider>,
		);
		expect(await screen.findByText("Computer use runs on Mac B. Change it on Mac B.")).toBeInTheDocument();
		expect(fullCalls).toBe(2);

		runsOn = "Mac C";
		act(() => {
			for (const listener of listeners) listener();
		});
		expect(await screen.findByText("Computer use runs on Mac C. Change it on Mac C.")).toBeInTheDocument();
		await waitFor(() => expect(client.getQueryData<Status>(computerUseRunsElsewhereQueryKey)?.runsOn).toBe("Mac C"));
		expect(fullCalls).toBe(3);
		expect(summaryCalls).toBe(summaryCallsAfterMount + 2);
	});
});
