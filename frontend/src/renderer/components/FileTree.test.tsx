import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileTree } from "./FileTree";
import { SessionFileExplorer } from "./SessionFileExplorer";
import { TooltipProvider } from "./ui/tooltip";
import * as hostClients from "../lib/host-clients";
import { apiClient } from "../lib/api-client";
import { buildWorkspaceFileTree, type TreeNode } from "../hooks/useSessionWorkspaceTree";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock },
	apiErrorCode: (error: unknown) => (error as { code?: string } | undefined)?.code,
	apiErrorMessage: (error: unknown, fallback = "Request failed") => {
		if (error instanceof Error) return error.message;
		return fallback;
	},
}));

function renderWithQuery(children: ReactNode) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
	// Give the virtualized tree a measured viewport; the default test
	// ResizeObserver stub does not invoke its callback.
	act(() => {
		for (const callback of resizeCallbacks) callback([{ contentRect: { width: 400, height: 400 } }] as never, {} as ResizeObserver);
	});
	return { ...view, client };
}

const resizeCallbacks: ResizeObserverCallback[] = [];

class CapturingResizeObserver implements ResizeObserver {
	constructor(callback: ResizeObserverCallback) {
		resizeCallbacks.push(callback);
	}
	disconnect() {}
	observe() {}
	unobserve() {}
}

function treeResponse(path: string, entries: unknown[]) {
	return { data: { sessionId: "sess-1", path, entries, truncated: false } };
}

