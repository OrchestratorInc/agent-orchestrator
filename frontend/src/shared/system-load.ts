/** One reading of how busy this computer is, from the main process (`systemLoad:read`). */
export interface SystemLoadReading {
	memory: {
		/** Memory used, in percent (0 to 100). */
		usedPct: number;
		/** macOS memory pressure level, when the system reports one. */
		pressure?: "normal" | "warn" | "critical";
		/** "pressure" when counted like Activity Monitor (macOS), "free" when from free memory. */
		source: "pressure" | "free";
	};
	/** Electron powerMonitor's on-battery answer; undefined when it cannot tell. */
	onBattery?: boolean;
	/** macOS thermal state; undefined elsewhere or when unknown. */
	thermal?: "nominal" | "fair" | "serious" | "critical";
	/** Epoch milliseconds the reading was taken. */
	readAt: number;
}
