import AsyncStorage from "@react-native-async-storage/async-storage";
import { getSyncItem, setSyncItem } from "./syncStorage";
import {
	DEFAULT_PREFERENCE,
	DEFAULT_THEME_STYLE,
	isThemePreference,
	isThemeStyle,
	THEME_KEY,
	THEME_STYLE_KEY,
	type ThemePreference,
	type ThemeStyle,
} from "./themePreference";

// Storage side of the theme preference. Split from themePreference.ts so the
// decision logic there stays free of React Native imports and unit-testable —
// the same split as onboarding.ts / onboardingStore.ts.
//
// The preference is not a secret, so AsyncStorage (plaintext app sandbox) is
// right; SecureStore is reserved for the connection password.

/** Never throws — a storage failure reads as the default. */
export async function loadThemePreference(): Promise<ThemePreference> {
	const syncRaw = getSyncItem(THEME_KEY);
	if (syncRaw != null) return isThemePreference(syncRaw) ? syncRaw : DEFAULT_PREFERENCE;
	try {
		const raw = await AsyncStorage.getItem(THEME_KEY);
		const value = isThemePreference(raw) ? raw : DEFAULT_PREFERENCE;
		if (raw != null) setSyncItem(THEME_KEY, value);
		return value;
	} catch {
		return DEFAULT_PREFERENCE;
	}
}

export async function saveThemePreference(preference: ThemePreference): Promise<void> {
	setSyncItem(THEME_KEY, preference);
	try {
		await AsyncStorage.setItem(THEME_KEY, preference);
	} catch {
		/* a lost preference only means the picker resets next launch */
	}
}

/** Never throws; an unknown or retired theme id reads as the default. */
export async function loadThemeStyle(): Promise<ThemeStyle> {
	const syncRaw = getSyncItem(THEME_STYLE_KEY);
	if (syncRaw != null) return isThemeStyle(syncRaw) ? syncRaw : DEFAULT_THEME_STYLE;
	try {
		const raw = await AsyncStorage.getItem(THEME_STYLE_KEY);
		const value = isThemeStyle(raw) ? raw : DEFAULT_THEME_STYLE;
		if (raw != null) setSyncItem(THEME_STYLE_KEY, value);
		return value;
	} catch {
		return DEFAULT_THEME_STYLE;
	}
}

export async function saveThemeStyle(style: ThemeStyle): Promise<void> {
	setSyncItem(THEME_STYLE_KEY, style);
	try {
		await AsyncStorage.setItem(THEME_STYLE_KEY, style);
	} catch {
		/* a lost choice only means the picker resets next launch */
	}
}

export type ThemeSettings = { preference: ThemePreference; style: ThemeStyle };

/**
 * Synchronous cold-start read backed by expo-sqlite/kv-store. Returns null
 * when sync storage is unavailable or has not been populated yet (first launch
 * after upgrading from AsyncStorage), in which case `loadThemeSettings()` runs
 * once and backfills sync storage for all subsequent launches.
 */
export function readThemeSettingsSync(): ThemeSettings | null {
	const rawPref = getSyncItem(THEME_KEY);
	const rawStyle = getSyncItem(THEME_STYLE_KEY);
	if (rawPref === undefined || rawStyle === undefined) return null;
	if (rawPref === null && rawStyle === null) return null;
	return {
		preference: isThemePreference(rawPref) ? rawPref : DEFAULT_PREFERENCE,
		style: isThemeStyle(rawStyle) ? rawStyle : DEFAULT_THEME_STYLE,
	};
}

/**
 * Both stored choices, read together so the root can hold the splash until they
 * are in and the first frame already draws the user's theme. Never throws: each
 * half falls back to its default.
 */
export async function loadThemeSettings(): Promise<ThemeSettings> {
	const [preference, style] = await Promise.all([loadThemePreference(), loadThemeStyle()]);
	return { preference, style };
}
