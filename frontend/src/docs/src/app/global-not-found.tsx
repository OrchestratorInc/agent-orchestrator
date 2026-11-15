import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import { NotFound } from "@/components/not-found";
import { Providers } from "@/components/providers";
import { siteMetadata } from "@/components/site-root";
import { DEFAULT_LOCALE } from "@/i18n/locales";
import { translatedLocales } from "@/lib/translations";
import "./global.css";

export const metadata: Metadata = {
  ...siteMetadata,
  title: "Page not found | Orchestrator.inc Docs",
  robots: { index: false },
};

// Each language has its own root layout, so the 404 page brings its own.
export default function NotFoundPage() {
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <body className="min-h-screen bg-background text-foreground antialiased">
        <Providers servedLocales={[DEFAULT_LOCALE, ...translatedLocales()]}>
          <NotFound />
        </Providers>
      </body>
    </html>
  );
}
