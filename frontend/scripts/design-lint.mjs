#!/usr/bin/env node
// Design lint: @shadcn/lint on Oxlint over src/renderer (rules in .oxlintrc.json),
// plus ao/no-ellipsis-copy over the locale catalogs in src/renderer/i18n (ratcheted).
//
// Rules at "error" must have no findings. Rules at "warn" are ratcheted: each
// file may keep the findings it has in design-lint-baseline.json and no more.
// A file with more, or a new file with any, fails. A file with fewer also
// fails until the baseline is lowered, so the count only goes down:
//
//   npm run lint:design             check
//   npm run lint:design -- --update lower the baseline after fixing findings
//                                   (it refuses to raise any count)
//   npm run lint:design -- --rebaseline take the counts as they are, raises included:
//                                   only for code that reached main before the
//                                   lint was blocking (merging main into the
//                                   lint's own PRs), never to admit a new finding
//   npm run lint:design -- --warn-only report the same findings but exit 0; in
//                                   GitHub Actions each one is a warning on its line
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ELLIPSIS, ELLIPSIS_MESSAGE } from "../oxlint-plugin-ao/rules/no-ellipsis-copy.mjs";

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = path.join(frontend, "design-lint-baseline.json");
const rebaseline = process.argv.includes("--rebaseline");
const update = rebaseline || process.argv.includes("--update");
const warnOnly = process.argv.includes("--warn-only");

// Oxlint's JS entrypoint through Node: Windows will not spawn the .cmd shim without a shell.
const oxlint = path.join(frontend, "node_modules", "oxlint", "bin", "oxlint");
const run = spawnSync(process.execPath, [oxlint, "--format=json", "src/renderer"], { cwd: frontend, encoding: "utf8", maxBuffer: 256 << 20 });
if (run.error) throw run.error;
let diagnostics;
try {
	diagnostics = JSON.parse(run.stdout).diagnostics;
} catch {
	process.stderr.write(run.stdout + run.stderr);
	console.error("design lint: oxlint did not produce a report.");
	process.exit(2);
}

/** ao/no-ellipsis-copy for the locale catalogs, which Oxlint does not read; ratcheted like the rule. */
function localeEllipses() {
	const dir = path.join(frontend, "src/renderer/i18n");
	const found = [];
	for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
		const text = readFileSync(path.join(dir, file), "utf8");
		const lines = text.split("\n");
		for (const [key, value] of Object.entries(JSON.parse(text))) {
			if (typeof value !== "string" || !ELLIPSIS.test(value)) continue;
			const line = lines.findIndex((row) => row.trimStart().startsWith(`${JSON.stringify(key)}:`)) + 1;
			found.push({ severity: "warning", code: "ao(no-ellipsis-copy)", filename: `src/renderer/i18n/${file}`, message: `${key}: ${ELLIPSIS_MESSAGE.replace(/ a real exception takes .*$/u, " say it without one.")}`, labels: line ? [{ span: { line, column: 1 } }] : [] });
		}
	}
	return found;
}

const ruleOf = (code) => code.replace(/^shadcn\((.*)\)$/, "$1");
const where = (d) => {
	const span = d.labels?.[0]?.span;
	return span ? `${d.filename}:${span.line}:${span.column}` : d.filename;
};
const show = (d) => `  ${where(d)}  ${ruleOf(d.code)}  ${d.message}`;
// A workflow command, so the finding shows on the PR's diff, not only in the log.
const escape = (text) => String(text).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const annotate = (d) => {
	if (!process.env.GITHUB_ACTIONS) return;
	const span = d.labels?.[0]?.span;
	const at = span ? `,line=${span.line},col=${span.column}` : "";
	console.log(`::warning file=frontend/${escape(d.filename)}${at},title=Design lint ${escape(ruleOf(d.code))}::${escape(d.message)}`);
};
/** Exit with `code`, or with 0 and a note when only warning. */
const finish = (code) => {
	if (code !== 0 && warnOnly) console.error("Design lint: warn-only, so this does not fail the build yet.");
	process.exit(warnOnly ? 0 : code);
};

diagnostics.push(...localeEllipses());

const errors = diagnostics.filter((d) => d.severity === "error");
const ratcheted = diagnostics.filter((d) => d.severity !== "error");

/** @type {Record<string, Record<string, number>>} rule -> file -> count */
const counts = {};
for (const d of ratcheted) {
	const rule = ruleOf(d.code);
	counts[rule] ??= {};
	counts[rule][d.filename] = (counts[rule][d.filename] ?? 0) + 1;
}
const sorted = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, typeof object[key] === "object" ? sorted(object[key]) : object[key]]));

if (errors.length > 0) {
	console.error(`Design lint: ${errors.length} error(s). These rules allow none:\n`);
	for (const d of errors) {
		console.error(show(d));
		annotate(d);
	}
	if (!warnOnly) process.exit(1);
	console.error("");
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};
const grew = [];
const shrank = [];
for (const rule of new Set([...Object.keys(baseline), ...Object.keys(counts)])) {
	for (const file of new Set([...Object.keys(baseline[rule] ?? {}), ...Object.keys(counts[rule] ?? {})])) {
		const was = baseline[rule]?.[file] ?? 0;
		const now = counts[rule]?.[file] ?? 0;
		if (now > was) grew.push({ rule, file, was, now });
		else if (now < was) shrank.push({ rule, file, was, now });
	}
}

if (update) {
	if (grew.length > 0 && rebaseline) {
		console.error("Design lint: --rebaseline raised these counts:");
		for (const { rule, file, was, now } of grew) console.error(`  ${file}  ${rule}: ${now} (baseline ${was})`);
	} else if (grew.length > 0) {
		console.error("Design lint: --update only lowers the baseline. Fix these, or give a real exception a reasoned disable comment:\n");
		for (const { rule, file, was, now } of grew) console.error(`  ${file}  ${rule}: ${now} (baseline ${was})`);
		process.exit(1);
	}
	writeFileSync(baselinePath, `${JSON.stringify(sorted(counts), null, "\t")}\n`);
	console.log(`Design lint: baseline written (${ratcheted.length} ratcheted finding(s) in ${Object.keys(counts).length} rule(s)).`);
	process.exit(0);
}

if (grew.length > 0) {
	console.error("Design lint: new findings. Fix them; a deliberate exception takes a reasoned disable comment.\n");
	for (const { rule, file, was, now } of grew) {
		console.error(`${file}  ${rule}: ${now} (baseline ${was})`);
		for (const d of ratcheted.filter((d) => d.filename === file && ruleOf(d.code) === rule)) {
			console.error(show(d));
			annotate(d);
		}
		console.error("");
	}
}
if (shrank.length > 0) {
	console.error("Design lint: fewer findings than the baseline. Lock the gain in with `npm run lint:design -- --update`:\n");
	for (const { rule, file, was, now } of shrank) console.error(`  ${file}  ${rule}: ${now} (baseline ${was})`);
	console.error("");
}
if (errors.length > 0 || grew.length > 0 || shrank.length > 0) finish(1);

const byRule = Object.entries(counts).map(([rule, files]) => `${rule} ${Object.values(files).reduce((a, b) => a + b, 0)}`);
console.log(`Design lint: clean. 0 errors; ratcheted findings at baseline (${byRule.join(", ") || "none"}).`);
