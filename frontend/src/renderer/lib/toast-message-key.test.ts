// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createAppI18n } from "../i18n/instance";
import { toastMessageKey } from "./toast-message-key";

describe("toastMessageKey", () => {
	const english = createAppI18n("en", { en: { "shell.copyFailed": "Could not copy", "shell.renameFailed": "Could not rename {{name}}", "editor.openInTarget": "Open in {{name}}", "tiny": "{{a}} {{b}}", "files.count_other": "{{count}} files changed in {{name}}" } as never });

	it("finds the key of a fixed title", () => {
		expect(toastMessageKey("Could not copy", english)).toBe("shell.copyFailed");
	});

	it("finds the key of a title with a name filled in, without keeping the name", () => {
		expect(toastMessageKey("Could not rename billing-service", english)).toBe("shell.renameFailed");
		expect(toastMessageKey("Open in Visual Studio Code", english)).toBe("editor.openInTarget");
		expect(toastMessageKey("12 files changed in api", english)).toBe("files.count_other");
	});

	it("has no key for text that is not a catalog message", () => {
		expect(toastMessageKey("ENOENT: no such file or directory, open '/Users/me/notes.txt'", english)).toBeUndefined();
		expect(toastMessageKey("", english)).toBeUndefined();
		// A template that is nearly all placeholder would match anything.
		expect(toastMessageKey("hello world", english)).toBeUndefined();
	});

	it("has no key for a title more than one message could have made", () => {
		const catalog = createAppI18n("en", { en: {
			"command.resumeAgent": "Resume agent",
			"inspector.resumeAgent": "Resume agent",
			"shell.copyFailed": "Could not copy",
			"browser.continueElsewhere.openIn": "Open in {{app}}",
			"editor.openInTarget": "Open in {{target}}",
			"shell.renameFailed": "Could not rename {{name}}",
			"shell.renameFailedOn": "Could not rename {{name}} on {{host}}",
		} as never });
		// Two keys with the same text.
		expect(toastMessageKey("Resume agent", catalog)).toBeUndefined();
		// Two templates that read the same.
		expect(toastMessageKey("Open in Visual Studio Code", catalog)).toBeUndefined();
		// A longer template's title also fits the shorter one.
		expect(toastMessageKey("Could not rename api on build-box", catalog)).toBeUndefined();
		// Titles only one message could have made keep their key.
		expect(toastMessageKey("Could not copy", catalog)).toBe("shell.copyFailed");
		expect(toastMessageKey("Could not rename api", catalog)).toBe("shell.renameFailed");
	});

	it("does not fall back to English for a title the app's language cannot tell apart", () => {
		const german = createAppI18n("de", {
			en: { "command.resume": "Fortsetzen" } as never,
			de: { "command.resumeAgent": "Fortsetzen", "inspector.resumeAgent": "Fortsetzen" } as never,
		});
		expect(toastMessageKey("Fortsetzen", german)).toBeUndefined();
	});

	it("reads the app's language first and falls back to English", () => {
		const german = createAppI18n("de", {
			en: { "shell.copyFailed": "Could not copy", "shell.onlyEnglish": "Only in English" } as never,
			de: { "shell.copyFailed": "Kopieren fehlgeschlagen" } as never,
		});
		expect(toastMessageKey("Kopieren fehlgeschlagen", german)).toBe("shell.copyFailed");
		expect(toastMessageKey("Only in English", german)).toBe("shell.onlyEnglish");
	});
});
