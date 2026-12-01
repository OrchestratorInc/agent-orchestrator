import { describe, expect, it } from "vitest";
import { parseCommitLog, sitePath } from "./last-modified";

describe("sitePath", () => {
  it("maps the current and the old site folder to the same path", () => {
    expect(sitePath("website/content/faq.mdx")).toBe("content/faq.mdx");
    expect(sitePath("frontend/src/docs/content/faq.mdx")).toBe("content/faq.mdx");
    expect(sitePath("frontend/src/renderer/App.tsx")).toBeUndefined();
  });
});

describe("parseCommitLog", () => {
  const log = [
    "",
    "2026-12-01T00:00:00Z\n\nR100\tfrontend/src/docs/content/faq.mdx\twebsite/content/faq.mdx\nR096\tfrontend/src/docs/content/cli.mdx\twebsite/content/cli.mdx\n",
    "2026-11-21T00:00:00Z\n\nM\tfrontend/src/docs/content/faq.mdx\n",
    "2026-10-01T00:00:00Z\n\nA\tfrontend/src/docs/content/faq.mdx\nA\tfrontend/src/docs/content/cli.mdx\n",
  ].join("\0");
  const dates = parseCommitLog(log);

  it("does not count a pure move as a change", () => {
    expect(dates.get("content/faq.mdx")).toEqual({
      published: new Date("2026-10-01T00:00:00Z"),
      modified: new Date("2026-11-21T00:00:00Z"),
    });
  });

  it("counts a move that also edits the file", () => {
    expect(dates.get("content/cli.mdx")).toEqual({
      published: new Date("2026-10-01T00:00:00Z"),
      modified: new Date("2026-12-01T00:00:00Z"),
    });
  });
});
