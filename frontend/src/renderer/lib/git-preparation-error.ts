// A Git setup step that failed while adding a local folder as a project
// (POST /api/v1/imports/prepare-git) reports the daemon's error, shaped
// "<step>: <command>: exit status N: <what git or gh printed>". This turns it
// into a sentence saying what went wrong and what to do, keeping what the
// tool printed as a detail.

export type GitPreparationErrorText = {
	/** What went wrong and what to do about it. */
	message: string;
	/** What git or gh printed, when it adds to message. */
	detail?: string;
};

const ACTION_FAILED: Record<string, string> = {
	git_init: "Orchestrator could not initialize a Git repository in this folder.",
	git_commit: "Orchestrator could not create the first commit in this folder.",
	create_remote_repository: "Orchestrator could not create the GitHub repository.",
	set_remote: "Orchestrator could not add the remote to this repository.",
};

/** The part of a daemon error that git or gh printed, without the step and command it ran. */
export function toolOutput(error: string): string {
	const text = error.trim();
	const matches = [...text.matchAll(/exit status \d+: ?/g)];
	const last = matches.at(-1);
	if (last?.index === undefined) return text;
	const output = text.slice(last.index + last[0].length).trim();
	return output === "" ? text : output;
}

const NETWORK_FAILURE = {
	test: /could not resolve host|network is unreachable|connection (?:refused|reset|timed out)|i\/o timeout|dial tcp|TLS handshake/i,
	message: "Orchestrator could not reach GitHub. Check your internet connection, then try again.",
};

/**
 * Known failures of gh repo create, checked in order against what gh printed. Only
 * that command's failures are matched, and only the tool's output: the full error
 * also names the folder and the command, which must not decide the cause.
 */
const GITHUB_FAILURES: { test: RegExp; message: string }[] = [
	{
		test: /exec: "gh": executable file not found|\bgh: (?:command )?not found/i,
		message: "GitHub CLI (gh) is not installed. Install it from cli.github.com, run `gh auth login`, then try again.",
	},
	{
		test: /gh auth login|not logged in|authentication required|HTTP 401|bad credentials/i,
		message: "GitHub CLI is not signed in. Run `gh auth login`, then try again.",
	},
	{
		test: /name already exists|already exists on this account/i,
		message: "A repository with this name already exists for this owner. Choose another name, then try again.",
	},
	{
		test: /name (?:may only contain|is invalid|can only contain)|invalid repository name|expected the "\[HOST\/\]OWNER\/REPO" format/i,
		message: "GitHub does not accept this repository name. Use only A–Z, a–z, 0–9, \".\", \"-\" and \"_\" (no spaces or commas), up to 100 characters. A name cannot end in \".git\" or be \".\" or \"..\".",
	},
	{
		test: /HTTP 403|Resource not accessible|permission to create|must have admin rights/i,
		message: "Your GitHub account cannot create repositories for this owner. Pick another owner, or ask an owner of that organization for access.",
	},
	NETWORK_FAILURE,
];

/** A failed Git setup step as text for the person adding the project. */
export function gitPreparationErrorText(event: { action: string; error?: string | null }): GitPreparationErrorText {
	const raw = (event.error ?? "").trim();
	const detail = raw === "" ? undefined : toolOutput(raw);
	const withDetail = detail ? { detail } : {};
	if (event.action === "create_remote_repository" && detail) {
		// Only the push failed. The repository may not exist: when origin already
		// named it, gh repo create did not run. git (or a pre-push hook such as
		// Git LFS) printed this, so gh's diagnoses do not apply; only a network
		// failure says more than the push message.
		if (/^push initial commit:/i.test(raw)) {
			const network = NETWORK_FAILURE.test.test(detail);
			return {
				message: network ? NETWORK_FAILURE.message : "Pushing the first commit to GitHub failed. Check that the repository exists and that you can access it, then try again.",
				...withDetail,
			};
		}
		// gh's diagnoses only when gh repo create (or finding gh) failed.
		if (/^create GitHub repository:/i.test(raw)) {
			const known = GITHUB_FAILURES.find((failure) => failure.test.test(detail));
			if (known) return { message: known.message, ...withDetail };
		}
	}
	return { message: ACTION_FAILED[event.action] ?? "A Git setup step failed for this folder.", ...(detail ? { detail } : {}) };
}
