/** Cuts text to `limit` characters, ending in an ellipsis and never inside an emoji. */
export function truncateEnd(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "");
	return `${prefix.trimEnd()}…`;
}
