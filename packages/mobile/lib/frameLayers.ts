/**
 * Two image layers take turns showing a streamed frame (the device screen, the
 * live browser). Changing one <Image>'s
 * source blanks it on Android until the new bitmap has decoded, which showed as
 * a black flash every few frames. A new frame instead loads into the layer
 * that is not showing and takes over once it has loaded; the old frame stays up
 * until then.
 */
export type FrameLayers = { uris: [string | null, string | null]; front: 0 | 1 };

export const emptyFrameLayers: FrameLayers = { uris: [null, null], front: 0 };

/** Where a newly fetched frame goes; the same layers when the frame is already showing or loading. */
export function withFrame(layers: FrameLayers, uri: string): FrameLayers {
	const { uris, front } = layers;
	if (uris[0] === uri || uris[1] === uri) return layers;
	// The first frame fills the front layer; later ones load behind it.
	const target: 0 | 1 = uris[front] === null ? front : front === 0 ? 1 : 0;
	const next: [string | null, string | null] = [uris[0], uris[1]];
	next[target] = uri;
	return { uris: next, front };
}

/** A layer finished loading its frame: it comes to the front. */
export function frameLoaded(layers: FrameLayers, layer: 0 | 1): FrameLayers {
	return layers.front === layer || layers.uris[layer] === null ? layers : { ...layers, front: layer };
}
