import { act, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { ChatImageSourceProvider } from "./chat-image-source";

const cloudCp = vi.hoisted(() => ({ getWorkspaceReviewRevision: vi.fn() }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: cloudCp, ready: true, baseUrl: "https://cloud.test" }) }));
import { ToolImageThumbsRow, toolImagePath, toolReadImage } from "./ToolImageThumbs";

function ToolImageThumbs({ activities, onToggle }: { activities: ConversationActivity[]; onToggle?: () => void }) {
	return (
		<ToolImageThumbsRow activities={activities} onToggle={onToggle}>
			{(withThumbs) => <button type="button" data-with-thumbs={String(withThumbs)}>row</button>}
		</ToolImageThumbsRow>
	);
}

const WT = "/Users/me/.ao/data/worktrees/shop/shop-1";
const IMAGE = [{ type: "content", content: { type: "image", mimeType: "image/png", bytes: 100 } }];

function read(path: string, overrides: Record<string, unknown> = {}): ConversationActivity {
	return {
		kind: "activity",
		id: `a-${path}`,
		sequence: 1,
		revision: 1,
		status: "completed",
		createdAt: "2026-11-25T00:00:00Z",
		activityKind: "mcp_tool",
		summary: `Read ${path}`,
		detail: { protocol: "acp", toolKind: "read", input: { file_path: path }, content: IMAGE, ...overrides },
	} as unknown as ConversationActivity;
}

describe("toolImagePath", () => {
	it("names an image a step read inside the workspace, relative to it", () => {
		expect(toolImagePath(read(`${WT}/.ao/attachments/shot.png`), "shop-1")).toBe(".ao/attachments/shot.png");
		expect(toolImagePath(read("docs/pricing.jpg"), "shop-1")).toBe("docs/pricing.jpg");
		expect(toolImagePath(read("/repo/app/logo.svg", { cwd: "/repo" }), "shop-1")).toBe("app/logo.svg");
	});

	it("reads the path Hermes reports in `arguments`, before `input`", () => {
		expect(toolImagePath(read("ignored.png", { arguments: { path: "docs/chart.png" } }), "shop-1")).toBe("docs/chart.png");
	});

	it("names no image for a relative path read in another session's worktree", () => {
		expect(toolImagePath(read("shot.png", { cwd: "/Users/me/.ao/data/worktrees/shop/shop-2/frontend" }), "shop-1")).toBeUndefined();
	});

	it("names a path from the workspace root when the step ran in a subfolder", () => {
		expect(toolImagePath(read("shot.png", { cwd: `${WT}/frontend` }), "shop-1")).toBe("frontend/shot.png");
		expect(toolImagePath(read(`${WT}/frontend/shot.png`, { cwd: `${WT}/frontend` }), "shop-1")).toBe("frontend/shot.png");
	});

	it("names an image in a project orchestrator's worktree, one level deeper", () => {
		expect(toolImagePath(read("/Users/me/.ao/data/worktrees/shop/orchestrator/shop-orchestrator/shot.png"), "shop-orchestrator")).toBe("shot.png");
	});

	it("finds an image result without reading a text result's body", () => {
		expect(toolImagePath(read(`${WT}/a.png`, { content: [{ type: "image", mimeType: "image/png" }] }), "shop-1")).toBe("a.png");
		expect(toolImagePath(read(`${WT}/a.png`, { content: [{ type: "content", content: { type: "text", text: '"type":"image"' } }] }), "shop-1")).toBeUndefined();
	});

	it("names nothing for an image in another session's worktree", () => {
		expect(toolImagePath(read("/Users/me/.ao/data/worktrees/shop/shop-2/shot.png"), "shop-1")).toBeUndefined();
	});

	it("names nothing for a text read, a file outside the workspace, or an unfinished step", () => {
		expect(toolImagePath(read(`${WT}/a.png`, { content: [{ type: "content", content: { type: "text", text: "x" } }] }), "shop-1")).toBeUndefined();
		expect(toolImagePath(read("/tmp/elsewhere.png"), "shop-1")).toBeUndefined();
		expect(toolImagePath({ ...read(`${WT}/a.png`), status: "running" } as ConversationActivity, "shop-1")).toBeUndefined();
	});

	it("recognizes Antigravity capitalized Path, Codex imageView, and outside-workspace absolute paths", () => {
		expect(toolImagePath(read("ignored", { input: { Path: `${WT}/shots/home.png` } }), "shop-1")).toBe("shots/home.png");
		expect(toolImagePath(read("ignored", { providerToolName: "imageView", input: { path: `${WT}/ui.png` }, content: undefined }), "shop-1")).toBe("ui.png");
		expect(toolReadImage(read("/tmp/shot.png"), "shop-1")).toMatchObject({ path: "/tmp/shot.png", name: "shot.png", workspacePath: undefined, bytes: 100 });
		expect(toolReadImage(read("~/Desktop/shot.png"), "shop-1")).toMatchObject({ path: "~/Desktop/shot.png", name: "shot.png", workspacePath: undefined });
		expect(toolReadImage(read("/tmp/icon.svg"), "shop-1")).toBeUndefined();
	});
});

