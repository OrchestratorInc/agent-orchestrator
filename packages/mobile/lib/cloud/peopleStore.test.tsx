import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { clearSessionPeople, readSessionPeople, setSessionPeople, useSessionPeople } from "./peopleStore";
import { MAX_PARTICIPANT_SESSIONS } from "./shared";
import type { CloudSessionParticipant } from "./types";

const ann: CloudSessionParticipant = { userId: "ann", name: "Ann", role: "editor", present: true, state: "working" };

describe("session people store", () => {
	it("reads each organization's sessions in batches, and keeps the last people when a batch fails", async () => {
		clearSessionPeople();
		const ids = Array.from({ length: MAX_PARTICIPANT_SESSIONS + 1 }, (_, index) => `s${String(index).padStart(3, "0")}`);
		const listSessionParticipants = vi.fn(async (orgId: string, batch: readonly string[]) => {
			if (orgId === "down") throw new Error("offline");
			return { sessions: batch.includes("s000") ? [{ sessionId: "s000", participants: [ann] }] : [] };
		});
		await readSessionPeople({ listSessionParticipants }, new Map([["o", ids], ["down", ["x"]]]));
		expect(listSessionParticipants.mock.calls.map(([orgId, batch]) => [orgId, batch.length])).toEqual([["o", MAX_PARTICIPANT_SESSIONS], ["o", 1], ["down", 1]]);
	});

	it("re-renders a row only when its own people change, and empties on clearing", async () => {
		clearSessionPeople();
		const renders: Array<readonly CloudSessionParticipant[] | undefined> = [];
		function Row({ id }: { id: string }) {
			renders.push(useSessionPeople(id));
			return null;
		}
		let renderer: ReactTestRenderer | undefined;
		act(() => { renderer = create(<Row id="a" />); });
		expect(renders).toEqual([undefined]);
		act(() => setSessionPeople(["a", "b"], new Map([["a", [ann]]])));
		// The same people read again, and another session's, leave the row alone.
		act(() => setSessionPeople(["a", "b"], new Map([["a", [{ ...ann }]], ["b", [ann]]])));
		act(() => setSessionPeople(["a"], new Map([["a", [{ ...ann, state: "idle" }]]])));
		act(() => clearSessionPeople());
		expect(renders.map((people) => people?.[0]?.state)).toEqual([undefined, "working", "idle", undefined]);
		act(() => renderer!.unmount());
	});
});

it("ignores a participant batch that finishes after account cleanup", async () => {
	const batch = Promise.withResolvers<{ sessions: { sessionId: string; participants: CloudSessionParticipant[] }[] }>();
	const read = readSessionPeople({ listSessionParticipants: vi.fn().mockReturnValue(batch.promise) }, new Map([["org", ["a"]]]));
	clearSessionPeople();
	setSessionPeople(["a"], new Map([["a", [{ ...ann, name: "Other" }]]]));
	batch.resolve({ sessions: [{ sessionId: "a", participants: [ann] }] });
	await read;
	let name: string | undefined;
	function Row() {
		name = useSessionPeople("a")?.[0]?.name;
		return null;
	}
	let row: ReactTestRenderer;
	act(() => { row = create(<Row />); });
	act(() => row.unmount());
	clearSessionPeople();
	expect(name).toBe("Other");
});
