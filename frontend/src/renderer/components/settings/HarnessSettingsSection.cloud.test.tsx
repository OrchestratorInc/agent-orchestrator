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
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" }, isLoading: false, error: null, ready: true }) }));
// The signed-in person's saved credentials (GET /me/providers), as the hook would return them.
const providerConnections = vi.hoisted(() => ({ pending: false, value: [] as Array<{ id: string; provider: string; label: string; validationState: string; config?: Record<string, unknown> }> }));
vi.mock("../../hooks/useProviderConnections", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useProviderConnections")>();
	return { ...actual, useProviderConnections: () => providerConnections.pending ? { isPending: true } : { data: providerConnections.value, isSuccess: true } };
});
const deleteGitHubPAT = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
// The agents Cloud lists for the org; its own hook is covered in useCloudAgents.test.tsx.
const cloudAgentsState = vi.hoisted(() => ({ pending: false, agents: undefined as readonly string[] | undefined, notReady: {} as Record<string, { signedOut: boolean; reason: string }>, error: null as Error | null, changed: () => {} }));
vi.mock("../../hooks/useCloudAgents", async () => {
	const { CLOUD_AGENT_PROVIDERS } = await import("../../lib/cloud-agents");
	const { useSyncExternalStore } = await import("react");
	return { refreshCloudAgents: async () => {}, useCloudAgents: () => {
		const agents = useSyncExternalStore((changed) => { cloudAgentsState.changed = changed; return () => {}; }, () => cloudAgentsState.agents);
		return { agents: cloudAgentsState.pending ? undefined : agents ?? CLOUD_AGENT_PROVIDERS, notReady: cloudAgentsState.notReady, error: cloudAgentsState.error };
	} };
});
const deleteUserAgentConnection = vi.hoisted(() => vi.fn(async (): Promise<void> => undefined));
const listAgentAccounts = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ agentAccounts: [] })));
const me = vi.hoisted(() => vi.fn(async (): Promise<unknown> => new Promise(() => {})));
const listUserAgentModels = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ models: [] })));
const listCustomModelConnections = vi.hoisted(() => vi.fn(async (): Promise<unknown> => ({ connections: [], harnessDefaults: [] })));
// Whether the control-plane client counts as signed in, for hooks that wait for it.
const cp = vi.hoisted(() => ({ ready: false }));
// The offering's features, when a test sets them; otherwise the real offering's.
const offering = vi.hoisted(() => ({ features: undefined as string[] | undefined, me: undefined as { chatHarnesses: string[]; agentAccounts: boolean } | undefined }));
vi.mock("../../hooks/useCloudOffering", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudOffering")>();
	return {
		...actual,
		useCloudOffering: (...args: Parameters<typeof actual.useCloudOffering>) => {
			const result = actual.useCloudOffering(...args);
			return { ...result, ...(offering.features ? { features: offering.features } : {}), ...(offering.me ? { ...offering.me, source: "offering" as const } : {}) };
		},
	};
});
vi.mock("../../hooks/useCloudCp", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../hooks/useCloudCp")>();
	return {
		...actual,
		useCloudCp: (...args: Parameters<typeof actual.useCloudCp>) => {
			const real = actual.useCloudCp(...args);
			return { ...real, ready: real.ready || cp.ready, client: { ...real.client, deleteGitHubPAT, deleteUserAgentConnection, listAgentAccounts, me, listUserAgentModels, listCustomModelConnections } };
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

describe("AO Cloud on the Harness page", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		cloud.value = undefined;
	});
	afterEach(() => { cleanup(); vi.restoreAllMocks(); });

	it("shows only this computer's version and update, whatever Cloud runs", async () => {
		mockLocal({ codex: "current", claude: "behind_latest" });
		cloud.value = cloudHarnessVersions({ editable: true, agents: [
			cloudHarnessEntry("codex", { current: "0.165.0", latest: "0.167.0", editable: true }),
			cloudHarnessEntry("claude-code", { current: "0.150.0", latest: "0.167.0", editable: true }),
		] });
		renderSection();
		const claudeRow = await waitFor(() => document.querySelector<HTMLElement>('button[data-agent="claude-code"]')!);
		expect(await within(claudeRow).findByRole("img", { name: "v0.167.0 available" })).toBeInTheDocument();
		expect(within(document.querySelector<HTMLElement>('button[data-agent="codex"]')!).queryByRole("img")).toBeNull();
		const page = await openHarness("codex");
		expect(await within(page).findByText("v0.167.0")).toBeInTheDocument();
		expect(within(page).queryByText("Cloud")).toBeNull();
		expect(within(page).queryByText("v0.165.0")).toBeNull();
		expect(within(page).queryByRole("button", { name: "Update" })).toBeNull();
	});
});

