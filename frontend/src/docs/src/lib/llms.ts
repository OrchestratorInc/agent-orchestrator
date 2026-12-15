import { DEFAULT_LOCALE, LOCALE_LABELS, type SupportedLocale } from "@/i18n/locales";
import { localePath } from "@/i18n/paths";
import { COMPANY } from "./constants";
import { expandComponents } from "./markdown-components";
import { source } from "./source";
import { articlePath, translatedLocales } from "./translations";

type Page = NonNullable<ReturnType<typeof source.getPage>>;
type Node = ReturnType<typeof source.getPageTree>["children"][number];

/** A short summary of the product, at the top of llms.txt. */
export const PRODUCT_SUMMARY =
  "Orchestrator, also known as Agent Orchestrator or AO, is a desktop app for supervising AI coding agents. It gives each worker an isolated workspace, keeps its conversation or terminal available, and connects Git work to pull requests, CI, reviews, and merge conflicts.";

/** The page coding agents follow to install and drive Orchestrator; linked near the top of llms.txt. */
export const AGENT_SETUP_SLUG = "agent-setup";

/**
 * The Markdown copy of an article, e.g. `/quickstart.md`, or `/ja/quickstart.md`
 * for its Japanese translation. The home page is `/index.md`.
 */
export function markdownPath(slugs: string[], locale: SupportedLocale = DEFAULT_LOCALE): string {
  const path = `/${slugs.length ? slugs.join("/") : "index"}.md`;
  return locale === DEFAULT_LOCALE ? path : `/${locale}${path}`;
}

/** Where the article's source file lives in the repository. */
export function sourceUrl(page: Page): string {
  return `${COMPANY.GITHUB_URL}/blob/main/frontend/src/docs/content/${page.path}`;
}

/** The article as Markdown, headed by its title, URL and description. */
export async function pageMarkdown(page: Page, locale: SupportedLocale = DEFAULT_LOCALE): Promise<string> {
  const header = [`# ${page.data.title}`, "", `URL: ${COMPANY.DOCS_URL}${localePath(articlePath(page.slugs), locale)}`];
  if (page.data.description) header.push("", `> ${page.data.description}`);
  const body = expandComponents((await page.data.getText("processed")).trim());
  return `${header.join("\n")}\n\n${body}\n`;
}

function link(title: string, href: string): string {
  return `[${title.replace(/([[\]])/g, "\\$1")}](${href})`;
}

function listItem(page: Page, locale: SupportedLocale = DEFAULT_LOCALE): string {
  const text = page.data.description ?? "";
  const item = `- ${link(page.data.title, `${COMPANY.DOCS_URL}${markdownPath(page.slugs, locale)}`)}`;
  return text ? `${item}: ${text}` : item;
}

/** The pages under a sidebar node, in sidebar order, folder index pages first. */
function nodePages(node: Node): Page[] {
  if (node.type === "separator") return [];
  if (node.type === "page") {
    const page = source.getNodePage(node, DEFAULT_LOCALE);
    return page ? [page] : [];
  }
  return [...(node.index ? nodePages(node.index) : []), ...node.children.flatMap(nodePages)];
}

/** Every English article grouped by sidebar section. Articles left out of the sidebar come last. */
function sections(): { title: string; pages: Page[] }[] {
  const result: { title: string; pages: Page[] }[] = [];
  for (const node of source.getPageTree(DEFAULT_LOCALE).children) {
    if (node.type === "separator") {
      result.push({ title: typeof node.name === "string" ? node.name : "", pages: [] });
      continue;
    }
    if (!result.length) result.push({ title: "Docs", pages: [] });
    result[result.length - 1]!.pages.push(...nodePages(node));
  }
  const listed = new Set(result.flatMap((section) => section.pages.map((page) => page.url)));
  result.push({ title: "Other pages", pages: source.getPages(DEFAULT_LOCALE).filter((page) => !listed.has(page.url)) });
  return result;
}

/**
 * The index of the English docs: a summary, then every article grouped by
 * sidebar section, each linking to its Markdown copy.
 */
export function llmsIndex(): string {
  const out = ["# Orchestrator.inc Docs", "", `> ${PRODUCT_SUMMARY}`, ""];
  out.push(
    `Each link below is the Markdown version of a page. ${link("llms-full.txt", `${COMPANY.DOCS_URL}/llms-full.txt`)} has every page in one file.`,
    "",
    `If you are a coding agent asked to install or set up Orchestrator, follow ${link("Use Orchestrator from your coding agent", `${COMPANY.DOCS_URL}${markdownPath([AGENT_SETUP_SLUG])}`)}.`,
  );
  for (const section of sections()) {
    if (!section.pages.length) continue;
    out.push("", `## ${section.title}`, "", ...section.pages.map((page) => listItem(page)));
  }
  const locales = translatedLocales();
  if (locales.length) {
    out.push("", "## Translations", "", "Some pages are also translated. Each link is the Markdown version of the translated page.");
    const english = sections().flatMap((section) => section.pages);
    for (const locale of locales) {
      // In English sidebar order, like the sections above.
      const pages = english.flatMap((page) => source.getPage(page.slugs, locale) ?? []);
      out.push("", `### ${LOCALE_LABELS[locale]} (${locale})`, "", ...pages.map((page) => listItem(page, locale)));
    }
  }
  return `${out.join("\n")}\n`;
}

/** Every English article's Markdown in one file, in sidebar order. */
export async function llmsFull(): Promise<string> {
  const pages = sections().flatMap((section) => section.pages);
  const texts = await Promise.all(pages.map((page) => pageMarkdown(page)));
  return texts.join("\n---\n\n");
}
