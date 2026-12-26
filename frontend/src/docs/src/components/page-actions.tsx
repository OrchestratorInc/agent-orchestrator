"use client";

import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { AnchorProvider, TOCItem, type TableOfContents } from "fumadocs-core/toc";
import { Popover, PopoverContent, PopoverTrigger } from "fumadocs-ui/components/ui/popover";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { COMPANY } from "@/lib/constants";
import { docsIssueUrl } from "@/lib/docs-issue";
import { ThemeToggle, usePageNeighbours } from "./docs-shell";
import { ArrowUpRight, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, FileText, Search } from "./icons";

type ActionProps = { markdownPath: string; sourceUrl: string };

function markdownHref(markdownPath: string) {
  // The dev server serves the copies where the route builds them; the
  // export moves them to the site root.
  return process.env.NODE_ENV === "development" ? `/markdown${markdownPath}` : markdownPath;
}

function useCopyMarkdown(markdownPath: string) {
  const [copied, setCopied] = useState(false);
  const markdown = useRef<Promise<string> | null>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    const url = markdownHref(markdownPath);
    markdown.current ??= fetch(url).then((response) => {
      if (!response.ok) throw new Error(`${url}: ${response.status}`);
      return response.text();
    });
    const text = markdown.current;
    text.catch(() => {
      markdown.current = null;
    });
    // Handing the clipboard a pending item keeps the click's permission
    // while the Markdown loads, which Safari requires.
    if (typeof ClipboardItem !== "undefined") {
      const blob = text.then((value) => new Blob([value], { type: "text/plain" }));
      await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
    } else {
      await navigator.clipboard.writeText(await text);
    }
    setCopied(true);
  }

  return { copied, copy };
}

function useAssistants(markdownPath: string) {
  const { i18n } = useLingui();
  const markdownUrl = `${COMPANY.DOCS_URL}${markdownPath}`;
  const prompt = i18n._(msg`Read ${markdownUrl} and answer my questions about it.`);
  return {
    prompt,
    assistants: [
      { name: "Claude", href: (question = "") => `https://claude.ai/new?${new URLSearchParams({ q: question ? `${prompt}\n\n${question}` : prompt })}` },
      { name: "ChatGPT", href: (question = "") => `https://chatgpt.com/?${new URLSearchParams({ hints: "search", q: question ? `${prompt}\n\n${question}` : prompt })}` },
    ],
  };
}

/**
 * "Copy page", beside the title: one click copies the page as Markdown, and
 * the menu beside it opens the Markdown copy, asks an assistant about the
 * page, or opens its source.
 */
