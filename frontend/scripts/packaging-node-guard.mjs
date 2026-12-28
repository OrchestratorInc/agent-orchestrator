// Desktop packaging is verified on Node 24, the version CI and the release
// workflows use. Under Node 26 `electron-forge package` stops while extracting
// the Electron zip ("Finalizing package"), writes no app, and still exits 0,
// so a wrong Node looks like a successful build. Fail fast instead.

export const PACKAGING_NODE_MAJOR = 24;

const PACKAGING_COMMANDS = new Set(["package", "make", "publish"]);

// The Forge CLI runs each command as its own script (electron-forge-package.js
// and so on), so the child that loads forge.config.ts sees no bare "package"
// argument, only that script's path.
const FORGE_COMMAND_SCRIPT = /(?:^|[\\/])electron-forge-(package|make|publish)(?:\.[cm]?js)?$/;

function isPackagingArg(arg) {
	return PACKAGING_COMMANDS.has(arg) || FORGE_COMMAND_SCRIPT.test(String(arg));
}

/**
 * Returns an error message when this Node cannot package the desktop app, or
 * null when it can (or the command is not a packaging one, such as `start`).
 * Older majors are left alone: only newer ones are known to fail silently.
 */
export function packagingNodeError({ nodeVersion, argv, env }) {
	if (env.AO_ALLOW_UNSUPPORTED_NODE === "1") return null;
	if (!argv.some(isPackagingArg)) return null;
	const major = Number.parseInt(String(nodeVersion).replace(/^v/, ""), 10);
	if (!Number.isFinite(major) || major <= PACKAGING_NODE_MAJOR) return null;
	return (
		`Desktop packaging needs Node ${PACKAGING_NODE_MAJOR}, but this is Node ${nodeVersion}. ` +
		`Newer Node versions stop while extracting Electron, write no app and still exit 0. ` +
		`Switch to Node ${PACKAGING_NODE_MAJOR} (for example \`brew install node@${PACKAGING_NODE_MAJOR}\` and put it first on PATH), ` +
		"or set AO_ALLOW_UNSUPPORTED_NODE=1 to try anyway."
	);
}

/** Throws the packagingNodeError message for the running process. */
export function assertPackagingNode(proc = process) {
	const message = packagingNodeError({ nodeVersion: proc.versions.node, argv: proc.argv, env: proc.env });
	if (message) throw new Error(message);
}
