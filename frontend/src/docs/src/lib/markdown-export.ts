import type { BlockContent, DefinitionContent, ListItem, Nodes, Paragraph, Parents, PhrasingContent, Root, RootContent } from "mdast";
import type { MdxJsxAttribute, MdxJsxExpressionAttribute, MdxJsxFlowElement, MdxJsxTextElement } from "mdast-util-mdx";
import type { Info, State } from "mdast-util-to-markdown";
import { toString } from "mdast-util-to-string";
import { COMPANY } from "./constants";
import { DESKTOP_DOWNLOADS, downloadUrl } from "./downloads";
import { STATUS_LABEL, type PlatformStatus } from "./platform-status";

// The Markdown copies of the docs (llms.txt, llms-full.txt and each `.md`
// page) are read by tools that do not run MDX, so every JSX element is
// written out as plain Markdown (or dropped when it only holds layout) and
// site links as absolute URLs.

type JsxElement = MdxJsxFlowElement | MdxJsxTextElement;
type Block = BlockContent | DefinitionContent;

/** Matches a JSX-looking tag such as `<Card` or `<Steps>`. Exported Markdown must not contain one outside code. */
export const JSX_TAG = /<[A-Z][A-Za-z]*[\s/>]/;

/**
 * An absolute URL for a site link such as `/quickstart#install`. Article
 * links point at the article's Markdown copy (`/quickstart.md#install`), so a
 * reader of the copies can keep following them; files such as `/llms.txt` and
 * links with a query keep their path. Other links are returned unchanged.
 */
