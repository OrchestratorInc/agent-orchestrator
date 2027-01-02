import { useState, type CSSProperties } from "react";
import type { SharedPerson } from "../../lib/person-color";
import { personInitials } from "../../lib/session-people";
import { cn } from "../../lib/utils";

/** A person in a shared session: their photo or initials, ringed in the colour that stands for them there. */
export function SharedPersonCircle({ person, size = "default", className }: { person: SharedPerson; size?: "default" | "sm"; className?: string }) {
	const [broken, setBroken] = useState<string>();
	const photo = person.avatarUrl && person.avatarUrl !== broken ? person.avatarUrl : undefined;
	return (
		<span
			title={person.name}
			data-person-circle={person.userId}
			className={cn(
				"inline-flex shrink-0 items-center justify-center rounded-full bg-(--person-color) font-semibold leading-none text-(color:--account-badge-foreground)",
				size === "sm" ? "size-5 text-caption" : "size-6 text-caption",
				photo && "p-0.5",
				className,
			)}
			style={{ "--person-color": person.color } as CSSProperties}
		>
			{photo ? (
				<img src={photo} alt="" className="size-full rounded-full object-cover" referrerPolicy="no-referrer" onError={() => setBroken(photo)} />
			) : size === "sm" ? personInitials(person.name).slice(0, 1) : personInitials(person.name)}
		</span>
	);
}

const CIRCLES_SHOWN = 3;

export function SharedPersonCircles({ people }: { people: readonly SharedPerson[] }) {
	const more = people.length - CIRCLES_SHOWN;
	return (
		<span className="inline-flex shrink-0 items-center" aria-hidden="true">
			{people.slice(0, CIRCLES_SHOWN).map((person, index) => (
				<SharedPersonCircle key={person.userId} person={person} className={cn("ring-2 ring-surface", index > 0 && "-ml-1")} />
			))}
			{more > 0 ? <span className="ml-1 text-muted-foreground tabular-nums" title={people.slice(CIRCLES_SHOWN).map((person) => person.name).join(", ")}>+{more}</span> : null}
		</span>
	);
}
