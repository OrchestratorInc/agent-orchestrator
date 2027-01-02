import { ARTIFACT_SNAPSHOT_SIZES } from "../../shared/artifact-snapshot";
import type { ArtifactFrameOwner } from "./artifact-frame-cache";

const LIMIT = 32;
const { width, height } = ARTIFACT_SNAPSHOT_SIZES["5:4"];
const LIFETIME = 5 * 60_000;

type Outcome = "done" | "retry";

type Paint = {
	owner: ArtifactFrameOwner;
	image?: ImageBitmap;
	denied?: boolean;
	pending?: Promise<Outcome>;
	timer?: ReturnType<typeof setTimeout>;
};

const paints = new Map<string, Paint>();
const listeners = new Map<string, Set<() => void>>();

export function subscribePaint(key: string, listener: () => void) {
	const set = listeners.get(key) ?? new Set();
	listeners.set(key, set);
	set.add(listener);
	return () => {
		set.delete(listener);
		if (!set.size) listeners.delete(key);
	};
}

export function readPaint(key: string) {
	const paint = paints.get(key);
	return paint?.denied ? "denied" : paint?.image;
}

function discard(key: string, paint: Paint) {
	if (paints.get(key) !== paint) return;
	paints.delete(key);
	clearTimeout(paint.timer);
	paint.image?.close();
	listeners.get(key)?.forEach((notify) => notify());
}

export function invalidatePaints(matches: (owner: ArtifactFrameOwner, key: string) => boolean) {
	for (const [key, paint] of paints) {
		if (matches(paint.owner, key)) discard(key, paint);
	}
}

export function refreshPaint(key: string, owner: ArtifactFrameOwner, expiresAt: number, load: () => Promise<Uint8Array | "denied" | null>): Promise<Outcome> {
	const paint: Paint = paints.get(key) ?? { owner };
	if (paint.pending) return paint.pending;
	if (!(expiresAt > Date.now())) {
		discard(key, paint);
		return Promise.resolve("done");
	}
	paints.delete(key);
	paints.set(key, paint);
	if (paints.size > LIMIT) {
		const oldest = paints.entries().next().value!;
		discard(...oldest);
	}
	const expire = () => {
		clearTimeout(paint.timer);
		paint.timer = setTimeout(() => discard(key, paint), Math.min(LIFETIME, expiresAt - Date.now()));
	};
	if (!paint.timer) expire();
	paint.pending = Promise.resolve().then(async (): Promise<Outcome> => {
		if (paints.get(key) !== paint) return "done";
		const bytes = await load();
		if (paints.get(key) !== paint) return "done";
		if (bytes === "denied") {
			paint.image?.close();
			paint.image = undefined;
			paint.denied = true;
			listeners.get(key)?.forEach((notify) => notify());
			invalidatePaints((other, otherKey) => otherKey !== key && owner.sessionId === other.sessionId
				&& owner.hostId === other.hostId && owner.cloud === other.cloud && owner.path === other.path);
			return "done";
		}
		if (!bytes) return "retry";
		const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
		if (paints.get(key) !== paint || Date.now() >= expiresAt || image.width !== width || image.height !== height) {
			image.close();
			return "done";
		}
		const previous = paint.image;
		paint.denied = false;
		paint.image = image;
		expire();
		listeners.get(key)?.forEach((notify) => notify());
		previous?.close();
		return "done";
	}).catch((): Outcome => paints.get(key) === paint ? "retry" : "done").finally(() => {
		paint.pending = undefined;
		if (!paint.image && !paint.denied) discard(key, paint);
	});
	return paint.pending;
}