describe("ToolImageThumbsRow", () => {
	it("draws each image once, at most three, from the workspace's image route", () => {
		const activities = ["a.png", "b.png", "a.png", "c.png", "d.png"].map((name) => read(`${WT}/${name}`));
		const { container } = render(
			<ChatImageSourceProvider sessionId="shop-1" assetBaseUrl="http://daemon.test">
				<ToolImageThumbs activities={activities} />
			</ChatImageSourceProvider>,
		);
		const sources = [...container.querySelectorAll("img")].map((img) => new URL(img.getAttribute("src")!).searchParams.get("path"));
		expect(sources).toEqual(["a.png", "b.png", "c.png"]);
	});

	it("asks the local daemon for each image as the app does, which a plain image request is refused", () => {
		const { container } = render(
			<ChatImageSourceProvider sessionId="shop-1" assetBaseUrl="http://127.0.0.1:3002">
				<ToolImageThumbs activities={[read(`${WT}/a.png`)]} />
			</ChatImageSourceProvider>,
		);
		expect(container.querySelector("img")).toHaveAttribute("crossorigin", "anonymous");
	});

	it("draws nothing outside a session's chat", () => {
		const { container } = render(<ToolImageThumbs activities={[read(`${WT}/a.png`)]} />);
		expect(container.querySelector("img")).toBeNull();
	});

	it("opens the image in a preview when its picture is clicked, without opening the row", () => {
		const onToggle = vi.fn();
		render(
			<ChatImageSourceProvider sessionId="shop-1" assetBaseUrl="http://daemon.test">
				<ToolImageThumbs activities={[read(`${WT}/.ao/shots/home.png`)]} onToggle={onToggle} />
			</ChatImageSourceProvider>,
		);
		fireEvent.click(screen.getByRole("button", { name: /home\.png/ }));
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent("home.png");
		expect(dialog.querySelector("img")?.getAttribute("src")).toContain("shots%2Fhome.png");
		expect(onToggle).not.toHaveBeenCalled();
	});

	it("opens the row from the rest of its line, and leaves a row without pictures as it was", () => {
		const onToggle = vi.fn();
		const { container } = render(
			<ChatImageSourceProvider sessionId="shop-1" assetBaseUrl="http://daemon.test">
				<ToolImageThumbs activities={[read(`${WT}/a.png`)]} onToggle={onToggle} />
			</ChatImageSourceProvider>,
		);
		fireEvent.click(container.firstElementChild!);
		expect(onToggle).toHaveBeenCalledTimes(1);
		expect(screen.getByText("row")).toHaveAttribute("data-with-thumbs", "true");

		const plain = render(<ToolImageThumbs activities={[read(`${WT}/a.png`)]} />);
		expect(plain.container.firstElementChild).toHaveAttribute("data-with-thumbs", "false");
	});

	it("preserves literal # characters in workspace filenames and loads outside-workspace desktop images via localFile", async () => {
		const inspect = vi.spyOn(window.ao!.localFile, "inspect").mockResolvedValue({
			kind: "media",
			path: "/tmp/outside.png",
			mediaKind: "image",
			mediaUrl: "ao-local-file://media/tok123456789012345/outside.png",
			size: 100,
			mtimeMs: 1,
		});
		try {
			const { container } = render(
				<ChatImageSourceProvider sessionId="shop-1" assetBaseUrl="http://daemon.test">
					<ToolImageThumbs activities={[read(`${WT}/docs/logo#dark.png`), read("/tmp/outside.png")]} />
				</ChatImageSourceProvider>,
			);
			await vi.waitFor(() => expect(container.querySelectorAll("img")).toHaveLength(2));
			const imgs = [...container.querySelectorAll("img")];
			expect(new URL(imgs[0]!.getAttribute("src")!).searchParams.get("path")).toBe("docs/logo#dark.png");
			expect(imgs[1]).toHaveAttribute("src", "ao-local-file://media/tok123456789012345/outside.png");
			expect(inspect).toHaveBeenCalledWith({ sessionId: "shop-1", path: "/tmp/outside.png" });
		} finally {
			inspect.mockRestore();
		}
	});
});

