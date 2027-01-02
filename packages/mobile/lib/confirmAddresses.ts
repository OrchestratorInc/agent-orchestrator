import { Alert } from "react-native";
import { endpointBaseUrl, type Endpoint } from "./endpoints";
import type { Host } from "./hosts";

const shown = (addresses: Iterable<string>) => [...addresses].map((address) => address.replace(/^(https:.*):443$/, "$1")).join(", ");

export async function confirmAddresses(saved: Pick<Host, "name" | "endpoints">, offered: Endpoint[]): Promise<boolean> {
	const known = new Set(saved.endpoints.map((endpoint) => endpointBaseUrl(endpoint).toLowerCase()));
	const added = [...new Set(offered.map((endpoint) => endpointBaseUrl(endpoint).toLowerCase()))].filter((address) => !known.has(address));
	if (added.length === 0) return true;
	return new Promise((resolve) => {
		Alert.alert(
			`Replace the address of ${saved.name}?`,
			`Saved: ${shown(known)}\n\nNew: ${shown(added)}\n\nReplace it only if you know the new address belongs to ${saved.name}.`,
			[
				{ text: "Cancel", style: "cancel", onPress: () => resolve(false) },
				{ text: "Replace", style: "destructive", onPress: () => resolve(true) },
			],
			{ cancelable: true, onDismiss: () => resolve(false) },
		);
	});
}
