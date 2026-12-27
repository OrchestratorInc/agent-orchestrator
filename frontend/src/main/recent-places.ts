import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseRecentPlaces, type RecentPlaces } from "../shared/recent-places";

const RECENT_PLACES_FILENAME = "recent-places.json";

export function readRecentPlaces(dir: string): RecentPlaces | null {
	try {
		return parseRecentPlaces(JSON.parse(readFileSync(path.join(dir, RECENT_PLACES_FILENAME), "utf8")));
	} catch {
		return null;
	}
}

export function writeRecentPlaces(dir: string, value: unknown): void {
	const places = parseRecentPlaces(value);
	if (!places) return;
	try {
		mkdirSync(dir, { recursive: true });
		const target = path.join(dir, RECENT_PLACES_FILENAME);
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(places), { encoding: "utf8", mode: 0o600 });
		renameSync(tmp, target);
	} catch (error) {
		console.warn("AO: failed to save recent places:", error);
	}
}
