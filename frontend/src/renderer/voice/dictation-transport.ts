import { aoBridge } from "../lib/bridge";
import { isMacPlatform } from "../lib/platform";
import { createDictationRouter, createLocalDictation, usesLocalDictation } from "./local-dictation";
import { openMicrophone } from "./mic-capture";
import { downloadedRepos } from "./model-cache";
import { getVoiceSettings } from "./voice-settings-client";
import { loadWhisperModel, transcribe } from "./whisper-client";

/**
 * Dictation for the shell renderer: on macOS the system's recognizer (the
 * native helper) until the person picks a local model; everywhere else, and on
 * a Mac with a model chosen, a downloaded Whisper model on this computer.
 */
export const localDictation = createLocalDictation({
	getSettings: getVoiceSettings,
	systemLanguage: () => (typeof navigator === "undefined" ? null : navigator.language || null),
	isDownloaded: async (repo) => (await downloadedRepos([repo])).has(repo),
	openMicrophone,
	warm: (repo) => loadWhisperModel(repo),
	transcribe,
	setInterval: (callback, ms) => window.setInterval(callback, ms),
	clearInterval: (handle) => window.clearInterval(handle as number),
});

export const dictationTransport = createDictationRouter(aoBridge.dictation, localDictation, async () =>
	usesLocalDictation(await getVoiceSettings(), isMacPlatform()),
);
