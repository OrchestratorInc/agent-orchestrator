import AsyncStorage from "@react-native-async-storage/async-storage";
import { Directory, File, Paths } from "expo-file-system";
import { useCallback, useEffect, useState } from "react";
import { getProject } from "./api";
import { hostedProjectKey, type HostedProject } from "./hostedRows";
import { repositoryOwnerAvatar } from "./repoAvatar";
import { useApp } from "./store";

// Each project's repository owner picture, loaded the way desktop's sidebar
// loads it (frontend/src/renderer/hooks/useProjectAvatars.ts): the project's
// last picture URL is remembered, so the first paint does not wait for its
// details; the picture itself is kept on disk, so a launch draws it with no
// network request, offline too; and each picture is fetched again once per
// launch, so an owner's new picture replaces the kept one.

/** Project key -> its last picture URL. */
const URLS_KEY = "ao.projectAvatarUrls";
const DIRECTORY = "project-avatars";
const RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;

let stored: Record<string, string> | null = null;
let storedLoad: Promise<void> | null = null;
/** This launch's answers from project details: a URL, or null for none. */
const resolved = new Map<string, string | null>();
const pendingDetails = new Set<string>();
/** Picture URL -> its file's URI, once on disk. */
const files = new Map<string, string>();
const fetchedThisLaunch = new Set<string>();
/** Picture URL -> how many mounted lists show it. */
const shown = new Map<string, number>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

function loadStored(): Promise<void> {
	storedLoad ??= AsyncStorage.getItem(URLS_KEY)
		.then((raw) => {
			const parsed: unknown = raw ? JSON.parse(raw) : {};
			stored = parsed && typeof parsed === "object"
				? Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
				: {};
		})
		.catch(() => { stored = {}; })
		.finally(notify);
	return storedLoad;
}

/** Saves a project's URL over the remembered ones, once those are read: before, it would save over them all. */
function remember(key: string, url: string | null) {
	void loadStored().then(() => {
		const next = { ...stored };
		if (url) next[key] = url;
		else delete next[key];
		stored = next;
		return AsyncStorage.setItem(URLS_KEY, JSON.stringify(next));
	}).catch(() => {});
}

/** The picture's file name: a hash of its URL, so a new picture gets a new file. */
export function avatarFileName(url: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < url.length; index++) hash = Math.imul(hash ^ url.charCodeAt(index), 0x01000193);
	return `${(hash >>> 0).toString(16).padStart(8, "0")}-${url.length}`;
}

function directory(): Directory {
	const dir = new Directory(Paths.cache, DIRECTORY);
	if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
	return dir;
}

/** The picture's file, when it is already on disk. */
function keptFile(url: string): string | undefined {
	const known = files.get(url);
	if (known) return known;
	try {
		const file = new File(directory(), avatarFileName(url));
		if (!(file.exists && (file.size ?? 0) > 0)) return undefined;
		files.set(url, file.uri);
		return file.uri;
	} catch {
		return undefined;
	}
}

/** Fetches the picture to disk, once per launch; a failure keeps the kept file, or tries again when there is none. */
function fetchPicture(url: string) {
	if (fetchedThisLaunch.has(url)) return;
	fetchedThisLaunch.add(url);
	download(url, RETRY_MS);
}

function download(url: string, retryMs: number) {
	void (async () => {
		const dir = directory();
		const partial = new File(dir, `${avatarFileName(url)}.part`);
		if (partial.exists) partial.delete();
		const downloaded = await File.downloadFileAsync(url, partial, { idempotent: true });
		if (!((downloaded.size ?? 0) > 0)) throw new Error("empty picture");
		const target = new File(dir, avatarFileName(url));
		// The same picture as the kept one stays put: replacing it would pull the
		// file from under a square drawing it. Same bytes, not same size: an
		// owner's new picture can be the old one's size.
		if (target.exists && target.size === downloaded.size && target.md5 != null && target.md5 === downloaded.md5) {
			downloaded.delete();
			return;
		}
		downloaded.moveSync(target, { overwrite: true });
		files.set(url, target.uri);
		notify();
	})().catch(() => {
		if (keptFile(url)) return;
		setTimeout(() => {
			if (shown.has(url)) download(url, Math.min(retryMs * 2, MAX_RETRY_MS));
			else fetchedThisLaunch.delete(url);
		}, retryMs);
	});
}

