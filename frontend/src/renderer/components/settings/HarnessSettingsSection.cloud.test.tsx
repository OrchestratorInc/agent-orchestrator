import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appI18n } from "../../i18n";
import type { CloudHarnessVersions } from "../../hooks/useCloudHarnessVersions";
import { apiClient } from "../../lib/api-client";
import { CloudCpError } from "../../lib/cloud-cp";
import { cloudHarnessEntry, cloudHarnessVersions } from "../../test/cloud-harness-fixtures";
import { TooltipProvider } from "../ui/tooltip";
import { HarnessSettingsSection } from "./HarnessSettingsSection";

// AO Cloud's harness versions, as the hook would return them for the test.
const cloud = vi.hoisted(() => ({ value: undefined as CloudHarnessVersions | undefined }));
vi.mock("../../hooks/useCloudHarnessVersions", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudHarnessVersions")>();
	return { ...actual, useCloudHarnessVersions: () => cloud.value! };
});
// jsdom has no layout width; a test turns on the side-by-side layout here.
const layout = vi.hoisted(() => ({ wide: false }));
vi.mock("./harness/harness-ui", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./harness/harness-ui")>();
	return { ...actual, useWideLayout: () => layout.wide };
});
vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true, localEnabled: true, client: "", loading: false }) }));
const activeOrg = vi.hoisted(() => ({ id: "org-1" }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: activeOrg.id }, isLoading: false, error: null, ready: true }) }));
// The signed-in person's saved credentials (GET /me/providers), as the hook would return them.
const providerConnections = vi.hoisted(() => ({ value: [] as Array<{ id: string; provider: string; label: string; validationState: string; config?: Record<string, unknown> }> }));
vi.mock("../../hooks/useProviderConnections", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useProviderConnections")>();
	return { ...actual, useProviderConnections: () => ({ data: providerConnections.value, isSuccess: true }) };
});
const deleteGitHubPAT = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const listUserAgentModels = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ models: [] })));
const listCustomModelConnections = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ connections: [], harnessDefaults: [] })));
// Whether the control-plane client counts as signed in, for hooks that wait for it.
const cp = vi.hoisted(() => ({ ready: false }));
// The offering's features, when a test sets them; otherwise the real offering's.
const offering = vi.hoisted(() => ({ features: undefined as string[] | undefined }));
vi.mock("../../hooks/useCloudOffering", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudOffering")>();
	return {
		...actual,
		useCloudOffering: (...args: Parameters<typeof actual.useCloudOffering>) => {
			const result = actual.useCloudOffering(...args);
			return offering.features ? { ...result, features: offering.features } : result;
		},
	};
});
vi.mock("../../hooks/useCloudCp", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudCp")>();
	return {
		...actual,
		useCloudCp: (...args: Parameters<typeof actual.useCloudCp>) => {
			const real = actual.useCloudCp(...args);
			return { ...real, ready: real.ready || cp.ready, client: { ...real.client, deleteGitHubPAT, listUserAgentModels, listCustomModelConnections } };
		},
	};
});

