export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	const kilobytes = Math.round(bytes / 1024);
	if (kilobytes < 1024) return `${kilobytes} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
