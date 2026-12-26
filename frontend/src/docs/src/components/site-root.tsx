import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { DEFAULT_LOCALE, type SupportedLocale } from "@/i18n/locales";
import { localePath } from "@/i18n/paths";
import { savedLocaleScript } from "@/i18n/saved-locale-script";
import { COMPANY } from "@/lib/constants";
import { docsTree } from "@/lib/docs-tree";
import { githubStars } from "@/lib/github-stars";
import { OG_IMAGE_SIZE, ogImagePath, SITE_NAME } from "@/lib/seo";
import { source } from "@/lib/source";
import { translatedLocales, translations } from "@/lib/translations";
import { DocsShell } from "./docs-shell";
import { Providers } from "./providers";
import "../app/global.css";

export const siteMetadata: Metadata = {
  metadataBase: new URL(COMPANY.DOCS_URL),
  robots: { index: true, follow: true, "max-image-preview": "large", "max-snippet": -1 },
  openGraph: {
    type: "website",
    siteName: SITE_NAME,
    images: [{ url: ogImagePath([]), ...OG_IMAGE_SIZE }],
  },
  twitter: { card: "summary_large_image" },
  icons: {
    icon: [{ url: `${COMPANY.MARKETING_URL}/favicon.svg`, type: "image/svg+xml" }],
  },
};

/**
 * The page shell. English pages are one tree whose interface language comes
 * from the saved choice. Each language with translated articles has its own
 * tree under `/<locale>/`, prerendered in that language.
 */
export function siteLayout(locale: SupportedLocale) {
  return async function Layout({ children }: { children: ReactNode }) {
    const translated = translations();
    const stars = await githubStars();
    const served = [DEFAULT_LOCALE, ...translatedLocales()];
    const isEnglish = locale === DEFAULT_LOCALE;
    return (
      <html
        lang={locale}
        className={`${GeistSans.variable} ${GeistMono.variable}`}
        suppressHydrationWarning
      >
        <head>
          {isEnglish && <script dangerouslySetInnerHTML={{ __html: savedLocaleScript(translated, served) }} />}
        </head>
        <body className="min-h-screen bg-background text-foreground antialiased">
          <Providers urlLocale={isEnglish ? undefined : locale} translations={translated} servedLocales={served}>
            <DocsShell
              tree={docsTree(locale)}
              stars={stars}
              homeUrl={source.getPage([], locale) ? localePath("/", locale) : "/"}
              installUrl={source.getPage(["installation"], locale) ? localePath("/installation", locale) : "/installation"}
            >
              {children}
            </DocsShell>
          </Providers>
        </body>
      </html>
    );
  };
}
