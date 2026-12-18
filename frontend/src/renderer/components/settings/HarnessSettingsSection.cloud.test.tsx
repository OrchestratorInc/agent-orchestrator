import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, isLoading: false, error: null, ready: true }) }));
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
	return render(<QueryClientProvider client={client}><TooltipProvider><HarnessSettingsSection /></TooltipProvider></QueryClientProvider>);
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

function cloudLine(page: HTMLElement): HTMLElement {
	const lines = page.querySelectorAll<HTMLElement>("[data-harness-cloud-line]");
	expect(lines).toHaveLength(1);
	return lines[0]!;
}

const local = (agent: string) => expect.objectContaining({ params: { path: { agent } } });

describe("AO Cloud on the Harness page", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		cloud.value = undefined;
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); });

	it("offers one Update for a harness that needs one on this computer and on Cloud", async () => {
		mockLocal({ codex: "behind_latest" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] });
		renderSection();
		// One row for the harness, whose one mark covers both places.
		expect(document.querySelectorAll('button[data-agent="codex"]')).toHaveLength(1);
		const listRow = document.querySelector<HTMLElement>('button[data-agent="codex"]')!;
		expect(await within(listRow).findByRole("img", { name: "Updates available on this computer and Cloud" })).toBeInTheDocument();

		const page = await openHarness("codex");
		const line = cloudLine(page);
		expect(line).toHaveTextContent("Cloud");
		expect(line).toHaveTextContent("v0.165.0");
		expect(line).toHaveTextContent("v0.167.0 available");
		// The line is part of the installation row, not a card of its own, and has no button of its own.
		expect(within(line).queryByRole("button", { name: "Update" })).toBeNull();
		expect(screen.getAllByRole("heading", { name: "Installation" })).toHaveLength(1);
		const updates = within(page).getAllByRole("button", { name: "Update" });
		expect(updates).toHaveLength(1);
		// Which places it covers shows on hover.
		await userEvent.hover(updates[0]!);
		expect(await screen.findByRole("tooltip")).toHaveTextContent("Updates this computer and Cloud");

		await userEvent.click(updates[0]!);
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledWith("codex"));
		await waitFor(() => expect(apiClient.POST).toHaveBeenCalledWith("/api/v1/agents/{agent}/install", local("codex")));
	});

	it("lets an admin update Cloud alone when only Cloud has an update", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true })] });
		renderSection();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		expect(await within(listRow).findByRole("img", { name: "v0.167.0 available on Cloud" })).toBeInTheDocument();
		const page = await openHarness("codex");
		expect(cloudLine(page)).toHaveTextContent("v0.167.0 available");
		const update = await within(page).findByRole("button", { name: "Update" });
		await userEvent.hover(update);
		expect(await screen.findByRole("tooltip")).toHaveTextContent("Updates Cloud");
		await userEvent.click(update);
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledWith("codex"));
		expect(apiClient.POST).not.toHaveBeenCalledWith("/api/v1/agents/{agent}/install", expect.anything());
	});

	it("shows a member Cloud's version read-only, with no update to make", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions({ editable: false, agents: [cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: false })] });
		renderSection();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		const page = await openHarness("codex");
		const line = cloudLine(page);
		expect(line).toHaveTextContent("v0.165.0");
		expect(line).not.toHaveTextContent("available");
		expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(listRow).queryByRole("img")).toBeNull();
		await userEvent.click(within(line).getByRole("button", { name: /Cloud/ }));
		expect(line).toHaveTextContent("Only organization owners and admins can change the Cloud version.");
		expect(within(line).queryByRole("button", { name: "Use AO-tested version" })).toBeNull();
	});

	it("keeps Cloud's line quiet when nothing needs an update", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", editable: true })] });
		renderSection();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		const page = await openHarness("codex");
		const line = cloudLine(page);
		expect(line).toHaveTextContent("Cloudv0.165.0");
		expect(line).not.toHaveTextContent("available");
		expect(line).not.toHaveTextContent("failed");
		expect(within(line).getAllByRole("button")).toHaveLength(1); // only the details toggle
		expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
		expect(within(listRow).queryByRole("img")).toBeNull();
	});

	it("holds Cloud's line in place while its versions load", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions(undefined);
		const view = renderSection();
		const page = await openHarness("codex");
		const loading = cloudLine(page);
		expect(loading).toHaveTextContent("Checking…");
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", { current: "0.165.0", editable: true })] });
		view.rerender(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection /></TooltipProvider></QueryClientProvider>);
		await waitFor(() => expect(document.querySelector("[data-harness-cloud-line]")).toHaveTextContent("v0.165.0"));
		expect(document.querySelectorAll("[data-harness-cloud-line]")).toHaveLength(1);
	});

	it("shows a failed install on Cloud in the same row, with the way back to the AO-tested version", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("codex", {
			current: "0.167.0", tested: "0.165.0", editable: true,
			failed: { error: "the download did not match the registry's integrity", output: "npm ERR! E500" },
		})] });
		renderSection();
		const listRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="codex"]')!);
		await waitFor(() => expect(listRow.querySelector(".bg-error")).not.toBeNull());
		const page = await openHarness("codex");
		const line = cloudLine(page);
		expect(line).toHaveTextContent("Update failed");
		await userEvent.click(within(line).getByRole("button", { name: /Cloud/ }));
		expect(line).toHaveTextContent("A Cloud session couldn't install it and ran the AO-tested v0.165.0.");
		expect(line).toHaveTextContent("the download did not match the registry's integrity");
		expect(line).toHaveTextContent("npm ERR! E500");
		await userEvent.click(within(line).getByRole("button", { name: "Use AO-tested version" }));
		await waitFor(() => expect(cloud.value!.resetVersion).toHaveBeenCalledWith("codex"));
	});

	it("gives Cloud its own Update when the harness is not installed here", async () => {
		mockLocal({ codex: "current" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [cloudHarnessEntry("cursor", { current: "2026.08.11-e8db854", latest: "2026.11.05-86047df", editable: true })] });
		renderSection();
		const page = await openHarness("cursor");
		const line = cloudLine(page);
		await userEvent.click(within(line).getByRole("button", { name: "Update" }));
		await waitFor(() => expect(cloud.value!.startUpdate).toHaveBeenCalledWith("cursor"));
		expect(within(page).getByRole("button", { name: "Install" })).toBeInTheDocument();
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

	it("isolates each Cloud model name's direction from its badges and reads the search in its own direction", async () => {
		providerConnections.value = [{ id: "cx-1", provider: "codex", label: "default", validationState: "valid" }];
		listUserAgentModels.mockResolvedValue({ source: "worker", models: [
			{ id: "rtl-dev", displayName: "نموذج Dev (2)", default: true },
			{ id: "gpt-latin", displayName: "GPT Latin (2)", default: false },
			...Array.from({ length: 10 }, (_, i) => ({ id: `model-${i}`, displayName: `Model ${i}` })),
		] });
		const { CloudHarnessModelsPanel } = await import("./harness/CloudHarnessModelsPanel");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(<QueryClientProvider client={client}><CloudHarnessModelsPanel agentId="codex" orgId="org-1" connected onOpenAccount={() => undefined} /></QueryClientProvider>);

		const list = await screen.findByRole("list", { name: "Available models" });
		const badge = within(list).getByText("Default");
		for (const label of ["نموذج Dev (2)", "GPT Latin (2)"]) {
			const name = within(list).getByText(label);
			expect(name).toHaveAttribute("dir", "auto");
			expect(name.textContent).toBe(label);
			expect(name).not.toContainElement(badge);
		}
		const search = screen.getByRole("searchbox");
		expect(search).toHaveAttribute("dir", "auto");
		await userEvent.type(search, "نموذج");
		expect(within(list).getAllByRole("listitem")).toHaveLength(1);
		expect(within(list).getByText("نموذج Dev (2)")).toHaveAttribute("dir", "auto");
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
