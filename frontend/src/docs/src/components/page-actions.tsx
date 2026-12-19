"use client";

import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { AnchorProvider, TOCItem, type TableOfContents } from "fumadocs-core/toc";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import Link from "next/link";
import { type CSSProperties, type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { COMPANY } from "@/lib/constants";
import { ThemeToggle, usePageNeighbours } from "./docs-shell";
import { ArrowUp, ArrowUpRight, Check, ChevronLeft, ChevronRight, Copy, FileText, Search } from "./icons";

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

function CopyForLlm({ markdownPath }: { markdownPath: string }) {
  const { i18n } = useLingui();
  const { copied, copy } = useCopyMarkdown(markdownPath);
  return (
    <button type="button" className="docs-quiet-action" onClick={() => void copy()}>
      {copied ? <Check /> : <Copy />}
      {copied ? i18n._(msg({ message: "Copied", context: "page actions" })) : i18n._(msg({ message: "Copy for LLM", context: "page actions" }))}
    </button>
  );
}

function ViewMarkdown({ markdownPath }: { markdownPath: string }) {
  const { i18n } = useLingui();
  return (
    <a href={markdownHref(markdownPath)} target="_blank" rel="noreferrer noopener" className="docs-quiet-action">
      <FileText />
      {i18n._(msg({ message: "View as Markdown", context: "page actions" }))}
    </a>
  );
}

/** "Copy for LLM · View as Markdown" under the title of a page without a contents column. */
export function TitleActions({ markdownPath }: ActionProps) {
  return (
    <div className="docs-title-actions not-prose">
      <CopyForLlm markdownPath={markdownPath} />
      <span aria-hidden="true" className="docs-dot">·</span>
      <ViewMarkdown markdownPath={markdownPath} />
    </div>
  );
}

/** The right column: the page's sections, then the page's actions. */
export function PageToc({ toc, markdownPath, sourceUrl }: ActionProps & { toc: TableOfContents }) {
  const { i18n } = useLingui();
  const { assistants } = useAssistants(markdownPath);
  const items = toc.filter((item) => item.depth <= 3);

  return (
    <aside className="docs-toc">
      {items.length > 0 && (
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
          <div className="docs-toc-rule" />
        </AnchorProvider>
      )}
      <div className="flex flex-col items-start gap-2.5">
        <CopyForLlm markdownPath={markdownPath} />
        <ViewMarkdown markdownPath={markdownPath} />
        {assistants.map(({ name, href }) => (
          <a key={name} href={href()} target="_blank" rel="noreferrer noopener" className="docs-quiet-action">
            <ArrowUpRight />
            {i18n._(msg`Open in ${name}`)}
          </a>
        ))}
        <a href={sourceUrl} target="_blank" rel="noreferrer noopener" className="docs-quiet-action">
          <ArrowUpRight />
          {i18n._(msg`View on GitHub`)}
        </a>
      </div>
    </aside>
  );
}

/**
 * The floating question box. It opens the question in Claude, with this
 * page's Markdown copy as the context.
 */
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
 * The bar pinned under the reading column: search, a question for Claude
 * about this page, the theme, and the pages before and after this one.
 */
export function AskDock({ markdownPath }: { markdownPath: string }) {
  const { i18n } = useLingui();
  const { assistants } = useAssistants(markdownPath);
  const { setOpenSearch, hotKey } = useSearchContext();
  const { previous, next } = usePageNeighbours();
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const claude = assistants[0];
  const askLabel = i18n._(msg({ message: "Ask about this page", context: "ask box" }));

  useEffect(() => {
    if (asking) input.current?.focus();
  }, [asking]);

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text) return;
    window.open(claude.href(text), "_blank", "noopener,noreferrer");
    setQuestion("");
    setAsking(false);
  }

  return (
    <div className="docs-dock-wrap">
      <div className="docs-dock">
        {asking ? (
          <form className="docs-dock-field" onSubmit={submit}>
            <input
              ref={input}
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setAsking(false);
              }}
              placeholder={askLabel}
              aria-label={askLabel}
              className="docs-dock-input"
            />
            <button type="submit" className="docs-dock-send" disabled={!question.trim()} aria-label={i18n._(msg`Open in ${claude.name}`)} title={i18n._(msg`Open in ${claude.name}`)}>
              <ArrowUp />
            </button>
          </form>
        ) : (
          <button type="button" className="docs-dock-field" onClick={() => setOpenSearch(true)}>
            <Search className="docs-dock-search-icon" />
            <span className="min-w-0 flex-1 truncate text-start">{i18n._(msg({ message: "Search", context: "ask box" }))}</span>
            <kbd className="docs-kbd docs-dock-kbd">{hotKey.map((key, index) => <span key={index}>{key.display}</span>)}</kbd>
          </button>
        )}
        <span className="docs-dock-divider" aria-hidden="true" />
        <button type="button" className="docs-dock-ask" aria-pressed={asking} onClick={() => setAsking((value) => !value)} title={askLabel}>
          {i18n._(msg({ message: "Ask", context: "ask box" }))}
          <span aria-hidden="true" className="docs-glyph" style={{ "--glyph": "url(/docs/logos/claude.svg)" } as CSSProperties} />
        </button>
        <ThemeToggle className="docs-dock-icon" />
        <span className="docs-dock-divider" aria-hidden="true" />
        <PageStep page={previous} label={i18n._(msg({ message: "Previous page", context: "ask box" }))}>
          <ChevronLeft />
        </PageStep>
        <PageStep page={next} label={i18n._(msg({ message: "Next page", context: "ask box" }))}>
          <ChevronRight />
        </PageStep>
      </div>
    </div>
  );
}
