import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { coerceVoiceSettings, DEFAULT_VOICE_SETTINGS, type VoiceSettings } from "../shared/voice-settings";

/**
 * Device-local voice preferences persisted as one small JSON file under the AO
 * data dir. A read that fails (first run, or a file someone deleted) falls back
 * to the defaults rather than throwing, so opening Settings never blocks on it.
 */
export class VoiceSettingsStore {
	private pendingWrite: Promise<void> = Promise.resolve();

	constructor(private readonly file: string) {}

	async read(): Promise<VoiceSettings> {
		try {
			return coerceVoiceSettings(JSON.parse(await readFile(this.file, "utf8")));
		} catch {
			return { ...DEFAULT_VOICE_SETTINGS };
		}
	}

	/** Merges a partial change over what is stored and returns the result. */
	write(patch: Partial<VoiceSettings>): Promise<VoiceSettings> {
		const result = this.pendingWrite.then(() => this.persist(patch));
		this.pendingWrite = result.then(() => undefined, () => undefined);
		return result;
	}

	private async persist(patch: Partial<VoiceSettings>): Promise<VoiceSettings> {
		const next = coerceVoiceSettings({ ...(await this.read()), ...patch });
		await mkdir(path.dirname(this.file), { recursive: true });
		const temporary = `${this.file}.tmp`;
		await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		await rename(temporary, this.file);
		return next;
	}
}
