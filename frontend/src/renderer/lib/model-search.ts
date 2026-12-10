export function normalizeModelSearch(text: string): string {
	return text.trim().normalize("NFC").toLocaleLowerCase();
}
