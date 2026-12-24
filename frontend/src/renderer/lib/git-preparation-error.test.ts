// @vitest-environment node
import { describe, expect, it } from "vitest";
import { gitPreparationErrorText, toolOutput } from "./git-preparation-error";

const ghFailure = (output: string) =>
	`create GitHub repository: gh repo create acme/notes --private: exit status 1: ${output}`;

describe("toolOutput", () => {
	it("keeps only what the tool printed", () => {
		expect(toolOutput(ghFailure("GraphQL: Name already exists on this account (createRepository)"))).toBe("GraphQL: Name already exists on this account (createRepository)");
	});

	it("keeps the whole error when no tool output is marked", () => {
		expect(toolOutput("commit hook failed")).toBe("commit hook failed");
	});
});

describe("gitPreparationErrorText", () => {
	it.each([
		[ghFailure("GraphQL: Name already exists on this account (createRepository)"), /already exists for this owner/],
		[ghFailure("To get started with GitHub CLI, please run:  gh auth login"), /not signed in/],
		['create GitHub repository: gh repo create acme/notes --private: exec: "gh": executable file not found in $PATH', /not installed/],
		[ghFailure("HTTP 403: Resource not accessible by integration"), /cannot create repositories for this owner/],
		[ghFailure("error connecting to api.github.com: dial tcp: lookup api.github.com: no such host"), /could not reach GitHub/],
		[ghFailure('expected the "[HOST/]OWNER/REPO" format, got "acme/notes, ideas"'), /does not accept this repository name/],
	])("explains %s", (error, message) => {
		const text = gitPreparationErrorText({ action: "create_remote_repository", error });
		expect(text.message).toMatch(message);
		expect(text.detail).toBe(toolOutput(error));
	});

	it.each([
		["a folder whose path contains a GitHub-sounding word", "git_commit", "create initial commit: git -C /Users/x/forbidden-notes -c user.name=Agent Orchestrator commit --allow-empty -m initial commit: exit status 1: error: unable to write new index file", "Orchestrator could not create the first commit in this folder."],
		["a commit hook whose tool is missing", "git_commit", "create initial commit: git -C /repo/notes commit --allow-empty -m initial commit: exit status 1: .git/hooks/pre-commit: line 2: eslint: command not found", "Orchestrator could not create the first commit in this folder."],
		["git itself missing", "git_init", 'initialize repository: git -C /repo/notes init: exec: "git": executable file not found in $PATH', "Orchestrator could not initialize a Git repository in this folder."],
		["a 403 printed by a step that is not GitHub creation", "set_remote", "set origin remote: git -C /repo/notes remote add origin x: exit status 1: HTTP 403", "Orchestrator could not add the remote to this repository."],
	])("does not blame GitHub for %s", (_case, action, error, message) => {
		const text = gitPreparationErrorText({ action, error });
		expect(text.message).toBe(message);
		expect(text.detail).toBe(toolOutput(error));
	});

	it("blames GitHub CLI only when gh itself is missing", () => {
		const text = gitPreparationErrorText({
			action: "create_remote_repository",
			error: 'push initial commit: git -C /repo/notes push -u origin HEAD: exec: "git": executable file not found in $PATH',
		});
		expect(text.message).not.toMatch(/GitHub CLI/);
	});

	it("does not blame GitHub CLI sign-in when a pre-push hook (Git LFS) fails authentication", () => {
		const text = gitPreparationErrorText({
			action: "create_remote_repository",
			error: "push initial commit: git -C /repo/notes push -u origin HEAD: exit status 1: batch request: Authentication required: Authorization error\nerror: failed to push some refs",
		});
		expect(text.message).toMatch(/^Pushing the first commit to GitHub failed/);
		expect(text.detail).toMatch(/^batch request: Authentication required/);
	});

	it("says GitHub was unreachable when the first push hit a network error", () => {
		const text = gitPreparationErrorText({
			action: "create_remote_repository",
			error: "push initial commit: git -C /repo/notes push -u origin HEAD: exit status 128: fatal: unable to access 'https://github.com/acme/notes.git/': Could not resolve host: github.com",
		});
		expect(text.message).toMatch(/could not reach GitHub/);
	});

	it("says the repository exists when only the first push failed", () => {
		const text = gitPreparationErrorText({
			action: "create_remote_repository",
			error: "push initial commit: git -C /repo/notes push -u origin HEAD: exit status 1: remote: Repository not found.",
		});
		expect(text.message).toMatch(/Pushing the first commit to GitHub failed/);
		expect(text.detail).toBe("remote: Repository not found.");
	});

	it("falls back to the step that failed, keeping the error as detail", () => {
		expect(gitPreparationErrorText({ action: "git_commit", error: "commit hook failed" })).toEqual({
			message: "Orchestrator could not create the first commit in this folder.",
			detail: "commit hook failed",
		});
	});

	it("has no detail when the daemon sent no error", () => {
		expect(gitPreparationErrorText({ action: "git_init" })).toEqual({ message: "Orchestrator could not initialize a Git repository in this folder." });
	});
});
