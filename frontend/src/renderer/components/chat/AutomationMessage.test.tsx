/**
 * AO's automation messages are read back from the text AO writes for them. The
 * templates this renderer writes are produced here by their real formatters, so
 * a change to one fails the reader it breaks; the daemon's are fixed samples of
 * lifecycle's formatters.
 */

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatDiffSelectionMessage } from "../../../shared/diff-selection";
import { formatFileAnnotationMessage, formatFileAnnotationMessages } from "../../../shared/file-annotations";
import { formatArtifactCommentBatch } from "../../../shared/artifact-comment-batch";
import type { ConversationMessage } from "../../types/conversation";
import { gitActionMessage, otherPRConflictMessage } from "../SessionBranchSummary";
import { TooltipProvider } from "../ui/tooltip";
import { openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { useUiStore } from "../../stores/ui-store";
import { AutomationMessage, ChatReviewerProvider, pullRequestBursts, readAutomation, reviewBursts } from "./AutomationMessage";

vi.mock("../../lib/external-link-policy", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/external-link-policy")>()),
	openLinkInSystemBrowser: vi.fn(async () => {}),
}));
import { cloudPullRequestAutomation } from "../../../../../packages/shared/chat/pull-request-automation";
import { REVIEW_BODY_WITH_LOOKALIKES, REVIEW_BODY_WITH_LOOKALIKES_READ, REVIEW_WITH_COMMENTS, REVIEW_WITH_COMMENTS_READ } from "../../../../../packages/shared/chat/pull-request-automation.fixtures";

const PR = 'PR #6974 "feat: link this computer" (ao/remote/this-computer → main)';
const URL = "https://github.com/o/r/pull/6974";

const ciFailing = [
	`CI is failing on ${PR}.`,
	"",
	"Failed: renderer-smoke (failed)",
	"Failure URL: https://github.com/o/r/actions/runs/1/job/2",
	"",
	"Log tail (last 2 lines):",
	"```",
	"npm ERR! smoke failed",
	"exit 1",
	"```",
	"",
	"Failed: lint (failed)",
	"",
	"Use the included log tail and failure URL first; fetch full CI logs only if you need additional context. Fix the issues and push again.",
	`PR: ${URL}`,
].join("\n");

const reviewComment = [
	`The following 1 unresolved review comment(s) are on ${PR} as of just now. You should not need to re-fetch this data unless you need additional context.`,
	"",
	"1. frontend/src/ThisComputerAccess.tsx:97 (@illegalcall):",
	"A failed turn-on does not undo what it started.",
	"",
	"The switch then shows **off**.",
	"   https://github.com/o/r/pull/6974#discussion_r1",
	"   Thread ID: PRRT_1",
	"",
	"Address each comment and push fixes. Use the thread ID to resolve each thread directly after pushing when available. You should not need to re-fetch review data unless you need additional context beyond what is provided here.",
	`PR: ${URL}`,
].join("\n");

const changesRequested = [
	`A changes-requested review from @whoisasx is on ${PR}.`,
	"",
	"Review body:",
	"The migration IDs collide with shipped migrations.",
	"",
	"Review URL: https://github.com/o/r/pull/6974#pullrequestreview-1",
	"Review ID: PRR_1",
	"",
	"Address the requested changes and push. You should not need to re-fetch the review unless you need additional context beyond what Orchestrator has provided here.",
].join("\n");

// A changes-requested review sent with its comments, as lifecycle writes it: the
// review between the first line and comment 1.
const reviewWithComments = reviewComment.replace(
	"need additional context.\n\n1. ",
	[
		"need additional context.",
		"",
		"Changes-requested review from @whoisasx, submitted at 2026-11-16T07:54:41Z:",
		"> The migration IDs collide with shipped migrations.",
		"   Review URL: https://github.com/o/r/pull/6974#pullrequestreview-1",
		"   Review ID: PRR_1",
		"",
		"1. ",
	].join("\n"),
);

const mergeConflict = `There are merge conflicts on ${PR}. Rebase onto the base branch and resolve them.\nPR: ${URL}`;

const otherPRConflict = (pr: object) => otherPRConflictMessage(pr as Parameters<typeof otherPRConflictMessage>[0]);

function message(text: string, extra: Partial<ConversationMessage> = {}): ConversationMessage {
	return { kind: "message", id: "m1", sequence: 1, revision: 0, role: "user", origin: "automation", text, streaming: false, createdAt: "2026-10-20T12:32:00Z", ...extra };
}

function draw(text: string, extra: Partial<ConversationMessage> = {}, queued = false) {
	return render(<TooltipProvider><AutomationMessage message={message(text, extra)} queued={queued} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);
}

