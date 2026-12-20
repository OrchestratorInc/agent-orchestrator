import { totalmem } from "node:os";

const args = process.argv.slice(2);
if (process.env.AO_CLOUD_SESSION_ID && totalmem() <= 8 * 1024 ** 3) {
	process.env.GOMEMLIMIT ??= "3800MiB";
	if (!args.some((arg) => arg.startsWith("@") || /^--?(?:checkers|singleThreaded)(?:=|$)/i.test(arg))) {
		args.push("--checkers", "1");
	}
}

process.argv.splice(2, Infinity, "--noEmit", ...args);
await import(new URL("./bin/tsgo", import.meta.resolve("@typescript/native-preview/package.json")));
