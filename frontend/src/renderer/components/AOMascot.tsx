// Both files are generated (see assets/brand/README.md). Only the baton differs: Ink in light themes, white in dark.
import aoMascotOnDark from "../../../assets/ao-mascot-on-dark.svg";
import aoMascot from "../../../assets/ao-mascot.svg";

export function AOMascot({ className }: { className: string }) {
	return (
		<>
			<img className={`inline-block object-contain dark:hidden ${className}`} src={aoMascot} alt="" aria-hidden="true" draggable={false} />
			<img className={`hidden object-contain dark:inline-block ${className}`} src={aoMascotOnDark} alt="" aria-hidden="true" draggable={false} />
		</>
	);
}
