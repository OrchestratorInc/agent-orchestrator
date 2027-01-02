// Publishes a production OTA update that raises the update screen on phones:
//
//   npm run update:production:important -- -m "fix: ..." --rollout-percentage 10
//
// It raises `extra.importantUpdate` in app.json, which every update carries in
// its manifest, and the app compares that with its own (lib/updates.ts). The
// number is the publish time in seconds rather than 1, 2, 3: an update published
// from a checkout that lacks the last raise still gets a higher one.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const FIELD = /("importantUpdate":\s*)(\d+)/;

/** app.json's text with the number raised, everything else untouched. */
function raise(text, nowMs) {
	const match = FIELD.exec(text);
	if (!match) throw new Error("app.json has no extra.importantUpdate number");
	const next = Math.max(Number(match[2]) + 1, Math.floor(nowMs / 1000));
	return { text: text.replace(FIELD, `$1${next}`), next };
}

function main() {
	const file = path.join(__dirname, "..", "app.json");
	const before = fs.readFileSync(file, "utf8");
	// Ctrl-C reaches eas too. Outlive it, so app.json is put back below.
	for (const signal of ["SIGINT", "SIGHUP"]) process.on(signal, () => {});
	const { text, next } = raise(before, Date.now());
	fs.writeFileSync(file, text);
	const args = ["update", "--channel", "production", "--environment", "production", ...process.argv.slice(2)];
	const { status, error } = spawnSync("eas", args, { cwd: path.dirname(file), stdio: "inherit" });
	if (status !== 0) {
		fs.writeFileSync(file, before);
		console.error(`Not published${error ? ` (${error.message})` : ""}; app.json is back as it was.`);
		process.exit(status || 1);
	}
	console.log(`\nPublished as important (${next}). Commit app.json, so the next updates carry the number on.`);
}

module.exports = { raise };
if (require.main === module) main();
