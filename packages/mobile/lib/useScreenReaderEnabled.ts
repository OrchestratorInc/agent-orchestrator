import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";

/** Whether VoiceOver or TalkBack is on, or undefined until known. */
export function useScreenReaderEnabled(): boolean | undefined {
	const [enabled, setEnabled] = useState<boolean | undefined>(undefined);
	useEffect(() => {
		let live = true;
		const subscription = AccessibilityInfo.addEventListener("screenReaderChanged", (value) => {
			if (live) setEnabled(value);
		});
		void AccessibilityInfo.isScreenReaderEnabled().then((value) => {
			if (live) setEnabled((current) => current ?? value);
		}, () => {});
		return () => { live = false; subscription.remove(); };
	}, []);
	return enabled;
}
