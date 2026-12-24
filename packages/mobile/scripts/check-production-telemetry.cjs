// Used by the native production build and by the production OTA preflight.
function checkProductionTelemetry() {
	if (!process.env.EXPO_PUBLIC_POSTHOG_KEY?.trim()) {
		throw new Error("EXPO_PUBLIC_POSTHOG_KEY is required in the EAS production environment");
	}
	if (process.env.EXPO_PUBLIC_AO_OFFICIAL_BUILD !== "true") {
		throw new Error("EXPO_PUBLIC_AO_OFFICIAL_BUILD=true is required in the EAS production environment");
	}
}

module.exports = checkProductionTelemetry;
if (require.main === module) checkProductionTelemetry();