/** Codex and Claude Code installed here (Cursor is not), each with its local release status. */
function mockLocal(status: { codex: "current" | "behind_latest"; claude?: "current" | "behind_latest" }) {
	const readiness = { agents: ["claude-code", "codex", "cursor"].map((id) => ({
		id, label: id,
		installation: { state: id === "cursor" ? "not_installed" : "installed", freshness: "fresh", reason: "", reasonCode: "", attemptedAt: null, checkedAt: null },
		authentication: { state: "authorized", freshness: "fresh", reason: "", reasonCode: "", attemptedAt: null, checkedAt: null },
		effectiveReadiness: id === "cursor" ? "not_ready" : "ready",
		usageCount: 0,
	})) };
	const plans = { agents: ["claude-code", "codex", "cursor"].map((agentId) => ({
		agentId, available: true, automatic: true, method: "npm", documentationUrl: "https://example.test",
		methods: [{ id: "npm", label: "npm", available: true, recommended: true, reinstallAvailable: true, updateAvailable: true }],
	})) };
	vi.spyOn(apiClient, "GET").mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/readiness") return { data: readiness } as never;
		if (path === "/api/v1/agents/installers") return { data: plans } as never;
		if (path === "/api/v1/agents/install-jobs") return { data: { jobs: [] } } as never;
		if (path === "/api/v1/agents/auth-plans") return { data: { plans: [] } } as never;
		if (path === "/api/v1/agents/{agent}/update-advisory") {
			const agentId = (options as { params: { path: { agent: string } } }).params.path.agent;
			const behind = (agentId === "codex" ? status.codex : status.claude ?? "current") === "behind_latest";
			return { data: { agentId, status: behind ? "behind_latest" : "current", currentVersion: behind ? "0.160.0" : "0.167.0", latestVersion: "0.167.0", maintenanceMethod: "npm", checkedAt: "2026-11-10T00:00:00Z" } } as never;
		}
		return { data: undefined } as never;
	});
	vi.spyOn(apiClient, "POST").mockImplementation(async (path, options) => {
		if (path === "/api/v1/agents/refresh" || path === "/api/v1/agents/readiness/ensure") return { data: readiness } as never;
		if (path === "/api/v1/agents/{agent}/install") {
			const agent = (options as { params: { path: { agent: string } } }).params.path.agent;
			return { data: { target: agent, method: "npm", status: "installing", startedAt: "2026-11-10T12:00:00Z" } } as never;
		}
		return { data: undefined } as never;
	});
}

function renderSection() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={client}><TooltipProvider delayDuration={0}><HarnessSettingsSection /></TooltipProvider></QueryClientProvider>);
}

async function openHarness(agentId: string): Promise<HTMLElement> {
	const row = await waitFor(() => {
		const element = document.querySelector<HTMLElement>(`button[data-agent="${agentId}"]`);
		if (!element) throw new Error("no row yet");
		return element;
	});
	fireEvent.click(row);
	return waitFor(() => {
		const page = document.querySelector<HTMLElement>(`div[data-agent="${agentId}"]`);
		if (!page) throw new Error("no page yet");
		return page;
	});
}

function cloudInstallation(page: HTMLElement): HTMLElement {
	const cards = page.querySelectorAll<HTMLElement>("[data-cloud-harness-installation]");
	expect(cards).toHaveLength(1);
	return cards[0]!.closest("section")!;
}

function renderCloudView() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return import("./harness/CloudHarnessContent").then(({ CloudHarnessContent }) =>
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>));
}

const local = (agent: string) => expect.objectContaining({ params: { path: { agent } } });

describe("AO Cloud on the Local view", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		cloud.value = undefined;
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); });

	it("leaves Cloud out: the row's Update covers this computer alone", async () => {
		mockLocal({ codex: "behind_latest" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] });
		renderSection();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		expect(await within(listRow).findByRole("img", { name: "v0.167.0 available" })).toBeInTheDocument();

		const page = await openHarness("codex");
		expect(page.querySelector("[data-cloud-harness-installation]")).toBeNull();
		expect(page).not.toHaveTextContent("v0.165.0");
		const update = within(page).getByRole("button", { name: "Update" });
		await userEvent.hover(update);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(screen.queryByRole("tooltip")).toBeNull();
		await userEvent.click(update);
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", local("codex")));
		expect(cloud.value!.startUpdate).not.toHaveBeenCalled();
	});

	it("marks nothing on the local list when only Cloud has an update", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] });
		renderSection();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		const page = await openHarness("codex");
		expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(listRow).queryByRole("img")).toBeNull();
	});
});

