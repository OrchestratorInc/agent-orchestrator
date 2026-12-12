function formatSizeValue(value: number, locale: string, digits: number): string {
	return value.toLocaleString(locale, {
		useGrouping: false,
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	});
}

export function formatFileSize(bytes: number, locale: string, kbDigits = 0): string {
	if (bytes < 1024) return `${formatSizeValue(bytes, locale, 0)} B`;
	if (bytes < 1024 * 1024) return `${formatSizeValue(bytes / 1024, locale, kbDigits)} KB`;
	return `${formatSizeValue(bytes / (1024 * 1024), locale, 1)} MB`;
}

export function formatDownloadSize(bytes: number, locale: string): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"];
	const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
	const value = bytes / 1024 ** exponent;
	const digits = value >= 10 || exponent === 0 ? 0 : 1;
	return `${formatSizeValue(value, locale, digits)} ${units[exponent]}`;
}
