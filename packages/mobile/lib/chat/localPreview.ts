const raster = /^image\/(?:png|jpe?g|gif|webp|bmp)$/i;

export function localPreview(uri?: string, type?: string | null, provider = false): string | undefined {
	if (!uri || !raster.test(type ?? "")) return undefined;
	if (/^file:\/\/\//i.test(uri)) return uri;
	return provider && /^content:\/\//.test(uri) ? uri : undefined;
}
