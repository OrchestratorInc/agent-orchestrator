"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import Link from "next/link";
import { useEffect, useState } from "react";
import { COMPANY } from "@/lib/constants";
import { docsIssueUrl } from "@/lib/docs-issue";
import { ArrowUpRight } from "./icons";
import { LocalizedTitle } from "./page-locale";

export function NotFound() {
  const { t } = useLingui();
  // One exported page serves every missing URL, so the browser supplies it.
  const [missing, setMissing] = useState<{ path: string; url: string }>({ path: "/", url: COMPANY.DOCS_URL });
  useEffect(() => setMissing({ path: window.location.pathname, url: window.location.href }), []);

  return (
    <main className="mx-auto flex min-h-screen max-w-xl flex-col items-start justify-center gap-4 px-4">
      <LocalizedTitle source="Page not found" title={t`Page not found`} />
      <h1 className="text-2xl font-semibold text-foreground">
        <Trans>Page not found</Trans>
      </h1>
      <p className="text-sm text-muted-foreground">
        <Trans>The page you are looking for might have been removed, had its name changed, or is temporarily unavailable.</Trans>
      </p>
      <div className="flex flex-wrap gap-2">
        <Link href="/" className="docs-button">
          <Trans>Back to the docs home</Trans>
        </Link>
        <Link href="/installation/" className="docs-button">
          <Trans>Installation</Trans>
        </Link>
        <Link href="/troubleshooting/" className="docs-button">
          <Trans>Troubleshooting</Trans>
        </Link>
      </div>
      <a
        href={docsIssueUrl({ title: `Broken link ${missing.path}`, pageUrl: missing.url })}
        target="_blank"
        rel="noreferrer noopener"
        className="docs-quiet-action"
      >
        <Trans>Report a broken link</Trans>
        <ArrowUpRight />
      </a>
    </main>
  );
}
