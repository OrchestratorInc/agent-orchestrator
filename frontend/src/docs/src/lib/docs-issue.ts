import { COMPANY } from "./constants";

export const DOCS_ISSUE_TEMPLATE = "docs.yml";

/** A new GitHub issue on the docs form, whose `page-url` field GitHub fills from the query by its id. */
export function docsIssueUrl({ title, pageUrl }: { title: string; pageUrl?: string }): string {
  const params = new URLSearchParams({
    template: DOCS_ISSUE_TEMPLATE,
    title: `Docs: ${title}`,
    ...(pageUrl && { "page-url": pageUrl }),
  });
  return `${COMPANY.GITHUB_URL}/issues/new?${params}`;
}
