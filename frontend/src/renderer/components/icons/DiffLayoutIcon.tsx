import type { SVGProps } from "react";

/**
 * The diff's layout as a picture of itself: a removed and an added block,
 * stacked when the diff is unified and side by side when it is split. The two
 * blocks sit in different places as well as colours, so the icon does not rest
 * on red and green alone.
 */
export function DiffLayoutIcon({ split, ...props }: SVGProps<SVGSVGElement> & { split: boolean }) {
	return (
		<svg fill="none" viewBox="0 0 16 16" {...props}>
			<rect height="12.5" rx="3.25" stroke="currentColor" strokeWidth="1.2" width="12.5" x="1.75" y="1.75" />
			{split ? (
				<>
					<rect fill="var(--color-error)" height="8" rx="1" width="3.4" x="4" y="4" />
					<rect fill="var(--color-success)" height="8" rx="1" width="3.4" x="8.6" y="4" />
				</>
			) : (
				<>
					<rect fill="var(--color-error)" height="3.4" rx="1" width="8" x="4" y="4" />
					<rect fill="var(--color-success)" height="3.4" rx="1" width="8" x="4" y="8.6" />
				</>
			)}
		</svg>
	);
}