async function findTreeRow(testId: "workspace-file-tree" | "changed-file-tree", path: string) {
	const tree = await screen.findByTestId(testId);
	return waitFor(() => {
		const row = tree.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`);
		expect(row).not.toBeNull();
		return row!;
	});
}

describe("FileTree", () => {
	beforeEach(() => {
		resizeCallbacks.length = 0;
		getMock.mockReset();
		Object.defineProperty(window, "ResizeObserver", { configurable: true, writable: true, value: CapturingResizeObserver });
	});

	it("lists the root directory's entries", async () => {
		getMock.mockResolvedValue(
			treeResponse("", [
				{ name: "src", path: "src", type: "dir", hasChanges: true },
				{ name: "README.md", path: "README.md", type: "file", status: "unmodified" },
			]),
		);

		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />,
		);

		expect(await findTreeRow("workspace-file-tree", "src/")).toBeInTheDocument();
		expect(await findTreeRow("workspace-file-tree", "README.md")).toBeInTheDocument();
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/tree", {
			params: { path: { sessionId: "sess-1" }, query: {} },
		});
		const tree = screen.getByTestId("workspace-file-tree");
		expect(tree).toHaveAttribute("aria-label", "File tree");
		expect(tree.shadowRoot?.querySelector('[data-file-tree-virtualized-scroll="true"]')).not.toBeNull();
	});

	it("renders distinct technology icons from file and folder names", async () => {
		getMock.mockResolvedValue(
			treeResponse("", [
				{ name: "src", path: "src", type: "dir", hasChanges: false },
				{ name: "App.tsx", path: "App.tsx", type: "file", status: "unmodified" },
				{ name: "README.md", path: "README.md", type: "file", status: "unmodified" },
			]),
		);

		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />,
		);

		const reactFile = await findTreeRow("workspace-file-tree", "App.tsx");
		const markdownFile = await findTreeRow("workspace-file-tree", "README.md");
		expect(reactFile.querySelector("[data-icon-token]")?.getAttribute("data-icon-token")).toBe("react");
		expect(markdownFile.querySelector("[data-icon-token]")?.getAttribute("data-icon-token")).toBe("markdown");
	});

	it("lazily fetches a directory's children on expand", async () => {
		getMock.mockImplementation(async (_path: string, options: unknown) => {
			const query = (options as { params?: { query?: { path?: string } } }).params?.query?.path;
			if (!query) return treeResponse("", [{ name: "src", path: "src", type: "dir", hasChanges: false }]);
			if (query === "src") {
				return treeResponse("src", [{ name: "app.go", path: "src/app.go", type: "file", status: "unmodified" }]);
			}
			return treeResponse(query, []);
		});

		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />,
		);

		await userEvent.click(await findTreeRow("workspace-file-tree", "src/"));

		await waitFor(() =>
			expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/tree", {
				params: { path: { sessionId: "sess-1" }, query: { path: "src" } },
			}),
		);
		expect(await findTreeRow("workspace-file-tree", "src/app.go")).toBeInTheDocument();
	});

	it("updates expanded nested folders after invalidation and refreshes a closed folder on reopening", async () => {
		let file = "old.go";
		getMock.mockImplementation(async (_path: string, options: { params: { query: { path?: string } } }) => {
			const dir = options.params.query.path ?? "";
			if (!dir) return treeResponse("", [{ name: "src", path: "src", type: "dir", hasChanges: false }]);
			if (dir === "src") return treeResponse(dir, [{ name: "nested", path: "src/nested", type: "dir", hasChanges: false }]);
			return treeResponse(dir, [{ name: file, path: `${dir}/${file}`, type: "file", status: "modified" }]);
		});
		const view = renderWithQuery(<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />);
		await userEvent.click(await findTreeRow("workspace-file-tree", "src/"));
		await userEvent.click(await findTreeRow("workspace-file-tree", "src/nested/"));
		expect(await findTreeRow("workspace-file-tree", "src/nested/old.go")).toBeInTheDocument();
		await userEvent.click(await findTreeRow("workspace-file-tree", "src/"));
		await act(() => view.client.invalidateQueries({ queryKey: ["session-workspace-tree", "sess-1"] }));
		expect(await findTreeRow("workspace-file-tree", "src/")).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(await findTreeRow("workspace-file-tree", "src/"));
		expect(await findTreeRow("workspace-file-tree", "src/nested/old.go")).toBeInTheDocument();
		file = "new.go";
		await act(() => view.client.invalidateQueries({ queryKey: ["session-workspace-tree", "sess-1"] }));
		expect(await findTreeRow("workspace-file-tree", "src/nested/new.go")).toBeInTheDocument();
		expect(screen.getByTestId("workspace-file-tree").shadowRoot?.querySelector('[data-item-path="src/nested/old.go"]')).not.toBeInTheDocument();
		await userEvent.click(await findTreeRow("workspace-file-tree", "src/nested/"));
		file = "reopened.go";
		await act(() => view.client.invalidateQueries({ queryKey: ["session-workspace-tree", "sess-1"] }));
		await userEvent.click(await findTreeRow("workspace-file-tree", "src/nested/"));
		expect(await findTreeRow("workspace-file-tree", "src/nested/reopened.go")).toBeInTheDocument();
	});

	it("coalesces rapid search edits into one cancellable request", async () => {
		getMock.mockImplementation(async (path: string) => path.endsWith("/search") ? { data: { sessionId: "sess-1", query: "target", results: [] } } : treeResponse("", [{ name: "README.md", path: "README.md", type: "file", status: "unmodified" }]));
		const tree = (filterText: string) => <FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText={filterText} />;
		const view = renderWithQuery(tree(""));
		await findTreeRow("workspace-file-tree", "README.md");
		for (const filter of ["t", "ta", "target"]) view.rerender(<QueryClientProvider client={view.client}>{tree(filter)}</QueryClientProvider>);
		await waitFor(() => expect(getMock.mock.calls.filter(([path]) => path.endsWith("/search"))).toHaveLength(1));
		expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/search", { params: { path: { sessionId: "sess-1" }, query: { query: "target", limit: 100 } }, signal: expect.any(AbortSignal) });
	});

	it("calls onSelectPath on each click of a file row", async () => {
		getMock.mockResolvedValue(treeResponse("", [{ name: "README.md", path: "README.md", type: "file", status: "modified" }]));
		const onSelectPath = vi.fn();

		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={onSelectPath} selectedPath={null} sessionId="sess-1" filterText="" />,
		);

		const row = await findTreeRow("workspace-file-tree", "README.md");
		await userEvent.click(row);
		expect(onSelectPath).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: "README.md", type: "file" }));
		await userEvent.click(row);
		expect(onSelectPath).toHaveBeenCalledTimes(2);
		expect(onSelectPath).toHaveBeenLastCalledWith(expect.objectContaining({ path: "README.md", type: "file" }));
	});

	it("uses the bounded path-search endpoint instead of recursively loading directories", async () => {
		getMock.mockResolvedValue({
			data: {
				sessionId: "sess-1",
				query: "target",
				results: [{ path: "src/nested/target.ts", status: "unmodified", binary: false, size: 12, fileFingerprint: "file-1" }],
				truncated: false,
			},
		});

		const browse = vi.fn();
		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onBrowseDirectory={browse} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="target" />,
		);

		expect(await findTreeRow("workspace-file-tree", "src/nested/target.ts")).toBeInTheDocument();
		expect(browse).not.toHaveBeenCalled();
		expect(getMock).toHaveBeenCalledTimes(1);
		expect(getMock).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/workspace/search",
			expect.objectContaining({
				params: { path: { sessionId: "sess-1" }, query: { query: "target", limit: 100 } },
				signal: expect.any(AbortSignal),
			}),
		);
	});

	it("clears automatic search expansion without treating it as directory browsing", async () => {
		const browse = vi.fn();
		getMock.mockImplementation(async (path: string, options: { params: { query: { path?: string } } }) => {
			if (path.endsWith("/search")) return { data: { results: [{ path: "src/target.ts", status: "unmodified", binary: false }] } };
			if (options.params.query.path) return treeResponse("src", []);
			return treeResponse("", [{ path: "src", name: "src", type: "dir" }]);
		});
		const tree = (filterText: string) => <FileTree sessionId="filter" changedOnly={false} changedOnlyData={[]} selectedPath={null} onSelectPath={vi.fn()} onBrowseDirectory={browse} filterText={filterText} />;
		const view = renderWithQuery(tree(""));
		await findTreeRow("workspace-file-tree", "src/");
		view.rerender(<QueryClientProvider client={view.client}>{tree("target")}</QueryClientProvider>);
		await findTreeRow("workspace-file-tree", "src/target.ts");
		view.rerender(<QueryClientProvider client={view.client}>{tree("")}</QueryClientProvider>);
		const folder = await findTreeRow("workspace-file-tree", "src/");
		await waitFor(() => expect(folder).toHaveAttribute("aria-expanded", "false"));
		expect(browse).not.toHaveBeenCalled();
		await userEvent.click(folder);
		expect(browse).toHaveBeenCalledTimes(1);
	});

	it("stays in Files after reopening a filtered directory while the Cloud manifest loads", async ({ onTestFinished }) => {
		const host = vi.spyOn(hostClients, "clientForSessionHost").mockReturnValue(apiClient);
		onTestFinished(() => host.mockRestore());
		const manifest = Promise.withResolvers<unknown>();
		const file = { path: "src/target.ts", status: "modified", binary: false, size: 12, additions: 1, deletions: 0 };
		getMock.mockImplementation(async (path: string) => {
			if (path.endsWith("/manifest")) return manifest.promise;
			if (path.endsWith("/search")) return { data: { results: [file] } };
			if (path.endsWith("/tree")) return treeResponse("", [{ path: "src", name: "src", type: "dir" }]);
			return new Promise(() => {});
		});
		renderWithQuery(<TooltipProvider><SessionFileExplorer sessionId="filtered" hostId="cloud:org-1" /></TooltipProvider>);
		await userEvent.type(screen.getByRole("textbox", { name: "Filter files" }), "target");
		await findTreeRow("workspace-file-tree", file.path);
		const folder = await findTreeRow("workspace-file-tree", "src/");
		await userEvent.click(folder);
		await waitFor(() => expect(folder).toHaveAttribute("aria-expanded", "false"));
		await userEvent.click(folder);
		await findTreeRow("workspace-file-tree", file.path);
		await act(async () => manifest.resolve({ data: {
			sessionId: "filtered", files: [file], workspaceVersion: "v1", truncated: false,
			sections: { committed: [], staged: [], unstaged: [file], untracked: [] },
			summary: { additions: 1, deletions: 0, files: 1 },
		} }));
		await screen.findByRole("tab", { name: "Changes" });
		expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute("aria-selected", "true");
		expect(await findTreeRow("workspace-file-tree", file.path)).toBeInTheDocument();
		expect(getMock.mock.calls.filter(([path]) => path.endsWith("/tree"))).toHaveLength(1);
	});

	it("renders the precomputed changed-only tree without calling the tree endpoint", async () => {
		const changedOnlyData: TreeNode[] = [{ name: "notes.txt", path: "notes.txt", type: "file", status: "added" }];

		renderWithQuery(
			<FileTree
				changedOnly={true}
				changedOnlyData={changedOnlyData}
				onSelectPath={vi.fn()}
				selectedPath={null}
				sessionId="sess-1"
				filterText=""
			/>,
		);

		const tree = await screen.findByTestId("changed-file-tree");
		await waitFor(() => expect(tree.shadowRoot?.querySelector('[data-item-path="notes.txt"]')).not.toBeNull());
		expect(getMock).not.toHaveBeenCalled();
	});

	it("lists a sibling repository's files in a folder of its own, beside the main repository's", () => {
		const tree = buildWorkspaceFileTree(["src/b.ts", "../lib/src/a.ts", "../lib/readme.md"].map((path) => ({ path, status: "modified", binary: false })));
		expect(tree.map(({ name, path }) => [name, path])).toEqual([["../lib", "../lib"], ["src", "src"]]);
		expect(tree[0]!.children!.map(({ path }) => path)).toEqual(["../lib/src", "../lib/readme.md"]);
	});

	it("draws a sibling repository as one folder and opens its files by their real path", async () => {
		getMock.mockImplementation((_url, { params }) => Promise.resolve(params.query.path === "../lib"
			? treeResponse("../lib", [{ name: "a.ts", path: "../lib/a.ts", type: "file", status: "modified" }])
			: treeResponse("", [{ name: "../lib", path: "../lib", type: "dir" }, { name: "lib", path: "lib", type: "dir" }])));
		const onSelectPath = vi.fn();
		const user = userEvent.setup();
		renderWithQuery(<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={onSelectPath} selectedPath={null} sessionId="sess-1" filterText="" />);

		const repository = await findTreeRow("workspace-file-tree", "..\u2215lib/");
		expect(repository).toHaveAccessibleName("..\u2215lib");
		await user.click(repository);
		await user.click(await findTreeRow("workspace-file-tree", "..\u2215lib/a.ts"));

		expect(onSelectPath).toHaveBeenCalledWith(expect.objectContaining({ path: "../lib/a.ts" }));
	});

	it("opens every folder of the changed tree when asked, including ones that appear later", async () => {
		const nested = (paths: string[]): TreeNode[] => buildWorkspaceFileTree(paths.map((path) => ({ path, status: "modified", binary: false })));
		const tree = (paths: string[]) => (
			<FileTree changedOnly changedOnlyData={nested(paths)} expandChanged onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />
		);
		const view = renderWithQuery(tree(["src/app/main.ts"]));
		const host = await screen.findByTestId("changed-file-tree");
		await waitFor(() => expect(host.shadowRoot?.querySelector('[data-item-path="src/app/main.ts"]')).not.toBeNull());

		view.rerender(<QueryClientProvider client={new QueryClient()}>{tree(["src/app/main.ts", "lib/util/text.ts"])}</QueryClientProvider>);
		await waitFor(() => expect(host.shadowRoot?.querySelector('[data-item-path="lib/util/text.ts"]')).not.toBeNull());
	});

	it("says a filter matched nothing rather than that the folder is empty", async () => {
		const changedOnlyData: TreeNode[] = [{ name: "notes.txt", path: "notes.txt", type: "file", status: "added" }];
		renderWithQuery(<FileTree changedOnly changedOnlyData={changedOnlyData} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="zzz" />);
		expect(await screen.findByText("No changed files match this filter.")).toBeInTheDocument();
		expect(screen.queryByText("This folder is empty")).not.toBeInTheDocument();
		expect(document.querySelector("[data-ruto-scene]")).toBeNull();
	});

	it("draws Ruto over an empty folder, and not over a filter that matched nothing", async () => {
		getMock.mockImplementation(async (path: string) => path.endsWith("/search") ? { data: { sessionId: "sess-1", query: "zzz", results: [] } } : treeResponse("", []));
		const onEmptyChange = vi.fn();
		const view = renderWithQuery(<FileTree changedOnly={false} changedOnlyData={[]} onEmptyChange={onEmptyChange} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />);
		expect(await screen.findByText("This folder is empty")).toBeInTheDocument();
		expect(document.querySelector('[data-ruto-scene="emptyFolder"]')).not.toBeNull();
		// The preview beside the tree drops its own drawing while this one shows.
		expect(onEmptyChange).toHaveBeenLastCalledWith(true);
		view.unmount();
		expect(onEmptyChange).toHaveBeenLastCalledWith(false);

		renderWithQuery(<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="zzz" />);
		expect(await screen.findByText("No files match this filter.")).toBeInTheDocument();
		expect(document.querySelector("[data-ruto-scene]")).toBeNull();
	});

	it("says a removed worktree is not on disk and offers Retry instead of the daemon's text", async () => {
		getMock.mockResolvedValue({ error: { code: "SESSION_WORKSPACE_NOT_FOUND", message: "Session workspace not found" } });
		renderWithQuery(<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />);
		expect(await screen.findByText("This session's workspace folder isn't on disk.")).toBeInTheDocument();
		expect(screen.queryByText("Session workspace not found")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
	});

	it("shows stand-in rows, not a line of text, while the tree loads", async () => {
		getMock.mockImplementation(() => new Promise(() => {}));
		renderWithQuery(<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />);
		const status = await screen.findByRole("status");
		expect(status).toHaveAttribute("aria-busy", "true");
		expect(status).toHaveTextContent("Loading files...");
		expect(status.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(8);
	});

	it("selects a changed file from Pierre's path-first tree", async () => {
		const changedOnlyData: TreeNode[] = [{ name: "notes.txt", path: "notes.txt", type: "file", status: "modified" }];
		const onSelectPath = vi.fn();

		renderWithQuery(
			<FileTree
				changedOnly={true}
				changedOnlyData={changedOnlyData}
				onSelectPath={onSelectPath}
				selectedPath={null}
				sessionId="sess-1"
				filterText=""
			/>,
		);

		const tree = await screen.findByTestId("changed-file-tree");
		const row = await waitFor(() => {
			const match = tree.shadowRoot?.querySelector<HTMLElement>('[data-item-path="notes.txt"]');
			expect(match).not.toBeNull();
			return match!;
		});
		await userEvent.click(row);
		expect(onSelectPath).toHaveBeenCalledWith(expect.objectContaining({ path: "notes.txt", type: "file" }));
	});

	it("keeps the open file active when a folder is clicked", async () => {
		getMock.mockImplementation(async (_path: string, options: unknown) => {
			const query = (options as { params?: { query?: { path?: string } } }).params?.query?.path;
			if (query) return treeResponse(query, []);
			return treeResponse("", [
				{ name: "src", path: "src", type: "dir", hasChanges: false },
				{ name: "README.md", path: "README.md", type: "file", status: "unmodified" },
			]);
		});
		const onSelectPath = vi.fn();

		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={onSelectPath} selectedPath="README.md" sessionId="sess-1" filterText="" />,
		);

		const readme = await findTreeRow("workspace-file-tree", "README.md");
		await waitFor(() => expect(readme).toHaveAttribute("data-item-selected"));
		const folder = await findTreeRow("workspace-file-tree", "src/");
		await userEvent.click(folder);

		await waitFor(() => expect(folder).toHaveAttribute("aria-expanded", "true"));
		await waitFor(() => expect(folder).not.toHaveAttribute("data-item-selected"));
		expect(readme).toHaveAttribute("data-item-selected");
		expect(onSelectPath).not.toHaveBeenCalled();
	});

	it("settles child and following rows when a folder opens, and hides the focus ring after a pointer press", async () => {
		const animate = vi.fn();
		Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, writable: true, value: animate });
		getMock.mockImplementation(async (_path: string, options: unknown) => {
			const query = (options as { params?: { query?: { path?: string } } }).params?.query?.path;
			if (!query) {
				return treeResponse("", [
					{ name: "src", path: "src", type: "dir", hasChanges: false },
					{ name: "README.md", path: "README.md", type: "file", status: "unmodified" },
				]);
			}
			return treeResponse(query, [{ name: "app.go", path: "src/app.go", type: "file", status: "unmodified" }]);
		});

		renderWithQuery(
			<FileTree changedOnly={false} changedOnlyData={[]} onSelectPath={vi.fn()} selectedPath={null} sessionId="sess-1" filterText="" />,
		);

		await userEvent.click(await findTreeRow("workspace-file-tree", "src/"));
		await findTreeRow("workspace-file-tree", "src/app.go");

		// One animation for the new child row, one for README.md moving down.
		await waitFor(() => expect(animate).toHaveBeenCalledTimes(2));
		expect(screen.getByTestId("workspace-file-tree")).toHaveAttribute("data-pointer-focus");

		await userEvent.keyboard("{ArrowDown}");
		expect(screen.getByTestId("workspace-file-tree")).not.toHaveAttribute("data-pointer-focus");
	});
});


it("browses a snapshot tree through its source and never accepts a live-tree fallback",async()=>{
 const source={kind:"snapshot" as const,view:{branch:"feature",expectedTipSha:"a".repeat(40)},label:"feature"};
 getMock.mockResolvedValue({data:{sessionId:"snapshot-tree",path:"",entries:[],truncated:false}});
 renderWithQuery(<FileTree sessionId="snapshot-tree" source={source} changedOnly={false} changedOnlyData={[]} filterText="" selectedPath={null} onSelectPath={vi.fn()}/>);
 expect(await screen.findByText(/does not support snapshot tree browsing/)).toBeInTheDocument();
 expect(getMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/tree",expect.objectContaining({params:expect.objectContaining({query:expect.objectContaining({snapshot:true,branch:"feature",expectedTipSha:"a".repeat(40)})})}));
});
