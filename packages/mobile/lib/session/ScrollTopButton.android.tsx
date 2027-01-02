import { AndroidScrollButton } from "../AndroidScrollButton";
import { SCROLL_TOP_LABEL, type ScrollTopButtonProps } from "./ScrollTopButton.types";

export type { ScrollTopButtonProps } from "./ScrollTopButton.types";

export function ScrollTopButton({ onPress }: ScrollTopButtonProps) {
	return <AndroidScrollButton icon="scrollToTop" label={SCROLL_TOP_LABEL} onPress={onPress} />;
}
