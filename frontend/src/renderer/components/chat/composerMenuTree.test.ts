// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ChatSkill } from "../../types/conversation";
import type { ComposerFeatureEntry } from "./composerFeatures";
import { botSuggestions } from "./botMentions";
import { isTreeMove, matchArtifacts, mentionTree, slashMenu, type ComposerArtifactCandidate, type MentionTreeLabels } from "./composerMenuTree";

const SKILLS: ChatSkill[] = [
	{ name: "ship", displayName: "ship", description: "Open a PR", source: "user" },
	{ name: "compound-engineering:ce-plan", displayName: "compound-engineering:ce-plan", description: "Plan it", source: "user" },
	{ name: "compound-engineering:ce-work", displayName: "compound-engineering:ce-work", description: "Do it", source: "user" },
];
const COMMANDS: ChatSkill[] = [{ name: "compact", displayName: "compact", description: "Summarize earlier history", source: "AO" }];
const FEATURES: ComposerFeatureEntry[] = [
	{ id: "browser", label: "Browser", description: "Check it in the browser", chip: { kind: "feature", id: "browser", label: "Browser", wire: "Check it in the Orchestrator Browser panel." } },
];
const SLASH_LABELS = { skills: "Skills", skillCount: (count: number) => `${count} skills` };
const slash = (level: readonly string[], query = "") =>
	slashMenu({ skills: SKILLS, commands: COMMANDS, features: FEATURES, provider: "claude-code" }, level, query, SLASH_LABELS);

const MENTION_LABELS: MentionTreeLabels = {
	files: "Files",
	sessions: "Sessions",
	pullRequests: "Pull requests",
	artifacts: "Artifacts",
	people: "People",
	orchestrators: "Orchestrators",
	sessionCount: (count) => `${count} sessions`,
	artifactCount: (count) => `${count} artifacts`,
};
const FILES = ["README.md", "src/app.ts", "src/lib/a.ts", "src/lib/b.ts", "docs/guide.md"];
const ARTIFACTS: ComposerArtifactCandidate[] = [
	{ key: "a1", name: "Launch plan", artifact: { kind: "markdown", path: "launch.md" } },
	{ key: "a2", name: "Pricing table", artifact: { kind: "markdown", path: "pricing.md" } },
];
const mention = (level: readonly string[], overrides: Partial<Parameters<typeof mentionTree>[0]> = {}) =>
	mentionTree({ filePaths: FILES, sessions: [], pullRequests: [], artifacts: [], people: [], ...overrides }, level, MENTION_LABELS);

describe("the / tree", () => {
	it("opens on Skills, then Orchestrator's features, then its own commands", () => {
		const rows = slash([]);
		expect(rows.map((row) => row.label)).toEqual(["Skills", "Browser", "Compact"]);
		expect(rows[0]).toMatchObject({ opens: ["skills"], detail: "3 skills" });
		expect(rows[1]?.feature?.wire).toBe("Check it in the Orchestrator Browser panel.");
		expect(rows.every((row) => !row.section && !row.badge)).toBe(true);
	});

	it("puts a plugin's skills in its own folder and loose skills beside it", () => {
		const rows = slash(["skills"]);
		expect(rows[0]).toMatchObject({ back: [], label: "Skills" });
		expect(rows.slice(1).map((row) => row.label)).toEqual(["Compound Engineering", "Ship"]);
		expect(rows[1]).toMatchObject({ opens: ["skills", "compound-engineering"], detail: "2 skills" });
	});

	it("lists a plugin's skills with a way back to Skills", () => {
		const rows = slash(["skills", "compound-engineering"]);
		expect(rows[0]).toMatchObject({ back: ["skills"], label: "Compound Engineering" });
		expect(rows.slice(1).map((row) => row.value)).toEqual(["compound-engineering:ce-plan", "compound-engineering:ce-work"]);
	});

	it("searches every level at once once something is typed", () => {
		const rows = slash(["skills"], "work");
		expect(rows.some((row) => row.back || row.opens)).toBe(false);
		expect(rows.map((row) => row.value)).toContain("compound-engineering:ce-work");
		expect(slash([], "brow")[0]?.feature?.id).toBe("browser");
		// The agent's own skills lead; a matching feature follows them.
		expect(slash([], "s").at(-1)?.feature?.id).toBe("browser");
	});

	it("leads with a matching feature when the agent's skills fill the list", () => {
		const many: ChatSkill[] = Array.from({ length: 80 }, (_, index) => ({ name: `browser-skill-${index}`, displayName: `browser-skill-${index}`, source: "user" }));
		const rows = slashMenu({ skills: many, commands: [], features: FEATURES }, [], "browser", SLASH_LABELS);
		expect(rows).toHaveLength(50);
		expect(rows[0]?.feature?.id).toBe("browser");
		expect(rows[1]?.value).toBe("browser-skill-0");
	});

	it("leaves out the Skills group when there are no skills", () => {
		const rows = slashMenu({ skills: [], commands: COMMANDS, features: FEATURES }, [], "", SLASH_LABELS);
		expect(rows.map((row) => row.label)).toEqual(["Browser", "Compact"]);
	});
});

