import { describe, expect, it } from "vitest";
import {
	broadestLink,
	orderEntries,
	remainingHours,
	shareCopyMode,
	shareLinkRequest,
	urlForBroadest,
	widensToWrite,
	withCreatedEntries,
	type ShareLinkFacts,
} from "../../../shared/share/share-access";
import { peopleCount, teamPendingText } from "./shareCopy";
import { createdShareLinkUrl } from "./shareLinks";
import { accessChoice, accessMenuGroups, shareMenuActions } from "./shareMenuModel";
import { newTeamDraft, newTeamMembers, shareOptions, takenKeys, withNewTeam } from "./sharePeople";
import { dropNewTeam, newTeamRequest, offerNewTeam } from "./newTeamHandoff";
import type { CloudShareEntry } from "./types";

const link = (over: Partial<ShareLinkFacts> = {}): ShareLinkFacts => ({
	id: "l1", sessionId: "s1", role: "viewer", status: "active", accessScope: "anyone", modeCap: "read-only",
	expiresAt: "2026-12-14T00:00:00Z", createdAt: "2026-12-07T00:00:00Z", ...over,
});
const entry = (over: Partial<CloudShareEntry> & Pick<CloudShareEntry, "grantId" | "subject">): CloudShareEntry => ({
	scope: "session", sessionId: "s1", projectId: "p1", projectName: "Web", role: "viewer", deniedCommands: [], source: "direct", createdAt: "", ...over,
});

describe("general access, as both apps read it", () => {
	it("describes the link that lets people do the most", () => {
		const watch = link({ id: "watch", expiresAt: "2027-01-01T00:00:00Z" });
		const write = link({ id: "write", role: "editor", modeCap: "standard" });
		expect(broadestLink([watch, write])?.id).toBe("write");
	});

	it("shares the URL this device made, or one with the same access standing in for it", () => {
		const broadest = link({ id: "elsewhere" });
		const mine = link({ id: "mine", createdAt: "2026-12-08T00:00:00Z", expiresAt: "2026-12-13T00:00:00Z" });
		expect(urlForBroadest(broadest, [broadest, mine], { mine: "https://cp/s/a" })).toBe("https://cp/s/a");
		expect(shareCopyMode(broadest, "https://cp/s/a")).toBe("ready");
		expect(shareCopyMode(broadest, undefined)).toBe("new");
		// A new link can't be Trusted, so a Trusted one made elsewhere can only be replaced.
		expect(shareCopyMode(link({ role: "editor", modeCap: "trusted" }), undefined)).toBe("replace");
		expect(shareCopyMode(undefined, undefined)).toBe("off");
	});

	it("never lets a new link outlast the one it stands in for", () => {
		const now = Date.parse("2026-12-07T00:00:00Z");
		expect(remainingHours(link({ expiresAt: "2026-12-07T10:30:00Z" }), now)).toBe(10);
		expect(remainingHours(link({ expiresAt: "2026-12-06T00:00:00Z" }), now)).toBeNull();
		expect(remainingHours(link({ expiresAt: undefined }), now)).toBeUndefined();
	});

	it("asks before letting anyone with the link write", () => {
		expect(widensToWrite(link(), { role: "editor", modeCap: "standard" })).toBe(true);
		expect(widensToWrite(link({ role: "editor", modeCap: "standard" }), { role: "editor", modeCap: "read-only" })).toBe(false);
		expect(widensToWrite(link(), { role: "viewer", modeCap: "read-only" })).toBe(false);
	});

	it("makes a session's link that watches read-only and never Trusted", () => {
		expect(shareLinkRequest({ scope: "session", role: "editor", modeCap: "trusted", expiresInHours: 24, sessionId: "s1" }))
			.toEqual({ sessionId: "s1", role: "editor", accessScope: "anyone", interaction: "interact", modeCap: "standard", expiresInHours: 24 });
		expect(shareLinkRequest({ scope: "session", role: "viewer", modeCap: "standard", expiresInHours: undefined, sessionId: "s1" }))
			.toEqual({ sessionId: "s1", role: "viewer", accessScope: "anyone", interaction: "view", modeCap: "read-only" });
	});
});

describe("who has access", () => {
	it("lists the whole project's access first, then teams, people and invited emails", () => {
		const rows = orderEntries([
			entry({ grantId: "email", subject: { kind: "email", email: "new@x.io" } }),
			entry({ grantId: "person", subject: { kind: "user", email: "ann@x.io", name: "Ann" } }),
			entry({ grantId: "team", subject: { kind: "team", teamId: "t1", teamName: "Infra" } }),
			entry({ grantId: "project", scope: "project", subject: { kind: "user", email: "bo@x.io", name: "Bo" } }),
		], "session");
		expect(rows.map((row) => row.grantId)).toEqual(["project", "team", "person", "email"]);
	});

	it("puts each grant Cloud made in the row shown while it was on its way", () => {
		const pending = entry({ grantId: "pending:email:ann@x.io", subject: { kind: "email", email: "ann@x.io" } });
		const made = entry({ grantId: "g1", subject: { kind: "user", email: "Ann@x.io", name: "Ann" } });
		const other = entry({ grantId: "g0", subject: { kind: "team", teamId: "t1" } });
		const next = withCreatedEntries({ entries: [other, pending] }, [made], new Set([pending.grantId]));
		expect(next.entries.map((row) => row.grantId)).toEqual(["g0", "g1"]);
	});
});

