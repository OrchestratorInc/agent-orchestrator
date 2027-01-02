/** What a new orchestrator made from scratch is called until the person names it. The same in every language. */
export const ORCHESTRATOR_NAMES = [
	"Disco Cello",
	"Velvet Viola",
	"Fiddle Fox",
	"Turbo Tuba",
	"Major Brass",
	"Captain Cornet",
	"Piccolo Pop",
	"Oboe Wan",
	"Bassoon Bandit",
	"Timpani Tiger",
	"Cymbal Storm",
	"Maestro Mischief",
] as const;

/** The names in a random order. Keep one order per form, so its suggestion holds still while the form is open. */
export function shuffledOrchestratorNames(random: () => number = Math.random): string[] {
	const names: string[] = [...ORCHESTRATOR_NAMES];
	for (let last = names.length - 1; last > 0; last--) {
		const pick = Math.floor(random() * (last + 1));
		[names[last], names[pick]] = [names[pick], names[last]];
	}
	return names;
}

/** The first name in `order` that no project or orchestrator has; once all are taken, the first free "Name 2", then "Name 3"… */
export function freeOrchestratorName(order: readonly string[], taken: readonly string[]): string {
	const used = new Set(taken.map((name) => name.trim().toLowerCase()));
	for (let n = 1; ; n++) {
		const free = order.map((name) => (n === 1 ? name : `${name} ${n}`)).find((name) => !used.has(name.toLowerCase()));
		if (free) return free;
	}
}
