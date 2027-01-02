import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { cloudArtifactAccessQueryKey, cloudArtifactFileUrl, useCloudArtifactAccess } from "../hooks/useCloudArtifacts";
import { useCloudCp } from "../hooks/useCloudCp";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { cloudCpFetch } from "../lib/cloud-cp/renderer-client";
import { invalidatePaints, readPaint, refreshPaint, subscribePaint } from "../lib/chat-artifact-paints";
import { useTranslation } from "react-i18next";
import { ARTIFACT_SNAPSHOT_RETRY_MS, type ArtifactSnapshotJob, type ArtifactSnapshotSize, artifactSnapshotDimensions, artifactSnapshotUrl, isAccountBoundSnapshot } from "../../shared/artifact-snapshot";
import {
	artifactSnapshotJob,
	getSnapshotStatus,
	keepLoadedSnapshot,
	keyedSignal,
	markSnapshotMissing,
	markSnapshotRendered,
	snapshotThemeKey,
	subscribeSnapshotStatus,
	subscribeToSnapshotTheme,
} from "../lib/artifact-preview";
import { aoBridge } from "../lib/bridge";
import type { ArtifactRow } from "../lib/artifacts";
import { LOCAL_HOST } from "../lib/hosts";
import { artifactFileIcon } from "./artifact-file-icon";
import { ArtifactThumbnail } from "./ArtifactThumbnail";
import { WithArtifactView } from "./WithArtifactView";
import type { ArtifactView } from "../lib/artifact-view";

/**
 * How long a live card stays on screen with its preview drawn before its snapshot is taken.
 * Short, so a card scrolled back to shows its snapshot instead of drawing its preview again;
 * a scroll that only passes a card still asks for none.
 */
const SNAPSHOT_AFTER_MS = 500;
/**
 * How many times a card asks for one snapshot while mounted: once, and three more if it does not
 * render. Enough for a render that timed out once to succeed; a page that never renders stops
 * costing the hidden window a render a minute.
 */
const MAX_REQUESTS = 4;

// Which card may draw an HTML artifact live while it has no snapshot: the first to ask, then the
// next when that one goes. A page runs its script in every frame it is drawn in, so two live cards
// of one artifact cost two renders and may draw two different pictures.
const claimants = new Map<string, object[]>();
const leaseSignal = keyedSignal();

function claim(key: string, token: object) {
	const list = claimants.get(key) ?? [];
	list.push(token);
	claimants.set(key, list);
	leaseSignal.notify(key);
}

function release(key: string, token: object) {
	const list = (claimants.get(key) ?? []).filter((entry) => entry !== token);
	if (list.length > 0) claimants.set(key, list);
	else claimants.delete(key);
	leaseSignal.notify(key);
}

/** Whether this card holds its artifact's live preview, while it wants it. */
function useLiveLease(key: string, wanted: boolean): boolean {
	const [token] = useState(() => ({}));
	const subscribe = useCallback((listener: () => void) => leaseSignal.subscribe(key, listener), [key]);
	const owner = useSyncExternalStore(subscribe, () => wanted && claimants.get(key)?.[0] === token);
	const [, claimed] = useReducer((count: number) => count + 1, 0);
	// Claimed before paint, and read again at once: a card just mounted subscribes only after paint,
	// so without that the first card would show its icon for a frame before going live.
	useLayoutEffect(() => {
		if (!wanted) return;
		claim(key, token);
		claimed();
		return () => release(key, token);
	}, [key, wanted, token]);
	return owner;
}

/** The artifact a live preview draws, whatever shape its cards are: one live card for it at a time. */
function liveKey(job: ArtifactSnapshotJob): string {
	return JSON.stringify([job.hostId ?? "", job.cloud?.orgId ?? "", job.sessionId, job.path, job.updatedAt, job.theme, job.styleTheme]);
}

/**
 * A card's preview as a cached image when there is one: a plain <img> main serves from disk,
 * with no script and no live render. A card with none yet draws live, exactly as without the
 * cache, so a first visit is never slower; once it has been on screen with its preview drawn,
 * main renders the snapshot in the background, and every card showing it swaps to the image.
 * Of an HTML page's cards only one draws live; the others show the file's icon until the image is ready.
 */
