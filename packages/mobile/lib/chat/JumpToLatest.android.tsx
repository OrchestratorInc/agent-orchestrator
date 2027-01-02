import { AndroidScrollButton } from "../AndroidScrollButton";
import { JUMP_TO_LATEST_LABEL, type JumpToLatestProps } from "./JumpToLatest.types";

export type { JumpToLatestProps } from "./JumpToLatest.types";

export function JumpToLatest({ onPress }: JumpToLatestProps) {
	return <AndroidScrollButton icon="jumpToLatest" label={JUMP_TO_LATEST_LABEL} onPress={onPress} />;
}
