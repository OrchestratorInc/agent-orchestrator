import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { aoBridge } from "./bridge";
import { newChatDraftScope, readChatSessionDraft, writeChatComposerText } from "./chat-drafts";
import { collectReportProblemDiagnostics, dropReportPrompt, sessionNameFromBrief, REPORT_PROBLEM_PROMPT, sanitizeReportText, startProblemReport } from "./report-problem";

afterEach(() => { vi.restoreAllMocks(); window.location.hash = ""; });

describe("GitHub report fallback", () => {

	it.each([
		["C:\\Users\\alice\\repo", "C:\\Users\\alice"],
		["file:///Users/alice/private/index.html?api_key=abc", "/Users/alice"],
		['{"token": "json-token-secret", "api_key": "json-api-key-secret"}', "json-token-secret"],
		["Authorization: Bearer header-token-secret", "header-token-secret"],
		['password="first second"', "second"],
		['{"passwd":"first second"}', "second"],
		["https://user:pass@host/path", "user:pass"],
		["https://token:private@host/path", "private"],
		["https://user:pass@word@host/path", "word"],
		[`ghp_${"a".repeat(30)}`, `ghp_${"a".repeat(30)}`],
		[`github_pat_${"a".repeat(30)}`, `github_pat_${"a".repeat(30)}`],
	])("redacts %s", (input, privateText) => {
		expect(sanitizeReportText(input)).not.toContain(privateText);
	});

	it("omits the session route and project identifiers from diagnostics", async () => {
		window.ao!.app.getVersion = vi.fn().mockResolvedValue("1.2.3-test");
		window.ao!.daemon.getStatus = vi.fn().mockResolvedValue({ state: "ready" });
		window.location.hash = "#/projects/demo/sessions/demo-1";
		const diagnostics = await collectReportProblemDiagnostics();
		expect(diagnostics.routeSurface).toBe("local");
		expect(JSON.stringify(diagnostics)).not.toContain("demo-1");
	});
});

it.each(["client_secret", "refreshToken", "access_token", "id_token", "private_key", "pairing code", "pairing_password", "session-secret", "GH_TOKEN", "MY_API_KEY_VALUE", "apiToken"])("redacts %s in every diagnostic form", (key) => {
 for (const value of ["SENTINELVALUE", "abCDEF0123+/".repeat(4), "abcdef0123456789".repeat(3)]) {
  for (const input of [
   `{"${key}":"${value}"}`, `{"${key}":${value}}`, `${key}="${value}"`, `${key}=${value}`,
   `${key}: '${value}'`, `${key}: ${value}`, `--${key} "${value}"`, `--${key} ${value}`, `--${key}="${value}"`, `--${key}=${value}`,
   String.raw`error="{\"${key}\":\"${value}\"}"`,
  ]) {
   expect(sanitizeReportText(input), input).not.toContain(value);
   expect(sanitizeReportText(input), input).toContain("[redacted-secret]");
  }
 }
});
it.each(["pairing 123456", "pairing code 1234567", "code: 12345678"])("redacts %s", (input) => {
 expect(sanitizeReportText(input)).not.toMatch(/\d/);
});

describe("startProblemReport", () => {
	const draft = () => readChatSessionDraft(newChatDraftScope()).composer.text;
	beforeEach(() => {
		window.localStorage.clear();
		useUiStore.setState({ newTaskRequest: null, newChatDraftRevision: 0 });
	});

	it("keeps text already typed under the prompt", async () => {
		writeChatComposerText(newChatDraftScope(), "keep this draft");
		await expect(startProblemReport("ready")).resolves.toBeUndefined();
		expect(draft()).toBe(`${REPORT_PROBLEM_PROMPT}\n\nkeep this draft`);
	});

	it("does not stack the prompt when run twice but reloads the composer", async () => {
		await startProblemReport("ready");
		await startProblemReport("ready");
		expect(draft()).toBe(REPORT_PROBLEM_PROMPT);
		expect(useUiStore.getState().newChatDraftRevision).toBe(2);
	});

	it("asks for a new chat that only a report can use", async () => {
		await startProblemReport("ready");
		expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: STANDALONE_WORKSPACE_ID, report: true });
	});

	it("takes the prompt out of a draft for a normal new chat and keeps what was typed", async () => {
		writeChatComposerText(newChatDraftScope(), "keep this draft");
		await startProblemReport("ready");
		dropReportPrompt(newChatDraftScope());
		expect(draft()).toBe("keep this draft");
		expect(useUiStore.getState().newChatDraftRevision).toBe(2);
	});

	it("leaves a draft without the prompt alone", () => {
		writeChatComposerText(newChatDraftScope(), "just my words");
		dropReportPrompt(newChatDraftScope());
		expect(draft()).toBe("just my words");
		expect(useUiStore.getState().newChatDraftRevision).toBe(0);
	});

	it("names a report session after the action, with or without typed text", () => {
		expect(sessionNameFromBrief(REPORT_PROBLEM_PROMPT)).toBe("Report a problem");
		expect(sessionNameFromBrief(`${REPORT_PROBLEM_PROMPT}\n\nThe sidebar froze`)).toBe("Report a problem");
		expect(sessionNameFromBrief(`  ${"a".repeat(120)}`)).toBe("a".repeat(100));
	});

	it("leaves the draft alone when the daemon is down", async () => {
		vi.spyOn(aoBridge.triage, "launch").mockResolvedValue({ ok: false, error: "report.desktopRequired", command: "ao triage" });
		const failure = await startProblemReport("stopped");
		expect(failure).toContain("ao triage");
		expect(draft()).toBe("");
		expect(useUiStore.getState().newTaskRequest).toBeNull();
	});
});
