import { cn } from "../../lib/utils";

/** A hairline ring, about as heavy as the 1.25px icon strokes beside it, filling clockwise from the top. */
export function ProgressRing({ percent, className }: { percent?: number; className?: string }) {
	const radius = 6.75;
	const circumference = 2 * Math.PI * radius;
	const clamped = typeof percent === "number" && Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : 0;
	return (
		<svg aria-hidden="true" className={cn("-rotate-90", className)} viewBox="0 0 16 16">
			<circle cx="8" cy="8" r={radius} fill="none" stroke="currentColor" strokeOpacity={0.25} strokeWidth={1.25} />
			<circle
				cx="8"
				cy="8"
				r={radius}
				fill="none"
				stroke="currentColor"
				strokeOpacity={clamped > 0 ? 1 : 0}
				className="transition-[stroke-dasharray] duration-normal ease-out motion-reduce:transition-none"
				strokeLinecap="round"
				strokeWidth={1.25}
				style={{ strokeDasharray: `${(circumference * clamped) / 100} ${circumference}` }}
			/>
		</svg>
	);
}