describe("the @ tree", () => {
	it("opens on the groups that have something in them", () => {
		expect(mention([]).map((row) => row.label)).toEqual(["Files"]);
		expect(mention([], { artifacts: ARTIFACTS }).map((row) => row.label)).toEqual(["Files", "Artifacts"]);
		expect(mention([], { filePaths: [] })).toEqual([]);
	});

	it("lists a folder's folders first, then its files, each by name", () => {
		const rows = mention(["files"]);
		expect(rows[0]).toMatchObject({ back: [], label: "Files" });
		expect(rows.slice(1).map((row) => row.value)).toEqual(["docs/", "src/", "README.md"]);
		expect(rows[2]?.opens).toEqual(["files", "src/"]);
	});

	it("goes back from a nested folder to its parent", () => {
		const rows = mention(["files", "src/lib/"]);
		expect(rows[0]).toMatchObject({ back: ["files", "src/"], label: "lib" });
		expect(rows.slice(1).map((row) => row.label)).toEqual(["a.ts", "b.ts"]);
		expect(mention(["files", "src/"])[0]?.back).toEqual(["files"]);
	});

	it("says on each Files level when the worktree's list was capped", () => {
		const capped = mentionTree({ filePaths: FILES, sessions: [], pullRequests: [], artifacts: [], people: [] }, ["files", "src/"], { ...MENTION_LABELS, filesDetail: "Part of a large worktree" });
		expect(capped[0]).toMatchObject({ back: ["files"], detail: "Part of a large worktree" });
		expect(mention(["files", "src/"])[0]?.detail).toBeUndefined();
	});

	it("lists the orchestrators under their own group, first, each picked as its bot", () => {
		const bots = botSuggestions([{ id: "web", name: "Bo", look: "blue" }, { id: "docs", name: "Dee", look: "green", hostId: "mac-2", host: "Studio" }], "", "Orchestrators");
		const top = mention([], { bots, artifacts: ARTIFACTS });
		expect(top.map((row) => row.label)).toEqual(["Orchestrators", "Files", "Artifacts"]);
		expect(top[0]).toMatchObject({ opens: ["orchestrators"], icon: { kind: "group", group: "orchestrators" } });
		const level = mention(["orchestrators"], { bots });
		expect(level[0]).toMatchObject({ back: [], label: "Orchestrators" });
		expect(level.slice(1).map((row) => row.mention)).toEqual([
			{ kind: "bot", id: "web", name: "Bo", look: "blue" },
			{ kind: "bot", id: "docs", name: "Dee", look: "green", hostId: "mac-2", host: "Studio" },
		]);
		expect(mention([], { bots: [] }).map((row) => row.label)).toEqual(["Files"]);
	});

	it("draws an orchestrator in Sessions as its bot", () => {
		const sessions = [
			{ href: "ao://sessions/web/orch-1", title: "Bo", provider: "claude-code", look: "blue.tuner" },
			{ href: "ao://sessions/web/w-1", title: "Fix login", provider: "codex" },
		];
		const rows = mention(["sessions"], { sessions });
		expect(rows.slice(1).map((row) => row.reference)).toEqual([
			{ kind: "session", href: "ao://sessions/web/orch-1", title: "Bo", provider: "claude-code", look: "blue.tuner" },
			{ kind: "session", href: "ao://sessions/web/w-1", title: "Fix login", provider: "codex", look: undefined },
		]);
	});

	it("attaches an artifact rather than inserting text", () => {
		const rows = mention(["artifacts"], { artifacts: ARTIFACTS });
		expect(rows.slice(1).map((row) => row.artifact)).toEqual(["a1", "a2"]);
		expect(matchArtifacts(ARTIFACTS, "pric", 3).map((row) => row.artifact)).toEqual(["a2"]);
		expect(matchArtifacts(ARTIFACTS, "", 3)).toEqual([]);
	});
});

describe("isTreeMove", () => {
	it("treats back rows and groups as moves, and a folder as something Enter attaches", () => {
		const [back, docs] = mention(["files"]);
		expect(isTreeMove(back!)).toBe(true);
		expect(isTreeMove(docs!)).toBe(false);
		expect(isTreeMove(mention([])[0]!)).toBe(true);
		expect(isTreeMove(slash([])[1]!)).toBe(false);
	});
});
