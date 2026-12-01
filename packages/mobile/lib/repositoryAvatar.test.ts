import { describe, expect, it } from "vitest";
import { projectLetter, projectTileColor, repositoryOwnerAvatar } from "./repositoryAvatar";

describe("repositoryOwnerAvatar", () => {
	it("finds the owner of GitHub, GitLab and Bitbucket remotes in any form", () => {
		expect(repositoryOwnerAvatar("https://github.com/OrchestratorInc/agent-orchestrator.git")).toBe("https://avatars.githubusercontent.com/OrchestratorInc?s=64");
		expect(repositoryOwnerAvatar("git@github.com:octo/repo.git")).toBe("https://avatars.githubusercontent.com/octo?s=64");
		expect(repositoryOwnerAvatar("github.com/octo/repo")).toBe("https://avatars.githubusercontent.com/octo?s=64");
		expect(repositoryOwnerAvatar("https://gitlab.com/group/project")).toBe("https://gitlab.com/-/avatar?username=group");
		expect(repositoryOwnerAvatar("git@bitbucket.org:team/repo.git")).toBe("https://bitbucket.org/account/team/avatar/64/");
	});

	// After a rename or transfer the remote's owner is stale: GitHub's id-based avatar wins.
	it("prefers GitHub's canonical owner and its id-based avatar", () => {
		expect(repositoryOwnerAvatar("https://github.com/old/repo", { repo: "new/repo", ownerAvatarUrl: "https://avatars.githubusercontent.com/u/42?v=4" })).toBe("https://avatars.githubusercontent.com/u/42?v=4");
	});

	// Asking a third party about any other host would leak internal names.
	it("gives no avatar for other hosts or local paths", () => {
		expect(repositoryOwnerAvatar("git@git.internal.corp:team/repo.git")).toBeNull();
		expect(repositoryOwnerAvatar("/Users/me/code/repo")).toBeNull();
		expect(repositoryOwnerAvatar("")).toBeNull();
	});
});

describe("project tile", () => {
	it("uses the name's first letter or digit, and a colour that stays with the project", () => {
		expect(projectLetter("agent-orchestrator")).toBe("A");
		expect(projectLetter("_9lives")).toBe("9");
		expect(projectLetter("---")).toBe("?");
		expect(projectTileColor("project-1")).toBe(projectTileColor("project-1"));
		expect(projectTileColor("project-1")).toMatch(/^#[0-9a-f]{6}33$/);
	});
});