describe("the people field", () => {
	const taken = takenKeys({
		entries: [entry({ grantId: "g1", subject: { kind: "user", email: "ann@x.io", name: "Ann" } })],
		staged: [{ kind: "team", teamId: "t2", name: "Data", memberCount: 3 }],
		owner: { kind: "user", email: "owner@x.io" },
	});

	it("offers teams, then people, then the whole email typed, and says why one can't be picked", () => {
		const options = shareOptions({
			query: "new@x.io",
			candidates: [
				{ kind: "user", name: "Ann", email: "ann@x.io" },
				{ kind: "user", name: "Me", email: "me@x.io" },
				{ kind: "user", name: "Wes", email: "wes@x.io", workspaceMember: true },
				{ kind: "team", teamId: "t1", name: "Infra", memberCount: 2, memberNames: ["Ann", "Bo"] },
				{ kind: "team", teamId: "t2", name: "Data", memberCount: 3 },
			],
			taken,
			myEmail: "ME@x.io",
			peopleLabel: peopleCount,
		});
		expect(options.map((option) => [option.title, option.subtitle, option.blocked])).toEqual([
			["Infra", "2 people · Ann, Bo", undefined],
			["Data", "3 people", "listed"],
			["Ann", "ann@x.io", "listed"],
			["Me", "me@x.io", "you"],
			["Wes", "wes@x.io", "workspace"],
			["new@x.io", undefined, undefined],
		]);
	});

	it("doesn't offer the typed email again when a suggestion already names it, nor before it is a whole address", () => {
		const named = shareOptions({ query: "Ann@x.io", candidates: [{ kind: "user", name: "Ann", email: "ann@x.io" }], taken: new Set(), myEmail: undefined, peopleLabel: peopleCount });
		expect(named).toHaveLength(1);
		expect(shareOptions({ query: "ann@x", candidates: [], taken: new Set(), myEmail: undefined, peopleLabel: peopleCount })).toEqual([]);
		// The owner already has it all.
		expect(shareOptions({ query: "owner@x.io", candidates: [], taken, myEmail: undefined, peopleLabel: peopleCount })[0]?.blocked).toBe("listed");
	});
});

describe("New team…", () => {
	it("starts from the people picked, with a whole email typed joining them and other text naming the team", () => {
		const staged = [
			{ kind: "team" as const, teamId: "t1", name: "Infra", memberCount: 2 },
			{ kind: "person" as const, email: "ann@x.io", name: "Ann" },
		];
		expect(newTeamDraft(staged, " New@X.io ")).toEqual({ people: [staged[1], { kind: "person", email: "new@x.io" }], name: "" });
		expect(newTeamDraft(staged, "ANN@x.io").people).toHaveLength(1);
		expect(newTeamDraft(staged, "Payments ")).toEqual({ people: [staged[1]], name: "Payments" });
	});

	it("puts the team made in place of the people picked, keeping the teams", () => {
		const staged = [
			{ kind: "person" as const, email: "ann@x.io" },
			{ kind: "team" as const, teamId: "t1", name: "Infra", memberCount: 2 },
		];
		expect(withNewTeam(staged, { id: "t9", name: "Payments", memberCount: 3 })).toEqual([
			{ kind: "team", teamId: "t1", name: "Infra", memberCount: 2 },
			{ kind: "team", teamId: "t9", name: "Payments", memberCount: 3 },
		]);
	});

	it("offers people only, workspace members too, and adds a whole email left in the field", () => {
		const options = shareOptions({
			query: "a",
			candidates: [
				{ kind: "team", teamId: "t1", name: "Infra", memberCount: 2 },
				{ kind: "user", name: "Wes", email: "wes@x.io", workspaceMember: true },
				{ kind: "user", name: "Me", email: "me@x.io" },
			],
			taken: new Set(),
			myEmail: "me@x.io",
			peopleLabel: peopleCount,
			forTeam: true,
		});
		expect(options.map((option) => [option.title, option.blocked])).toEqual([["Wes", undefined], ["Me", "you"]]);
		expect(newTeamMembers([{ kind: "person", email: "Ann@x.io" }], " bo@x.io ")).toEqual(["ann@x.io", "bo@x.io"]);
		expect(newTeamMembers([{ kind: "person", email: "ann@x.io" }], "ANN@x.io")).toEqual(["ann@x.io"]);
		expect(newTeamMembers([], "bo@x")).toEqual([]);
	});

	it("says who gets access only once they sign in", () => {
		expect(teamPendingText(["a@x.io"])).toBe("a@x.io gets access after signing in to Orchestrator with that email.");
		expect(teamPendingText(["a@x.io", "b@x.io"])).toBe("a@x.io and b@x.io get access after signing in to Orchestrator with those emails.");
		expect(teamPendingText(["a", "b", "c", "d"])).toBe("a, b and 2 more get access after signing in to Orchestrator with those emails.");
		expect(teamPendingText([])).toBe("");
	});

	it("keeps what New team… was asked until the form is done with it", () => {
		const made: string[] = [];
		const id = offerNewTeam({ people: [], name: "P" }, (team) => made.push(team.id));
		const request = newTeamRequest(id);
		expect(request?.draft.name).toBe("P");
		dropNewTeam(id);
		expect(newTeamRequest(id)).toBeUndefined();
		// The form answers through the request it read, after the map forgot it.
		request?.onCreated({ id: "t1", name: "P", memberCount: 1 });
		expect(made).toEqual(["t1"]);
		expect(newTeamRequest(undefined)).toBeUndefined();
	});
});

