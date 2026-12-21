export function clipCodeUnits(text: string, max: number): string {
	return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}
