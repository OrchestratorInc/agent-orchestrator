import { useIsFocused } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { type NativeScrollEvent, type NativeSyntheticEvent, View } from "react-native";
import { isAppActive, subscribeAppActive } from "./appStatePoll";
import { accessLost, clearAccess, type GalleryImage, galleryImage, galleryImageState, galleryPreviewLoaded } from "./artifactFrames";
import { ArtifactGalleryImage, canPrepareImage, galleryThumbnail } from "./ArtifactGalleryImage";
import { artifactViewKind, type SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { sourceKey } from "./heldBackend";

type Scroll = NativeSyntheticEvent<NativeScrollEvent>;
type Flight = { direction: number; landing?: number };
type Window = Flight & { first: number; last: number };
const MAX_PREPARING = 3;
const MAX_AHEAD = 96;
const PREVIEW_BATCH = 64;
const MAX_PREVIEW_ATTEMPTS = 2;

export function useGalleryMotion(count: number, columns: number) {
	const active = useSyncExternalStore(subscribeAppActive, isAppActive);
	const focused = useIsFocused();
	const sample = useRef<{ y: number; time: number; target?: number }>(undefined);
	const delay = useRef(300);
	const [flight, setFlight] = useState<Flight>({ direction: 1 });
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const settle = useCallback(() => {
		clearTimeout(timer.current);
		sample.current = undefined;
		setFlight((prior) => prior.landing === undefined ? prior : { direction: prior.direction });
	}, []);
	useEffect(() => () => clearTimeout(timer.current), []);
	const begin = useCallback(({ nativeEvent }: Scroll) => {
		settle();
		sample.current = { y: nativeEvent.contentOffset.y, time: Date.now() };
	}, [settle]);
	const track = useCallback(({ nativeEvent: event }: Scroll) => {
		const y = event.contentOffset.y;
		const time = Date.now();
		const last = sample.current;
		const target = event.targetContentOffset?.y ?? last?.target;
		sample.current = { y, time, target };
		const height = event.layoutMeasurement.height;
		const rows = Math.ceil(count / columns);
		if (!last || !height || !rows || event.contentSize.height <= height) return;
		const delta = y - last.y;
		const elapsed = time - last.time;
		if (Math.abs(delta) < 1 && target === undefined) return;
		const distance = target !== undefined ? target - y : elapsed > 0 && elapsed <= 150 ? delta * delay.current / elapsed : 0;
		const direction = Math.sign(distance || delta) || 1;
		const rowHeight = event.contentSize.height / rows;
		const destination = Math.max(0, Math.min(y + distance, event.contentSize.height - height));
		const landing = Math.abs(distance) > height * 0.65 ? Math.round(destination / rowHeight) * columns : undefined;
		setFlight((prior) => prior.direction === direction && prior.landing === landing ? prior : { direction, landing });
		clearTimeout(timer.current);
		timer.current = setTimeout(settle, 140);
	}, [columns, count, settle]);
	const measured = useCallback((ms: number) => {
		if (ms >= 35) delay.current = Math.min(650, Math.max(160, delay.current * 0.75 + ms * 0.25));
	}, []);
	return { active: active && focused, ...flight, begin, track, settle, measured };
}

function candidates(files: readonly SessionArtifact[], { first, last, landing, direction }: Window) {
	const start = landing ?? first;
	const end = Math.min(files.length - 1, start + last - first);
	const order: number[] = [];
	function consider(index: number) {
		if (index >= first && index <= last) return;
		const item = files[index];
		if (item && artifactViewKind(item) === "image" && canPrepareImage(item)) order.push(index);
	}
	for (let i = start; i <= end; i++) consider(i);
	for (let i = 1; i <= MAX_AHEAD; i++) {
		consider(direction > 0 ? end + i : start - i);
		if (i % 2 === 0) consider(direction > 0 ? start - i / 2 : end + i / 2);
	}
	return order;
}

function usePreviewBatches(backend: ArtifactsBackend, sessionId: string, files: readonly SessionArtifact[], attempts: Map<number, number>, first: number, last: number, order: number[]) {
	const pending = useRef<AbortController | undefined>(undefined);
	const [batch, advance] = useReducer((n: number) => n + 1, 0);
	useLayoutEffect(() => () => {
		pending.current?.abort();
		pending.current = undefined;
	}, [attempts]);
	useEffect(() => {
		if (!backend.readPreviews || pending.current) return;
		const targets = new Map<string, { index: number; image: GalleryImage }>();
		const visible = Array.from({ length: last - first + 1 }, (_, i) => first + i);
		for (const index of [...visible, ...order]) {
			const file = files[index];
			if (!file?.sha256 || file.imagePreview?.dataUri || (attempts.get(index) ?? 0) >= MAX_PREVIEW_ATTEMPTS) continue;
			if (!file.imagePreview && !file.imagePreviewPending) continue;
			const key = sourceKey(galleryThumbnail(backend, sessionId, file) ?? backend.imageSource(sessionId, file.path, file.updatedAt));
			const image = key && galleryImage(backend, sessionId, file, key, false);
			if (!image || image.dataUri || image.ratio || galleryImageState(image) === "unavailable") continue;
			targets.set(file.path, { index, image });
			if (targets.size === PREVIEW_BATCH) break;
		}
		if (!targets.size) return;
		const preparing = new Set<number>();
		const controller = new AbortController();
		pending.current = controller;
		void backend.readPreviews([...targets.keys()], controller.signal).then((response) => {
			if (controller.signal.aborted) return;
			const byPath = new Map(response.map((item) => [item.path, item]));
			for (const [path, { image, index }] of targets) {
				if (image.revoked) continue;
				const update = byPath.get(path);
				if (!update || update.sha256 !== files[index].sha256) clearAccess(backend, sessionId, path);
				else if (update.imagePreview?.dataUri) galleryPreviewLoaded(image, update.imagePreview.dataUri);
				else if (update.imagePreviewPending) preparing.add(index);
			}
		}, (error: unknown) => {
			if (!controller.signal.aborted && accessLost(error)) clearAccess(backend, sessionId);
		}).finally(() => {
			if (controller.signal.aborted) return;
			for (const { index } of targets.values()) {
				attempts.set(index, preparing.has(index) ? (attempts.get(index) ?? 0) + 1 : MAX_PREVIEW_ATTEMPTS);
			}
			pending.current = undefined;
			advance();
		});
	}, [attempts, backend, sessionId, files, first, last, order, batch]);
}

export function GalleryPreload({ files, first, last, landing, direction, backend, sessionId, retries, width, measured }: Window & {
	files: readonly SessionArtifact[];
	backend: ArtifactsBackend;
	sessionId: string;
	retries: number;
	width: number;
	measured(ms: number): void;
}) {
	const work = useMemo(() => ({
		files, request: { backend, sessionId, retries }, done: new Set<number>(), started: new Map<number, number>(), attempts: new Map<number, number>(),
	}), [files, backend, sessionId, retries]);
	const [, advance] = useReducer((n: number) => n + 1, 0);
	const order = useMemo(() => candidates(files, { first, last, landing, direction }), [files, first, last, landing, direction]);
	usePreviewBatches(backend, sessionId, files, work.attempts, first, last, order);
	const next = [...work.started.keys()].filter((index) => !work.done.has(index));
	for (const index of order) {
		if (next.length >= MAX_PREPARING) break;
		if (!work.done.has(index) && !next.includes(index)) next.push(index);
	}
	useLayoutEffect(() => {
		for (const index of work.started.keys()) if (!next.includes(index)) work.started.delete(index);
		for (const index of next) if (!work.started.has(index)) work.started.set(index, Date.now());
	});
	function finish(index: number) {
		const started = work.started.get(index);
		if (started === undefined || work.done.has(index)) return;
		work.done.add(index);
		measured(Date.now() - started);
		advance();
	}
	if (!next.length) return null;
	return (
		<View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
			style={{ position: "absolute", opacity: 0, overflow: "hidden", width, aspectRatio: 4 / 3 }}>
			{next.map((index) => (
				<ArtifactGalleryImage key={work.files[index].path} {...work.request} artifact={work.files[index]}
					priority="low" preparing onLoad={() => finish(index)} onFailed={() => finish(index)} />
			))}
		</View>
	);
}
