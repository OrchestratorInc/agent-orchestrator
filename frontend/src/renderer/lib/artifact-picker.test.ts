// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	artifactDateBucket,
	artifactMenuSections,
	contextProjectId,
	nameMatchRange,
	nameMatchScore,
	pickerArtifacts,
	rankArtifacts,
	searchArtifacts,
} from "./artifact-picker";
import { artifactKey, SHARED_WITH_ME_GROUP_ID, type ArtifactGroup, type ArtifactRow } from "./artifacts";

function row(name: string, sessionId: string, updatedAt: string, extra: Partial<ArtifactRow> = {}): ArtifactRow {
	return { path: name, name, kind: "file", updatedAt, sessionId, sessionTitle: `Session ${sessionId}`, ...extra };
}

const groups: ArtifactGroup[] = [
	{
		id: "p1",
		name: "acme-web",
		isScratchpad: false,
		cloud: false,
		rows: [
			row("pricing-analysis.html", "s1", "2026-12-01T10:00:00Z", { projectId: "p1" }),
			row("churn-q3.csv", "s2", "2026-12-04T10:00:00Z", { projectId: "p1" }),
			row("site", "s2", "2026-12-05T10:00:00Z", { projectId: "p1", bundle: { path: "site", fileCount: 3 } }),
		],
	},
	{
		id: "p2",
		name: "billing",
		isScratchpad: false,
		cloud: false,
		rows: [row("board-deck.pdf", "s3", "2026-12-03T10:00:00Z", { projectId: "p2" })],
	},
	{
		id: SHARED_WITH_ME_GROUP_ID,
		name: "Shared with you",
		isScratchpad: false,
		cloud: true,
		rows: [row("q4-roadmap.html", "shared:l1", "2026-12-02T10:00:00Z", { sessionTitle: "Design team", shared: { linkId: "l1", access: "restricted" } })],
	},
];

describe("pickerArtifacts", () => {
	it("flattens groups, leaves bundles out and names a shared link by its sharer line", () => {
		const items = pickerArtifacts(groups, new Map());
		expect(items.map((item) => item.row.name)).toEqual(["pricing-analysis.html", "churn-q3.csv", "board-deck.pdf", "q4-roadmap.html"]);
		expect(items.find((item) => item.shared)?.groupName).toBe("Design team");
	});

	it("lists bundles only when asked, for a picker that opens rather than attaches", () => {
		expect(pickerArtifacts(groups, new Map(), { includeBundles: true }).map((item) => item.row.name)).toContain("site");
	});

		it("carries the last open by key", () => {
		const key = artifactKey(groups[1]!.rows[0]!);
		const items = pickerArtifacts(groups, new Map([[key, 42]]));
		expect(items.find((item) => item.key === key)?.openedAt).toBe(42);
	});
});

describe("rankArtifacts", () => {
	it("orders by the later of the last open and the last change", () => {
		const opened = new Map([[artifactKey(groups[2]!.rows[0]!), Date.parse("2026-12-05T00:00:00Z")]]);
		const ranked = rankArtifacts(pickerArtifacts(groups, opened), { sessionId: "s1", projectId: "p1" });
		expect(ranked.map((item) => item.row.name)).toEqual(["q4-roadmap.html", "churn-q3.csv", "board-deck.pdf", "pricing-analysis.html"]);
		// An open older than the file's last change does not hold it back.
		const stale = new Map([[artifactKey(groups[1]!.rows[0]!), Date.parse("2026-11-01T00:00:00Z")]]);
		expect(rankArtifacts(pickerArtifacts(groups, stale))[0]?.row.name).toBe("churn-q3.csv");
	});

	it("puts this session's, then this project's, first among equal times", () => {
		const same = "2026-12-01T00:00:00Z";
		const tied: ArtifactGroup[] = [{ id: "p", name: "p", isScratchpad: false, cloud: false, rows: [
			row("a.md", "other", same, { projectId: "elsewhere" }),
			row("b.md", "sibling", same, { projectId: "p1" }),
			row("c.md", "s1", same, { projectId: "p1" }),
		] }];
		expect(rankArtifacts(pickerArtifacts(tied, new Map()), { sessionId: "s1", projectId: "p1" }).map((item) => item.row.name)).toEqual(["c.md", "b.md", "a.md"]);
	});

	it("falls back to newest change with no context", () => {
		const ranked = rankArtifacts(pickerArtifacts(groups, new Map()));
		expect(ranked[0]?.row.name).toBe("churn-q3.csv");
	});
});

