import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PRMarkdown } from "./PRMarkdown";

// The shape of a CodeRabbit summary comment: template comments, a badge link
// around a <picture>, and a <details> walkthrough.
const codeRabbitBody = [
	"<!-- This is an auto-generated comment: summarize by coderabbit.ai -->",
	"<!-- review_stack_entry_start -->",
	"<a href=\"https://app.coderabbit.ai/change-stack/acme/repo/pull/7\"><picture><source media=\"(prefers-color-scheme: dark)\" srcset=\"https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change-dark.svg\"><img src=\"https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg\" alt=\"Explain Change\" height=\"32\"></picture></a>",
	"<!-- review_stack_entry_end -->",
	"",
	"No actionable comments were generated in the recent review.",
	"",
	"<!-- walkthrough_start --> <details>",
	"<summary><strong>Walkthrough</strong></summary>",
	"",
	"AppLink adds system-browser routing for `<a>` links.",
	"",
	"</details>",
].join("\n");

describe("PRMarkdown", () => {
	it("reads a bot's HTML as text and images, never as literal tags", () => {
		const { container } = render(<PRMarkdown body={codeRabbitBody} />);
		const text = container.textContent ?? "";
		expect(text).not.toMatch(/<!--|<details|<summary|<picture|<a href|<\/a>|<img/);
		expect(screen.getByText("No actionable comments were generated in the recent review.")).toBeInTheDocument();
		expect(screen.getByText("Walkthrough")).toBeInTheDocument();
		const badge = screen.getByRole("img", { name: "Explain Change" });
		expect(badge.closest("a")).toHaveAttribute("href", "https://app.coderabbit.ai/change-stack/acme/repo/pull/7");
		expect(badge).toHaveAttribute("referrerpolicy", "no-referrer");
		// Code keeps its angle brackets.
		expect(screen.getByText("<a>")).toBeInTheDocument();
	});

	it("renders a review alert without loading arbitrary picture sources", () => {
		const loading = "https://storage.googleapis.com/coderabbit_public_assets/review-in-progress-v2/loading-light.gif";
		const body = [
			"> [!NOTE]",
			`> <picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/tracker.gif"><img src="${loading}" alt="Loading"></picture>`,
			">",
			"> Processing changes.",
			"",
			"<blockquote><p>[!WARNING]<br>Keep this instruction.</p></blockquote>",
			"",
			"![Private](https://storage.googleapis.com/coderabbit_public_assets/../other/private.svg)",
		].join("\n");
		const { container } = render(<PRMarkdown body={body} />);
		const alert = container.querySelector(".markdown-alert-note");
		expect(container.querySelector(".markdown-alert-warning")).toHaveTextContent("Keep this instruction.");
		expect(alert).toHaveTextContent("Processing changes.");
		expect(alert?.querySelector("img")).toHaveAttribute("src", loading);
		expect(container.querySelector("source")).toBeNull();
		expect(container.querySelectorAll("img")).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Open image: Private" })).toBeInTheDocument();
	});

	it("keeps tags written inside double-backtick code", () => {
		render(<PRMarkdown body={"Use ``<Widget>`` here, and `` a`b `` too."} />);
		expect(screen.getByText("<Widget>")).toBeInTheDocument();
		expect(screen.getByText("a`b")).toBeInTheDocument();
	});

	it("keeps GitHub's <details> sections as disclosures and drops what GitHub would not render", () => {
		const body = [
			"<details>",
			"<summary><picture><source srcset=\"https://example.com/bot-dark.svg\"><img src=\"https://example.com/bot.svg\" width=\"16\" height=\"16\" alt=\"\"></picture> Prompt for AI Agents</summary>",
			"<dl><dd>",
			"",
			"Fix **only** still-valid issues.",
			"",
			"</dd></dl>",
			"</details>",
			"<script>alert(1)</script><img src=\"https://example.com/x.png\" onerror=\"alert(2)\" alt=\"Shot\">",
		].join("\n");
		const { container } = render(<PRMarkdown body={body} />);
		const summary = container.querySelector("details > summary");
		expect(summary).toHaveTextContent("Prompt for AI Agents");
		// The 16px icon is decoration: no image chip in the heading.
		expect(summary?.querySelector("[data-testid='pr-description-image']")).toBeNull();
		expect(container.querySelector("details strong")).toHaveTextContent("only");
		expect(container.querySelector("script, picture, source, [onerror]")).toBeNull();
		expect(container.textContent).not.toContain("alert(1)");
		// A content image still opens as one.
		expect(screen.getByRole("button", { name: "Open image: Shot" })).toBeInTheDocument();
	});
});
