import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const state = vi.hoisted(() => ({ projects: [] as unknown[], features: [] as string[] }));
vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({ ...(await importOriginal<object>()), useWorkspaceQuery: () => ({ data: state.projects }) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: state.features }) }));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => "me" }));
vi.mock("../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: { GET: async () => ({ data: { hostId: "h1", projects: [] } }) } }));

import { SessionsSubmenu } from "./SessionsSubmenu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";

const session = (id: string, over: object = {}) => ({ id, kind: "worker", status: "working", mode: "chat", title: id, provider: "claude-code", branch: "", workspaceId: "", workspaceName: "", createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z", ...over }) as unknown as WorkspaceSession;
const identity = { name: "Ops", color: "blue", setUp: true, nameSet: true, orchestratorId: "orc_1" };
const here = { id: "here", name: "here", path: "/code/here", identity, sessions: [session("orch", { kind: "orchestrator" }), session("Fix login")] } as unknown as WorkspaceSummary;
const there = { id: "there", name: "there", kind: "cloud", path: "", cloudOrgId: "org", cloudCreatedByUserId: "me", identity, sessions: [session("Write docs", { cloud: { orgId: "org" } })] } as unknown as WorkspaceSummary;

async function openMenu() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<DropdownMenu>
				<DropdownMenuTrigger>Open</DropdownMenuTrigger>
				<DropdownMenuContent><SessionsSubmenu exclude={[]} onOpen={() => {}} testId="menu" /></DropdownMenuContent>
			</DropdownMenu>
		</QueryClientProvider>,
	);
	await userEvent.click(screen.getByText("Open"));
	await userEvent.click(screen.getByTestId("menu-trigger"));
	return within(await screen.findByTestId("menu"));
}

beforeEach(() => {
	state.projects = [here, there];
	state.features = ["project-computers"];
});

it("lists one orchestrator's workers of this computer and Cloud together, and says which run in Cloud", async () => {
	const menu = await openMenu();
	const group = within(menu.getByRole("group", { name: "Ops" }));
	expect(menu.getAllByRole("group")).toHaveLength(1);
	expect(within(group.getByRole("menuitem", { name: /Write docs/ })).getByText("Cloud")).toBeVisible();
	expect(within(group.getByRole("menuitem", { name: /Fix login/ })).queryByText("Cloud")).toBeNull();
});

it("keeps them apart and unlabelled where Cloud doesn't keep them together", async () => {
	state.features = [];
	const menu = await openMenu();
	expect(menu.getAllByRole("group")).toHaveLength(2);
	expect(menu.queryByText("Cloud")).toBeNull();
});