export function ArtifactSnapshotThumbnail(props: SnapshotThumbnailProps) {
	return <WithArtifactView row={props.row}>{(view) => <SnapshotThumbnail {...props} view={view} />}</WithArtifactView>;
}

type SnapshotThumbnailProps = {
	row: ArtifactRow;
	previewLive?: boolean;
	/** The card's shape, which the snapshot is rendered in; 16:9 by default. */
	size?: ArtifactSnapshotSize;
	panelVisible?: boolean;
};

function SnapshotThumbnail({ row, previewLive = true, size, panelVisible = true, view }: SnapshotThumbnailProps & { view?: ArtifactView }) {
	const appearance = useSyncExternalStore(subscribeToSnapshotTheme, snapshotThemeKey);
	const job = artifactSnapshotJob(row, appearance, size, view);
	const url = artifactSnapshotUrl(job);
	const subscribe = useCallback((listener: () => void) => subscribeSnapshotStatus(url, listener), [url]);
	const status = useSyncExternalStore(subscribe, () => getSnapshotStatus(url));
	const page = row.kind === "html";
	const live = useLiveLease(liveKey(job), page && status === "missing" && previewLive);
	const accountBound = isAccountBoundSnapshot(job);
	const src = status === "ready" ? `${url}&r=1` : url;
	if (status === "missing") return <PendingThumbnail job={job} live={!page || live} panelVisible={panelVisible} previewLive={previewLive} row={row} url={url} view={view} />;
	return (
		<span className="pointer-events-none absolute inset-0 block overflow-hidden bg-[var(--solid-muted,var(--muted))]" aria-hidden="true">
			<img
				alt=""
				className="size-full object-cover object-top"
				decoding="sync"
				draggable={false}
				onError={() => markSnapshotMissing(url)}
				onLoad={accountBound ? undefined : () => keepLoadedSnapshot(src)}
				src={src}
			/>
		</span>
	);
}

/**
 * A card whose snapshot is not cached yet: the live preview, which asks for its snapshot once it
 * has been drawn on screen for a while, or, while another card draws the page live, the file's
 * icon, which asks once it has been on screen for a while.
 */
