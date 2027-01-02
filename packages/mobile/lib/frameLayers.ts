/**
 * Two image layers take turns showing a streamed frame (the device screen, the
 * live browser). Changing one <Image>'s source blanks it on Android until the
 * new bitmap has decoded, which showed as a black flash every few frames. A
 * new frame instead loads into the layer that is not showing and takes over
 * once it has loaded; the old frame stays up until then.
 *
 * This is a small pure state machine over four events: a frame arrives, a
 * layer's Image finishes loading (or fails), and the stream reconnects. Each
 * reconnect starts a new generation; a frame shown from an older generation is
 * kept on screen (so the page doesn't blank) but is not "live": the page under
 * it may have moved, so it takes no input until a frame of this generation is
 * in front.
 *
 * At most one frame waits while the layer behind is still decoding: replacing
 * that layer's source would cancel its decode, and a burst faster than the
 * phone decodes would then never finish one, freezing the picture. Each newer
 * frame replaces the waiting one, which loads once the layer behind is done.
 */
export type FrameLayers = {
	/** Each layer's frame, or null. */
	uris: [string | null, string | null];
	/** Whether each layer's Image has finished loading its frame. */
	decoded: [boolean, boolean];
	/** The generation that last received each layer's frame. */
	gens: [number, number];
	front: 0 | 1;
	/** The stream generation now: bumped by every reconnect. */
	gen: number;
	/** The newest frame received in this generation, or null since the reconnect. */
	latest: string | null;
	/** A frame waiting for the layer behind to finish decoding, or null. */
	pending: string | null;
};

export const emptyFrameLayers: FrameLayers = { uris: [null, null], decoded: [false, false], gens: [-1, -1], front: 0, gen: 0, latest: null, pending: null };

const other = (layer: 0 | 1): 0 | 1 => (layer === 0 ? 1 : 0);

function copy(layers: FrameLayers): FrameLayers {
	return { ...layers, uris: [layers.uris[0], layers.uris[1]], decoded: [layers.decoded[0], layers.decoded[1]], gens: [layers.gens[0], layers.gens[1]] };
}

function sameLayers(a: FrameLayers, b: FrameLayers): boolean {
	return a.front === b.front && a.gen === b.gen && a.latest === b.latest && a.pending === b.pending
		&& a.uris[0] === b.uris[0] && a.uris[1] === b.uris[1]
		&& a.decoded[0] === b.decoded[0] && a.decoded[1] === b.decoded[1]
		&& a.gens[0] === b.gens[0] && a.gens[1] === b.gens[1];
}

/**
 * A frame arrived on the current generation.
 * - Already in front: it is this generation's now; an older frame still
 *   loading behind is dropped so it can't come forward over this one.
 * - Already decoded behind (its Image keeps the same source, so no load will
 *   come for it): it comes forward at once.
 * - Still loading behind: wait for its load.
 * - New, while the layer behind is still decoding another frame: it waits as
 *   the pending frame, replacing an older one.
 * - New: it loads behind the front (or fills an empty front).
 */
export function withFrame(layers: FrameLayers, uri: string): FrameLayers {
	const next = copy(layers);
	next.latest = uri;
	next.pending = null;
	const { front } = layers;
	const back = other(front);
	if (layers.uris[front] === uri) {
		next.gens[front] = layers.gen;
		if (layers.uris[back] !== null && !layers.decoded[back]) {
			next.uris[back] = null;
			next.gens[back] = -1;
		}
	} else if (layers.uris[back] === uri) {
		next.gens[back] = layers.gen;
		if (layers.decoded[back]) next.front = back;
	} else if (layers.uris[front] !== null && layers.uris[back] !== null && !layers.decoded[back]) {
		next.pending = uri;
	} else {
		const target: 0 | 1 = layers.uris[front] === null ? front : back;
		next.uris[target] = uri;
		next.decoded[target] = false;
		next.gens[target] = layers.gen;
	}
	return sameLayers(next, layers) ? layers : next;
}

/**
 * A layer's Image finished loading. The decode is recorded whatever the
 * generation (the next arrival of that frame relies on it). The layer comes
 * forward when it holds this generation's newest frame, or a newer one than the
 * front's with a pending frame behind it, or when the front has nothing decoded
 * to show. The pending frame then loads into the layer behind. A load for a
 * frame the layer no longer holds (`uri` given and different) is ignored.
 */
export function frameLoaded(layers: FrameLayers, layer: 0 | 1, uri?: string): FrameLayers {
	const held = layers.uris[layer];
	if (held === null || (uri !== undefined && uri !== held)) return layers;
	const next = copy(layers);
	next.decoded[layer] = true;
	const thisGen = layers.gens[layer] === layers.gen;
	const current = thisGen && (held === layers.latest || (layers.pending !== null && layer !== layers.front));
	if ((current || !layers.decoded[layers.front]) && layer !== layers.front) {
		next.front = layer;
		// An older frame the old front never finished is not worth waiting on.
		const old = layers.front;
		if (!layers.decoded[old]) {
			next.uris[old] = null;
			next.gens[old] = -1;
		}
	}
	loadPending(next);
	return sameLayers(next, layers) ? layers : next;
}

/** The pending frame takes the layer behind once nothing is decoding there. */
function loadPending(layers: FrameLayers) {
	if (layers.pending === null) return;
	const back = other(layers.front);
	if (layers.uris[back] !== null && !layers.decoded[back]) return;
	layers.uris[back] = layers.pending;
	layers.decoded[back] = false;
	layers.gens[back] = layers.gen;
	layers.pending = null;
}

/** A layer's Image failed to load: drop the failed frame, never a decoded picture. */
export function frameFailed(layers: FrameLayers, layer: 0 | 1, uri?: string): FrameLayers {
	const held = layers.uris[layer];
	if (held === null || layers.decoded[layer] || (uri !== undefined && uri !== held)) return layers;
	const next = copy(layers);
	next.uris[layer] = null;
	next.gens[layer] = -1;
	if (layer === layers.front && layers.uris[other(layer)] !== null) next.front = other(layer);
	loadPending(next);
	return next;
}

/** The stream reconnected: what shows stays, but nothing is this generation's yet. */
export function reconnected(layers: FrameLayers): FrameLayers {
	return { ...layers, gen: layers.gen + 1, latest: null, pending: null };
}

/** Whether the decoded frame in front belongs to this generation, so input may go to the page. */
export function isLive(layers: FrameLayers): boolean {
	return layers.decoded[layers.front] && layers.gens[layers.front] === layers.gen;
}

/**
 * Whether the frame just passed to `withFrame` is already decoded in a layer,
 * so no onLoad will come for it (its Image kept the same source). A caller
 * that paces frames on each load completing (a frame queue's frameDone) must
 * release this frame now, or wait for ever.
 */
export function frameReady(layers: FrameLayers, uri: string): boolean {
	return (layers.uris[0] === uri && layers.decoded[0]) || (layers.uris[1] === uri && layers.decoded[1]);
}
