/** What docx-preview's parsed document has for reading its pictures; its types leave these out. */
type PictureSource = {
	documentPart: unknown;
	getPathById(part: unknown, id: string): string | null;
	loadDocumentImage(id: string, part?: unknown): Promise<string | null>;
};

/**
 * Makes a parsed document read each picture once, however often it is used.
 * docx-preview reads it again for every use, as a data: URL of its own: a 5 MB
 * logo used 300 times took 2.8 GB. One URL is held, and decoded, once.
 */
export function sharePictures(parsed: unknown): void {
	const source = parsed as PictureSource;
	const load = source.loadDocumentImage.bind(source);
	const read = new Map<string, Promise<string | null>>();
	source.loadDocumentImage = (id, part) => {
		const path = source.getPathById(part ?? source.documentPart, id);
		if (!path) return load(id, part);
		let picture = read.get(path);
		if (!picture) read.set(path, picture = load(id, part));
		return picture;
	};
}
