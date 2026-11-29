// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";
import { DESKTOP_DOWNLOADS, downloadUrl } from "./downloads";
import type { Nodes } from "mdast";
import { toString } from "mdast-util-to-string";
import { absoluteDocsUrl, JSX_TAG, PROCESSED_MARKDOWN, remarkExportLinks } from "./markdown-export";

const contentDir = fileURLToPath(new URL("../../content/", import.meta.url));

/** The English articles. Translations are not exported as Markdown. */
function articles(dir = contentDir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return articles(path);
    return /^[^.]+\.mdx$/.test(entry.name) ? [path] : [];
  });
}

/** An article's Markdown copy, made the way the docs build makes it. */
async function exported(source: string, path = join(contentDir, "page.mdx")): Promise<string> {
  const body = source.replace(/^---\n[\s\S]*?\n---\n/, "");
  const processor = unified()
    .use(remarkParse)
    .use(remarkMdx)
    .use(remarkGfm)
    .use(remarkExportLinks)
    .use(remarkLLMs, { ...PROCESSED_MARKDOWN, _data: true });
  const file = { value: body, path, data: {} as { markdown?: string } };
  await processor.run(processor.parse(body), file as never);
  return file.data.markdown ?? "";
}

/**
 * The text outside code in exported Markdown, one entry per text or HTML
 * node, and every link target. Code is left out, where a `<Tag>` is only an
 * example.
 */