/**
 * Forgets a kept picture that failed to draw, so the next launch fetches it
 * again rather than keeping a broken file.
 */
export function forgetProjectAvatar(uri: string) {
	for (const [url, fileUri] of files) {
		if (fileUri !== uri) continue;
		files.delete(url);
		try { new File(uri).delete(); } catch { /* already gone */ }
	}
}

/**
 * The picture to draw for each project, keyed like the rows
 * (`hostedProjectKey`): its file on disk, once kept. Never the URL itself:
 * an image drawn from the network can wait minutes on a GitHub address that
 * doesn't answer (RN Android's image client has no connect timeout), while
 * the download gives up on one in seconds and tries the next. The initials
 * show until the file is there. A Cloud
 * project carries its repository in the list; a machine's project's comes
 * from its details, read once per launch, with GitHub's current owner and
 * id-based picture when the daemon has them. A project whose details can't be
 * read (an offline machine) keeps its last URL.
 */
export function useProjectAvatars(projects: readonly HostedProject[], size: number): ReadonlyMap<string, string> {
	const { configForHost } = useApp();
	const [, setVersion] = useState(0);
	const bump = useCallback(() => setVersion((version) => version + 1), []);
	useEffect(() => {
		listeners.add(bump);
		void loadStored();
		return () => { listeners.delete(bump); };
	}, [bump]);

	const wanted = projects.map((project) => [hostedProjectKey(project), project] as const);
	// Whether each machine's connection is known yet is part of the key: at
	// launch none is, and the board's next poll re-renders once they are.
	const missingKey = wanted
		.filter(([key]) => !resolved.has(key) && !pendingDetails.has(key))
		.map(([key, project]) => `${key}${configForHost(project.hostId) ? "+" : "-"}`)
		.join("|");

	useEffect(() => {
		let answered = false;
		for (const [key, project] of wanted) {
			if (resolved.has(key) || pendingDetails.has(key)) continue;
			if (project.repo) {
				const url = repositoryOwnerAvatar(project.repo, size)?.url ?? null;
				resolved.set(key, url);
				remember(key, url);
				answered = true;
				continue;
			}
			const config = configForHost(project.hostId);
			if (!config) continue;
			pendingDetails.add(key);
			getProject(config, project.id)
				.then((detail) => {
					const url = detail.repo
						? repositoryOwnerAvatar(detail.repo, size, { repo: detail.canonicalRepo, ownerAvatarUrl: detail.canonicalOwnerAvatarUrl })?.url ?? null
						: null;
					resolved.set(key, url);
					remember(key, url);
				})
				.catch(() => undefined)
				.finally(() => {
					pendingDetails.delete(key);
					notify();
				});
		}
		// A Cloud project's URL came from its row, after this render read none.
		if (answered) notify();
		// eslint-disable-next-line react-hooks/exhaustive-deps -- missingKey covers the projects still to read
	}, [missingKey, configForHost, size]);

	const pictures = new Map<string, string>();
	const urls = new Set<string>();
	for (const [key] of wanted) {
		const url = resolved.has(key) ? resolved.get(key) : stored?.[key];
		if (!url) continue;
		urls.add(url);
		const file = keptFile(url);
		if (file) pictures.set(key, file);
	}
	const urlsKey = [...urls].sort().join("\n");
	useEffect(() => {
		if (!urlsKey) return;
		const showing = urlsKey.split("\n");
		for (const url of showing) {
			shown.set(url, (shown.get(url) ?? 0) + 1);
			fetchPicture(url);
		}
		return () => {
			for (const url of showing) {
				const left = (shown.get(url) ?? 1) - 1;
				if (left > 0) shown.set(url, left);
				else shown.delete(url);
			}
		};
	}, [urlsKey]);
	return pictures;
}
