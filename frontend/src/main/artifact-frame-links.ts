import { artifactFrameExternalLink } from "./render-frame-guard";

/** A link an artifact page framed in the app followed, refused by the app's frame-src. */
export type ArtifactFrameLink = {
	/** Where the link goes. */
	url: string;
	/** The page the link was followed from: the frame's URL before it moved. */
	frameUrl: string;
};

type Frame = { url: string; processId: number; routingId: number; parent: Frame | null };

/** The parts of the shell's WebContents this watches. */
export type ArtifactFrameLinkSource = {
	mainFrame: Frame;
	on(event: "did-start-navigation", listener: (details: { url: string; isMainFrame: boolean; isSameDocument: boolean; frame: Frame | null; initiator?: Frame | null }) => void): unknown;
	on(event: "did-fail-provisional-load", listener: (event: unknown, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => void): unknown;
};

/** Chromium's net::ERR_BLOCKED_BY_CSP. */
const ERR_BLOCKED_BY_CSP = -30;
/** How long a started navigation waits for its refusal before it is forgotten. */
const PENDING_MS = 10_000;

const sameFrame = (a: Frame | null | undefined, b: Frame) => !!a && a.processId === b.processId && a.routingId === b.routingId;

/**
 * Reports links followed by an artifact page the app frames (a shared link's
 * file, a cloud session's file) to another site. Their hosts sandbox them
 * without popups, so a link can only move the page's own frame, and the
 * renderer's frame-src refuses the site: the frame shows an error and no
 * event that could stop it (will-frame-navigate) ever fires. A navigation is
 * noted when it starts, while the frame still shows the page, and reported
 * only once frame-src has refused it, so a site the policy allows (and the
 * frame shows) is never reported. The renderer decides whether to open it:
 * only for the frame the person is using, and then reloads the page.
 */
export function watchArtifactFrameLinks(contents: ArtifactFrameLinkSource, report: (link: ArtifactFrameLink) => void, now: () => number = Date.now): void {
	const pending = new Map<string, { frameUrl: string; at: number }>();
	contents.on("did-start-navigation", (details) => {
		if (details.isMainFrame || details.isSameDocument || !details.frame) return;
		const app = contents.mainFrame;
		// Only the app's own frames: a frame inside a page answers to that page's policy.
		if (!sameFrame(details.frame.parent, app)) return;
		// The app moving its frame (a new link, a reload) is not the page following a link.
		if (sameFrame(details.initiator, app)) return;
		const frameUrl = details.frame.url;
		if (artifactFrameExternalLink(frameUrl, details.url) === undefined) return;
		const at = now();
		for (const [url, entry] of pending) if (at - entry.at > PENDING_MS) pending.delete(url);
		pending.set(details.url, { frameUrl, at });
	});
	contents.on("did-fail-provisional-load", (_event, errorCode, _description, validatedURL, isMainFrame) => {
		if (isMainFrame) return;
		const entry = pending.get(validatedURL);
		if (!entry) return;
		pending.delete(validatedURL);
		if (errorCode !== ERR_BLOCKED_BY_CSP || now() - entry.at > PENDING_MS) return;
		const url = artifactFrameExternalLink(entry.frameUrl, validatedURL);
		if (url) report({ url, frameUrl: entry.frameUrl });
	});
}