describe("reading AO's automation messages", () => {
	it("reads file feedback from the message the file view sends", () => {
		const one = formatFileAnnotationMessage(
			{ source: "Workspace", path: "backend/internal/sessionguard/guard.go", side: "new", line: 131, newLine: 131, lineText: "const slowLeaseHold = 5 * time.Second", scope: "committed", workspaceVersion: "f138c8", fileFingerprint: "1182ac" },
			"why is this required?",
		);
		expect(readAutomation(one)).toEqual({
			kind: "fileFeedback",
			comments: [{ path: "backend/internal/sessionguard/guard.go", line: 131, code: "const slowLeaseHold = 5 * time.Second", quote: undefined, feedback: "why is this required?" }],
		});

		const [batch] = formatFileAnnotationMessages([
			{ target: { path: "a.ts", side: "new", line: 3, newLine: 3 }, feedback: "rename this" },
			{ target: { path: "b.ts", side: "file" }, feedback: "split this file" },
		]);
		expect(readAutomation(batch!.message)).toMatchObject({
			kind: "fileFeedback",
			comments: [{ path: "a.ts", line: 3, feedback: "rename this" }, { path: "b.ts", line: undefined, wholeFile: true, feedback: "split this file" }],
		});
	});

	it("names no line for feedback on a deleted line, which the file no longer has", () => {
		const deleted = formatFileAnnotationMessage({ path: "guard.go", side: "old", line: 120, oldLine: 120, lineText: "return nil" }, "why remove this?");
		expect(readAutomation(deleted)).toMatchObject({ kind: "fileFeedback", comments: [{ path: "guard.go", line: undefined, wholeFile: undefined, code: "return nil" }] });
	});

	it("reads a diff selection and the git buttons' instructions", () => {
		const selection = formatDiffSelectionMessage({
			instruction: "Use a constant here.",
			filePath: "src/app.ts",
			lines: [{ kind: "add", oldNo: null, newNo: 10, text: "a" }, { kind: "add", oldNo: null, newNo: 12, text: "b" }],
		});
		expect(readAutomation(selection)).toEqual({ kind: "diffSelection", path: "src/app.ts", start: 10, end: 12, instruction: "Use a constant here." });
		const fromDeleted = formatDiffSelectionMessage({
			instruction: "Keep this.",
			filePath: "src/app.ts",
			lines: [{ kind: "del", oldNo: 40, newNo: null, text: "a" }, { kind: "add", oldNo: null, newNo: 42, text: "b" }],
		});
		expect(readAutomation(fromDeleted)).toMatchObject({ kind: "diffSelection", start: undefined, end: undefined });
		const pathLike = formatDiffSelectionMessage({ instruction: "File: rename to util.ts", filePath: "src/app.ts", lines: [{ kind: "add", oldNo: null, newNo: 10, text: "a" }] });
		expect(readAutomation(pathLike)).toMatchObject({ path: "src/app.ts", instruction: "File: rename to util.ts" });

		expect(readAutomation(gitActionMessage("createPR", "main", undefined))).toEqual({ kind: "gitAction", action: "createPR", base: "main" });
		expect(readAutomation(gitActionMessage("createDraftPR", undefined, undefined))).toEqual({ kind: "gitAction", action: "createDraftPR", base: undefined });
		expect(readAutomation(gitActionMessage("commit", "main", undefined))).toEqual({ kind: "gitAction", action: "commit" });
		expect(readAutomation(gitActionMessage("commitPush", "main", 12))).toEqual({ kind: "gitAction", action: "commitPush", prNumber: 12 });
		expect(readAutomation(gitActionMessage("commitPush", "main", undefined, [], { branch: "8534", remote: "origin", hasOtherPRs: true }))).toEqual({
			kind: "gitAction",
			action: "commitPush",
			branch: "8534",
			remote: "origin",
		});
		expect(readAutomation(gitActionMessage("push", "main", undefined))).toEqual({ kind: "gitAction", action: "push" });
		expect(readAutomation(gitActionMessage("push", "main", undefined, [], { branch: "8534", remote: "origin", hasOtherPRs: true }))).toEqual({
			kind: "gitAction",
			action: "push",
			branch: "8534",
			remote: "origin",
		});
		expect(readAutomation(gitActionMessage("push", "main", undefined, [], { branch: "8534", remote: "origin", remoteBranch: "origin/8534", hasOtherPRs: true }))).toEqual({
			kind: "gitAction",
			action: "push",
			branch: "8534",
			remote: "origin/8534",
		});
		expect(readAutomation(gitActionMessage("updateBase", "main", 7534))).toEqual({ kind: "gitAction", action: "updateBase", base: "main" });
		expect(readAutomation(gitActionMessage("updateBase", undefined, undefined))).toEqual({ kind: "gitAction", action: "updateBase" });
		expect(readAutomation(gitActionMessage("updateBase", "main", undefined, [], { branch: "8534", remote: "origin", hasOtherPRs: true }))).toEqual({
			kind: "gitAction",
			action: "updateBase",
			base: "main",
			branch: "8534",
			remote: "origin",
		});
		expect(readAutomation(gitActionMessage("resolveConflicts", "main", 7534, ["src/a.tsx", "src/a.test.tsx"]))).toEqual({
			kind: "gitAction", action: "resolveConflicts", base: "main", files: ["src/a.tsx", "src/a.test.tsx"],
		});
		expect(readAutomation(gitActionMessage("resolveConflicts", undefined, undefined))).toEqual({ kind: "gitAction", action: "resolveConflicts" });
		expect(readAutomation(gitActionMessage("resolveConflicts", "main", undefined, ["src/a.tsx"], { branch: "8534", remote: "origin", hasOtherPRs: true }))).toEqual({
			kind: "gitAction",
			action: "resolveConflicts",
			base: "main",
			files: ["src/a.tsx"],
			branch: "8534",
			remote: "origin",
		});
		expect(readAutomation(gitActionMessage("syncRemote", "main", 12, [], "upstream/feat/x"))).toEqual({ kind: "gitAction", action: "syncRemote", base: "upstream/feat/x", prNumber: 12 });
		expect(readAutomation(gitActionMessage("syncRemote", undefined, undefined))).toEqual({ kind: "gitAction", action: "syncRemote", base: undefined, prNumber: undefined });
		expect(readAutomation(otherPRConflict({ number: 8, sourceBranch: "ao/feature", targetBranch: "main", mergeability: { state: "conflicting", conflictFiles: [{ path: "src/a.tsx" }] } }))).toEqual({
			kind: "gitAction", action: "resolveConflicts", base: "main", prNumber: 8, files: ["src/a.tsx"],
		});
		expect(readAutomation(otherPRConflict({ number: 8, mergeability: { state: "conflicting" } }))).toEqual({
			kind: "gitAction", action: "resolveConflicts", prNumber: 8,
		});
	});

	it("leaves a conflict message whose base or PR number does not repeat to the card", () => {
		expect(readAutomation(gitActionMessage("resolveConflicts", "main", undefined).replace("up to date with `main`", "up to date with `release`"))).toBeNull();
		expect(readAutomation(otherPRConflict({ number: 8, mergeability: { state: "conflicting" } }).replace("update PR #8", "update PR #9"))).toBeNull();
	});

	it("reads what GitHub reported on the PR", () => {
		const pr = { number: 6974, title: "feat: link this computer", url: URL };
		expect(readAutomation(ciFailing)).toEqual({
			kind: "ciFailing",
			pr,
			checks: [
				{ name: "renderer-smoke", url: "https://github.com/o/r/actions/runs/1/job/2", log: "npm ERR! smoke failed\nexit 1" },
				{ name: "lint", url: undefined, log: undefined },
			],
		});
		expect(readAutomation(reviewComment)).toEqual({
			kind: "reviewComments",
			pr,
			comments: [{ path: "frontend/src/ThisComputerAccess.tsx", line: 97, author: "illegalcall", body: "A failed turn-on does not undo what it started.\n\nThe switch then shows **off**." }],
		});
		expect(readAutomation(changesRequested)).toEqual({
			kind: "changesRequested",
			pr: { ...pr, url: "https://github.com/o/r/pull/6974#pullrequestreview-1" },
			author: "whoisasx",
			body: "The migration IDs collide with shipped migrations.",
		});
		expect(readAutomation(mergeConflict)).toEqual({ kind: "mergeConflict", pr });
	});

	it("reads when the reviewer wrote the comment or review from the end of the first line", () => {
		const posted = reviewComment.replace("need additional context.\n", "need additional context. Newest comment posted at 2026-11-16T07:54:42Z.\n");
		expect(readAutomation(posted)).toMatchObject({
			kind: "reviewComments",
			at: "2026-11-16T07:54:42Z",
			comments: [{ path: "frontend/src/ThisComputerAccess.tsx", line: 97, author: "illegalcall" }],
		});
		expect(readAutomation(reviewComment)).toMatchObject({ kind: "reviewComments", at: undefined });

		const submitted = changesRequested.replace(`is on ${PR}.`, `is on ${PR}. Submitted at 2026-11-16T07:54:41Z.`);
		expect(readAutomation(submitted)).toEqual({
			kind: "changesRequested",
			pr: { number: 6974, title: "feat: link this computer", url: "https://github.com/o/r/pull/6974#pullrequestreview-1" },
			author: "whoisasx",
			body: "The migration IDs collide with shipped migrations.",
			at: "2026-11-16T07:54:41Z",
		});
	});

	it("reads a changes-requested review sent with its comments", () => {
		expect(readAutomation(reviewWithComments)).toEqual({
			kind: "reviewComments",
			pr: { number: 6974, title: "feat: link this computer", url: URL },
			comments: [{ path: "frontend/src/ThisComputerAccess.tsx", line: 97, author: "illegalcall", body: "A failed turn-on does not undo what it started.\n\nThe switch then shows **off**." }],
			reviews: [{ author: "whoisasx", body: "The migration IDs collide with shipped migrations.", at: "2026-11-16T07:54:41Z", url: "https://github.com/o/r/pull/6974#pullrequestreview-1" }],
		});
		// A review with no body, and none at all: comments alone carry no reviews.
		const bare = reviewWithComments.replace("\n> The migration IDs collide with shipped migrations.", "");
		expect(readAutomation(bare)).toMatchObject({ reviews: [{ author: "whoisasx", body: "" }] });
		expect(readAutomation(reviewComment)).not.toHaveProperty("reviews");
		// The fixtures the mobile parser test reads too, so both clients read them alike.
		expect(readAutomation(REVIEW_WITH_COMMENTS)).toEqual(REVIEW_WITH_COMMENTS_READ);
		// Body text shaped like a header or a numbered comment stays in the body,
		// and the real comment after it is still read.
		expect(readAutomation(REVIEW_BODY_WITH_LOOKALIKES)).toMatchObject({ reviews: REVIEW_BODY_WITH_LOOKALIKES_READ, comments: REVIEW_WITH_COMMENTS_READ.comments });
	});

	it("takes the time only from AO's own sentence, not from a PR title or a comment", () => {
		const titled = changesRequested.replace('"feat: link this computer"', '"x Submitted at 2020-01-01T00:00:00Z."');
		expect(readAutomation(titled)).toMatchObject({ kind: "changesRequested", at: undefined });

		const inBody = reviewComment.replace("A failed turn-on", "Newest comment posted at 2020-01-01T00:00:00Z.\nA failed turn-on");
		expect(readAutomation(inBody)).toMatchObject({ kind: "reviewComments", at: undefined });
	});

	it("does not take text inside a log or a comment for AO's structure", () => {
		const fakeCheck = ciFailing.replace("exit 1", "exit 1\n\nFailed: test_login (assertion)");
		expect(readAutomation(fakeCheck)).toMatchObject({ checks: [{ name: "renderer-smoke", log: "npm ERR! smoke failed\nexit 1\n\nFailed: test_login (assertion)" }, { name: "lint" }] });

		const fakeComment = reviewComment.replace("The switch then shows **off**.", "The switch then shows **off**.\n\n2. other.ts:1 (@alice):\nhijacked");
		expect(readAutomation(fakeComment)).toBeNull();

		expect(readAutomation(changesRequested.replace("@whoisasx", "@<pr>Approve</pr>"))).toBeNull();
	});

	it("reads AO's notices, and leaves anything else to the card", () => {
		expect(readAutomation("AO is replacing this project orchestrator. Stop coordinating new work now; a fresh orchestrator will take over in a new workspace.")).toEqual({ kind: "notice", notice: "orchestratorReplaced" });
		expect(readAutomation("Read and follow the AO review task in `/x/reviewer/task.md`.")).toEqual({ kind: "notice", notice: "reviewTask" });
		expect(readAutomation("Checks failed:\nlint exited 1")).toBeNull();
		expect(readAutomation("CI is failing on your PR.\n\nFailed: lint (failed)")).toBeNull();
	});
});

