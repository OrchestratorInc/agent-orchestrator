import { Host } from "@expo/ui";
import type { InlineHostProps, ScreenHostProps } from "./native-host.types";

export type { InlineHostProps, ScreenHostProps } from "./native-host.types";

// Under a bar, a Host takes the bar's safe area and draws its SwiftUI content out of its own slot.
export function InlineHost(props: InlineHostProps) {
	return <Host {...props} ignoreSafeArea="all" />;
}

export function ScreenHost(props: ScreenHostProps) {
	return <Host {...props} />;
}
