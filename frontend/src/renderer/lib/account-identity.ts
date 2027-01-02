import type { AgentAccount } from "../hooks/useAgentAccounts";

/** The closed palette an account can be marked with; the backend validates the same ids, and gives
 * each account of a provider its own color while one is free. */
export const ACCOUNT_COLORS = ["red", "orange", "amber", "green", "teal", "blue", "violet", "pink"] as const;
export type AccountColor = (typeof ACCOUNT_COLORS)[number];

const PROVIDER_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function accountNameWithEmail({ name, email }: { name?: string; email?: string }) {
	return name && email && name !== email ? `${name} · ${email}` : email || name;
}

export function firstGraphemes(text: string, count: 1 | 2): string {
	const [first, second] = graphemes.segment(text);
	return (first?.segment ?? "") + (count === 2 ? second?.segment ?? "" : "");
}

/**
 * The short letters an account shows on its badge, derived from what is already known:
 * two words give their initials, one word its first two characters, then the email's
 * local part, then the provider's name. Always uppercase.
 */
export function accountAbbreviation(account: { name?: string; email?: string; provider: AgentAccount["provider"] | string }): string {
	const words = (account.name ?? "").trim().split(/\s+/).filter(Boolean);
	let letters = "";
	if (words.length >= 2) letters = firstGraphemes(words[0], 1) + firstGraphemes(words[1], 1);
	else if (words.length === 1) letters = firstGraphemes(words[0], 2);
	else {
		const local = (account.email ?? "").split("@")[0].trim();
		letters = local ? firstGraphemes(local, 2) : firstGraphemes(PROVIDER_LABELS[account.provider] ?? account.provider, 2);
	}
	return letters.toUpperCase();
}

type LetterAccount = { id: string; name?: string; email?: string; provider: AgentAccount["provider"] | string; device?: boolean };

/** The letters an account could show, best first: its own abbreviation, then the initials of its
 * email's words (sam.lee gives SL), the email's first two characters, and the first characters
 * of the email's name and domain (sam@example.org gives SE). */
function letterCandidates(account: LetterAccount): string[] {
	const [local = "", domain = ""] = (account.email ?? "").trim().split("@");
	const words = local.split(/[._+\-]+/).filter(Boolean);
	const candidates = [accountAbbreviation(account)];
	if (words.length >= 2) candidates.push(firstGraphemes(words[0], 1) + firstGraphemes(words[1], 1));
	if (local) candidates.push(firstGraphemes(local, 2));
	if (local && domain) candidates.push(firstGraphemes(local, 1) + firstGraphemes(domain, 1));
	return [...new Set(candidates.map((letters) => letters.toUpperCase()).filter(Boolean))];
}

/**
 * The letters each account shows, by account id, so no two accounts of a provider show the same
 * ones. Saved accounts take letters in the order given (the daemon lists them oldest first), each
 * its first candidate no earlier account of its provider took; when every candidate is taken, its
 * first letter and a number (R2, R3). The computer's own login goes last: its email is known only
 * while it is signed in, so going first would move every other account's letters as it signs in
 * and out.
 */
export function accountLetters(accounts: readonly LetterAccount[]): Map<string, string> {
	const taken = new Map<string, Set<string>>();
	const out = new Map<string, string>();
	const ordered = [...accounts.filter((account) => !account.device), ...accounts.filter((account) => account.device)];
	for (const account of ordered) {
		const used = taken.get(account.provider) ?? new Set<string>();
		taken.set(account.provider, used);
		const candidates = letterCandidates(account);
		let letters = candidates.find((candidate) => !used.has(candidate));
		if (!letters) {
			const lead = firstGraphemes(candidates[0] ?? "?", 1);
			for (let n = 2; !letters; n++) if (!used.has(lead + n)) letters = lead + n;
		}
		used.add(letters);
		out.set(account.id, letters);
	}
	return out;
}
