import type * as PageTree from "fumadocs-core/page-tree";
import type { ReactNode } from "react";

type Node = PageTree.Root["children"][number];

export type NavPage = { type: "page"; name: ReactNode; url: string; external?: boolean };
export type NavFolder = { type: "folder"; name: ReactNode; children: NavPage[] };
export type NavEntry = NavPage | NavFolder;
export type NavGroup = { title: string; entries: NavEntry[] };
export type TabId = "docs" | "guides" | "integrations";
export type NavTab = { id: TabId; url: string; groups: NavGroup[] };

// The header's tabs. Docs holds the manual, with each sidebar section as a
// labelled group of pages, and the reference pages as the last group. Guides
// opens one folder, grouped by its separators, and Integrations another.
const GUIDES_FOLDER = "/guides";
export const INTEGRATIONS_SECTION = "Integrations";
export const REFERENCE_SECTION = "Reference";

function pagesOf(node: Node, overview: string): NavPage[] {
  if (node.type === "page") return [{ type: "page", name: node.name, url: node.url, external: node.external }];
  if (node.type !== "folder") return [];
  const index: NavPage[] = node.index ? [{ type: "page", name: overview, url: node.index.url }] : [];
  return [...index, ...node.children.flatMap((child) => pagesOf(child, overview))];
}

function entryOf(node: Node, overview: string): NavEntry | null {
  if (node.type === "page") return { type: "page", name: node.name, url: node.url, external: node.external };
  if (node.type === "folder") return { type: "folder", name: node.name, children: pagesOf(node, overview) };
  return null;
}

/** A folder's pages, split into groups by its separators. The index page comes first, under the folder's own title. */
function groupsOf(folder: Node, overview: string): NavGroup[] {
  if (folder.type !== "folder") return [];
  const groups: NavGroup[] = [{ title: typeof folder.name === "string" ? folder.name : "", entries: [] }];
  if (folder.index) groups[0]!.entries.push({ type: "page", name: overview, url: folder.index.url });
  for (const child of folder.children) {
    if (child.type === "separator") groups.push({ title: typeof child.name === "string" ? child.name : "", entries: [] });
    else groups[groups.length - 1]!.entries.push(...pagesOf(child, overview));
  }
  return groups.filter((group) => group.entries.length > 0);
}

function folderUrl(node: Node): string | undefined {
  if (node.type !== "folder") return undefined;
  return node.index?.url ?? node.children.find((child) => child.type === "page")?.url;
}

/** Splits the manual's tree into the header's tabs and their sidebars. */
export function buildNav(tree: PageTree.Root, overview: string, homeUrl = "/"): NavTab[] {
  const sections: { name: string; nodes: Node[] }[] = [];
  for (const node of tree.children) {
    if (node.type === "separator") sections.push({ name: typeof node.name === "string" ? node.name : "", nodes: [] });
    else if (sections.length === 0) sections.push({ name: "", nodes: [node] });
    else sections[sections.length - 1].nodes.push(node);
  }

  const sectionGroups: NavGroup[] = [];
  const reference: NavEntry[] = [];
  const guides: NavGroup[] = [];
  const integrations: NavEntry[] = [];

  for (const section of sections) {
    if (section.name === INTEGRATIONS_SECTION) {
      for (const node of section.nodes) {
        if (node.type === "folder") {
          if (node.index) integrations.push({ type: "page", name: overview, url: node.index.url });
          for (const child of node.children) {
            const entry = entryOf(child, overview);
            if (entry) integrations.push(entry);
          }
        } else {
          const entry = entryOf(node, overview);
          if (entry) integrations.push(entry);
        }
      }
      continue;
    }
    if (section.name === REFERENCE_SECTION) {
      for (const node of section.nodes) {
        const entry = entryOf(node, overview);
        if (entry) reference.push(entry);
      }
      continue;
    }
    const pages: NavPage[] = [];
    for (const node of section.nodes) {
      if (node.type === "folder" && folderUrl(node)?.startsWith(GUIDES_FOLDER)) {
        guides.push(...groupsOf(node, overview));
        continue;
      }
      pages.push(...pagesOf(node, overview));
    }
    if (pages.length > 0) sectionGroups.push({ title: section.name, entries: pages });
  }

  const firstUrl = (entries: NavEntry[]) => {
    const first = entries[0];
    if (!first) return homeUrl;
    return first.type === "page" ? first.url : (first.children[0]?.url ?? homeUrl);
  };

  return [
    {
      id: "docs",
      url: homeUrl,
      groups: [
        ...sectionGroups,
        ...(reference.length > 0 ? [{ title: REFERENCE_SECTION, entries: reference }] : []),
      ],
    },
    { id: "guides", url: firstUrl(guides.flatMap((group) => group.entries)), groups: guides },
    { id: "integrations", url: firstUrl(integrations), groups: [{ title: INTEGRATIONS_SECTION, entries: integrations }] },
  ];
}

function samePath(a: string, b: string): boolean {
  const trim = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);
  return trim(a) === trim(b);
}

export function isActiveUrl(url: string, pathname: string): boolean {
  return samePath(url, pathname);
}

function entryHas(entry: NavEntry, pathname: string): boolean {
  return entry.type === "page" ? samePath(entry.url, pathname) : entry.children.some((page) => samePath(page.url, pathname));
}

/** The tab, group and category holding the page at `pathname`. */
export function locate(tabs: NavTab[], pathname: string) {
  for (const tab of tabs) {
    for (const group of tab.groups) {
      for (const entry of group.entries) {
        if (entryHas(entry, pathname)) {
          return { tab, group, category: entry.type === "folder" ? entry : undefined };
        }
      }
    }
  }
  return { tab: tabs[0], group: undefined, category: undefined };
}

/** The pages before and after `pathname`, in sidebar order across the tabs. */
export function pageNeighbours(tabs: NavTab[], pathname: string): { previous?: NavPage; next?: NavPage } {
  const pages: NavPage[] = [];
  for (const tab of tabs) {
    for (const group of tab.groups) {
      for (const entry of group.entries) {
        for (const page of entry.type === "folder" ? entry.children : [entry]) {
          if (!page.external && !pages.some((known) => known.url === page.url)) pages.push(page);
        }
      }
    }
  }
  const index = pages.findIndex((page) => isActiveUrl(page.url, pathname));
  return { previous: index > 0 ? pages[index - 1] : undefined, next: index >= 0 ? pages[index + 1] : undefined };
}

export { entryHas };
