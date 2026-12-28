#!/usr/bin/env node
// Fails on lint findings that the current tree adds over its base commit, and on every finding of a ZERO_TOLERANCE rule.
// npm run lint:<name>  (config: lint/<name>.oxlintrc.json, base: AO_LINT_BASE or the merge-base with origin/main)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const frontend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(frontend, "..");
const [name, ...rest] = process.argv.slice(2);
const flags = rest.filter((arg) => arg.startsWith("--"));
const paths = rest.filter((arg) => !arg.startsWith("--"));
const config = path.join(frontend, "lint", `${name}.oxlintrc.json`);
if (!paths.length || !existsSync(config)) {
	console.error("Usage: node scripts/lint-ratchet.mjs <name> <repo path>..., where lint/<name>.oxlintrc.json exists");
	process.exit(2);
}
const ZERO_TOLERANCE = new Set(["react-hooks(rules-of-hooks)"]);
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 }).trim();

function lint(tree) {
	const oxlint = path.join(frontend, "node_modules", "oxlint", "bin", "oxlint");
	const args = [oxlint, "--config", config, "--format=json", ...flags, ...paths.filter((dir) => existsSync(path.join(tree, dir)))];
	const run = spawnSync(process.execPath, args, { cwd: tree, encoding: "utf8", maxBuffer: 256 << 20 });
	let report;
	try {
		report = JSON.parse(run.stdout);
	} catch {
		throw new Error(`lint:${name}: oxlint did not produce a report.\n${run.stdout}${run.stderr}`);
	}
	if (!report.number_of_files) throw new Error(`lint:${name}: oxlint checked no files.`);
	const findings = new Map();
	for (const finding of report.diagnostics) {
		const key = `${finding.filename.replaceAll("\\", "/")}\t${finding.code}`;
		findings.set(key, [...(findings.get(key) ?? []), finding]);
	}
	return findings;
}

const base = process.env.AO_LINT_BASE ? git("rev-parse", process.env.AO_LINT_BASE) : git("merge-base", "origin/main", "HEAD");
const renames = git("diff", "-M", "-z", "--diff-filter=R", "--name-status", base).matchAll(/R\d+\0([^\0]+)\0([^\0]+)\0/g);
const renamed = new Map([...renames].map(([, from, to]) => [to, from]));

const tree = realpathSync(mkdtempSync(path.join(tmpdir(), "ao-lint-base-")));
let before;
try {
	const archive = path.join(tree, "base.tar");
	git("archive", "--format=tar", "-o", archive, base, "frontend", "packages");
	execFileSync("tar", ["-xf", "base.tar"], { cwd: tree });
	for (const dir of ["frontend", "packages/mobile", "packages/product-ui"]) {
		const modules = path.join(root, dir, "node_modules");
		if (existsSync(modules)) symlinkSync(modules, path.join(tree, dir, "node_modules"), "junction");
	}
	before = lint(tree);
} finally {
	rmSync(tree, { recursive: true, force: true });
}

const after = lint(root);
let added = 0;
for (const [key, findings] of after) {
	const [file, code] = key.split("\t");
	const strict = ZERO_TOLERANCE.has(code);
	const was = strict ? 0 : Math.max(before.get(key)?.length ?? 0, before.get(`${renamed.get(file)}\t${code}`)?.length ?? 0);
	if (findings.length <= was) continue;
	added += findings.length - was;
	console.error(`\n${file}  ${code}: ${findings.length} (${strict ? "none allowed" : `base ${was}`})`);
	for (const finding of findings) {
		const span = finding.labels?.[0]?.span;
		console.error(`  ${file}:${span?.line ?? 1}:${span?.column ?? 1}  ${finding.message}`);
	}
}
const total = [...after.values()].reduce((sum, findings) => sum + findings.length, 0);
if (added > 0) {
	console.error(`\nlint:${name}: ${added} finding(s) not allowed (compared with ${base.slice(0, 10)}). Fix them, or suppress one with "oxlint-disable-next-line <rule> -- <reason>".`);
	process.exit(1);
}
console.log(`lint:${name}: no new findings since ${base.slice(0, 10)} (${total} existing).`);