describe("AO Cloud updates on the Cloud view", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		activeOrg.id = "org-1";
		providerConnections.value = [];
		layout.wide = false;
	});
	afterEach(() => cleanup());

	it("lets an admin update Cloud from its own Installation card", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] });
		await renderCloudView();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		expect(within(listRow).getByRole("img", { name: "v0.167.0 available" })).toBeInTheDocument();

		const card = cloudInstallation(await openHarness("codex"));
		expect(card).toHaveTextContent("Installed version");
		expect(card).toHaveTextContent("Used by new Cloud sessions");
		expect(card).toHaveTextContent("v0.165.0");
		expect(card).toHaveTextContent("v0.167.0 available");
		await userEvent.click(within(card).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledWith("codex"));
	});

	it("explains why a failed update did not save, and offers it again", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] }, {
			startUpdate: vi.fn(async () => ({ error: "Cloud is unreachable" })),
		});
		await renderCloudView();
		const card = cloudInstallation(await openHarness("codex"));
		await userEvent.click(within(card).getByRole("button", { name: "Update" }));
		expect(await within(card).findByRole("alert")).toHaveTextContent("Cloud is unreachable");
		expect(within(card).getByRole("button", { name: "Retry update" })).toBeInTheDocument();
	});

	it("says nothing about Latest when Cloud could not check for a newer release", async () => {
		const unchecked = cloudHarnessEntry("codex", { current: "0.165.0", editable: true });
		unchecked.advisory = { ...unchecked.advisory, status: "unknown", latestVersion: undefined };
		cloud.value = cloudHarnessVersions({ editable: true, agents: [unchecked] });
		await renderCloudView();
		const card = cloudInstallation(await openHarness("codex"));
		expect(card).toHaveTextContent("v0.165.0");
		expect(card).not.toHaveTextContent("Latest");
		expect(within(card).queryByRole("button", { name: "Update" })).toBeNull();
	});

	it("tells screen readers which harness failed to install on Cloud", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", {
			current: "0.167.0", tested: "0.165.0", editable: true, failed: { error: "integrity mismatch" },
		})] });
		await renderCloudView();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		expect(listRow).toHaveAccessibleDescription("Not connected Update failed");
	});

	it("drops an update result from the organization the person has left", async () => {
		let finish: (result: { error?: string }) => void = () => undefined;
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] }, {
			startUpdate: vi.fn(() => new Promise<{ error?: string }>((resolve) => { finish = resolve; })),
		});
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const content = () => <QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>;
		const view = render(content());
		const card = cloudInstallation(await openHarness("codex"));
		await userEvent.click(within(card).getByRole("button", { name: "Update" }));
		expect(within(card).getByRole("button", { name: /Updating/ })).toBeDisabled();

		activeOrg.id = "org-2";
		view.rerender(content());
		const nextCard = cloudInstallation(await openHarness("codex"));
		await act(async () => finish({ error: "org-1 could not save the version" }));
		expect(within(nextCard).queryByRole("alert")).toBeNull();
		expect(within(nextCard).getByRole("button", { name: "Update" })).toBeEnabled();
	});

	it("keeps a failed return to the AO-tested version apart from an update", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.167.0", tested: "0.165.0", latest: "0.168.0", editable: true })] }, {
			resetVersion: vi.fn(async () => ({ error: "Couldn't switch Cloud back to the AO-tested version." })),
		});
		await renderCloudView();
		const card = cloudInstallation(await openHarness("codex"));
		await userEvent.click(within(card).getByRole("button", { name: "Details" }));
		await userEvent.click(within(card).getByRole("button", { name: "Use AO-tested version" }));
		expect(await within(card).findByRole("alert")).toHaveTextContent("Couldn't switch Cloud back to the AO-tested version.");
		expect(within(card).getByRole("button", { name: "Update" })).toBeInTheDocument();
		expect(within(card).queryByRole("button", { name: "Retry update" })).toBeNull();
		expect(card).not.toHaveTextContent("Update failed");
		await userEvent.click(within(card).getByRole("button", { name: "Use AO-tested version" }));
		await waitFor(() => expect(cloud.value!.resetVersion).toHaveBeenCalledTimes(2));
		expect(cloud.value!.startUpdate).not.toHaveBeenCalled();
	});

	it("shows a member Cloud's version read-only, with no update to make", async () => {
		cloud.value = cloudHarnessVersions({ editable: false, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: false })] });
		await renderCloudView();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		const card = cloudInstallation(await openHarness("codex"));
		expect(card).toHaveTextContent("v0.165.0");
		expect(card).toHaveTextContent("Only organization owners and admins can change the Cloud version.");
		expect(card).not.toHaveTextContent("available");
		expect(within(card).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(listRow).queryByRole("img")).toBeNull();
		await userEvent.click(within(card).getByRole("button", { name: "Details" }));
		expect(within(card).queryByRole("button", { name: "Use AO-tested version" })).toBeNull();
	});

	it("says Cloud is on the latest release when nothing needs an update", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", editable: true })] });
		await renderCloudView();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		const card = cloudInstallation(await openHarness("codex"));
		expect(card).toHaveTextContent("Latest");
		expect(card).not.toHaveTextContent("available");
		expect(within(card).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(listRow).queryByRole("img")).toBeNull();
	});

	it("shows a failed install on Cloud, with the way back to the AO-tested version", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", {
			current: "0.167.0", tested: "0.165.0", editable: true,
			failed: { error: "the download did not match the registry's integrity", output: "npm ERR! E500" },
		})] });
		await renderCloudView();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		expect(listRow.querySelector(".bg-error")).not.toBeNull();
		const card = cloudInstallation(await openHarness("codex"));
		expect(card).toHaveTextContent("Update failed");
		await userEvent.click(within(card).getByRole("button", { name: "Details" }));
		expect(card).toHaveTextContent("A Cloud session couldn't install it and ran the AO-tested v0.165.0.");
		expect(card).toHaveTextContent("the download did not match the registry's integrity");
		expect(card).toHaveTextContent("npm ERR! E500");
		await userEvent.click(within(card).getByRole("button", { name: "Use AO-tested version" }));
		await waitFor(() => expect(cloud.value!.resetVersion).toHaveBeenCalledWith("codex"));
	});
});

