import { notFound } from "next/navigation";
import { SUPPORTED_LOCALES } from "@/i18n/locales";
import { markdownPath, pageMarkdown } from "@/lib/llms";
import { source } from "@/lib/source";

type Context = { params: Promise<{ slug: string[] }> };

export const dynamic = "force-static";
export const dynamicParams = false;

/** Every article in every language, with the path of its Markdown copy. */
function markdownPages() {
  return SUPPORTED_LOCALES.flatMap((locale) =>
    source.getPages(locale).map((page) => ({ page, locale, path: markdownPath(page.slugs, locale) })),
  );
}

// Builds `/markdown/quickstart.md` for each English article, and
// `/markdown/ja/quickstart.md` for each translation. The build moves them to
// the site root, so the article `/ja/quickstart/` has `/ja/quickstart.md`.
export async function GET(_request: Request, context: Context) {
  const { slug } = await context.params;
  const path = `/${slug.join("/")}`;
  const match = markdownPages().find((candidate) => candidate.path === path);
  if (!match) notFound();
  return new Response(await pageMarkdown(match.page, match.locale), { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
}

export function generateStaticParams() {
  return markdownPages().map(({ path }) => ({ slug: path.slice(1).split("/") }));
}
