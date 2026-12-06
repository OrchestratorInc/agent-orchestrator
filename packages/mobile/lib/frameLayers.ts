/**
 * Two image layers take turns showing a streamed frame (the device screen, the
 * live browser). Changing one <Image>'s
 * source blanks it on Android until the new bitmap has decoded, which showed as
 * a black flash every few frames. A new frame instead loads into the layer
 * that is not showing and takes over once it has loaded; the old frame stays up
 * until then.
 */
export type FrameLayers = {
	uris: [string | null, string | null];
	front: 0 | 1;
	/** Whether each layer's Image has finished loading its frame. */
	decoded: [boolean, boolean];
};

export const emptyFrameLayers: FrameLayers = { uris: [null, null], front: 0, decoded: [false, false] };

/**
 * Where a newly fetched frame goes. The same layers when it is already
 * showing, or still loading behind. A frame the back layer has already
 * decoded comes forward at once: its Image keeps the same source, so no new
 * load would ever bring it forward.
 */
export function withFrame(layers: FrameLayers, uri: string): FrameLayers {
	const { uris, front, decoded } = layers;
	const back: 0 | 1 = front === 0 ? 1 : 0;
	if (uris[front] === uri) {
		// The newest frame is the one showing: an older one still loading behind
		// must not come forward over it when its load finishes.
		if (uris[back] === null || decoded[back]) return layers;
		const nextURIs: [string | null, string | null] = [uris[0], uris[1]];
		nextURIs[back] = null;
		return { ...layers, uris: nextURIs };
	}
	if (uris[back] === uri) return decoded[back] ? { ...layers, front: back } : layers;
	// The first frame fills the front layer; later ones load behind it.
	const target: 0 | 1 = uris[front] === null ? front : back;
	const nextURIs: [string | null, string | null] = [uris[0], uris[1]];
	const nextDecoded: [boolean, boolean] = [decoded[0], decoded[1]];
	nextURIs[target] = uri;
	nextDecoded[target] = false;
	return { uris: nextURIs, front, decoded: nextDecoded };
}

/** A layer finished loading its frame: it comes to the front. */
export function frameLoaded(layers: FrameLayers, layer: 0 | 1): FrameLayers {
	if (layers.uris[layer] === null) return layers;
	if (layers.front === layer && layers.decoded[layer]) return layers;
	const decoded: [boolean, boolean] = [layers.decoded[0], layers.decoded[1]];
	decoded[layer] = true;
	return { ...layers, front: layer, decoded };
}
