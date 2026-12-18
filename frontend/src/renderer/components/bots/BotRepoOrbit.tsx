import { FolderGit2 } from "@/components/app-icons";
import { botColorVar } from "../../lib/bot-palette";
import { cn } from "../../lib/utils";
import { BotMascot } from "./BotMascot";

/** Where the orbit draws: the character's middle, and the box the spots are measured in. */
const WIDTH = 560;
const HEIGHT = 144;
const CENTER = { x: 280, y: 56 };

/** The repos' places around the character, as x (share of the width) and y (px), and the same as classes. */
const SPOTS = [
	{ x: 1 / 6, y: 36, className: "left-1/6 top-9" },
	{ x: 5 / 6, y: 24, className: "left-5/6 top-6" },
	{ x: 1 / 4, y: 110, className: "left-1/4 top-27.5" },
	{ x: 4 / 5, y: 106, className: "left-4/5 top-26.5" },
	{ x: 1 / 2, y: 124, className: "left-1/2 top-31" },
] as const;

export type OrbitRepo = { id: string; name: string; picked: boolean };

/**
 * The repos step's picture: the new orchestrator with the repos it could
 * coordinate around it, a dashed line in its colour to each picked one. It
 * only mirrors the card under it, so it is hidden from assistive tech.
 */
export function BotRepoOrbit({ look, repos }: { look: string; repos: readonly OrbitRepo[] }) {
	const shown = repos.slice(0, SPOTS.length);
	return (
		<div aria-hidden="true" className="relative h-36 w-full max-w-xl shrink-0" data-repo-orbit="">
			<svg className="pointer-events-none absolute inset-0 size-full" viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none">
				{shown.map((repo, index) => repo.picked ? (
					<line
						key={repo.id}
						x1={CENTER.x}
						y1={CENTER.y}
						x2={SPOTS[index].x * WIDTH}
						y2={SPOTS[index].y}
						stroke={botColorVar(look)}
						strokeWidth={1}
						strokeDasharray="3 5"
						vectorEffect="non-scaling-stroke"
					/>
				) : null)}
			</svg>
			<BotMascot color={look} className="absolute left-1/2 top-5 h-18 w-21.5 -translate-x-1/2" />
			{shown.map((repo, index) => (
				<span
					key={repo.id}
					data-picked={repo.picked || undefined}
					className={cn(
						"absolute inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 whitespace-nowrap rounded-md border bg-background px-2 py-1 font-mono text-caption",
						repo.picked ? "border-border-strong text-foreground" : "border-dashed border-border-strong text-passive",
						SPOTS[index].className,
					)}
				>
					<FolderGit2 className="size-icon-xs" />
					{repo.name}
				</span>
			))}
		</div>
	);
}
