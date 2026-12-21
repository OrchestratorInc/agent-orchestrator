import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";

/** The package an import names, or null for a file, an alias, a Node built-in or a virtual module. */
export function packageOf(source) {
	if (/^([./#~]|@\/|[a-z]+:)/i.test(source) || isBuiltin(source)) return null;
	return source.split("/", source.startsWith("@") ? 2 : 1).join("/");
}

/** Whether `manifest` lists the package, or its types, or is the package itself. */
export function declares(manifest, name) {
	const types = `@types/${name.replace(/^@/, "").replace("/", "__")}`;
	return name === manifest.name || [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].some((listed) => listed && (name in listed || types in listed));
}

const manifests = new Map();
function nearestManifest(directory) {
	if (!manifests.has(directory)) {
		const file = join(directory, "package.json");
		const parent = dirname(directory);
		manifests.set(directory, existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : parent === directory ? null : nearestManifest(parent));
	}
	return manifests.get(directory);
}

/** An import that works only because another package installed it breaks when that package drops or moves it. */
export default {
	meta: {
		type: "problem",
		docs: { description: "Require every imported package to be listed in the nearest package.json." },
		schema: [{ type: "object", properties: { allow: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
	},
	create(context) {
		const allow = context.options[0]?.allow ?? [];
		const check = (node) => {
			const name = typeof node?.value === "string" ? packageOf(node.value) : null;
			if (!name || allow.includes(name)) return;
			const manifest = nearestManifest(dirname(context.filename));
			if (manifest && !declares(manifest, name)) {
				context.report({ node, message: `"${name}" is not in the nearest package.json. Add it there with the version the lockfile already resolves.` });
			}
		};
		const fromSource = (node) => check(node.source);
		return {
			ImportDeclaration: fromSource,
			ExportNamedDeclaration: fromSource,
			ExportAllDeclaration: fromSource,
			ImportExpression: fromSource,
			TSImportType: fromSource,
			CallExpression(node) {
				if (node.callee.type === "Identifier" && node.callee.name === "require") check(node.arguments[0]);
			},
		};
	},
};
