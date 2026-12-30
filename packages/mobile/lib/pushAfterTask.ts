import AsyncStorage from "@react-native-async-storage/async-storage";
import { Alert } from "react-native";
import { askForPushPermission, shouldOfferPushPrompt } from "./push";
import { MOBILE_EVENTS } from "./telemetry/events";
import { mobileTelemetry } from "./telemetry/runtime";

// Once per install: a reinstall forgets the OS answer too, so it may ask again.
export const ASKED_AFTER_TASK_KEY = "ao.push.askedAfterTask";
// Lets the chat's page finish coming in before the alert covers it.
const SETTLE_MS = 600;
let checking = false;

/**
 * The second chance for a phone that said Not Now in onboarding (or never saw
 * it): right after its first task starts, when a notification has an obvious
 * use. Asked at most once; a phone that already answered the OS is never asked.
 */
export async function offerPushAfterTask(wait: (ms: number) => Promise<void> = delay): Promise<void> {
	// A second task started while this one checks or asks never asks too.
	if (checking) return;
	checking = true;
	try {
		if (await AsyncStorage.getItem(ASKED_AFTER_TASK_KEY).catch(() => "1")) return;
		if (!await shouldOfferPushPrompt().catch(() => false)) return;
		await AsyncStorage.setItem(ASKED_AFTER_TASK_KEY, "1");
		await wait(SETTLE_MS);
		// Answered meanwhile (pairing asks the OS itself): nothing left to offer.
		if (!await shouldOfferPushPrompt().catch(() => false)) return;
		await ask();
	} finally {
		checking = false;
	}
}

async function ask(): Promise<void> {
	const choice = await new Promise<"allow" | "not_now">((resolve) => {
		Alert.alert(
			"Get notified when this finishes?",
			"You'll hear when it's done or needs your approval.",
			[
				{ text: "Not Now", style: "cancel", onPress: () => resolve("not_now") },
				{ text: "Notify Me", style: "default", isPreferred: true, onPress: () => resolve("allow") },
			],
			{ cancelable: true, onDismiss: () => resolve("not_now") },
		);
	});
	const granted = choice === "allow" ? await askForPushPermission().catch(() => false) : false;
	mobileTelemetry()?.capture(MOBILE_EVENTS.pushPromptAnswered, { choice, granted, from: "first_task" });
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
