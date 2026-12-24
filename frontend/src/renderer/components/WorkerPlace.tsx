import { useState, type SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";
import { Cloud, Laptop, LoaderCircle, Monitor } from "@/components/app-icons";
import { type MovePlaces, useMovePlaces } from "../hooks/useMovePlaces";
import { moveKey, useMoveStore } from "../lib/move-runner";
import { cn } from "../lib/utils";
import type { WorkspaceSession } from "../types/workspace";
import { Badge } from "./ui/badge";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./ui/dropdown-menu";

const stop = (event: SyntheticEvent) => event.stopPropagation();

/**
 * Where a worker runs, on its row under its orchestrator: "Cloud", a remote
 * host's own name, and nothing for this computer. It opens the menu that moves
 * the worker, and says when a move is under way or did not work. The row's own
 * menu has the same moves for the keyboard, so the label is a pointer shortcut.
 */
export function WorkerPlaceLabel({ session, cloud, hostLabel }: { session: WorkspaceSession; cloud: boolean; hostLabel?: string }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const phase = useMoveStore((state) => state.moves[moveKey(session.hostId, session.id)]?.phase);
	const moving = phase === "waiting" || phase === "moving";
	const failed = phase === "failed";
	const place = cloud ? t("shell.cloudProjectBadge") : hostLabel;
	const text = moving ? t("workerPlace.moving") : failed ? t("workerPlace.failed") : place;
	if (!text) return null;
	return (
		<DropdownMenu open={open} onOpenChange={setOpen}>
			<DropdownMenuTrigger asChild>
				<Badge
					aria-hidden="true"
					variant="outline"
					className={cn(
						"h-4 min-w-0 max-w-1/2 shrink cursor-pointer justify-start gap-1 px-1.5 text-caption hover:bg-interactive-hover hover:text-foreground",
						failed && "border-destructive/40 text-destructive hover:text-destructive",
					)}
					data-worker-place={cloud ? "cloud" : hostLabel ? "host" : "local"}
					// The row under it opens on a click, renames on a double click and drags on a press.
					onClick={stop}
					onDoubleClick={stop}
					tabIndex={-1}
				>
					{moving ? <LoaderCircle aria-hidden="true" className="size-icon-xs shrink-0 animate-spin" /> : null}
					<span className="truncate">{text}</span>
				</Badge>
			</DropdownMenuTrigger>
			{open ? (
				<DropdownMenuContent align="start" className="min-w-48" onClick={stop} onDoubleClick={stop} onPointerDown={stop}>
					<WorkerPlaceMenu session={session} />
				</DropdownMenuContent>
			) : null}
		</DropdownMenu>
	);
}

/** The same name where a row only says it: the list's own row opens the worker. */
export function PlaceBadge({ name }: { name: string }) {
	return (
		<Badge variant="outline" className="h-4 min-w-0 max-w-28 shrink justify-start px-1.5 text-caption" data-place-badge="">
			<span className="truncate">{name}</span>
		</Badge>
	);
}

/** Mounted only while open, so its lookups run on demand. */
function WorkerPlaceMenu({ session }: { session: WorkspaceSession }) {
	return <PlaceMenuItems {...useMovePlaces(session)} />;
}

/** The places a worker can run, its own checked, with the last move to try again when it did not work. */
export function PlaceMenuItems({ places, current, retry, moving }: MovePlaces) {
	const { t } = useTranslation();
	return (
		<>
			{retry ? (
				<>
					<DropdownMenuLabel className="max-w-64 whitespace-normal font-normal text-muted-foreground">{retry.message}</DropdownMenuLabel>
					<DropdownMenuItem onSelect={retry.run}>{t("workerPlace.tryAgain")}</DropdownMenuItem>
					<DropdownMenuSeparator />
				</>
			) : null}
			<DropdownMenuLabel>{t("workerPlace.runsOn")}</DropdownMenuLabel>
			<DropdownMenuRadioGroup value={current}>
				{places.map((place) => {
					const Icon = place.kind === "cloud" ? Cloud : place.kind === "host" ? Monitor : Laptop;
					return (
						<DropdownMenuRadioItem
							data-worker-place-option={place.id}
							disabled={moving || (place.id !== current && !place.move)}
							key={place.id}
							onSelect={() => { if (place.id !== current) place.move?.(); }}
							value={place.id}
						>
							<Icon aria-hidden="true" />
							<span className="min-w-0 truncate">{place.label}</span>
							{place.note ? <span className="ml-auto pl-3 text-caption text-passive">{place.note}</span> : null}
						</DropdownMenuRadioItem>
					);
				})}
			</DropdownMenuRadioGroup>
		</>
	);
}