export function PageActions({ markdownPath, sourceUrl }: ActionProps) {
  const { i18n } = useLingui();
  const { copied, copy } = useCopyMarkdown(markdownPath);
  const { assistants } = useAssistants(markdownPath);
  return (
    <div className="docs-split not-prose">
      <button type="button" className="docs-split-main" onClick={() => void copy()}>
        {copied ? <Check /> : <Copy />}
        <span>{copied ? i18n._(msg({ message: "Copied", context: "page actions" })) : i18n._(msg({ message: "Copy page", context: "page actions" }))}</span>
      </button>
      <Popover>
        <PopoverTrigger className="docs-split-more" aria-label={i18n._(msg({ message: "More page actions", context: "page actions" }))}>
          <ChevronDown />
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={6} className="docs-menu w-auto min-w-56">
          <a href={markdownHref(markdownPath)} target="_blank" rel="noreferrer noopener" className="docs-menu-item">
            <FileText />
            {i18n._(msg({ message: "View as Markdown", context: "page actions" }))}
          </a>
          {assistants.map(({ name, href }) => (
            <a key={name} href={href()} target="_blank" rel="noreferrer noopener" className="docs-menu-item">
              <ArrowUpRight />
              {i18n._(msg`Open in ${name}`)}
            </a>
          ))}
          <div className="docs-menu-separator" />
          <a href={sourceUrl} target="_blank" rel="noreferrer noopener" className="docs-menu-item">
            <ArrowUpRight />
            {i18n._(msg`View on GitHub`)}
          </a>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** The right column: the page's sections. */
export function PageToc({ toc }: { toc: TableOfContents }) {
  const { i18n } = useLingui();
  const items = toc.filter((item) => item.depth <= 3);
  if (!items.length) return <aside className="docs-toc" />;

  return (
    <aside className="docs-toc">
      <AnchorProvider toc={items} single>
        <p className="docs-toc-title">{i18n._(msg({ message: "On this page", context: "table of contents" }))}</p>
        <ul className="docs-toc-list">
          {items.map((item) => (
            <li key={item.url} data-depth={item.depth}>
              <TOCItem href={item.url} className="docs-toc-link">
                {item.title}
              </TOCItem>
            </li>
          ))}
        </ul>
      </AnchorProvider>
    </aside>
  );
}

type ArticleFooterProps = { modified: string; title: string; pageUrl: string; sourceUrl: string };

/**
 * The end of an article: when it last changed, where to report a problem
 * or edit it, then the pages before and after it.
 */
export function ArticleFooter({ modified, title, pageUrl, sourceUrl }: ArticleFooterProps) {
  const { i18n } = useLingui();
  const { previous, next } = usePageNeighbours();
  const date = new Intl.DateTimeFormat(i18n.locale, { dateStyle: "long", timeZone: "UTC" }).format(new Date(modified));
  return (
    <footer className="docs-article-footer not-prose">
      <div className="docs-footer-meta">
        <span>{i18n._(msg({ message: `Last updated ${date}`, context: "article footer" }))}</span>
        <div className="docs-footer-actions">
          <a href={docsIssueUrl({ title, pageUrl })} target="_blank" rel="noreferrer noopener" className="docs-quiet-action">
            {i18n._(msg({ message: "Suggest a change", context: "article footer" }))}
            <ArrowUpRight />
          </a>
          <a href={sourceUrl.replace("/blob/", "/edit/")} target="_blank" rel="noreferrer noopener" className="docs-quiet-action">
            {i18n._(msg({ message: "Edit this page", context: "article footer" }))}
            <ArrowUpRight />
          </a>
        </div>
      </div>
      {(previous || next) && (
        <nav className="docs-pager" aria-label={i18n._(msg({ message: "More pages", context: "article footer" }))}>
          {previous ? (
            <Link href={previous.url} className="docs-pager-card">
              <span className="docs-pager-label">
                <ChevronLeft />
                {i18n._(msg({ message: "Previous", context: "article footer" }))}
              </span>
              <span className="docs-pager-title">{previous.name}</span>
            </Link>
          ) : (
            <span />
          )}
          {next && (
            <Link href={next.url} className="docs-pager-card" data-next="">
              <span className="docs-pager-label">
                {i18n._(msg({ message: "Next", context: "article footer" }))}
                <ChevronRight />
              </span>
              <span className="docs-pager-title">{next.name}</span>
            </Link>
          )}
        </nav>
      )}
    </footer>
  );
}

function PageStep({ page, label, children }: { page?: { url: string; name: ReactNode }; label: string; children: ReactNode }) {
  if (!page) {
    return (
      <span className="docs-dock-icon" aria-disabled="true">
        {children}
      </span>
    );
  }
  const name = typeof page.name === "string" ? `${label}: ${page.name}` : label;
  return (
    <Link href={page.url} className="docs-dock-icon" aria-label={name} title={name}>
      {children}
    </Link>
  );
}

/**
 * The bar pinned under the reading column: search, the theme, and the
 * pages before and after this one.
 */
export function BottomBar() {
  const { i18n } = useLingui();
  const { setOpenSearch, hotKey } = useSearchContext();
  const { previous, next } = usePageNeighbours();

  return (
    <div className="docs-dock-wrap">
      <div className="docs-dock">
        <button type="button" className="docs-dock-field" onClick={() => setOpenSearch(true)}>
          <Search className="docs-dock-search-icon" />
          <span className="min-w-0 flex-1 truncate text-start">{i18n._(msg({ message: "Search docs", context: "search" }))}</span>
          <kbd className="docs-kbd docs-dock-kbd">{hotKey.map((key, index) => <span key={index}>{key.display}</span>)}</kbd>
        </button>
        <span className="docs-dock-divider" aria-hidden="true" />
        <ThemeToggle className="docs-dock-icon" />
        <span className="docs-dock-divider" aria-hidden="true" />
        <PageStep page={previous} label={i18n._(msg({ message: "Previous page", context: "bottom bar" }))}>
          <ChevronLeft />
        </PageStep>
        <PageStep page={next} label={i18n._(msg({ message: "Next page", context: "bottom bar" }))}>
          <ChevronRight />
        </PageStep>
      </div>
    </div>
  );
}
