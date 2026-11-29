import type { QueryClient } from "@tanstack/react-query";

const CLOUD_GITHUB_USER = "cloud-github-user";

/**
 * GET /github/user for one control plane: the signed-in account's GitHub
 * connection. The key names the control plane but not the account, so the
 * entry is dropped on sign-out and when another account signs in
 * (`clearCloudGitHubUser`); otherwise the next account would first see the
 * previous one's GitHub login, and a Disconnect that acts on its own.
 */
export const cloudGitHubUserQueryKey = (baseUrl: string) => [CLOUD_GITHUB_USER, baseUrl] as const;

/**
 * Drops every control plane's cached GitHub connection (account-scoped).
 * Reset, not remove: a mounted Settings section keeps its observer across an
 * account switch, and only a reset clears the result it shows (and refetches
 * it for the new account; a signed-out section's query is disabled).
 */
export function clearCloudGitHubUser(queryClient: QueryClient): Promise<void> {
	return queryClient.resetQueries({ queryKey: [CLOUD_GITHUB_USER] });
}
