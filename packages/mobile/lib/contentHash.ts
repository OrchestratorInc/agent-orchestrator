/** FNV-1a, 32 bits: tells contents apart. Not for security. */
export function contentHash(data: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < data.length; index++) {
		hash ^= data.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(36);
}
