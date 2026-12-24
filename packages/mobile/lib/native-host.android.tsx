import { Host } from "@expo/ui";
import type { InlineHostProps, ScreenHostProps } from "./native-host.types";

export type { InlineHostProps, ScreenHostProps } from "./native-host.types";

export function InlineHost(props: InlineHostProps) {
	return <Host {...props} />;
}

export function ScreenHost(props: ScreenHostProps) {
	return <Host {...props} />;
}
