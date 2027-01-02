import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { noPRDetails } from "../lib/pr-display";
import { PRDescriptionBody } from "./PRDescriptionBody";
import { TooltipProvider } from "./ui/tooltip";

const summary = (overrides: Partial<SessionPRSummary> = {}): SessionPRSummary => ({
  ...noPRDetails(),
  url: "https://api.github.com/repos/acme/repo/pulls/7",
  htmlUrl: "https://github.com/acme/repo/pull/7",
  number: 7,
  title: "Fix dashboard",
  state: "open",
  provider: "github",
  repo: "acme/repo",
  author: "ada",
  sourceBranch: "fix/dashboard",
  targetBranch: "main",
  headSha: "abc123",
  additions: 10,
  deletions: 3,
  changedFiles: 2,
  ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] },
  review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
  mergeability: { state: "mergeable", reasons: [], prUrl: "https://github.com/acme/repo/pull/7", conflictFiles: [] },
  updatedAt: "2026-10-22T00:00:00Z",
  ...overrides,
});

const loaded = (overrides: Partial<SessionPRSummary> = {}) => summary({ detailsObservedAt: "2026-10-22T00:00:00Z", ...overrides });

const renderDescription = (pr: SessionPRSummary) => render(<PRDescriptionBody pr={pr} />, { wrapper: TooltipProvider });

