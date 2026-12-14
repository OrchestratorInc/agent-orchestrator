/**
 * Microphone choices for dictation. The browser gives an unlabelled list until
 * the page holds microphone permission, so an entry can fall back to a numbered
 * name; once permission is granted the labels fill in.
 */

export type RawAudioInput = { deviceId: string; label: string };

export type MicrophoneOption = RawAudioInput & {
	/** The input the system follows when the setting is "System default". */
	isDefault: boolean;
};

/** The system default is `deviceId === "default"`, or the first input otherwise. */
export function listMicrophones(inputs: readonly RawAudioInput[]): MicrophoneOption[] {
	const defaultIndex = Math.max(
		0,
		inputs.findIndex((input) => input.deviceId === "default"),
	);
	return inputs.map((input, index) => {
		const fallback = `Microphone ${index + 1}`;
		return {
			deviceId: input.deviceId,
			label: input.label.trim() || fallback,
			isDefault: index === defaultIndex,
		};
	});
}

/**
 * The device to open for a stored preference: the chosen one while it still
 * exists, the system default when nothing is chosen or it went away. Returns
 * null only when there are no inputs at all.
 */
export function resolveMicrophoneId(
	storedId: string | null,
	microphones: readonly MicrophoneOption[],
): string | null {
	if (microphones.length === 0) return null;
	if (storedId && microphones.some((microphone) => microphone.deviceId === storedId)) return storedId;
	return microphones.find((microphone) => microphone.isDefault)?.deviceId ?? microphones[0].deviceId;
}
