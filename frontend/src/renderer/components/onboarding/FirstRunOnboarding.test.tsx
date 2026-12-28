import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { useUiStore } from "../../stores/ui-store";
import { FirstRunOnboarding, ImportChatsRow } from "./FirstRunOnboarding";

const mocks = vi.hoisted(() => ({
	workspaces: [] as Array<{ id: string; kind: string }>,
	cloudLoading: false,
	sharedLoading: false,
	orgLoading: false,
	importable: [] as string[],
	scan: (() => Promise.resolve({ candidates: [] })) as () => Promise<unknown>,
	offerShown: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(),
}));

vi.mock("../../lib/shell-context", () => ({
	useShell: () => ({ daemonStatus: { state: "ready" } }),
}));

vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: mocks.workspaces, isSuccess: true }),
	useCloudProjectsQuery: () => ({ isLoading: mocks.cloudLoading }),
	useSharedCloudWorkspacesQuery: () => ({ isLoading: mocks.sharedLoading }),
}));

vi.mock("../../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ isLoading: mocks.orgLoading }),
}));

vi.mock("../../lib/session-import", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/session-import")>();
	return {
		...actual,
		useImportableAgents: () => mocks.importable,
		useImportOfferShown: (surface: string, shown: boolean) => mocks.offerShown(surface, shown),
		sessionImportPreviewQuery: { ...actual.sessionImportPreviewQuery, queryFn: () => mocks.scan() },
	};
});

function renderOnboarding() {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<FirstRunOnboarding />
		</QueryClientProvider>,
	);
}

describe("FirstRunOnboarding cloud projects gate", () => {
	let markSeen: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		mocks.workspaces = [];
		mocks.cloudLoading = false;
		mocks.sharedLoading = false;
		mocks.orgLoading = false;
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("pending");
		markSeen = vi.spyOn(aoBridge.appState, "markFirstRunProjectPromptSeen").mockResolvedValue(undefined);
	});

	it.each(["orgLoading", "cloudLoading", "sharedLoading"] as const)("does not open on an empty local list while %s", async (loading) => {
		mocks[loading] = true;
		const { container, rerender } = renderOnboarding();
		// Let the first-run flag resolve to "pending".
		await waitFor(() => expect(aoBridge.appState.getFirstRunProjectPrompt).toHaveBeenCalled());
		await Promise.resolve();
		expect(useUiStore.getState().firstRunOnboardingOpen).toBe(false);
		expect(container).toBeEmptyDOMElement();

		// The cloud list arrives with a project: onboarding is retired, never shown.
		mocks[loading] = false;
		mocks.workspaces = [{ id: "cloud-1", kind: "cloud" }];
		rerender(
			<QueryClientProvider client={new QueryClient()}>
				<FirstRunOnboarding />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(markSeen).toHaveBeenCalled());
		expect(useUiStore.getState().firstRunOnboardingOpen).toBe(false);
		expect(container).toBeEmptyDOMElement();
	});
});

describe("ImportChatsRow", () => {
	const chat = (id: string, harness: string, extra: Record<string, unknown> = {}) => ({ id, harness, folder: `/repos/${id}`, lastActivity: "2026-12-01T00:00:00Z", ...extra });
	const renderRow = (onImport = vi.fn()) => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = render(
			<QueryClientProvider client={queryClient}>
				<ImportChatsRow onImport={onImport} />
			</QueryClientProvider>,
		);
		return { ...view, onImport };
	};

	beforeEach(() => {
		mocks.importable = ["claude-code", "codex"];
		mocks.offerShown.mockClear();
	});

	it.each([
		["while the scan reads", () => { mocks.scan = () => new Promise(() => undefined); }],
		["when the scan fails", () => {
			const failed = Promise.reject(new Error("scan failed"));
			failed.catch(() => undefined);
			mocks.scan = () => failed;
		}],
		// Already imported, or not tied to a folder.
		["when nothing can be imported", () => { mocks.scan = () => Promise.resolve({ candidates: [chat("a", "codex", { sessionId: "s1" }), chat("b", "codex", { folder: undefined })] }); }],
		["when only an agent that can't import has chats", () => {
			mocks.importable = ["claude-code"];
			mocks.scan = () => Promise.resolve({ candidates: [chat("b", "codex")] });
		}],
	])("names only the agents that can import, without a count, %s", async (_case, setup) => {
		setup();
		renderRow();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const row = screen.getByTestId("onboarding-import-chats");
		expect(row).toHaveTextContent(mocks.importable.length > 1 ? "Claude Code and Codex" : "Claude Code");
		if (mocks.importable.length === 1) expect(row).not.toHaveTextContent("Codex");
		expect(row).not.toHaveTextContent(/\d+ chat/);
		expect(mocks.offerShown).not.toHaveBeenCalledWith("onboarding", true);
	});

	it("is hidden, and never scans, when no agent can import", async () => {
		const scan = vi.fn(() => Promise.resolve({ candidates: [chat("a", "codex")] }));
		mocks.importable = [];
		mocks.scan = scan;
		renderRow();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(screen.queryByTestId("onboarding-import-chats")).not.toBeInTheDocument();
		expect(scan).not.toHaveBeenCalled();
	});

	it("names up to two agents, the one with the most chats first, and opens the picker", async () => {
		mocks.scan = () => Promise.resolve({ candidates: [chat("a", "claude-code"), chat("b", "codex"), chat("c", "codex")] });
		const { onImport } = renderRow();
		await waitFor(() => expect(screen.getByTestId("onboarding-import-chats")).toHaveTextContent("3 chats · Codex and Claude Code"));
		expect(mocks.offerShown).toHaveBeenCalledWith("onboarding", true);
		fireEvent.click(screen.getByRole("button"));
		expect(onImport).toHaveBeenCalledOnce();
	});

	it("leaves out chats of an agent that can't import now", async () => {
		// Codex is signed out: its chats are in the scan, but the picker won't suggest them.
		mocks.importable = ["claude-code"];
		mocks.scan = () => Promise.resolve({ candidates: [chat("a", "claude-code"), chat("b", "codex"), chat("c", "codex")] });
		renderRow();
		await waitFor(() => expect(screen.getByTestId("onboarding-import-chats")).toHaveTextContent("1 chat · Claude Code"));
	});

	it("counts the agents past two", async () => {
		mocks.importable = ["claude-code", "codex", "opencode"];
		mocks.scan = () => Promise.resolve({ candidates: [chat("a", "claude-code"), chat("b", "codex"), chat("c", "opencode")] });
		renderRow();
		await waitFor(() => expect(screen.getByTestId("onboarding-import-chats")).toHaveTextContent("3 chats · 3 agents"));
	});
});
