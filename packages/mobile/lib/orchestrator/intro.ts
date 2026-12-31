import AsyncStorage from "@react-native-async-storage/async-storage";

// Whether this phone has shown the one-time "orchestrators are here" sheet.
// Marked when it is shown, not when it is closed, so a crash or a swipe away
// never brings it back.

const KEY = "ao.orchestratorIntroSeen";
let claimed = false;

/** True once, the first time it is asked on a phone that has never shown the intro. Not claimed when it is no longer wanted. */
export async function claimOrchestratorIntro(wanted: () => boolean = () => true): Promise<boolean> {
	if (claimed) return false;
	claimed = true;
	try {
		if (await AsyncStorage.getItem(KEY)) return false;
		if (!wanted()) {
			claimed = false;
			return false;
		}
		void AsyncStorage.setItem(KEY, "1").catch(() => {});
		return true;
	} catch {
		return false;
	}
}

/** For tests. */
export function resetOrchestratorIntroForTests(): void {
	claimed = false;
}