function PendingThumbnail({ row, previewLive, live, job, url, panelVisible, view }: { row: ArtifactRow; previewLive: boolean; live: boolean; job: ArtifactSnapshotJob; url: string; panelVisible: boolean; view?: ArtifactView }) {
	const container = useRef<HTMLSpanElement>(null);
	// Counted for the card's whole mount, not per run of the effect: a card that becomes the live
	// one restarts the effect, and must not get a fresh budget for the same snapshot.
	const requests = useRef({ url, count: 0 });

	useEffect(() => {
		const element = container.current;
		if (!element) return;
		if (requests.current.url !== url) requests.current = { url, count: 0 };
		const sent = requests.current;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let disposed = false;
		const check = () => {
			if (live) {
				const state = element.querySelector("[data-preview-state]")?.getAttribute("data-preview-state");
				// Wait for the live preview, so the snapshot never competes with it.
				if (state === "loading") {
					timer = setTimeout(check, SNAPSHOT_AFTER_MS);
					return;
				}
				// A card past the page's live-preview limit shows its icon; its snapshot is the only preview it gets.
				if (state !== "content" && previewLive) return;
			}
			observer.disconnect();
			if (sent.count >= MAX_REQUESTS) return;
			sent.count++;
			// No image (the render failed, or a full queue dropped it): ask again once main's retry
			// delay has passed and the card is still in view, so a card showing the icon does not
			// keep it until it remounts; a few times only.
			const askAgain = () => {
				if (!disposed && sent.count < MAX_REQUESTS) retry = setTimeout(() => observer.observe(element), ARTIFACT_SNAPSHOT_RETRY_MS + 1_000);
			};
			void aoBridge.artifactSnapshot.request(job).then((ok) => {
				if (ok) void markSnapshotRendered(url, isAccountBoundSnapshot(job));
				else askAgain();
			}, askAgain);
		};
		// Only a card that stays in view: a fast scroll past a card does not render it.
		const observer = new IntersectionObserver(([entry]) => {
			clearTimeout(timer);
			if (entry?.isIntersecting) timer = setTimeout(check, SNAPSHOT_AFTER_MS);
		});
		observer.observe(element);
		return () => {
			disposed = true;
			observer.disconnect();
			clearTimeout(timer);
			clearTimeout(retry);
		};
		// The job is a pure function of the URL; listing it would rerun this on every row object.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [url, previewLive, live]);

	return (
		<span ref={container} className="pointer-events-none absolute inset-0 block">
			{live ? <ArtifactThumbnail pageHeight={artifactSnapshotDimensions(job).pageHeight} panelVisible={panelVisible} row={row} previewLive={previewLive} view={view} /> : <ArtifactIconPlaceholder row={row} />}
		</span>
	);
}

/** The file's icon, as ArtifactThumbnail shows it for a card with no preview. */
function ArtifactIconPlaceholder({ row }: { row: ArtifactRow }) {
	const { t } = useTranslation();
	const Icon = artifactFileIcon(row);
	return (
		<span className="pointer-events-none absolute inset-0 block overflow-hidden bg-[var(--solid-muted,var(--muted))]" aria-hidden="true">
			<span className="absolute inset-0 grid place-items-center text-passive" title={t("artifactLink.noPreview")}>
				<Icon className="size-7" />
			</span>
		</span>
	);
}

export function ArtifactTileThumbnail({ row, previewLive = true, chat }: { row: ArtifactRow; previewLive?: boolean; chat?: boolean }) {
	if (chat && previewLive && typeof aoBridge.artifactSnapshot?.paint === "function") return <WithArtifactView row={row}>{(view) => <ChatThumbnail row={row} view={view} />}</WithArtifactView>;
	const local = !row.cloud && (!row.hostId || row.hostId === LOCAL_HOST);
	if (row.kind === "html" && local) return <ArtifactSnapshotThumbnail previewLive={previewLive} row={row} size="5:4" />;
	return <WithArtifactView row={row}>{(view) => <ArtifactThumbnail pageHeight={artifactSnapshotDimensions({ size: "5:4" }).pageHeight} previewLive={previewLive} row={row} view={view} />}</WithArtifactView>;
}

const tileSize = artifactSnapshotDimensions({ size: "5:4" });

function ChatThumbnail({ row, view }: { row: ArtifactRow; view?: ArtifactView }) {
	const appearance = useSyncExternalStore(subscribeToSnapshotTheme, snapshotThemeKey);
	const job = artifactSnapshotJob(row, appearance, "5:4", view);
	const bound = isAccountBoundSnapshot(job);
	const { baseUrl, userId, ready } = useCloudCp(bound);
	const client = useQueryClient();
	const access = useCloudArtifactAccess({ id: row.sessionId, cloud: row.cloud }, Boolean(row.cloud));
	const grant = row.cloud ? client.getQueryData<{ expiresAt: number }>(cloudArtifactAccessQueryKey(baseUrl, row.cloud.orgId, row.sessionId)) : undefined;
	const expiresAt = row.cloud ? grant?.expiresAt ?? 0 : Infinity;
	const status = (access.error as { status?: number } | null)?.status;
	const denied = Boolean(row.cloud) && (status === 401 || status === 403 || status === 404 || status === 410);
	const signedOut = bound && (!ready || !userId);
	const enabled = !signedOut && (!row.cloud || Boolean(access.data && !denied && expiresAt > Date.now()));
	const key = JSON.stringify([
		artifactSnapshotUrl(job), row.id, row.sha256, row.kind, row.rawUrl, row.inlineUrl, row.previewUrl,
		bound && userId, bound && baseUrl, row.cloud?.shared, row.cloud?.sharedVia,
	]);
	const subscribe = useCallback((listener: () => void) => subscribePaint(key, listener), [key]);
	const paint = useSyncExternalStore(subscribe, () => enabled ? readPaint(key) : undefined);
	const image = paint === "denied" ? undefined : paint;
	const localPage = !bound && row.kind === "html";
	const cloud = Boolean(row.cloud);
	const [attemptKey, setAttemptKey] = useState<string>();
	const [fallback, setFallback] = useState<string>();
	useEffect(() => {
		if (!enabled || attemptKey !== key || paint) {
			setFallback(undefined);
			return;
		}
		if (fallback === key) return;
		const timer = setTimeout(() => {
			if (expiresAt > Date.now()) setFallback(key);
		}, 150);
		return () => clearTimeout(timer);
	}, [attemptKey, key, enabled, expiresAt, paint, fallback]);
	const live = useLiveLease(liveKey(job), localPage && !paint);
	const container = useRef<HTMLSpanElement>(null);
	const canvas = useRef<HTMLCanvasElement>(null);
	useLayoutEffect(() => {
		if (image) canvas.current?.getContext("2d")?.drawImage(image, 0, 0);
	}, [image]);

	const checkedAccessAt = useRef(access.dataUpdatedAt);
	const refresh = useEffectEvent(async (allowRenewal = true) => {
		checkedAccessAt.current = access.dataUpdatedAt;
		const owner = { sessionId: row.sessionId, path: row.path, hostId: row.hostId, cloud: Boolean(row.cloud) };
		const url = row.cloud && access.data ? cloudArtifactFileUrl(access.data, row.path, row.updatedAt) : artifactContentUrl(row.sessionId, row.path, row.rawUrl);
		return refreshPaint(key, owner, expiresAt, async () => {
			if (readPaint(key) && url) {
				const signal = AbortSignal.timeout(10_000);
				const response = row.cloud ? await cloudCpFetch(url, { method: "HEAD", signal }, userId) : await fetch(url, { cache: "no-store", signal });
				await response.body?.cancel().catch(() => undefined);
				if ([401, 403, 404, 409, 410].includes(response.status)) {
					if (allowRenewal && row.cloud && response.status === 401) void access.refetch({ cancelRefetch: false });
					return "denied";
				}
				if (!response.ok) return null;
			}
			return aoBridge.artifactSnapshot.paint(job, userId);
		});
	});
	useEffect(() => {
		if (!cloud || !enabled || attemptKey !== key || paint !== "denied") return;
		if (checkedAccessAt.current !== access.dataUpdatedAt) void refresh(false);
	}, [cloud, enabled, attemptKey, key, paint, access.dataUpdatedAt]);
	useEffect(() => {
		if (denied) {
			invalidatePaints((owner) => Boolean(owner.cloud) && owner.sessionId === row.sessionId);
			return;
		}
		const element = container.current;
		if (!element || !enabled) return;
		let timer: ReturnType<typeof setTimeout>;
		let generation = 0;
		const observer = new IntersectionObserver(([entry]) => {
			clearTimeout(timer);
			setAttemptKey(undefined);
			const current = ++generation;
			if (!entry?.isIntersecting) return;
			let attempts = 0;
			const attempt = async () => {
				if (current !== generation || element.querySelector('[data-preview-state="unavailable"]')) return;
				if (cloud && attempts === 0) setAttemptKey(key);
				const result = await refresh();
				if (current !== generation) return;
				if (result === "retry" && ++attempts < MAX_REQUESTS) timer = setTimeout(attempt, 2_000 * attempts);
			};
			if (readPaint(key)) void attempt();
			else timer = setTimeout(attempt, 12);
		}, { root: element.closest('[role="log"]'), rootMargin: "800px 0px" });
		observer.observe(element);
		return () => {
			generation++;
			clearTimeout(timer);
			setAttemptKey(undefined);
			observer.disconnect();
		};
	}, [key, enabled, denied, row.sessionId, cloud]);

	return (
		<span ref={container} className="pointer-events-none absolute inset-0 block" aria-hidden="true">
			{image ? <canvas ref={canvas} width={tileSize.width} height={tileSize.height} className="size-full" />
				: (cloud && (!enabled || fallback !== key)) || signedOut || denied || paint === "denied" || (localPage && !live) ? <ArtifactIconPlaceholder row={row} />
				: <ArtifactThumbnail key={key} row={row} pageHeight={tileSize.pageHeight} view={view} />}
		</span>
	);
}
