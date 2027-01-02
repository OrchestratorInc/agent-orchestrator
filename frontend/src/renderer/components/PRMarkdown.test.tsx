import { Activity } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GitHubMarkdown, PRMarkdown } from "./PRMarkdown";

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
	it("keeps web links and images usable regardless of scheme case", () => {
		const body = "[Guide](HTTPS://example.com/Guide?Page=One#Intro) ![Diagram](HtTp://example.com/Diagram.png)";
		render(<PRMarkdown body={body} />);

		expect(screen.getByRole("link", { name: "Guide" })).toHaveAttribute("href", "https://example.com/Guide?Page=One#Intro");
		fireEvent.click(screen.getByRole("button", { name: "Open image: Diagram" }));
		expect(screen.getByRole("img", { name: "Diagram" })).toHaveAttribute("src", "http://example.com/Diagram.png");
	});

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

	it.each([["descriptions", GitHubMarkdown], ["comments", PRMarkdown]])("removes anything that could run or send from %s", (_name, Markdown) => {
		const asset = "https://github.com/user-attachments/assets/1a";
		const { container } = render(<Markdown body={[
			"<script>alert(1)</script><style>* { display: none }</style>",
			"<iframe src=\"https://example.com\"></iframe><object data=\"https://example.com\"></object>",
			"<form action=\"https://example.com\"><input name=\"password\"><button>Send</button></form>",
			`<img src="${asset}" alt="Shot" onerror="alert(2)" style="position: fixed">`,
			`<video src="${asset}" onloadstart="alert(3)" poster="https://example.com/p.png" autoplay></video>`,
			"<video src=\"https://example.com/v.mp4\"></video>",
			"<a href=\"javascript:alert(4)\" onclick=\"alert(5)\">Link</a>",
		].join("\n\n")} />);
		expect(container.querySelector("script, style, iframe, object, form, [poster], [autoplay], [href^='javascript']")).toBeNull();
		expect([...container.querySelectorAll("*")].flatMap((element) => element.getAttributeNames()).filter((name) => name.startsWith("on"))).toEqual([]);
		expect(container.querySelector("img")?.style.position).toBe("");
		expect([...container.querySelectorAll("video")].map((video) => video.getAttribute("src"))).toEqual([asset]);
		expect(screen.getByRole("link", { name: "https://example.com/v.mp4" })).toBeInTheDocument();
	});

	it("loads nothing from another host by itself, also when an attachment cannot play", () => {
		const badge = "https://storage.googleapis.com/coderabbit_public_assets/review-in-progress-v2/loading-light.gif";
		const picture = `<picture><source srcset="https://example.com/a.gif"><source media="(prefers-color-scheme: dark)" srcset="https://example.com/b.gif"><img src="${badge}" srcset="https://example.com/c.gif 2x"><img src="https://example.com/d.gif" alt="far"></picture>`;
		const link = `<a href="https://github.com/user-attachments/assets/1a">Demo ${picture}</a>`;
		const { container } = render(<PRMarkdown body={[
			`<p>${link}</p>`, `<p><a href="https://github.com/user-attachments/assets/3c">Clip</a></p>`, `<table background="https://example.com/e.gif"><tr><td background="https://example.com/f.gif">${link}</td><td>${picture}</td></tr></table>`,
			`<div>${link}</div>`, `<details open><summary>${picture}</summary><blockquote>${link}</blockquote></details>`, `<video src="https://github.com/user-attachments/assets/2b">${picture}</video>`,
		].join("\n\n")} />);
		const videos = container.querySelectorAll("video");
		expect(videos).toHaveLength(2);
		videos.forEach((video) => fireEvent.error(video));
		expect(container.querySelector("video, source, picture, [srcset], [background], [poster], [style]")).toBeNull();
		expect(new Set([...container.querySelectorAll("[src]")].map((element) => element.getAttribute("src")))).toEqual(new Set([badge]));
		expect(screen.getByRole("link", { name: "Clip" })).toBeInTheDocument();
	});

	it("shows GitHub images in place and plays an attachment link alone in its paragraph or cell, as GitHub does", () => {
		const asset = "https://github.com/user-attachments/assets/";
		const { container } = render(<PRMarkdown body={`| Before | After |\n| --- | --- |\n| ![one](${asset}1) | <img src="${asset}2" alt="two" width="320"> |\n| [cell.mp4](${asset}3) | Base ${asset}4 |\n\n${asset}5\n\n[Recording](${asset}6)\n\n- [Item](${asset}7)\n\n[![Linked](${asset}10)](${asset}10)\n\n<picture><source media="(prefers-color-scheme: dark)" srcset="${asset}8 2x"><source media="(prefers-color-scheme: light)" srcset="${asset}8 2x"><img src="${asset}9" alt="nine"></picture>`} />);
		expect(screen.getByRole("img", { name: "one" })).toHaveAttribute("src", `${asset}1`);
		expect(screen.getByRole("img", { name: "two" })).toHaveAttribute("width", "320");
		expect(screen.getByRole("img", { name: "Linked" })).toHaveAttribute("src", `${asset}10`);
		expect(screen.getByRole("img", { name: "nine" })).toHaveAttribute("src", `${asset}9`);
		expect([...container.querySelectorAll("video")].map((video) => video.getAttribute("src"))).toEqual([`${asset}3`, `${asset}5`, `${asset}6`]);
		expect(screen.getByRole("link", { name: "Item" })).toHaveAttribute("href", `${asset}7`);
		fireEvent.error(container.querySelectorAll("video")[2]!);
		expect(screen.getByRole("link", { name: "Recording" })).toHaveAttribute("href", `${asset}6`);
	});

	it("pauses a video when the fold around it closes", () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
		const { container } = render(<PRMarkdown body={"<details open><summary>Demo</summary>\n\nhttps://github.com/user-attachments/assets/1a\n\n</details>"} />);
		const fold = container.querySelector("details")!;
		fold.open = false;
		fireEvent(fold, new Event("toggle"));
		expect(pause.mock.contexts).toContain(container.querySelector("video"));
		pause.mockRestore();
	});

	it("tries failed media again when its tab is shown again", () => {
		const asset = "https://github.com/user-attachments/assets/";
		const tab = (mode: "visible" | "hidden") => <Activity mode={mode}><PRMarkdown body={`![Shot](${asset}1)\n\n${asset}2`} /></Activity>;
		const { container, rerender } = render(tab("visible"));
		fireEvent.error(screen.getByRole("img", { name: "Shot" }));
		fireEvent.error(container.querySelector("video")!);
		expect(container.querySelector("img, video")).toBeNull();
		rerender(tab("hidden"));
		rerender(tab("visible"));
		expect(screen.getByRole("img", { name: "Shot" })).toHaveAttribute("src", `${asset}1`);
		expect(container.querySelector("video")).toHaveAttribute("src", `${asset}2`);
	});
});
