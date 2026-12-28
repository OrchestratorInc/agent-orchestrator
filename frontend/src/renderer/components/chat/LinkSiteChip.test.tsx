import { fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { ChatLinkProvider, ChatMarkdown } from "./ChatMarkdown";
import { linkSiteLabel, SiteLinkChip } from "./LinkSiteChip";
import { aoBridge } from "../../lib/bridge";
import { preloadLinkFavicon } from "../../lib/link-preload";
import { queryClient } from "../../lib/query-client";
import { linkPreviewQueryKey } from "../../hooks/useLinkPreview";
import { TooltipProvider } from "../ui/tooltip";

vi.mock("../../lib/link-preload", async (original) => {
	const actual = await original<typeof import("../../lib/link-preload")>();
	return { ...actual, preloadLinkFavicon: vi.fn(actual.preloadLinkFavicon) };
});

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider><ChatLinkProvider onLinkOpen={() => {}}>{ui}</ChatLinkProvider></TooltipProvider>);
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

describe("SiteLinkChip", () => {
	it("names its whole address and contacts nothing before it is opened", () => {
		vi.mocked(preloadLinkFavicon).mockClear();
		queryClient.setQueryData(linkPreviewQueryKey("https://example.com/"), { url: "https://example.com/", faviconUrl: "https://example.com/icon.png" });
		const { container } = render(<><SiteLinkChip href="https://example.com/connect" /><SiteLinkChip href="https://example.com/connect">Open requested URL</SiteLinkChip></>);
		expect(screen.getByRole("link", { name: "Open requested URL https://example.com/connect" })).toHaveTextContent("example.com");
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

	it("keeps a pull request's own chip", () => {
		const { container } = render(<ChatMarkdown text="See https://github.com/o/r/pull/12 for it." />);
		expect(container.querySelector("[data-link-site]")).toBeNull();
		expect(screen.getByRole("link")).toHaveTextContent("#12");
	});
});
