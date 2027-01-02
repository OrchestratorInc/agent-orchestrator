import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Linking from "expo-linking";
import * as Updates from "expo-updates";

import { decodeResumeRoute, encodeResumeRoute, RESUME_ROUTE_KEY } from "./updateResume";
import { clearUpdateRestart, markUpdateRestart, openedByNewLink } from "./updateRestartMark";

// Storage side of updateResume.ts. A page path is not a secret, so AsyncStorage.

// The last page the user was on, kept current by UpdateRouteKeeper. The board
// counts: a reload can come back on an old deep link instead. Module state
// rather than React state: the reload reads it from outside any component.
let currentPage: string | null = null;

export function setCurrentPage(href: string): void {
	currentPage = href;
}

/** The link the app will come back on. expo-router reads the first on iOS and the second on Android. */
async function launchLinks(): Promise<string[]> {
	try {
		const links = [Linking.getLinkingURL(), await Linking.getInitialURL()];
		return links.filter((link): link is string => link !== null);
	} catch {
		return [];
	}
}

/**
 * Restart into the downloaded update, reopening the current page afterwards.
 * Used as the `reloadAsync` for `applyUpdate`, and for a quiet restart, which
 * passes its background and `stillWanted`, asked last, as the user may have moved
 * on while the page was saved. Without a reload the saved page is cleared again
 * so a later launch does not jump to it.
 */
export async function reloadIntoUpdate(backgroundColor?: string, stillWanted?: () => boolean): Promise<void> {
	const page = currentPage;
	try {
		if (page) await AsyncStorage.setItem(RESUME_ROUTE_KEY, encodeResumeRoute(page, Date.now()));
	} catch {
		/* losing the page only means the app reopens on the board */
	}
	const links = await launchLinks();
	if (stillWanted && !stillWanted()) {
		await AsyncStorage.removeItem(RESUME_ROUTE_KEY).catch(() => {});
		return;
	}
	markUpdateRestart(Date.now(), { background: backgroundColor ?? null, links });
	try {
		// Left alone, the reload draws white with a spinner, whatever the theme.
		await Updates.reloadAsync(
			backgroundColor ? { reloadScreenOptions: { backgroundColor, fade: true, spinner: { enabled: false } } } : undefined,
		);
	} catch (error) {
		clearUpdateRestart();
		await AsyncStorage.removeItem(RESUME_ROUTE_KEY).catch(() => {});
		throw error;
	}
}

/** The page saved by the restart, removed as it is read so it is used at most once. Never throws. */
export async function takeResumeRoute(): Promise<string | null> {
	try {
		const raw = await AsyncStorage.getItem(RESUME_ROUTE_KEY);
		if (raw !== null) await AsyncStorage.removeItem(RESUME_ROUTE_KEY);
		return openedByNewLink() ? null : decodeResumeRoute(raw, Date.now());
	} catch {
		return null;
	}
}
