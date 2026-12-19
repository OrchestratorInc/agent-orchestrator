import { COMPANY } from "./constants";

let stars: Promise<number | undefined> | undefined;

/** The repository's star count, read once per build; undefined when GitHub can't be reached. */
export function githubStars(): Promise<number | undefined> {
  stars ??= (async () => {
    try {
      const repo = new URL(COMPANY.GITHUB_URL).pathname.slice(1);
      const response = await fetch(`https://api.github.com/repos/${repo}`, {
        headers: { Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(5000),
      });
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
