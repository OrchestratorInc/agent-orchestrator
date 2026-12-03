import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ARTIFACT_SNAPSHOT_RETRY_MS, type ArtifactSnapshotJob, type ArtifactSnapshotSize, artifactSnapshotDimensions, artifactSnapshotUrl } from "../../shared/artifact-snapshot";
import { aoBridge } from "../lib/bridge";
import type { ArtifactRow } from "../lib/artifacts";
import { LOCAL_HOST } from "../lib/hosts";
import { artifactFileIcon } from "./artifact-file-icon";
import { ArtifactThumbnail } from "./ArtifactThumbnail";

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

/** Listeners by key, so a change to one snapshot re-renders only the cards that show it. */
function keyedSignal() {
	const listeners = new Map<string, Set<() => void>>();
	return {
		subscribe(key: string, listener: () => void) {
			let set = listeners.get(key);
			if (!set) listeners.set(key, (set = new Set()));
			set.add(listener);
			return () => {
				set.delete(listener);
				if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
			};
		},
		notify(key: string) {
			listeners.get(key)?.forEach((listener) => listener());
		},
	};
}

// What every card knows of a snapshot URL: "missing" once it answered "not cached", so a card that
// comes back goes straight to its live preview; "ready" once rendered since, whose URL gets a fresh
// query so no failed load is reused. Every card showing the URL follows it, so all swap together.
const statuses = new Map<string, "missing" | "ready">();
const statusSignal = keyedSignal();
// How often a rendered image then failed to load. A render after that (the cache pruned the file)
// swaps the cards back, but only a few times, so an image that keeps failing cannot flip them
// between it and the live preview.
const breaks = new Map<string, number>();
const MAX_BREAKS = 2;

function setStatus(url: string, status: "missing" | "ready") {
	if (statuses.get(url) === status) return;
	statuses.set(url, status);
	statusSignal.notify(url);
}

function snapshotMissing(url: string) {
	if (statuses.get(url) === "ready") breaks.set(url, (breaks.get(url) ?? 0) + 1);
	setStatus(url, "missing");
}

const gaveUp = (url: string) => (breaks.get(url) ?? 0) >= MAX_BREAKS;

/** Swaps every card for the URL to its image, once the image is decoded, so none goes blank while it loads. */
async function snapshotRendered(url: string) {
	if (gaveUp(url) || statuses.get(url) === "ready") return;
	try {
		const image = new Image();
		image.src = `${url}&r=1`;
		await image.decode();
	} catch {
		// The cards' own <img>s report a load that fails.
	}
	if (!gaveUp(url)) setStatus(url, "ready");
}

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

// One observer for every card on the page, not one each.
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | undefined;

function subscribeToTheme(onChange: () => void) {
	themeListeners.add(onChange);
	themeObserver ??= new MutationObserver(() => themeListeners.forEach((listener) => listener()));
	if (themeListeners.size === 1) themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-style-theme", "data-style-theme-revision"] });
	return () => {
		themeListeners.delete(onChange);
		if (themeListeners.size === 0) themeObserver?.disconnect();
	};
}

const themeSnapshot = () => {
	const { theme, styleTheme = "", styleThemeRevision } = document.documentElement.dataset;
	return `${theme === "light" ? "light" : "dark"}|${styleTheme}${styleThemeRevision ? `@${styleThemeRevision}` : ""}`;
};

/**
 * The job the hidden window renders for a card. Another host's artifact is read through its proxy's
 * artifact origin, the same read-only URL the live card frames, and its snapshot is kept with the
 * account's, cleared on sign-out.
 */
function snapshotJob(row: ArtifactRow, appearance: string, size: ArtifactSnapshotSize | undefined): ArtifactSnapshotJob {
	const [theme, styleTheme] = appearance.split("|") as ["light" | "dark", string];
	return {
		sessionId: row.sessionId,
		path: row.path,
		name: row.name,
		kind: row.kind,
		updatedAt: row.updatedAt,
		inlineUrl: row.inlineUrl,
		rawUrl: row.rawUrl,
		previewUrl: row.previewUrl,
		sessionTitle: row.sessionTitle,
		cloud: row.cloud ? { orgId: row.cloud.orgId } : undefined,
		hostId: row.hostId,
		theme,
		styleTheme,
		size,
	};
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
export function ArtifactSnapshotThumbnail({ row, previewLive = true, size }: {
	row: ArtifactRow;
	previewLive?: boolean;
	/** The card's shape, which the snapshot is rendered in; 16:9 by default. */
	size?: ArtifactSnapshotSize;
}) {
	const appearance = useSyncExternalStore(subscribeToTheme, themeSnapshot);
	const job = snapshotJob(row, appearance, size);
	const url = artifactSnapshotUrl(job);
	const subscribe = useCallback((listener: () => void) => statusSignal.subscribe(url, listener), [url]);
	const status = useSyncExternalStore(subscribe, () => statuses.get(url));
	const page = row.kind === "html";
	const live = useLiveLease(liveKey(job), page && status === "missing" && previewLive);
	if (status === "missing") return <PendingThumbnail job={job} live={!page || live} previewLive={previewLive} row={row} url={url} />;
	return (
		<span className="pointer-events-none absolute inset-0 block overflow-hidden bg-[var(--solid-muted,var(--muted))]" aria-hidden="true">
			<img
				alt=""
				className="size-full object-cover object-top"
				decoding="async"
				draggable={false}
				loading="lazy"
				onError={() => snapshotMissing(url)}
				src={status === "ready" ? `${url}&r=1` : url}
			/>
		</span>
	);
}

/**
 * A card whose snapshot is not cached yet: the live preview, which asks for its snapshot once it
 * has been drawn on screen for a while, or, while another card draws the page live, the file's
 * icon, which asks once it has been on screen for a while.
 */
function PendingThumbnail({ row, previewLive, live, job, url }: { row: ArtifactRow; previewLive: boolean; live: boolean; job: ArtifactSnapshotJob; url: string }) {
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
				if (ok) void snapshotRendered(url);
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
			{live ? <ArtifactThumbnail pageHeight={artifactSnapshotDimensions(job).pageHeight} row={row} previewLive={previewLive} /> : <ArtifactIconPlaceholder row={row} />}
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

/**
 * A chat turn's or the Summary's 5:4 artifact tile. A local HTML page shows its shared 5:4
 * snapshot, so every tile of it shows one picture and at most one runs the page; every other
 * kind, and a Cloud or another host's page, draws live as before.
 */
export function ArtifactTileThumbnail({ row, previewLive = true }: { row: ArtifactRow; previewLive?: boolean }) {
	const local = !row.cloud && (!row.hostId || row.hostId === LOCAL_HOST);
	if (row.kind === "html" && local) return <ArtifactSnapshotThumbnail previewLive={previewLive} row={row} size="5:4" />;
	return <ArtifactThumbnail pageHeight={artifactSnapshotDimensions({ size: "5:4" }).pageHeight} previewLive={previewLive} row={row} />;
}
