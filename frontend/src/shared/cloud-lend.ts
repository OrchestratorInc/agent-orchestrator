/** Lending this computer's screen to the person's own Cloud sessions (ADR 0010), as Settings shows it. */
export type CloudLendView = {
	/** The "My Cloud sessions" row is on. */
	screen: boolean;
	signedIn: boolean;
	/** The lend socket: connected, trying again, waiting for a new key, or not open (row off or signed out). */
	state: "connected" | "unreachable" | "no-key" | "off";
	/** Why switching the row on failed: CLOUD_LEND_SIGNED_OUT, CLOUD_LEND_NO_KEYCHAIN, or AO Cloud's refusal. */
	error?: { code: string; message: string };
};
