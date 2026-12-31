import { Geist_400Regular } from "@expo-google-fonts/geist/400Regular";
import { Geist_500Medium } from "@expo-google-fonts/geist/500Medium";
import { Geist_600SemiBold } from "@expo-google-fonts/geist/600SemiBold";
import { Geist_700Bold } from "@expo-google-fonts/geist/700Bold";
import type { FontSource } from "expo-font";
import { font } from "./tokens";

/**
 * The app's text family, Geist, loaded under the splash. The keys
 * are the aliases in tokens' `font`, which React Native text resolves; SwiftUI
 * text finds the same files by their PostScript names (see `swiftUIFont.ts`).
 */
export const appFonts: Record<string, FontSource> = {
	[font.regular]: Geist_400Regular,
	[font.medium]: Geist_500Medium,
	[font.semibold]: Geist_600SemiBold,
	[font.bold]: Geist_700Bold,
};
