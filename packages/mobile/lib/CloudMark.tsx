import Svg, { Path } from "react-native-svg";
import { useTheme } from "./ThemeProvider";
import { iconSize } from "./tokens";

// Myna UI's cloud-solid (MIT), the glyph desktop's CloudMark draws.
const CLOUD = "M12.103 4.552c2 .614 3.66 2.175 4.493 4.836 2.05.177 3.997 1.285 5.063 2.803.59.842.932 1.844.82 2.9-.113 1.066-.677 2.087-1.713 2.975-1.116.957-2.676 1.184-3.894 1.184H8.026a6.14 6.14 0 0 1-4.72-2.211c-2-2.263-2.424-4.666-1.773-6.796.64-2.09 2.28-3.812 4.216-4.86 1.935-1.046 4.267-1.472 6.354-.831";

/**
 * Marks a Cloud project with a quiet filled cloud, as desktop's `CloudMark`
 * does: no chip behind it, only a "Cloud" accessible label. Drawn from the same
 * glyph, since Android's Material Symbols face here is the outlined one.
 *
 * `halo` outlines the cloud in that colour, following its own shape, so it
 * reads where it sits over a picture.
 */
export function CloudMark({ size = iconSize.xs, color, halo }: { size?: number; color?: string; halo?: string }) {
	const t = useTheme();
	return (
		<Svg width={size} height={size} viewBox="-2 -2 28 28" accessible accessibilityRole="image" accessibilityLabel="Cloud">
			{halo ? <Path d={CLOUD} fill={halo} stroke={halo} strokeWidth={4} strokeLinejoin="round" /> : null}
			<Path d={CLOUD} fill={color ?? t.textTertiary} />
		</Svg>
	);
}
