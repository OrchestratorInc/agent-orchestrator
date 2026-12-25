import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { renderMermaidDiagram } from "../../lib/mermaid-diagram";
import { TooltipProvider } from "../ui/tooltip";
import { MarkdownFileView } from "./MarkdownFileView";

const { baseUrlForHostMock } = vi.hoisted(() => ({ baseUrlForHostMock: vi.fn((_hostId: string): string | undefined => undefined) }));
vi.mock("../../lib/host-clients", () => ({ baseUrlForHost: baseUrlForHostMock }));
vi.mock("../../lib/api-client", () => ({
	getApiBaseUrl: () => "http://127.0.0.1:4567",
}));

// Same boundary as chat: mermaid needs layout APIs jsdom lacks, so stub the
// engine and assert the preview routes the fence to the diagram.
vi.mock("../../lib/mermaid-diagram", () => ({
	isRenderableDiagram: (code: string) => code.trim().length > 0 && code.length <= 20_000,
	renderMermaidDiagram: vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"><g>diagram</g></svg>'),
}));

beforeEach(() => {
	vi.mocked(renderMermaidDiagram).mockClear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

function view(content: string, filePath = "docs/README.md", truncated = false) {
	return (
		<TooltipProvider>
			<MarkdownFileView
				content={content}
				filePath={filePath}
				sessionId="sess-1"
				truncated={truncated}
				version={7}
			/>
		</TooltipProvider>
	);
}

describe("MarkdownFileView", () => {
	it("omits opening frontmatter in both document and thumbnail views", () => {
		const content = "---\ntitle: Internal metadata\n---\n# Field guide\n\nReadable body.";
		const { container, rerender } = render(view(content));
		expect(container.querySelector(".markdown-body h1")).toHaveTextContent("Field guide");
		expect(container).not.toHaveTextContent("Internal metadata");
		rerender(<MarkdownFileView content={content} filePath="guide.md" presentation="thumbnail" sessionId="sess-1" truncated={false} version={7} />);
		expect(container.querySelector(".markdown-body h1")).toHaveTextContent("Field guide");
		expect(container).not.toHaveTextContent("Internal metadata");
	});

	it("keeps thumbnail formatting, images, and diagrams without nested controls", async () => {
		const content = "# Overview\n\n[Docs](https://example.com)\n\n> [!NOTE]\n> Read this.\n\n![Chart](./chart.png)\n\n```ts\nconst ready = true;\n```\n\n```mermaid\nflowchart TD\n A --> B\n```";
		const { container } = render(<MarkdownFileView artifactOrigin="http://artifact.localhost" content={content} filePath="reports/guide.md" presentation="thumbnail" sessionId="sess-1" truncated={false} version={7} />);
		expect(container.querySelector(".markdown-body h1")).toHaveTextContent("Overview");
		expect(container.querySelector(".markdown-alert-note")).toHaveTextContent("Read this.");
		expect(container.querySelector("img")).toHaveAttribute("src", "http://artifact.localhost/reports/chart.png");
		expect(container.querySelector("pre.markdown-code")).toHaveTextContent("const ready = true;");
		expect(await screen.findByTestId("mermaid-diagram")).toBeInTheDocument();
		expect(container.querySelector("button, a")).toBeNull();
		expect(container.querySelector("[inert]")).not.toBeNull();
	});

	it("renders GFM, GitHub alerts, and highlighted fenced code", async () => {
		const { container } = render(
			view(
				"| Item | Done |\n| --- | --- |\n| Tests | ✅ |\n\n> [!NOTE]\n> Read this.\n\n```ts\nconst ready = true;\n```",
			),
		);

		expect(screen.getByRole("table")).toBeInTheDocument();
		expect(screen.getByText("Read this.").closest(".markdown-alert")).toHaveClass("markdown-alert-note");
		expect(container.querySelector("pre.markdown-code")).toHaveTextContent("const ready = true;");
		await waitFor(() =>
			expect(container.querySelector(".markdown-code .hljs-keyword")).toHaveTextContent("const"),
		);
	});

	it("copies each fenced code block's source from its copy button", async () => {
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		render(view("```ts\nconst ready = true;\n```\n\n```\nplain text\n```"));

		const buttons = screen.getAllByRole("button", { name: "Copy code" });
		expect(buttons).toHaveLength(2);
		expect(buttons[0]).toHaveTextContent("");
		fireEvent.click(buttons[1]!);

		await waitFor(() => expect(writeText).toHaveBeenCalledWith("plain text"));
		expect(await screen.findByRole("button", { name: "Copied" })).toBeInTheDocument();
	});

	it("resolves relative images through the workspace blob route without double encoding", () => {
		render(view("![Flow diagram](./assets/flow%20chart.png)", "docs/README.md"));

		expect(screen.getByRole("img", { name: "Flow diagram" })).toHaveAttribute("crossorigin", "anonymous");
		const src = screen.getByRole("img", { name: "Flow diagram" }).getAttribute("src");
		const url = new URL(src!);
		expect(url.searchParams.get("path")).toBe("docs/assets/flow chart.png");
		expect(url.searchParams.get("side")).toBe("after");
	});

	it("contacts no web address an image names until it is opened", async () => {
		const { container } = render(view("![Build](https://example.com/badge.svg?branch=main)\n\n[![CI](http://127.0.0.1:3001/api/v1/ci)](https://example.com/ci)", "docs/README.md"));

		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByRole("link", { name: "CI" }).querySelector("button")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Open image: Build" }));
		const opened = (await screen.findByRole("dialog", { name: "Build" })).querySelector("img")!;
		expect(opened).toHaveAttribute("src", "https://example.com/badge.svg?branch=main");
		expect(opened).not.toHaveAttribute("crossorigin");
	});

	it("offers no preview of an image on a remote file's own host", () => {
		const { container } = render(<MarkdownFileView content={"![Local](//localhost:3001/a.png)\n\n![Web](https://example.com/a.png)"} filePath="docs/README.md" hostId="host-a" sessionId="same-id" truncated={false} version={7} />);

		expect(screen.getByText("Local").closest("button")).toBeNull();
		expect(screen.getByRole("button", { name: "Open image: Web" })).toBeInTheDocument();
		expect(container.querySelector("img")).toBeNull();
	});

	it("uses the selected host for relative images and does not fall back when offline", () => {
		baseUrlForHostMock.mockReturnValue("http://127.0.0.1:4000/token-a");
		const { rerender } = render(<MarkdownFileView content="![Flow](./flow.png)" filePath="docs/README.md" hostId="host-a" sessionId="same-id" truncated={false} version={7} />);
		expect(screen.getByRole("img", { name: "Flow" })).toHaveAttribute("src", expect.stringContaining("http://127.0.0.1:4000/token-a/api/v1/sessions/same-id/"));
		baseUrlForHostMock.mockReturnValue(undefined);
		rerender(<MarkdownFileView content="![Flow](./flow.png)" filePath="docs/README.md" hostId="offline" sessionId="same-id" truncated={false} version={7} />);
		expect(screen.queryByRole("img", { name: "Flow" })).not.toBeInTheDocument();
	});

	it("keeps relative file links inert and escapes raw HTML", () => {
		render(view('[Other file](./OTHER.md) before <img src=x onerror="alert(1)"> after'));

		expect(screen.queryByRole("link", { name: "Other file" })).not.toBeInTheDocument();
		expect(screen.getByText("Other file").tagName).toBe("SPAN");
		expect(document.querySelector("img")).toBeNull();
		expect(document.body.textContent).toContain("onerror");
	});

	it("opens external links in the system browser", () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		render(view("[Orchestrator docs](https://example.com/docs)"));

		fireEvent.click(screen.getByRole("link", { name: "Orchestrator docs" }));

		expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");
	});

	it("renders a mermaid fence as a diagram rather than source text", async () => {
		render(view("```mermaid\nflowchart TD\n    A --> B\n```"));

		expect(await screen.findByTestId("mermaid-diagram")).toBeInTheDocument();
		expect(vi.mocked(renderMermaidDiagram)).toHaveBeenCalledWith(
			"flowchart TD\n    A --> B",
			expect.stringMatching(/light|dark/),
		);
	});

	it("warns when the daemon returned only a prefix of the file", () => {
		render(view("# Partial guide", "docs/README.md", true));

		expect(screen.getByText("Rendered preview truncated.")).toBeInTheDocument();
	});

	it("scrolls the clicked heading when multiple previews contain the same slug", () => {
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const { container } = render(
			<>
				{view("# Repeat", "docs/one.md")}
				{view("# Repeat", "docs/two.md")}
			</>,
		);
		const headings = screen.getAllByRole("heading", { name: "Repeat" });
		const firstScroll = vi.fn();
		const secondScroll = vi.fn();
		Object.defineProperty(headings[0], "scrollIntoView", { configurable: true, value: firstScroll });
		Object.defineProperty(headings[1], "scrollIntoView", { configurable: true, value: secondScroll });
		const anchors = container.querySelectorAll<HTMLAnchorElement>("a.anchor");

		fireEvent.click(anchors[1]!);

		expect(firstScroll).not.toHaveBeenCalled();
		expect(secondScroll).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
		expect(writeText).not.toHaveBeenCalled();
		expect(anchors[1]).not.toHaveAttribute("node");
	});
});