describe("ToolImageThumbsRow in a Cloud chat", () => {
	it("draws the image a step read from the session's workspace, through the control plane", async () => {
		cloudCp.getWorkspaceReviewRevision.mockResolvedValue({ exists: true, encoding: "base64", mediaType: "image/png", content: "aGVsbG8=" });
		const step = { ...read("/workspace/repo/shots/home.png"), detail: { ...read("x").detail, input: { file_path: "/workspace/repo/shots/home.png" }, cwd: "/workspace/repo" } } as ConversationActivity;
		const { container } = render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatImageSourceProvider sessionId="cloud-1" cloud={{ orgId: "org-1" } as never}>
					<ToolImageThumbs activities={[step]} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		await vi.waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,aGVsbG8="));
		expect(cloudCp.getWorkspaceReviewRevision).toHaveBeenCalledWith("org-1", "cloud-1", { path: "shots/home.png", scope: "combined", side: "after" });
	});

	// A source that failed to decode is not tried again, but a repaired image's new source is.
	it("tries a changed source again after one failed to decode", async () => {
		cloudCp.getWorkspaceReviewRevision.mockReset().mockResolvedValue({ exists: true, encoding: "base64", mediaType: "image/png", content: "YnJva2Vu" });
		const step = { ...read("a.png"), detail: { ...read("a.png").detail, cwd: "/workspace/repo" } } as ConversationActivity;
		const queryClient = new QueryClient();
		const { container } = render(
			<QueryClientProvider client={queryClient}>
				<ChatImageSourceProvider sessionId="cloud-1" cloud={{ orgId: "org-1" } as never}>
					<ToolImageThumbs activities={[step]} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		await vi.waitFor(() => expect(container.querySelector("img")).not.toBeNull());
		fireEvent.error(container.querySelector("img")!);
		expect(container.querySelector("img")).toBeNull();
		await act(async () => {
			queryClient.setQueryData(["cloud-workspace-image", "https://cloud.test", "org-1", "cloud-1", "a.png"], "data:image/png;base64,Zml4ZWQ=");
		});
		await vi.waitFor(() => expect(container.querySelector("img")).toHaveAttribute("src", "data:image/png;base64,Zml4ZWQ="));
	});

	it.each([
		["not an image", { exists: true, binary: true, content: "" }],
		["cut short", { exists: true, encoding: "base64", mediaType: "image/png", content: "aGVs", truncated: true }],
		["not a raster image", { exists: true, encoding: "base64", mediaType: "image/svg+xml", content: "PHN2Zy8+" }],
	])("draws nothing for a file the worker returns %s", async (_name, revision) => {
		cloudCp.getWorkspaceReviewRevision.mockReset().mockResolvedValue(revision);
		const step = { ...read("a.png"), detail: { ...read("a.png").detail, cwd: "/workspace/repo" } } as ConversationActivity;
		const queryClient = new QueryClient();
		const { container } = render(
			<QueryClientProvider client={queryClient}>
				<ChatImageSourceProvider sessionId="cloud-1" cloud={{ orgId: "org-1" } as never}>
					<ToolImageThumbs activities={[step]} />
				</ChatImageSourceProvider>
			</QueryClientProvider>,
		);
		// Settled and drawn: the read answered, and React drew its answer.
		const image = () => queryClient.getQueryCache().findAll({ queryKey: ["cloud-workspace-image"] })[0]?.state;
		await vi.waitFor(() => expect(image()?.status).toBe("success"));
		await act(async () => {});
		expect(image()?.data).toBeNull();
		expect(container.querySelector("img")).toBeNull();
	});
});