describe("Cloud harness tab", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
		cloud.value = cloudHarnessVersions({ editable: true, agents: [] });
		providerConnections.value = [];
		providerConnections.pending = false;
		deleteGitHubPAT.mockClear();
		listUserAgentModels.mockReset();
		listUserAgentModels.mockResolvedValue({ models: [] });
		listCustomModelConnections.mockReset();
		listCustomModelConnections.mockResolvedValue({ connections: [], harnessDefaults: [] });
		offering.features = undefined;
		offering.me = undefined;
		deleteUserAgentConnection.mockClear();
		listAgentAccounts.mockClear();
		cp.ready = false;
		layout.wide = false;
		cloudAgentsState.pending = false;
		cloudAgentsState.agents = undefined;
		cloudAgentsState.notReady = {};
		cloudAgentsState.error = null;
	});
	afterEach(() => cleanup());

	it("says it is checking, not blank, while Cloud's agent list loads", async () => {
		cloudAgentsState.pending = true;
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		expect(await screen.findByRole("status")).toHaveTextContent("Checking…");
		expect(document.querySelector("button[data-agent]")).toBeNull();
	});

	it("keeps the harnesses usable when Cloud's agent list fails to load", async () => {
		cloudAgentsState.error = new Error("unavailable");
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load Cloud's agent list");
		expect(document.querySelector('button[data-agent="codex"]')).not.toBeNull();
	});

	it("says Cloud offers no harnesses, not that a search found none, when its list is empty", async () => {
		cloudAgentsState.agents = [];
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		expect(await screen.findByText("Cloud offers no harnesses for this organization.")).toBeInTheDocument();
		expect(screen.queryByText("No harnesses match your search.")).toBeNull();
	});

	it("leaves an open harness on a narrow page when Cloud stops listing it", async () => {
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		fireEvent.click(await screen.findByRole("button", { name: /Codex/ }));
		expect(document.querySelector("#harness-agent-codex")).not.toBeNull();
		act(() => {
			cloudAgentsState.agents = ["claude-code"];
			cloudAgentsState.changed();
		});
		await waitFor(() => expect(document.querySelector("#harness-agent-codex")).toBeNull());
		expect(document.querySelector('button[data-agent="claude-code"]')).not.toBeNull();
	});

	it("says a connected harness is unavailable in Cloud, with Cloud's reason, and keeps its login", async () => {
		providerConnections.value = [{ id: "c-1", provider: "codex", label: "default", validationState: "valid" }];
		cloudAgentsState.notReady = { codex: { signedOut: false, reason: "Codex is being updated." } };
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		await waitFor(() => expect(document.getElementById("cloud-harness-list-status-codex")).toHaveTextContent("Unavailable Codex is being updated."));
		expect(document.getElementById("cloud-harness-list-status-claude-code")).toHaveTextContent("Not connected");
		const page = await openHarness("codex");
		expect(page).toHaveTextContent("Codex can't run in Cloud right now. Codex is being updated.");
		expect(within(page).getByRole("button", { name: "Log in again" })).toBeInTheDocument();
	});

	it("asks for a login when Cloud says a saved connection is signed out, and refreshes the connections", async () => {
		providerConnections.value = [{ id: "c-1", provider: "codex", label: "default", validationState: "valid" }];
		cloudAgentsState.notReady = { codex: { signedOut: true, reason: "The session expired." } };
		const client = new QueryClient();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		render(<QueryClientProvider client={client}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		await waitFor(() => expect(document.getElementById("cloud-harness-list-status-codex")).toHaveTextContent("Login required The session expired."));
		expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: ["cloud-provider-connections"] });
		const page = await openHarness("codex");
		expect(page).toHaveTextContent("The session expired.");
		expect(within(page).getByText("Login required")).toBeInTheDocument();
		expect(within(page).getByRole("button", { name: "Login" })).toBeInTheDocument();
	});

	it("counts a valid second account when the default one is signed out, but not for the default's models", async () => {
		offering.me = { chatHarnesses: [], agentAccounts: true };
		cp.ready = true;
		listAgentAccounts.mockResolvedValue({ agentAccounts: [{ id: "a-2", agent: "codex", name: "Work", credentialType: "auth_json", isDefault: false, validationState: "valid" }] });
		providerConnections.value = [{ id: "c-1", provider: "codex", label: "default", validationState: "invalid" }];
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" /></TooltipProvider></QueryClientProvider>);
		await waitFor(() => expect(document.getElementById("cloud-harness-list-status-codex")).toHaveTextContent("Connected"));
		expect(document.getElementById("cloud-harness-list-status-claude-code")).toHaveTextContent("Not connected");
		await userEvent.click(within(await openHarness("codex")).getByRole("tab", { name: "Models" }));
		expect(listUserAgentModels).not.toHaveBeenCalled();
	});

	it("only lets the saved login be removed for an agent Cloud's list leaves out", async () => {
		offering.me = { chatHarnesses: [], agentAccounts: false };
		cloudAgentsState.agents = ["claude-code"];
		providerConnections.value = [{ id: "c-1", provider: "codex", label: "default", validationState: "valid" }];
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" focusAgentId="codex" /></TooltipProvider></QueryClientProvider>);
		expect(await screen.findByText(/no longer offers Codex/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Remove account" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /log ?in/i })).toBeNull();
		expect(document.querySelector('[data-agent="cursor"]')).toBeNull();
	});

	it("opens a requested Grok once Cloud says it runs it, without first saying it does not", async () => {
		cp.ready = true;
		let answer = (_: unknown) => {};
		me.mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" focusAgentId="grok" /></TooltipProvider></QueryClientProvider>);
		await waitFor(() => expect(document.querySelector('button[data-agent="codex"]')).not.toBeNull());
		expect(document.querySelector('[data-agent="grok"]')).toBeNull();
		expect(screen.queryByText(/doesn't offer Grok/)).toBeNull();
		await act(async () => answer({ user: { id: "u-1" }, organizations: [{ id: "org-1" }], chatHarnesses: ["grok"], agentAccounts: false }));
		await waitFor(() => expect(document.querySelector('div[data-agent="grok"]')).not.toBeNull());
	});

	it.each([true, false])("keeps the last harness opened when a login reloads the page (side by side: %s)", async (wide) => {
		layout.wide = wide;
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient();
		const content = (focusAgentId: string) => <QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" focusAgentId={focusAgentId} /></TooltipProvider></QueryClientProvider>;
		const openPage = () => document.querySelector<HTMLElement>("div[data-agent]")?.dataset.agent;
		const view = render(content("codex"));
		const reload = (focusAgentId: string) => {
			providerConnections.pending = true;
			view.rerender(content(focusAgentId));
			expect(openPage()).toBeUndefined();
			providerConnections.pending = false;
			view.rerender(content(focusAgentId));
		};
		expect(openPage()).toBe("codex");
		reload("codex");
		expect(openPage()).toBe("codex");
		if (!wide) fireEvent.click(screen.getByRole("button", { name: "All harnesses" }));
		await openHarness("cursor");
		reload("codex");
		expect(openPage()).toBe("cursor");
		view.rerender(content("opencode"));
		expect(openPage()).toBe("opencode");
		reload("opencode");
		expect(openPage()).toBe("opencode");
	});

	it("uses up a focus request for a harness Cloud does not list, so a later list cannot close a login", async () => {
		cloudAgentsState.agents = ["claude-code"];
		render(<QueryClientProvider client={new QueryClient()}><TooltipProvider><HarnessSettingsSection initialView="cloud" focusAgentId="codex" /></TooltipProvider></QueryClientProvider>);
		expect(await screen.findByText("Cloud doesn't offer Codex for this organization.")).toBeInTheDocument();
		const page = await openHarness("claude-code");
		expect(screen.queryByText("Cloud doesn't offer Codex for this organization.")).toBeNull();
		fireEvent.click(within(page).getByRole("button", { name: "Login" }));
		await waitFor(() => expect(within(page).queryByRole("button", { name: "Login" })).toBeNull());
		act(() => {
			cloudAgentsState.agents = ["claude-code", "codex"];
			cloudAgentsState.changed();
		});
		expect(document.querySelector("#harness-agent-claude-code")).not.toBeNull();
		expect(within(page).queryByRole("button", { name: "Login" })).toBeNull();
	});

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

	it("lists an agent Cloud does not offer only while it has a saved login", async () => {
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const open = () => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><TooltipProvider><CloudHarnessContent search="" focusAgentId="grok" /></TooltipProvider></QueryClientProvider>);
		const hidden = open();
		expect(document.getElementById("cloud-harness-list-status-codex")).not.toBeNull();
		expect(document.getElementById("cloud-harness-list-status-grok")).toBeNull();
		hidden.unmount();
		providerConnections.value = [{ id: "g-1", provider: "grok", label: "default", validationState: "valid" }];
		open();
		await waitFor(() => expect(document.querySelector('div[data-agent="grok"]')).not.toBeNull());
	});

	it("leaves a saved Grok login alone until Cloud says whether it offers Grok, and asks again on Retry", async () => {
		cp.ready = true;
		providerConnections.value = [{ id: "g-1", provider: "grok", label: "default", validationState: "valid" }];
		let fail = (_: Error) => {};
		me.mockReset().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; })).mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockResolvedValue({ user: { id: "u-1" }, organizations: [{ id: "org-1" }], chatHarnesses: ["grok"], agentAccounts: false });
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })}><TooltipProvider><CloudHarnessContent search="" focusAgentId="grok" /></TooltipProvider></QueryClientProvider>);
		const page = await waitFor(() => {
			const element = document.querySelector<HTMLElement>('div[data-agent="grok"]');
			if (!element) throw new Error("no page yet");
			return element;
		});
		const changes = () => within(page).queryByRole("button", { name: /log ?in|remove|add account/i });
		expect(within(page).getByText("Connected")).toBeInTheDocument();
		expect(within(page).getByText("Checking…")).toBeInTheDocument();
		expect(changes()).toBeNull();
		fail(new TypeError("Failed to fetch"));
		const retry = await within(page).findByRole("button", { name: "Retry" });
		expect(changes()).toBeNull();
		await userEvent.click(retry);
		expect(await within(page).findByRole("button", { name: "Log in again" })).toBeInTheDocument();
	});

	it.each([false, true])("only lets a withdrawn agent's saved login be removed (accounts: %s)", async (agentAccounts) => {
		offering.me = { chatHarnesses: ["claude-code"], agentAccounts };
		cp.ready = true;
		providerConnections.value = [{ id: "g-1", provider: "grok", label: "default", validationState: "valid" }];
		listAgentAccounts.mockResolvedValue({ agentAccounts: ["Work", "Personal"].map((name, index) => ({ id: `g-${index + 1}`, agent: "grok", name, credentialType: "api_key", isDefault: index === 0, validationState: "valid", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" })) });
		const { CloudHarnessContent } = await import("./harness/CloudHarnessContent");
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const content = () => <QueryClientProvider client={client}><TooltipProvider><CloudHarnessContent search="" focusAgentId="grok" /></TooltipProvider></QueryClientProvider>;
		const view = render(content());

		const [remove] = await screen.findAllByRole("button", { name: "Remove account" });
		expect(screen.getByText(/no longer offers Grok/)).toBeInTheDocument();
		const page = document.querySelector<HTMLElement>('div[data-agent="grok"]')!;
		const actions = within(page).getAllByRole("button").filter((button) => button.textContent !== "All harnesses");
		expect(actions.map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(Array(agentAccounts ? 2 : 1).fill("Remove account"));
		if (agentAccounts) {
			for (const [id, name] of [["g-1", "Work"], ["g-2", "Personal"]]) {
				const row = page.querySelector<HTMLElement>(`[data-agent-account="${id}"]`)!;
				expect(within(row).getByText(name)).toBeInTheDocument();
				expect(within(row).getByRole("button", { name: "Remove account" })).toBeEnabled();
			}
			return;
		}
		deleteUserAgentConnection.mockRejectedValueOnce(new CloudCpError("Cloud is unavailable.", { status: 503 }));
		await userEvent.click(remove);
		expect(await screen.findByRole("alert")).toHaveTextContent("Cloud is unavailable.");
		deleteUserAgentConnection.mockImplementationOnce(async () => { providerConnections.value = []; });
		await userEvent.click(screen.getByRole("button", { name: "Remove account" }));
		await waitFor(() => expect(deleteUserAgentConnection).toHaveBeenCalledTimes(2));
		expect(deleteUserAgentConnection).toHaveBeenLastCalledWith("grok");
		view.rerender(content());
		expect(document.querySelector('[data-agent="grok"]')).toBeNull();
		expect(document.querySelector('button[data-agent="claude-code"]')).not.toBeNull();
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
