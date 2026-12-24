/** Part of the viewer itself did not load: the file may be fine, and a reload may bring it back. */
export class OfficeChunkError extends Error {
	readonly code: string = "OFFICE_CHUNK_ERROR";
	constructor(cause: unknown) {
		super("Office viewer failed to load", { cause });
	}
}

export async function loadChunk<T>(load: () => Promise<T>): Promise<T> {
	try {
		return await load();
	} catch (error) {
		throw new OfficeChunkError(error);
	}
}
