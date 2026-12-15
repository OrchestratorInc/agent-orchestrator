import { useState } from "react";
import { ChevronDown, ChevronRight, FileWarning } from "lucide-react";
import { useTranslation } from "react-i18next";
import { CheckStateGlyph, type PRCheckState } from "@aoagents/product-ui";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { prChecksUrl, prCheckState } from "../lib/pr-display";
import { cn } from "../lib/utils";
import { ProductExternalLink } from "./ProductExternalLink";
import { Pressable } from "./ui/pressable";

type Check = SessionPRSummary["ci"]["checks"][number];

/** Checks listed in one group; the rest are a link to the provider's checks page. */
export const PR_CHECKS_SHOWN = 8;

// Failures first, then what is still running, then the settled rest.
const checkOrder: Record<Check["status"], number> = {
	failed: 0,
	cancelled: 1,
	in_progress: 2,
	queued: 3,
	unknown: 4,
	passed: 5,
	skipped: 6,
};

export const checkTone: Record<Check["status"], { className: string; key: "failed" | "running" | "passed" | "skipped"; breathe?: boolean }> = {
	failed: { className: "text-error", key: "failed" },
	cancelled: { className: "text-passive", key: "skipped" },
	in_progress: { className: "text-muted-foreground", key: "running", breathe: true },
	queued: { className: "text-muted-foreground", key: "running" },
	unknown: { className: "text-passive", key: "skipped" },
	passed: { className: "text-success", key: "passed" },
	skipped: { className: "text-passive", key: "skipped" },
};

export function sortedChecks(checks: Check[]): Check[] {
	return [...checks].sort((a, b) =>
		checkOrder[a.status] - checkOrder[b.status] || a.name.localeCompare(b.name) || (a.url ?? "").localeCompare(b.url ?? ""));
}

/**
 * The checks a PR can name: every check when the daemon lists them, otherwise
 * the failures the summary carries. A cloud PR's summary lists only its
 * failures, so `complete` is false there and the list says so. The failures
 * count whatever CI's state: a cancelled run with no replacement leaves CI
 * "unknown" and is listed there.
 */
export function listedChecks(pr: SessionPRSummary): { checks: Check[]; complete: boolean } {
	const all = pr.ci.checks ?? [];
	if (all.length > 0) return { checks: all, complete: true };
	const failing = pr.ci.failingChecks;
	return { checks: failing.map((check) => ({ name: check.name, status: check.status, url: check.url })), complete: failing.length === 0 };
}

/**
 * Row keys for a list of checks, in order. Two workflows can run a job with the
 * same name, so a key is the name and run URL; only an exact repeat of both gets
 * a count. Keys don't hold a row's position, so a reorder moves rows rather than
 * remounting them, and a focused link keeps its focus.
 */
export function checkKeys(checks: Check[]): string[] {
	const seen = new Map<string, number>();
	return checks.map((check) => {
		const identity = `${check.name}\u0000${check.url ?? ""}`;
		const repeat = seen.get(identity) ?? 0;
		seen.set(identity, repeat + 1);
		return repeat === 0 ? identity : `${identity}\u0000${repeat}`;
	});
}

/**
 * Labels, as text under the PR's author and diff stats. A label keeps its
 * provider colour as a dot, not a pill. Who was asked to review isn't repeated
 * here: the approvals count says how many are in, and the Review row how many
 * are asked.
 */
