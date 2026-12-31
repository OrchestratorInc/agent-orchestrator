import { COMPANY } from "./constants";

let stars: Promise<number | undefined> | undefined;

function fetchRepo(repo: string, token?: string) {
  return fetch(`https://api.github.com/repos/${repo}`, {
    headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(5000),
  });
}

/**
 * The repository's star count, read once per build; undefined when GitHub can't be reached.
 * Authenticated when the build has a GITHUB_TOKEN, since CI runners share the anonymous rate
 * limit; a token GitHub rejects falls back to an anonymous request.
 */
export function githubStars(): Promise<number | undefined> {
  stars ??= (async () => {
    try {
      const repo = new URL(COMPANY.GITHUB_URL).pathname.slice(1);
      const token = process.env.GITHUB_TOKEN;
      let response = await fetchRepo(repo, token);
      if (token && response.status === 401) response = await fetchRepo(repo);
      if (!response.ok) return undefined;
      const { stargazers_count: count } = (await response.json()) as { stargazers_count?: unknown };
      return typeof count === "number" ? count : undefined;
    } catch {
      return undefined;
    }
  })();
  return stars;
}

/** A star count as the landing site shows it: 16014 is "16k", 1250 is "1.2k". */
export function compactCount(count: number): string {
  if (count < 1000) return String(count);
  return `${Math.floor(count / 100) / 10}k`;
}
