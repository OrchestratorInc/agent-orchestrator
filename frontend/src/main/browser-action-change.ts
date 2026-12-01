// Change reports for agent browser actions. Orchestrator reads a compact
// snapshot of the agent's tab before and after a click, fill, select or key
// press and returns the lines that changed, so the agent sees what its action
// did without taking another snapshot or guessing how long to wait.

export type ActionChange =
  | {
      status: "changed";
      changed: number;
      added: number;
      removed: number;
      // Display lines: `~ after (was: before)`, `+ added`, `- removed`.
      lines: string[];
      // Change lines left out to keep the report small.
      omitted?: number;
      url?: string;
      waitedMs: number;
      // The page had not settled when the report was read: it was still
      // loading or still changing at the wait's cap.
      stillLoading?: true;
    }
  // Most of the page changed without a new document (a single-page app
  // swapping its view): only the counts, since the lines would flood the
  // report.
  | {
      status: "replaced";
      changed: number;
      added: number;
      removed: number;
      url?: string;
      waitedMs: number;
      stillLoading?: true;
    }
  | { status: "unchanged"; waitedMs: number; url?: string; stillLoading?: true }
  | { status: "navigated"; url: string; title?: string; waitedMs: number }
  // A navigation started and was still waiting for its server when the
  // wait after the action ended.
  | { status: "navigating"; waitedMs: number }
  | { status: "unavailable"; reason: string; url?: string };

export type SnapshotChange = Pick<
  Extract<ActionChange, { status: "changed" }>,
  "changed" | "added" | "removed" | "lines" | "omitted"
> & { replaced?: true };

export const CHANGE_REPORT_LIMITS = {
  maxLines: 40,
  maxChars: 3_000,
  maxLineChars: 200,
  // Above this many cells the changed middle is reported as replaced
  // wholesale instead of aligned line by line.
  maxDiffCells: 1_000_000,
  // A page of at least this many lines where this share of them changed or
  // disappeared is reported as replaced.
  replacedMinLines: 20,
  replacedShare: 0.5,
};

type DiffOp = { kind: "same" | "del" | "add"; line: string };

// Text an agent filled or typed into a field. Reports never echo it: it may be
// a password, and `ao browser batch` hides typed values from its output too.
export type TypedValue = { ref: string; text: string };

// Typed text shorter than this is masked only in its own field's line; a
// shorter string would also match unrelated page text.
const MIN_MASKED_TEXT = 4;
// A field the agent typed into whose value is not one of its typed values.
export const REDACTED_VALUE = "<redacted>";

// Each distinct typed value gets its own placeholder, `<typed value N>` in
// the order it was typed, so filling a field with a different value still
// shows as a change without revealing either value.
export function maskTypedValues(line: string, typed: readonly TypedValue[]): string {
  if (!typed.length) return line;
  const placeholder = (text: string) => `<typed value ${typed.findIndex((entry) => entry.text === text) + 1}>`;
  let masked = line;
  const ref = refOf(masked);
  if (ref && typed.some((entry) => entry.ref.replace(/^@/, "") === ref)) {
    masked = masked.replace(/(\]:\s?)(.*)$/, (_match, separator: string, value: string) =>
      `${separator}${typed.some((entry) => entry.text === value) ? placeholder(value) : REDACTED_VALUE}`,
    );
  }
  // Longer values first, so a short value inside a longer one cannot split it.
  for (const { text } of [...typed].sort((a, b) => b.text.length - a.text.length)) {
    if (text.length >= MIN_MASKED_TEXT) masked = masked.split(text).join(placeholder(text));
  }
  return masked;
}

// Compares two compact snapshots of the same document. Returns undefined when
// they are identical, or differ only in masked typed values.
export function describeSnapshotChange(
  before: string,
  after: string,
  limits = CHANGE_REPORT_LIMITS,
  typed: readonly TypedValue[] = [],
): SnapshotChange | undefined {
  if (before === after) return undefined;
  // Compared without indentation, so an element that only moved under a new
  // wrapper is not a change, and without structure lines that name nothing.
  const prepare = (text: string) =>
    splitLines(text)
      .map((line) => line.trim().replace(/^- /, ""))
      .filter(namesSomething)
      .map((line) => maskTypedValues(line, typed));
  const beforeLines = prepare(before);
  const ops = diffLines(beforeLines, prepare(after), limits.maxDiffCells);
  let changed = 0;
  let added = 0;
  let removed = 0;
  const entries: string[] = [];
  for (const hunk of hunks(ops)) {
    const paired = pairHunk(hunk.dels, hunk.adds);
    changed += paired.changed.length;
    added += paired.added.length;
    removed += paired.removed.length;
    // The page as it is now comes first; what disappeared follows.
    for (const item of paired.ordered) {
      entries.push(
        item.kind === "changed"
          ? `~ ${displayLine(item.after, limits)} (was: ${displayLine(withoutRef(item.before), limits)})`
          : `+ ${displayLine(item.line, limits)}`,
      );
    }
    for (const line of paired.removed) entries.push(`- ${displayLine(line, limits)}`);
  }
  if (!entries.length) return undefined;
  if (
    beforeLines.length >= limits.replacedMinLines &&
    (removed + changed) / beforeLines.length >= limits.replacedShare
  )
    return { changed, added, removed, lines: [], replaced: true };
  const lines: string[] = [];
  let chars = 0;
  for (const entry of entries) {
    if (lines.length >= limits.maxLines || chars + entry.length > limits.maxChars) break;
    lines.push(entry);
    chars += entry.length + 1;
  }
  const omitted = entries.length - lines.length;
  return { changed, added, removed, lines, ...(omitted > 0 ? { omitted } : {}) };
}

function splitLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

// A line worth reporting has a ref, a quoted name or text, or a value. Bare
// structure (`generic`, `main`, `paragraph`) names nothing an agent can use.
function namesSomething(line: string): boolean {
  return /\bref=e\d+\b/.test(line) || line.includes('"') || /:\s\S/.test(line);
}

function diffLines(a: string[], b: string[], maxCells: number): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const ops: DiffOp[] = a.slice(0, start).map((line) => ({ kind: "same", line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > maxCells) {
    for (const line of midA) ops.push({ kind: "del", line });
    for (const line of midB) ops.push({ kind: "add", line });
  } else {
    ops.push(...alignLines(midA, midB));
  }
  for (const line of a.slice(endA)) ops.push({ kind: "same", line });
  return ops;
}

// Longest-common-subsequence alignment of the changed middle.
function alignLines(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: "same", line: a[i] });
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      ops.push({ kind: "del", line: a[i] });
      i += 1;
    } else {
      ops.push({ kind: "add", line: b[j] });
      j += 1;
    }
  }
  for (; i < n; i += 1) ops.push({ kind: "del", line: a[i] });
  for (; j < m; j += 1) ops.push({ kind: "add", line: b[j] });
  return ops;
}

function hunks(ops: DiffOp[]): { dels: string[]; adds: string[] }[] {
  const result: { dels: string[]; adds: string[] }[] = [];
  let current: { dels: string[]; adds: string[] } | undefined;
  for (const op of ops) {
    if (op.kind === "same") {
      current = undefined;
      continue;
    }
    if (!current) {
      current = { dels: [], adds: [] };
      result.push(current);
    }
    (op.kind === "del" ? current.dels : current.adds).push(op.line);
  }
  return result;
}

type HunkItem = { kind: "changed"; before: string; after: string } | { kind: "added"; line: string };

// Within one hunk, a removed and an added line with the same ref are the same
// element changing; text lines without refs pair up in order by role.
function pairHunk(dels: string[], adds: string[]) {
  const unmatchedDels = new Set(dels.map((_, index) => index));
  const ordered: HunkItem[] = [];
  const changed: HunkItem[] = [];
  const added: string[] = [];
  for (const addLine of adds) {
    const ref = refOf(addLine);
    const role = roleOf(addLine);
    let match: number | undefined;
    for (const index of unmatchedDels) {
      const delLine = dels[index];
      if (ref ? refOf(delLine) === ref : !refOf(delLine) && roleOf(delLine) === role) {
        match = index;
        break;
      }
    }
    if (match === undefined) {
      ordered.push({ kind: "added", line: addLine });
      added.push(addLine);
      continue;
    }
    unmatchedDels.delete(match);
    const item: HunkItem = { kind: "changed", before: dels[match], after: addLine };
    ordered.push(item);
    changed.push(item);
  }
  const removed = dels.filter((_, index) => unmatchedDels.has(index));
  return { ordered, changed, added, removed };
}

function refOf(line: string): string | undefined {
  return /\bref=(e\d+)\b/.exec(line)?.[1];
}

function roleOf(line: string): string {
  return line.trim().replace(/^- /, "").split(/[\s"[:]/, 1)[0] ?? "";
}

function withoutRef(line: string): string {
  return line
    .replace(/,?\s*\bref=e\d+\b/, "")
    .replace(/\[\s*,\s*/, "[")
    .replace(/\s*\[\s*\]/, "");
}

function displayLine(line: string, limits: typeof CHANGE_REPORT_LIMITS): string {
  const text = line.trim().replace(/^- /, "");
  return text.length > limits.maxLineChars ? `${text.slice(0, limits.maxLineChars - 1)}…` : text;
}
