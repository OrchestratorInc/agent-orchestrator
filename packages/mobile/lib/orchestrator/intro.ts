import AsyncStorage from "@react-native-async-storage/async-storage";

// Whether this phone has had its one-time Orchestrator V2 offer.
// Marked when it is shown, not when it is closed, so a crash or a swipe away
// never brings it back.

const KEY = "ao.orchestratorIntroSeen";
let claimed = false;
let seen = false;

/** Rules the offer out from now on, even while a claim is still reading storage. */
export function markOrchestratorIntroSeen(): void {
	seen = true;
	void AsyncStorage.setItem(KEY, "1").catch(() => {});
}

/** True once, the first time it is asked on a phone that has never shown the intro. Not claimed when it is no longer wanted. */
export async function claimOrchestratorIntro(wanted: () => boolean = () => true): Promise<boolean> {
	if (claimed || seen) return false;
	claimed = true;
	try {
		if (await AsyncStorage.getItem(KEY) || seen) return false;
		if (!wanted()) {
			claimed = false;
			return false;
		}
		markOrchestratorIntroSeen();
		return true;
	} catch {
		return false;
	}
}

/** For tests. */
export function resetOrchestratorIntroForTests(): void {
	claimed = false;
	seen = false;
}
