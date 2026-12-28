import { describe, expect, it } from "vitest";
import { repositoryOwnerAvatar } from "./repoAvatar";

describe("repositoryOwnerAvatar", () => {
	it("asks GitHub's avatars host directly for https, ssh and scp-style origins", () => {
		const url = "https://avatars.githubusercontent.com/acme?s=156";
		expect(repositoryOwnerAvatar("https://github.com/acme/billing-api.git", 156)).toEqual({ owner: "acme", url });
		expect(repositoryOwnerAvatar("https://token@github.com/acme/billing-api", 156)?.url).toBe(url);
		expect(repositoryOwnerAvatar("git@github.com:acme/billing-api.git", 156)?.url).toBe(url);
		expect(repositoryOwnerAvatar("ssh://git@github.com/acme/billing-api.git", 156)?.url).toBe(url);
	});

	it("prefers GitHub's canonical owner and its id-based picture, at the drawn size", () => {
		expect(repositoryOwnerAvatar("https://github.com/old-org/app.git", 156, {
			repo: "new-org/app",
			ownerAvatarUrl: "https://avatars.githubusercontent.com/u/42?v=4",
		})).toEqual({ owner: "new-org", url: "https://avatars.githubusercontent.com/u/42?v=4&s=156" });
		expect(repositoryOwnerAvatar("https://github.com/acme/app", 64, {
			repo: "acme/app",
			ownerAvatarUrl: "https://avatars.githubusercontent.com/u/7?s=460&v=4",
		})?.url).toBe("https://avatars.githubusercontent.com/u/7?v=4&s=64");
	});

	it("ignores an id-based picture off GitHub's avatars host", () => {
		expect(repositoryOwnerAvatar("https://github.com/acme/app", 64, {
			repo: "acme/app",
			ownerAvatarUrl: "https://example.com/u/7",
		})?.url).toBe("https://avatars.githubusercontent.com/acme?s=64");
	});

	it("draws GitLab and Bitbucket owners, and nothing for other hosts", () => {
		expect(repositoryOwnerAvatar("https://gitlab.com/acme/search.git", 64)?.url).toBe("https://gitlab.com/-/avatar?username=acme");
		expect(repositoryOwnerAvatar("git@bitbucket.org:acme/search.git", 64)?.url).toBe("https://bitbucket.org/account/acme/avatar/64/");
		expect(repositoryOwnerAvatar("git@git.internal.example:acme/search.git", 64)).toBeNull();
		expect(repositoryOwnerAvatar("/Users/me/code/search", 64)).toBeNull();
		expect(repositoryOwnerAvatar("", 64)).toBeNull();
	});
});
