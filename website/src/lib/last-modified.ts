import { execFileSync } from "node:child_process";

const CONTENT_DIR = "content";

// Where the site lived before it moved to website/. Its history still counts,
// so a page's published date is when it was first written, not the move.
const SITE_DIRS = ["website/", "frontend/src/docs/"];

type Dates = { published: Date; modified: Date };

let fileDates: Map<string, Dates> | undefined;

/** A repository-relative path as a path inside the site (`content/...`), or undefined. */
export function sitePath(file: string): string | undefined {
  const dir = SITE_DIRS.find((prefix) => file.startsWith(prefix));
  return dir ? file.slice(dir.length) : undefined;
}

/**
 * The oldest and newest commit dates of every site file, from
 * `git log --name-status -M --format=%x00%cI` output (newest commit first).
 */
export function parseCommitLog(log: string): Map<string, Dates> {
  const dates = new Map<string, Dates>();
  for (const entry of log.split("\0").slice(1)) {
    const [date = "", ...lines] = entry.split("\n");
    for (const line of lines) {
      const [status = "", ...paths] = line.split("\t");
      // A pure move (R100) is not an edit: skip it so a page keeps the date of
      // its last real change, and the move to website/ does not touch every page.
      if (status === "R100") continue;
      const file = sitePath(paths.at(-1) ?? "");
      if (!file) continue;
      // Commits are listed newest first, so the first date seen for a file
      // is its last change and the last date seen is when it was added.
      const known = dates.get(file);
      if (known) known.published = new Date(date);
      else dates.set(file, { published: new Date(date), modified: new Date(date) });
    }
  }
  return dates;
}

/** The commit dates of every file under `content/`, from a single `git log`. */
function loadCommitDates(): Map<string, Dates> {
  try {
    const pathspecs = SITE_DIRS.map((dir) => `:(top)${dir}${CONTENT_DIR}`);
    const log = execFileSync("git", ["log", "--name-status", "-M", "--format=%x00%cI", "--", ...pathspecs], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseCommitLog(log);
  } catch {
    // No git, or no history: every page falls back to the build time.
    return new Map();
  }
}

/**
 * When an article's source file last changed, given its path inside `content/`
 * (e.g. `quickstart.ja.mdx`). Falls back to the build time when git has no
 * history for the file, so local builds and shallow clones still work.
 */
export function lastModified(contentPath: string): Date {
  return commitDates(contentPath).modified;
}

/** When an article's source file was added and last changed, with the same fallback. */
export function commitDates(contentPath: string): Dates {
  fileDates ??= loadCommitDates();
  const now = new Date();
  return fileDates.get(`${CONTENT_DIR}/${contentPath}`) ?? { published: now, modified: now };
}