function outsideCode(markdown: string): { text: string[]; urls: string[] } {
  const text: string[] = [];
  const urls: string[] = [];
  const visit = (node: Nodes) => {
    if (node.type === "code" || node.type === "inlineCode") return;
    if (node.type === "text" || node.type === "html") text.push(node.value);
    if ("url" in node) urls.push(node.url);
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(unified().use(remarkParse).use(remarkGfm).parse(markdown));
  return { text, urls };
}

/** A heading's id on the site: its text in lower case, without punctuation, with spaces as hyphens. */
function headingId(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-");
}

/** The site path of an article file, e.g. `/guides/cloud` or `/`. */
function articlePath(path: string): string {
  return `/${relative(contentDir, path).replace(/\.mdx$/, "").replace(/(^|\/)index$/, "")}`.replace(/\/$/, "") || "/";
}

describe("Markdown export", () => {
  it.each(articles().map((path) => [relative(contentDir, path), path]))("%s has no JSX tags", async (_name, path) => {
    const { text } = outsideCode(await exported(readFileSync(path, "utf8"), path));
    expect(text.filter((value) => JSX_TAG.test(value))).toEqual([]);
  });

  it.each(articles().map((path) => [relative(contentDir, path), path]))("%s has no HTML tags", async (_name, path) => {
    const { text } = outsideCode(await exported(readFileSync(path, "utf8"), path));
    expect(text.filter((value) => /<\/?[a-z][a-z0-9-]*(\s[^>]*)?\/?>/.test(value))).toEqual([]);
  });

  it.each(articles().map((path) => [relative(contentDir, path), path]))("%s has no site-relative links", async (_name, path) => {
    const { urls } = outsideCode(await exported(readFileSync(path, "utf8"), path));
    expect(urls.filter((url) => url.startsWith("/") || url.startsWith("#"))).toEqual([]);
  });

  it("writes cards as a list of absolute links", async () => {
    const markdown = await exported(
      '<Cards>\n  <Card title="Quickstart" description="Run one worker." href="/quickstart" />\n</Cards>\n',
    );
    expect(markdown.trim()).toBe("- [Quickstart](https://docs.orchestrator.inc/quickstart.md): Run one worker.");
  });

  it("writes steps as a numbered list and callouts as quotes", async () => {
    const markdown = await exported(
      '<Steps>\n  <Step>\n    Install.\n  </Step>\n  <Step>\n    Run.\n  </Step>\n</Steps>\n\n<Callout title="Note">\n  Read [this](/faq#cost).\n</Callout>\n',
    );
    expect(markdown).toContain("1. Install.");
    expect(markdown).toContain("2. Run.");
    expect(markdown).toContain("> **Note**");
    expect(markdown).toContain("> Read [this](https://docs.orchestrator.inc/faq.md#cost).");
  });

  it("keeps content placed between cards", async () => {
    const markdown = await exported('<Cards>\n  <Card title="A" href="/a" />\n\n  Some note.\n</Cards>\n');
    expect(markdown).toContain("[A](https://docs.orchestrator.inc/a.md)");
    expect(markdown).toContain("Some note.");
  });

  it("drops heading anchors and unwraps HTML", async () => {
    const markdown = await exported(
      '<span id="old-id" />\n## Title\n\n<details>\n<summary>\n\t<span className="note"><code>ao</code> is frozen.</span>\n</summary>\n\nBody.\n</details>\n',
    );
    expect(markdown).toBe("## Title\n\n`ao` is frozen.\n\nBody.\n");
  });

  it("keeps inline content next to blocks in one paragraph", async () => {
    const markdown = await exported("<div>\nSee <code>ao</code> here.\n\n- item\n</div>\n");
    expect(markdown).toBe("See `ao` here.\n\n- item\n");
  });

  it("writes the downloads as a list of direct links, one per platform", async () => {
    const markdown = await exported("Start here.\n\n<InstallDownloads />\n\nThen open the app.\n");
    for (const { assets } of DESKTOP_DOWNLOADS) {
      for (const [, asset] of assets) expect(markdown).toContain(`(${downloadUrl(asset)})`);
    }
    expect(markdown).toContain(
      "- macOS Apple silicon: [Disk image](https://github.com/OrchestratorInc/agent-orchestrator/releases/latest/download/Orchestrator-darwin-arm64.dmg)",
    );
    expect(markdown.startsWith("Start here.\n\nDownload the latest Orchestrator desktop release:\n\n")).toBe(true);
    expect(markdown.endsWith("\n\nThen open the app.\n")).toBe(true);
    expect(markdown.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(DESKTOP_DOWNLOADS.length);
  });

  it("writes every card as an absolute link to the Markdown copy", async () => {
    const markdown = await exported(
      [
        "<Cards>",
        '  <Card title="Remote" href="/configuration/remote-access#pairing" description="Pair a phone." />',
        "",
        '  <Card',
        '    title="Home"',
        '    href="/"',
        "  />",
        "</Cards>",
        "",
      ].join("\n"),
    );
    expect(markdown).toBe(
      "- [Remote](https://docs.orchestrator.inc/configuration/remote-access.md#pairing): Pair a phone.\n- [Home](https://docs.orchestrator.inc/index.md)\n",
    );
  });

  it("spells out platform support and its note", async () => {
    const markdown = await exported('<PlatformSupport macos="full" linux="partial" windows="none" note={<>Agents vary.</>} />\n');
    expect(markdown).toBe("Platform support:\n\n- macOS: Supported\n- Linux: Limited\n- Windows: Not supported\n\nAgents vary.\n");
  });

  it("leaves components inside code blocks alone", async () => {
    const source = '```mdx\n<InstallDownloads />\n<Card title="x" href="/x" />\n```\n\n- ```mdx\n  <InstallDownloads />\n  ```\n';
    expect(await exported(source)).toBe(source);
  });

  it("points section links at the article's Markdown copy, but not inside code", async () => {
    const markdown = await exported("See [setup](#setup) or `[setup](#setup)`.\n\n```md\n[setup](#setup)\n```\n", join(contentDir, "guides/cloud.mdx"));
    expect(markdown).toBe("See [setup](https://docs.orchestrator.inc/guides/cloud.md#setup) or `[setup](#setup)`.\n\n```md\n[setup](#setup)\n```\n");
  });

  it("finds the article from a Windows path, and leaves links alone outside content/", async () => {
    const windows = await exported("See [setup](#setup).\n", "C:\\repo\\frontend\\src\\docs\\content\\guides\\cloud.mdx");
    expect(windows).toBe("See [setup](https://docs.orchestrator.inc/guides/cloud.md#setup).\n");
    expect(await exported("See [setup](#setup).\n", "/tmp/notes.mdx")).toBe("See [setup](#setup).\n");
  });

  it("does not flag a tag inside a code span that holds a backtick", () => {
    expect(outsideCode("``<Card /> `tick``\n").text.filter((value) => JSX_TAG.test(value))).toEqual([]);
  });

  it("links only to headings that exist, not to old heading ids kept as anchors", () => {
    const parse = (path: string) => unified().use(remarkParse).use(remarkMdx).use(remarkGfm).parse(readFileSync(path, "utf8").replace(/^---\n[\s\S]*?\n---\n/, ""));
    const headings = new Map<string, Set<string>>();
    const links: [from: string, href: string][] = [];
    for (const path of articles()) {
      const ids = new Set<string>();
      const visit = (node: Nodes) => {
        if (node.type === "heading") ids.add(headingId(toString(node)));
        if (node.type === "link") links.push([articlePath(path), node.url]);
        if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") {
          for (const attr of node.attributes) {
            if (attr.type === "mdxJsxAttribute" && attr.name === "href" && typeof attr.value === "string") links.push([articlePath(path), attr.value]);
          }
        }
        if ("children" in node) for (const child of node.children) visit(child as Nodes);
      };
      visit(parse(path));
      headings.set(articlePath(path), ids);
    }
    const broken = links.filter(([from, href]) => {
      const match = /^(\/[^#]*)?#(.+)$/.exec(href);
      if (!match) return false;
      const target = match[1] ? match[1].replace(/\/$/, "") || "/" : from;
      return headings.has(target) && !headings.get(target)!.has(match[2]!);
    });
    expect(broken).toEqual([]);
  });

  it("keeps external links and fragments", () => {
    expect(absoluteDocsUrl("https://orchestrator.inc/compare/")).toBe("https://orchestrator.inc/compare/");
    expect(absoluteDocsUrl("#configuration-fields")).toBe("#configuration-fields");
    expect(absoluteDocsUrl("/")).toBe("https://docs.orchestrator.inc/index.md");
    expect(absoluteDocsUrl("/guides/cloud/#setup")).toBe("https://docs.orchestrator.inc/guides/cloud.md#setup");
    expect(absoluteDocsUrl("/llms-full.txt")).toBe("https://docs.orchestrator.inc/llms-full.txt");
    expect(absoluteDocsUrl("/search?q=ci")).toBe("https://docs.orchestrator.inc/search?q=ci");
  });
});