describe("Cloud harness tab", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		cloud.value = cloudHarnessVersions({ editable: true, agents: [] });
		providerConnections.value = [];
		deleteGitHubPAT.mockClear();
		listUserAgentModels.mockReset();
		listUserAgentModels.mockResolvedValue({ models: [] });
		listCustomModelConnections.mockReset();
		listCustomModelConnections.mockResolvedValue({ connections: [], harnessDefaults: [] });
		offering.features = undefined;
		cp.ready = false;
		layout.wide = false;
	});
	afterEach(() => cleanup());

	it("shows a harness with a saved base URL ready on its endpoint, not as not connected", async () => {
		offering.features = ["custom-model-endpoints", "custom-model-sessions"];
		cp.ready = true;
		listCustomModelConnections.mockResolvedValue({ connections: [{
			id: "c-1", orgId: "org-1", name: "claude-code", baseUrl: "https://api.moonshot.ai/anthropic", apiBase: "", protocol: "anthropic",
			authStyle: "auto", hasApiKey: true, defaultModelId: "kimi-k3", listStatus: "unsupported", models: [],
			manualModels: [{ id: "kimi-k3", displayName: "kimi-k3", check: "unchecked" }],
			harnesses: ["opencode", "claude-code"], capabilities: { responses: null },
			createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
		}], harnessDefaults: [] });
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		// No Claude Code login, only its endpoint: the list counts it ready, Codex not.
		await waitFor(() => expect(document.getElementById("cloud-harness-list-status-claude-code")).toHaveTextContent("Ready on your custom endpoint"));
		expect(document.getElementById("cloud-harness-list-status-codex")).toHaveTextContent("Not connected");
		const claude = await openHarness("claude-code");
		expect(within(claude).getByText("Ready on your custom endpoint")).toBeInTheDocument();
		expect(within(claude).queryByText("Not connected")).toBeNull();
		// A login stays available, but is optional on the endpoint.
		expect(within(claude).getByRole("button", { name: "Login" })).toBeInTheDocument();
	});

	it("keeps a saved base URL not connected while sessions cannot run on it", async () => {
		offering.features = ["custom-model-endpoints"];
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);
		await waitFor(() => expect(document.getElementById("cloud-harness-list-status-claude-code")).toHaveTextContent("Not connected"));
	});

	it("keeps the open page on a harness the search still lists, side by side", async () => {
		layout.wide = true;
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const content = (search: string) => <QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search={search} /></TooltipProvider></QueryClientProvider>;
		const openPage = () => document.querySelector<HTMLElement>("div[data-agent]")?.dataset.agent;
		const view = render(content(""));

		// The first harness opens beside the list; another stays open while the search lists it.
		await waitFor(() => expect(openPage()).toBe("claude-code"));
		fireEvent.click(document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		await waitFor(() => expect(openPage()).toBe("codex"));
		view.rerender(content("cod"));
		expect(openPage()).toBe("codex");

		// A search that leaves it out opens the first match instead, or no page at all.
		view.rerender(content("cursor"));
		await waitFor(() => expect(openPage()).toBe("cursor"));
		view.rerender(content("no-such-harness"));
		await waitFor(() => expect(openPage()).toBeUndefined());
		expect(screen.getByText("No harnesses match your search.")).toBeInTheDocument();
	});

	it("still lets a person remove a GitHub token they saved before, and offers nothing to save one", async () => {
		// A token saved before the GitHub App, still marked valid: the control plane keeps it
		// and can use it, so it must stay removable even though nothing saves one now.
		providerConnections.value = [{ id: "gh-1", provider: "github", label: "default", validationState: "valid" }];
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);
		const row = await waitFor(() => {
			const element = view.container.querySelector<HTMLElement>("[data-saved-github-token]");
			if (!element) throw new Error("no saved token row yet");
			return element;
		});
		expect(within(row).getByText("GitHub token")).toBeInTheDocument();
		expect(view.container.querySelector('input[type="password"]')).toBeNull();
		expect(screen.queryByRole("button", { name: "Save token" })).toBeNull();
		await userEvent.click(within(row).getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(deleteGitHubPAT).toHaveBeenCalledTimes(1));
	});

	it("treats a GitHub token that is already gone as removed, and still reports any other failure", async () => {
		providerConnections.value = [{ id: "gh-1", provider: "github", label: "default", validationState: "valid" }];
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(client, "invalidateQueries");
		const view = render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);
		const row = await waitFor(() => {
			const element = view.container.querySelector<HTMLElement>("[data-saved-github-token]");
			if (!element) throw new Error("no saved token row yet");
			return element;
		});

		// Removed from another device first: the control plane answers 404 not_found.
		deleteGitHubPAT.mockRejectedValueOnce(new CloudCpError("not found", { status: 404, code: "not_found" }));
		await userEvent.click(within(row).getByRole("button", { name: "Remove" }));
		await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(1));
		expect(within(row).queryByRole("alert")).toBeNull();

		// A real failure still says so, and the row is refetched to match the control plane.
		deleteGitHubPAT.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 503, code: "unavailable" }));
		await userEvent.click(within(row).getByRole("button", { name: "Remove" }));
		expect(await within(row).findByRole("alert")).toHaveTextContent("Could not remove the GitHub token.");
		expect(invalidate).toHaveBeenCalledTimes(2);
	});

	it("opens a harness on a page with only Account and Models, its models read from Cloud", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		let answer: (value: unknown) => void = () => {};
		listUserAgentModels.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const catalog = { source: "worker", models: [
			{ id: "gpt-5.5", displayName: "GPT-5.5", default: true, efforts: ["low", "high"] },
			{ id: "gpt-5.5-mini", displayName: "GPT-5.5 mini", default: false },
		] };
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const page = await openHarness("codex");
		expect(within(page).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Account", "Models"]);
		expect(within(page).getByText("Connected")).toBeInTheDocument();
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		// Until Cloud answers, the tab says it is loading.
		expect(await within(page).findByRole("status")).toHaveTextContent("Loading models…");
		answer(catalog);
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(page).queryByText("Loading models…")).toBeNull();
		expect(within(list).getAllByRole("listitem")).toHaveLength(2);
		expect(within(list).getByText("Default")).toBeInTheDocument();
		expect(within(list).getByText("Effort: low · high")).toBeInTheDocument();
		// Cloud pickers list every model, so there is nothing to switch off.
		expect(within(page).queryByRole("switch")).toBeNull();
		expect(listUserAgentModels).toHaveBeenCalledWith("org-1", "codex", expect.anything());
	});

	it("explains, without an error, that Cloud keeps no model list for OpenCode", async () => {
		providerConnections.value = [{ id: "oc-1", provider: "opencode", label: "default", validationState: "valid" }];
		// Cloud pins no OpenCode CLI, so it has no list to give.
		listUserAgentModels.mockRejectedValue(new CloudCpError("no catalog", { status: 409, code: "MODEL_CATALOG_UNAVAILABLE" }));
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const page = await openHarness("opencode");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		expect(await within(page).findByText("Cloud has no model list for OpenCode. Choose its model when you start a Cloud task.")).toBeInTheDocument();
		expect(within(page).queryByRole("alert")).toBeNull();
		expect(within(page).queryByText("Could not load models.")).toBeNull();
		// Cloud's answer, not a fixed list, is what says it keeps none.
		expect(listUserAgentModels).toHaveBeenCalledWith("org-1", "opencode", expect.anything());
	});

	it("shows Cloud's version in an Installation card, only for a harness whose release Cloud manages", async () => {
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.172.0", editable: true })] });
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		// As on the local Account tab: an Installation card with the version, above the account.
		const codex = await openHarness("codex");
		expect(within(codex).getByRole("heading", { name: "Installation" })).toBeInTheDocument();
		expect(within(codex).getByText("Installed version")).toBeInTheDocument();
		expect(within(codex).getByText("v0.172.0")).toBeInTheDocument();
		// Claude Code's release is Cloud's to manage, so a missing version is worth saying.
		fireEvent.click(screen.getByRole("button", { name: "All harnesses" }));
		expect(within(await openHarness("claude-code")).getByText("Version unavailable")).toBeInTheDocument();
		// OpenCode runs whatever its image ships: no Installation card at all.
		fireEvent.click(screen.getByRole("button", { name: "All harnesses" }));
		const opencode = await openHarness("opencode");
		expect(within(opencode).getByText("Not connected")).toBeInTheDocument();
		expect(within(opencode).queryByRole("heading", { name: "Installation" })).toBeNull();
	});

	it("says Cloud's version is being checked, not unavailable, while the versions load", async () => {
		cloud.value = cloudHarnessVersions(undefined);
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const codex = await openHarness("codex");
		expect(within(codex).getByText("Checking…")).toBeInTheDocument();
		expect(within(codex).queryByText("Version unavailable")).toBeNull();
	});

	it("labels the account row as the local tab does: a dot, how it is logged in, and Log in again", async () => {
		providerConnections.value = [
			{ id: "cl-1", provider: "claude-code", label: "default", validationState: "valid", config: { credentialType: "oauth_token" } },
			{ id: "cx-1", provider: "codex", label: "default", validationState: "valid", config: { credentialType: "api_key" } },
		];
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const claude = await openHarness("claude-code");
		expect(within(claude).getByText("Connected")).toBeInTheDocument();
		expect(within(claude).getByText("Signed in with an account")).toBeInTheDocument();
		expect(within(claude).getByRole("button", { name: "Log in again" })).toBeInTheDocument();
		expect(within(claude).queryByRole("button", { name: "Login" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "All harnesses" }));
		expect(within(await openHarness("codex")).getByText("Using an API key")).toBeInTheDocument();
	});

	it("lists OpenCode's Cloud models once Cloud keeps a list for it", async () => {
		providerConnections.value = [{ id: "oc-1", provider: "opencode", label: "default", validationState: "valid" }];
		listUserAgentModels.mockResolvedValue({ source: "release", models: [{ id: "anthropic/claude-sonnet-5", displayName: "Claude Sonnet 5", default: true }] });
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const page = await openHarness("opencode");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		const list = await within(page).findByRole("list", { name: "Available models" });
		expect(within(list).getAllByRole("listitem")).toHaveLength(1);
		expect(within(page).queryByText(/Cloud has no model list/)).toBeNull();
	});

	it("reads a 404 without an error envelope as a failure, not as an older control plane", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		listUserAgentModels.mockRejectedValue(new CloudCpError("not found", { status: 404 }));
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const page = await openHarness("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		expect(await within(page).findByRole("alert")).toHaveTextContent("Could not load models.");
		expect(within(page).queryByText(/Cloud has no model list/)).toBeNull();
	});

	it("says when the list is Cloud's default one, and that it is the default account's among several", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		listUserAgentModels.mockResolvedValue({ source: "release", models: [{ id: "gpt-5.5", displayName: "GPT-5.5", default: true }] });
		const { CloudHarnessModelsPanel } = await import("./harness/CloudHarnessModelsPanel");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const panel = (multiAccount: boolean) => <QueryClientProvider client={client}><CloudHarnessModelsPanel agentId="codex" orgId="org-1" connected multiAccount={multiAccount} onOpenAccount={() => undefined} /></QueryClientProvider>;
		const view = render(panel(false));

		expect(await screen.findByText("Cloud's default list for Codex. Your account's own models replace it once Cloud has read them.")).toBeInTheDocument();
		expect(screen.queryByText("Models for your default account.")).toBeNull();
		view.rerender(panel(true));
		expect(screen.getByText("Models for your default account.")).toBeInTheDocument();
	});

	it("clears the Cloud model filter on the first Escape and keeps focus", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		listUserAgentModels.mockResolvedValue({ source: "worker", models: Array.from({ length: 12 }, (_, i) => ({ id: `model-${i}`, displayName: `Model ${i}` })) });
		const { CloudHarnessModelsPanel } = await import("./harness/CloudHarnessModelsPanel");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><CloudHarnessModelsPanel agentId="codex" orgId="org-1" connected onOpenAccount={() => undefined} /></QueryClientProvider>);

		const filter = await screen.findByRole("searchbox");
		await userEvent.type(filter, "model-1");
		await userEvent.keyboard("{Escape}");
		expect(filter).toHaveValue("");
		expect(filter).toHaveFocus();
	});

	it("leaves the caption out once the list is the account's own", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		listUserAgentModels.mockResolvedValue({ source: "worker", models: [{ id: "gpt-5.5", displayName: "GPT-5.5", default: true }] });
		const { CloudHarnessModelsPanel } = await import("./harness/CloudHarnessModelsPanel");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><CloudHarnessModelsPanel agentId="codex" orgId="org-1" connected onOpenAccount={() => undefined} /></QueryClientProvider>);

		expect(await screen.findByRole("list", { name: "Available models" })).toBeInTheDocument();
		expect(screen.queryByText(/Cloud's default list/)).toBeNull();
	});

	it("still reports a Cloud model list that failed to load", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		listUserAgentModels.mockRejectedValue(new CloudCpError("unavailable", { status: 503, code: "unavailable" }));
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const page = await openHarness("codex");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		expect(await within(page).findByRole("alert")).toHaveTextContent("Could not load models.");
		expect(within(page).queryByText(/Cloud has no model list/)).toBeNull();
	});

	it("asks to log in before listing a harness's Cloud models", async () => {
		// Cloud answers any account with its release list; it must not stand in for a login.
		listUserAgentModels.mockResolvedValue({ source: "release", models: [{ id: "opus", displayName: "Opus", default: true }] });
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);

		const page = await openHarness("claude-code");
		await userEvent.click(within(page).getByRole("tab", { name: "Models" }));
		expect(await within(page).findByText("Log in to Claude Code to load its models.")).toBeInTheDocument();
		expect(within(page).queryByRole("list", { name: "Available models" })).toBeNull();
		expect(listUserAgentModels).not.toHaveBeenCalled();
		await userEvent.click(within(page).getByRole("button", { name: "Account" }));
		expect(within(page).getByRole("tab", { name: "Account" })).toHaveAttribute("data-state", "active");
		expect(within(page).getByRole("button", { name: "Login" })).toBeInTheDocument();
	});

	it("offers no GitHub personal access token: Cloud reaches private repositories through the GitHub App", async () => {
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(<QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" /></TooltipProvider></QueryClientProvider>);
		// The Cloud agents are listed as before.
		expect(await screen.findByText("Codex")).toBeInTheDocument();
		expect(screen.queryByText("GitHub private repositories")).toBeNull();
		expect(screen.queryByText("GitHub token")).toBeNull();
		expect(screen.queryByRole("button", { name: "Save token" })).toBeNull();
		expect(view.container.querySelector('input[type="password"]')).toBeNull();
		expect(view.container.querySelector('[placeholder^="github_pat_"]')).toBeNull();
	});
});
