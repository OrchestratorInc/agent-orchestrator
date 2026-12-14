"use client";

import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react";
import { AnchorProvider, TOCItem, type TableOfContents } from "fumadocs-core/toc";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { COMPANY } from "@/lib/constants";
import { ArrowUp, ArrowUpRight, Check, Copy, FileText } from "./icons";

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
export function AskDock({ markdownPath }: { markdownPath: string }) {
  const { i18n } = useLingui();
  const { assistants } = useAssistants(markdownPath);
  const [question, setQuestion] = useState("");
  const claude = assistants[0];

  function submit(event: FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text) return;
    window.open(claude.href(text), "_blank", "noopener,noreferrer");
    setQuestion("");
  }

  return (
    <div className="docs-dock-wrap">
      <form className="docs-dock" onSubmit={submit}>
        <input
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder={i18n._(msg({ message: "Ask anything about the docs", context: "ask box" }))}
          aria-label={i18n._(msg({ message: "Ask anything about the docs", context: "ask box" }))}
          className="docs-dock-input"
        />
        <button type="submit" className="docs-dock-send" disabled={!question.trim()} aria-label={i18n._(msg`Open in ${claude.name}`)} title={i18n._(msg`Open in ${claude.name}`)}>
          <ArrowUp />
        </button>
      </form>
    </div>
  );
}
