import { useEffect, useState } from "react";
import {
	getFiletypeFromFileName,
	getHighlighterIfLoaded,
	preloadHighlighter,
	type SupportedLanguages,
} from "@pierre/diffs";
import { PIERRE_HIGHLIGHTER } from "../components/diffs/pierreTheme";
import { filePathBasename } from "../../shared/local-file";

const PIERRE_FILE_THEMES = { dark: "github-dark", light: "github-light" } as const;
const PIERRE_FILE_THEME_NAMES = [PIERRE_FILE_THEMES.dark, PIERRE_FILE_THEMES.light] as const;

export function pierreFileLanguage(path: string): SupportedLanguages {
	const detected = getFiletypeFromFileName(path);
	if (detected !== "text") return detected;
	const base = filePathBasename(path).toLowerCase();
	if (base === "containerfile" || base.startsWith("containerfile.")) return "dockerfile";
	return detected;
}

/**
 * Starts resolving the selected file's Shiki grammar while its contents are
 * still loading. Pierre can render plain text before its lazy highlighter is
 * ready; waiting for this signal prevents that first unhighlighted paint.
 * A failed grammar load still settles so unsupported files remain readable.
 */
export function usePierreFileHighlightReady(path: string | null): boolean {
	const language: SupportedLanguages | null = path ? pierreFileLanguage(path) : null;
	const [settledLanguage, setSettledLanguage] = useState<SupportedLanguages | null>(null);
	const loaded = language == null || getHighlighterIfLoaded({ lang: language, theme: PIERRE_FILE_THEMES }) != null;
	const ready = loaded || settledLanguage === language;

	useEffect(() => {
		if (language == null || ready) return;
		let active = true;
		void preloadHighlighter({
			langs: [language],
			preferredHighlighter: PIERRE_HIGHLIGHTER,
			themes: [...PIERRE_FILE_THEME_NAMES],
		})
			.catch((error: unknown) => {
				console.warn(`files: could not preload syntax grammar ${language}`, error);
			})
			.finally(() => {
				if (active) setSettledLanguage(language);
			});
		return () => {
			active = false;
		};
	}, [language, ready]);

	return ready;
}