describe("PRDescriptionBody", () => {
  it("renders the body as markdown that never runs raw HTML", () => {
    const { container } = renderDescription(
      loaded({ description: "Fixes two bugs.\n\n## Fixes\n\n- the **checkpoint**\n\n<script>window.__pwned = true</script><img src=x onerror=\"window.__pwned = true\">" }),
    );
    expect(screen.getByRole("heading", { name: "Fixes" })).toBeInTheDocument();
    expect(screen.getByText("checkpoint")).toBeInTheDocument();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img[onerror]")).toBeNull();
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("plays a GitHub video attachment on its own line and leaves one inside a sentence as a link", () => {
    const asset = "https://github.com/user-attachments/assets/42f5a134-69e9-41f9-9166-331959f7879f";
    const { container } = renderDescription(loaded({ description: `Before:\n\n${asset}\n\nSee [the recording](${asset}).` }));
    expect(container.querySelector("video")?.getAttribute("src")).toBe(asset);
    expect(container.querySelectorAll("video")).toHaveLength(1);
    expect(screen.getByRole("link", { name: "the recording" })).toHaveAttribute("href", asset);
  });

  it("drops an opening heading that only repeats the Description title, and keeps the rest", () => {
    renderDescription(loaded({ description: "## Summary\n\nAdds the docs.\n\n## Testing\n\nBuild passes." }));
    expect(screen.queryByRole("heading", { name: "Summary" })).not.toBeInTheDocument();
    expect(screen.getByText("Adds the docs.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Testing" })).toBeInTheDocument();
  });

  it("keeps an opening heading that says something of its own", () => {
    renderDescription(loaded({ description: "## Breaking changes\n\nThe old flag is gone." }));
    expect(screen.getByRole("heading", { name: "Breaking changes" })).toBeInTheDocument();
    expect(screen.getByText("The old flag is gone.")).toBeInTheDocument();
  });

  it("renders inline HTML and leaves code spans alone", () => {
    const { container } = renderDescription(loaded({
      description: "Press <kbd>⌘K</kbd> to open <b>Search</b>.<!-- template hint -->\n\nUse `<div>` here.\n\n```\n<span>kept</span>\n```",
    }));
    expect(container.textContent).toContain("Press ⌘K to open Search.");
    expect(screen.getByText("⌘K").tagName).toBe("KBD");
    expect(container.textContent).not.toContain("<kbd>");
    expect(container.textContent).not.toContain("template hint");
    expect(screen.getByText("<div>").tagName).toBe("CODE");
    expect(container.textContent).toContain("<span>kept</span>");
  });

  const fenceThenImage = ["~~~html", "<span>kept</span>", "~~~", "", '<img alt="after" src="https://github.com/user-attachments/assets/after">'];
  it.each([
    ["LF", "an opening paragraph", "\n", ["Before the example.", "", ...fenceThenImage]],
    ["LF", "the fence first", "\n", fenceThenImage],
    ["CRLF", "an opening paragraph", "\r\n", ["Before the example.", "", ...fenceThenImage]],
    ["CRLF", "the fence first", "\r\n", fenceThenImage],
    ["CR", "an opening paragraph", "\r", ["Before the example.", "", ...fenceThenImage]],
    ["CR", "the fence first", "\r", fenceThenImage],
  ])("keeps a fenced example and the screenshot below it with %s line ends and %s", (_name, _layout, eol, lines) => {
    const { container } = renderDescription(loaded({ description: lines.join(eol) }));
    expect(container.querySelector("pre")?.textContent).toContain("<span>kept</span>");
    expect(screen.getByRole("button", { name: "Open image: after" })).toBeInTheDocument();
    expect(container.textContent).not.toContain("<img");
  });

  it("turns an image or video that cannot load into a link to it", () => {
    const image = "https://github.com/user-attachments/assets/1a";
    const video = "https://github.com/user-attachments/assets/2b";
    const { container } = renderDescription(loaded({ description: `![shot](${image})\n\n${video}` }));
    fireEvent.error(screen.getByRole("img", { name: "shot" }));
    fireEvent.error(container.querySelector("video")!);
    expect(screen.getByRole("link", { name: "shot" })).toHaveAttribute("href", image);
    expect(screen.getByRole("link", { name: video })).toHaveAttribute("href", video);
  });

  it("does not load an image from another host until it is opened", async () => {
    const { container } = renderDescription(loaded({ description: "![badge](https://example.com/badge.svg)" }));
    expect(container.querySelector("img")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Open image: badge" }));
    expect(screen.getByRole("img", { name: "badge" })).toHaveAttribute("src", "https://example.com/badge.svg");
  });

  it("keeps HTML tables and folded sections as they are on GitHub", () => {
    const { container } = renderDescription(loaded({
      description: "<table><tr><th>Before</th><th>After</th></tr><tr><td>one</td><td>two</td></tr></table>\n\n<details><summary>Logs</summary>\n\n- `line`\n\n</details>",
    }));
    expect(screen.getAllByRole("cell").map((cell) => cell.textContent)).toEqual(["one", "two"]);
    expect(container.querySelector("details > summary")?.textContent).toBe("Logs");
    expect(container.querySelector("details li code")?.textContent).toBe("line");
  });

  it("opens an image on this computer without the app's origin", async () => {
    renderDescription(loaded({ description: "![local](http://127.0.0.1:3001/api/v1/shot)" }));
    await userEvent.click(screen.getByRole("button", { name: "Open image: local" }));
    expect(within(screen.getByTestId("pr-image-gallery")).getByRole("img", { name: "local" })).not.toHaveAttribute("crossorigin");
  });

  it("shows images full size, each opening the gallery at itself", async () => {
    renderDescription(loaded({ description: "Text.\n\n![one](https://github.com/user-attachments/assets/1)\n\n![two](https://github.com/user-attachments/assets/2)" }));
    const pane = within(screen.getByTestId("pr-description"));
    await userEvent.click(pane.getByRole("button", { name: "Open image: two" }));
    expect(within(screen.getByTestId("pr-image-gallery")).getByText("2 of 2")).toBeInTheDocument();
    await userEvent.keyboard("{ArrowRight}");
    expect(within(screen.getByTestId("pr-image-gallery")).getByText("1 of 2")).toBeInTheDocument();
  });

  it("opens a linked image as the image alone, not the link too", async () => {
    renderDescription(loaded({ description: "Demo:\n\n[![demo](https://github.com/user-attachments/assets/demo)](https://example.com/video)" }));
    const pane = within(screen.getByTestId("pr-description"));
    expect(pane.getByRole("button", { name: "Open image: demo" }).closest("a")).toBeNull();
    await userEvent.click(pane.getByRole("button", { name: "Open image: demo" }));
    expect(screen.getByTestId("pr-image-gallery")).toBeInTheDocument();
  });

  it("keeps a body that is only a heading", () => {
    renderDescription(loaded({ description: "## Work in progress" }));
    expect(screen.getByRole("heading", { name: "Work in progress" })).toBeInTheDocument();
  });

  it("says so when details have not been observed yet, instead of claiming there are none", () => {
    renderDescription(summary());
    expect(screen.getByText("Details load on the next sync.")).toBeInTheDocument();
    expect(screen.queryByText("No description")).not.toBeInTheDocument();
    expect(document.querySelector("[data-ruto-scene]")).not.toBeInTheDocument();
  });

  it("does not promise details that only the local GitHub observer fetches", () => {
    renderDescription(summary({ provider: "gitlab" }));
    expect(screen.getByText("Not available for this pull request yet.")).toBeInTheDocument();
  });

  it("says when the body was cut short", () => {
    renderDescription(loaded({ description: "first\n\nsecond", descriptionTruncated: true }));
    expect(screen.getByText("The description is shortened.")).toBeInTheDocument();
  });

  it("says a PR has no description once details are loaded", () => {
    renderDescription(loaded());
    expect(screen.getByText("No description")).toBeInTheDocument();
    expect(document.querySelector('[data-ruto-scene="prDescription"]')).toBeInTheDocument();
  });
});