describe("access menus", () => {
	it("offers the two levels, the agent's permissions while writing, and Remove last", () => {
		expect(accessMenuGroups({ role: "editor", modeCap: "trusted", removable: true }).map((group) => [group.title, group.items.map((item) => `${item.id}${item.checked ? "✓" : ""}`)])).toEqual([
			[undefined, ["role:viewer", "role:editor✓"]],
			["Agent permissions", ["cap:read-only", "cap:standard", "cap:trusted✓"]],
			[undefined, ["stop"]],
		]);
		expect(accessMenuGroups({ role: "viewer", modeCap: "read-only" })).toHaveLength(1);
	});

	it("reads a choice as the access it asks for, keeping writing's permissions", () => {
		const writer = { role: "editor" as const, modeCap: "trusted" as const };
		expect(accessChoice("role:viewer", writer)).toEqual({ role: "viewer", modeCap: "read-only" });
		expect(accessChoice("role:editor", { role: "viewer", modeCap: "read-only" })).toEqual({ role: "editor", modeCap: "standard" });
		expect(accessChoice("cap:standard", writer)).toEqual({ role: "editor", modeCap: "standard" });
		// A link never writes Trusted: from Trusted, choosing writing again makes it Standard.
		expect(accessChoice("role:editor", writer, ["read-only", "standard"])).toEqual({ role: "editor", modeCap: "standard" });
		expect(accessChoice("role:editor", { role: "editor", modeCap: "read-only" }, ["read-only", "standard"])).toBeUndefined();
		expect(accessChoice("cap:trusted", writer)).toBeUndefined();
		expect(accessChoice("stop", writer)).toBe("stop");
	});

	it("draws each group as its own inline section, with checks and red for Remove", () => {
		expect(shareMenuActions([
			{ items: [{ id: "a", title: "A", checked: true }] },
			{ title: "Empty", items: [] },
			{ items: [{ id: "stop", title: "Remove access", destructive: true }] },
		])).toEqual([
			{ id: "group:0", title: "", displayInline: true, subactions: [{ id: "a", title: "A", state: "on" }] },
			{ id: "group:1", title: "", displayInline: true, subactions: [{ id: "stop", title: "Remove access", attributes: { destructive: true } }] },
		]);
	});

	it("puts a group's title in as a row that can't be picked where the menu draws no section titles", () => {
		const groups = accessMenuGroups({ role: "editor", modeCap: "standard" });
		const [, caps] = shareMenuActions(groups, { headings: true });
		expect(caps?.subactions?.map((item) => [item.id, item.title, item.attributes?.disabled ?? false])).toEqual([
			["heading:1", "Agent permissions", true],
			["cap:read-only", "Read only", false],
			["cap:standard", "Standard", false],
			["cap:trusted", "Trusted", false],
		]);
		// An untitled group gets no heading, and without headings none do.
		expect(shareMenuActions(groups, { headings: true })[0]?.subactions?.[0]?.id).toBe("role:viewer");
		expect(shareMenuActions(groups)[1]?.subactions?.[0]?.id).toBe("cap:read-only");
	});
});

describe("a link just made", () => {
	const code = "AbCdEfGhIjKlMnOpQrStUv";
	it("shares the public short link Cloud names, else its own /s/ page, else the token link", () => {
		expect(createdShareLinkUrl("https://cp.example/", "o1", { code, shortUrl: `https://orchestrator.inc/s/${code}` })).toBe(`https://orchestrator.inc/s/${code}`);
		expect(createdShareLinkUrl("https://cp.example/", "o1", { code, shortUrl: "https://evil.example/s/other" })).toBe(`https://cp.example/s/${code}`);
		expect(createdShareLinkUrl("https://cp.example", "o 1", { token: "t/1" })).toBe("https://cp.example/app/share#o%201/t%2F1");
		expect(createdShareLinkUrl("https://cp.example", "o1", {})).toBeUndefined();
	});
});