describe("search", () => {
	it("scores a prefix over a word start over a substring", () => {
		expect(nameMatchScore("deck-outline.md", "deck")).toBe(3);
		expect(nameMatchScore("board-deck.pdf", "deck")).toBe(2);
		expect(nameMatchScore("boarddeck.pdf", "deck")).toBe(1);
		expect(nameMatchScore("notes.md", "deck")).toBe(0);
	});

	it("ranks name matches over group matches and keeps rank order for ties", () => {
		const ranked = rankArtifacts(pickerArtifacts(groups, new Map()));
		expect(searchArtifacts(ranked, "billing").map((item) => item.row.name)).toEqual(["board-deck.pdf"]);
		expect(searchArtifacts(ranked, ".html").map((item) => item.row.name)).toEqual(["q4-roadmap.html", "pricing-analysis.html"]);
		expect(searchArtifacts(ranked, "analysis pricing").map((item) => item.row.name)).toEqual(["pricing-analysis.html"]);
		expect(searchArtifacts(ranked, "  ")).toHaveLength(ranked.length);
	});

	it("scores a word start found after an embedded occurrence", () => {
		expect(nameMatchScore("boarddeck-deck.pdf", "deck")).toBe(2);
		expect(nameMatchRange("boarddeck-deck.pdf", "deck")).toEqual([10, 14]);
		expect(nameMatchScore("myDeck.pdf", "deck")).toBe(2);
	});

	it("gives offsets into the name itself when lower case changes its length", () => {
		expect(nameMatchRange("İ-deck.pdf", "deck")).toEqual([2, 6]);
		expect(nameMatchRange("notes (v2).md", "(v2")).toEqual([6, 9]);
	});

	it("still matches a character whose lower case is longer", () => {
		// "İ" lowers to "i" plus a combining dot, so "i" finds it, as before.
		expect(nameMatchScore("İstanbul.pdf", "i")).toBe(3);
		expect(nameMatchRange("İstanbul.pdf", "i")).toEqual([0, 1]);
	});

	it("checks overlapping occurrences for a word start", () => {
		expect(nameMatchScore("xa-a-a.pdf", "a-a")).toBe(2);
		expect(nameMatchRange("xa-a-a.pdf", "a-a")).toEqual([3, 6]);
	});

	it("matches a session title, below every name match", () => {
		const items = pickerArtifacts([{ id: "p", name: "Acme", isScratchpad: false, cloud: false, rows: [
			row("report.pdf", "s1", "2026-12-01T00:00:00Z", { sessionTitle: "Quarterly review" }),
			row("quarterly.csv", "s2", "2026-11-01T00:00:00Z"),
		] }], new Map());
		expect(searchArtifacts(rankArtifacts(items), "quarterly").map((item) => item.row.name)).toEqual(["quarterly.csv", "report.pdf"]);
	});

		it("finds where a query matches, case-insensitively", () => {
		expect(nameMatchRange("Board-Deck.pdf", "deck")).toEqual([6, 10]);
		expect(nameMatchRange("notes.md", "deck")).toBeUndefined();
	});
});

describe("artifactMenuSections", () => {
	it("lists shared links not already in Recently opened, newest first", () => {
		const ranked = rankArtifacts(pickerArtifacts(groups, new Map()));
		const { recent, shared } = artifactMenuSections(ranked, { recent: 2, shared: 3 });
		expect(recent.map((item) => item.row.name)).toEqual(["churn-q3.csv", "board-deck.pdf"]);
		expect(shared.map((item) => item.row.name)).toEqual(["q4-roadmap.html"]);
		expect(artifactMenuSections(ranked, { recent: 4, shared: 3 }).shared).toEqual([]);
	});
});

describe("artifactDateBucket", () => {
	it("splits today, the last seven days and earlier", () => {
		const now = new Date(2026, 11, 5, 15, 0, 0);
		expect(artifactDateBucket(new Date(2026, 11, 5, 1).getTime(), now)).toBe("today");
		expect(artifactDateBucket(new Date(2026, 11, 1, 1).getTime(), now)).toBe("week");
		expect(artifactDateBucket(new Date(2026, 10, 20).getTime(), now)).toBe("earlier");
	});
});

describe("contextProjectId", () => {
	it("reads the session's project off its artifacts", () => {
		const items = pickerArtifacts(groups, new Map());
		expect(contextProjectId(items, "s3")).toBe("p2");
		expect(contextProjectId(items, "nope")).toBeUndefined();
		expect(contextProjectId(items, undefined)).toBeUndefined();
	});
});
