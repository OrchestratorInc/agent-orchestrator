const raster = /^image\/(?:png|jpe?g|gif|webp|bmp)$/i;

export function localPreview(uri?: string, type?: string | null, provider = false): string | undefined {
	if (!uri || !raster.test(type ?? "")) return undefined;
	if (/^file:\/\/\//i.test(uri)) return uri;
	return provider && /^content:\/\//.test(uri) ? uri : undefined;
}

// Native owns normal settlement. Release a discarded iOS preview even if
// its provider never finishes. Never ask native to delete a provider URI.
export function discardPreview(uri?: string) {
	if (!uri?.startsWith("file:///")) return;
	const id = /\/ao-input-preview-([0-9a-f-]{36})$/i.exec(uri)?.[1];
	if (id) void import("react-native").then(({ NativeModules }) => NativeModules.AOImagePaste?.discardPreview?.(id));
}
