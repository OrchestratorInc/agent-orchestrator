import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRequestError, sessionWorkspaceFileQueryKey, sessionWorkspaceFilesQueryKey } from "../hooks/useSessionWorkspaceFiles";
import { sessionWorkspaceTreeQueryKey } from "../hooks/useSessionWorkspaceTree";
import type { WorkspaceSession } from "../types/workspace";
import { CloudFilesWake } from "./CloudFilesWake";

const { client } = vi.hoisted(() => ({ client: { resumeSession: vi.fn() } }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client, ready: true, baseUrl: "https://cloud.test" }) }));

const HOST = "cloud:org-1";
const manifestKey = sessionWorkspaceFilesQueryKey("sess-1", HOST);
const paused = (cloud: object = {}) => ({
	id: "sess-1", mode: "chat", status: "idle", runtimeConnected: false,
	cloud: { orgId: "org-1", desiredState: "paused", observedState: "stopped", ...cloud },
}) as unknown as WorkspaceSession;
const running = { ...paused({ desiredState: "running", observedState: "running" }), runtimeConnected: true } as WorkspaceSession;
const refused = () => Promise.reject(new WorkspaceRequestError("paused", "SESSION_PAUSED", 409));

function Read({ queryKey, queryFn }: { queryKey: readonly unknown[]; queryFn?: () => Promise<unknown> }) {
	const query = useQuery({ queryKey, queryFn: queryFn ?? refused, enabled: queryFn !== undefined, retry: 3 });
	return <span>{query.data === undefined ? "no data" : "loaded"}</span>;
}

function setup(session: WorkspaceSession, reads: React.ReactNode, { path, shown = true, queryClient = new QueryClient() }: { path?: string; shown?: boolean; queryClient?: QueryClient } = {}) {
	const tree = (next: WorkspaceSession, nextShown: boolean) => (
		<QueryClientProvider client={queryClient}>{reads}<CloudFilesWake path={path} session={next} shown={nextShown} /></QueryClientProvider>
	);
	const view = render(tree(session, shown));
	return { show: (next: WorkspaceSession, nextShown = true) => view.rerender(tree(next, nextShown)) };
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });

describe("CloudFilesWake", () => {
	beforeEach(() => client.resumeSession.mockReset().mockResolvedValue({}));

	it("wakes once per pause for an unread file list, and only while it is shown", async () => {
		const { show } = setup(paused(), <Read queryKey={manifestKey} />, { shown: false });
		await settle();
		expect(client.resumeSession).not.toHaveBeenCalled();
		show(paused());
		await waitFor(() => expect(client.resumeSession).toHaveBeenCalledWith("org-1", "sess-1"));
		show(paused());
		await settle();
		expect(client.resumeSession).toHaveBeenCalledTimes(1);
		show(running);
		show(paused());
		await waitFor(() => expect(client.resumeSession).toHaveBeenCalledTimes(2));
	});

	it("stays paused over files read before, a closed folder, and a plan's hold", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(manifestKey, { files: [] });
		setup(paused(), <><Read queryKey={manifestKey} /><Read queryKey={sessionWorkspaceTreeQueryKey("sess-1", "src", HOST)} /></>, { queryClient });
		setup(paused({ pausedAutoResume: false }), <Read queryKey={manifestKey} />);
		await settle();
		expect(client.resumeSession).not.toHaveBeenCalled();
	});

	it("wakes on the first refusal of an opened file and loads it once the session is back", async () => {
		const queryFn = vi.fn(refused);
		const other = sessionWorkspaceFileQueryKey("sess-1", "b.ts", "combined", undefined, HOST);
		const { show } = setup(paused(), <Read queryFn={queryFn} queryKey={sessionWorkspaceFileQueryKey("sess-1", "a.ts", "combined", undefined, HOST)} />, { path: "a.ts" });
		setup(paused(), <Read queryFn={refused} queryKey={other} />, { path: "c.ts" });
		await waitFor(() => expect(client.resumeSession).toHaveBeenCalledTimes(1), { timeout: 500 });
		queryFn.mockResolvedValue({ content: "a" } as never);
		show(running);
		expect(await screen.findByText("loaded", {}, { timeout: 3_000 })).toBeInTheDocument();
		expect(client.resumeSession).toHaveBeenCalledTimes(1);
	});

	it("shows a refused wake with Retry until the pause ends", async () => {
		client.resumeSession.mockRejectedValueOnce(new Error("No minutes left"));
		const { show } = setup(paused(), <Read queryKey={manifestKey} />);
		expect(await screen.findByRole("alert")).toHaveTextContent("No minutes left");
		client.resumeSession.mockRejectedValueOnce(new Error("Still none"));
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Still none"));
		expect(client.resumeSession).toHaveBeenCalledTimes(2);
		show(running);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
});
