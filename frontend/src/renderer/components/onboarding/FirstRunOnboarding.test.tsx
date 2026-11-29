import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { useUiStore } from "../../stores/ui-store";
import { FirstRunOnboarding } from "./FirstRunOnboarding";

const mocks = vi.hoisted(() => ({
	workspaces: [] as Array<{ id: string; kind: string }>,
	cloudLoading: false,
	sharedLoading: false,
	orgLoading: false,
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
