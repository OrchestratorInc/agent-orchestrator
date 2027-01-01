import { readFileSync } from "node:fs";
import { join } from "node:path";
import type * as PageTree from "fumadocs-core/page-tree";
import { describe, expect, it } from "vitest";
import { buildNav, INTEGRATIONS_SECTION, locate, pageNeighbours, REFERENCE_SECTION } from "./nav";

const page = (name: string, url: string) => ({ type: "page" as const, name, url });
const separator = (name: string) => ({ type: "separator" as const, name });

const tree = {
  name: "Docs",
  children: [
    separator("Getting started"),
    page("Introduction", "/"),
    page("Installation", "/installation"),
    separator("Using Orchestrator"),
    page("Dashboard", "/dashboard"),
    { type: "folder", name: "Guides", index: page("Guides", "/guides"), children: [separator("Review and CI"), page("Review loop", "/guides/review-loop")] },
    separator(INTEGRATIONS_SECTION),
    { type: "folder", name: "Plugins", index: page("Plugins", "/plugins"), children: [page("Codex", "/plugins/agents/codex")] },
    separator(REFERENCE_SECTION),
    page("CLI", "/cli"),
  ],
} as unknown as PageTree.Root;

describe("buildNav", () => {
  const tabs = buildNav(tree, "Overview", "/ja/");

  it("splits the manual into Docs, Guides and Integrations", () => {
    expect(tabs.map((tab) => [tab.id, tab.url])).toEqual([
      ["docs", "/ja/"],
      ["guides", "/guides"],
      ["integrations", "/plugins"],
    ]);
    expect(tabs[0]!.groups.map((group) => group.title)).toEqual(["Getting started", "Using Orchestrator", REFERENCE_SECTION]);
    expect(tabs[1]!.groups.map((group) => [group.title, group.entries.map((entry) => entry.type === "page" && entry.url)])).toEqual([
      ["Guides", ["/guides"]],
      ["Review and CI", ["/guides/review-loop"]],
    ]);
  });

  it("finds the tab and group of a page", () => {
    expect(locate(tabs, "/guides/review-loop/").tab.id).toBe("guides");
    expect(locate(tabs, "/cli").group?.title).toBe(REFERENCE_SECTION);
    expect(locate(tabs, "/missing").tab.id).toBe("docs");
  });

  it("walks pages in sidebar order across tabs", () => {
    const { previous, next } = pageNeighbours(tabs, "/cli");
    expect(previous?.url).toBe("/dashboard");
    expect(next?.url).toBe("/guides");
    expect(pageNeighbours(tabs, "/").previous).toBeUndefined();
  });
});

describe("content/meta.json", () => {
  it("keeps the separators the header tabs are built from", () => {
    const meta = JSON.parse(readFileSync(join(process.cwd(), "content/meta.json"), "utf8")) as { pages: string[] };
    expect(meta.pages).toContain(`---${INTEGRATIONS_SECTION}---`);
    expect(meta.pages).toContain(`---${REFERENCE_SECTION}---`);
  });
});
