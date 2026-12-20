import type { PersonRecipient } from "./sharePeople";
import type { CloudTeam } from "./types";

// "New team…" opens a page of its own. What the Share page had picked goes
// to it, and the team made comes back, through this map rather than the
// route's params: a route can only carry strings, and the answer is a call
// back into the page that asked. The route names its request by id; an id
// this map has lost (the app was reloaded) opens an empty form whose team
// goes nowhere but Cloud.

export type NewTeamRequest = {
	draft: { people: PersonRecipient[]; name: string };
	onCreated: (team: CloudTeam) => void;
};

let nextId = 0;
const requests = new Map<string, NewTeamRequest>();

export function offerNewTeam(draft: NewTeamRequest["draft"], onCreated: NewTeamRequest["onCreated"]): string {
	const id = String(++nextId);
	requests.set(id, { draft, onCreated });
	return id;
}

export function newTeamRequest(id: string | undefined): NewTeamRequest | undefined {
	return id ? requests.get(id) : undefined;
}

/** Forgets a request once its form is done with it, a team made or not. */
export function dropNewTeam(id: string | undefined): void {
	if (id) requests.delete(id);
}
