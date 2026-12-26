const HOST_LABEL_MAX_BYTES = 64;

/** A machine name as AO Cloud stores it: trimmed, and at most 64 bytes. */
export function fitHostLabel(name: string): string {
	let chars = Array.from(name.trim().slice(0, 2 * HOST_LABEL_MAX_BYTES));
	while (new TextEncoder().encode(chars.join("")).length > HOST_LABEL_MAX_BYTES) chars = chars.slice(0, -1);
	return chars.join("").trim();
}
