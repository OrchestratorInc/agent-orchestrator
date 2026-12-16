import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { workspaceQueryKey } from "../../../hooks/useWorkspaceQuery";
import { TooltipProvider } from "../../ui/tooltip";
import type { WorkspaceSession, WorkspaceSummary } from "../../../types/workspace";

export function workerSession(id: string, overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return {
		id,
		workspaceId: "p1",
		workspaceName: "api-service",
		title: `billing: ${id}`,
		provider: "claude-code",
		status: "working",
		kind: "worker",
		updatedAt: "2026-12-04T12:00:00Z",
		createdAt: "2026-12-04T11:00:00Z",
		prs: [],
		...overrides,
	} as WorkspaceSession;
}

export function renderWithApp(ui: ReactElement, sessions: WorkspaceSession[] = [], extraWorkspaces: WorkspaceSummary[] = []) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY, staleTime: Number.POSITIVE_INFINITY } } });
	const workspaces: WorkspaceSummary[] = [{ id: "p1", name: "api-service", path: "/w/api", sessions }, ...extraWorkspaces];
	client.setQueryData(workspaceQueryKey, workspaces);
	const result = render(ui, {
		wrapper: ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={client}>
				<TooltipProvider>{children}</TooltipProvider>
			</QueryClientProvider>
		),
	});
	return { ...result, client };
}
