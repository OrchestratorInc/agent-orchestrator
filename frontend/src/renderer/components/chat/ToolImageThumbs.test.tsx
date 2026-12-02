import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConversationActivity } from "../../types/conversation";
import { ChatImageSourceProvider } from "./chat-image-source";
import { ToolImageThumbsRow, toolImagePath } from "./ToolImageThumbs";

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
		expect(toolImagePath(read(`${WT}/.ao/attachments/shot.png`))).toBe(".ao/attachments/shot.png");
		expect(toolImagePath(read("docs/pricing.jpg"))).toBe("docs/pricing.jpg");
		expect(toolImagePath(read("/repo/app/logo.svg", { cwd: "/repo" }))).toBe("app/logo.svg");
	});

	it("names nothing for a text read, a file outside the workspace, or an unfinished step", () => {
		expect(toolImagePath(read(`${WT}/a.png`, { content: [{ type: "content", content: { type: "text", text: "x" } }] }))).toBeUndefined();
		expect(toolImagePath(read("/tmp/elsewhere.png"))).toBeUndefined();
		expect(toolImagePath({ ...read(`${WT}/a.png`), status: "running" } as ConversationActivity)).toBeUndefined();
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
});
