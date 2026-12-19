import { describe, expect, it, vi } from "vitest";
import { listedWriterPlaceholder, orderSessionPeople, personInitials, personName, personStateLabel, sessionPeopleFromLive, sessionPeopleFromParticipants, sessionPeopleLabel, sharedNoticeModel, type SessionPerson } from "./sessionPeople";
import type { CloudComposerLease, CloudSessionLive, CloudSessionViewer } from "./types";

vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
const { composerLeaseView } = await import("./useComposerLease");

const ME = "me";
const viewer = (userId: string, name: string, role: CloudSessionViewer["role"] = "editor"): CloudSessionViewer => ({ userId, name, role });
function live(viewers: CloudSessionViewer[], composer: Partial<CloudComposerLease> = {}, extra: Partial<CloudSessionLive> = {}): CloudSessionLive {
	return {
		type: "session.live",
		viewers,
		composer: { holder: null, epoch: 0, waitlist: [], ...composer },
		canTakeOver: false,
		you: ME,
		chatSettings: {},
		canConfigure: false,
		...extra,
	};
}
const person = (userId: string, state: SessionPerson["state"], present = true): SessionPerson => ({ userId, name: userId.toUpperCase(), present, state });

describe("session people", () => {
	it("orders whoever is writing first, then whoever waits, then whoever has it open", () => {
		const people = [person("a", "idle", false), person("b", "idle"), person("c", "waiting"), person("d", "working")];
		expect(orderSessionPeople(people).map((entry) => entry.userId)).toEqual(["d", "c", "b", "a"]);
	});

	it("reads who is here and what they are doing from the live state", () => {
		const state = live([viewer(ME, "Me"), viewer("ann", "Ann"), viewer("bo", "Bo")], { holder: { userId: "ann", name: "Ann" }, waitlist: [{ userId: "bo", name: "Bo" }] });
		expect(sessionPeopleFromLive(state).map(({ userId, state: doing }) => [userId, doing])).toEqual([["me", "idle"], ["ann", "working"], ["bo", "waiting"]]);
	});

	// What the session shows the moment it opens, before its live state arrives.
	it("reads who is here and what they are doing from the participants the lists read", () => {
		const participants = [
			{ userId: "ann", name: "Ann", role: "owner" as const, present: true, state: "working" as const, avatarUrl: "https://example.com/ann.png" },
			{ userId: "bo", name: "Bo", role: "editor" as const, present: false, state: "idle" as const },
			{ userId: ME, name: "Me", role: "viewer" as const, present: true, state: "idle" as const },
		];
		expect(sessionPeopleFromParticipants(participants)).toEqual([
			{ userId: "ann", name: "Ann", avatarUrl: "https://example.com/ann.png", present: true, state: "working" },
			{ userId: ME, name: "Me", present: true, state: "idle" },
		]);
	});

	// The field stays locked while someone else writes, before the live state says so.
	it("names whoever else the lists read as writing, never the reader", () => {
		expect(listedWriterPlaceholder([person("ann", "working")], ME)).toBe("ANN is writing…");
		expect(listedWriterPlaceholder([person(ME, "working"), person("bo", "idle")], ME)).toBeUndefined();
		expect(listedWriterPlaceholder([{ userId: "x", name: "", present: true, state: "working" }], ME)).toBe("Someone is writing…");
		expect(listedWriterPlaceholder([], ME)).toBeUndefined();
	});

	it("names people as the desktop's list does", () => {
		expect(personInitials("Ann Lee")).toBe("AL");
		expect(personInitials("bo.smith")).toBe("BS");
		expect(personInitials("𠮷野 Rivera")).toBe("𠮷R");
		expect(personInitials("ana.𠮷野 Rivera")).toBe("A𠮷");
		expect(personInitials("  ")).toBe("?");
		expect(personStateLabel("waiting")).toBe("in line");
		expect(personName({ userId: ME, name: "Me" }, ME)).toBe("Me (you)");
		expect(personName({ userId: "x", name: "" }, ME)).toBe("Someone");
		expect(sessionPeopleLabel([person("ann", "idle"), person("bo", "working")], ME)).toBe("People in this session: BO, ANN");
	});
});