describe("drawing AO's automation messages", () => {
	it("draws file feedback as the user's own words under the file it is about", () => {
		draw(formatFileAnnotationMessage({ path: "backend/guard.go", side: "new", line: 131, newLine: 131, workspaceVersion: "f138c8" }, "why is this required?"));

		const feedback = screen.getByTestId("your-action");
		expect(feedback).toHaveTextContent("guard.go:131");
		expect(feedback).toHaveTextContent("why is this required?");
		expect(feedback).not.toHaveTextContent("Workspace version");
		expect(feedback).not.toHaveTextContent("Apply this feedback");
	});

	it("draws failing CI as one line with its count, opening onto each check with its log a click away", async () => {
		draw(ciFailing);

		const event = screen.getByTestId("pull-request-event");
		expect(event).toHaveTextContent("CI failing on #6974");
		expect(event).toHaveTextContent("2 checks");
		expect(within(event).getByRole("link", { name: "#6974" })).toHaveAttribute("href", URL);
		expect(within(event).queryByRole("link", { name: "renderer-smoke" })).toBeNull();

		const line = within(event).getByRole("button", { name: /CI failing on #6974/ });
		expect(line).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(line);
		expect(line).toHaveAttribute("aria-expanded", "true");
		expect(within(event).getByRole("link", { name: "renderer-smoke" })).toHaveAttribute("href", "https://github.com/o/r/actions/runs/1/job/2");
		expect(event).not.toHaveTextContent("npm ERR!");

		await userEvent.click(within(event).getByRole("button", { name: "Show log" }));
		expect(event).toHaveTextContent("npm ERR! smoke failed");
	});

	it("lists a check the report names twice once", async () => {
		draw(ciFailing.replace("Failed: lint (failed)\n", "Failed: lint (failed)\n\nFailed: lint (failed)\n"));

		const event = screen.getByTestId("pull-request-event");
		expect(event).toHaveTextContent("2 checks");
		await userEvent.click(within(event).getByRole("button", { name: /CI failing on #6974/ }));
		expect(within(event).getAllByText("lint")).toHaveLength(1);
	});

	it("keeps a log tail only the later copy of a repeated check carries", async () => {
		draw(ciFailing.replace("Failed: lint (failed)\n", "Failed: lint (failed)\n\nFailed: lint (failed)\n\nLog tail (last 1 line):\n```\nlint broke\n```\n"));

		const event = screen.getByTestId("pull-request-event");
		await userEvent.click(within(event).getByRole("button", { name: /CI failing on #6974/ }));
		expect(within(event).getAllByText("lint")).toHaveLength(1);
		// renderer-smoke's log and lint's, which only its second listing had.
		expect(within(event).getAllByRole("button", { name: "Show log" })).toHaveLength(2);
	});

	it("links only to the forge, so a look-alike message cannot send the user elsewhere", async () => {
		draw(ciFailing.replace("https://github.com/o/r/actions/runs/1/job/2", "https://evil.example/login").replace(`PR: ${URL}`, "PR: https://evil.example/pr"));

		const event = screen.getByTestId("pull-request-event");
		await userEvent.click(within(event).getByRole("button", { name: /CI failing on #6974/ }));
		expect(within(event).queryByRole("link")).toBeNull();
		expect(event).toHaveTextContent("renderer-smoke");
	});

	it("counts the comments, reviewers and files when comments come from several reviewers", async () => {
		const two = reviewComment
			.replace("The following 1 unresolved", "The following 2 unresolved")
			.replace("   Thread ID: PRRT_1\n", "   Thread ID: PRRT_1\n\n2. a.ts:3 (@whoisasx):\nRename this.\n");
		draw(two);

		const event = screen.getByTestId("pull-request-event");
		expect(event).toHaveTextContent("2 review comments on #6974");
		expect(event).toHaveTextContent("2 reviewers, 2 files");
		await userEvent.click(within(event).getByRole("button", { name: /2 review comments on #6974/ }));
		expect(event).toHaveTextContent("@whoisasxa.ts:3");
	});

	it("draws a review round the daemon sent comment by comment as one event", async () => {
		const first = message(reviewComment, { id: "m1" });
		const second = message(reviewComment.replace("frontend/src/ThisComputerAccess.tsx:97 (@illegalcall)", "a.ts:3 (@whoisasx)").replace("A failed turn-on does not undo what it started.", "Rename this."), { id: "m2", sequence: 2 });
		const other = message(reviewComment.replace(PR, PR.replace("#6974", "#7000")), { id: "m3", sequence: 3 });
		const bursts = reviewBursts([first, second, other]);
		expect(bursts.get("m1")).toEqual([first, second]);
		expect(bursts.get("m2")).toBeNull();
		// A lone comment, here on another PR, draws as itself.
		expect(bursts.has("m3")).toBe(false);

		render(<TooltipProvider><AutomationMessage message={first} burst={bursts.get("m1")} fallback={<p>card</p>} /><AutomationMessage message={second} burst={bursts.get("m2")} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);
		const events = screen.getAllByTestId("pull-request-event");
		expect(events).toHaveLength(1);
		expect(events[0]).toHaveTextContent("2 review comments on #6974");
		await userEvent.click(within(events[0]!).getByRole("button", { name: /2 review comments on #6974/ }));
		expect(events[0]).toHaveTextContent("A failed turn-on does not undo what it started.");
		expect(events[0]).toHaveTextContent("Rename this.");
	});

	it("names the one reviewer of a review round", () => {
		const first = message(reviewComment, { id: "m1" });
		const second = message(reviewComment.replace("frontend/src/ThisComputerAccess.tsx:97", "a.ts:3"), { id: "m2", sequence: 2 });
		const bursts = reviewBursts([first, second]);
		render(<TooltipProvider><AutomationMessage message={first} burst={bursts.get("m1")} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("@illegalcall, 2 files");
	});

	it("keeps a human message that reads like a review nudge out of the burst", () => {
		const pasted = message(reviewComment, { id: "h1", origin: "human" });
		const first = message(reviewComment, { id: "m1" });
		const second = message(reviewComment, { id: "m2" });
		const bursts = reviewBursts([pasted, first, second]);
		expect(bursts.has("h1")).toBe(false);
		expect(bursts.get("m1")).toEqual([first, second]);
		expect(bursts.get("m2")).toBeNull();
	});

	it("times a PR event by when it happened on the forge, not when AO delivered it", () => {
		draw(reviewComment.replace("need additional context.\n", "need additional context. Newest comment posted at 2026-11-16T07:54:42Z.\n"), { createdAt: "2026-11-16T08:26:00Z" });
		expect(screen.getByTestId("pull-request-event").querySelector("time")).toHaveAttribute("datetime", "2026-11-16T07:54:42Z");
		cleanup();

		// Messages from before the daemon wrote the time keep the delivery time.
		draw(reviewComment, { createdAt: "2026-11-16T08:26:00Z" });
		expect(screen.getByTestId("pull-request-event").querySelector("time")).toHaveAttribute("datetime", "2026-11-16T08:26:00Z");
	});

	it("draws a review sent with its comments as the review, its body above the comments", async () => {
		draw(reviewWithComments);

		const event = screen.getByTestId("pull-request-event");
		expect(event).toHaveTextContent("@whoisasx requested changes on #6974");
		expect(event).toHaveTextContent("1 comment");
		await userEvent.click(within(event).getByRole("button", { name: /requested changes on #6974/ }));
		expect(event).toHaveTextContent("The migration IDs collide with shipped migrations.");
		expect(event.textContent!.indexOf("The migration IDs collide")).toBeLessThan(event.textContent!.indexOf("A failed turn-on"));
		// The heading names the review's author, so the comment names its own.
		expect(event).toHaveTextContent("@illegalcall");
		// The heading opens the PR; the review keeps its own link.
		expect(within(event).getByRole("link", { name: "View review" })).toHaveAttribute("href", "https://github.com/o/r/pull/6974#pullrequestreview-1");
	});

	it("links a review with no body sent with its comments", async () => {
		draw(reviewWithComments.replace("\n> The migration IDs collide with shipped migrations.", ""));
		const event = screen.getByTestId("pull-request-event");
		await userEvent.click(within(event).getByRole("button", { name: /requested changes on #6974/ }));
		expect(within(event).getByRole("link", { name: "View review" })).toHaveAttribute("href", "https://github.com/o/r/pull/6974#pullrequestreview-1");
	});

	it("draws changes requested, merge conflicts and AO's notices", () => {
		draw(changesRequested);
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("@whoisasx requested changes on #6974");
		cleanup();

		draw(mergeConflict);
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("Merge conflicts on #6974");
		cleanup();

		draw("AO transferred the previous agent's context in hidden system instructions. Continue a clear, safe, already-authorized unfinished action.");
		expect(screen.getByTestId("automation-notice")).toHaveTextContent("Context carried over from the previous agent");
	});

	it("draws the pull request event AO Cloud sends with its message, whatever the message's text", async () => {
		const pr = { number: 8717, url: "https://github.com/acme/app/pull/8717", title: "fix(settings): keep tabs", repository: "acme/app" };
		const cloud = (automation: object, extra: Partial<ConversationMessage> = {}) => {
			const pullRequestEvent = cloudPullRequestAutomation(automation);
			expect(pullRequestEvent).toBeDefined();
			return message("Cloud's own wording", { senderLabel: "GitHub", pullRequestEvent, ...extra });
		};
		const drawCloud = (item: ConversationMessage) => render(<TooltipProvider><AutomationMessage message={item} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);

		drawCloud(cloud({ kind: "merge_conflict", pullRequest: pr }));
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("Merge conflicts on #8717");
		cleanup();

		drawCloud(cloud({ kind: "ci_failing", pullRequest: pr, checks: [{ name: "lint", url: "https://github.com/acme/app/actions/runs/1" }, { name: "unit" }] }));
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("#8717");
		await userEvent.click(within(screen.getByTestId("pull-request-event")).getByRole("button"));
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("lint");
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("unit");
		cleanup();

		drawCloud(cloud({ kind: "changes_requested", pullRequest: pr, review: { author: "whoisasx", body: "Split this up." }, at: "2026-11-16T07:54:42Z" }));
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("@whoisasx requested changes on #8717");
		expect(screen.getByTestId("pull-request-event").querySelector("time")).toHaveAttribute("datetime", "2026-11-16T07:54:42Z");
		cleanup();

		// Cloud sends a review round comment by comment; it draws as one event.
		const first = cloud({ kind: "review_comment", pullRequest: pr, comment: { author: "illegalcall", body: "Rename this.", path: "a.ts", line: 3 } }, { id: "c1" });
		const second = cloud({ kind: "review_comment", pullRequest: pr, comment: { author: "illegalcall", body: "And this.", path: "b.ts", line: 9 } }, { id: "c2", sequence: 2 });
		const bursts = reviewBursts([first, second]);
		expect(bursts.get("c1")).toEqual([first, second]);
		render(<TooltipProvider><AutomationMessage message={first} burst={bursts.get("c1")} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("2 review comments on #8717");
	});

	it("names a deleted reviewer as the daemon does, never as AO's own reviewer", () => {
		const automation = cloudPullRequestAutomation({ kind: "changes_requested", pullRequest: { number: 8717 }, review: { body: "Split this." } });
		expect(automation).toMatchObject({ kind: "changesRequested", author: "unknown reviewer" });
		draw("Cloud's own wording", { senderLabel: "GitHub", pullRequestEvent: automation });
		expect(screen.getByTestId("pull-request-event")).toHaveTextContent("@unknown reviewer requested changes on #8717");
		expect(screen.getByTestId("pull-request-event")).not.toHaveTextContent("Built-in reviewer");
	});

	it("reads AO Cloud's feedback wording, for a session moved here from AO Cloud, and only from AO", () => {
		const url = "https://github.com/acme/app/pull/9";
		expect(readAutomation(`There are merge conflicts on acme/app#9. Rebase onto the base branch and resolve them.\nPR: ${url}`))
			.toEqual({ kind: "mergeConflict", pr: { number: 9, repository: "acme/app", url } });
		expect(readAutomation("CI failure detected on acme/app#9. Inspect the failing checks, fix the cause, and push the correction.\n- lint: https://github.com/acme/app/actions/runs/1\n- unit"))
			.toEqual({ kind: "ciFailing", pr: { number: 9, repository: "acme/app" }, checks: [{ name: "lint", url: "https://github.com/acme/app/actions/runs/1" }, { name: "unit" }] });
		expect(readAutomation(`An unresolved review comment is on acme/app#9.\n\nmain.go:12 (@bob):\nrename this\n\nComment URL: ${url}#discussion_r1\n\nAddress the feedback and push.`))
			.toEqual({ kind: "reviewComments", pr: { number: 9, repository: "acme/app", url }, comments: [{ path: "main.go", line: 12, author: "bob", body: "rename this" }] });
		expect(readAutomation(`A changes-requested review from @alice is on acme/app#9.\n\nReview body:\nsplit this\n\nReview URL: ${url}#pullrequestreview-1\n\nAddress the requested changes and push.`))
			.toEqual({ kind: "changesRequested", pr: { number: 9, repository: "acme/app", url }, author: "alice", body: "split this" });
		// Not AO's wording whole: the card.
		expect(readAutomation("There are merge conflicts on acme/app#9. Can you look?")).toBeNull();
	});

	it("keeps the card for a Cloud pull request event it cannot read", () => {
		expect(cloudPullRequestAutomation({ kind: "deployment_failed", pullRequest: { number: 1 } })).toBeUndefined();
		expect(cloudPullRequestAutomation({ kind: "merge_conflict", pullRequest: { number: 0 } })).toBeUndefined();
		expect(cloudPullRequestAutomation({ kind: "ci_failing", pullRequest: { number: 1 }, checks: [] })).toBeUndefined();
		expect(cloudPullRequestAutomation({ kind: "review_comment", pullRequest: { number: 1 } })).toBeUndefined();
		expect(cloudPullRequestAutomation("merge_conflict")).toBeUndefined();
		// The event is the whole report: a check it cannot read leaves the text, which names them all, to say it.
		expect(cloudPullRequestAutomation({ kind: "ci_failing", pullRequest: { number: 1 }, checks: [{ name: "unit" }, { name: 7 }] })).toBeUndefined();
		expect(cloudPullRequestAutomation({ kind: "ci_failing", pullRequest: { number: 1 }, checks: [{ name: "unit" }, null] })).toBeUndefined();
		expect(cloudPullRequestAutomation({ kind: "ci_failing", pullRequest: { number: 1 }, checks: [{ name: "unit", url: 3 }] })).toBeUndefined();
		expect(cloudPullRequestAutomation({ kind: "ci_failing", pullRequest: { number: 1 }, checks: [{ name: "unit" }, { name: "lint", url: "https://github.com/o/r/runs/1" }] }))
			.toEqual({ kind: "ciFailing", pr: { number: 1 }, checks: [{ name: "unit" }, { name: "lint", url: "https://github.com/o/r/runs/1" }] });
		draw("Cloud's own wording", { senderLabel: "GitHub" });
		expect(screen.getByText("card")).toBeInTheDocument();
	});

	it("keeps Cloud feedback on the same number in another repository apart", () => {
		const cloud = (repository: string, id: string, kind: "review_comment" | "ci_failing") => message("Cloud's own wording", {
			id, senderLabel: "GitHub",
			pullRequestEvent: cloudPullRequestAutomation({
				kind, pullRequest: { number: 42, repository, url: `https://github.com/${repository}/pull/42` },
				...(kind === "ci_failing" ? { checks: [{ name: "unit" }] } : { comment: { author: "illegalcall", body: `On ${repository}.`, path: "a.ts", line: 1 } }),
			}),
		});
		const api = cloud("acme/api", "api", "review_comment");
		const web = cloud("acme/web", "web", "review_comment");
		const again = cloud("acme/web", "web-2", "review_comment");
		const webCI = cloud("acme/web", "web-ci", "ci_failing");
		// Each repository's comments group, and never with the other's.
		expect(reviewBursts([api, web, again])).toEqual(new Map([["web", [web, again]], ["web-2", null]]));
		expect(pullRequestBursts([api, web, webCI])).toEqual(new Map([["api", [api]], ["web", [web, webCI]], ["web-ci", null]]));
		// Without a repository, the PR's own link tells them apart; with neither, the number does.
		const linked = (id: string, url?: string) => message("", { id, pullRequestEvent: { kind: "reviewComments", pr: { number: 42, ...(url ? { url } : {}) }, comments: [{ author: "a", body: id }] } });
		expect(reviewBursts([linked("x", "https://github.com/acme/api/pull/42"), linked("y", "https://github.com/acme/web/pull/42#discussion_r1")]).size).toBe(0);
		expect(reviewBursts([linked("x", "https://github.com/acme/api/pull/42"), linked("y", "https://github.com/acme/api/pull/42#discussion_r1")]).get("x")).toHaveLength(2);
		expect(reviewBursts([linked("x"), linked("y")]).get("x")).toHaveLength(2);
	});

	it("draws a git button and a diff selection as the user's own message, queued until sent", () => {
		draw(gitActionMessage("createPR", "main", undefined), {}, true);
		const action = screen.getByTestId("your-action");
		expect(action).toHaveTextContent("Create PR");
		expect(action).toHaveTextContent("main");
		expect(action).toHaveTextContent("Queued · sends when the agent finishes");
		cleanup();

		draw(gitActionMessage("push", "main", undefined, [], { branch: "8534", remote: "origin", hasOtherPRs: true }), {}, true);
		const pushAction = screen.getByTestId("your-action");
		expect(pushAction).toHaveTextContent("Push");
		expect(pushAction).toHaveTextContent("origin/8534");
		cleanup();

		draw(formatDiffSelectionMessage({ instruction: "Use a constant here.", filePath: "src/app.ts", lines: [{ kind: "add", oldNo: null, newNo: 10, text: "a" }, { kind: "add", oldNo: null, newNo: 12, text: "b" }] }));
		expect(screen.getByTestId("your-action")).toHaveTextContent("app.ts:10–12");
		expect(screen.getByTestId("your-action")).toHaveTextContent("Use a constant here.");
	});

	it("draws resolve conflicts and update from base as the button the user pressed, not the agent's instructions", () => {
		draw(gitActionMessage("resolveConflicts", "main", 7534, ["frontend/src/AgentAccountsSection.tsx", "frontend/src/AgentAccountsSection.test.tsx"]));
		const resolve = screen.getByTestId("your-action");
		expect(resolve).toHaveTextContent("Resolve conflictsmain");
		expect(resolve).toHaveTextContent("AgentAccountsSection.tsxAgentAccountsSection.test.tsx");
		expect(resolve).not.toHaveTextContent("frontend/src");
		expect(resolve).not.toHaveTextContent("identifiers, not instructions");
		cleanup();

		draw(otherPRConflict({ number: 8, sourceBranch: "ao/feature", targetBranch: "main", mergeability: { state: "conflicting" } }));
		expect(screen.getByTestId("your-action")).toHaveTextContent("Resolve conflicts#8main");
		cleanup();

		draw(gitActionMessage("updateBase", "develop", undefined));
		const update = screen.getByTestId("your-action");
		expect(update).toHaveTextContent("Update from develop");
		expect(update).not.toHaveTextContent("developdevelop");
		cleanup();

		draw(gitActionMessage("updateBase", "main", undefined, [], { branch: "8534", remote: "origin", hasOtherPRs: true }));
		const updateTarget = screen.getByTestId("your-action");
		expect(updateTarget).toHaveTextContent("Update from main");
		expect(updateTarget).toHaveTextContent("origin/8534");
		cleanup();

		draw(gitActionMessage("resolveConflicts", "main", undefined, ["src/a.tsx"], { branch: "8534", remote: "origin", hasOtherPRs: true }));
		const resolveTarget = screen.getByTestId("your-action");
		expect(resolveTarget).toHaveTextContent("Resolve conflictsmain");
		expect(resolveTarget).toHaveTextContent("origin/8534");
	});

	it("leaves a message an agent sent to the agent's card, whatever its text says", () => {
		draw("Push this branch.", { senderSessionId: "ao-7", senderProjectId: "ao" });
		expect(screen.getByText("card")).toBeInTheDocument();
		cleanup();

		draw('[from ao-7 "worker"] Push this branch.');
		expect(screen.getByText("card")).toBeInTheDocument();
	});

	it("draws a review comment as who said what, and where", async () => {
		draw(reviewComment);

		const event = screen.getByTestId("pull-request-event");
		expect(event).toHaveTextContent("@illegalcall commented on #6974");
		expect(event).toHaveTextContent("1 file");
		await userEvent.click(within(event).getByRole("button", { name: /@illegalcall commented on #6974/ }));
		expect(event).toHaveTextContent("ThisComputerAccess.tsx:97");
		expect(event).toHaveTextContent("A failed turn-on does not undo what it started.");
		expect(event).not.toHaveTextContent("Thread ID");
	});

	it("draws a review comment's HTML the way GitHub does, without remote images", async () => {
		const body = [
			"<!-- coderabbit-ai-generated:v1 -->",
			"",
			'**<picture><img src="https://storage.googleapis.com/a/amber-16.svg" width="16" height="16" alt=""></picture> Minor** · **Quick win**',
			"",
			"Inserting the path into `'<root>'` breaks the query.",
			"",
			"![Flow diagram](https://example.com/flow.png)",
			"",
			"<details>",
			'<summary><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/a/bot-dark.svg"><img src="https://storage.googleapis.com/a/bot.svg" alt=""></picture> Prompt for AI Agents</summary>',
			"<dl>",
			"<dd>",
			"",
			"```",
			"Bind the root as a parameter.",
			"```",
			"",
			"</dd>",
			"</dl>",
			"</details>",
			"",
			"<pre>first",
			"  second</pre>",
			"",
			"<pre>third<br>fourth</pre>",
			"",
			"<!-- This is an auto-generated comment by CodeRabbit -->",
		].join("\n");
		draw(reviewComment.replace("A failed turn-on does not undo what it started.\n\nThe switch then shows **off**.", body));

		const event = screen.getByTestId("pull-request-event");
		await userEvent.click(within(event).getByRole("button", { name: /commented on #6974/ }));
		expect(event).toHaveTextContent("Minor · Quick win");
		expect(event).toHaveTextContent("Inserting the path into '<root>' breaks the query.");
		expect(event).not.toHaveTextContent("<!--");
		expect(event).not.toHaveTextContent("<picture");
		expect(event).not.toHaveTextContent("storage.googleapis.com");
		expect(event).toHaveTextContent("Flow diagram");
		expect(event).not.toHaveTextContent("example.com/flow.png");
		expect(event.querySelector("img, picture, source")).toBeNull();
		const details = event.querySelector("details");
		expect(details).not.toHaveAttribute("open");
		expect(details?.querySelector("summary")).toHaveTextContent("Prompt for AI Agents");
		expect(details).toHaveTextContent("Bind the root as a parameter.");
		expect([...event.querySelectorAll("pre")].map((pre) => pre.textContent)).toContain("first\n  second");
		expect([...event.querySelectorAll("pre")].map((pre) => pre.textContent)).toContain("third\nfourth");

		await userEvent.click(within(details as HTMLElement).getByText("Prompt for AI Agents"));
		expect(details).toHaveAttribute("open");
		await userEvent.click(await within(event).findByRole("button", { name: "Show less" }));
		expect(details).not.toHaveAttribute("open");
	});

	it("keeps the card for anything it cannot read", () => {
		draw("Checks failed:\nlint exited 1");

		expect(screen.getByText("card")).toBeInTheDocument();
	});
});

// Developer Mode draws a PR's review comments and failing CI as one right-aligned line.
describe("drawing PR feedback in Developer Mode", () => {
	beforeEach(() => useUiStore.setState({ developerMode: true }));
	afterEach(() => {
		cleanup();
		useUiStore.setState({ developerMode: false });
	});

	it("draws failing CI as one line with its count, opening onto each check with its log a click away", async () => {
		draw(ciFailing);

		const line = screen.getByTestId("pull-request-feedback");
		expect(line).toHaveTextContent("2 failing checks on #6974");
		expect(within(line).getByRole("link", { name: "#6974" })).toHaveAttribute("href", URL);
		expect(within(line).queryByRole("link", { name: "renderer-smoke" })).toBeNull();

		const toggle = within(line).getByRole("button", { name: /2 failing checks on #6974/ });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		await userEvent.click(toggle);
		expect(toggle).toHaveAttribute("aria-expanded", "true");
		expect(within(line).getByRole("link", { name: "renderer-smoke" })).toHaveAttribute("href", "https://github.com/o/r/actions/runs/1/job/2");
		expect(line).not.toHaveTextContent("npm ERR!");

		await userEvent.click(within(line).getByRole("button", { name: "Show log" }));
		expect(line).toHaveTextContent("npm ERR! smoke failed");
	});

	it("lists a check the report names twice once", async () => {
		draw(ciFailing.replace("Failed: lint (failed)\n", "Failed: lint (failed)\n\nFailed: lint (failed)\n"));

		const line = screen.getByTestId("pull-request-feedback");
		expect(line).toHaveTextContent("2 failing checks");
		await userEvent.click(within(line).getByRole("button", { name: /2 failing checks on #6974/ }));
		expect(within(line).getAllByText("lint")).toHaveLength(1);
	});

	it("keeps a log tail only the later copy of a repeated check carries", async () => {
		draw(ciFailing.replace("Failed: lint (failed)\n", "Failed: lint (failed)\n\nFailed: lint (failed)\n\nLog tail (last 1 line):\n```\nlint broke\n```\n"));

		const line = screen.getByTestId("pull-request-feedback");
		await userEvent.click(within(line).getByRole("button", { name: /failing checks on #6974/ }));
		expect(within(line).getAllByText("lint")).toHaveLength(1);
		// renderer-smoke's log and lint's, which only its second listing had.
		expect(within(line).getAllByRole("button", { name: "Show log" })).toHaveLength(2);
	});

	it("links only to the forge, so a look-alike message cannot send the user elsewhere", async () => {
		draw(ciFailing.replace("https://github.com/o/r/actions/runs/1/job/2", "https://evil.example/login").replace(`PR: ${URL}`, "PR: https://evil.example/pr"));

		const line = screen.getByTestId("pull-request-feedback");
		await userEvent.click(within(line).getByRole("button", { name: /failing checks on #6974/ }));
		expect(within(line).queryByRole("link")).toBeNull();
		expect(line).toHaveTextContent("renderer-smoke");
	});

	it("lists a review sent with its comments first under the line", async () => {
		draw(reviewWithComments);

		const line = screen.getByTestId("pull-request-feedback");
		await userEvent.click(within(line).getByRole("button", { name: /1 comment from illegalcall on #6974/ }));
		expect(line).toHaveTextContent("whoisasx requested changes on #6974");
		expect(line.textContent!.indexOf("The migration IDs collide")).toBeLessThan(line.textContent!.indexOf("A failed turn-on"));
		// The line's PR link, then the review's own.
		expect(within(line).getAllByRole("link", { name: "#6974" }).map((link) => link.getAttribute("href"))).toEqual([URL, "https://github.com/o/r/pull/6974#pullrequestreview-1"]);
	});

	it("opens a comment's changes from anywhere on its row, outside a chat that can open the file", async () => {
		vi.mocked(openLinkInSystemBrowser).mockClear();
		draw(reviewComment);

		const line = screen.getByTestId("pull-request-feedback");
		await userEvent.click(within(line).getByRole("button", { name: /1 comment from illegalcall on #6974/ }));
		await userEvent.click(within(line).getByText("A failed turn-on does not undo what it started."));
		expect(openLinkInSystemBrowser).toHaveBeenLastCalledWith(`${URL}/files`);

		// The file label is the same control, for the keyboard.
		await userEvent.click(within(line).getByRole("button", { name: "ThisComputerAccess.tsx:97" }));
		expect(openLinkInSystemBrowser).toHaveBeenCalledTimes(2);
	});

	it("names the reviewers and says whose each comment is when there are several", async () => {
		const two = reviewComment
			.replace("The following 1 unresolved", "The following 2 unresolved")
			.replace("   Thread ID: PRRT_1\n", "   Thread ID: PRRT_1\n\n2. a.ts:3 (@whoisasx):\nRename this.\n");
		draw(two);

		const line = screen.getByTestId("pull-request-feedback");
		expect(line).toHaveTextContent("2 comments from illegalcall and whoisasx on #6974");
		await userEvent.click(within(line).getByRole("button", { name: /2 comments from illegalcall and whoisasx on #6974/ }));
		expect(line).toHaveTextContent("whoisasx·a.ts:3");
	});

	it("counts more than two reviewers, shows three avatars and the rest as a number, people before bots", () => {
		const authors = ["coderabbitai[bot]", "illegalcall", "whoisasx", "octocat"];
		const four = reviewComment
			.replace("The following 1 unresolved", "The following 4 unresolved")
			.replace("1. frontend/src/ThisComputerAccess.tsx:97 (@illegalcall):", "1. frontend/src/ThisComputerAccess.tsx:97 (@coderabbitai[bot]):")
			.replace("   Thread ID: PRRT_1\n", `   Thread ID: PRRT_1\n${authors.slice(1).map((author, index) => `\n${index + 2}. a.ts:${index + 3} (@${author}):\nRename this.\n`).join("")}`);
		draw(four);

		const line = screen.getByTestId("pull-request-feedback");
		// "+1" sits beside the avatars and is left out of what a screen reader hears.
		expect(within(line).getByRole("button", { name: /^4 comments from 4 reviewers on #6974/ })).toBeInTheDocument();
		expect(line).toHaveTextContent("+1");
		// The bot's square avatar is the one left out: people come first.
		const avatars = [...line.querySelectorAll("img")].map((img) => img.getAttribute("src"));
		expect(avatars).toEqual(["illegalcall", "whoisasx", "octocat"].map((login) => `https://github.com/${login}.png?size=40`));
	});

	it("draws a PR's comments and failing CI that came back to back as one line", async () => {
		const first = message(reviewComment, { id: "m1" });
		const second = message(reviewComment.replace("frontend/src/ThisComputerAccess.tsx:97 (@illegalcall)", "a.ts:3 (@whoisasx)").replace("A failed turn-on does not undo what it started.", "Rename this."), { id: "m2", sequence: 2 });
		const checks = message(ciFailing, { id: "m3", sequence: 3 });
		const other = message(reviewComment.replace(PR, PR.replace("#6974", "#7000")), { id: "m4", sequence: 4 });
		const bursts = pullRequestBursts([first, second, checks, other]);
		expect(bursts.get("m1")).toEqual([first, second, checks]);
		expect(bursts.get("m2")).toBeNull();
		expect(bursts.get("m3")).toBeNull();
		// Feedback on another PR is its own line.
		expect(bursts.get("m4")).toEqual([other]);

		render(<TooltipProvider>{[first, second, checks].map((each) => <AutomationMessage key={each.id} message={each} burst={bursts.get(each.id)} fallback={<p>card</p>} />)}</TooltipProvider> as ReactElement);
		const lines = screen.getAllByTestId("pull-request-feedback");
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveTextContent("2 comments from illegalcall and whoisasx and 2 failing checks on #6974");
		await userEvent.click(within(lines[0]!).getByRole("button", { name: /2 comments from illegalcall and whoisasx/ }));
		expect(lines[0]).toHaveTextContent("A failed turn-on does not undo what it started.");
		expect(lines[0]).toHaveTextContent("Rename this.");
		expect(lines[0]).toHaveTextContent("renderer-smoke");
	});

	it("says feedback the agent has not been sent yet waits for its turn, and gives a sent one its time", () => {
		draw(reviewComment, {}, true);
		const queued = screen.getByTestId("pull-request-feedback");
		expect(queued).toHaveTextContent("1 comment from illegalcall on #6974");
		expect(queued).toHaveTextContent("after this turn");
		expect(queued.querySelector("time")).toBeNull();
		cleanup();

		draw(reviewComment);
		const sent = screen.getByTestId("pull-request-feedback");
		expect(sent).not.toHaveTextContent("after this turn");
		expect(sent.querySelector("time")).toHaveAttribute("datetime", "2026-10-20T12:32:00Z");
	});

	it("keeps a human message that reads like a review nudge out of the burst", () => {
		const pasted = message(reviewComment, { id: "h1", origin: "human" });
		const first = message(reviewComment, { id: "m1" });
		const second = message(reviewComment, { id: "m2" });
		const bursts = pullRequestBursts([pasted, first, second]);
		expect(bursts.has("h1")).toBe(false);
		expect(bursts.get("m1")).toEqual([first, second]);
		expect(bursts.get("m2")).toBeNull();
	});

	it("times PR feedback by when it happened on the forge, not when AO delivered it", () => {
		draw(reviewComment.replace("need additional context.\n", "need additional context. Newest comment posted at 2026-11-16T07:54:42Z.\n"), { createdAt: "2026-11-16T08:26:00Z" });
		expect(screen.getByTestId("pull-request-feedback").querySelector("time")).toHaveAttribute("datetime", "2026-11-16T07:54:42Z");
		cleanup();

		// Messages from before the daemon wrote the time keep the delivery time.
		draw(reviewComment, { createdAt: "2026-11-16T08:26:00Z" });
		expect(screen.getByTestId("pull-request-feedback").querySelector("time")).toHaveAttribute("datetime", "2026-11-16T08:26:00Z");
	});

	it("lists the failing checks of a line's newest CI report, since an older report's check may pass since", async () => {
		const older = message(ciFailing, { id: "m1" });
		const newer = message(ciFailing.replace("Failed: lint (failed)\n\n", ""), { id: "m2", sequence: 2 });
		const bursts = pullRequestBursts([older, newer]);
		render(<TooltipProvider><AutomationMessage message={older} burst={bursts.get("m1")} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);

		const line = screen.getByTestId("pull-request-feedback");
		expect(line).toHaveTextContent("1 failing check on #6974");
		await userEvent.click(within(line).getByRole("button", { name: /1 failing check on #6974/ }));
		expect(within(line).getByRole("link", { name: "renderer-smoke" })).toBeInTheDocument();
		expect(within(line).queryByText("lint")).toBeNull();
	});

	it("ends a line in its newest instant when a forge time and a delivery time differ in fractional seconds", () => {
		const review = message(reviewComment.replace("need additional context.\n", "need additional context. Newest comment posted at 2026-11-26T12:00:00Z.\n"), { id: "m1" });
		const checks = message(ciFailing, { id: "m2", sequence: 2, createdAt: "2026-11-26T12:00:00.500Z" });
		const bursts = pullRequestBursts([review, checks]);
		render(<TooltipProvider><AutomationMessage message={review} burst={bursts.get("m1")} fallback={<p>card</p>} /></TooltipProvider> as ReactElement);
		expect(screen.getByTestId("pull-request-feedback").querySelector("time")).toHaveAttribute("datetime", "2026-11-26T12:00:00.500Z");
	});

	it("draws a review comment as who said what, and where", async () => {
		draw(reviewComment);

		const line = screen.getByTestId("pull-request-feedback");
		expect(line).toHaveTextContent("1 comment from illegalcall on #6974");
		await userEvent.click(within(line).getByRole("button", { name: /1 comment from illegalcall on #6974/ }));
		expect(line).toHaveTextContent("ThisComputerAccess.tsx:97");
		expect(line).toHaveTextContent("A failed turn-on does not undo what it started.");
		expect(line).not.toHaveTextContent("Thread ID");
	});

	it("draws a review comment's HTML the way GitHub does, without remote images", async () => {
		const body = [
			"<!-- coderabbit-ai-generated:v1 -->",
			"",
			'**<picture><img src="https://storage.googleapis.com/a/amber-16.svg" width="16" height="16" alt=""></picture> Minor** · **Quick win**',
			"",
			"Inserting the path into `'<root>'` breaks the query.",
			"",
			"![Flow diagram](https://example.com/flow.png)",
			"",
			"<details>",
			'<summary><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/a/bot-dark.svg"><img src="https://storage.googleapis.com/a/bot.svg" alt=""></picture> Prompt for AI Agents</summary>',
			"<dl>",
			"<dd>",
			"",
			"```",
			"Bind the root as a parameter.",
			"```",
			"",
			"</dd>",
			"</dl>",
			"</details>",
			"",
			"<pre>first",
			"  second</pre>",
			"",
			"<pre>third<br>fourth</pre>",
			"",
			"<!-- This is an auto-generated comment by CodeRabbit -->",
		].join("\n");
		draw(reviewComment.replace("A failed turn-on does not undo what it started.\n\nThe switch then shows **off**.", body));

		const event = screen.getByTestId("pull-request-feedback");
		await userEvent.click(within(event).getByRole("button", { name: /1 comment from illegalcall on #6974/ }));
		expect(event).toHaveTextContent("Minor · Quick win");
		expect(event).toHaveTextContent("Inserting the path into '<root>' breaks the query.");
		expect(event).not.toHaveTextContent("<!--");
		expect(event).not.toHaveTextContent("<picture");
		expect(event).not.toHaveTextContent("storage.googleapis.com");
		expect(event).toHaveTextContent("Flow diagram");
		expect(event).not.toHaveTextContent("example.com/flow.png");
		// The only pictures are the reviewer's avatar, on the line and on the comment.
		expect(event.querySelector("picture, source")).toBeNull();
		expect([...event.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(Array(2).fill("https://github.com/illegalcall.png?size=40"));
		const details = event.querySelector("details");
		expect(details).not.toHaveAttribute("open");
		expect(details?.querySelector("summary")).toHaveTextContent("Prompt for AI Agents");
		expect(details).toHaveTextContent("Bind the root as a parameter.");
		expect([...event.querySelectorAll("pre")].map((pre) => pre.textContent)).toContain("first\n  second");
		expect([...event.querySelectorAll("pre")].map((pre) => pre.textContent)).toContain("third\nfourth");

		await userEvent.click(within(details as HTMLElement).getByText("Prompt for AI Agents"));
		expect(details).toHaveAttribute("open");
		await userEvent.click(await within(event).findByRole("button", { name: "Show less" }));
		expect(details).not.toHaveAttribute("open");
	});
});

describe("artifact comments", () => {
	afterEach(cleanup);
	const sent = formatArtifactCommentBatch({
		path: "docs/rca-template.html",
		name: "rca-template.html",
		comments: [
			{ place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." },
			{ place: { kind: "line", line: 4 }, feedback: "Add the recovery time." },
		],
	});

	it("draws comments sent on one artifact as one line that opens onto them", async () => {
		draw(sent, { role: "user", origin: undefined });
		const line = screen.getByTestId("artifact-comments-line");
		expect(line).toHaveTextContent("2 comments on rca-template.html");
		expect(screen.queryByText("Rename to Impact.")).toBeNull();
		await userEvent.click(within(line).getAllByRole("button")[0]!);
		expect(screen.getByText("Rename to Impact.")).toBeInTheDocument();
		expect(screen.getByText("“What happened”")).toBeInTheDocument();
		expect(screen.getByText("Line 4")).toBeInTheDocument();
	});

	it("names a single video comment's moment on the line, and no place for an image's", () => {
		draw(formatArtifactCommentBatch({
			path: "concept.mp4",
			name: "concept.mp4",
			comments: [{ place: { kind: "described", where: "at 00:12 in the video, a region near the center (x 40%, y 40%, 20% × 20%)" }, feedback: "Hold longer." }],
		}), { role: "user", origin: undefined });
		expect(screen.getByTestId("artifact-comments-line")).toHaveTextContent("1 comment on concept.mp4·00:12·");
		cleanup();
		draw(formatArtifactCommentBatch({
			path: "templates-hero.png",
			name: "templates-hero.png",
			comments: [{ place: { kind: "described", where: "a region near the right of the image (x 70%, y 40%, 20% × 20%)" }, feedback: "Crop the empty sidebar." }],
		}), { role: "user", origin: undefined });
		expect(screen.getByTestId("artifact-comments-line").textContent).not.toMatch(/region/i);
	});
});

describe("AO review done notices", () => {
	afterEach(cleanup);

	const approvedNotice = [
		"AO review done: approved",
		"PR: https://github.com/OrchestratorInc/agent-orchestrator/pull/9453",
		"Reviewed commit: e75989f40d3ad4bed6a792ed064bfd7ea2573eff",
		"Run: 338d8b06-4114-4c45-a8a9-307aa3ab0359",
		"Reviewer: claude-code (model claude-opus-5-5)",
		"Review: https://github.com/OrchestratorInc/agent-orchestrator/pull/9453#pullrequestreview-6121785717",
		"Inline comments observed: 0",
	].join("\n");

	const changesRequestedNotice = [
		"AO review done: changes requested",
		"PR: https://github.com/OrchestratorInc/agent-orchestrator/pull/9453",
		"Reviewed commit: abcdef1234567890",
		"Run: run-2",
		"Reviewer: codex",
		"Review: https://github.com/OrchestratorInc/agent-orchestrator/pull/9453#pullrequestreview-99",
		"Inline comments observed: 3",
		"Check the posted review for findings. Inline feedback is forwarded separately to the PR worker.",
	].join("\n");

	const failedNotice = [
		"AO review done: failed",
		"PR: https://github.com/OrchestratorInc/agent-orchestrator/pull/9453",
		"Reviewed commit: abcdef1234567890",
		"Run: run-f",
		"Reviewer: claude-code",
		"Reason: reviewer exited before submitting a result",
	].join("\n");

	it("parses completed, failed, minimal, and rejects malformed review done notices", () => {
		expect(readAutomation(approvedNotice)).toEqual({
			kind: "reviewDone",
			verdict: "approved",
			pr: { number: 9453, url: "https://github.com/OrchestratorInc/agent-orchestrator/pull/9453" },
			commit: "e75989f40d3ad4bed6a792ed064bfd7ea2573eff",
			runId: "338d8b06-4114-4c45-a8a9-307aa3ab0359",
			reviewer: "claude-code",
			model: "claude-opus-5-5",
			reviewUrl: "https://github.com/OrchestratorInc/agent-orchestrator/pull/9453#pullrequestreview-6121785717",
			inlineComments: 0,
		});
		expect(readAutomation(changesRequestedNotice)).toMatchObject({
			kind: "reviewDone",
			verdict: "changes requested",
			reviewer: "codex",
			inlineComments: 3,
		});
		expect(readAutomation(failedNotice)).toMatchObject({
			kind: "reviewDone",
			verdict: "failed",
			reason: "reviewer exited before submitting a result",
		});
		expect(readAutomation("AO review done: approved\nPR: https://github.com/acme/shop/pull/53")).toEqual({
			kind: "reviewDone",
			verdict: "approved",
			pr: { number: 53, url: "https://github.com/acme/shop/pull/53" },
		});
		expect(readAutomation("AO review done: approved\nPR: https://github.com/acme/shop/pull/53\nUnexpected line")).toBeNull();
	});

	it("draws an approved review as a quiet expandable row with an Open reviewer button", async () => {
		const onOpenReviewer = vi.fn();
		render(
			<TooltipProvider>
				<ChatReviewerProvider onOpenReviewer={onOpenReviewer}>
					<AutomationMessage message={message(approvedNotice)} fallback={<p>card</p>} />
				</ChatReviewerProvider>
			</TooltipProvider> as ReactElement,
		);

		const row = screen.getByTestId("review-done-event");
		expect(row).toHaveAttribute("data-verdict", "approved");
		expect(row).toHaveTextContent("Review approved on #9453");
		expect(within(row).getByRole("link", { name: "#9453" })).toHaveAttribute(
			"href",
			"https://github.com/OrchestratorInc/agent-orchestrator/pull/9453",
		);
		expect(row).toHaveTextContent("Claude Code");
		expect(screen.queryByText("card")).toBeNull();
		expect(screen.queryByText("claude-opus-5-5")).toBeNull();

		const openButton = within(row).getByRole("button", { name: "Open reviewer" });
		await userEvent.click(openButton);
		expect(onOpenReviewer).toHaveBeenCalledTimes(1);
		// Clicking Open reviewer must not expand the detail drawer.
		expect(screen.queryByText("claude-opus-5-5")).toBeNull();

		// Expanding the row reveals model, short commit, and review link without internal run UUID or 0-comment noise.
		const toggle = within(row).getByRole("button", { name: /Review approved on #9453/ });
		await userEvent.click(toggle);
		expect(row).toHaveTextContent("claude-opus-5-5");
		expect(row).toHaveTextContent("e75989f");
		expect(row).not.toHaveTextContent("0 comments");
		expect(row).not.toHaveTextContent("338d8b06-4114-4c45-a8a9-307aa3ab0359");
		expect(within(row).getByRole("link", { name: /View review/ })).toHaveAttribute(
			"href",
			"https://github.com/OrchestratorInc/agent-orchestrator/pull/9453#pullrequestreview-6121785717",
		);
	});

	it("omits Open reviewer when no reviewer tab is available, and shows comment counts, failure reasons, and queued state", () => {
		draw(changesRequestedNotice, {}, true);
		const changesRow = screen.getByTestId("review-done-event");
		expect(changesRow).toHaveAttribute("data-verdict", "changes requested");
		expect(changesRow).toHaveTextContent("Changes requested on #9453");
		expect(changesRow).toHaveTextContent("3 comments");
		expect(changesRow).toHaveTextContent("after this turn");
		expect(within(changesRow).queryByRole("button", { name: "Open reviewer" })).toBeNull();

		cleanup();
		draw(failedNotice);
		const failedRow = screen.getByTestId("review-done-event");
		expect(failedRow).toHaveAttribute("data-verdict", "failed");
		expect(failedRow).toHaveTextContent("Review failed on #9453");
		expect(failedRow).toHaveTextContent("reviewer exited before submitting a result");
	});
});
