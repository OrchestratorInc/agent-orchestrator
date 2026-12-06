import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { agentAccountLabel, oneRowPerLogin } from "./useAgentAccounts";

// The session and new-task account pickers list oneRowPerLogin(accounts, chosen) and name
// each row with agentAccountLabel: a login shows once, and no two rows read the same.

type Account = {
	id: string;
	provider: "claude";
	device: boolean;
	email?: string;
	orgId?: string;
	orgName?: string;
	signedIn: boolean;
	sameLoginAs?: string;
};

const t = (key: string, options?: { provider: string }) => (key === "settings.agentAccounts.cliLoginOf" ? `${options?.provider} CLI login` : key);

// Real org ids are UUIDs; the pool keeps collisions between accounts likely.
const ORGS = [
	{ orgId: "0a1b2c3d-1111-4111-8111-111111111111", orgName: "Acme" },
	{ orgId: "9f8e7d6c-2222-4222-8222-222222222222", orgName: "Acme" },
	{ orgId: "5e6f7a8b-3333-4333-8333-333333333333", orgName: "Beta" },
	{ orgId: "1c2d3e4f-4444-4444-8444-444444444444" },
	{ orgName: "Gamma" },
	{},
];
const EMAILS = ["a@example.com", "A@Example.com", "b@example.com"];

const orgKey = (account: Pick<Account, "orgId" | "orgName">) => account.orgId ?? (account.orgName ? `name:${account.orgName}` : "");

// Mirrors the daemon's markSameLogin (service/agentaccounts/service.go): a signed-in CLI login
// links to a signed-in saved account of its email whose org id agrees or is unknown.
function markSameLogin(accounts: Account[]): Account[] {
	return accounts.map((device) => {
		if (!device.device || !device.signedIn || !device.email) return device;
		const twin = accounts.find((saved) => !saved.device && saved.signedIn && saved.email?.toLowerCase() === device.email?.toLowerCase()
			&& (!saved.orgId || !device.orgId || saved.orgId === device.orgId));
		return twin ? { ...device, sameLoginAs: twin.id } : device;
	});
}

// Weighted to signed in, so linked twins come up often.
const signedInArb = (signedIn: boolean | undefined) => (signedIn === undefined
	? fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, { arbitrary: fc.constant(false), weight: 1 })
	: fc.constant(signedIn));

// Saved accounts are distinct logins: two with one email differ by a known org. At most one
// CLI login per provider.
function accountsArb(signedIn?: boolean, cliOrgKnown = false) {
	const savedArb = fc.record({ email: fc.constantFrom(...EMAILS), org: fc.constantFrom(...ORGS), signedIn: signedInArb(signedIn) });
	const deviceOrgs = cliOrgKnown ? ORGS.filter((org) => orgKey(org)) : ORGS;
	const deviceArb = fc.record({ email: fc.option(fc.constantFrom(...EMAILS), { nil: undefined }), org: fc.constantFrom(...deviceOrgs), signedIn: signedInArb(signedIn) });
	return fc.tuple(fc.array(savedArb, { maxLength: 4 }), fc.option(deviceArb, { nil: undefined })).map(([saved, device]) => {
		const accounts: Account[] = [];
		for (const [index, entry] of saved.entries()) {
			const clash = accounts.some((other) => other.email?.toLowerCase() === entry.email.toLowerCase()
				&& (orgKey(other) === orgKey(entry.org) || !orgKey(other) || !orgKey(entry.org)));
			if (!clash) accounts.push({ id: `acct-${index}`, provider: "claude", device: false, email: entry.email, ...entry.org, signedIn: entry.signedIn });
		}
		if (device) accounts.push({ id: "device-claude", provider: "claude", device: true, email: device.email, ...device.org, signedIn: device.signedIn });
		return markSameLogin(accounts);
	});
}

const listingArb = (signedIn?: boolean, cliOrgKnown = false) => accountsArb(signedIn, cliOrgKnown).chain((accounts) => fc.record({
	accounts: fc.constant(accounts),
	keepId: fc.option(fc.constantFrom(...accounts.map((account) => account.id), "acct-gone"), { nil: undefined }),
}));

const loginOf = (account: Account) => account.sameLoginAs ?? account.id;

// Found failing at 22c1220687^ (#8520): a session on its CLI login also listed its saved twin.
const LINKED_CLI_KEPT: { accounts: Account[]; keepId?: string } = {
	accounts: [
		{ id: "acct-0", provider: "claude", device: false, email: "A@Example.com", signedIn: true },
		{ id: "device-claude", provider: "claude", device: true, email: "A@Example.com", orgId: "1c2d3e4f-4444-4444-8444-444444444444", signedIn: true, sameLoginAs: "acct-0" },
	],
	keepId: "device-claude",
};
const ONE_ROW_REGRESSIONS: Array<[{ accounts: Account[]; keepId?: string }]> = [[LINKED_CLI_KEPT]];
const LABEL_REGRESSIONS: Array<[{ accounts: Account[]; keepId?: string }]> = [
	[LINKED_CLI_KEPT],
	[{
		accounts: [
			{ id: "acct-0", provider: "claude", device: false, email: "b@example.com", signedIn: true },
			{ id: "acct-1", provider: "claude", device: false, email: "A@Example.com", ...ORGS[0], signedIn: true },
			{ id: "device-claude", provider: "claude", device: true, email: "b@example.com", orgId: "1c2d3e4f-4444-4444-8444-444444444444", signedIn: true, sameLoginAs: "acct-0" },
		],
		keepId: "device-claude",
	}],
];

describe("account pickers list each login once", () => {
	it("one row per login, the chosen account kept, no login dropped", () => {
		fc.assert(fc.property(listingArb(), ({ accounts, keepId }) => {
			const rows = oneRowPerLogin(accounts, keepId);
			const logins = rows.map(loginOf);
			expect(new Set(logins).size).toBe(logins.length);
			expect(new Set(logins)).toEqual(new Set(accounts.map(loginOf)));
			if (accounts.some((account) => account.id === keepId)) expect(rows.map((row) => row.id)).toContain(keepId);
		}), {
			numRuns: 300,
			examples: ONE_ROW_REGRESSIONS,
		});
	});

	// Signed-in accounts and a CLI login with a known org only: otherwise a CLI login with no
	// org beside an org-known saved account of its email reads as the same bare email.
	it("rows read differently", () => {
		fc.assert(fc.property(listingArb(true, true), ({ accounts, keepId }) => {
			// Both pickers name a row among the rows they list.
			const rows = oneRowPerLogin(accounts, keepId);
			const labels = rows.map((account) => agentAccountLabel(account, rows, t));
			expect(new Set(labels).size, labels.join(" | ")).toBe(labels.length);
		}), {
			numRuns: 300,
			examples: LABEL_REGRESSIONS,
		});
	});
});
