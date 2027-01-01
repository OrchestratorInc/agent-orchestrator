import type { SessionPRSummary } from "../hooks/useSessionScmSummary";

/**
 * The PR body as its tab shows it: without the template comments it opens
 * with, and without an opening heading that only repeats the Description
 * title ("## Summary"). A body of template comments alone is empty.
 */
export function descriptionMarkdown(pr: SessionPRSummary): string {
	const body = (pr.description ?? "").replace(/^(?:\s*<!--[\s\S]*?-->)+/, "").trim();
	const withoutHeading = body.replace(/^#{1,6}[ \t]+(?:pr[ \t]+)?(?:summary|description)[ \t]*:?[ \t]*#*[ \t]*([\r\n]+|$)/i, "").trimStart();
	return withoutHeading || body;
}