export function PRLabels({ pr }: { pr: SessionPRSummary }) {
	const { t } = useTranslation();
	// Details are absent until the observer loads them, and from older daemons.
	const labels = pr.labels ?? [];
	if (labels.length === 0) return null;
	return (
		<div className="mt-1.5 flex min-w-0 flex-col gap-1 text-xs leading-4" data-testid="pr-labels">
			{labels.length > 0 ? (
				<ul aria-label={t("pr.labels")} className="m-0 flex min-w-0 list-none flex-wrap gap-x-2.5 gap-y-1 p-0 text-muted-foreground">
					{labels.map((label) => (
						<li className="inline-flex min-w-0 items-center gap-1" key={label.name}>
							<span
								aria-hidden="true"
								className="size-dot-sm shrink-0 rounded-full bg-passive"
								style={label.color && /^[0-9a-f]{6}$/i.test(label.color) ? { backgroundColor: `#${label.color}` } : undefined}
							/>
							<span className="truncate">{label.name}</span>
						</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

/**
 * A PR's checks, opened from the card's Checks row. Only a failure is named at
 * once: it is the one thing to act on. The rest is one line per group that
 * opens: in progress (running, then queued), passed, skipped. The passes show
 * at once when they are all there is. A check's name links to its run.
 */
export function PRChecksGroups({ pr }: { pr: SessionPRSummary }) {
	const { t } = useTranslation();
	const { checks, complete } = listedChecks(pr);
	const checksUrl = prChecksUrl(pr);
	if (checks.length === 0) return null;
	const inState = (states: PRCheckState[]) => sortedChecks(checks.filter((check) => states.includes(prCheckState[check.status])));
	const failed = inState(["failed"]);
	const groups = foldGroups
		.map((group) => ({ ...group, checks: inState(group.states) }))
		.filter((group) => group.checks.length > 0);
	const onlyPasses = failed.length === 0 && groups.every((group) => group.key !== "inProgress");
	return (
		<div className="flex min-w-0 flex-col text-xs leading-5" data-testid="pr-checks">
			{failed.length > 0 ? <PRCheckList checks={failed} checksUrl={checksUrl} emphasis /> : null}
			{groups.map((group) => (
				<PRChecksFold
					checks={group.checks}
					checksUrl={checksUrl}
					defaultOpen={group.key === "passed" && onlyPasses}
					key={group.key}
					label={t(`pr.checks.count.${group.key}`, { count: group.checks.length })}
					state={group.key}
				/>
			))}
			{/* Only the failures are known here: say so rather than imply they are all the checks. */}
			{complete ? null : <p className="m-0 text-passive" data-testid="pr-checks-failing-only">{t("pr.checks.failingOnly")}</p>}
		</div>
	);
}

// Folded behind one line each; running sorts ahead of queued inside its group.
const foldGroups: { key: "inProgress" | "passed" | "skipped"; states: PRCheckState[] }[] = [
	{ key: "inProgress", states: ["running", "pending"] },
	{ key: "passed", states: ["passed"] },
	{ key: "skipped", states: ["skipped"] },
];

// One line of the list: the glyph slot, then the words.
const rowClass = "flex min-h-5 min-w-0 items-center gap-2";

function PRChecksFold({ checks, checksUrl, defaultOpen, label, state }: { checks: Check[]; checksUrl?: string; defaultOpen: boolean; label: string; state: string }) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<section aria-label={label} className="min-w-0" data-state={state}>
			<Pressable
				aria-expanded={open}
				className={cn(rowClass, "w-full rounded-sm text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60")}
				onClick={() => setOpen((value) => !value)}
			>
				<span aria-hidden="true" className="flex size-icon-xs shrink-0 items-center justify-center">
					{open ? <ChevronDown className="size-icon-xs" /> : <ChevronRight className="size-icon-xs" />}
				</span>
				<span className="tabular-nums">{label}</span>
			</Pressable>
			{/* The folded checks hang under the fold's words. */}
			{open ? <PRCheckList checks={checks} checksUrl={checksUrl} className="pl-5" /> : null}
		</section>
	);
}

/** Checks as lines: glyph, then the name, which links to the run. A long list ends in one link to the provider's checks page. */
function PRCheckList({ checks, checksUrl, className, emphasis = false }: { checks: Check[]; checksUrl?: string; className?: string; emphasis?: boolean }) {
	const { t } = useTranslation();
	const hidden = checks.length - PR_CHECKS_SHOWN;
	const shown = checks.slice(0, PR_CHECKS_SHOWN);
	const keys = checkKeys(shown);
	return (
		<ul className={cn("m-0 flex min-w-0 list-none flex-col p-0", className)}>
			{shown.map((check, index) => {
				const state = prCheckState[check.status];
				const name = <span className="min-w-0 truncate">{check.name}</span>;
				return (
					<li className={cn(rowClass, emphasis ? "text-foreground" : "text-muted-foreground")} key={keys[index]}>
						<CheckStateGlyph state={state} />
						{check.url ? <ProductExternalLink className={linkClass} href={check.url}>{name}</ProductExternalLink> : name}
						{/* The glyph shows the state; the word is read out. */}
						<span className="sr-only"> {t(`pr.checks.group.${state}`)}</span>
					</li>
				);
			})}
			{hidden > 0 ? (
				<li className={cn(rowClass, "pl-5 text-passive")}>
					{checksUrl ? <ProductExternalLink className={linkClass} href={checksUrl}>{t("pr.checks.more", { count: hidden })}</ProductExternalLink> : t("pr.checks.more", { count: hidden })}
				</li>
			) : null}
		</ul>
	);
}

// The name is the link: underlined on hover, no arrow after it.
const linkClass = "inline-flex min-w-0 items-center underline-offset-2 hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

/** Files shown under the Conflicts row; the rest are one "+N more" line. */
const PR_CONFLICT_FILES_SHOWN = 8;

/**
 * The files in conflict with the base branch, under the card's Conflicts row.
 * A path links to the conflict when the provider gives one.
 */
export function PRConflictFiles({ pr }: { pr: SessionPRSummary }) {
	const { t } = useTranslation();
	const files = pr.mergeability.conflictFiles ?? [];
	if (files.length === 0) return null;
	const hidden = files.length - PR_CONFLICT_FILES_SHOWN;
	return (
		<ul className="m-0 flex min-w-0 list-none flex-col p-0 text-xs leading-5" data-testid="pr-conflict-files">
			{files.slice(0, PR_CONFLICT_FILES_SHOWN).map((file) => {
				const path = <span className="min-w-0 truncate">{file.path}</span>;
				return (
					<li className={cn(rowClass, "text-foreground")} key={file.path}>
						<FileWarning aria-hidden="true" className="size-icon-xs shrink-0 text-error" />
						{file.url ? <ProductExternalLink className={linkClass} href={file.url}>{path}</ProductExternalLink> : path}
					</li>
				);
			})}
			{hidden > 0 ? <li className={cn(rowClass, "pl-5 text-passive")}>{t("pr.checks.more", { count: hidden })}</li> : null}
		</ul>
	);
}
