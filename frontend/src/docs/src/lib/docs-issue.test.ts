// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DOCS_ISSUE_TEMPLATE, docsIssueUrl } from "./docs-issue";

const ORIGIN = "https://docs.orchestrator.inc";

describe("docsIssueUrl", () => {
  it.each([
    ["a plain page", "Quickstart", `${ORIGIN}/quickstart/`],
    ["special characters", "Git & GitHub: #1 = 100% + more?", `${ORIGIN}/a+b/?x=1&title=other#part`],
    ["a translated page", "クイックスタート", `${ORIGIN}/ja/quickstart/`],
    ["a non-ASCII path", "Broken link /ja/設定/", `${ORIGIN}/ja/設定/`],
    ["an already encoded path", "Broken link /ja/%E8%A8%AD/", `${ORIGIN}/ja/%E8%A8%AD/`],
  ])("round-trips the title and page URL of %s", (_name, title, pageUrl) => {
    const url = new URL(docsIssueUrl({ title, pageUrl }));
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/OrchestratorInc/agent-orchestrator/issues/new");
    expect(url.hash).toBe("");
    expect([...url.searchParams]).toEqual([
      ["template", "docs.yml"],
      ["title", `Docs: ${title}`],
      ["page-url", pageUrl],
    ]);
  });

  it("fills a field that exists in the issue form", () => {
    const form = readFileSync(fileURLToPath(new URL(`../../../../../.github/ISSUE_TEMPLATE/${DOCS_ISSUE_TEMPLATE}`, import.meta.url)), "utf8");
    expect(form).toMatch(/- type: input\n\s+id: page-url\n/);
  });
});
