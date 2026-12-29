export type SegmentedControlProps<T extends string> = {
	/** The choices, in order. */
	options: readonly { value: T; label: string }[];
	value: T;
	onChange: (value: T) => void;
	/** What the choice is, for VoiceOver (the segments carry their own labels). */
	label: string;
	/** The control's id; each segment's is `${testID}-${value}`. */
	testID: string;
	width: number | "100%";
	disabled?: boolean;
};
