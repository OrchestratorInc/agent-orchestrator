// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { DashboardSession } from "../api";
import { referenceCandidates, sessionReference, shownReferences, withoutReference, withReferenceLinks } from "./composerReferences";

const row = (id: string, fields: Partial<DashboardSession> = {}) => ({ id, projectId: "web", mode: "chat", displayName: id, createdAt: `2026-12-2${id.length}T10:00:00Z`, ...fields }) as DashboardSession;
const candidate = (id: string, title: string) => ({ href: `ao://sessions/web/${id}`, title });

describe("what @ offers beside files", () => {
	it("lists the project's other chats that can be read, and only open pull requests of theirs", () => {
		const pr = (number: number, state?: "open" | "merged") => ({ number, url: `https://github.com/acme/web/pull/${number}`, state });
		const { sessions, pullRequests } = referenceCandidates({
			orchestrators: [],
			sessions: [
				row("me", { prs: [pr(3, "merged"), pr(4, "open")] }), row("one", { prs: [pr(1, "merged"), pr(2, "open"), pr(4, "open")] }),
				row("done", { isTerminated: true, prs: [pr(9)] }), row("tui", { mode: "tui" }), row("other", { projectId: "api" }), row("asleep", { needsResume: true }), row("newer"),
			],
		}, { id: "me", projectId: "web" }, "v1");
		expect(sessions.map((session) => session.title)).toEqual(["newer", "one"]);
		expect(pullRequests.map((entry) => entry.number)).toEqual([4, 3, 2]);
	});
});

describe("references in the field", () => {
	const login = sessionReference(candidate("a", "Fix login"), []);
	const page = sessionReference(candidate("b", "Fix login page"), [login]);
	const twin = sessionReference(candidate("c", "Fix login"), [login]);

	it("never links one session's words to another's", () => {
		const picked = [login, page, twin];
		const text = `${page.token}, ${twin.token} and ${login.token}`;
		expect(shownReferences(text, picked)).toEqual([page, twin, login]);
		expect(withReferenceLinks(text, picked)).toBe("[Fix login page](ao://sessions/web/b), [Fix login](ao://sessions/web/c) and [Fix login](ao://sessions/web/a)");
	});

	it("drops a reference whose words were edited away, and takes the words out when it is removed", () => {
		expect(shownReferences("see @Fix logi", [login])).toEqual([]);
		expect(withoutReference("see @Fix login and @Fix login page", login, [login, page])).toBe("see and @Fix login page");
	});
});
