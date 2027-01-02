// Both files are generated (see assets/brand/README.md). Only the baton differs: Ink in light themes, white in dark.
import aoMascotOnDark from "../../../assets/ao-mascot-on-dark.svg";
import aoMascot from "../../../assets/ao-mascot.svg";

/** `onDark` is for a surface that is dark in every theme; otherwise the baton follows the theme. */
export function AOMascot({ className, onDark = false }: { className: string; onDark?: boolean }) {
	if (onDark) return <img className={`inline-block object-contain ${className}`} src={aoMascotOnDark} alt="" aria-hidden="true" draggable={false} />;
	return (
		<>
			<img className={`inline-block object-contain dark:hidden ${className}`} src={aoMascot} alt="" aria-hidden="true" draggable={false} />
			<img className={`hidden object-contain dark:inline-block ${className}`} src={aoMascotOnDark} alt="" aria-hidden="true" draggable={false} />
		</>
	);
}
