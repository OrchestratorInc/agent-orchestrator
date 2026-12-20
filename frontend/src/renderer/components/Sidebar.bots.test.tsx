import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarProvider } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { agentReadinessQueryKey } from "../hooks/useAgentReadinessQuery";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import {
	STANDALONE_PROJECT_KIND,
	STANDALONE_WORKSPACE_ID,
	type WorkspaceSession,
	type WorkspaceSummary,
} from "../types/workspace";

const { state } = vi.hoisted(() => ({ state: { botsExperience: false } }));

vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => <button type="button" aria-label="Notifications" /> }));
vi.mock("motion/react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("motion/react")>();
	return { ...actual, AnimatePresence: ({ children }: { children: React.ReactNode }) => children };
});
vi.mock("@tanstack/react-router", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-router")>();
	return {
		...actual,
		useNavigate: () => vi.fn(),
		useParams: () => ({}),
		useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
			select({ location: { pathname: "/" } }),
	};
});
vi.mock("../hooks/useSettings", () => ({
	useSettings: () => ({ settings: { botsExperience: state.botsExperience }, isLoading: false, error: undefined }),
}));
vi.mock("../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.botsExperience }));
vi.mock("../hooks/useBots", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../hooks/useBots")>();
	return {
		...actual,
		useBots: () => ({ data: [{ id: "bot-1", name: "Login bot", color: "teal", homeSessionId: "bot-home", repos: [] }] }),
		useBotLastMessage: () => ({ data: null }),
	};
});
vi.mock("../lib/api-client", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/api-client")>();
	return { ...actual, apiClient: { GET: vi.fn(() => new Promise(() => {})), POST: vi.fn() } };
});

import { Sidebar } from "./Sidebar";

const base: WorkspaceSession = {
	id: "adhoc-1",
	workspaceId: STANDALONE_WORKSPACE_ID,
	workspaceName: "Scratchpad",
	title: "plain agent",
	provider: "claude-code",
	kind: "worker",
	status: "working",
	updatedAt: "2026-12-01T00:00:00Z",
	prs: [],
};

const scratchpad: WorkspaceSummary = {
	id: STANDALONE_WORKSPACE_ID,
	name: "Scratchpad",
	kind: STANDALONE_PROJECT_KIND,
	path: "",
	sessions: [
		base,
		{ ...base, id: "bot-home", title: "bot home chat", kind: undefined, botHome: true },
		{ ...base, id: "bot-worker", title: "bot worker task", botId: "bot-1" },
	],
};

function renderSidebar() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(agentReadinessQueryKey, { agents: [agentReadiness("claude-code", "Claude Code")] });
	const noop = vi.fn().mockResolvedValue(undefined);
	render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<SidebarProvider defaultOpen>
					<Sidebar
						workspaces={[scratchpad]}
						onCloneProject={noop}
						onCreateProject={noop}
						onInitializeProject={noop}
						onRemoveProject={noop}
						onCreateRemoteProject={noop}
						onInitializeRemoteProject={noop}
					/>
				</SidebarProvider>
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("Sidebar with bot sessions", () => {
	beforeEach(() => window.localStorage.clear());

	for (const on of [true, false]) {
		it(`keeps bot home and worker sessions out of the Sessions list with Bots Experience ${on ? "on" : "off"}`, () => {
			state.botsExperience = on;
			renderSidebar();
			const section = document.querySelector("[data-scratchpad-section]")!;
			expect(section).toContainElement(screen.getByText("plain agent"));
			expect(screen.queryByText("bot home chat")).not.toBeInTheDocument();
			expect(screen.queryByText("bot worker task")).not.toBeInTheDocument();
		});
	}

	it("lists the bot under the Bots section while Bots Experience is on", () => {
		state.botsExperience = true;
		renderSidebar();
		const bots = document.querySelector("[data-bots-section]")!;
		expect(bots).toContainElement(screen.getByRole("button", { name: "Open Login bot" }));
	});

	it("shows no Bots section while Bots Experience is off", () => {
		state.botsExperience = false;
		renderSidebar();
		expect(document.querySelector("[data-bots-section]")).toBeNull();
		expect(screen.queryByText("Login bot")).not.toBeInTheDocument();
	});
});
