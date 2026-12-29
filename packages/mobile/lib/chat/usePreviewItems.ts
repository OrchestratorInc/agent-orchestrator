type Tile = { key: string; previewUri?: string };

export function checkedThumbnail(value?: string | null): string | undefined {
	return value && value.length <= 175000 && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
}

// A provider may allow just one open. Reserve it for the attachment copy,
// including on older builds that still emit content URIs for pending tiles.
export function usePreviewItems<T extends Tile>(items: readonly T[]) {
	return items.map(item => item.previewUri && /^content:/i.test(item.previewUri)
		? { ...item, previewUri: undefined } : item);
}
