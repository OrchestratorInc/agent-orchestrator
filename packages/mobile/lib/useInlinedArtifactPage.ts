import { useEffect, useState } from "react";
import { artifactBytesUrl, getArtifactText } from "./api";
import { accessLost } from "./artifactFrames";
import type { ArtifactsBackend } from "./artifactsBackend";
import { CARD_PAGE_LIMITS, inlineArtifactPage, type ArtifactAssetLoader, type InlineLimits } from "./artifactPageInliner";
import { cachedArtifactPage } from "./artifactPageCache";
import { authHeaders, type ServerConfig } from "./config";
import { request } from "./request";

/** One linked file of an artifact page, read whole. */
const ASSET_TIMEOUT_MS = 30_000;

/** Reads the files a session's artifact pages link, with the Bearer header. */
export function artifactAssetLoader(config: ServerConfig, sessionId: string, signal?: AbortSignal): ArtifactAssetLoader {
	return {
		text: (path) => getArtifactText(config, sessionId, path, { signal }).catch((error) => { if (signal) throw error; return undefined; }),
		asset: async (path, maxBytes) => {
			const url = artifactBytesUrl(config, sessionId, path);
			if (!url) return undefined;
			try {
				const read = await request(url, { signal, headers: authHeaders(config), timeoutMs: ASSET_TIMEOUT_MS }, async (res) => {
					if (!res.ok && signal) throw Object.assign(new Error("Card asset unavailable"), { status: res.status });
					if (!res.ok) return undefined;
					const declared = Number(res.headers.get("content-length"));
					// Too large to inline: say so without reading it into memory.
					if (declared > maxBytes) {
						void res.body?.cancel().catch(() => {});
						return { declared };
					}
					return { blob: await res.blob() };
				});
				if (!read) return undefined;
				if (!read.blob) return { uri: "", bytes: read.declared };
				const blob = read.blob;
				if (blob.size > maxBytes) return { uri: "", bytes: blob.size };
				const uri = await new Promise<string>((resolve, reject) => {
					const reader = new FileReader();
					reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("unreadable"));
					reader.onerror = () => reject(reader.error ?? new Error("unreadable"));
					reader.readAsDataURL(blob);
				});
				return { uri, bytes: blob.size };
			} catch (error) {
				if (signal) throw error;
				return undefined;
			}
		},
	};
}

/**
 * The HTML artifact page at `path` with the files it links inlined (see
 * artifactPageInliner for why). `version` (the file's modified time) re-reads
 * a rewritten page; without one the page is read afresh on each mount.
 * `failed` asks the caller to fall back to the page's URL.
 */
export function useInlinedArtifactPage({ linked, preparedPage, preservePreview, enabled, backend, sessionId, path, version, signal, limits = CARD_PAGE_LIMITS }: {
	linked?(path: string): boolean;
	preparedPage?: Promise<string>;
	preservePreview?: boolean;
	enabled: boolean;
	/** The machine's daemon or Orchestrator Cloud (artifactsBackend.ts). */
	backend: ArtifactsBackend | null | undefined;
	sessionId: string;
	path: string;
	version?: string;
	signal?: AbortSignal;
	/** How much of the files it links the page takes in: a card's is small. */
	limits?: InlineLimits;
}): { html?: string; failed: boolean; error?: unknown } {
	const page = `${backend?.key ?? ""}|${sessionId}|${path}|${limits.name}`;
	const key = `${page}|${version ?? ""}`;
	const [state, setState] = useState<{ key: string; html?: string; failed: boolean; error?: unknown }>({ key: "", failed: false });
	const active = enabled && Boolean(backend);
	useEffect(() => {
		if (!active || !backend) return;
		let live = true;
		// A page with no known version is read on every mount (see cachedArtifactPage).
		cachedArtifactPage(page, version, async () => {
			// The page as the desktop frames it (a daemon writes AO's theme in).
			const html = await (preparedPage ?? backend.page(sessionId, path, signal));
			if (signal?.aborted) throw new Error("Cancelled");
			const loader = backend.assetLoader(sessionId, signal);
			async function read<T>(dependency: string, load: () => Promise<T>) {
				if (linked && !linked(dependency)) return undefined;
				try {
					return await load();
				} catch (error) {
					if (signal?.aborted || accessLost(error) === "session" || (error instanceof Error && error.name === "AbortError")) throw error;
					if (preservePreview) throw new Error("Incomplete artifact preview");
					return undefined;
				}
			}
			return (await inlineArtifactPage(html, path, {
				text: (file) => read(file, () => loader.text(file)),
				asset: (file, max) => read(file, () => loader.asset(file, max)),
			}, sessionId, limits)).html;
		})
			.then((html) => { if (live) setState({ key, html, failed: false }); })
			.catch((error) => { if (live) setState({ key, failed: true, error }); });
		return () => { live = false; };
	}, [active, backend, key, limits, linked, page, path, preparedPage, preservePreview, sessionId, signal, version]);
	if (!active || state.key !== key) return { failed: false };
	return { html: state.html, failed: state.failed, error: state.error };
}