export function absoluteDocsUrl(href: string): string {
  if (!href.startsWith("/") || href.startsWith("//")) return href;
  const [, path = "", rest = ""] = href.match(/^([^?#]*)(.*)$/) ?? [];
  if (rest.startsWith("?") || /\.[A-Za-z0-9]+$/.test(path)) return `${COMPANY.DOCS_URL}${path}${rest}`;
  const trimmed = path.replace(/\/+$/, "");
  return `${COMPANY.DOCS_URL}${trimmed || "/index"}.md${rest}`;
}

function attribute(node: JsxElement, name: string): string | undefined {
  const found = node.attributes.find(
    (attr: MdxJsxAttribute | MdxJsxExpressionAttribute): attr is MdxJsxAttribute =>
      attr.type === "mdxJsxAttribute" && attr.name === name,
  );
  if (!found || found.value == null) return undefined;
  if (typeof found.value === "string") return found.value;
  // An expression such as `note={<>Some text</>}`: keep its text.
  return found.value.value.replace(/<\/?>/g, "").trim() || undefined;
}

function text(value: string): PhrasingContent {
  return { type: "text", value };
}

function strong(value: string): PhrasingContent {
  return { type: "strong", children: [text(value)] };
}

const PHRASING = new Set<string>([
  "text",
  "inlineCode",
  "emphasis",
  "strong",
  "delete",
  "link",
  "linkReference",
  "image",
  "imageReference",
  "break",
  "footnoteReference",
  "mdxJsxTextElement",
  "mdxTextExpression",
]);

/** The element's children as blocks, wrapping each run of inline content in a paragraph. */
function blocks(node: JsxElement): Block[] {
  const result: Block[] = [];
  let run: Paragraph | undefined;
  for (const child of node.children as RootContent[]) {
    if (!PHRASING.has(child.type)) {
      result.push(child as Block);
      run = undefined;
    } else if (run) {
      run.children.push(child as PhrasingContent);
    } else {
      run = { type: "paragraph", children: [child as PhrasingContent] };
      result.push(run);
    }
  }
  return result;
}

function listItem(children: Block[]): ListItem {
  return { type: "listItem", spread: false, children };
}

function card(node: JsxElement): ListItem {
  const title = attribute(node, "title") ?? "";
  const href = attribute(node, "href");
  const description = attribute(node, "description");
  const line: PhrasingContent[] = [href ? { type: "link", url: absoluteDocsUrl(href), children: [text(title)] } : strong(title)];
  if (description) line.push(text(`: ${description}`));
  const rest = description ? [] : blocks(node);
  return listItem([{ type: "paragraph", children: line }, ...rest]);
}

function isElement(node: RootContent, name: string): node is MdxJsxFlowElement {
  return node.type === "mdxJsxFlowElement" && node.name === name;
}

/**
 * A list of the element's `name` children, made by `item`. Any other content
 * between them is kept after the list.
 */
function listOf(node: JsxElement, name: string, ordered: boolean, item: (child: JsxElement) => ListItem): RootContent[] {
  const children = node.children as RootContent[];
  const items = children.filter((child) => isElement(child, name)).map(item);
  const rest = children.filter((child) => !isElement(child, name));
  return [{ type: "list", ordered, spread: ordered, children: items }, ...rest];
}

function bulletList(items: PhrasingContent[][]): RootContent {
  return { type: "list", ordered: false, spread: false, children: items.map((line) => listItem([{ type: "paragraph", children: line }])) };
}

/** `<InstallDownloads />`: a list of direct release download links. */
function downloads(): RootContent[] {
  return [
    { type: "paragraph", children: [text("Download the latest Orchestrator desktop release:")] },
    bulletList(
      DESKTOP_DOWNLOADS.map(({ platform, assets }) => [
        text(`${platform}: `),
        ...assets.flatMap(([label, asset], index): PhrasingContent[] => [
          ...(index > 0 ? [text(" · ")] : []),
          { type: "link", url: downloadUrl(asset), children: [text(label)] },
        ]),
      ]),
    ),
  ];
}

/** `<PlatformSupport />`: each platform's status, then its note. */
function platformSupport(node: JsxElement): RootContent[] {
  const status = (name: string) => STATUS_LABEL[(attribute(node, name) as PlatformStatus | undefined) ?? "full"] ?? STATUS_LABEL.full;
  const note = attribute(node, "note");
  return [
    { type: "paragraph", children: [text("Platform support:")] },
    bulletList([
      [text(`macOS: ${status("macos")}`)],
      [text(`Linux: ${status("linux")}`)],
      [text(`Windows: ${status("windows")}`)],
    ]),
    ...(note ? [{ type: "paragraph" as const, children: [text(note)] }] : []),
  ];
}

/** The plain Markdown that stands in for a docs component. */
function replacement(node: JsxElement): RootContent[] {
  switch (node.name) {
    case "Cards":
      return listOf(node, "Card", false, card);
    case "Card":
      return [{ type: "list", ordered: false, spread: false, children: [card(node)] }];
    case "Steps":
      return listOf(node, "Step", true, (step) => ({ ...listItem(blocks(step)), spread: true }));
    case "Accordion": {
      const title = attribute(node, "title");
      return [...(title ? [{ type: "paragraph" as const, children: [strong(title)] }] : []), ...blocks(node)];
    }
    case "Callout": {
      const title = attribute(node, "title");
      const heading: Block[] = title ? [{ type: "paragraph", children: [strong(title)] }] : [];
      return [{ type: "blockquote", children: [...heading, ...blocks(node)] }];
    }
    case "Tab": {
      const value = attribute(node, "value") ?? attribute(node, "title");
      return [...(value ? [{ type: "paragraph" as const, children: [strong(value)] }] : []), ...blocks(node)];
    }
    case "InstallDownloads":
      return downloads();
    case "PlatformSupport":
      return platformSupport(node);
    case "PluginCard": {
      const name = attribute(node, "name") ?? "";
      const href = attribute(node, "href");
      const description = attribute(node, "description");
      const line: PhrasingContent[] = [href ? { type: "link", url: absoluteDocsUrl(href), children: [text(name)] } : strong(name)];
      if (description) line.push(text(`: ${description}`));
      return [{ type: "list", ordered: false, spread: false, children: [listItem([{ type: "paragraph", children: line }])] }];
    }
    case "code":
      return [{ type: "inlineCode", value: toString(node) }];
    default:
      // Layout-only wrappers such as `Accordions`, `Tabs`, `PluginGrid`, and
      // HTML such as `<details>` or a heading anchor `<span id="…" />`.
      return node.type === "mdxJsxTextElement" ? node.children : blocks(node);
  }
}

/** The tree with every JSX element replaced by plain Markdown and site links made absolute. */
function plain(nodes: RootContent[]): RootContent[] {
  return nodes.flatMap((node): RootContent[] => {
    if (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") return plain(replacement(node));
    const copy = { ...node };
    if ("url" in copy) copy.url = copy.data?.exportUrl ?? absoluteDocsUrl(copy.url);
    if ("children" in copy) (copy as Parents).children = plain(copy.children as RootContent[]) as Parents["children"];
    return [copy as RootContent];
  });
}

declare module "mdast" {
  interface Data {
    /** Where a link points in the Markdown copy, set by `remarkExportLinks`. */
    exportUrl?: string;
  }
}

/**
 * A remark plugin that gives each link to a section of the same article
 * (`#id`) the absolute URL its Markdown copy uses, as `data.exportUrl`. The
 * site keeps the relative link; only the export reads it.
 */
export function remarkExportLinks() {
  return (tree: Root, file: { path?: string }) => {
    // Windows paths use backslashes.
    const path = file.path?.replaceAll("\\", "/") ?? "";
    const at = path.lastIndexOf("/content/");
    if (at === -1) return;
    const article = path.slice(at + "/content/".length);
    const page = absoluteDocsUrl(`/${article.replace(/\.mdx$/, "").replace(/(^|\/)index$/, "")}`);
    const visit = (node: Nodes) => {
      if ((node.type === "link" || node.type === "definition") && node.url.startsWith("#")) {
        node.data = { ...node.data, exportUrl: `${page}${node.url}` };
      }
      if ("children" in node) for (const child of node.children) visit(child);
    };
    visit(tree);
  };
}

/** The options of the processed Markdown, set in `source.config.ts` and used by the tests. */
export const PROCESSED_MARKDOWN = { headingIds: false, bullet: "-" as const, stringify: stringifyForExport };

/**
 * The `stringify` hook of the processed Markdown: writes the whole article
 * from its plain-Markdown tree. Its nodes are then left to the default
 * stringifier.
 */
export function stringifyForExport(node: Nodes, _parent: Parents | undefined, state: State, info: Info): string | undefined {
  if (node.type === "root") return state.containerFlow({ ...node, children: plain(node.children) }, info);
}
