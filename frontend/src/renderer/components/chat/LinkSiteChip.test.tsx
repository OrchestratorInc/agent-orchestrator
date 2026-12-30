import { fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { BubbleReplies } from "./BubbleReplies";
import { ChatLinkProvider, ChatMarkdown } from "./ChatMarkdown";
import { githubCommitLabel, linkSiteLabel, SiteLinkChip } from "./LinkSiteChip";
import { aoBridge } from "../../lib/bridge";
import { preloadLinkFavicon } from "../../lib/link-preload";
import { queryClient } from "../../lib/query-client";
import { linkPreviewQueryKey } from "../../hooks/useLinkPreview";
import { TooltipProvider } from "../ui/tooltip";

vi.mock("../../lib/link-preload", async (original) => {
	const actual = await original<typeof import("../../lib/link-preload")>();
	return { ...actual, preloadLinkFavicon: vi.fn(actual.preloadLinkFavicon) };
});

function render(ui: ReactElement, bubbles = true) {
	return rtlRender(<TooltipProvider><BubbleReplies.Provider value={bubbles}><ChatLinkProvider onLinkOpen={() => {}}>{ui}</ChatLinkProvider></BubbleReplies.Provider></TooltipProvider>);
}

const REPLY = [
	"I can't decompile the client. See https://www.anthropic.com/legal/commercial-terms.",
	"Instead I fixed the crash (https://github.com/electron/electron/issues/41322) following the",
	"[Electron security checklist](https://www.electronjs.org/docs/latest/tutorial/security).",
	"The app is running at http://localhost:3000/settings.",
	"",
	"```bash",
	"curl https://example.com/not-a-citation",
	"```",
	"And `https://example.org/also-code` stays code; https://www.anthropic.com/legal/commercial-terms again.",
].join("\n");

describe("linkSiteLabel", () => {
	it("names a link by its site, or a local page by host and port", () => {
		expect(linkSiteLabel("https://www.anthropic.com/legal")).toBe("anthropic.com");
		expect(linkSiteLabel("http://localhost:3000/settings")).toBe("localhost:3000");
	});
});

describe("githubCommitLabel", () => {
	const sha = "3f2a91c04bd7e6518a90c2f4e1d7b8a6c5e40f12";
	it.each([
		[`https://github.com/o/r/commit/${sha}`, "3f2a91c"],
		["https://github.com/o/r/commit/3f2a91c", "3f2a91c"],
		[`https://github.com/o/r/commit/${sha}?w=1#diff-1`, "3f2a91c"],
		["https://github.com/o/r/commit/main", undefined],
		[`https://github.com/o/r/commit/${sha}.patch`, undefined],
		[`https://github.com.evil.example/o/r/commit/${sha}`, undefined],
	])("reads %s as %s", (url, label) => expect(githubCommitLabel(url)).toBe(label));
});

describe("SiteLinkChip", () => {
	it("names its whole address and contacts nothing before it is opened", () => {
		vi.mocked(preloadLinkFavicon).mockClear();
		queryClient.setQueryData(linkPreviewQueryKey("https://example.com/"), { url: "https://example.com/", faviconUrl: "https://example.com/icon.png" });
		const { container } = render(<SiteLinkChip href="https://example.com/connect" />);
		expect(screen.getByRole("link", { name: "https://example.com/connect" })).toHaveTextContent("example.com");
		expect(preloadLinkFavicon).not.toHaveBeenCalled();
		expect(container.querySelector("img")).toBeNull();
		expect(render(<ChatMarkdown text="https://example.com/" />).container.querySelector("img")).toHaveAttribute("src", "https://example.com/icon.png");
		queryClient.removeQueries({ queryKey: linkPreviewQueryKey("https://example.com/") });
		render(<ChatMarkdown text="https://example.org/" />);
		expect(preloadLinkFavicon).toHaveBeenCalledWith("https://example.org/");
	});

	it("opens every click in the system browser and offers no other", () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		render(<SiteLinkChip href="https://example.com/connect" />);
		const link = screen.getByRole("link", { name: "https://example.com/connect" });
		fireEvent.click(link);
		fireEvent(link, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
		expect(openExternal.mock.calls).toEqual([["https://example.com/connect"], ["https://example.com/connect"]]);
		fireEvent.contextMenu(link);
		expect(screen.getByRole("menuitem", { name: "Open in external browser" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: /Orchestrator Browser|AO Browser/ })).toBeNull();
		openExternal.mockRestore();
	});
});

describe("inline links", () => {
	it("draws a bare address as its site's chip and a worded link as a chip with its words", () => {
		const { container } = render(<ChatMarkdown text={REPLY} />);
		const sites = [...container.querySelectorAll("[data-link-site]")].map((site) => site.textContent);
		// A GitHub issue reads as GitHub writes it, with GitHub's mark.
		expect(sites).toEqual(["anthropic.com", "electron#41322", "localhost:3000", "anthropic.com"]);
		// Its own words stay, beside the site's icon, not the address.
		const worded = screen.getByRole("link", { name: /Electron security checklist/ });
		expect(worded).toHaveAttribute("data-chat-chip", "");
		expect(worded).not.toHaveTextContent("electronjs.org");
	});

	it("shows where a link really goes when its words name another address", () => {
		render(<ChatMarkdown text="Sign in at [https://github.com/login](https://evil.example/login), then [read this](https://evil.example/docs)." />);
		const [address, worded] = screen.getAllByRole("link");
		expect(address!.querySelector("[data-chip-label]")).toHaveTextContent(/^evil\.example$/);
		expect(address).toHaveAttribute("title", "https://evil.example/login");
		expect(worded).toHaveTextContent(/^read this$/);
		expect(worded).toHaveAttribute("title", "https://evil.example/docs");
	});

	it.each([
		["github.com/login", "https://evil.example/login", "evil.example"],
		["paypal.com", "https://evil.example/", "evil.example"],
		["o/r#12", "https://github.com/other/repo/pull/999", "other/repo#999"],
		["www.example.com/docs", "https://example.com/docs/start", undefined],
		["README.md", "https://example.com/README.md", undefined],
		["node.js guide", "https://nodejs.org/", undefined],
	])("reads [%s](%s) as %s", (words, url, label) => {
		render(<ChatMarkdown text={`[${words}](${url})`} />);
		const link = screen.getByRole("link");
		expect(link.querySelector("[data-chip-label]")?.textContent ?? link.textContent).toBe(label ?? words);
	});

	it("keeps a name that reads as an address in the tooltip", () => {
		render(<ChatMarkdown text="[socket.io](https://github.com/socketio/socket.io)" />);
		const link = screen.getByRole("link");
		expect(link.querySelector("[data-chip-label]")).toHaveTextContent(/^github\.com$/);
		expect(link).toHaveAttribute("title", "socket.io\nhttps://github.com/socketio/socket.io");
	});

	it("leaves web links underlined outside a bot's chat, except a GitHub issue", () => {
		const { container } = render(<ChatMarkdown text={REPLY} />, false);
		const links = screen.getAllByRole("link");
		expect(links).toHaveLength(5);
		expect([...container.querySelectorAll("[data-link-chip]")]).toEqual([links[1]]);
		expect(links[1]!.querySelector("[data-chip-label]")).toHaveTextContent(/^electron#41322$/);
		for (const link of links.filter((_, index) => index !== 1)) expect(link).toHaveClass("text-markdown-link");
		expect(links[0]).toHaveTextContent("https://www.anthropic.com/legal/commercial-terms");
	});

	it.each([true, false])("draws a commit as its short id's chip in every chat (bot: %s)", (bubbles) => {
		const url = "https://github.com/o/r/commit/3f2a91c04bd7e6518a90c2f4e1d7b8a6c5e40f12";
		render(<ChatMarkdown text={`Landed in ${url}, see [the fix](${url}).`} />, bubbles);
		const [bare, worded] = screen.getAllByRole("link");
		expect(bare!.querySelector("[data-chip-label]")).toHaveTextContent(/^3f2a91c$/);
		expect(worded).toHaveTextContent(/^the fix$/);
		for (const link of [bare, worded]) {
			expect(link).toHaveAttribute("data-link-chip", "");
			expect(link).toHaveAttribute("title", url);
		}
	});

	it("draws a worded pull request as a chip and contacts nothing when link previews are off", () => {
		vi.mocked(preloadLinkFavicon).mockClear();
		render(<ChatMarkdown linkPreviews={false} text="[the crash fix](https://github.com/o/r/pull/12), [the guide](https://example.com/x)" />);
		const [pullRequest, web] = screen.getAllByRole("link");
		expect(pullRequest).toHaveAttribute("data-link-chip", "");
		expect(pullRequest).toHaveAttribute("title", "https://github.com/o/r/pull/12");
		expect(pullRequest).not.toHaveAttribute("data-slot", "hover-card-trigger");
		expect(web).toHaveClass("text-markdown-link");
		expect(preloadLinkFavicon).not.toHaveBeenCalled();
	});

	it("keeps a pull request's own chip", () => {
		const { container } = render(<ChatMarkdown text="See https://github.com/o/r/pull/12 for it." />);
		expect(container.querySelector("[data-link-site]")).toBeNull();
		expect(screen.getByRole("link")).toHaveTextContent("#12");
	});
});
