/** What a failed artifact save says; the renderer matches these to translate them, since IPC keeps only the message. */
export const ARTIFACT_SAVE_ERRORS = {
	interrupted: "The download was interrupted",
	changed: "The file changed before it was saved",
	busy: "Another save is still writing this file",
	noSpace: "Not enough free disk space to copy the artifact",
} as const;