describe("the strip above a shared composer", () => {
	const view = (state: CloudSessionLive, grant?: number) => composerLeaseView(state, ME, true, grant);

	it("shows nothing while the reader is alone", () => {
		const state = live([viewer(ME, "Me")]);
		expect(sharedNoticeModel(state, view(state), ME)).toBeUndefined();
	});

	// Who else is here is the composer's people chip; the strip is only for the turn to write.
	it("shows nothing while others are here but nobody is writing", () => {
		const names = ["Ann", "Bo", "Cy", "Di", "Ed"];
		const state = live([viewer(ME, "Me"), ...names.map((name) => viewer(name.toLowerCase(), name))]);
		expect(sharedNoticeModel(state, view(state), ME)).toBeUndefined();
	});

	it("offers a turn while someone else writes, and the line's place once in it", () => {
		const writing = live([viewer(ME, "Me"), viewer("ann", "Ann")], { holder: { userId: "ann", name: "Ann" }, epoch: 3 });
		expect(sharedNoticeModel(writing, view(writing), ME)).toEqual({ status: "Ann is writing to the agent", actions: ["requestTurn"] });
		const waiting = live(writing.viewers, { ...writing.composer, waitlist: [{ userId: ME, name: "Me" }] }, { canTakeOver: true });
		expect(sharedNoticeModel(waiting, view(waiting), ME)).toEqual({ status: "Ann is writing to the agent", detail: "You're number 1 in line", actions: ["leaveLine", "takeOver"] });
	});

	it("tells the holder it is their turn and who waits", () => {
		const state = live([viewer(ME, "Me"), viewer("ann", "Ann")], { holder: { userId: ME, name: "Me" }, epoch: 4, waitlist: [{ userId: "ann", name: "Ann" }] });
		expect(sharedNoticeModel(state, view(state), ME)).toEqual({ status: "Your turn to write to the agent", detail: "Waiting: Ann", actions: [] });
	});

	it("offers a viewer no turn", () => {
		const state = live([viewer(ME, "Me", "viewer"), viewer("ann", "Ann")], { holder: { userId: "ann", name: "Ann" } });
		expect(sharedNoticeModel(state, composerLeaseView(state, ME, false, undefined), ME)?.actions).toEqual([]);
	});
});

describe("composerLeaseView", () => {
	it("costs nothing to someone alone in the session", () => {
		const state = live([viewer(ME, "Me")]);
		expect(composerLeaseView(state, ME, true, undefined)).toMatchObject({ shared: false, holding: false, locked: false });
		expect(composerLeaseView(undefined, ME, true, undefined).shared).toBe(false);
	});

	it("locks the composer while someone else holds the lease, and shares their draft", () => {
		const state = live([viewer(ME, "Me"), viewer("ann", "Ann")], { holder: { userId: "ann", name: "Ann" }, epoch: 2, draft: { text: "fix it", cursor: 3 } });
		expect(composerLeaseView(state, ME, true, undefined)).toMatchObject({
			shared: true, holding: false, locked: true, holder: { userId: "ann" },
			remoteDraft: { holder: { userId: "ann", name: "Ann" }, text: "fix it", cursor: 3 },
		});
	});

	it("holds with the live epoch, or with a grant the live state hasn't shown yet", () => {
		const held = live([viewer(ME, "Me"), viewer("ann", "Ann")], { holder: { userId: ME, name: "Me" }, epoch: 7 });
		expect(composerLeaseView(held, ME, true, undefined)).toMatchObject({ holding: true, epoch: 7, locked: false });
		const free = live([viewer(ME, "Me"), viewer("ann", "Ann")]);
		expect(composerLeaseView(free, ME, true, 8)).toMatchObject({ holding: true, epoch: 8 });
		// A grant the live state shows passed to someone else is gone.
		const taken = live(free.viewers, { holder: { userId: "ann", name: "Ann" }, epoch: 9 });
		expect(composerLeaseView(taken, ME, true, 8)).toMatchObject({ holding: false, locked: true });
	});

	it("keeps someone behind others in line from taking a free lease", () => {
		const state = live([viewer(ME, "Me"), viewer("ann", "Ann")], { waitlist: [{ userId: "ann", name: "Ann" }, { userId: ME, name: "Me" }] });
		expect(composerLeaseView(state, ME, true, undefined)).toMatchObject({ locked: true, position: 2 });
		const first = live(state.viewers, { waitlist: [{ userId: ME, name: "Me" }] });
		expect(composerLeaseView(first, ME, true, undefined)).toMatchObject({ locked: false, position: 1 });
	});

	it("never applies to someone who can't write", () => {
		const state = live([viewer(ME, "Me", "viewer"), viewer("ann", "Ann")], { holder: { userId: "ann", name: "Ann" } });
		expect(composerLeaseView(state, ME, false, undefined)).toMatchObject({ shared: false, locked: false });
	});
});
