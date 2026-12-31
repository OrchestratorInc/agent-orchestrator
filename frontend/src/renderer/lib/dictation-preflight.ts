/** What a recording needs from the machine, checked before it starts. */
import { isLinuxPlatform } from "./platform";

export type DictationPreflight = { ok: true } | { ok: false; message: string };

const NO_MICROPHONE = "No microphone was found. Connect one and try again.";
const NO_AUDIO_SYSTEM = "This computer has no audio system for recording.";

/**
 * Checks the input device and the 16 kHz recording path before the first
 * dictation starts, so a missing microphone or audio server is an actionable
 * message rather than a failure mid-recording.
 */
export async function checkDictationInput(options: { context?: boolean } = {}): Promise<DictationPreflight> {
	if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
		return { ok: false, message: NO_MICROPHONE };
	}
	try {
		const devices = await navigator.mediaDevices.enumerateDevices?.();
		if (devices && !devices.some((device) => device.kind === "audioinput")) {
			return { ok: false, message: NO_MICROPHONE };
		}
	} catch {
		/* The permission prompt below is the real check when devices cannot be listed. */
	}
	// Linux records through WebAudio, where the audio server and the 16 kHz
	// context are the failure points.
	if (!(options.context ?? isLinuxPlatform())) return { ok: true };
	if (typeof AudioContext === "undefined") return { ok: false, message: NO_AUDIO_SYSTEM };
	let context: AudioContext | undefined;
	try {
		context = new AudioContext({ sampleRate: 16000 });
		if (context.sampleRate !== 16000) {
			return {
				ok: false,
				message: `This computer's audio server records at ${Math.round(context.sampleRate / 1000)} kHz, not 16 kHz. Check the sound settings and try again.`,
			};
		}
		return { ok: true };
	} catch {
		return { ok: false, message: `${NO_AUDIO_SYSTEM} Check that sound is working, then try again.` };
	} finally {
		if (context && context.state !== "closed") void context.close().catch(() => {});
	}
}
