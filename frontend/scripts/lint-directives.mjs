#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const oxlint = path.join(root, "frontend/node_modules/oxlint/bin/oxlint");
const run = spawnSync(
	process.execPath,
	[oxlint, "--config", "frontend/.oxlintrc.directives.json", "--type-aware", "--report-unused-disable-directives", "--format=json", "frontend/src", "packages/product-ui/src"],
	{ cwd: root, encoding: "utf8", maxBuffer: 256 << 20 },
);
let report;
try {
	report = JSON.parse(run.stdout);
} catch {
	console.error(`lint:directives: oxlint did not produce a report.\n${run.stdout}${run.stderr}`);
	process.exit(2);
}
if (!report.number_of_files) {
	console.error("lint:directives: oxlint checked no files.");
	process.exit(2);
}
const unparsed = report.diagnostics.filter((finding) => finding.severity === "error" && !finding.code);
if (unparsed.length > 0) {
	for (const { filename, message } of unparsed) console.error(`${filename}: ${message}`);
	console.error("\nlint:directives: oxlint could not check these files.");
	process.exit(2);
}
const unused = report.diagnostics.filter((finding) => /^Unused (eslint|oxlint)-disable directive/.test(finding.message));
for (const { filename, labels } of unused) console.error(`${filename}:${labels[0].span.line}:${labels[0].span.column}  suppresses nothing`);
if (unused.length > 0) {
	console.error(`\nlint:directives: ${unused.length} disable comment(s) suppress nothing. Delete them.`);
	process.exit(1);
}
console.log("lint:directives: every disable comment suppresses a finding.");
