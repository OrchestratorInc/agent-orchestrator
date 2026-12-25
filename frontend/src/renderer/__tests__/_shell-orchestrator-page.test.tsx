import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { Suspense, type ComponentType, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const h = vi.hoisted(() => ({ id: "", projects: [] as object[] }));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	createFileRoute: () => (options: object) => ({ options, fullPath: "", useParams: () => ({ orchestratorId: h.id }), useSearch: () => ({}) }),
	useNavigate: () => vi.fn(),
	Navigate: () => null,
}));
vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: { orchestratorMode: "v2" } }) }));
vi.mock("../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: h.projects }), useRemoteWorkspaces: () => ({ data: [] }), useCloudSessionsLoading: () => false }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ features: ["project-computers"] }) }));
vi.mock("../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => "me" }));
vi.mock("../lib/api-client", async (importOriginal) => ({ ...(await importOriginal<object>()), apiClient: { GET: async () => ({ data: { hostId: "h1", projects: [] } }) } }));
vi.mock("../components/projectbots/ProjectBotView", () => ({
	useProjectWorkspace: (id: string) => ({ workspace: (h.projects as WorkspaceSummary[]).find((project) => project.id === id), loading: false }),
	ProjectBotView: ({ projectId }: { projectId: string }) => {
		const [opened] = useState(projectId);
		return <p data-testid="view">{`${projectId} opened as ${opened}`}</p>;
	},
}));

import { Route } from "../routes/_shell.orchestrators.$orchestratorId";

// Route components are code-split (lazy), so they render inside Suspense.
const Page = Route.options.component as ComponentType & { preload?: () => Promise<unknown> };
const orchestrator = (id: string) => ({ id, kind: "orchestrator", status: "idle", title: id, branch: "", createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z" }) as unknown as WorkspaceSession;
const project = (id: string, orchestratorId: string, over: object = {}) => ({ id, name: id, path: `/code/${id}`, sessions: [], identity: { name: id, color: "blue", setUp: true, nameSet: true, orchestratorId }, ...over });
const views = () => screen.getAllByTestId("view").map((view) => view.textContent);

beforeEach(() => {
	h.projects = [
		project("here", "orc_1", { sessions: [orchestrator("l1")] }),
		project("there", "orc_1", { kind: "cloud", path: "", cloudOrgId: "org", cloudCreatedByUserId: "me" }),
		project("other", "orc_2", { sessions: [orchestrator("o1")] }),
	];
});

it("keeps one view per orchestrator, so the place it left is never shown again as it was", async () => {
	await Page.preload?.();
	const client = new QueryClient();
	const app = () => <QueryClientProvider client={client}><Suspense fallback={null}><Page /></Suspense></QueryClientProvider>;
	const open = (id: string) => {
		h.id = id;
		rerender(app());
	};
	h.id = "here";
	const { rerender } = render(app());
	await screen.findByTestId("view");
	open("there");
	expect(views()).toEqual(["there opened as here"]);
	// Another orchestrator's view is kept beside it.
	open("other");
	expect(views()).toEqual(["there opened as here", "other opened as other"]);
	expect(screen.getAllByTestId("view")[0]).not.toBeVisible();
	open("here");
	expect(views()).toEqual(["here opened as here", "other opened as other"]);
});
