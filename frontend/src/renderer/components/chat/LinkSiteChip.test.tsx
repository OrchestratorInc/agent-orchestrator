import { render as rtlRender, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ReactElement } from "react";
import { ChatLinkProvider, ChatMarkdown } from "./ChatMarkdown";
import { linkSiteLabel } from "./LinkSiteChip";
import { TooltipProvider } from "../ui/tooltip";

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
